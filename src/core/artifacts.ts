/**
 * Artifacts: small HTML tools a bundle carries, each one self-contained page
 * that works on that bundle. load_bundle and the bundle GET list them by name
 * and description; the HTML is fetched one artifact at a time. Reads require
 * bundle read access; writes require edit_bundles, the same right as changing
 * the schema, since a page runs with the rights of whoever opens it.
 *
 * The HTML is stored as given: nothing here parses, cleans or judges it. Only
 * its size is limited, on every write path, patches included.
 */
import { and, asc, eq, or } from "drizzle-orm";

import type { Db } from "../db/index.js";
import { getBundleContext, requireBundleCapability, requireBundleReadAccess, requireBundleRole, type Bundle } from "./bundles.js";
import { invalid, notFound, tooLarge, YapError } from "./errors.js";
import { logged } from "./events.js";
import { applyEdits } from "./textEdits.js";
import { newId, nowIso } from "./util.js";

/** The largest page an artifact holds: 1 MB, counted in UTF-8 bytes. */
export const MAX_ARTIFACT_HTML_BYTES = 1024 * 1024;

export interface ArtifactInfo {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface Artifact extends ArtifactInfo {
  html: string;
}

type ArtifactRow = Artifact & { bundleId: string };

const toArtifact = ({ bundleId: _omit, ...artifact }: ArtifactRow): Artifact => artifact;

/** Everything but the HTML, which may be 1 MB. */
const infoColumns = ({ tables: { artifacts } }: Db) => ({
  id: artifacts.id,
  name: artifacts.name,
  description: artifacts.description,
  createdAt: artifacts.createdAt,
  updatedAt: artifacts.updatedAt,
});

/** All artifacts in a bundle without their HTML, no capability check — for
 * callers that have already established bundle read access (load_bundle,
 * bundle GET). */
export async function listArtifactsUnchecked(db: Db, bundleId: string): Promise<ArtifactInfo[]> {
  const { artifacts } = db.tables;
  return db.client
    .select(infoColumns(db))
    .from(artifacts)
    .where(eq(artifacts.bundleId, bundleId))
    .orderBy(asc(artifacts.createdAt), asc(artifacts.id));
}

export async function listArtifacts(db: Db, userId: string, bundleId: string): Promise<ArtifactInfo[]> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleReadAccess(db, userId, ctx);
  return listArtifactsUnchecked(db, bundleId);
}

/** Resolves an artifact within a bundle by id or name. */
async function resolveArtifact(db: Db, bundleId: string, ref: string): Promise<ArtifactRow> {
  const { artifacts } = db.tables;
  const byId = await db.client
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.bundleId, bundleId), eq(artifacts.id, ref)));
  if (byId.length > 0) return byId[0]!;
  const byName = await db.client
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.bundleId, bundleId), eq(artifacts.name, ref)));
  if (byName.length === 0) throw notFound("artifact", ref);
  return byName[0]!;
}

export async function getArtifact(db: Db, userId: string, bundleId: string, ref: string): Promise<Artifact> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleReadAccess(db, userId, ctx);
  return toArtifact(await resolveArtifact(db, bundleId, ref));
}

/**
 * An artifact by id alone, with its bundle and the caller's capabilities there,
 * for a caller that knows only the artifact; its HTML is artifactHtmlUnchecked's
 * to read. Given a bundle, a name will do, and the artifact must be in it. One
 * the caller cannot reach is not found in the same words as one that does not
 * exist: naming its bundle, as the bundle-scoped reads do, would tell the two
 * apart.
 */
export async function openArtifact(
  db: Db,
  userId: string,
  ref: string,
  bundleId?: string,
): Promise<{ artifact: ArtifactInfo; bundle: Bundle; role: string[] }> {
  const { artifacts } = db.tables;
  const rows = await db.client
    .select({ ...infoColumns(db), bundleId: artifacts.bundleId })
    .from(artifacts)
    .where(bundleId ? and(eq(artifacts.bundleId, bundleId), or(eq(artifacts.id, ref), eq(artifacts.name, ref))) : eq(artifacts.id, ref));
  // An id wins over another artifact's name, as in resolveArtifact.
  const row = rows.find((r) => r.id === ref) ?? rows[0];
  if (!row) throw notFound("artifact", ref);
  const { bundleId: owner, ...artifact } = row;
  try {
    const ctx = await getBundleContext(db, owner);
    return { artifact, bundle: ctx.bundle, role: await requireBundleRole(db, userId, ctx) };
  } catch (err) {
    if (err instanceof YapError && err.code === "not_found") throw notFound("artifact", ref);
    throw err;
  }
}

