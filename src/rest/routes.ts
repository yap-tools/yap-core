/**
 * REST surface: the management plane. Every route here is a thin adapter —
 * parse/validate input, call the core, shape the response. No domain logic.
 * Conventions (normative per the brief): routes under /v1, JSON bodies,
 * bearer auth, cursor pagination (?cursor= & ?limit=), and errors shaped as
 * { error: { code, message, details? } }.
 */
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";

import { runWithScope } from "../core/authScope.js";
import { runWithOrigin } from "../core/events.js";
import * as artifactsCore from "../core/artifacts.js";
import * as assetsCore from "../core/assets.js";
import * as bundlesCore from "../core/bundles.js";
import { describeDriver } from "../core/drivers/registry.js";
import * as bundleDocsCore from "../core/bundleDocs.js";
import { YapError, invalid, tooLarge, unauthorized } from "../core/errors.js";
import * as oauthCore from "../core/oauth.js";
import * as filesCore from "../core/files.js";
import * as grantsCore from "../core/grants.js";
import * as itemTypesCore from "../core/itemTypes.js";
import * as itemsCore from "../core/items.js";
import * as keysCore from "../core/keys.js";
import * as legacyHooks from "../core/legacyHooks.js";
import { ROLES } from "../core/roles.js";
import { propertyConfigSchema } from "../core/propertyConfig.js";
import * as runsCore from "../core/runs.js";
import * as schedulesCore from "../core/schedules.js";
import * as secretRequestsCore from "../core/secretRequests.js";
import * as serviceApprovalsCore from "../core/serviceApprovals.js";
import * as servicesCore from "../core/services.js";
import * as spacesCore from "../core/spaces.js";
import * as userDocsCore from "../core/userDocs.js";
import { headerSafeFilename } from "../core/util.js";
import * as usersCore from "../core/users.js";
import { verifyToken } from "../crypto.js";
import type { YapServer } from "../server.js";
import { buildOriginPage } from "../widgets/pages.js";
import { resolveCredential, scopeOf, type CredentialOutcome } from "../core/credential.js";
import { bearerFrom, requireSysadmin, requireUser } from "./auth.js";
import { serveEventFeed } from "./events.js";
import { contentRange, decideRange } from "./range.js";

type Handler = (c: Context, auth: CredentialOutcome) => Promise<Response>;

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw invalid("invalid request body", result.error.issues);
  }
  return result.data;
}

async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw invalid("request body must be valid JSON");
  }
}

/**
 * A body that may be absent entirely: running a service with no parameters
 * (and firing a legacy hook) is a bare POST, which `jsonBody` would reject.
 */
async function optionalJsonBody(c: Context): Promise<unknown> {
  const rawText = await c.req.text();
  if (!rawText) return {};
  try {
    return JSON.parse(rawText);
  } catch {
    throw invalid("request body must be valid JSON");
  }
}

function pageOpts(c: Context): { cursor?: string; limit?: string } {
  return { cursor: c.req.query("cursor"), limit: c.req.query("limit") };
}

function param(c: Context, name: string): string {
  const value = c.req.param(name);
  if (!value) throw invalid(`missing path parameter ${name}`);
  return value;
}

function parseContentLength(c: Context, maxBytes: number): number | undefined {
  const raw = c.req.header("content-length");
  if (raw === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw invalid("invalid content-length header");
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw invalid("invalid content-length header");
  }
  if (parsed > maxBytes) {
    throw tooLarge(`file exceeds the maximum size of ${maxBytes} bytes`);
  }
  return parsed;
}

function bytesFromChunk(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw invalid("request body must be bytes");
}

