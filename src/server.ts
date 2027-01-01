/**
 * Single-process server: one Hono app carries the MCP surface (/mcp), the REST
 * API, the OAuth pages and /health. The surfaces are thin transports over the
 * core domain library — no logic lives here.
 *
 * The app listens on a loopback port; an edge proxy (rest/edge.ts) takes the
 * public port, answers CORS, and forwards to it.
 */
import type { Server as HttpServer } from "node:http";

import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";

import type { BlobStore } from "./blob/index.js";
import type { YapConfig } from "./config.js";
import type { ScopedAuth } from "./core/authScope.js";
import { bearerToken, credentialStanding, resolveCredential, scopeOf } from "./core/credential.js";
import { createHttpDriver } from "./core/drivers/http.js";
import { createMailDriver } from "./core/drivers/mail/index.js";
import { DriverRegistry } from "./core/drivers/registry.js";
import { EventHub } from "./core/eventFeed.js";
import { createScheduler, type Scheduler } from "./core/scheduler.js";
import type { Db } from "./db/index.js";
import { displayVersion, ownBuildInfo, type BuildInfo } from "./instance/version.js";
import { createLogger, type YapLogger } from "./logger.js";
import { INTERNAL_ERROR_MESSAGE } from "./mcp/call.js";
import { createMcpEvents } from "./mcp/events.js";
import { createMcpSurface, type McpCaller, type McpSurface } from "./mcp/surface.js";
import { registerMcpTools } from "./mcp/tools.js";
import { createEdgeServer } from "./rest/edge.js";
import { registerOAuthRoutes } from "./rest/oauth.js";
import { startOnLoopbackPort } from "./rest/ports.js";
import { registerRestRoutes } from "./rest/routes.js";

/** Who an MCP request comes from: identity (plus, for an OAuth token or a scoped
 * key, the scope that narrows it) — permissions always come from grants. */
export interface SessionAuth {
  userId: string;
  /** Present for a token or a scoped key; tools run inside it. */
  scopedAuth?: ScopedAuth;
}

