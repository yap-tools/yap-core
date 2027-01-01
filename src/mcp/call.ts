/**
 * The second-tier catalog: tools dispatched through `call`, each a thin
 * adapter over the core (which enforces the capability gates itself). The
 * table also carries the metadata `load` and `load_bundle` use to advertise
 * the catalog. File and service tools register here in their milestones.
 */
import type { BlobStore } from "../blob/index.js";
import { DEFAULT_RUN_WAIT_CAP_MS, type YapConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { YapLogger } from "../logger.js";
import * as artifactsCore from "../core/artifacts.js";
import * as assetsCore from "../core/assets.js";
import * as bundlesCore from "../core/bundles.js";
import * as bundleDocsCore from "../core/bundleDocs.js";
import type { BundleDoc } from "../core/bundleDocs.js";
import { EDIT_OP_RULES, EDIT_OP_SHAPES } from "../core/textEdits.js";
import * as filesCore from "../core/files.js";
import * as grantsCore from "../core/grants.js";
import type { DriverRegistry } from "../core/drivers/registry.js";
import * as itemTypesCore from "../core/itemTypes.js";
import * as itemsCore from "../core/items.js";
import * as legacyHooks from "../core/legacyHooks.js";
import * as runsCore from "../core/runs.js";
import * as schedulesCore from "../core/schedules.js";
import * as secretRequestsCore from "../core/secretRequests.js";
import * as serviceApprovalsCore from "../core/serviceApprovals.js";
import * as servicesCore from "../core/services.js";
import * as spacesCore from "../core/spaces.js";
import type { PropertyConfig } from "../core/propertyConfig.js";
import { YapError } from "../core/errors.js";
import { currentScope } from "../core/authScope.js";
import { FeedSession, parseCursor, parseKinds, pollFeed, type EventHub, type FeedRequest } from "../core/eventFeed.js";
import { DEFAULT_EVENT_LIMIT, EVENT_KINDS } from "../core/events.js";
import { createLogger } from "../logger.js";
import {
  ARTIFACT_RETURNS,
  artifactReceipt,
  createdReceipt,
  docReceipt,
  docReturns,
  ITEMS_CREATED_RETURNS,
  ITEMS_UPDATED_RETURNS,
  parseReturnMode,
  updatedReceipt,
} from "./receipts.js";

/** A second-tier call targets either a bundle (the default) or its space. */
export type TargetKind = "bundle" | "space";

/** What an MCP caller is told about an error that is not a domain error. */
export const INTERNAL_ERROR_MESSAGE = "internal error";

export interface CallEnv {
  db: Db;
  config: YapConfig;
  blob: BlobStore;
  /** The installed drivers — what a service run resolves its driver against. */
  registry: DriverRegistry;
  /** Operator-side sink the runs layer writes a failed run's detail to. */
  logger?: YapLogger;
  /** Re-armed by schedule edits; absent in bare in-process callers. */
  scheduler?: schedulesCore.ScheduleReloader;
  /** The live feed's shared reader: what `list_events` and `wait_events` read through. */
  events: EventHub;
  userId: string;
  /** Always the call's space. */
  spaceId: string;
  /** The targeted bundle for bundle-scoped calls; "" for space-scoped calls. */
  bundleId: string;
  baseUrl: string;
}

export interface SecondTierResult {
  result: unknown;
  /** Widget pointer (ui:// resource + data) for hosts that render result UI. */
  _meta?: { widget: string; data: Record<string, unknown> };
}

export interface SecondTierTool {
  description: string;
  /** Capability the core enforces — advertised so agents can reason about access. */
  capability: string;
  /** Top-level call params accepted by this tool; nested payloads stay core-owned. */
  params?: Record<string, { required?: boolean }>;
  /** Which target(s) this tool operates on. Defaults to ["bundle"]. */
  targets?: TargetKind[];
  /** When present and false for this instance, the tool is left out of
   * everything that advertises the catalog. It stays callable, so a caller who
   * names it anyway gets the core's own refusal rather than "unknown tool". */
  offered?: (config: YapConfig) => boolean;
  /** The description an instance with key login switched off (core/keyLogin.ts) advertises instead, where `description` mentions access keys. */
  descriptionWithoutKeys?: string;
  handler: (env: CallEnv, params: Record<string, unknown>) => Promise<SecondTierResult>;
}

/** Maps a core BundleDoc row to the MCP view (autoload as boolean). */
const docView = (d: BundleDoc) => ({ ...d, autoload: d.autoload === 1 });

const noParams: Record<string, never> = {};
const idParam = { id: { required: true } };

function formatKeys(keys: string[]): string {
  return `[${keys.join(", ")}]`;
}

/** Levenshtein distance — inputs are short param names, so the O(n·m) table is fine. */
function editDistance(a: string, b: string): number {
  const dist = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dist[i]![0] = i;
  for (let j = 0; j <= b.length; j++) dist[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dist[i]![j] = Math.min(dist[i - 1]![j]! + 1, dist[i]![j - 1]! + 1, dist[i - 1]![j - 1]! + cost);
    }
  }
  return dist[a.length]![b.length]!;
}

/**
 * The expected param nearest a mistyped key, when one is close enough to be a
 * plausible fix. The threshold (a third of the longer name, min 1) covers
 * camelCase↔snake_case (itemType→item_type) and ordinary typos while staying
 * clear of unrelated names — case-insensitive so casing alone always matches.
 */
function suggestParam(key: string, expected: string[]): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  for (const name of expected) {
    const d = editDistance(key.toLowerCase(), name.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  if (best === undefined) return undefined;
  const threshold = Math.max(1, Math.floor(Math.max(key.length, best.length) / 3));
  return bestDist <= threshold ? best : undefined;
}

/**
 * Validates a call's params against the tool's declared set: rejects unknown
 * keys (with a did-you-mean suggestion when one is close) and enforces required
 * ones. Param names are canonical and there are no aliases — a wrong name earns
 * an actionable error, not silent coercion, so the caller learns the real name
 * rather than entrenching a private dialect.
 */
export function validateParams(toolName: string, tool: Pick<SecondTierTool, "params">, rawParams: Record<string, unknown>): void {
  const specs = tool.params ?? noParams;
  const expected = Object.keys(specs);
  const allowed = new Set(expected);

  const receivedKeys = Object.keys(rawParams);
  for (const key of receivedKeys) {
    if (!allowed.has(key)) {
      const suggestion = suggestParam(key, expected);
      throw new YapError(
        "invalid_request",
        `unknown param '${key}' for tool '${toolName}'; expected params: ${formatKeys(expected)}` +
          (suggestion ? `. Did you mean '${suggestion}'?` : ""),
      );
    }
  }

  // A required param must be present AND carry a value: `== null` catches both a
  // missing key and an explicit JSON null/undefined, so handlers can trust the
  // value rather than re-adding `?? ""` coercion (a null would otherwise reach
  // core as the string "null").
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.required && rawParams[name] == null) {
      throw new YapError(
        "invalid_request",
        `missing required param '${name}' (params.${name}) for tool '${toolName}'; received keys: ${formatKeys(receivedKeys)}`,
      );
    }
  }
}

/** Builds a grant target from the call's resource (bundle if present, else space). */
function grantTargetFor(env: CallEnv): Promise<grantsCore.GrantTarget> {
  return env.bundleId
    ? bundlesCore.bundleGrantTarget(env.db, env.bundleId)
    : grantsCore.spaceGrantTarget(env.db, env.spaceId);
}

/**
 * An agent's `wait_ms`, coerced and then clamped by `clampRunWait` (which
 * documents why adapters clamp and the core does not). The coercion stays here
 * because the error it raises is this surface's: an agent that sent nonsense
 * needs to be told so per call, not have it silently read as 0. An undefined
 * wait stays undefined — that is "don't wait", not "wait 0".
 */
function clampWaitMs(config: YapConfig, value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const ms = Number(value);
  if (!Number.isFinite(ms)) {
    throw new YapError("invalid_request", `wait_ms must be a number of milliseconds (got ${JSON.stringify(value)})`);
  }
  return runsCore.clampRunWait(config, ms);
}

/** The most events one `list_events`/`wait_events` answer holds. */
const MAX_EVENTS_PER_CALL = 500;

/**
 * The change log for one call: a bundle's events, or with no bundle all of the
 * space's. Reads through the same session and poll as the HTTP feed
 * (core/eventFeed.ts), so what a caller may see is decided in one place.
 * `waitMs` 0 answers at once; more waits for the first matching event.
 */