async function readBoundedBody(c: Context, maxBytes: number): Promise<Uint8Array> {
  const body = c.req.raw.body;
  if (!body) return new Uint8Array();

  const chunks: Uint8Array[] = [];
  let total = 0;
  const stream = body as ReadableStream<unknown> & AsyncIterable<unknown>;
  for await (const rawChunk of stream) {
    const chunk = bytesFromChunk(rawChunk);
    const nextTotal = total + chunk.byteLength;
    if (nextTotal > maxBytes) {
      await body.cancel().catch(() => {});
      throw tooLarge(`file exceeds the maximum size of ${maxBytes} bytes`);
    }
    chunks.push(chunk);
    total = nextTotal;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * fastmcp's HTTP bridge treats any Hono 404 response as "route not matched"
 * and discards its body. Domain-level 404s therefore write directly to the
 * underlying Node response (fastmcp passes it as Hono env) and hand the
 * bridge a dummy non-404 response it will skip because headers are sent.
 */
function sendDirect404(c: Context, body: unknown): Response | null {
  const outgoing = (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (!outgoing || outgoing.headersSent) return null;
  outgoing.writeHead(404, { "content-type": "application/json" });
  outgoing.end(JSON.stringify(body));
  return c.body(null, 204);
}

export function registerRestRoutes(server: YapServer): void {
  const app = server.mcp.getApp();
  const { db, config, logger, blob, registry } = server;
  const fileEnv: filesCore.FileEnv = { db, blob, config, logger };
  // `logger` rides along for the runs layer: a failed run's detail belongs in
  // the server log, since the row an agent reads keeps only the flat message.
  // `scheduler` rides along for schedule edits, which reload it; when it is not
  // running (YAP_SCHEDULER=off) the reload is a no-op and authoring works the same.
  const serviceEnv: servicesCore.ServiceEnv & runsCore.RunEnv & schedulesCore.ScheduleEnv = {
    db,
    blob,
    config,
    registry,
    logger,
    scheduler: server.scheduler,
  };

  const handle =
    (fn: Handler) =>
    async (c: Context): Promise<Response> => {
      try {
        // Resolve the presented credential once; every handler receives the
        // outcome. A token or a scoped key additionally runs inside its scope
        // context, so capability resolution deep in core sees the clamp.
        const auth = await resolveCredential(db, config, bearerFrom(c));
        const scoped = scopeOf(auth);
        // Changes this request makes are logged as REST's, by its user (none
        // for the sysadmin key or an anonymous page).
        const actorUserId = auth.kind === "user" || auth.kind === "token" ? auth.userId : null;
        return await runWithOrigin({ source: "rest", actorUserId }, () =>
          scoped ? runWithScope(scoped, () => fn(c, auth)) : fn(c, auth),
        );
      } catch (err) {
        if (err instanceof YapError) {
          if (err.httpStatus === 404) {
            const direct = sendDirect404(c, err.toBody());
            if (direct) return direct;
          }
          return c.json(err.toBody(), err.httpStatus as ContentfulStatusCode);
        }
        logger.error("unhandled REST error", err);
        return c.json({ error: { code: "internal", message: "internal error" } }, 500);
      }
    };

  // ---- Users (sysadmin key) -------------------------------------------------

  // deniedCapabilities passes through as given: core owns the capability
  // names, and its rejection lists the unknown ones and the allowed set.
  const createUserSchema = z.object({
    name: z.string(),
    externalId: z.string().nullish(),
    deniedCapabilities: z.unknown().optional(),
    email: z.string().nullish(),
    providerLoginOnly: z.boolean().optional(),
  });

  const userPatchSchema = z.strictObject({
    deniedCapabilities: z.unknown().optional(),
    email: z.unknown().optional(),
    providerLoginOnly: z.unknown().optional(),
  });

  app.post(
    "/v1/users",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      const body = parseBody(createUserSchema, await jsonBody(c));
      // With an initial key wherever one may be made: not where key login is
      // off for the instance, and not for a user created provider-login-only.
      const initialKey = config.keyLogin && body.providerLoginOnly !== true;
      const { created, ...result } = await usersCore.createUser(db, config, body, { initialKey });
      // 200 without a key: the externalId already named a user, nothing was created.
      return c.json(result, created ? 201 : 200);
    }),
  );

  app.get(
    "/v1/users",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      return c.json(await usersCore.listUsers(db, { ...pageOpts(c), externalId: c.req.query("externalId") }));
    }),
  );

  app.get(
    "/v1/users/:id",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      return c.json(await usersCore.getUser(db, param(c, "id")));
    }),
  );

  app.patch(
    "/v1/users/:id",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      const body = parseBody(userPatchSchema, await jsonBody(c));
      return c.json(await usersCore.updateUser(db, param(c, "id"), body));
    }),
  );

  app.delete(
    "/v1/users/:id",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      await usersCore.deleteUser(db, param(c, "id"), blob);
      return c.json({ deleted: true });
    }),
  );

  // ---- A user's keys (sysadmin key) ------------------------------------------

  // scope passes through as given: core owns its shape and words the refusals.
  const createKeySchema = z.object({ name: z.string().optional(), scope: z.unknown().optional() });

  app.post(
    "/v1/users/:id/keys",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      const body = parseBody(createKeySchema, await optionalJsonBody(c));
      return c.json(await keysCore.issueKeyForUser(db, config, param(c, "id"), body.name ?? "", body.scope), 201);
    }),
  );

  app.get(
    "/v1/users/:id/keys",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      return c.json({ data: await keysCore.listKeysForUser(db, param(c, "id")) });
    }),
  );

  app.delete(
    "/v1/users/:id/keys/:keyId",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      await keysCore.revokeKeyForUser(db, param(c, "id"), param(c, "keyId"));
      return c.json({ deleted: true });
    }),
  );

  // ---- A user's connected apps (sysadmin key) ----------------------------------
  //
  // Every OAuth grant of a user, key-backed or made after a provider login, and
  // revoking one. Works whatever the user's own account capabilities.

  app.get(
    "/v1/users/:id/oauth-grants",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      return c.json({ data: await oauthCore.listGrantsForUser(db, param(c, "id")) });
    }),
  );

  app.delete(
    "/v1/users/:id/oauth-grants/:grantId",
    handle(async (c, auth) => {
      requireSysadmin(auth);
      await oauthCore.revokeGrantForUser(db, param(c, "id"), param(c, "grantId"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Keys (self) ----------------------------------------------------------

  app.get(
    "/v1/whoami",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ ...(await usersCore.whoami(db, userId)), ...server.build });
    }),
  );

  app.post(
    "/v1/keys",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(createKeySchema, await jsonBody(c));
      return c.json(await keysCore.createKey(db, config, userId, body.name ?? "", body.scope), 201);
    }),
  );

  app.get(
    "/v1/keys",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await keysCore.listKeys(db, userId) });
    }),
  );

  app.post(
    "/v1/keys/:id/rotate",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await keysCore.rotateKey(db, config, userId, param(c, "id")));
    }),
  );

  app.delete(
    "/v1/keys/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await keysCore.deleteKey(db, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Connected apps (OAuth grants, self) -----------------------------------

  app.get(
    "/v1/oauth/grants",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await oauthCore.listUserGrants(db, userId) });
    }),
  );

  app.delete(
    "/v1/oauth/grants/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await oauthCore.revokeUserGrant(db, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Spaces ---------------------------------------------------------------

  const spaceCreateSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    keywords: z.string().optional(),
    context: z.string().optional(),
  });

  const spacePatchSchema = z.object({
    name: z.string().optional(),
    description: z.string().optional(),
    keywords: z.string().optional(),
    context: z.string().optional(),
  });

  app.post(
    "/v1/spaces",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(spaceCreateSchema, await jsonBody(c));
      return c.json(await spacesCore.createSpace(db, userId, body), 201);
    }),
  );

  app.get(
    "/v1/spaces",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await spacesCore.listSpacesWithRole(db, userId, pageOpts(c)));
    }),
  );

  app.get(
    "/v1/spaces/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const space = await spacesCore.getSpaceRow(db, param(c, "id"));
      if (!(await spacesCore.canReachSpace(db, userId, space))) {
        throw new YapError("not_found", `space ${space.id} not found`);
      }
      return c.json({ ...space, role: await spacesCore.spaceRole(db, userId, space) });
    }),
  );

  app.patch(
    "/v1/spaces/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(spacePatchSchema, await jsonBody(c));
      return c.json(await spacesCore.updateSpace(db, userId, param(c, "id"), body));
    }),
  );

  app.delete(
    "/v1/spaces/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await spacesCore.deleteSpace(db, userId, param(c, "id"), blob, logger);
      return c.json({ deleted: true });
    }),
  );

  // ---- Grants (on a space or a bundle) ---------------------------------------

  // A role, or (until 1.0) capabilities (a name or an array of them) with an effect;
  // the grantee by `userId` or `email`. Which go together is core's to refuse.
  const grantSchema = z.object({
    userId: z.string().optional(),
    email: z.string().optional(),
    role: z.enum(ROLES).optional(),
    capabilities: z.union([z.string(), z.array(z.string())]).optional(),
    effect: z.enum(["allow", "deny"]).optional(),
  });

  for (const [path, grantTarget] of [
    ["/v1/spaces/:id/grants", grantsCore.spaceGrantTarget],
    ["/v1/bundles/:id/grants", bundlesCore.bundleGrantTarget],
  ] as const) {
    app.post(
      path,
      handle(async (c, auth) => {
        const actorId = requireUser(auth);
        const body = parseBody(grantSchema, await jsonBody(c));
        const target = await grantTarget(db, param(c, "id"));
        return c.json(await grantsCore.grantAccess(db, actorId, target, body), 201);
      }),
    );

    app.get(
      path,
      handle(async (c, auth) => {
        const actorId = requireUser(auth);
        return c.json(await grantsCore.listGrants(db, actorId, await grantTarget(db, param(c, "id"))));
      }),
    );

    // Everything one person has here: ?userId= or ?email=.
    app.delete(
      path,
      handle(async (c, auth) => {
        const actorId = requireUser(auth);
        const target = await grantTarget(db, param(c, "id"));
        await grantsCore.removeAccess(db, actorId, target, { userId: c.req.query("userId"), email: c.req.query("email") });
        return c.json({ deleted: true });
      }),
    );

    app.delete(
      `${path}/:grantId`,
      handle(async (c, auth) => {
        const actorId = requireUser(auth);
        const target = await grantTarget(db, param(c, "id"));
        await grantsCore.deleteGrant(db, actorId, target, param(c, "grantId"));
        return c.json({ deleted: true });
      }),
    );
  }

  // ---- Bundles ---------------------------------------------------------------

  const propertyInputSchema = z.object({
    name: z.string(),
    datatype: z.enum(bundlesCore.DATATYPES),
    required: z.boolean().optional(),
    multi: z.boolean().optional(),
    config: propertyConfigSchema.optional(),
  });

  const bundleCreateSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    docs: z
      .array(z.object({ name: z.string(), content: z.string().optional(), autoload: z.boolean().optional() }))
      .optional(),
    itemTypes: z
      .array(z.object({ name: z.string(), properties: z.array(propertyInputSchema) }))
      .optional(),
  });

  app.post(
    "/v1/spaces/:id/bundles",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(bundleCreateSchema, await jsonBody(c));
      return c.json(await bundlesCore.createBundle(db, userId, param(c, "id"), body), 201);
    }),
  );

  app.get(
    "/v1/spaces/:id/bundles",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await bundlesCore.listBundles(db, userId, param(c, "id"), pageOpts(c)));
    }),
  );

  app.get(
    "/v1/bundles/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const ctx = await bundlesCore.getBundleContext(db, param(c, "id"));
      const role = await bundlesCore.requireBundleRole(db, userId, ctx);
      const itemTypes = (await itemTypesCore.listItemTypesUnchecked(db, ctx.bundle.id)).map(itemTypesCore.itemTypeView);
      const docs = (await bundleDocsCore.listDocsUnchecked(db, ctx.bundle.id)).map(bundleDocsCore.docInfoView);
      const artifacts = await artifactsCore.listArtifactsUnchecked(db, ctx.bundle.id);
      const assets = await assetsCore.listAssetsUnchecked(db, ctx.bundle.id);
      return c.json({ ...ctx.bundle, role, docs, artifacts, assets, itemTypes });
    }),
  );

  app.patch(
    "/v1/bundles/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ name: z.string().optional(), description: z.string().optional() }),
        await jsonBody(c),
      );
      return c.json(await bundlesCore.updateBundle(db, userId, param(c, "id"), body));
    }),
  );

  app.delete(
    "/v1/bundles/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await bundlesCore.deleteBundle(db, userId, param(c, "id"), blob, logger);
      return c.json({ deleted: true });
    }),
  );

  // ---- Docs ------------------------------------------------------------------

  app.post(
    "/v1/bundles/:id/docs",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ name: z.string(), content: z.string().optional(), autoload: z.boolean().optional() }),
        await jsonBody(c),
      );
      return c.json(await bundleDocsCore.createDoc(db, userId, param(c, "id"), body), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/docs",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await bundleDocsCore.listDocs(db, userId, param(c, "id")) });
    }),
  );

  app.get(
    "/v1/bundles/:id/docs/:docRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await bundleDocsCore.getDoc(db, userId, param(c, "id"), param(c, "docRef")));
    }),
  );

  app.patch(
    "/v1/bundles/:id/docs/:docRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string().optional(),
          content: z.string().optional(),
          autoload: z.boolean().optional(),
          edits: z.array(z.unknown()).optional(),
        }),
        await jsonBody(c),
      );
      if (body.content !== undefined && body.edits !== undefined) {
        throw invalid("content and edits are mutually exclusive");
      }
      const bundleId = param(c, "id");
      const docRef = param(c, "docRef");
      if (body.edits !== undefined) {
        return c.json(await bundleDocsCore.patchDoc(db, userId, bundleId, docRef, body.edits));
      }
      return c.json(
        await bundleDocsCore.updateDoc(db, userId, bundleId, docRef, {
          name: body.name,
          content: body.content,
          autoload: body.autoload,
        }),
      );
    }),
  );

  app.delete(
    "/v1/bundles/:id/docs/:docRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await bundleDocsCore.deleteDoc(db, userId, param(c, "id"), param(c, "docRef"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Artifacts -------------------------------------------------------------

  app.post(
    "/v1/bundles/:id/artifacts",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ name: z.string(), description: z.string(), html: z.string(), assets: z.array(z.unknown()).optional() }),
        await jsonBody(c),
      );
      return c.json(await artifactsCore.createArtifact(db, userId, param(c, "id"), body), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/artifacts",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await artifactsCore.listArtifacts(db, userId, param(c, "id")) });
    }),
  );

  app.get(
    "/v1/bundles/:id/artifacts/:artifactRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await artifactsCore.getArtifact(db, userId, param(c, "id"), param(c, "artifactRef")));
    }),
  );

  app.patch(
    "/v1/bundles/:id/artifacts/:artifactRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const { edits, assets, ...fields } = parseBody(
        z.object({
          name: z.string().optional(),
          description: z.string().optional(),
          html: z.string().optional(),
          assets: z.array(z.unknown()).optional(),
          edits: z.array(z.unknown()).optional(),
        }),
        await jsonBody(c),
      );
      const bundleId = param(c, "id");
      const ref = param(c, "artifactRef");
      if (edits !== undefined) {
        // Refused rather than dropped: edits patch the html, and only the asset list may change with it.
        if (Object.keys(fields).length > 0) {
          throw invalid("edits cannot be combined with name, description or html");
        }
        return c.json(await artifactsCore.patchArtifact(db, userId, bundleId, ref, edits, assets));
      }
      return c.json(await artifactsCore.updateArtifact(db, userId, bundleId, ref, { ...fields, assets }));
    }),
  );

  app.delete(
    "/v1/bundles/:id/artifacts/:artifactRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await artifactsCore.deleteArtifact(db, userId, param(c, "id"), param(c, "artifactRef"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Assets ------------------------------------------------------------------
  // Bodies go by the MCP tools' param names; the core checks each value.

  const assetBody = async (c: Context, fields: string[]) => {
    const shape = Object.fromEntries(fields.map((field) => [field, z.unknown().optional()]));
    return parseBody(z.strictObject(shape), await jsonBody(c));
  };
  const assetBytes = ["file", "content", "content_base64", "mime_type"];
  const importFields = ["source_bundle_id", "source_asset", "source_revision", "name", "description", "upgrade"];

  app.get(
    "/v1/bundles/:id/assets",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await assetsCore.listAssets(db, userId, param(c, "id")) });
    }),
  );

  app.post(
    "/v1/bundles/:id/assets",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = await assetBody(c, ["name", "description", ...assetBytes]);
      return c.json(await assetsCore.createAsset(fileEnv, userId, param(c, "id"), body as { name: unknown }), 201);
    }),
  );

  app.post(
    "/v1/bundles/:id/assets/import",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = (await assetBody(c, importFields)) as Parameters<typeof assetsCore.importAsset>[3];
      return c.json(await assetsCore.importAsset(fileEnv, userId, param(c, "id"), body), 201);
    }),
  );

  app.post(
    "/v1/bundles/:id/assets/sideload",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = await assetBody(c, ["url", "name", "integrity", "mime_type", "description", "upgrade"]);
      return c.json(await assetsCore.sideloadAsset(fileEnv, userId, param(c, "id"), body as Parameters<typeof assetsCore.sideloadAsset>[3]), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/assets/:assetRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await assetsCore.getAsset(db, userId, param(c, "id"), param(c, "assetRef")));
    }),
  );

  app.patch(
    "/v1/bundles/:id/assets/:assetRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = await assetBody(c, ["description", ...assetBytes]);
      return c.json(await assetsCore.updateAsset(fileEnv, userId, param(c, "id"), param(c, "assetRef"), body));
    }),
  );

  app.delete(
    "/v1/bundles/:id/assets/:assetRef",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await assetsCore.deleteAsset(fileEnv, userId, param(c, "id"), param(c, "assetRef"));
      return c.json({ deleted: true });
    }),
  );

  app.get(
    "/v1/bundles/:id/assets/:assetRef/revisions/:revision",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await assetsCore.readAsset(fileEnv, userId, param(c, "id"), param(c, "assetRef"), param(c, "revision")));
    }),
  );

  app.patch(
    "/v1/bundles/:id/assets/:assetRef/revisions/:revision",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const { shareable } = await assetBody(c, ["shareable"]);
      return c.json(await assetsCore.shareAsset(db, userId, param(c, "id"), param(c, "assetRef"), param(c, "revision"), shareable));
    }),
  );

  app.delete(
    "/v1/bundles/:id/assets/:assetRef/revisions/:revision",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await assetsCore.deleteAsset(fileEnv, userId, param(c, "id"), param(c, "assetRef"), param(c, "revision"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Item-types & properties -------------------------------------------------

  app.post(
    "/v1/bundles/:id/item-types",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ name: z.string(), properties: z.array(propertyInputSchema).optional() }),
        await jsonBody(c),
      );
      return c.json(itemTypesCore.itemTypeView(await itemTypesCore.createItemType(db, userId, param(c, "id"), body)), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/item-types",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: (await itemTypesCore.listItemTypes(db, userId, param(c, "id"))).map(itemTypesCore.itemTypeView) });
    }),
  );

  app.patch(
    "/v1/item-types/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(z.object({ name: z.string().optional() }), await jsonBody(c));
      await itemTypesCore.updateItemType(db, userId, param(c, "id"), body);
      return c.json({ updated: true });
    }),
  );

  app.delete(
    "/v1/item-types/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await itemTypesCore.deleteItemType(db, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

  app.post(
    "/v1/item-types/:id/properties",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(propertyInputSchema, await jsonBody(c));
      return c.json(itemTypesCore.propertyView(await itemTypesCore.addProperty(db, userId, param(c, "id"), body)), 201);
    }),
  );

  app.patch(
    "/v1/item-types/:id/properties/:propId",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string().optional(),
          required: z.boolean().optional(),
          multi: z.boolean().optional(),
          config: propertyConfigSchema.optional(),
          sortOrder: z.number().int().optional(),
        }),
        await jsonBody(c),
      );
      return c.json(
        itemTypesCore.propertyView(
          await itemTypesCore.updateProperty(db, userId, param(c, "id"), param(c, "propId"), body),
        ),
      );
    }),
  );

  app.delete(
    "/v1/item-types/:id/properties/:propId",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await itemTypesCore.deleteProperty(db, userId, param(c, "id"), param(c, "propId"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Items -------------------------------------------------------------------

  const filterSchema = z.object({
    property: z.string(),
    op: z.enum(itemsCore.FILTER_OPS),
    value: z.unknown(),
    quantifier: z.enum(itemsCore.QUANTIFIERS).optional(),
  });

  app.post(
    "/v1/bundles/:id/items",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ itemType: z.string(), items: z.array(z.record(z.string(), z.unknown())) }),
        await jsonBody(c),
      );
      return c.json({ data: await itemsCore.createItems(db, userId, param(c, "id"), body) }, 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/items",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const itemType = c.req.query("itemType") ?? c.req.query("item_type");
      const ids = c.req.query("ids");
      if (ids) {
        return c.json({ data: await itemsCore.getItems(db, userId, param(c, "id"), ids.split(",")) });
      }
      if (!itemType) throw invalid("itemType query parameter is required (or pass ids=)");
      let filters: itemsCore.ItemFilter[] | undefined;
      const filtersRaw = c.req.query("filters");
      if (filtersRaw) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(filtersRaw);
        } catch {
          throw invalid("filters must be a JSON array");
        }
        filters = parseBody(z.array(filterSchema), parsed) as itemsCore.ItemFilter[];
      }
      const sortProp = c.req.query("sort");
      const direction = (c.req.query("direction") as "asc" | "desc" | undefined) ?? "asc";
      return c.json(
        await itemsCore.queryItems(db, userId, param(c, "id"), {
          itemType,
          filters,
          ...(sortProp ? { sort: { property: sortProp, direction } } : {}),
          cursor: c.req.query("cursor"),
          limit: c.req.query("limit"),
        }),
      );
    }),
  );

  app.patch(
    "/v1/items/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          set: z.record(z.string(), z.unknown()).optional(),
          edits: z.record(z.string(), z.unknown()).optional(),
        }),
        await jsonBody(c),
      );
      if (Object.keys(body.set ?? {}).length === 0 && Object.keys(body.edits ?? {}).length === 0) throw invalid("at least one of set or edits is required");
      const itemId = param(c, "id");
      const bundleId = await itemsCore.getItemBundleId(db, itemId);
      const updated = await itemsCore.updateItems(db, userId, bundleId, [
        { id: itemId, set: body.set, edits: body.edits },
      ]);
      return c.json(updated[0]);
    }),
  );

  app.delete(
    "/v1/items/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const itemId = param(c, "id");
      const bundleId = await itemsCore.getItemBundleId(db, itemId);
      await itemsCore.deleteItems(db, userId, bundleId, [itemId]);
      return c.json({ deleted: true });
    }),
  );

  // ---- Files ----------------------------------------------------------------------

  app.get(
    "/v1/bundles/:id/files",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await filesCore.listFiles(fileEnv, userId, param(c, "id")) });
    }),
  );

  app.post(
    "/v1/bundles/:id/files/upload-request",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ name: z.string(), mime_type: z.string().optional(), size: z.number().int().optional() }),
        await jsonBody(c),
      );
      return c.json(await filesCore.requestUpload(fileEnv, userId, param(c, "id"), body), 201);
    }),
  );

  app.post(
    "/v1/bundles/:id/files/sideload",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ url: z.string(), name: z.string().optional(), mime_type: z.string().optional() }),
        await jsonBody(c),
      );
      return c.json(await filesCore.sideloadFile(fileEnv, userId, param(c, "id"), body), 201);
    }),
  );

  app.post(
    "/v1/files/:id/complete",
    handle(async (c, auth) => {
      const fileId = param(c, "id");
      const raw = c.req.header("content-length") === "0" || c.req.header("content-length") === undefined
        ? {}
        : await jsonBody(c);
      const body = parseBody(
        z.object({ name: z.string().optional(), mime_type: z.string().optional() }),
        raw ?? {},
      );
      // Widget path: a signed completion token minted at upload_request time
      // (the requester held edit_files then) authorizes the finalize step.
      const token = c.req.query("token");
      if (token) {
        const payload = verifyToken(token, config.masterKey);
        if (!payload || payload.scope !== "upload-complete" || payload.fileId !== fileId) {
          throw new YapError("unauthorized", "invalid or expired completion token");
        }
        return c.json(await filesCore.completeUploadSigned(fileEnv, fileId, body));
      }
      const userId = requireUser(auth);
      return c.json(await filesCore.completeUpload(fileEnv, userId, fileId, body));
    }),
  );

  app.get(
    "/v1/files/:id/link",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await filesCore.mintDownloadLink(fileEnv, userId, param(c, "id")));
    }),
  );

  app.patch(
    "/v1/files/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(z.object({ name: z.string() }), await jsonBody(c));
      return c.json(await filesCore.updateFile(fileEnv, userId, param(c, "id"), body));
    }),
  );

  app.delete(
    "/v1/files/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await filesCore.deleteFile(fileEnv, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Local-disk signed-token endpoints (the fs adapter's "presigning") ----------
  // Public routes gated solely by HMAC tokens minted after permission checks.

  /** Returns the token's expiry, in seconds since the epoch. */
  function requireFileToken(c: Context, scope: string, fileId: string): number {
    const payload = verifyToken(c.req.query("token") ?? "", config.masterKey);
    if (!payload || payload.scope !== scope || payload.fileId !== fileId) {
      throw new YapError("unauthorized", `invalid or expired ${scope} token`);
    }
    return payload.exp;
  }

  app.put(
    "/v1/files/:id/upload",
    handle(async (c) => {
      const fileId = param(c, "id");
      requireFileToken(c, "upload", fileId);
      parseContentLength(c, config.maxFileSizeBytes);
      const bytes = await readBoundedBody(c, config.maxFileSizeBytes);
      const { size } = await filesCore.storeUploadedBytes(fileEnv, fileId, bytes);
      return c.json({ uploaded: true, size });
    }),
  );

  // Serves whole files and single byte ranges, so browsers can stream and seek
  // audio and video (see rest/range.ts). Hono answers HEAD through this GET
  // handler and drops the body; the HEAD branch below makes sure no stream is
  // opened for it.
  app.get(
    "/v1/files/:id/download",
    handle(async (c) => {
      const fileId = param(c, "id");
      const expires = requireFileToken(c, "download", fileId);
      const info = await filesCore.describeDownload(fileEnv, fileId);
      const decision = decideRange({
        // Range is defined for GET only (RFC 9110, 14.2): HEAD describes the whole file.
        range: c.req.method === "HEAD" ? undefined : c.req.header("range"),
        ifRange: c.req.header("if-range"),
        size: info.size,
        etag: info.etag,
        lastModified: info.lastModified,
      });

      c.header("accept-ranges", "bytes");
      c.header("etag", info.etag);
      c.header("last-modified", info.lastModified.toUTCString());
      const range = contentRange(decision, info.size);
      if (range) c.header("content-range", range);
      if (decision.kind === "unsatisfiable") {
        c.header("content-length", "0");
        return c.body(null, 416);
      }

      // A browser may reuse bytes it already holds while the link is valid,
      // and never past it.
      const maxAge = Math.max(0, expires - Math.floor(Date.now() / 1000));
      c.header("cache-control", `private, max-age=${maxAge}`);

      c.header("content-type", info.mimeType || "application/octet-stream");
      // Default to inline so images/audio/video preview in place; ?download=1
      // forces an attachment so a Download action saves the file instead.
      const disposition = c.req.query("download") ? "attachment" : "inline";
      c.header("content-disposition", `${disposition}; filename="${headerSafeFilename(info.name)}"`);
      const partial = decision.kind === "partial";
      const length = partial ? decision.end - decision.start + 1 : info.size;
      c.header("content-length", String(length));
      const status = partial ? 206 : 200;
      if (c.req.method === "HEAD") return c.body(null, status);

      const { stream } = await filesCore.openDownloadStream(
        fileEnv,
        fileId,
        partial ? { start: decision.start, end: decision.end } : undefined,
      );
      return c.body(Readable.toWeb(stream) as ReadableStream, status);
    }),
  );

  // ---- Drivers (read-only: what services can be built from) -------------------

  // Any valid credential may read the installed drivers, the sysadmin key
  // included: a driver's contract and config schema carry no service values,
  // and a client needs them before it can author a service at all.
  const requireAnyCredential = (auth: CredentialOutcome): void => {
    if (auth.kind !== "sysadmin") requireUser(auth);
  };

  app.get(
    "/v1/drivers",
    handle(async (c, auth) => {
      requireAnyCredential(auth);
      return c.json({ data: registry.describeAll() });
    }),
  );

  app.get(
    "/v1/drivers/:name",
    handle(async (c, auth) => {
      requireAnyCredential(auth);
      return c.json(describeDriver(registry.get(param(c, "name"))));
    }),
  );

  // ---- Services (authored here with the whole config, secrets included; MCP ----
  // authors send settings only and get secrets entered through a secret form) --

  const serviceParamSpecs = z.array(servicesCore.serviceParamSpecSchema);
  // Pins are configuration, not parameters, and the runner String()s them
  // blindly — so the boundary accepts only the scalars core validates for.
  const servicePins = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
  // Shape only; the names are checked against the driver in core.
  const serviceActions = z.array(z.string());
  // A run's (or a schedule's) caller-supplied values; checked against the
  // action's declared params in core.
  const runParams = z.record(z.string(), z.unknown());

  app.post(
    "/v1/bundles/:id/services",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string(),
          description: z.string().optional(),
          driver: z.string().optional(),
          params: serviceParamSpecs.optional(),
          pins: servicePins.optional(),
          // null is the same as absent: no allowlist.
          actions: serviceActions.nullable().optional(),
          // Seconds; the range is checked in core. null = no clearing.
          clear_runs_after: z.number().nullable().optional(),
          // Shaped by the driver, not by this boundary: required here, checked
          // by the driver's own validateConfig (and validateConfigOnline).
          config: z.unknown(),
        }),
        await jsonBody(c),
      );
      return c.json(await servicesCore.createService(serviceEnv, userId, param(c, "id"), body), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/services",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await servicesCore.listServices(serviceEnv, userId, param(c, "id")) });
    }),
  );

  app.patch(
    "/v1/services/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string().optional(),
          description: z.string().optional(),
          params: serviceParamSpecs.optional(),
          // null clears the pin set; absent leaves it alone.
          pins: servicePins.nullable().optional(),
          // null clears the allowlist (every driver action); absent leaves it alone.
          actions: serviceActions.nullable().optional(),
          // Seconds; the range is checked in core. null = no clearing.
          clear_runs_after: z.number().nullable().optional(),
          // For a driver with a config schema: replaces the settings and merges
          // the secrets (a secret left out is kept, unless a setting that
          // decides where it is sent changes; null removes it).
          config: z.unknown().optional(),
        }),
        await jsonBody(c),
      );
      return c.json(await servicesCore.updateService(serviceEnv, userId, param(c, "id"), body));
    }),
  );

  app.delete(
    "/v1/services/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await servicesCore.deleteService(serviceEnv, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

  // A service written over MCP, or here with an OAuth token or a scoped key,
  // waits for a person. This opens the approve page for one, as MCP approval_request does; the page itself is where they decide.
  app.post(
    "/v1/services/:id/approval-request",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const serviceId = param(c, "id");
      const bundleId = await servicesCore.getServiceBundleId(db, serviceId);
      const { result } = await serviceApprovalsCore.requestApproval(serviceEnv, userId, bundleId, { service: serviceId });
      return c.json(result, 201);
    }),
  );

  app.post(
    "/v1/services/:id/run",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          action: z.string().optional(),
          params: runParams.optional(),
          wait_ms: z.number().int().min(0).optional(),
        }),
        await optionalJsonBody(c),
      );
      const serviceId = param(c, "id");
      const bundleId = await servicesCore.getServiceBundleId(db, serviceId);
      return c.json(
        await runsCore.runService(serviceEnv, userId, bundleId, {
          service: serviceId,
          source: "rest",
          action: body.action,
          params: body.params,
          // An absent wait stays absent — that is "don't wait", not "wait 0".
          waitMs: body.wait_ms === undefined ? undefined : runsCore.clampRunWait(config, body.wait_ms),
        }),
      );
    }),
  );

  app.get(
    "/v1/runs/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await runsCore.getRun(serviceEnv, userId, param(c, "id")));
    }),
  );

  app.get(
    "/v1/bundles/:id/runs",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(
        await runsCore.listRuns(serviceEnv, userId, param(c, "id"), {
          service: c.req.query("service"),
          ...pageOpts(c),
        }),
      );
    }),
  );

  // ---- Schedules (run_services; MCP has the same tools) -----------------------------

  app.post(
    "/v1/bundles/:id/schedules",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          // The service's id or name within this bundle.
          service: z.string(),
          action: z.string().optional(),
          params: runParams.optional(),
          cron: z.string(),
          timezone: z.string().optional(),
          enabled: z.boolean().optional(),
        }),
        await jsonBody(c),
      );
      return c.json(await schedulesCore.createSchedule(serviceEnv, userId, param(c, "id"), body), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/schedules",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({
        data: await schedulesCore.listSchedules(serviceEnv, userId, param(c, "id"), {
          service: c.req.query("service"),
        }),
      });
    }),
  );

  app.get(
    "/v1/schedules/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await schedulesCore.getSchedule(serviceEnv, userId, param(c, "id")));
    }),
  );

  app.patch(
    "/v1/schedules/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          action: z.string().optional(),
          params: runParams.optional(),
          cron: z.string().optional(),
          timezone: z.string().optional(),
          enabled: z.boolean().optional(),
        }),
        await jsonBody(c),
      );
      return c.json(await schedulesCore.updateSchedule(serviceEnv, userId, param(c, "id"), body));
    }),
  );

  app.delete(
    "/v1/schedules/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await schedulesCore.deleteSchedule(serviceEnv, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

  // ---- Legacy hook mounts (kept byte-compatible; a hook is an http service) -------
  //
  // Every hook was a service with the `http` driver, so these routes are pure
  // translation: `transport` is the service config, the driver is forced, and
  // the responses keep the old shapes — a flat `params` array with no driver or
  // action fields, and `{status, body}` from a fire. The translation itself
  // lives in core/legacyHooks.ts, shared with the MCP aliases; what is left
  // here is only the HTTP shape of it.

  app.post(
    "/v1/bundles/:id/hooks",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string(),
          description: z.string().optional(),
          params: serviceParamSpecs.optional(),
          transport: z.unknown(),
        }),
        await jsonBody(c),
      );
      const created = await servicesCore.createService(serviceEnv, userId, param(c, "id"), {
        name: body.name,
        description: body.description,
        driver: legacyHooks.LEGACY_DRIVER,
        params: body.params,
        config: body.transport,
      });
      return c.json(legacyHooks.toLegacyHookView(created), 201);
    }),
  );

  app.get(
    "/v1/bundles/:id/hooks",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const services = await servicesCore.listServices(serviceEnv, userId, param(c, "id"));
      // Only http services are hooks; a service on any other driver has no old
      // shape to be rendered in.
      return c.json({
        data: services.filter((s) => s.driver === legacyHooks.LEGACY_DRIVER).map(legacyHooks.toLegacyHookView),
      });
    }),
  );

  app.patch(
    "/v1/hooks/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string().optional(),
          description: z.string().optional(),
          params: serviceParamSpecs.optional(),
          transport: z.unknown().optional(),
        }),
        await jsonBody(c),
      );
      const hookId = param(c, "id");
      await legacyHooks.requireLegacyHook(db, userId, hookId, "edit_services");
      // The old contract: a transport replaces the whole config, headers
      // included, so a header left out of it is gone rather than kept.
      const updated = await servicesCore.updateService(
        serviceEnv,
        userId,
        hookId,
        { name: body.name, description: body.description, params: body.params, config: body.transport },
        { secrets: "replace" },
      );
      return c.json(legacyHooks.toLegacyHookView(updated));
    }),
  );

  app.delete(
    "/v1/hooks/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const hookId = param(c, "id");
      await legacyHooks.requireLegacyHook(db, userId, hookId, "edit_services");
      await servicesCore.deleteService(serviceEnv, userId, hookId);
      return c.json({ deleted: true });
    }),
  );

  app.post(
    "/v1/hooks/:id/fire",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ params: z.record(z.string(), z.unknown()).optional() }),
        await optionalJsonBody(c),
      );
      // The whole legacy fire — the http-only gate, the uncapped wait, and the
      // old error mapping — is one core call, shared with the `fire_hook` MCP
      // alias. A failure arrives as the driver's own verdict, thrown.
      const result = await legacyHooks.fireLegacyHook(serviceEnv, userId, param(c, "id"), body.params);
      return c.json(result as Record<string, unknown>);
    }),
  );

  // ---- Secret forms (public; gated solely by the form's signed token) -----------
  //
  // The secret-input widget posts here, from the host's frame or from its
  // origin page. The token is minted by secret_request for a caller holding
  // edit_services and opens the form; saving also needs the person's access
  // key in the body (never an OAuth token), since the agent can see the token.
  // The core enforces the login, single use, expiry and the rest. Token and
  // key travel in the body, so they stay out of access logs.

  app.post(
    "/v1/secret-requests/:id/submit",
    handle(async (c) => {
      const requestId = param(c, "id");
      const body = parseBody(
        z.object({
          token: z.string(),
          values: z.record(z.string(), z.unknown()),
          access_key: z.string().optional(),
          login_ticket: z.string().optional(),
        }),
        await jsonBody(c),
      );
      const payload = verifyToken(body.token, config.masterKey);
      if (!payload || payload.scope !== "secret-submit" || payload.requestId !== requestId) {
        throw unauthorized("this form has expired or its link is not valid: ask for a new one");
      }
      return c.json(
        await secretRequestsCore.submitSecrets(serviceEnv, requestId, body.values, {
          accessKey: body.access_key,
          loginTicket: body.login_ticket,
        }),
      );
    }),
  );

  // The widget in a host's frame fetches the form from here before showing it:
  // the data it was handed there came through the model.
  app.post(
    "/v1/secret-requests/:id/view",
    handle(async (c) => {
      const requestId = param(c, "id");
      const body = parseBody(z.object({ token: z.string() }), await jsonBody(c));
      const payload = verifyToken(body.token, config.masterKey);
      if (!payload || payload.scope !== "secret-submit" || payload.requestId !== requestId) {
        throw unauthorized("this form has expired or its link is not valid: ask for a new one");
      }
      return c.json(await secretRequestsCore.secretPageData(serviceEnv, requestId));
    }),
  );

  // ---- Approve pages (public; the token opens the page, a login decides) ---------
  //
  // The service-approve widget calls these, from the host's frame or from its
  // origin page. The token, minted by approval_request, lets it read the
  // service as the server has it and reject it. Approving also needs a user
  // access key in the body (never an OAuth token or a scoped key), whose user holds
  // edit_services on the bundle. Token and key travel in the body.

  const approvalToken = (requestId: string, token: string): void => {
    const payload = verifyToken(token, config.masterKey);
    if (!payload || payload.scope !== "service-approve" || payload.requestId !== requestId) {
      throw unauthorized("this approval page has expired or its link is not valid: ask for a new one");
    }
  };

  app.post(
    "/v1/service-approvals/:id/view",
    handle(async (c) => {
      const requestId = param(c, "id");
      const body = parseBody(z.object({ token: z.string() }), await jsonBody(c));
      approvalToken(requestId, body.token);
      return c.json(await serviceApprovalsCore.approvalView(serviceEnv, requestId));
    }),
  );

  app.post(
    "/v1/service-approvals/:id/decide",
    handle(async (c) => {
      const requestId = param(c, "id");
      const body = parseBody(
        z.object({
          token: z.string(),
          decision: z.enum(["approve", "reject"]),
          access_key: z.string().optional(),
          login_ticket: z.string().optional(),
          fingerprint: z.string().optional(),
        }),
        await jsonBody(c),
      );
      approvalToken(requestId, body.token);
      return c.json(
        await serviceApprovalsCore.decideApproval(serviceEnv, requestId, {
          decision: body.decision,
          accessKey: body.access_key,
          loginTicket: body.login_ticket,
          fingerprint: body.fingerprint,
        }),
      );
    }),
  );

  // ---- Origin-hosted widget pages (outside /v1; signed expiring tokens) -----------

  app.get(
    "/w/:widget",
    handle(async (c) => {
      const html = await buildOriginPage(
        { db, blob, config, registry },
        param(c, "widget"),
        c.req.query("token") ?? "",
      );
      return c.html(html);
    }),
  );

  // ---- Event feed ---------------------------------------------------------------

  // The change log, live: Server-Sent Events, or a long-poll for clients that
  // cannot stream. See rest/events.ts and docs/events-feed.md.
  app.get(
    "/v1/events",
    handle((c, auth) => serveEventFeed(c, auth, server)),
  );

  // ---- User docs ----------------------------------------------------------------

  app.post(
    "/v1/user-docs",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({ name: z.string(), content: z.string().optional(), autoload: z.boolean().optional() }),
        await jsonBody(c),
      );
      return c.json(await userDocsCore.createUserDoc(db, userId, body), 201);
    }),
  );

  app.get(
    "/v1/user-docs",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json({ data: await userDocsCore.listUserDocs(db, userId) });
    }),
  );

  app.get(
    "/v1/user-docs/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      return c.json(await userDocsCore.getUserDoc(db, userId, param(c, "id")));
    }),
  );

  app.patch(
    "/v1/user-docs/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      const body = parseBody(
        z.object({
          name: z.string().optional(),
          content: z.string().optional(),
          autoload: z.boolean().optional(),
          edits: z.array(z.unknown()).optional(),
        }),
        await jsonBody(c),
      );
      if (body.content !== undefined && body.edits !== undefined) {
        throw invalid("content and edits are mutually exclusive");
      }
      if (body.edits !== undefined) {
        return c.json(await userDocsCore.patchUserDoc(db, userId, param(c, "id"), body.edits));
      }
      return c.json(
        await userDocsCore.updateUserDoc(db, userId, param(c, "id"), {
          name: body.name,
          content: body.content,
          autoload: body.autoload,
        }),
      );
    }),
  );

  app.delete(
    "/v1/user-docs/:id",
    handle(async (c, auth) => {
      const userId = requireUser(auth);
      await userDocsCore.deleteUserDoc(db, userId, param(c, "id"));
      return c.json({ deleted: true });
    }),
  );

}
