/**
 * The top-level MCP surface: a small, fixed tool set built around progressive
 * disclosure — load → load_space → load_bundle → get_tools → call — plus
 * authoring (space_create, bundle_create), identity, help, and user-doc tools.
 * Every tool is a thin adapter over the core; capability gates live in the core.
 */
import { UserError } from "fastmcp";
import { z } from "zod";

import type { YapConfig } from "../config.js";
import { listArtifactsUnchecked, openArtifact } from "../core/artifacts.js";
import { listAssetsUnchecked } from "../core/assets.js";
import { runWithScope } from "../core/authScope.js";
import { runWithOrigin } from "../core/events.js";
import {
  DATATYPES,
  getBundleContext,
  createBundle,
  listBundles,
  requireBundleRole,
  getBundleRow,
} from "../core/bundles.js";
import { describeDriver } from "../core/drivers/registry.js";
import { notFound, YapError } from "../core/errors.js";
import * as bundleDocsCore from "../core/bundleDocs.js";
import { listFilesUnchecked } from "../core/files.js";
import { listItemTypesUnchecked } from "../core/itemTypes.js";
import { LEGACY_DRIVER, toLegacyHookView } from "../core/legacyHooks.js";
import type { Page } from "../core/pagination.js";
import { propertyConfigSchema } from "../core/propertyConfig.js";
import { listSchedulesUnchecked } from "../core/schedules.js";
import { listServicesUnchecked } from "../core/services.js";
import { canReachSpace, createSpace, getSpaceRow, listSpacesWithRole, spaceRole } from "../core/spaces.js";
import * as userDocsCore from "../core/userDocs.js";
import { EDIT_OP_RULES, EDIT_OP_SHAPES } from "../core/textEdits.js";
import * as usersCore from "../core/users.js";
import { nowIso } from "../core/util.js";
import type { SessionAuth, YapServer } from "../server.js";
import { ARTIFACT_WIDGET } from "../widgets/artifact.js";
import { renderWidget, UI_SCHEME_PREFIX, WIDGET_PERMISSIONS, WIDGETS, type WidgetDef } from "../widgets/registry.js";
import { executeCall, INTERNAL_ERROR_MESSAGE, offeredSecondTier, type PerCallResult } from "./call.js";
import { ARTIFACT_OPS, runArtifactOp } from "./artifactData.js";
import { HELP_TOPICS, helpText, helpTopic } from "./help.js";
import { docReceipt, docReturns, parseReturnMode } from "./receipts.js";
import { itemTypeSummary } from "./views.js";

/**
 * The user-doc write tools' `return` param. Left untyped here so that every bad
 * value reaches parseReturnMode and earns the same invalid_request as a `call`
 * write, rather than a schema error worded differently.
 */
const returnParam = z.unknown().optional().describe('"ref" (default) returns a short receipt; "full" returns the stored doc.');

function asJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** Translates domain errors into agent-facing tool errors. */
function rethrow(err: unknown): never {
  if (err instanceof YapError) {
    throw new UserError(`${err.code}: ${err.message}${err.details ? ` ${JSON.stringify(err.details)}` : ""}`);
  }
  throw err;
}

function sessionUser(session: SessionAuth | undefined): string {
  if (!session?.userId) throw new UserError("unauthorized: no authenticated user on this session");
  return session.userId;
}

/**
 * Drains a cursor-paginated list into a single array for discovery, so the
 * MCP surface never silently hides spaces/bundles past one page. Bounded by a
 * safety cap; `truncated` flags the (unusual) overflow so the agent knows to
 * fall back to the paginated REST surface rather than assuming completeness.
 */
async function drainPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  cap = 1000,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    items.push(...page.data);
    cursor = page.nextCursor ?? undefined;
    if (items.length >= cap) return { items: items.slice(0, cap), truncated: cursor !== undefined };
  } while (cursor);
  return { items, truncated: false };
}

function summaryFromDescription(description: string): string {
  const sentenceEnd = description.indexOf(". ");
  return sentenceEnd === -1 ? description : description.slice(0, sentenceEnd + 1);
}

/** The origin a presigned S3 (or compatible) link is served from. */
function blobOrigin(blob: Extract<YapConfig["blob"], { driver: "s3" }>): string | null {
  try {
    if (blob.endpoint) {
      const u = new URL(blob.endpoint);
      // Path-style keeps the bucket in the path (origin unchanged); virtual-host
      // hosting prepends the bucket as a subdomain.
      return blob.forcePathStyle ? u.origin : `${u.protocol}//${blob.bucket}.${u.host}`;
    }
    // AWS default endpoints.
    return blob.forcePathStyle
      ? `https://s3.${blob.region}.amazonaws.com`
      : `https://${blob.bucket}.s3.${blob.region}.amazonaws.com`;
  } catch {
    return null;
  }
}