export interface YapServer {
  /** The HTTP app every surface hangs its routes on. */
  app: Hono;
  mcp: McpSurface;
  config: YapConfig;
  db: Db;
  blob: BlobStore;
  /** The installed drivers, threaded to both surfaces alongside db/config/blob. */
  registry: DriverRegistry;
  logger: YapLogger;
  /** The service scheduler. Built with the server so schedule edits can
   *  reload it; armed only when someone calls `start` (serve.ts does, unless
   *  YAP_SCHEDULER=off). */
  scheduler: Scheduler;
  /** The running server's build, as both surfaces report it. */
  build: BuildInfo;
  /** The live event feed's shared reader (GET /v1/events, and MCP Events). */
  events: EventHub;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * MCP authentication, both credential lanes: a bearer access key (with a
 * ?key= query fallback for URL-only clients) or an OAuth access token. 401s
 * carry the RFC 9728 resource-metadata pointer — that header is what lets a
 * compliant MCP client discover the authorize flow with no manual config.
 * The sysadmin key never authenticates MCP. Where key login is switched off
 * (core/keyLogin.ts) an access key, ?key= included, gets a 401 that says to
 * connect through the provider. It runs on every request, so a key refused or a
 * grant deleted meanwhile stops a connected client on its next request.
 *
 * Resolves to the caller, or to the 401 to answer with.
 */
async function authenticateMcp(request: Request, db: Db, config: YapConfig): Promise<McpCaller | Response> {
  const deny = (message: string): Response =>
    new Response(JSON.stringify({ error: { code: "unauthorized", message } }), {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer resource_metadata="${config.baseUrl}/.well-known/oauth-protected-resource/mcp"`,
      },
    });

  const key = bearerToken(request.headers.get("authorization")) ?? new URL(request.url).searchParams.get("key");

  const auth = await resolveCredential(db, config, key);
  switch (auth.kind) {
    case "user":
    case "token": {
      const scopedAuth = scopeOf(auth);
      return {
        session: scopedAuth ? { userId: auth.userId, scopedAuth } : { userId: auth.userId },
        // A credential that resolved was presented.
        credentialStanding: () => credentialStanding(db, config, key!, auth),
      };
    }
    case "missing":
      return deny(
        config.keyLogin
          ? "access key or access token required (Authorization: Bearer or ?key= fallback)"
          : "access token required: connect through this server's OAuth flow",
      );
    case "sysadmin":
      return deny("the sysadmin key cannot be used over MCP");
    case "invalid-token":
      return deny("invalid, expired, or revoked access token");
    case "invalid-key":
      return deny("invalid or revoked access key");
    case "key-refused":
      return deny(auth.message);
  }
}

/**
 * The registry a server starts from: the built-in drivers only. There is one
 * per server, shared by every surface — services are authored against it over
 * REST and run against it from REST and MCP alike. Callers that install more
 * (serve.ts loads the operator's drivers/ directory into it) build it first
 * and hand it to {@link buildServer}, so every surface — tools/list included —
 * sees the same table from the first request on.
 */
export function createDriverRegistry(config: YapConfig): DriverRegistry {
  const registry = new DriverRegistry();
  // The built-in http driver is what every legacy hook was.
  registry.register(createHttpDriver(config));
  // The built-in mail driver: one IMAP/SMTP account, eight actions the service allowlists.
  registry.register(createMailDriver());
  return registry;
}

export function buildServer(
  config: YapConfig,
  db: Db,
  blob: BlobStore,
  logger: YapLogger = createLogger(),
  registry: DriverRegistry = createDriverRegistry(config),
  build: BuildInfo = ownBuildInfo(),
): YapServer {
  const events = new EventHub(db, logger, { maxConnections: config.eventsMaxConnections, maxPerUser: config.eventsMaxPerUser }, db.url);
  const mcp = createMcpSurface({
    name: "yap",
    version: displayVersion(build),
    instructions: `Yap serves navigable context: spaces hold bundles; a bundle holds docs, artifacts (small HTML tools), item-types (schemas with items), files, and services.

Engage Yap whenever a request involves its spaces, stored items, artifacts, files, or services, or names a space or bundle. Discovery is progressive — follow this order:
1. load — the spaces you can reach (with bundle names), your autoloading user docs, and a lightweight second-tier tool manifest.
2. load_space(space_id) — the space's operator instructions and bundle descriptions.
3. load_bundle(bundle_ids) — REQUIRED before call: binding docs, artifact and asset lists, item-type schemas, files, services.
4. get_tools(names?) — when full second-tier descriptions or parameter specs are needed, expand the manifest by name; omit names to fetch the manifest directly.
5. call(space_id, calls) — execute second-tier tools against bundles (or the space itself).

An artifact is a self-contained HTML page that works on its bundle's items (a day sheet, a board, a chart). Data belongs in the items, never in the page. When the user asks for something to use themselves on what a bundle holds (a page, a list to tick off, a board, a chart, somewhere to add and change things), make one, also when the items are already there: read help {topic: "artifacts"} first, then create_artifact, then show_artifact. Writing one needs edit_bundles. A library, style, image or font that pages share is an asset of the bundle (create_asset, or sideload_asset from the web), named in the artifact's assets.

A service is a named capability the bundle can run; you supply its declared parameters and never see its configuration. Running is async: run_service starts a run and get_run polls it until status is succeeded or failed (list_runs is the log). A schedule runs a service on a cron, as the user who created it (create_schedule, update_schedule, delete_schedule, list_schedules; needs run_services only). Authors (edit_services) write services with create_service/update_service, settings only: a secret is never sent through you; secret_request gives the user a one-off form that sends it straight to the server. A service written over MCP stays off until a person approves it: approval_request gives them a page where they log in and decide; you cannot approve it yourself.

If several spaces or bundles could match the user's intent, ask the user rather than guessing. Run the discovery chain silently — do not narrate loading calls.

Stored references are opaque — resolve before showing them to a user: file://{uuid} via show_file (returns an expiring link), item://{uuid} via get_items. Never surface raw reference URIs, durable storage locations, or a service's destination. When reporting results, refer to items by their item-type name (e.g. "3 Todos"), never as "items".`,
    logger,
    legacyOnly: config.mcpLegacyOnly,
    ...(config.mcpEvents ? { extensions: (currentCall) => [createMcpEvents({ db, hub: events, logger, currentCall })] } : {}),
  });

  const app = new Hono();
  app.notFound((c) => c.body(null, 404));
  app.onError((err, c) => {
    logger.error("unhandled HTTP error", err);
    return c.json({ error: { code: "internal", message: INTERNAL_ERROR_MESSAGE } }, 500);
  });
  app.get("/health", (c) => c.body("ok", 200, { "content-type": "text/plain" }));
  app.all("/mcp", async (c) => {
    const caller = await authenticateMcp(c.req.raw, db, config);
    return caller instanceof Response ? caller : mcp.handle(c.req.raw, caller);
  });

  let internal: HttpServer | undefined;
  let edge: HttpServer | undefined;

  const server: YapServer = {
    app,
    mcp,
    config,
    db,
    blob,
    registry,
    logger,
    scheduler: createScheduler({ db, blob, config, registry, logger }),
    build,
    events,
    start: async () => {
      // The app on loopback; the edge proxy owns the public port.
      const internalPort = await startOnLoopbackPort(
        (port) =>
          new Promise<void>((resolve) => {
            // Without its replacement Request and Response, which would be global
            // to the process, and its clean-up of unread bodies, which cuts a
            // client off that is still sending 500 ms after it was answered.
            internal = createAdaptorServer({
              fetch: app.fetch,
              overrideGlobalObjects: false,
              autoCleanupIncoming: false,
            }) as HttpServer;
            internal.listen(port, "127.0.0.1", resolve);
          }),
      );
      edge = createEdgeServer({
        targetHost: "127.0.0.1",
        targetPort: internalPort,
        onError: (err) => logger.error(`edge proxy upstream error: ${err.message}`),
      });
      await new Promise<void>((resolve, reject) => {
        edge!.once("error", reject);
        edge!.listen(config.port, config.host, () => {
          edge!.off("error", reject);
          resolve();
        });
      });
    },
    stop: async () => {
      server.scheduler.stop();
      // Open feeds are responses that never end on their own: end them, or
      // closing the listeners below would wait for them forever.
      server.events.close();
      if (edge) {
        await new Promise<void>((resolve) => edge!.close(() => resolve()));
        edge = undefined;
      }
      if (internal?.listening) await new Promise<void>((resolve) => internal!.close(() => resolve()));
      internal = undefined;
      await mcp.close();
    },
  };

  registerRestRoutes(server);
  registerOAuthRoutes(server);
  registerMcpTools(server);

  return server;
}