async function readFeed(env: CallEnv, params: Record<string, unknown>, waitMs: number) {
  const after = parseCursor(params.after, "after");
  const rawLimit = params.limit ?? DEFAULT_EVENT_LIMIT;
  const limit = Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS_PER_CALL) {
    throw new YapError("invalid_request", `limit must be a whole number from 1 to ${MAX_EVENTS_PER_CALL} (got ${JSON.stringify(rawLimit)})`);
  }
  const rawKinds = params.kinds;
  const kindList = rawKinds === undefined || rawKinds === null ? null
    : typeof rawKinds === "string" ? rawKinds.split(",")
    : Array.isArray(rawKinds) ? rawKinds.map(String)
    : null;
  if (rawKinds !== undefined && rawKinds !== null && kindList === null) {
    throw new YapError("invalid_request", "kinds must be an array of event kinds or a comma-separated string");
  }
  if (params.entity !== undefined && params.entity !== null && typeof params.entity !== "string") {
    throw new YapError("invalid_request", "entity must be an id (a string)");
  }
  const request: FeedRequest = {
    spaceIds: env.bundleId ? [] : [env.spaceId],
    bundleIds: env.bundleId ? [env.bundleId] : [],
    kinds: kindList ? parseKinds(kindList) : null,
    entityId: (params.entity as string | null | undefined) || null,
  };
  // Counts against the instance's feed limits, as a waiting HTTP long-poll does.
  const release = env.events.admit(env.userId);
  try {
    const session = await FeedSession.open(env.events, env.db, {
      userId: env.userId,
      scope: currentScope(),
      request,
      after,
      logger: env.logger ?? createLogger(),
    });
    try {
      const answer = await pollFeed(session, { after, waitMs, limit });
      return answer.reset ? { reset: true, oldest: answer.oldestId } : { events: answer.events, next: answer.next };
    } finally {
      session.close("done");
    }
  } finally {
    release();
  }
}

const EVENTS_PARAMS = { after: {}, kinds: {}, entity: {}, limit: {} };

const EVENTS_DOC =
  "The change log: what changed, never the new values. An event is {id, at, spaceId, bundleId, kind, op, entityId, itemTypeId, fields, status, actorUserId, source}: kind is " + EVENT_KINDS.join("|") + ", op is create|update|delete|status, entityId says which one, fields (item/doc/artifact/asset updates) names the properties that changed, status (runs) is the run's new status. Refetch the data with the normal tools (get_items, get_doc, get_artifact, get_run…). Events are kept for YAP_EVENT_RETENTION_DAYS (7 by default). Call it on a bundle (bundle_id) for that bundle's events, or without bundle_id for every bundle of the space plus the space's own. You get only the events you could read through the normal tools (item events need read_items, file events read_files, run events run_services, the rest any capability on the bundle); a bundle you cannot read is a not_found. Params: after — the cursor, the `next` of your last answer (leave out to start from now: you get no events, just a `next`); kinds — array of kinds to keep (default all); entity — only events about this id; limit — events per answer, 1–" + MAX_EVENTS_PER_CALL + " (default " + DEFAULT_EVENT_LIMIT + "). Returns {events, next}: always pass `next` back as `after`, not the last event's id, as `next` can move past events you may not see. If `after` is older than the oldest event kept it returns {reset: true, oldest}: you missed events, so reload what you track with the normal tools and start again from `after: oldest - 1`.";

/** How the ops behave, for the tools that patch one whole text. */
const EDIT_OP_NOTES =
  "search_replace errors unless there is exactly one match; all: true replaces every occurrence. insert_before/insert_after/delete splice at the raw character offset — newlines are your responsibility (to insert_before a line, include its trailing \\n in content). replace_lines/delete_lines are line-aware and handle newlines automatically.";

/** Said by every tool that writes an artifact's html. */
const ARTIFACT_DATA_RULE =
  "Data belongs in the bundle's items, never in the page: anyone who can read the bundle can read the html.";
const ARTIFACT_PAGE_RULE =
  "The page runs in a locked frame: inline script and style only, no handler attributes such as onclick= (set handlers from script), no network, no browser storage, no form submits, no alert or confirm. It reads and writes through await yap.call(op, params) (query_items, update_items, ...), starts the bundle's services and reads the runs with the ops run_service and get_run, shows an image with img.src = await yap.dataURL(ref), gets any other file as a Blob with await yap.file(ref), loads the assets it was saved with through await yap.script(name), await yap.style(name) and await yap.assetURL(name), and finds the item types, the viewer's role and the theme in yap.context. The guide has the rules, what a call returns and two examples. show_artifact opens the page for the user.";

const ARTIFACT_ASSETS_PARAM =
  'assets? (the bundle assets the page loads with yap.script, yap.style and yap.assetURL: the whole list, each a name or {name, revision}, revision a number or "latest"; ';

/** What everyone who publishes an asset is told. */
const ASSET_PUBLISH_RULE =
  "Everyone who can open the bundle can read the bytes, also those who may not read its files, and script runs with the rights of whoever opens a page that loads it.";
const ASSET_BYTES_PARAMS =
  `exactly one of file (a finalized file of this bundle, by id or file:// reference: its bytes are copied, and later changes to the file do not reach the asset; needs read_files), content (text) or content_base64, and mime_type? (default: the file's type, else by the name's extension). At most 1 MB. Types: ${assetsCore.ASSET_TYPES.join(", ")}. Script must be a classic script with everything it needs inside, not a module.`;
const ASSET_RETURNS = "Returns {id, name, revision, mimeType, size, sha256, shareable, imported, createdAt}.";
const assetBytesParams = { file: {}, content: {}, content_base64: {}, mime_type: {} };

