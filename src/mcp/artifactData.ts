/**
 * What an artifact's page may do: a fixed list of ops on the artifact's own
 * bundle. Each op but `open` and `asset` is the second-tier tool of the same name, run with
 * the bundle taken from the artifact, so params, results and errors are that
 * tool's. `asset` gives only what the artifact has pinned. The core checks the caller's role and scope as on any call; the
 * artifact adds no rights and carries none.
 */
import { artifactPageUnchecked, openArtifact } from "../core/artifacts.js";
import { pinnedAssetContent } from "../core/assets.js";
import { YapError } from "../core/errors.js";
import { showBundleFile } from "../core/files.js";
import { listItemTypesUnchecked } from "../core/itemTypes.js";
import { secondTier, settle, validateParams, type CallEnv, type CallOutcome } from "./call.js";
import { itemTypeSummary } from "./views.js";

/** An allowlist: a new second-tier tool stays out of a page's reach until it is named here. */
const DATA_OPS = [
  "query_items",
  "get_items",
  "create_items",
  "update_items",
  "delete_items",
  "get_doc",
  "read_docs",
  "list_files",
  "show_file",
  "run_service",
  "get_run",
];

/** Ops for the widget around the page, which refuses them to the page itself. */
export const WIDGET_OPS = ["open", "asset"];

export const ARTIFACT_OPS = [...WIDGET_OPS, ...DATA_OPS];

export interface ArtifactDataInput {
  artifact_id: string;
  op: string;
  params?: Record<string, unknown>;
}

/** Runs one op. Never throws: a failure is the answer's `error`, shaped as on a `call` result. */
export async function runArtifactOp(
  env: Omit<CallEnv, "bundleId" | "spaceId">,
  { artifact_id, op, params = {} }: ArtifactDataInput,
): Promise<{ op: string } & CallOutcome> {
  const outcome = await settle(env.logger, async () => {
    if (!ARTIFACT_OPS.includes(op)) {
      throw new YapError("invalid_request", `unknown op "${op}" (available: ${ARTIFACT_OPS.join(", ")})`);
    }
    if (op === "open") {
      // The one op that may name the bundle: whoever opens an artifact may know
      // it by name only. The id in the answer is what every later op goes by.
      validateParams(op, { params: { bundle_id: {} } }, params);
      const bundleId = params.bundle_id;
      if (bundleId !== undefined && typeof bundleId !== "string") throw new YapError("invalid_request", "bundle_id must be a string");
      const { artifact, bundle, role } = await openArtifact(env.db, env.userId, artifact_id, bundleId);
      return {
        result: {
          id: artifact.id,
          name: artifact.name,
          description: artifact.description,
          bundle: { name: bundle.name },
          item_types: (await listItemTypesUnchecked(env.db, bundle.id)).map(itemTypeSummary),
          role,
          ...(await artifactPageUnchecked(env.db, artifact.id)),
        },
      };
    }
    const { artifact, bundle } = await openArtifact(env.db, env.userId, artifact_id);
    if (op === "asset") {
      const required = { required: true };
      validateParams(op, { params: { name: required, revision: required } }, params);
      return { result: await pinnedAssetContent(env, artifact.id, params.name, params.revision) };
    }
    const tool = secondTier[op]!;
    validateParams(op, tool, params);
    // The one op whose tool looks past the bundle it is called on.
    if (op === "show_file") return { result: await showBundleFile(env, env.userId, bundle.id, params.ref) };
    const { result } = await tool.handler({ ...env, spaceId: bundle.spaceId, bundleId: bundle.id }, params);
    return { result };
  });
  return { op, ...outcome };
}