/** One artifact's HTML, no capability check: for a caller that has opened it. */
export async function artifactHtmlUnchecked(db: Db, id: string): Promise<string> {
  const { artifacts } = db.tables;
  const rows = await db.client.select({ html: artifacts.html }).from(artifacts).where(eq(artifacts.id, id));
  if (rows.length === 0) throw notFound("artifact", id);
  return rows[0]!.html;
}

async function requireNameFree(db: Db, bundleId: string, name: string, exceptId?: string): Promise<void> {
  const { artifacts } = db.tables;
  const clash = await db.client
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.bundleId, bundleId), eq(artifacts.name, name)));
  if (clash.some((r) => r.id !== exceptId)) {
    throw invalid(`an artifact named "${name}" already exists in this bundle`);
  }
}

/** A name or description: a string that is not blank, stored trimmed. */
function requireText(field: "name" | "description", value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw invalid(`artifact ${field} is required and must be a non-empty string`);
  return text;
}

function requireHtml(value: unknown): string {
  if (typeof value !== "string") throw invalid("artifact html is required and must be a string");
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > MAX_ARTIFACT_HTML_BYTES) {
    throw tooLarge(`artifact html is ${bytes} bytes; the limit is 1 MB (${MAX_ARTIFACT_HTML_BYTES} bytes)`, {
      size: bytes,
      limit: MAX_ARTIFACT_HTML_BYTES,
    });
  }
  return value;
}

export async function createArtifact(
  db: Db,
  userId: string,
  bundleId: string,
  input: { name: string; description: string; html: string },
): Promise<Artifact> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const name = requireText("name", input.name);
  const description = requireText("description", input.description);
  const html = requireHtml(input.html);
  await requireNameFree(db, bundleId, name);
  const now = nowIso();
  const row = { id: newId(), bundleId, name, description, html, createdAt: now, updatedAt: now };
  const { artifacts } = db.tables;
  await logged(db, (tx) => tx.insert(artifacts).values(row), {
    kind: "artifact",
    op: "create",
    entityId: row.id,
    bundleId,
  });
  return toArtifact(row);
}

export async function updateArtifact(
  db: Db,
  userId: string,
  bundleId: string,
  ref: string,
  patch: { name?: string; description?: string; html?: string },
): Promise<Artifact> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const artifact = await resolveArtifact(db, bundleId, ref);
  const set = {
    ...(patch.name !== undefined ? { name: requireText("name", patch.name) } : {}),
    ...(patch.description !== undefined ? { description: requireText("description", patch.description) } : {}),
    ...(patch.html !== undefined ? { html: requireHtml(patch.html) } : {}),
  };
  if (set.name !== undefined) await requireNameFree(db, bundleId, set.name, artifact.id);
  return save(db, bundleId, artifact.id, set);
}

export async function patchArtifact(
  db: Db,
  userId: string,
  bundleId: string,
  ref: string,
  ops: unknown,
): Promise<Artifact> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const artifact = await resolveArtifact(db, bundleId, ref);
  return save(db, bundleId, artifact.id, { html: requireHtml(applyEdits(artifact.html, ops)) });
}

/** Writes checked fields and logs which ones, then reads the artifact back. */
async function save(
  db: Db,
  bundleId: string,
  id: string,
  set: { name?: string; description?: string; html?: string },
): Promise<Artifact> {
  const { artifacts } = db.tables;
  await logged(db, (tx) => tx.update(artifacts).set({ ...set, updatedAt: nowIso() }).where(eq(artifacts.id, id)), {
    kind: "artifact",
    op: "update",
    entityId: id,
    bundleId,
    fields: Object.keys(set),
  });
  return toArtifact(await resolveArtifact(db, bundleId, id));
}

export async function deleteArtifact(db: Db, userId: string, bundleId: string, ref: string): Promise<void> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const artifact = await resolveArtifact(db, bundleId, ref);
  const { artifacts } = db.tables;
  await logged(db, (tx) => tx.delete(artifacts).where(eq(artifacts.id, artifact.id)), {
    kind: "artifact",
    op: "delete",
    entityId: artifact.id,
    bundleId,
  });
}