export const secondTier: Record<string, SecondTierTool> = {
  query_items: {
    description:
      'Filtered, sorted, paginated item retrieval. Params: item_type (name or id), filters (array of {property, op, value, quantifier?}; AND-combined), sort ({property, direction} — property is a schema property name or the system timestamps createdAt/updatedAt), cursor, limit. Comparison ops: eq, neq, contains, gt, gte, lt, lte, in — e.g. filters: [{property: "status", op: "eq", value: "open"}, {property: "due", op: "lt", value: "2026-07-01"}]. A date filter value is YYYY-MM-DD or a timestamp with Z or an offset; on a day-precision date property (config {precision: "day"}) only YYYY-MM-DD. Anything else is refused (contains is the exception: a substring match on the stored text, e.g. "2026-11"). For multi-valued properties a comparison op takes quantifier any (default; some element matches) | all (every element matches) | none (no element matches); set ops match the value set directly: has (contains value), has_any (contains any of an array), has_all (contains all of an array), has_none (contains none of an array) — e.g. {property: "tags", op: "has_any", value: ["work", "urgent"]}.',
    capability: "read_items",
    params: {
      item_type: { required: true },
      filters: {},
      sort: {},
      cursor: {},
      limit: {},
    },
    handler: async (env, params) => {
      const page = await itemsCore.queryItems(env.db, env.userId, env.bundleId, {
        itemType: String(params.item_type),
        filters: params.filters as itemsCore.ItemFilter[] | undefined,
        sort: params.sort as itemsCore.ItemSort | undefined,
        cursor: params.cursor as string | undefined,
        limit: params.limit as number | undefined,
      });
      return { result: page };
    },
  },
  get_items: {
    description: "Fetch specific items by id. Params: ids (array of item ids).",
    capability: "read_items",
    params: { ids: { required: true } },
    handler: async (env, params) => ({
      result: await itemsCore.getItems(env.db, env.userId, env.bundleId, params.ids as string[]),
    }),
  },
  create_items: {
    description:
      'Batch-create items of an item-type with write-time validation. Params: item_type, items (array of {propertyName: value} objects; for a multi-valued property pass an array of values), return? — e.g. items: [{title: "Book travel", status: "open", tags: ["work", "urgent"]}]. A date value is YYYY-MM-DD or a timestamp with Z or an offset; on a day-precision date property (config {precision: "day"}) only YYYY-MM-DD, stored as sent. Anything else is refused. All-or-nothing per call: if any item is invalid or a write fails, none of them is created. ' + ITEMS_CREATED_RETURNS,
    capability: "edit_items",
    params: { item_type: { required: true }, items: { required: true }, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const items = await itemsCore.createItems(env.db, env.userId, env.bundleId, {
        itemType: String(params.item_type),
        items: params.items as Record<string, unknown>[],
      });
      return { result: mode === "full" ? items : createdReceipt(items) };
    },
  },
  update_items: {
    description:
      `Batch-update item values with set or edits (text ops take content). Params: updates — array of {id, set?, edits?}; return?. set: {propertyName: value | null} does a full property replacement (null clears an optional property). A date value is YYYY-MM-DD or a timestamp with Z or an offset; on a day-precision date property (config {precision: "day"}) only YYYY-MM-DD, stored as sent. Anything else is refused. edits: {propertyName: [op, ...]} applies surgical ops, in order, to a text property without replacing the whole value. The ops: ${EDIT_OP_SHAPES}. ${EDIT_OP_RULES} Example: edits: {log: [{op: "prepend", content: "2026-11-05 note\\n"}]}. insert_before/insert_after/delete splice at the raw character offset — newlines are your responsibility; replace_lines/delete_lines are line-aware. A property must not appear in both set and edits for the same item. All-or-nothing per call: if any update is invalid or a write fails, none of them is applied. ${ITEMS_UPDATED_RETURNS}`,
    capability: "edit_items",
    params: { updates: { required: true }, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const items = await itemsCore.updateItems(
        env.db,
        env.userId,
        env.bundleId,
        params.updates as itemsCore.ItemUpdateInput[],
      );
      return { result: mode === "full" ? items : updatedReceipt(items) };
    },
  },
  delete_items: {
    description: "Delete items by id. Params: ids (array of item ids).",
    capability: "edit_items",
    params: { ids: { required: true } },
    handler: async (env, params) => ({
      result: { deleted: await itemsCore.deleteItems(env.db, env.userId, env.bundleId, params.ids as string[]) },
    }),
  },
  get_doc: {
    description: "Read a single bundle doc by name or id. Returns id, name, content, autoload, createdAt, updatedAt. Params: id (the doc's name or id).",
    capability: "(bundle read access)",
    params: idParam,
    handler: async (env, params) => ({
      result: docView(await bundleDocsCore.getDoc(env.db, env.userId, env.bundleId, String(params.id))),
    }),
  },
  read_docs: {
    description:
      "Read bundle doc content. Params: ids? (array of doc ids or names; omit to read every doc). load_bundle lists what exists and inlines the autoloaded ones — use this for the rest.",
    capability: "(bundle read access)",
    params: { ids: {} },
    handler: async (env, params) => ({
      result: { data: (await bundleDocsCore.readDocs(env.db, env.userId, env.bundleId, params.ids as string[] | undefined)).map(docView) },
    }),
  },
  create_doc: {
    description:
      "Create a named doc in the bundle. Set autoload: true for binding operating instructions that load_bundle should always return in full. Params: name, content?, autoload?, return?. " + docReturns("get_doc"),
    capability: "edit_docs",
    params: { name: { required: true }, content: {}, autoload: {}, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const doc = await bundleDocsCore.createDoc(env.db, env.userId, env.bundleId, {
        name: String(params.name),
        content: params.content as string | undefined,
        autoload: params.autoload as boolean | undefined,
      });
      return { result: mode === "full" ? docView(doc) : docReceipt(doc) };
    },
  },
  update_doc: {
    description: "Update a doc. Params: id (the doc's name or id), name?, content?, autoload?, return?. " + docReturns("get_doc"),
    capability: "edit_docs",
    params: { ...idParam, name: {}, content: {}, autoload: {}, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const doc = await bundleDocsCore.updateDoc(env.db, env.userId, env.bundleId, String(params.id), {
        name: params.name as string | undefined,
        content: params.content as string | undefined,
        autoload: params.autoload as boolean | undefined,
      });
      return { result: mode === "full" ? docView(doc) : docReceipt(doc) };
    },
  },
  patch_doc: {
    description:
      `Surgically edit a bundle doc with text ops ({op: "append", content} and the like). Params: id (the doc's name or id), edits (array of ops, applied in order, all-or-nothing), return?. The ops: ${EDIT_OP_SHAPES}. ${EDIT_OP_RULES} Example: edits: [{op: "append", content: "\\n## Notes\\n"}]. ${EDIT_OP_NOTES} ${docReturns("get_doc")}`,
    capability: "edit_docs",
    params: { ...idParam, edits: { required: true }, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const doc = await bundleDocsCore.patchDoc(env.db, env.userId, env.bundleId, String(params.id), params.edits);
      return { result: mode === "full" ? docView(doc) : docReceipt(doc) };
    },
  },
  delete_doc: {
    description: "Delete a doc. Params: id (the doc's name or id).",
    capability: "edit_docs",
    params: idParam,
    handler: async (env, params) => {
      await bundleDocsCore.deleteDoc(env.db, env.userId, env.bundleId, String(params.id));
      return { result: { deleted: true } };
    },
  },
  get_artifact: {
    description:
      "Read a single artifact (a small HTML tool the bundle carries) by name or id. Returns id, name, description, html, createdAt, updatedAt and assets (what it has pinned: name, revision, mimeType). load_bundle lists the bundle's artifacts without their html. Params: id (the artifact's name or id).",
    capability: "(bundle read access)",
    params: idParam,
    handler: async (env, params) => ({
      result: await artifactsCore.getArtifact(env.db, env.userId, env.bundleId, String(params.id)),
    }),
  },
  create_artifact: {
    description:
      `Create an artifact in the bundle: a small HTML tool that works on the bundle's own items, such as a day sheet, a board or a chart (read help {topic: "artifacts"} before writing its html). Params: name (unique in the bundle), description (what it shows or does; agents choose an artifact by it), html (one self-contained page, at most 1 MB), ${ARTIFACT_ASSETS_PARAM}a name alone pins its newest revision), return?. ${ARTIFACT_PAGE_RULE} ${ARTIFACT_DATA_RULE} ${ARTIFACT_RETURNS}`,
    capability: "edit_bundles",
    params: { name: { required: true }, description: { required: true }, html: { required: true }, assets: {}, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const artifact = await artifactsCore.createArtifact(env.db, env.userId, env.bundleId, {
        name: params.name as string,
        description: params.description as string,
        html: params.html as string,
        assets: params.assets ?? undefined,
      });
      return { result: mode === "full" ? artifact : artifactReceipt(artifact) };
    },
  },
  update_artifact: {
    description:
      `Update an artifact (read help {topic: "artifacts"} before writing its html). Params: id (the artifact's name or id), name?, description?, html? (replaces the whole page, at most 1 MB; patch_artifact changes parts of it), ${ARTIFACT_ASSETS_PARAM}a name alone keeps the revision the artifact has, or pins the newest if it is new here; left out, nothing changes; [] removes all), return?. ${ARTIFACT_PAGE_RULE} ${ARTIFACT_DATA_RULE} ${ARTIFACT_RETURNS}`,
    capability: "edit_bundles",
    params: { ...idParam, name: {}, description: {}, html: {}, assets: {}, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const artifact = await artifactsCore.updateArtifact(env.db, env.userId, env.bundleId, String(params.id), {
        // An explicit null means "not given": none of these can be cleared.
        name: (params.name ?? undefined) as string | undefined,
        description: (params.description ?? undefined) as string | undefined,
        html: (params.html ?? undefined) as string | undefined,
        assets: params.assets ?? undefined,
      });
      return { result: mode === "full" ? artifact : artifactReceipt(artifact) };
    },
  },
  patch_artifact: {
    description:
      `Surgically edit an artifact's html with text ops, as patch_doc does for a doc (read help {topic: "artifacts"} before editing the html). Params: id (the artifact's name or id), edits (array of ops, applied in order, all-or-nothing), assets? (as in update_artifact; left out, the pinned revisions stay), return?. The ops: ${EDIT_OP_SHAPES}. ${EDIT_OP_RULES} Example: edits: [{op: "search_replace", search: "<h1>Today</h1>", replace: "<h1>This week</h1>"}]. ${EDIT_OP_NOTES} A patch that would leave the html over 1 MB is refused and changes nothing. ${ARTIFACT_DATA_RULE} ${ARTIFACT_RETURNS}`,
    capability: "edit_bundles",
    params: { ...idParam, edits: { required: true }, assets: {}, return: {} },
    handler: async (env, params) => {
      const mode = parseReturnMode(params.return);
      const artifact = await artifactsCore.patchArtifact(env.db, env.userId, env.bundleId, String(params.id), params.edits, params.assets ?? undefined);
      return { result: mode === "full" ? artifact : artifactReceipt(artifact) };
    },
  },
  delete_artifact: {
    description: "Delete an artifact. Params: id (the artifact's name or id).",
    capability: "edit_bundles",
    params: idParam,
    handler: async (env, params) => {
      await artifactsCore.deleteArtifact(env.db, env.userId, env.bundleId, String(params.id));
      return { result: { deleted: true } };
    },
  },
  list_assets: {
    description:
      "List the bundle's assets: script, style, images and fonts its artifacts' pages can share. Each with id, name, description, its newest revision, mimeType, size, and imported (copied from another bundle). load_bundle carries the same list. No params.",
    capability: "(bundle read access)",
    params: noParams,
    handler: async (env) => ({ result: { data: await assetsCore.listAssets(env.db, env.userId, env.bundleId) } }),
  },
  get_asset: {
    description:
      "Read about an asset, without its bytes (read_asset gives those). Returns id, name, description, createdAt, updatedAt and revisions, newest first: {revision, mimeType, size, sha256, shareable, imported, createdAt, usedBy: the artifacts that pin it}. A revision copied from a bundle where you may read files also has source, with newerRevision when a later one there can be imported; without that access you see only imported: true. A sideloaded revision has sourceUrl, its address without the query, if you hold edit_bundles. Params: id (the asset's name or id).",
    capability: "(bundle read access)",
    params: idParam,
    handler: async (env, params) => ({ result: await assetsCore.getAsset(env.db, env.userId, env.bundleId, String(params.id)) }),
  },
  read_asset: {
    description:
      "Read one revision's bytes, checked against their SHA-256: {name, revision, mimeType, size, sha256} with text (script and style) or base64 (images and fonts). It can be 1 MB, so read it only when you need what is inside. Params: id (the asset's name or id), revision? (default: the newest).",
    capability: "(bundle read access)",
    params: { ...idParam, revision: {} },
    handler: async (env, params) => ({
      result: await assetsCore.readAsset(env, env.userId, env.bundleId, String(params.id), params.revision),
    }),
  },
  create_asset: {
    description:
      `Publish an asset: script, style, an image or a font that the bundle's artifacts can load by name (read help {topic: "artifacts"} for how). ${ASSET_PUBLISH_RULE} Params: name (unique in the bundle and fixed; lowercase letters, digits, ".", "_", "-", e.g. "chart.js"), description?, ${ASSET_BYTES_PARAMS} An existing name is refused: update_asset adds a revision. ${ASSET_RETURNS}`,
    capability: "edit_bundles",
    params: { name: { required: true }, description: {}, ...assetBytesParams },
    handler: async (env, params) => ({
      result: await assetsCore.createAsset(env, env.userId, env.bundleId, params as { name: unknown }),
    }),
  },
  update_asset: {
    description:
      `Publish a new revision of an asset, or change its description. Earlier revisions stay as they are and artifacts keep the one they pinned: to move one, call update_artifact with assets: [{name, revision}, ...]. ${ASSET_PUBLISH_RULE} The new revision is not shareable. Params: id (the asset's name or id), description?, and for a new revision ${ASSET_BYTES_PARAMS} ${ASSET_RETURNS}`,
    capability: "edit_bundles",
    params: { ...idParam, description: {}, ...assetBytesParams },
    handler: async (env, { id, ...patch }) => ({
      result: await assetsCore.updateAsset(env, env.userId, env.bundleId, String(id), patch),
    }),
  },
  sideload_asset: {
    description:
      `Download a file from a public https URL and publish it as an asset, in one call: a browser library, a style, an image or a font. The server fetches it and no file is made in the bundle; pages then load the copy and never the URL. ${ASSET_PUBLISH_RULE}
Give the URL of one exact version and of the build made for browsers, one self-contained classic script, e.g. https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js. Never latest, a range (@4, ^4.4) or a URL without a version: what they answer with changes.
Script must have integrity, a digest of that exact file, which is checked before anything is published. Take it from a source you trust other than the URL: the project's own release notes or documentation for that version, or the user. These do NOT authenticate the file: a digest of the package's tarball (npm's dist.integrity), or one you or a tool computed from this same download. If you have no such digest, stop: do not publish, and ask the user for a trusted digest or a verified local file (then create_asset with file). Do not go round this with sideload_file. Give integrity for other types too when you have it.
To upgrade, do all of it again for the new exact version, with its own digest and upgrade: true; then move artifacts with update_artifact.
Same limits as sideload_file (plain GET, private addresses refused, also after a redirect, time and types), and 1 MB. Params: url (https), name (the asset's name here, e.g. "chart.js"), integrity (required for script: "sha256-", "sha384-" or "sha512-" and base64, as in an HTML integrity attribute), mime_type? (default: the response's Content-Type, else by the name's extension), description?, upgrade? (true: add it as the next revision of the asset of that name; otherwise the name must be free). The new revision is not shareable. ${ASSET_RETURNS}`,
    capability: "edit_bundles",
    params: { url: { required: true }, name: { required: true }, integrity: {}, mime_type: {}, description: {}, upgrade: {} },
    offered: (config) => config.sideloadEnabled,
    handler: async (env, params) => ({
      result: await assetsCore.sideloadAsset(env, env.userId, env.bundleId, params as Parameters<typeof assetsCore.sideloadAsset>[3]),
    }),
  },
  share_asset: {
    description:
      `Allow one revision of an asset to be imported into other bundles, in this space or another, or stop allowing it. Only on the user's word: ask first, naming the asset and revision. It lets nobody new find or read the asset; it lets people who can already read files here copy this revision to a bundle whose audience they decide. Stopping prevents later imports and does not reach copies already made. It governs imports in Yap only: whoever can read the bytes can take them elsewhere. Params: id (the asset's name or id), revision, shareable (true or false). ${ASSET_RETURNS}`,
    capability: "edit_bundles",
    params: { ...idParam, revision: { required: true }, shareable: { required: true } },
    handler: async (env, params) => ({
      result: await assetsCore.shareAsset(env.db, env.userId, env.bundleId, String(params.id), params.revision, params.shareable),
    }),
  },
  import_asset: {
    description:
      `Copy one revision of an asset from another bundle into this one (bundle_id is the destination). Before calling, tell the user who will be able to read the copy: everyone with access to the destination bundle, and that it stays there when the source is changed, unshared or deleted. You need edit_bundles here and read_files on the source bundle, and the revision must be shareable (share_asset, by someone with edit_bundles there); a source you cannot reach reads as not found. Script runs with the rights of whoever opens a page that loads it, so import only what the user trusts. The copy is not shareable, and nothing updates it by itself: to take a later revision, import that one with upgrade: true, then move artifacts to it with update_artifact. Params: source_bundle_id, source_asset (its name or id there), source_revision (a number), name (the asset's name here), description?, upgrade? (true: add it as the next revision of the asset of that name here; otherwise the name must be free). ${ASSET_RETURNS}`,
    capability: "edit_bundles",
    params: {
      source_bundle_id: { required: true },
      source_asset: { required: true },
      source_revision: { required: true },
      name: { required: true },
      description: {},
      upgrade: {},
    },
    handler: async (env, params) => ({
      result: await assetsCore.importAsset(env, env.userId, env.bundleId, params as Parameters<typeof assetsCore.importAsset>[3]),
    }),
  },
  delete_asset: {
    description:
      "Delete an asset with all its revisions, or only one of them. Refused with conflict while an artifact pins what would go; details.artifacts names them. Copies imported into other bundles stay. Params: id (the asset's name or id), revision? (only that one).",
    capability: "edit_bundles",
    params: { ...idParam, revision: {} },
    handler: async (env, params) => {
      await assetsCore.deleteAsset(env, env.userId, env.bundleId, String(params.id), params.revision);
      return { result: { deleted: true } };
    },
  },
  list_files: {
    description: "List the bundle's file records (finalized files: id, name, mime type, size). No params.",
    capability: "read_files",
    params: noParams,
    handler: async (env) => ({
      result: { data: await filesCore.listFiles(env, env.userId, env.bundleId) },
    }),
  },
  show_file: {
    description:
      "Display a stored file or URL. Params: ref — a file://{uuid} reference or a direct http(s) URL. Returns a fresh expiring link plus a media-card widget pointer; share the link, never a durable location. On a widget-capable host, render the card with show_widget(widget=\"media-card\", params=<this result>): pass this result (the same object as its _meta.data) as params, flat, not wrapped in {data: …} or the whole _meta. show_widget carries the CSP that lets the card load the file bytes; the in-band pointer/link is the fallback for hosts that don't render widgets.",
    capability: "read_files",
    params: { ref: { required: true } },
    handler: async (env, params) => {
      const result = await filesCore.showFile(env, env.userId, String(params.ref));
      return {
        result,
        _meta: { widget: "ui://yap/media-card", data: { ...result } },
      };
    },
  },
  upload_request: {
    description:
      "Phase 1 of the 3-step upload lifecycle (request → upload bytes → complete). Reserves a placeholder file record and returns, in the result JSON: upload_url (short-lived, single-use — PUT the bytes there, then call upload_complete), origin_upload_url (a momentary signed upload page — give this link to a human to upload from a browser; nothing else needed), file_id, and complete_url. A dropzone widget pointer also rides in the result _meta for widget-capable hosts, but the links above work everywhere. On a widget-capable host, render the dropzone with show_widget(widget=\"upload-dropzone\", params=<this result's _meta.data>) — {file_id, upload_url, complete_url, name}; leave name out only to let the file take the browser's filename — show_widget carries the CSP that lets the dropzone PUT bytes and finalize; otherwise hand a human origin_upload_url. Params: name (required), mime_type?, size? (declared, advisory).",
    capability: "edit_files",
    params: { name: { required: true }, mime_type: {}, size: {} },
    handler: async (env, params) => {
      const result = await filesCore.requestUpload(env, env.userId, env.bundleId, {
        name: String(params.name),
        mime_type: params.mime_type as string | undefined,
        size: params.size as number | undefined,
      });
      return {
        result,
        _meta: {
          widget: "ui://yap/upload-dropzone",
          data: {
            file_id: result.file_id,
            upload_url: result.upload_url,
            // The in-client dropzone finalizes by POSTing here after the PUT;
            // omitting it leaves every widget upload stuck in 'reserved'.
            complete_url: result.complete_url,
            origin_upload_url: result.origin_upload_url,
            // The requested name: with it the dropzone keeps it at finalize
            // instead of sending the browser's local filename.
            name: filesCore.cleanFileName(String(params.name)),
          },
        },
      };
    },
  },
  upload_complete: {
    description:
      "Headless finalize step after bytes are uploaded: reads the size authoritatively from storage and turns the placeholder into a finalized file. Params: file_id (as returned by upload_request), name?, mime_type?. (Widget-driven uploads finalize via the widget.)",
    capability: "edit_files",
    // Keeps file_id (not the normalized `id`) so it matches the field upload_request
    // hands back — the caller echoes that value straight in. Do not "normalize".
    params: { file_id: { required: true }, name: {}, mime_type: {} },
    handler: async (env, params) => ({
      result: await filesCore.completeUpload(env, env.userId, String(params.file_id), {
        name: params.name as string | undefined,
        mime_type: params.mime_type as string | undefined,
      }),
    }),
  },
  sideload_file: {
    description:
      "Store a file from a remote URL in one call: the server downloads it and returns the finalized file, so no upload step is needed and no bytes pass through you. Pass a direct link to the file itself, not a share or preview page — a page link stores the page's HTML. http(s) only, fetched with a plain GET: no credentials or headers can be supplied, and private or internal addresses are refused. The call blocks until the file is stored, within the instance's time, size and MIME limits. Params: url (required), name? (default: taken from the response, else from the URL), mime_type? (default: the response's Content-Type). The result has the same shape as upload_complete's; its mimeType and size show what was actually stored — check them.",
    capability: "edit_files",
    params: { url: { required: true }, name: {}, mime_type: {} },
    offered: (config) => config.sideloadEnabled,
    handler: async (env, params) => ({
      result: await filesCore.sideloadFile(env, env.userId, env.bundleId, {
        // Passed through untyped: the core says what is wrong with each.
        url: params.url as string,
        name: params.name as string | undefined,
        mime_type: params.mime_type as string | undefined,
      }),
    }),
  },
  update_file: {
    description:
      "Rename a file (finalized or still reserved) without re-uploading it. Only the record changes: the bytes and every file://{uuid} reference to it stay as they are. Download links minted after the rename carry the new filename; a link already handed out may keep the old one until it expires. Params: id (the file id), name (required). Returns the file as list_files shows it.",
    capability: "edit_files",
    params: { id: { required: true }, name: { required: true } },
    handler: async (env, params) => ({
      result: await filesCore.updateFile(env, env.userId, String(params.id), { name: String(params.name) }),
    }),
  },
  delete_file: {
    description: "Delete a file record and its stored bytes immediately. Params: id (the file id).",
    capability: "edit_files",
    params: { id: { required: true } },
    handler: async (env, params) => {
      await filesCore.deleteFile(env, env.userId, String(params.id));
      return { result: { deleted: true } };
    },
  },
  run_service: {
    description:
      'Start a run of one of the bundle\'s services, supplying values for its declared (allowlisted) parameters only — you cannot add, rename, or inject anything else, and you never see the service\'s configuration. Returns the run — poll get_run until status is terminal (succeeded|failed). wait_ms (max ' +
      `${DEFAULT_RUN_WAIT_CAP_MS}` +
      ') folds the first poll into the dispatch: the run comes back already finished if it lands inside that window, and keeps going on the server if it does not. Params: "id" — the service\'s name or id (both are in load_bundle); "action" — which of the service\'s actions to run (omit when it has only one); "params" — an object of the declared parameter values, nested, NOT alongside id; "wait_ms". Example: {id: "notify", params: {message: "deploy finished", channel: "ops"}, wait_ms: 5000}. A failed run is a returned record with status "failed" and an error string, not a call error — read run.status before reporting success. A service with clear_runs_after (load_bundle and get_service show it, in seconds) has each run\'s params and result cleared that long after the run finishes (clearsAt on the run): read the result before then, and do not run an action with side effects again because its result was cleared. too_many_requests means you have too many runs going (details.limit) and none was started: wait for one to finish, then try again.',
    capability: "run_services",
    params: { id: { required: true }, action: {}, params: {}, wait_ms: {} },
    handler: async (env, params) => ({
      result: await runsCore.runService(env, env.userId, env.bundleId, {
        service: String(params.id),
        source: "mcp",
        action: params.action as string | undefined,
        params: params.params as Record<string, unknown> | undefined,
        waitMs: clampWaitMs(env.config, params.wait_ms),
      }),
    }),
  },
  get_run: {
    description:
      "Read one of the targeted bundle's runs back: its status, the parameters it was given, the result or error, and its bundle I/O trail. A run of another bundle is not_found. Poll this after run_service until status is succeeded or failed. clearsAt, on a finished run, says when its params and result will be cleared; a run with clearedAt had them cleared then, so its params are {} and its result null whatever they were, while status, error and the trail stand. It did run: do not run an action with side effects again to get the result back. Params: id (the run id run_service returned).",
    capability: "run_services",
    params: idParam,
    handler: async (env, params) => ({
      result: await runsCore.getRunInBundle(env, env.userId, env.bundleId, String(params.id)),
    }),
  },
  list_runs: {
    description:
      "List the targeted bundle's runs, newest first, as {data, nextCursor}. A run with clearedAt had its params and result cleared (see get_run). Params: service (name or id — only that service's runs), cursor, limit.",
    capability: "run_services",
    params: { service: {}, cursor: {}, limit: {} },
    handler: async (env, params) => ({
      result: await runsCore.listRuns(env, env.userId, env.bundleId, {
        service: params.service as string | undefined,
        cursor: params.cursor as string | undefined,
        limit: params.limit as number | undefined,
      }),
    }),
  },
  list_events: {
    description: "Read the change log after a cursor, without waiting. " + EVENTS_DOC,
    capability: "(per event: read_items, read_files, run_services or any capability on the bundle)",
    params: EVENTS_PARAMS,
    targets: ["bundle", "space"],
    handler: async (env, params) => ({ result: await readFeed(env, params, 0) }),
  },
  wait_events: {
    description:
      "Wait for the next change instead of polling. Returns as soon as at least one matching event exists after the cursor, else after wait_ms with no events and the same `next`; call it again with that `next` in a loop. Params as list_events, plus wait_ms (default and maximum: the server's run wait cap, 25000 by default). To wait for a run to finish: take a cursor first (list_events with no params gives `next`), start the run, then call wait_events with kinds [\"run\"], entity the run id and that cursor as after; each answer's events have status (running, succeeded, failed), so loop until it is terminal. That is one call per status change instead of get_run polling; read the run itself with get_run. " +
      EVENTS_DOC,
    capability: "(per event: read_items, read_files, run_services or any capability on the bundle)",
    params: { ...EVENTS_PARAMS, wait_ms: {} },
    targets: ["bundle", "space"],
    handler: async (env, params) => ({
      result: await readFeed(env, params, clampWaitMs(env.config, params.wait_ms) ?? env.config.runWaitCapMs),
    }),
  },
  list_schedules: {
    description:
      "List the targeted bundle's schedules: each runs one service action on a cron (5-field, in its IANA timezone) as its owner, the user who created it. Shows the stored params, whether it is enabled, when it last fired and is next due, its last run id (read it with get_run), the last error or the reason it disabled itself, and the last tick skipped because the previous run was still going. Params: service (name or id — only that service's schedules).",
    capability: "run_services",
    params: { service: {} },
    handler: async (env, params) => ({
      result: await schedulesCore.listSchedules(env, env.userId, env.bundleId, {
        service: params.service as string | undefined,
      }),
    }),
  },
  create_schedule: {
    description:
      'Schedule one of the bundle\'s services: it will run on a cron, as you, with the params given here — the same declared (allowlisted) parameters run_service takes, checked now exactly as a run checks them. Every fire re-checks that you still hold run_services; if you lose it the schedule disables itself and says why. A tick while this schedule\'s previous run is still going is skipped. Returns the schedule, with when it is next due. Params: "service" — the service\'s name or id; "action" (omit when it has only one); "params" — an object of declared parameter values; "cron" — 5-field (minute hour day-of-month month day-of-week), e.g. "0 7 * * 1-5"; "timezone" — IANA name, default UTC; "enabled" (default true). Example: {service: "notify", params: {message: "standup"}, cron: "0 9 * * 1-5", timezone: "Europe/Copenhagen"}.',
    capability: "run_services",
    params: { service: { required: true }, action: {}, params: {}, cron: { required: true }, timezone: {}, enabled: {} },
    handler: async (env, params) => ({
      // Passed through untyped: the core says what is wrong with each.
      result: await schedulesCore.createSchedule(env, env.userId, env.bundleId, {
        service: params.service as string,
        action: params.action as string | undefined,
        params: params.params as Record<string, unknown> | undefined,
        cron: params.cron as string,
        timezone: params.timezone as string | undefined,
        enabled: params.enabled as boolean | undefined,
      }),
    }),
  },
  update_schedule: {
    description:
      "Change a schedule: any of action, params (replaces the stored object), cron, timezone, enabled. The service it runs is fixed — schedule another service with create_schedule. Only the schedule's owner (the user who created it, whom it runs as) may change what or when it runs or turn it back on; anyone else with run_services may only disable it (enabled: false). Re-enabling clears the last error. Params: id (the schedule id), action, params, cron, timezone, enabled.",
    capability: "run_services",
    params: { id: { required: true }, action: {}, params: {}, cron: {}, timezone: {}, enabled: {} },
    // Access is decided by the schedule's own bundle; the bundle_id this call
    // targets only routes it.
    handler: async (env, params) => ({
      result: await schedulesCore.updateSchedule(env, env.userId, String(params.id), {
        action: params.action as string | undefined,
        params: params.params as Record<string, unknown> | undefined,
        cron: params.cron as string | undefined,
        timezone: params.timezone as string | undefined,
        enabled: params.enabled as boolean | undefined,
      }),
    }),
  },
  delete_schedule: {
    description:
      "Delete a schedule. Its past runs stay in the run log. Anyone with run_services on the bundle may delete any of its schedules. Params: id (the schedule id).",
    capability: "run_services",
    params: idParam,
    handler: async (env, params) => {
      await schedulesCore.deleteSchedule(env, env.userId, String(params.id));
      return { result: { deleted: true } };
    },
  },
  fire_hook: {
    description:
      'Deprecated alias for run_service (kept until 1.0): starts a run and waits like the old synchronous hook fire. Prefer run_service. Two params: "id" — the service\'s name or id; and "params" — an object of its declared parameter values, nested, NOT alongside id. Returns the raw response status and body on success; a failure arrives as a call error rather than as a run record.',
    capability: "run_services",
    params: { id: { required: true }, params: {} },
    // A fire is synchronous by contract, so this internal caller waits past the
    // action's own budget (deliberately uncapped) and always has a terminal run
    // to translate into the old shape: the result on success, a thrown error —
    // matching today's per-call error shape — on failure.
    // The alias speaks the old http-only shape: a service on any other driver
    // is not a hook, and reports as a per-call not_found rather than being
    // fired through a contract that cannot describe its result. Gate, wait and
    // error mapping are the core's, shared with `POST /v1/hooks/:id/fire`; a
    // failure arrives thrown, carrying the driver's own verdict.
    handler: async (env, params) => ({
      result: await legacyHooks.fireLegacyHook(
        env,
        env.userId,
        String(params.id),
        params.params as Record<string, unknown> | undefined,
        env.bundleId,
      ),
    }),
  },

  // ---- Service authoring (edit_services) -----------------------------------------
  // Settings only: a secret value is refused, and secrets reach the server
  // through secret_request's one-off form, typed in by a human. Driver checks
  // that need a secret wait until it is entered (see services.ts).
  get_service: {
    description:
      "Read one service in full: id, name, description, driver, actions, approved (false while it waits for a person: see approval_request), clear_runs_after (seconds after a run finishes until its params and result are cleared; null = they stay until the run is pruned), plus — for a caller holding edit_services on the bundle — the record's params, pins, settings (the config without its secrets) and secretsSet (which secret paths hold a value; never a value), approvedAt and approvedBy. Anyone else gets the listing view load_bundle shows. settings and secretsSet are null when the service keeps its config as one sealed secret (a driver without a config schema): that config, params, pins, actions and clear_runs_after can only be changed over REST, its name and description with update_service too. Read a service with this before update_service. Params: id (the service's name or id).",
    capability: "(bundle read access)",
    params: idParam,
    handler: async (env, params) => ({
      result: await servicesCore.getService(env, env.userId, env.bundleId, String(params.id)),
    }),
  },
  create_service: {
    description:
      'Create a service in the bundle from one of the installed drivers (list_drivers shows each one\'s actions and config schema). Params: name, driver? (default "http"), description?, params? (parameter specs [{name, description?, required?}] — for http, the {{placeholders}} its template uses), pins? ({param: fixed scalar}, hidden from runners), actions? (allowlist of the driver\'s action names; omit for all), clear_runs_after? (whole seconds, at least 60: that long after a run finishes, its params and result are cleared, for a service that returns private content; the record that it ran stays, with its error and trail; omit to keep them until the run is pruned), settings (the driver\'s config WITHOUT any secret: a value at a path the driver marks secret is refused). Secrets are never sent here: after creating, call secret_request so the user types them into a one-off form that goes straight to the server. The driver\'s config checks run now with the missing secrets treated as filled in; checks that need the real secrets run when they are entered. A driver without a config schema cannot be authored over MCP. A driver that writes items or files into the bundle also needs edit_items / edit_files. The new service is off until a person approves it: after entering its secrets, call approval_request. Returns the service as get_service shows it. Example: {name: "notify", driver: "http", params: [{name: "text", required: true}], settings: {url: "https://api.example.com/notify", method: "POST", headers: {}, body_json: {text: "{{text}}"}}}, then secret_request {id: "notify", paths: ["headers.authorization"]}, then approval_request {id: "notify"}.',
    capability: "edit_services",
    params: {
      name: { required: true },
      driver: {},
      description: {},
      params: {},
      pins: {},
      actions: {},
      clear_runs_after: {},
      settings: { required: true },
    },
    handler: async (env, params) => ({
      // Passed through untyped: the core says what is wrong with each.
      result: await servicesCore.createService(
        env,
        env.userId,
        env.bundleId,
        {
          name: params.name as string,
          driver: params.driver as string | undefined,
          description: params.description as string | undefined,
          params: params.params as servicesCore.ServiceParamSpec[] | undefined,
          pins: params.pins as servicesCore.ServicePins | undefined,
          actions: params.actions as string[] | null | undefined,
          clear_runs_after: params.clear_runs_after as number | null | undefined,
          config: params.settings,
        },
        { authoring: "mcp" },
      ),
    }),
  },
  update_service: {
    description:
      "Change a service. Params: id (name or id), and any of name, description, params (replaces the specs), pins (replaces the set; null clears it), actions (replaces the allowlist; null = every action), clear_runs_after (seconds, as on create_service; null removes it; runs already started keep the value they started with), settings. settings replaces the stored settings whole, so send what get_service returned, edited: a secret is kept as long as the object holding it is still in the settings, and dropping that object drops its secrets; null at a secret path removes that secret. Changing a setting a secret is bound to (where it is sent: an http url, a mail server — see boundTo in list_drivers) drops that secret too (the result lists it in secretsDropped), and the user enters it again through secret_request. A secret value is refused, as on create_service: change a secret with secret_request. A service whose config is one sealed secret (get_service shows settings: null) takes a new name, description or both here, which leaves its config, secrets and approval as they are; send nothing else in that call, since any other field, even null or unchanged, refuses the whole call. The rest of such a service is changed over REST. A change to params, pins, actions, clear_runs_after or settings that makes the service differ from what is stored turns it off until a person approves it again (approval_request); name and description do not. Returns the service as get_service shows it.",
    capability: "edit_services",
    params: { id: { required: true }, name: {}, description: {}, params: {}, pins: {}, actions: {}, clear_runs_after: {}, settings: {} },
    handler: async (env, params) => {
      const serviceId = await servicesCore.resolveServiceId(env.db, env.bundleId, String(params.id));
      return {
        result: await servicesCore.updateService(
          env,
          env.userId,
          serviceId,
          {
            name: params.name as string | undefined,
            description: params.description as string | undefined,
            params: params.params as servicesCore.ServiceParamSpec[] | undefined,
            pins: params.pins as servicesCore.ServicePins | null | undefined,
            actions: params.actions as string[] | null | undefined,
            clear_runs_after: params.clear_runs_after as number | null | undefined,
            config: params.settings,
          },
          { authoring: "mcp" },
        ),
      };
    },
  },
  delete_service: {
    description:
      "Delete a service, with its schedules, its open secret forms and approval pages. Its past runs stay in the run log. Params: id (the service's name or id).",
    capability: "edit_services",
    params: idParam,
    handler: async (env, params) => {
      const serviceId = await servicesCore.resolveServiceId(env.db, env.bundleId, String(params.id));
      await servicesCore.deleteService(env, env.userId, serviceId);
      return { result: { deleted: true } };
    },
  },
  secret_request: {
    description:
      "Ask the user for a service's secrets through a one-off form, so they go from the human straight to the server and never through you. Params: id (the service's name or id), paths? (the secret paths to ask for; omit for the ones the service still lacks, e.g. [\"pass\"] for a mail service on a password, or its two oauth2 secrets for one with an oauth2 block; a map path is named with its key, e.g. [\"headers.authorization\"] for http). Returns request_id, the fields (path, label, description, and whether each is already set — never a value), expires_in, and origin_url — a signed page with the form: give this link to the user. A secret-input widget pointer rides in _meta for widget-capable hosts: render it with show_widget(widget=\"secret-input\", params=<this result's _meta.data>). Saving needs the user's own login, through a login provider the operator configured or with a full access key (never an OAuth token or a scoped key), so you cannot fill the form in yourself. The form takes one successful submission and expires like an upload link; submitting sets the listed paths only. Afterwards, get_service's secretsSet shows what is set. Needs edit_services.",
    descriptionWithoutKeys:
      "Ask the user for a service's secrets through a one-off form, so they go from the human straight to the server and never through you. Params: id (the service's name or id), paths? (the secret paths to ask for; omit for the ones the service still lacks, e.g. [\"pass\"] for a mail service on a password, or its two oauth2 secrets for one with an oauth2 block; a map path is named with its key, e.g. [\"headers.authorization\"] for http). Returns request_id, the fields (path, label, description, and whether each is already set — never a value), expires_in, and origin_url — a signed page with the form: give this link to the user. A secret-input widget pointer rides in _meta for widget-capable hosts: render it with show_widget(widget=\"secret-input\", params=<this result's _meta.data>). Saving needs the user's own login, through a login provider the operator configured (never an OAuth token), so you cannot fill the form in yourself. The form takes one successful submission and expires like an upload link; submitting sets the listed paths only. Afterwards, get_service's secretsSet shows what is set. Needs edit_services.",
    capability: "edit_services",
    params: { id: { required: true }, paths: {} },
    handler: async (env, params) => {
      const { result, form } = await secretRequestsCore.requestSecrets(env, env.userId, env.bundleId, {
        service: String(params.id),
        paths: params.paths,
      });
      return { result, _meta: { widget: "ui://yap/secret-input", data: { ...form } } };
    },
  },
  approval_request: {
    description:
      "Ask a person to approve a service you created or changed. A service written over MCP is off until a person approves it: run_service and schedules refuse it, and get_service and load_bundle show approved: false. Changing its params, pins, actions, clear_runs_after or settings over MCP puts it back to waiting; renaming it, or entering secrets through secret_request, does not. Params: id (the service's name or id). Returns request_id, the service, expires_in, and origin_url, a signed page that shows the person exactly what they approve (where data goes, the actions, params, pins, settings, when its runs are cleared, and which secrets are set) with Approve and Reject: give this link to the user. A service-approve widget pointer rides in _meta for widget-capable hosts: render it with show_widget(widget=\"service-approve\", params=<this result's _meta.data>). Approving needs the person to log in, through a login provider the operator configured or with one of their full access keys, and to hold edit_services on the bundle; the link alone is not enough, and an OAuth token or a scoped key is never accepted, so you cannot approve it yourself. Never ask the user to paste an access key into the chat. Enter secrets before asking, so the person sees them as set. The page takes one decision and expires like a secret form. Needs edit_services.",
    descriptionWithoutKeys:
      "Ask a person to approve a service you created or changed. A service written over MCP is off until a person approves it: run_service and schedules refuse it, and get_service and load_bundle show approved: false. Changing its params, pins, actions, clear_runs_after or settings over MCP puts it back to waiting; renaming it, or entering secrets through secret_request, does not. Params: id (the service's name or id). Returns request_id, the service, expires_in, and origin_url, a signed page that shows the person exactly what they approve (where data goes, the actions, params, pins, settings, when its runs are cleared, and which secrets are set) with Approve and Reject: give this link to the user. A service-approve widget pointer rides in _meta for widget-capable hosts: render it with show_widget(widget=\"service-approve\", params=<this result's _meta.data>). Approving needs the person to log in, through a login provider the operator configured, and to hold edit_services on the bundle; the link alone is not enough, and an OAuth token is never accepted, so you cannot approve it yourself. Enter secrets before asking, so the person sees them as set. The page takes one decision and expires like a secret form. Needs edit_services.",
    capability: "edit_services",
    params: idParam,
    handler: async (env, params) => {
      const { result, widget } = await serviceApprovalsCore.requestApproval(env, env.userId, env.bundleId, {
        service: String(params.id),
      });
      return { result, _meta: { widget: "ui://yap/service-approve", data: { ...widget } } };
    },
  },

  // ---- Management (parity with the REST management plane) -----------------------

  // manage_space (space-scoped)
  update_space: {
    description:
      "Update the targeted space (omit bundle_id). Params: name?, description?, keywords?, context?. The personal space rejects renames.",
    capability: "manage_space",
    params: { name: {}, description: {}, keywords: {}, context: {} },
    targets: ["space"],
    handler: async (env, params) => ({
      result: await spacesCore.updateSpace(env.db, env.userId, env.spaceId, {
        name: params.name as string | undefined,
        description: params.description as string | undefined,
        keywords: params.keywords as string | undefined,
        context: params.context as string | undefined,
      }),
    }),
  },
  delete_space: {
    description: "Delete the targeted space and everything in it (omit bundle_id). The personal space cannot be deleted.",
    capability: "manage_space",
    params: noParams,
    targets: ["space"],
    handler: async (env) => {
      await spacesCore.deleteSpace(env.db, env.userId, env.spaceId, env.blob, env.logger);
      return { result: { deleted: true } };
    },
  },

  // manage_roles (space- or bundle-scoped — targets the bundle if bundle_id is given)
  list_grants: {
    description:
      "List who has access to the target resource (the bundle if bundle_id is given, else the space). Returns {data, roles}. roles has one entry per person with a role: {id, userId, userName, userEmail, role, fromSpace, unknown, ...}. On a bundle it also lists the roles that come from the space and hold here too, with fromSpace true; unknown true means this version has no such role, so it gives nothing. data holds the single rights given here, (user, capability, effect), the way access was given before roles; on a bundle, single rights on the space are listed on the space. Every entry names its person with userId, userName and userEmail (null when the user has no email).",
    capability: "manage_roles",
    params: noParams,
    targets: ["bundle", "space"],
    handler: async (env) => ({
      result: await grantsCore.listGrants(env.db, env.userId, await grantTargetFor(env)),
    }),
  },
  grant_role: {
    description:
      "Give a user a role on the target resource (bundle if bundle_id is given, else space). Params: the user as exactly one of user_id or email (matched case-insensitively; a user invited by email who has not logged in yet counts, and no user is created: an unknown address is not_found), and role: \"reader\" (read items, docs, artifacts and files), \"writer\" (also add, change and delete items and files, run services), \"editor\" (also write docs and artifacts, change item types, set up services, create and rename bundles) or \"manager\" (everything, also deleting bundles, managing roles and the space). It replaces what the user had there. A role on a bundle decides alone in that bundle, higher or lower than the space's; a role on the space holds in every bundle where the user has nothing of their own. A manager of the space can always manage roles in its bundles. Old way, gone in 1.0 (the answer carries a warning): instead of role, capabilities (a capability name or an array of them) with effect (\"allow\" | \"deny\") adds single rights; a role the user has there is first written out as single rights. A deny already there beats an allow. Returns {data, warning?}, data being the new entries, shaped like list_grants's.",
    capability: "manage_roles",
    params: { user_id: {}, email: {}, role: {}, capabilities: {}, effect: {} },
    targets: ["bundle", "space"],
    handler: async (env, params) => ({
      result: await grantsCore.grantAccess(env.db, env.userId, await grantTargetFor(env), {
        userId: params.user_id,
        email: params.email,
        role: params.role,
        capabilities: params.capabilities,
        effect: params.effect,
      }),
    }),
  },
  revoke_grant: {
    description:
      "Remove access on the target resource (bundle if bundle_id is given, else space). Params: exactly one of user_id or email (removes everything that user has there; on a bundle they are back to what the space gives them) or id (deletes one entry from list_grants, a role or a single right, that was given here).",
    capability: "manage_roles",
    params: { id: {}, user_id: {}, email: {} },
    targets: ["bundle", "space"],
    handler: async (env, params) => {
      if (params.id == null && params.user_id == null && params.email == null) {
        throw new YapError("invalid_request", "give user_id or email (everything that user has here), or id (one entry from list_grants)");
      }
      const target = await grantTargetFor(env);
      if (params.id == null) {
        await grantsCore.removeAccess(env.db, env.userId, target, { userId: params.user_id, email: params.email });
      } else {
        if (params.user_id != null || params.email != null) {
          throw new YapError("invalid_request", "give either id (one entry) or a user, not both");
        }
        await grantsCore.deleteGrant(env.db, env.userId, target, String(params.id));
      }
      return { result: { deleted: true } };
    },
  },

  // edit_bundles (bundle-scoped)
  update_bundle: {
    description: "Update the targeted bundle's name/description. Params: name?, description?.",
    capability: "edit_bundles",
    params: { name: {}, description: {} },
    handler: async (env, params) => ({
      result: await bundlesCore.updateBundle(env.db, env.userId, env.bundleId, {
        name: params.name as string | undefined,
        description: params.description as string | undefined,
      }),
    }),
  },
  delete_bundle: {
    description: "Delete the targeted bundle and everything in it (docs, artifacts, item-types, items, files, services).",
    capability: "delete_bundles",
    params: noParams,
    handler: async (env) => {
      await bundlesCore.deleteBundle(env.db, env.userId, env.bundleId, env.blob, env.logger);
      return { result: { deleted: true } };
    },
  },
  create_item_type: {
    description:
      "Add a new item-type (schema) to the targeted bundle. Params: name, properties? (array of {name, datatype, required?, multi?, config?}). See add_property for datatypes and config.",
    capability: "edit_bundles",
    params: { name: { required: true }, properties: {} },
    handler: async (env, params) => ({
      result: itemTypesCore.itemTypeView(
        await itemTypesCore.createItemType(env.db, env.userId, env.bundleId, {
          name: String(params.name),
          properties: params.properties as bundlesCore.PropertyInput[] | undefined,
        }),
      ),
    }),
  },
  update_item_type: {
    description: "Rename an item-type in the targeted bundle. Params: id (the item-type id), name.",
    capability: "edit_bundles",
    params: { id: { required: true }, name: { required: true } },
    handler: async (env, params) => {
      await itemTypesCore.updateItemType(env.db, env.userId, String(params.id), {
        name: params.name as string | undefined,
      });
      return { result: { updated: true } };
    },
  },
  delete_item_type: {
    description: "Delete an item-type and all its items from the targeted bundle. Params: id (the item-type id).",
    capability: "edit_bundles",
    params: { id: { required: true } },
    handler: async (env, params) => {
      await itemTypesCore.deleteItemType(env.db, env.userId, String(params.id));
      return { result: { deleted: true } };
    },
  },
  add_property: {
    description:
      "Add a property to an item-type. Params: item_type_id, name, datatype (text|number|boolean|date|item|file), required?, multi?, config?. A date property holds an instant unless its config says {precision: \"day\"}. An instant takes YYYY-MM-DD (stored as midnight UTC) or a timestamp with Z or an offset (2026-11-16T09:00:00+01:00); anything else, a zoneless timestamp included, is refused; it reads back as UTC ISO-8601. A day property takes only YYYY-MM-DD (2026-11-16), reads back exactly as sent, and refuses timestamps. This holds on writes and in filters. item references another item in this bundle (item://<id>); file references a finalized file (file://<id>). config constrains writes: text {pattern, enum} (enum restricts to a fixed set of strings); number {min,max,decimals} (decimals default 2, extra precision rejected); date {precision: \"day\" | \"instant\"} (use \"day\" for a due date or a birthday, so no time zone can shift it); item {itemType} (pin the referent's type: an item-type name or id in this bundle, stored and read back as the id, so renames never break the link; an unknown one is refused); any multi field {minItems,maxItems}; single-valued text/number {unique} (no two items of the type may share a value).",
    capability: "edit_bundles",
    params: { item_type_id: { required: true }, name: { required: true }, datatype: { required: true }, required: {}, multi: {}, config: {} },
    handler: async (env, params) => ({
      result: itemTypesCore.propertyView(
        await itemTypesCore.addProperty(env.db, env.userId, String(params.item_type_id), {
          name: String(params.name),
          datatype: params.datatype as bundlesCore.Datatype,
          required: params.required as boolean | undefined,
          multi: params.multi as boolean | undefined,
          config: params.config as PropertyConfig | undefined,
        }),
      ),
    }),
  },
  update_property: {
    description:
      "Update a property (rename, toggle required/multi, reorder, replace config). The datatype is immutable. single→multi is free; multi→single is rejected if any item has multiple values. config replaces the stored config whole. Switching a date property's config.precision rewrites its values: to \"day\", values at exactly midnight UTC become YYYY-MM-DD and any other value refuses the switch, naming up to five items to fix first; to \"instant\" (or precision left out), each day becomes midnight UTC. Params: item_type_id, property_id, name?, required?, multi?, config?, sort_order?.",
    capability: "edit_bundles",
    params: { item_type_id: { required: true }, property_id: { required: true }, name: {}, required: {}, multi: {}, config: {}, sort_order: {} },
    handler: async (env, params) => ({
      result: itemTypesCore.propertyView(
        await itemTypesCore.updateProperty(
          env.db,
          env.userId,
          String(params.item_type_id),
          String(params.property_id),
          {
            name: params.name as string | undefined,
            required: params.required as boolean | undefined,
            multi: params.multi as boolean | undefined,
            config: params.config as PropertyConfig | undefined,
            sortOrder: params.sort_order as number | undefined,
          },
        ),
      ),
    }),
  },
  delete_property: {
    description:
      "Delete a property; its stored values cascade-delete immediately. Params: item_type_id, property_id.",
    capability: "edit_bundles",
    params: { item_type_id: { required: true }, property_id: { required: true } },
    handler: async (env, params) => {
      await itemTypesCore.deleteProperty(
        env.db,
        env.userId,
        String(params.item_type_id),
        String(params.property_id),
      );
      return { result: { deleted: true } };
    },
  },
};