/**
 * The static CSP a widget-capable host applies to the show_widget shell. A
 * widget mounts in the shell's own document, so the shell must be allowed to
 * reach every origin the registered widgets touch: media-card loads file bytes,
 * upload-dropzone PUTs bytes and POSTs the finalize call, secret-input POSTs
 * its form. Per-call origins
 * aren't knowable here — fastmcp forwards only a static, tool-level _meta (a
 * result-level _meta is rejected) — but they're fixed per deployment: the
 * server's own base URL always, plus the S3 store's origin when blobs are
 * presigned off-origin. Declared in both connect and resource scopes since a
 * given origin may be fetched (upload) or loaded as media (show_file).
 */
function widgetCspDomains(config: YapConfig): string[] {
  const origins = new Set<string>();
  try {
    origins.add(new URL(config.baseUrl).origin);
  } catch {
    /* baseUrl is validated at boot; ignore if somehow unparseable */
  }
  if (config.blob.driver === "s3") {
    const s3 = blobOrigin(config.blob);
    if (s3) origins.add(s3);
  }
  return [...origins];
}

export function registerMcpTools(server: YapServer): void {
  const { mcp, db, config, blob, logger, registry, scheduler, build, events } = server;
  // `logger` rides along for the runs layer: a failed run's detail belongs in
  // the server log, since the row an agent reads keeps only the flat message.
  // `scheduler` for schedule edits, which re-arm it.
  const env = { db, config, blob, logger, registry, scheduler, events, baseUrl: config.baseUrl };

  // Every tool executes inside the session's scope context (if the session
  // authenticated with an OAuth token or a scoped access key) so capability
  // resolution deep in core sees the clamp. Unscoped-key sessions run unscoped.
  const rawAddTool = mcp.addTool.bind(mcp);
  const addTool: typeof mcp.addTool = (tool) => {
    // Asks the host to refuse a widget that calls the tool. Only artifact_data
    // says otherwise: it is what an artifact's page works through, and the
    // widget passes on nothing else. This is the host's half of that rule.
    const ui: { resourceUri?: string; visibility: string[] } = { visibility: ["model"], ...tool._meta?.ui };
    rawAddTool({
      ...tool,
      _meta: { ...tool._meta, ui },
      execute: async (args, ctx) => {
        const scopedAuth = ctx.session?.scopedAuth;
        // Changes a tool makes are logged as MCP's, by the session's user.
        const origin = { source: "mcp", actorUserId: ctx.session?.userId ?? null } as const;
        const run = () => runWithOrigin(origin, () => tool.execute(args, ctx));
        try {
          return await (scopedAuth ? runWithScope(scopedAuth, run) : run());
        } catch (err) {
          // A UserError is meant for the caller. Anything else (a storage
          // error from an index or constraint, a bug) would reach the caller
          // as its raw message, which can name tables, indexes and values:
          // log it for the operator and report a bare internal error.
          if (err instanceof UserError) throw err;
          if (err instanceof YapError) rethrow(err);
          logger.error("unhandled MCP tool error", err);
          throw new UserError(`internal: ${INTERNAL_ERROR_MESSAGE}`);
        }
      },
    });
  };

  // The second-tier catalog as this instance offers it (a tool switched off by
  // configuration is not advertised), in the three shapes discovery serves.
  const offered = offeredSecondTier(config);
  const secondTierNames = Object.keys(offered);
  const SECOND_TIER_FULL_SPECS = Object.fromEntries(
    Object.entries(offered).map(([name, tool]) => [
      name,
      {
        description: tool.description,
        capability: tool.capability,
        targets: tool.targets ?? ["bundle"],
        params: tool.params ?? {},
      },
    ]),
  );
  const SECOND_TIER_MANIFEST = Object.fromEntries(
    Object.entries(offered).map(([name, tool]) => [
      name,
      {
        summary: summaryFromDescription(tool.description),
        capability: tool.capability,
        targets: tool.targets ?? ["bundle"],
      },
    ]),
  );

  // ---- The widget registry: every widget is a ui:// resource -------------------

  const cspDomains = widgetCspDomains(config);

  // A widget can ride in-band on a call result (upload_request's dropzone,
  // show_file's media-card); the host renders it under the call tool's CSP, not
  // show_widget's. Advertise the same static, per-deployment origins so the
  // rendered widget can reach the server (media bytes, upload PUT/finalize) —
  // without it the host's default CSP blocks the dropzone's connect-src and the
  // media-card's img-src, so the widget renders but its bytes never load. No
  // resourceUri: call has no single shell — the widget to render travels
  // per-result in _meta, so this only supplies the CSP envelope. fastmcp forwards
  // _meta verbatim but types ui as { resourceUri? }; we annotate resourceUri as a
  // permitted (here unset) key so the value is assignable, and the csp rides
  // along — same trick as showWidgetMeta below, minus the resourceUri itself.
  // The spec reads permissions from the resource (below), not the tool; they
  // are mirrored here because hosts that take the CSP from the tool may take the
  // iframe's allow list from the same place.
  const callMeta: {
    ui: {
      resourceUri?: string;
      csp: { connectDomains: string[]; resourceDomains: string[] };
      permissions: typeof WIDGET_PERMISSIONS;
    };
  } = {
    ui: { csp: { connectDomains: cspDomains, resourceDomains: cspDomains }, permissions: WIDGET_PERMISSIONS },
  };

  // A UI resource's CSP must ride on its READ result — widget-capable hosts
  // (MCPJam's "widget-declared" mode, ChatGPT) read connect/resource domains from
  // here, not from the tool's _meta. Hosts default-deny, so without this the
  // sandbox blocks the media-card's image (img-src) and the dropzone's upload
  // (connect-src): the widget renders but its bytes never load. Both the spec key
  // (ui.csp, camelCase) and the legacy ChatGPT key (openai/widgetCSP, snake_case)
  // are declared so every host finds one it understands. Domains are the same
  // static per-deployment set as the tool CSP: the server origin always, plus the
  // S3 store origin when blobs are presigned off-origin — that S3 origin is
  // third-party and may not be honored by hosts that trust only the server origin
  // (e.g. Claude), the accepted tradeoff of serving file bytes direct from S3.
  // ui.permissions asks the host to let the iframe read the clipboard (see
  // WIDGET_PERMISSIONS); a host that grants it adds allow="clipboard-read".
  const resourceMeta = {
    ui: { csp: { connectDomains: cspDomains, resourceDomains: cspDomains }, permissions: WIDGET_PERMISSIONS },
    "openai/widgetCSP": { connect_domains: cspDomains, resource_domains: cspDomains },
  };

  const addWidgetResource = (def: WidgetDef, description: string, meta: typeof resourceMeta | typeof artifactResourceMeta) =>
    mcp.addResource({
      uri: def.uri,
      name: `widget: ${def.name}`,
      description,
      // MCP Apps (SEP-1865) requires this exact profile on a UI resource;
      // hosts use it to decide a resource is a renderable app.
      mimeType: "text/html;profile=mcp-app",
      // _meta isn't in fastmcp's ResourceResult type, but its resources/read
      // handler spreads the load() result verbatim — the cast lets the CSP _meta
      // ride through to the read result, where the host reads it.
      load: async () => {
        const result = { text: renderWidget(def, "client", undefined, config.baseUrl), _meta: meta };
        return result as { text: string };
      },
    });

  for (const def of Object.values(WIDGETS)) {
    addWidgetResource(def, config.keyLogin ? def.description : (def.descriptionWithoutKeys ?? def.description), resourceMeta);
  }

  // The artifact widget fetches file bytes for its page and loads nothing itself,
  // so it asks for connections only. No frameDomains: its page is given inline.
  const artifactCsp = { connectDomains: cspDomains };
  const artifactResourceMeta = {
    ui: { csp: artifactCsp },
    "openai/widgetCSP": { connect_domains: cspDomains, resource_domains: [] as string[] },
  };
  addWidgetResource(ARTIFACT_WIDGET, ARTIFACT_WIDGET.description, artifactResourceMeta);

  // ---- Discovery & context ---------------------------------------------------

  addTool({
    name: "load",
    description:
      "Entry point — call this first whenever a request involves Yap: its spaces, stored items, artifacts, files, or services, or a space or bundle the user names. Returns the spaces you can reach (id, name, description, keywords, bundle names, and your role — match the user's intent against this metadata before descending; if several spaces could match, ask the user which one), your autoloading user docs, and the space-level tool specs. Then descend: load_space → load_bundle → get_tools if you need full second-tier params → call. Run the chain silently — do not narrate loading calls.",
    annotations: { readOnlyHint: true, title: "Load context" },
    execute: async (_args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const { items: reachable, truncated } = await drainPages((cursor) =>
          listSpacesWithRole(db, userId, { cursor, limit: 200 }),
        );
        const spaces = [];
        for (const space of reachable) {
          // Bundle names ride along so one load call is enough to route the
          // user's intent to a space; descriptions stay in load_space.
          const { items: visibleBundles } = await drainPages((cursor) =>
            listBundles(db, userId, space.id, { cursor, limit: 200 }),
          );
          spaces.push({
            id: space.id,
            name: space.name,
            description: space.description,
            keywords: space.keywords,
            personal: space.personal === 1,
            role: space.role,
            bundles: visibleBundles.map((b) => b.name),
          });
        }
        const autoloaded = await userDocsCore.autoloadedUserDocs(db, userId);
        const allDocs = await userDocsCore.listUserDocs(db, userId);
        return asJson({
          ...(truncated ? { truncated: "more spaces exist than shown; use the REST API to page through all" } : {}),
          // An anchor for date-relative requests ("due this week") on hosts
          // that don't inject the current date themselves.
          world: { time: { iso: nowIso() } },
          spaces,
          user_docs: {
            autoloaded,
            available: allDocs.map((d) => ({ id: d.id, name: d.name, autoload: d.autoload === 1 })),
          },
          tools: {
            load_space: "Load a space's context, instructions, and bundles. Params: space_id.",
            load_bundle:
              "Load bundles' docs, artifact and asset lists, item-type schemas, files, and services. Required before call. Params: bundle_ids.",
            get_tools: "Return the second-tier manifest, or full second-tier descriptions and params by name. Params: names?.",
            call: {
              description:
                "Execute second-tier operations against bundles. Use get_tools for full second-tier parameter specs.",
              second_tier: SECOND_TIER_MANIFEST,
            },
          },
        });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "whoami",
    description: `Return the currently authenticated user's minimal identity (id, name and externalId), the account-level capabilities the instance operator has denied them (deniedCapabilities — empty when unrestricted; manage_keys and create_spaces are the ones that exist), providerLoginOnly (true when the user logs in only through a login provider), ${
      config.keyLogin
        ? "keyScope when you connected with a scoped access key ({role}: what you may do is that role's share of the user's rights, and you cannot manage keys or approve on a person's pages) "
        : ""
    }and the running Yap Core version (version, plus commit for a build between releases, else null).`,
    annotations: { readOnlyHint: true, title: "Who am I" },
    execute: async (_args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        // The build is a server-surface fact, not user identity — merged here
        // rather than in core whoami so the core stays a pure DB lookup.
        return asJson({ ...(await usersCore.whoami(db, userId)), ...build });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "load_space",
    description:
      "Step 2 of the discovery chain. Given a space id, returns the space's context (operator instructions to follow), the bundles it contains (id, name, description — pick the ones likely to hold the answer), and your role in the space. Next: load_bundle with the bundle ids you intend to use. Do not narrate this call.",
    parameters: z.object({ space_id: z.string() }),
    annotations: { readOnlyHint: true, title: "Load space" },
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const space = await getSpaceRow(db, args.space_id);
        if (!(await canReachSpace(db, userId, space))) {
          throw new YapError("not_found", `space ${args.space_id} not found`);
        }
        const { items: bundles, truncated } = await drainPages((cursor) =>
          listBundles(db, userId, space.id, { cursor, limit: 200 }),
        );
        return asJson({
          id: space.id,
          name: space.name,
          context: space.context,
          role: await spaceRole(db, userId, space),
          ...(truncated ? { truncated: "more bundles exist than shown; use the REST API to page through all" } : {}),
          bundles: bundles.map((b) => ({ id: b.id, name: b.name, description: b.description })),
        });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "load_bundle",
    description:
      "Step 3 — required before calling anything in a bundle. Returns everything needed to operate it correctly: the docs (autoloaded ones arrive in full — follow them; fetch the rest on demand with the read_docs call tool), the artifacts (small HTML tools that work on the bundle: id, name and description — open one for the user with show_artifact, read one's html with the get_artifact call tool), the assets (script, style, images and fonts those pages can share: id, name, description, newest revision, type and size — the get_asset call tool has the rest), the item-type schemas, the available files, and the services the bundle can run (id, name, description, driver, and each action's declared parameters — never the configuration; start one with the run_service call tool), and, if you hold run_services, the schedules that run them on a cron. Item values may hold opaque references — resolve file://{uuid} via show_file and item://{uuid} via get_items before showing them to a user; never surface raw URIs. Params: bundle_ids (array). Do not narrate this call.",
    parameters: z.object({ bundle_ids: z.array(z.string()).min(1) }),
    annotations: { readOnlyHint: true, title: "Load bundles" },
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const results = [];
        for (const bundleId of args.bundle_ids) {
          try {
            const bundleCtx = await getBundleContext(db, bundleId);
            const role = await requireBundleRole(db, userId, bundleCtx);
            const docRows = await bundleDocsCore.listDocsUnchecked(db, bundleId);
            // Listed once and viewed twice: `services` is the real surface,
            // `hooks` the legacy projection of it. A service whose driver is
            // no longer installed still lists — with its driver name and an
            // empty action list — rather than taking the bundle down with it.
            const services = await listServicesUnchecked({ db, config, registry }, bundleId);
            results.push({
              id: bundleCtx.bundle.id,
              space_id: bundleCtx.space.id,
              name: bundleCtx.bundle.name,
              description: bundleCtx.bundle.description,
              docs: {
                autoloaded: docRows
                  .filter((d) => d.autoload === 1)
                  .map((d) => ({ name: d.name, content: d.content })),
                available: docRows.map((d) => ({ id: d.id, name: d.name, autoload: d.autoload === 1 })),
              },
              artifacts: (await listArtifactsUnchecked(db, bundleId)).map(({ id, name, description }) => ({ id, name, description })),
              assets: await listAssetsUnchecked(db, bundleId),
              role,
              item_types: (await listItemTypesUnchecked(db, bundleId)).map(itemTypeSummary),
              files: await listFilesUnchecked(db, bundleId),
              services,
              // Gated like the runs they start: a schedule carries its runs'
              // params and points at the last one. Absent, not empty, for a
              // caller without run_services, so "none" is never a false claim.
              ...(role.includes("run_services") ? { schedules: await listSchedulesUnchecked(db, bundleId) } : {}),
              // The legacy hook view — http services in the old four-field
              // shape, for clients written before services existed. Dies at 1.0
              // along with the rest of core/legacyHooks.ts.
              hooks: services.filter((s) => s.driver === LEGACY_DRIVER).map(toLegacyHookView),
            });
          } catch (err) {
            if (err instanceof YapError) {
              results.push({ id: bundleId, error: { code: err.code, message: err.message } });
            } else {
              throw err;
            }
          }
        }
        return asJson({ bundles: results });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "get_tools",
    description:
      "Describe second-tier tools dispatched through call. Omit names to get the lightweight manifest; pass names to get full descriptions and parameter specs for only those second-tier tools.",
    parameters: z.object({ names: z.array(z.string()).min(1).optional() }),
    annotations: { readOnlyHint: true, title: "Get tools" },
    execute: async (args) => {
      try {
        if (!args.names) {
          return asJson({ second_tier: SECOND_TIER_MANIFEST });
        }

        const unknown = args.names.filter((name) => !Object.hasOwn(offered, name));
        if (unknown.length > 0) {
          throw new YapError(
            "invalid_request",
            `unknown second-tier tool name(s): ${unknown.join(", ")}. Available second-tier tools: ${secondTierNames.join(", ")}`,
          );
        }

        return asJson({
          second_tier: Object.fromEntries(args.names.map((name) => [name, SECOND_TIER_FULL_SPECS[name]])),
        });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "help",
    description:
      "Reference documentation for core Yap concepts (spaces, bundles, items, artifacts, services and runs, user docs, widgets, MCP usage). Cheap to consult when discovery metadata alone doesn't disambiguate. With topic \"artifacts\" it returns the guide to writing an artifact's page instead: what the page can use, the rules, the limits and two examples. Read that before you write or edit one. Params: topic?.",
    parameters: z.object({ topic: z.enum(HELP_TOPICS).optional() }),
    annotations: { readOnlyHint: true, title: "Help" },
    execute: async ({ topic }) => (topic ? helpTopic(topic) : helpText(config)),
  });

  addTool({
    name: "list_drivers",
    description:
      "The service drivers installed on this instance: each one's name, description, actions (with their parameters), whether it reaches the network or reads/writes bundle data, and its configSchema — a JSON Schema for the service config plus the paths in it that hold secrets (each with a label and description), or null when the driver publishes none. Never any service's config values. Read-only; useful for explaining what a service can be built from. Optional names narrows the list.",
    parameters: z.object({ names: z.array(z.string()).min(1).optional() }),
    annotations: { readOnlyHint: true, title: "List drivers" },
    execute: async (args, ctx) => {
      try {
        sessionUser(ctx.session);
        const drivers = args.names
          ? args.names.map((name) => describeDriver(registry.get(name)))
          : registry.describeAll();
        return asJson({ data: drivers });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  // ---- Doing work --------------------------------------------------------------

  const callSchema = z.object({
    space_id: z.string(),
    calls: z
      .array(
        z.object({
          // Present for bundle-scoped tools; omitted for space-scoped tools,
          // which operate on space_id (e.g. update_space, space-level grants).
          bundle_id: z.string().optional(),
          tool: z.string(),
          params: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .min(1),
  });

  addTool({
    name: "call",
    description:
      `The single execution verb: a batch of second-tier operations in one round trip. You MUST call load_bundle on a bundle before calling into it — its docs and schemas are needed to call correctly. Use get_tools(names) when you need full second-tier descriptions or parameter specs; load only carries the lightweight manifest. Each call names a tool, its params, and a target — a bundle (provide bundle_id) or the call's space (omit bundle_id, for space-scoped tools like update_space and grants). Calls succeed or fail independently (no cross-call rollback). Every tool is gated by the capability in its spec — check it against your role before calling; on a denial, tell the user which capability they lack rather than retrying. When reporting results, refer to items by their item-type name (e.g. "3 Todos"), never as "items". Second-tier tools: ${secondTierNames.join(", ")}.`,
    parameters: callSchema,
    _meta: callMeta,
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const space = await getSpaceRow(db, args.space_id);
        if (!(await canReachSpace(db, userId, space))) {
          throw new YapError("not_found", `space ${args.space_id} not found`);
        }
        const t0 = performance.now();
        const results: PerCallResult[] = [];
        for (const call of args.calls) {
          results.push(
            await executeCall({ ...env, userId }, args.space_id, call, async (bundleId) => {
              try {
                return (await getBundleRow(db, bundleId)).spaceId;
              } catch {
                return null;
              }
            }),
          );
        }
        // Widget delivery stays in-band: each per-call _meta pointer (widget
        // uri + data) travels inside the JSON payload, which the inline widget
        // JS and the headless flow both read. We deliberately do NOT attach a
        // resource_link content item — it's an MCP 2025-06-18 content type, and
        // a client that negotiated an older protocol rejects the entire result
        // ("not a valid CallToolResult"). fastmcp 4.x doesn't expose the
        // negotiated version to a tool, so we can't gate it; text-only content
        // is portable to every client. Capable hosts still render via the
        // in-band _meta and show_widget's tool-level _meta.ui template.
        const durationMs = Math.round(performance.now() - t0);
        return { content: [{ type: "text" as const, text: asJson({ durationMs, results }) }] };
      } catch (err) {
        rethrow(err);
      }
    },
  });

  // Asks the host to keep the tool from the model and leave it to the app. A
  // hint, not a guard: the server cannot tell the two apart, and need not, as
  // the tool gives a caller nothing they could not do through `call`. Typed like
  // callMeta above, since fastmcp's ui names only resourceUri.
  const appOnlyMeta: { ui: { resourceUri?: string; visibility: string[] } } = { ui: { visibility: ["app"] } };

  addTool({
    name: "artifact_data",
    description:
      `For an artifact's page, not for agents (use call): runs one operation on the bundle the artifact belongs to, with the connected user's own rights. Params: artifact_id (the id, not the name), op, params?. open returns the page and what it works on: {id, name, description, html, bundle: {name}, item_types, role, assets}, role being the user's capabilities on the bundle and assets what the artifact has pinned; with params {bundle_id}, artifact_id may be the artifact's name there. asset {name, revision} returns the bytes of one of those: {name, revision, mimeType, size, sha256} with text or base64. Every other op is the call tool of that name, with its params, result and errors, except that show_file takes only a file://{uuid} reference to a file in the bundle. Returns {op, ok, durationMs, result} or {op, ok: false, durationMs, error: {code, message, details?}}. Ops: ${ARTIFACT_OPS.join(", ")}.`,
    parameters: z.object({
      artifact_id: z.string(),
      // Not an enum: an unknown op is answered like any other refusal.
      op: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
    annotations: { title: "Artifact data" },
    _meta: appOnlyMeta,
    execute: async (args, ctx) => asJson(await runArtifactOp({ ...env, userId: sessionUser(ctx.session) }, args)),
  });

  // ---- Display -------------------------------------------------------------------

  // Static tool template for MCP Apps prefetch. The CSP lets the shell reach the
  // origins the widgets touch — fastmcp only forwards a static, tool-level _meta
  // (built once from config, not per call). fastmcp's _meta.ui type models only
  // resourceUri; it forwards _meta verbatim, so building this as a plain object
  // lets the spec's ui.csp ride along.
  const showWidgetMeta = {
    ui: {
      resourceUri: `${UI_SCHEME_PREFIX}shell`,
      csp: { connectDomains: cspDomains, resourceDomains: cspDomains },
      // Mirrored from the resource for the same reason as on callMeta.
      permissions: WIDGET_PERMISSIONS,
    },
    // Flat alias: some hosts read the template link from a flat "ui/resourceUri"
    // key rather than the nested ui.resourceUri. Declaring both is cheap insurance.
    "ui/resourceUri": `${UI_SCHEME_PREFIX}shell`,
  };

  addTool({
    name: "show_widget",
    description: `Render any registered widget by name on a widget-capable (MCP Apps / SEP-1865) host — the statically-declared tool template (_meta.ui) is a thin shell that reads the named ui:// resource through the host and renders it with the supplied params. Registered widgets: ${Object.keys(WIDGETS).join(", ")}. On hosts that can't render widgets this just returns the widget reference as JSON; prefer the in-band links a tool already returns (e.g. upload_request's origin_upload_url) for those. params is the widget's data, flat: for a tool that points at a widget (show_file → media-card, upload_request → upload-dropzone, secret_request → secret-input, approval_request → service-approve), pass that tool's _meta.data as params (for show_file that is the result itself), not the whole _meta envelope and not under a data key. There is no data parameter.`,
    parameters: z.object({
      widget: z.string().describe("Widget name or ui://yap/... URI"),
      params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("The widget's data, flat: e.g. show_file's result as-is for media-card"),
    }),
    annotations: { readOnlyHint: true, title: "Show widget" },
    _meta: showWidgetMeta,
    execute: async (args) => {
      const name = args.widget.replace(UI_SCHEME_PREFIX, "");
      const def = WIDGETS[name];
      if (!def) {
        throw new UserError(`unknown widget ${args.widget} (registered: ${Object.keys(WIDGETS).join(", ")})`);
      }
      // Two channels, no resource_link (see the note in `call`):
      //  - text content: the {widget, params} JSON, readable by any client.
      //  - structuredContent: how an MCP Apps host feeds the shell its data
      //    (delivered as ui/notifications/tool-result). We inline the chosen
      //    widget's style + render so the shell mounts it in its own document —
      //    no nested iframe, which strict hosts refuse to let a widget frame
      //    spawn (the old blank). resources/read stays the re-mount fallback.
      const params = args.params ?? {};
      return {
        content: [{ type: "text" as const, text: asJson({ widget: def.uri, params }) }],
        structuredContent: { widget: def.uri, params, style: def.style, render: def.render },
      };
    },
  });

  const showArtifactMeta = {
    ui: { resourceUri: ARTIFACT_WIDGET.uri, csp: artifactCsp },
    "ui/resourceUri": ARTIFACT_WIDGET.uri,
  };

  addTool({
    name: "show_artifact",
    description:
      "Open one of a bundle's artifacts for the user, in the chat: its page runs as a widget and works on the bundle with the user's own rights. load_bundle lists a bundle's artifacts; pick one by its description. Params: space_id, bundle_id, artifact (its name or id). Returns which artifact it is, never its html (get_artifact reads that). Needs a host that renders widgets (MCP Apps); on any other, tell the user so.",
    parameters: z.object({
      space_id: z.string(),
      bundle_id: z.string(),
      artifact: z.string().describe("The artifact's name or id"),
    }),
    annotations: { readOnlyHint: true, title: "Show artifact" },
    _meta: showArtifactMeta,
    execute: async (args, ctx) => {
      const { artifact, bundle } = await openArtifact(db, sessionUser(ctx.session), args.artifact, args.bundle_id);
      if (bundle.spaceId !== args.space_id) throw notFound("artifact", args.artifact);
      const { id, name, description } = artifact;
      return {
        // Read by the model, and all there is on a host without widgets.
        content: [
          {
            type: "text" as const,
            text: `Artifact "${name}" (id ${id}): ${description}\n\nIt is an interactive page, shown to the user here if this host shows widgets (MCP Apps). If it does not, the page cannot be opened here: tell the user it needs a host that shows widgets.`,
          },
        ],
        structuredContent: { space_id: args.space_id, bundle_id: args.bundle_id, artifact_id: id, name, description },
      };
    },
  });

  // ---- Authoring -----------------------------------------------------------------

  addTool({
    name: "space_create",
    description:
      `Create a new space owned by you (an account-level right — every user may create spaces unless the instance operator has denied them create_spaces, which whoami shows; a connection limited to a role needs editor or manager${
        config.keyLogin ? ", a scoped access key manager" : ""
      }). Params: name, description?, keywords? (comma-separated, used for discovery matching), context? (instructions agents receive on load_space).`,
    parameters: z.object({
      name: z.string(),
      description: z.string().optional(),
      keywords: z.string().optional(),
      context: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const space = await createSpace(db, userId, args);
        return asJson({ id: space.id, name: space.name });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "bundle_create",
    description: `Create a bundle — docs, item-types, and initial structure — and install it into a space, in one validated step. Invalid input is rejected with actionable errors and nothing is applied.

Input format:
- space_id: target space id (you need the create_bundles capability there)
- name: bundle name (required)
- description: one-line summary used for discovery
- docs: named markdown docs, [{ name, content?, autoload? }] — set autoload: true for operating instructions agents must always see; leave it off for reference material loaded on demand
- item_types: array of schemas, each { name, properties: [{ name, datatype: ${DATATYPES.join(" | ")}, required?, multi?, config? }] }

Datatypes: text, number, boolean, date, plus item (a reference to another item in this bundle, item://<id>) and file (a reference to a finalized file, file://<id>). A date property holds an instant unless its config says {precision: "day"}. An instant takes YYYY-MM-DD (stored as midnight UTC) or a timestamp with Z or an offset (2026-11-16T09:00:00+01:00); anything else, a zoneless timestamp included, is refused; it reads back as UTC ISO-8601. A day property takes only YYYY-MM-DD (2026-11-16), reads back exactly as sent, and refuses timestamps. This holds on writes and in filters. A property with multi: true holds an ordered list of values of its datatype (e.g. a multi text "tags" holds ["a","b"]); items then read/write that field as an array. config declares constraints, enforced on every write: text {pattern, enum} (enum restricts to a fixed set of strings; with multi it is a multi-select); number {min, max, decimals} (decimals default 2, out-of-precision writes rejected); date {precision: "day" | "instant"} (use "day" for a due date or a birthday, so no time zone can shift it); item {itemType} (pin the referent's type: the name of an item_type in this same call or bundle, stored and read back as that type's id, so renames never break the link); any multi field {minItems, maxItems}; single-valued text/number {unique} (no two items of the type may share a value — for ids and other identity fields). Properties can be renamed/added/removed later without touching stored data.`,
    parameters: z.object({
      space_id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      docs: z
        .array(z.object({ name: z.string(), content: z.string().optional(), autoload: z.boolean().optional() }))
        .optional(),
      item_types: z
        .array(
          z.object({
            name: z.string(),
            properties: z.array(
              z.object({
                name: z.string(),
                datatype: z.enum(DATATYPES),
                required: z.boolean().optional(),
                multi: z.boolean().optional(),
                config: propertyConfigSchema.optional(),
              }),
            ),
          }),
        )
        .optional(),
    }),
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const bundle = await createBundle(db, userId, args.space_id, {
          name: args.name,
          description: args.description,
          docs: args.docs,
          itemTypes: args.item_types,
        });
        return asJson({ id: bundle.id, space_id: bundle.spaceId, name: bundle.name });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  // ---- User docs (account-level; require load but not load_space) ---------------

  addTool({
    name: "list_user_docs",
    description: "List your user docs (id, name, autoload flag) — account-level docs available across all your spaces.",
    annotations: { readOnlyHint: true, title: "List user docs" },
    execute: async (_args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const docs = await userDocsCore.listUserDocs(db, userId);
        return asJson({ data: docs.map((d) => ({ ...d, autoload: d.autoload === 1 })) });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "load_user_docs",
    description: "Full content of specific user docs, by id or name. Params: refs (array of ids or names).",
    parameters: z.object({ refs: z.array(z.string()).min(1) }),
    annotations: { readOnlyHint: true, title: "Load user docs" },
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        return asJson({ data: await userDocsCore.loadUserDocs(db, userId, args.refs) });
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "get_user_doc",
    description: "Read a single user doc by id. Returns id, name, content, autoload, createdAt, updatedAt.",
    parameters: z.object({ id: z.string() }),
    annotations: { readOnlyHint: true, title: "Get user doc" },
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        return asJson(await userDocsCore.getUserDoc(db, userId, args.id));
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "create_user_doc",
    description:
      "Create a user doc. Set autoload: true to have it surface at the start of every session (via load). Params: name, content?, autoload?, return?. " +
      docReturns("get_user_doc"),
    parameters: z.object({
      name: z.string(),
      content: z.string().optional(),
      autoload: z.boolean().optional(),
      return: returnParam,
    }),
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const { return: rawMode, ...input } = args;
        const mode = parseReturnMode(rawMode);
        const doc = await userDocsCore.createUserDoc(db, userId, input);
        return asJson(mode === "full" ? doc : docReceipt(doc));
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "update_user_doc",
    description:
      "Update a user doc's name, content, or autoload flag. Params: id, name?, content?, autoload?, return?. " +
      docReturns("get_user_doc"),
    parameters: z.object({
      id: z.string(),
      name: z.string().optional(),
      content: z.string().optional(),
      autoload: z.boolean().optional(),
      return: returnParam,
    }),
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const { id, return: rawMode, ...patch } = args;
        const mode = parseReturnMode(rawMode);
        const doc = await userDocsCore.updateUserDoc(db, userId, id, patch);
        return asJson(mode === "full" ? doc : docReceipt(doc));
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "patch_user_doc",
    description:
      `Surgically edit a user doc with text ops ({op: "append", content} and the like). Params: id, edits (array of ops, applied in order, all-or-nothing), return?. The ops: ${EDIT_OP_SHAPES}. ${EDIT_OP_RULES} Example: edits: [{op: "append", content: "\\n## Notes\\n"}]. search_replace errors unless there is exactly one match; all: true replaces every occurrence. insert_before/insert_after/delete splice at the raw character offset — newlines are your responsibility (to insert_before a line, include its trailing \\n in content). replace_lines/delete_lines are line-aware and handle newlines automatically. ${docReturns("get_user_doc")}`,
    parameters: z.object({
      id: z.string(),
      edits: z.array(z.unknown()),
      return: returnParam,
    }),
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        const mode = parseReturnMode(args.return);
        const doc = await userDocsCore.patchUserDoc(db, userId, args.id, args.edits);
        return asJson(mode === "full" ? doc : docReceipt(doc));
      } catch (err) {
        rethrow(err);
      }
    },
  });

  addTool({
    name: "delete_user_doc",
    description: "Delete a user doc by id.",
    parameters: z.object({ id: z.string() }),
    execute: async (args, ctx) => {
      try {
        const userId = sessionUser(ctx.session);
        await userDocsCore.deleteUserDoc(db, userId, args.id);
        return asJson({ deleted: true });
      } catch (err) {
        rethrow(err);
      }
    },
  });
}