/** The catalog as this instance advertises it: every tool it currently offers. */
export function offeredSecondTier(config: YapConfig): Record<string, SecondTierTool> {
  return Object.fromEntries(
    Object.entries(secondTier)
      .filter(([, tool]) => tool.offered?.(config) ?? true)
      .map(([name, tool]) => [
        name,
        !config.keyLogin && tool.descriptionWithoutKeys ? { ...tool, description: tool.descriptionWithoutKeys } : tool,
      ]),
  );
}

/** How one operation ended: its result, or the error it was refused with. */
export interface CallOutcome {
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: { code: string; message: string; details?: unknown };
  _meta?: { widget: string; data: Record<string, unknown> };
}

export interface PerCallResult extends CallOutcome {
  bundle_id: string | null;
  tool: string;
}

/** Times one operation and turns whatever it throws into an error outcome. */
export async function settle(
  logger: YapLogger | undefined,
  run: () => Promise<SecondTierResult>,
): Promise<CallOutcome> {
  const t0 = performance.now();
  const durationMs = () => Math.round(performance.now() - t0);
  try {
    const { result, _meta } = await run();
    return { ok: true, durationMs: durationMs(), result, ...(_meta ? { _meta } : {}) };
  } catch (err) {
    if (err instanceof YapError) {
      return {
        ok: false,
        durationMs: durationMs(),
        error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) },
      };
    }
    // Not a domain error: a storage error, say, whose raw message names
    // tables, indexes and values. The operator gets it in the log; the
    // caller gets a bare internal error.
    logger?.error("unhandled MCP call error", err);
    return { ok: false, durationMs: durationMs(), error: { code: "internal", message: INTERNAL_ERROR_MESSAGE } };
  }
}

/**
 * Executes one call from a batch; never throws — failures are per-call
 * results. A call's target is the named bundle when `bundle_id` is present,
 * otherwise the call's space; the tool must accept that target kind.
 */
export async function executeCall(
  env: Omit<CallEnv, "bundleId" | "spaceId">,
  spaceId: string,
  call: { bundle_id?: string; tool: string; params?: Record<string, unknown> },
  bundleSpaceLookup: (bundleId: string) => Promise<string | null>,
): Promise<PerCallResult> {
  const outcome = await settle(env.logger, async () => {
    const tool = secondTier[call.tool];
    if (!tool) {
      throw new YapError(
        "invalid_request",
        `unknown tool "${call.tool}" (available: ${Object.keys(offeredSecondTier(env.config)).join(", ")})`,
      );
    }
    const targets = tool.targets ?? ["bundle"];
    const targetsBundle = call.bundle_id !== undefined && call.bundle_id !== null && call.bundle_id !== "";
    if (targetsBundle) {
      if (!targets.includes("bundle")) {
        throw new YapError("invalid_request", `tool "${call.tool}" operates on a space — omit bundle_id`);
      }
      const bundleSpace = await bundleSpaceLookup(call.bundle_id!);
      if (bundleSpace === null) throw new YapError("not_found", `bundle ${call.bundle_id} not found`);
      if (bundleSpace !== spaceId) {
        throw new YapError("invalid_request", `bundle ${call.bundle_id} is not in space ${spaceId}`);
      }
    } else if (!targets.includes("space")) {
      throw new YapError("invalid_request", `tool "${call.tool}" operates on a bundle — provide bundle_id`);
    }
    const callEnv: CallEnv = { ...env, spaceId, bundleId: targetsBundle ? call.bundle_id! : "" };
    const params = call.params ?? {};
    validateParams(call.tool, tool, params);
    return tool.handler(callEnv, params);
  });
  return { bundle_id: call.bundle_id ?? null, tool: call.tool, ...outcome };
}
