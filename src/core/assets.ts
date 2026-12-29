/**
 * Artifact assets: script, style, images and fonts a bundle publishes for the
 * pages of its artifacts. An asset is a name in a bundle; what it holds is in
 * numbered revisions that never change. An artifact pins the revisions its page
 * may load (core/artifacts.ts), so a page keeps what it was saved with.
 *
 * Five rules hold it together:
 *
 * - **Own bytes.** A revision's bytes are written once, by the server, under a
 *   key of their own, also when they come from a file of the bundle. A file can
 *   be replaced through its upload link or deleted by anyone with edit_files;
 *   neither may change what a page runs. Size and SHA-256 are recorded at the
 *   write and checked on every read.
 * - **Publishing is code publishing.** Script runs with the rights of whoever
 *   opens the page, so every write needs edit_bundles, as an artifact's html
 *   does. Taking the bytes from a file also needs read_files. Reading needs any
 *   capability on the bundle: what a page may load, its viewers may read.
 * - **A download is checked before it is published.** sideloadAsset takes a file
 *   from an https URL under the rules of sideloadFile, straight into a revision.
 *   Script needs the digest the caller expects, so what runs is what they chose
 *   and not whatever the URL answers with.
 * - **Sharing is per revision and off by default.** `shareable` lets a revision
 *   be imported into another bundle, by someone who can already read it. It
 *   lets nobody find or read anything.
 * - **An import is a copy.** importAsset copies one revision's bytes into the
 *   destination. Nothing refers back to the source at run time, so losing the
 *   source breaks no page. Where a copy came from is told only to a caller who
 *   may read the source at that moment.
 */
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";

import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";

import { deleteBlobsAfterCommit, type BlobStore } from "../blob/index.js";
import type { YapConfig } from "../config.js";
import { isForeignKeyViolation, isUniqueViolation, type Db, type DbClient } from "../db/index.js";
import {
  bundleCapabilityCtx,
  getBundleContext,
  requireBundleCapability,
  requireBundleReadAccess,
  type BundleContext,
} from "./bundles.js";
import { effectiveCapabilities } from "./capabilities.js";
import { forbidden, invalid, notFound, tooLarge, unsupportedMediaType, YapError } from "./errors.js";
import { transact } from "./events.js";
import { parseFileRef } from "./fileRefs.js";
import { bareMediaType, download, mimeAllowed, requireSideloading, type FileEnv } from "./files.js";
import { newId, nowIso } from "./util.js";

/** The largest asset: 1 MB, as for a page's html. */
export const MAX_ASSET_BYTES = 1024 * 1024;
/** What one artifact may pin: this many assets, and this many bytes together. */
export const MAX_ASSETS_PER_ARTIFACT = 20;
export const MAX_ARTIFACT_ASSET_BYTES = 4 * 1024 * 1024;

/** What an asset can be, by file extension: the types a page can use without the network. */
const TYPE_BY_EXTENSION: Record<string, string> = {
  js: "text/javascript",
  css: "text/css",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};
export const ASSET_TYPES = [...new Set(Object.values(TYPE_BY_EXTENSION))];
/** Older names of the same types, as browsers and servers still send them. */
const TYPE_ALIASES: Record<string, string> = {
  "application/javascript": "text/javascript",
  "application/x-javascript": "text/javascript",
  "image/jpg": "image/jpeg",
  "image/vnd.microsoft.icon": "image/x-icon",
  "application/font-woff": "font/woff",
  "application/font-woff2": "font/woff2",
  "application/x-font-ttf": "font/ttf",
  "application/x-font-otf": "font/otf",
};

/** The same as for files: a sideload downloads the way sideloadFile does. */
export type AssetEnv = FileEnv;

/** An asset as listings show it, with its newest revision. */
export interface AssetInfo {
  id: string;
  name: string;
  description: string;
  revision: number;
  mimeType: string;
  size: number;
  /** The newest revision was copied from another bundle. */
  imported: boolean;
}

/** Where a revision was copied from. Only for a caller who may read it there. */
export interface AssetSource {
  spaceId: string;
  bundleId: string;
  bundleName: string;
  assetId: string;
  assetName: string;
  revision: number;
  /** The newest later revision that may be imported, if there is one. */
  newerRevision?: number;
}

export interface AssetRevision {
  revision: number;
  mimeType: string;
  size: number;
  sha256: string;
  shareable: boolean;
  imported: boolean;
  createdAt: string;
}

export interface AssetDetails {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /** Newest first, each with the artifacts that pin it. sourceUrl, where a sideload came from, only for those who may publish here. */
  revisions: (AssetRevision & { usedBy: { id: string; name: string }[]; source?: AssetSource; sourceUrl?: string })[];
}

/** What a write answers with: the asset and the revision it is about. */
export type WrittenAsset = { id: string; name: string } & AssetRevision;

/** The bytes of one revision: text for script and style, base64 for the rest. */
export type AssetContent = { name: string; revision: number; mimeType: string; size: number; sha256: string } & (
  | { text: string }
  | { base64: string }
);

/** Where a new revision's bytes come from: exactly one of the three. Untyped, as both transports pass it on. */
export interface AssetBytesInput {
  /** A finalized file of the same bundle, by id or file:// reference. */
  file?: unknown;
  content?: unknown;
  content_base64?: unknown;
  /** Left out: the file's own type, else by the asset name's extension. */
  mime_type?: unknown;
}

type AssetRow = Db["tables"]["artifactAssets"]["$inferSelect"];
type RevisionRow = Db["tables"]["artifactAssetRevisions"]["$inferSelect"];

const isText = (mimeType: string) => mimeType === "text/javascript" || mimeType === "text/css";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const given = (value: unknown) => value !== undefined && value !== null;

const toRevision = (row: RevisionRow): AssetRevision => ({
  revision: row.revision,
  mimeType: row.mimeType,
  size: row.size,
  sha256: row.sha256,
  shareable: row.shareable === 1,
  imported: row.sourceAssetId !== null,
  createdAt: row.createdAt,
});

// ---- Reading ----------------------------------------------------------------

/** All assets in a bundle, no capability check: for callers that have
 * established bundle read access (load_bundle, the bundle GET). */
export async function listAssetsUnchecked(db: Db, bundleId: string): Promise<AssetInfo[]> {
  const { artifactAssets: assets, artifactAssetRevisions: revisions } = db.tables;
  const rows = await db.client
    .select({ asset: assets, revision: revisions })
    .from(assets)
    .innerJoin(revisions, eq(revisions.assetId, assets.id))
    .where(
      and(
        eq(assets.bundleId, bundleId),
        // The newest there is: the last number given out may be of a deleted one.
        sql`${revisions.revision} = (SELECT max(r.revision) FROM ${revisions} r WHERE r.asset_id = ${assets.id})`,
      ),
    )
    .orderBy(asc(assets.name));
  return rows.map(({ asset, revision }) => ({
    id: asset.id,
    name: asset.name,
    description: asset.description,
    revision: revision.revision,
    mimeType: revision.mimeType,
    size: revision.size,
    imported: revision.sourceAssetId !== null,
  }));
}

export async function listAssets(db: Db, userId: string, bundleId: string): Promise<AssetInfo[]> {
  await requireBundleReadAccess(db, userId, await getBundleContext(db, bundleId));
  return listAssetsUnchecked(db, bundleId);
}

/** An asset of the bundle by id or name, or undefined. An id wins over another asset's name. */
async function findAsset(db: Db, bundleId: string, ref: unknown): Promise<AssetRow | undefined> {
  if (typeof ref !== "string") return undefined;
  const { artifactAssets: assets } = db.tables;
  const rows = await db.client
    .select()
    .from(assets)
    .where(and(eq(assets.bundleId, bundleId), or(eq(assets.id, ref), eq(assets.name, ref))));
  return rows.find((r) => r.id === ref) ?? rows[0];
}

async function requireAsset(db: Db, bundleId: string, ref: string): Promise<AssetRow> {
  const asset = await findAsset(db, bundleId, ref);
  if (!asset) throw notFound("asset", ref);
  return asset;
}

/** An asset's revisions, newest first. */
async function revisionsOf(db: Db, assetId: string): Promise<RevisionRow[]> {
  const { artifactAssetRevisions: revisions } = db.tables;
  return db.client.select().from(revisions).where(eq(revisions.assetId, assetId)).orderBy(desc(revisions.revision));
}

/** A revision number as a caller gives it. */
function revisionNumber(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw invalid(`revision must be a whole number from 1 (got ${JSON.stringify(value)})`);
  }
  return n;
}

export async function getAsset(db: Db, userId: string, bundleId: string, ref: string): Promise<AssetDetails> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleReadAccess(db, userId, ctx);
  const role: string[] = await effectiveCapabilities(db, userId, bundleCapabilityCtx(ctx));
  const asset = await requireAsset(db, bundleId, ref);
  const revisions = await revisionsOf(db, asset.id);
  const { artifactAssetPins: pins, artifacts } = db.tables;
  const uses = await db.client
    .select({ revisionId: pins.revisionId, id: artifacts.id, name: artifacts.name })
    .from(pins)
    .innerJoin(artifacts, eq(pins.artifactId, artifacts.id))
    .where(inArray(pins.revisionId, revisions.map((r) => r.id)))
    .orderBy(asc(artifacts.name));
  const sources = await visibleSources(db, userId, revisions);
  return {
    id: asset.id,
    name: asset.name,
    description: asset.description,
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
    revisions: revisions.map((row) => {
      const source = sources.get(row.id);
      return {
        ...toRevision(row),
        usedBy: uses.filter((u) => u.revisionId === row.id).map(({ id, name }) => ({ id, name })),
        ...(source ? { source } : {}),
        ...(row.sourceUrl !== null && role.includes("edit_bundles") ? { sourceUrl: row.sourceUrl } : {}),
      };
    }),
  };
}

/** Where revisions were copied from, for those whose source the caller may read now. The rest are left out, whatever the reason. */
async function visibleSources(db: Db, userId: string, rows: RevisionRow[]): Promise<Map<string, AssetSource>> {
  const found = new Map<string, AssetSource>();
  const readable = new Map<string, Awaited<ReturnType<typeof readableSource>>>();
  for (const row of rows) {
    if (row.sourceBundleId === null || row.sourceAssetId === null || row.sourceRevision === null) continue;
    if (!readable.has(row.sourceAssetId)) {
      readable.set(row.sourceAssetId, await readableSource(db, userId, row.sourceBundleId, row.sourceAssetId));
    }
    const source = readable.get(row.sourceAssetId);
    if (!source) continue;
    const newer = source.revisions.find((r) => r.shareable === 1 && r.revision > row.sourceRevision!);
    found.set(row.id, {
      spaceId: source.ctx.space.id,
      bundleId: source.ctx.bundle.id,
      bundleName: source.ctx.bundle.name,
      assetId: source.asset.id,
      assetName: source.asset.name,
      revision: row.sourceRevision,
      ...(newer ? { newerRevision: newer.revision } : {}),
    });
  }
  return found;
}

async function readableSource(db: Db, userId: string, bundleId: string, assetId: string) {
  const opened = await openSource(db, userId, bundleId);
  if (!opened?.role.includes("read_files")) return undefined;
  const asset = await findAsset(db, bundleId, assetId);
  return asset && { ctx: opened.ctx, asset, revisions: await revisionsOf(db, asset.id) };
}

/** A source bundle with what the caller may do there; undefined when it does not exist or is out of their reach, which must look the same. */
async function openSource(db: Db, userId: string, bundleId: unknown): Promise<{ ctx: BundleContext; role: string[] } | undefined> {
  if (typeof bundleId !== "string") return undefined;
  let ctx: BundleContext;
  try {
    ctx = await getBundleContext(db, bundleId);
  } catch (err) {
    if (err instanceof YapError && err.code === "not_found") return undefined;
    throw err;
  }
  const role = await effectiveCapabilities(db, userId, bundleCapabilityCtx(ctx));
  return role.length > 0 ? { ctx, role } : undefined;
}

/** Reads a blob whole, giving up once it is over `limit` bytes. Null when there is none. */
async function readBlob(blob: BlobStore, key: string, limit: number): Promise<Buffer | null> {
  if (!(await blob.stat(key))) return null;
  return readAll(await blob.getStream(key), limit);
}

async function readAll(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      stream.destroy();
      throw tooLarge(`an asset may be ${limit} bytes at most`, { limit });
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** A revision's bytes, only if they are the ones that were published. */
async function verifiedBytes(env: AssetEnv, name: string, row: RevisionRow): Promise<Buffer> {
  let problem: unknown = "the bytes are missing";
  try {
    const bytes = await readBlob(env.blob, row.storageKey, row.size);
    if (bytes && bytes.length === row.size && sha256(bytes) === row.sha256) return bytes;
    if (bytes) problem = "the bytes do not match the recorded SHA-256";
  } catch (err) {
    problem = err;
  }
  env.logger?.error(`asset revision ${row.id} cannot be used`, problem);
  throw new YapError("internal", `asset "${name}" revision ${row.revision} is missing or damaged in storage, and was not used`);
}

function toContent(name: string, row: RevisionRow, bytes: Buffer): AssetContent {
  const { revision, mimeType, size } = row;
  const info = { name, revision, mimeType, size, sha256: row.sha256 };
  return isText(mimeType) ? { ...info, text: bytes.toString("utf8") } : { ...info, base64: bytes.toString("base64") };
}

/** One revision's bytes, verified; the newest when none is named. */
export async function readAsset(
  env: AssetEnv,
  userId: string,
  bundleId: string,
  ref: string,
  revision?: unknown,
): Promise<AssetContent> {
  await requireBundleReadAccess(env.db, userId, await getBundleContext(env.db, bundleId));
  const asset = await requireAsset(env.db, bundleId, ref);
  const row = await requireRevision(env.db, asset, given(revision) ? revisionNumber(revision) : undefined);
  return toContent(asset.name, row, await verifiedBytes(env, asset.name, row));
}

async function requireRevision(db: Db, asset: AssetRow, revision?: number): Promise<RevisionRow> {
  const rows = await revisionsOf(db, asset.id);
  const row = revision === undefined ? rows[0] : rows.find((r) => r.revision === revision);
  if (!row) throw notFound(`asset "${asset.name}" revision`, String(revision));
  return row;
}

// ---- Publishing -------------------------------------------------------------

/** Lowercase, so two names never differ only by case. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;

function requireName(value: unknown): string {
  if (typeof value !== "string" || !NAME_PATTERN.test(value)) {
    throw invalid(
      `asset name must be 1-100 characters of a-z, 0-9, ".", "_" and "-", starting with a letter or digit (got ${JSON.stringify(value)})`,
    );
  }
  return value;
}

function optionalDescription(value: unknown): string | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== "string") throw invalid("asset description must be a string");
  return value.trim();
}

const nameTaken = (name: string) => invalid(`an asset named "${name}" already exists in this bundle`);

async function requireNameFree(db: Db, bundleId: string, name: string): Promise<void> {
  const { artifactAssets: assets } = db.tables;
  const clash = await db.client.select({ id: assets.id }).from(assets).where(and(eq(assets.bundleId, bundleId), eq(assets.name, name)));
  if (clash.length > 0) throw nameTaken(name);
}

const bareType = (value: string) => {
  const type = bareMediaType(value);
  return TYPE_ALIASES[type] ?? type;
};

const extensionType = (name: string): string => (name.includes(".") && TYPE_BY_EXTENSION[name.split(".").pop()!]) || "";

/** The type to publish as: the one asked for, else the file's, else by the name. */
function assetType(config: YapConfig, name: string, asked: unknown, fileType: string): string {
  if (given(asked) && typeof asked !== "string") throw invalid("mime_type must be a string");
  const candidates = given(asked) ? [bareType(asked as string)] : [bareType(fileType), extensionType(name)];
  const type = candidates.find((t) => ASSET_TYPES.includes(t));
  if (!type) {
    throw unsupportedMediaType(
      given(asked) ? `an asset cannot be ${asked as string}` : `the type of asset "${name}" is not known: give mime_type, or a name with an extension`,
      { allowed: ASSET_TYPES },
    );
  }
  requireAllowedType(config, type);
  return type;
}

/** The instance's own cap on files holds for assets too. */
const maxAssetBytes = (config: YapConfig): number => Math.min(MAX_ASSET_BYTES, config.maxFileSizeBytes);

function requireSize(config: YapConfig, size: number): void {
  const limit = maxAssetBytes(config);
  if (size > limit) throw tooLarge(`the asset is ${size} bytes; the limit is ${limit}`, { size, limit });
}

/** The instance's own allowlist for stored files holds for assets too. */
function requireAllowedType(config: YapConfig, type: string): void {
  if (!mimeAllowed(config, type)) throw unsupportedMediaType(`MIME type ${type} is not allowed`, { allowed: config.mimeAllowlist });
}

/** The bytes a caller publishes, checked, with their type. Needs edit_bundles established; a file needs read_files on top. */
async function takeBytes(
  env: AssetEnv,
  userId: string,
  ctx: BundleContext,
  name: string,
  input: AssetBytesInput,
): Promise<{ bytes: Buffer; mimeType: string }> {
  if ([input.file, input.content, input.content_base64].filter(given).length !== 1) {
    throw invalid("give the asset's bytes as exactly one of file, content (text) or content_base64");
  }
  const limit = maxAssetBytes(env.config);
  let bytes: Buffer;
  let fileType = "";
  if (given(input.file)) {
    await requireBundleCapability(env.db, userId, "read_files", ctx);
    const { files } = env.db.tables;
    const id = typeof input.file === "string" ? parseFileRef(input.file) : null;
    if (!id) throw invalid("file must be the id or file:// reference of a file in this bundle");
    const [file] = await env.db.client
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.bundleId, ctx.bundle.id), eq(files.status, "finalized")));
    // The same for a file of another bundle as for none.
    if (!file) throw notFound("file", id);
    const read = await readBlob(env.blob, file.storageKey, limit);
    if (!read) throw notFound("the bytes of file", id);
    bytes = read;
    fileType = file.mimeType;
  } else if (given(input.content)) {
    if (typeof input.content !== "string") throw invalid("content must be a string");
    bytes = Buffer.from(input.content, "utf8");
  } else {
    const encoded = input.content_base64;
    if (typeof encoded !== "string" || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw invalid("content_base64 must be base64, padded and without line breaks");
    }
    bytes = Buffer.from(encoded, "base64");
  }
  requireSize(env.config, bytes.length);
  const mimeType = assetType(env.config, name, input.mime_type, fileType);
  requireContent(bytes, mimeType);
  return { bytes, mimeType };
}

/** How the bytes of each binary type begin. */
const SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1")),
  "image/jpeg": (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  "image/gif": (b) => /^GIF8[79]a/.test(b.toString("latin1", 0, 6)),
  "image/webp": (b) => /^RIFF[^]{4}WEBP/.test(b.toString("latin1", 0, 12)),
  "image/avif": (b) => /^[^]{4}ftyp[^]*avi[fs]/.test(b.toString("latin1", 0, 64)),
  "image/x-icon": (b) => b.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])),
  "font/woff2": (b) => b.toString("latin1", 0, 4) === "wOF2",
  "font/woff": (b) => b.toString("latin1", 0, 4) === "wOFF",
  "font/ttf": (b) => ["\0\x01\0\0", "true"].includes(b.toString("latin1", 0, 4)),
  "font/otf": (b) => b.toString("latin1", 0, 4) === "OTTO",
};

/**
 * Refuses bytes that are plainly not what they are published as: a login or
 * error page saved as a script, an image under a font's name. It does not judge
 * what a script does or whether an image is whole.
 */
function requireContent(bytes: Buffer, mimeType: string): void {
  if (bytes.length === 0) throw invalid("the asset is empty");
  const signed = SIGNATURES[mimeType];
  if (signed) {
    if (!signed(bytes)) throw invalid(`the content is not ${mimeType}`);
    return;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid(`${mimeType} must be UTF-8 text`);
  }
  // Neither script nor style begins with a tag; "<!--" is allowed in both.
  const right = mimeType === "image/svg+xml" ? /<svg[\s>]/i.test(text) : !/^\s*<(?!!--)/.test(text);
  if (!right) throw invalid(`the content is not ${mimeType}${/<html|<!doctype html/i.test(text) ? ", but an HTML page" : ""}`);
}

interface NewRevision {
  bytes: Buffer;
  mimeType: string;
  source?: { bundleId: string; assetId: string; revision: number };
  sourceUrl?: string;
}

/**
 * Stores bytes under a new key and writes the revision that names them, as
 * revision 1 of a new asset or the next one of `asset`. The bytes go first;
 * whatever then stops the write takes them away again. Rights are checked once
 * more when the bytes are in place, as that may have taken a while: edit_bundles
 * here, and what `recheck` adds. `confirm` runs inside the transaction, before
 * anything is written.
 */
async function publish(
  env: AssetEnv,
  userId: string,
  ctx: BundleContext,
  target: { asset: AssetRow; description?: string } | { name: string; description: string },
  content: NewRevision,
  before: { recheck?: () => Promise<unknown>; confirm?: (tx: DbClient) => Generator<unknown, void, any> } = {},
): Promise<WrittenAsset> {
  const { db, blob } = env;
  const { artifactAssets: assets, artifactAssetRevisions: revisions } = db.tables;
  const now = nowIso();
  const id = newId();
  const existing = "asset" in target ? target.asset : undefined;
  const name = "asset" in target ? target.asset.name : target.name;
  const assetId = existing?.id ?? newId();
  const row: RevisionRow = {
    id,
    assetId,
    revision: 1,
    mimeType: content.mimeType,
    size: content.bytes.length,
    sha256: sha256(content.bytes),
    storageKey: `${ctx.space.id}/${ctx.bundle.id}/assets/${id}`,
    shareable: 0,
    sourceBundleId: content.source?.bundleId ?? null,
    sourceAssetId: content.source?.assetId ?? null,
    sourceRevision: content.source?.revision ?? null,
    sourceUrl: content.sourceUrl ?? null,
    createdAt: now,
  };
  try {
    await blob.put(row.storageKey, content.bytes);
    await requireBundleCapability(db, userId, "edit_bundles", await getBundleContext(db, ctx.bundle.id));
    await before.recheck?.();
    await transact(db, function* (tx, record) {
      if (before.confirm) yield* before.confirm(tx);
      const at = { kind: "asset" as const, entityId: assetId, bundleId: ctx.bundle.id, spaceId: ctx.space.id };
      if (existing) {
        const description = target.description;
        const bumped: { lastRevision: number }[] = yield tx
          .update(assets)
          .set({ lastRevision: sql`${assets.lastRevision} + 1`, updatedAt: now, ...(description !== undefined ? { description } : {}) })
          .where(eq(assets.id, assetId))
          .returning({ lastRevision: assets.lastRevision });
        if (bumped.length === 0) throw notFound("asset", name);
        row.revision = bumped[0]!.lastRevision;
        record({ ...at, op: "update", fields: [...(description !== undefined ? ["description"] : []), "revision"] });
      } else {
        yield tx.insert(assets).values({
          id: assetId,
          bundleId: ctx.bundle.id,
          name,
          description: target.description ?? "",
          lastRevision: 1,
          createdAt: now,
          updatedAt: now,
        });
        record({ ...at, op: "create" });
      }
      yield tx.insert(revisions).values(row);
    });
  } catch (err) {
    await deleteBlobsAfterCommit(blob, [row.storageKey], env.logger);
    if (isUniqueViolation(err, { index: "artifact_assets_bundle_name_idx", column: "artifact_assets.name" })) throw nameTaken(name);
    // Deleted while the bytes were on their way.
    if (isForeignKeyViolation(err)) throw notFound("bundle", ctx.bundle.id);
    throw err;
  }
  return { id: assetId, name, ...toRevision(row) };
}

export async function createAsset(
  env: AssetEnv,
  userId: string,
  bundleId: string,
  input: { name: unknown; description?: unknown } & AssetBytesInput,
): Promise<WrittenAsset> {
  const ctx = await getBundleContext(env.db, bundleId);
  await requireBundleCapability(env.db, userId, "edit_bundles", ctx);
  const name = requireName(input.name);
  const description = optionalDescription(input.description) ?? "";
  await requireNameFree(env.db, bundleId, name);
  return publish(env, userId, ctx, { name, description }, await takeBytes(env, userId, ctx, name, input));
}

/** Publishes a new revision when given bytes, changes the description when given one. No artifact moves to the new revision by itself. */
export async function updateAsset(
  env: AssetEnv,
  userId: string,
  bundleId: string,
  ref: string,
  patch: { description?: unknown } & AssetBytesInput,
): Promise<WrittenAsset> {
  const { db } = env;
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const asset = await requireAsset(db, bundleId, ref);
  const description = optionalDescription(patch.description);
  if ([patch.file, patch.content, patch.content_base64, patch.mime_type].some(given)) {
    return publish(env, userId, ctx, { asset, description }, await takeBytes(env, userId, ctx, asset.name, patch));
  }
  if (description === undefined) throw invalid("nothing to update: give description, or new bytes as file, content or content_base64");
  const { artifactAssets: assets } = db.tables;
  await transact(db, function* (tx, record) {
    const touched: unknown[] = yield tx.update(assets).set({ description, updatedAt: nowIso() }).where(eq(assets.id, asset.id)).returning();
    if (touched.length === 0) throw notFound("asset", ref);
    record({ kind: "asset", op: "update", entityId: asset.id, bundleId, spaceId: ctx.space.id, fields: ["description"] });
  });
  return { id: asset.id, name: asset.name, ...toRevision(await requireRevision(db, asset)) };
}

/** Lets one revision be imported into other bundles, or stops that. Copies already made stay. */
export async function shareAsset(
  db: Db,
  userId: string,
  bundleId: string,
  ref: string,
  revision: unknown,
  shareable: unknown,
): Promise<WrittenAsset> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  if (typeof shareable !== "boolean") throw invalid("shareable must be true or false");
  const asset = await requireAsset(db, bundleId, ref);
  const row = await requireRevision(db, asset, revisionNumber(revision));
  const { artifactAssetRevisions: revisions } = db.tables;
  await transact(db, function* (tx, record) {
    const touched: unknown[] = yield tx.update(revisions).set({ shareable: shareable ? 1 : 0 }).where(eq(revisions.id, row.id)).returning();
    if (touched.length === 0) throw notFound(`asset "${asset.name}" revision`, String(row.revision));
    record({ kind: "asset", op: "update", entityId: asset.id, bundleId, spaceId: ctx.space.id, fields: ["shareable"] });
  });
  return { id: asset.id, name: asset.name, ...toRevision(row), shareable };
}

/** Deletes one revision, or with none named the whole asset. Refused while an artifact pins what would go. */
export async function deleteAsset(env: AssetEnv, userId: string, bundleId: string, ref: string, revision?: unknown): Promise<void> {
  const { db } = env;
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const asset = await requireAsset(db, bundleId, ref);
  const only = given(revision) ? revisionNumber(revision) : undefined;
  const { artifactAssets: assets, artifactAssetRevisions: revisions, artifactAssetPins: pins, artifacts } = db.tables;
  let keys: string[] = [];
  try {
    keys = await transact(db, function* (tx, record) {
      // Touching the row first holds off a revision being added meanwhile, whose bytes would be left behind.
      const held: unknown[] = yield tx.update(assets).set({ updatedAt: nowIso() }).where(eq(assets.id, asset.id)).returning();
      if (held.length === 0) throw notFound("asset", ref);
      const all: RevisionRow[] = yield tx.select().from(revisions).where(eq(revisions.assetId, asset.id));
      const going = only === undefined ? all : all.filter((r) => r.revision === only);
      if (going.length === 0) throw notFound(`asset "${asset.name}" revision`, String(only));
      const users: { id: string; name: string }[] = yield tx
        .select({ id: artifacts.id, name: artifacts.name })
        .from(pins)
        .innerJoin(artifacts, eq(pins.artifactId, artifacts.id))
        .where(inArray(pins.revisionId, going.map((r) => r.id)));
      if (users.length > 0) throw inUse(asset.name, users);
      const at = { kind: "asset" as const, entityId: asset.id, bundleId, spaceId: ctx.space.id };
      if (going.length === all.length) {
        yield tx.delete(assets).where(eq(assets.id, asset.id));
        record({ ...at, op: "delete" });
      } else {
        yield tx.delete(revisions).where(inArray(revisions.id, going.map((r) => r.id)));
        record({ ...at, op: "update", fields: ["revision"] });
      }
      return going.map((r) => r.storageKey);
    });
  } catch (err) {
    // An artifact pinned it between the look and the delete.
    if (isForeignKeyViolation(err)) throw inUse(asset.name);
    throw err;
  }
  await deleteBlobsAfterCommit(env.blob, keys, env.logger);
}

const inUse = (name: string, artifacts?: { id: string; name: string }[]) =>
  new YapError("conflict", `asset "${name}" is in use by an artifact; take it out of the artifact's assets first`, artifacts && { artifacts });

/** Where a copy goes: a new asset of a free name, or with `upgrade` the next revision of the one that has it. */
async function copyTarget(db: Db, bundleId: string, name: string, description: string | undefined, upgrade: unknown) {
  if (given(upgrade) && typeof upgrade !== "boolean") throw invalid("upgrade must be true or false");
  if (upgrade !== true) {
    await requireNameFree(db, bundleId, name);
    return { name, description: description ?? "" };
  }
  const asset = await requireAsset(db, bundleId, name);
  // By its name only: an id here would hide which asset is meant.
  if (asset.name !== name) throw notFound("asset", name);
  return { asset, description };
}

// ---- Sideloading ------------------------------------------------------------

/** A digest to hold bytes to. */
interface Integrity {
  algorithm: string;
  digest: Buffer;
}

const DIGEST_BYTES: Record<string, number> = { sha256: 32, sha384: 48, sha512: 64 };

/** Reads one Subresource Integrity value, sha256-, sha384- or sha512- and base64. */
function parseIntegrity(value: unknown): Integrity | undefined {
  if (!given(value)) return undefined;
  const [, algorithm = "", encoded = ""] = (typeof value === "string" && /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(value)) || [];
  const digest = Buffer.from(encoded, "base64");
  if (!algorithm || digest.length !== DIGEST_BYTES[algorithm] || digest.toString("base64") !== encoded) {
    throw invalid('integrity must be one digest of the exact file, "sha256-", "sha384-" or "sha512-" followed by its base64');
  }
  return { algorithm, digest };
}

const needsIntegrity = () =>
  invalid(
    "script needs integrity: a digest of this exact file from a source you trust other than the URL itself. Without one, stop and ask the user for a trusted digest or a verified local file; a digest computed from this same download verifies nothing",
  );

/**
 * Downloads a file from an https URL and publishes it, as a new asset or with
 * `upgrade` as the next revision of the one named. The bytes go from the
 * download to the revision without becoming a file of the bundle, and only
 * once type, content and digest are right.
 */
export async function sideloadAsset(
  env: AssetEnv,
  userId: string,
  bundleId: string,
  input: { url: unknown; name: unknown; integrity?: unknown; mime_type?: unknown; description?: unknown; upgrade?: unknown },
): Promise<WrittenAsset> {
  const { db, config } = env;
  requireSideloading(config);
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const name = requireName(input.name);
  const description = optionalDescription(input.description);
  const integrity = parseIntegrity(input.integrity);
  // Said before anything is fetched where the caller's own words show it is script.
  const announced = given(input.mime_type) || extensionType(name) ? assetType(config, name, input.mime_type, "") : "";
  if (announced === "text/javascript" && !integrity) throw needsIntegrity();
  const target = await copyTarget(db, bundleId, name, description, input.upgrade);

  const maxBytes = maxAssetBytes(config);
  const { bytes, mimeType } = await download(env, input.url, { maxBytes, schemes: ["https:"] }, async ({ headers, body }) => {
    const mimeType = assetType(config, name, input.mime_type, headers.get("content-type") ?? "");
    if (mimeType === "text/javascript" && !integrity) throw needsIntegrity();
    return { bytes: await readAll(body, maxBytes), mimeType };
  });
  if (integrity && !createHash(integrity.algorithm).update(bytes).digest().equals(integrity.digest)) {
    throw invalid("the downloaded file does not match integrity, and was not published: check the version, the file and where the digest came from");
  }
  requireContent(bytes, mimeType);
  // Addresses can carry signed tokens in the query; what is kept has none.
  const { origin, pathname } = new URL(input.url as string);
  return publish(env, userId, ctx, target, { bytes, mimeType, sourceUrl: origin + pathname });
}

// ---- Importing --------------------------------------------------------------

/** One answer for a source that does not exist and one the caller cannot reach. */
const sourceNotFound = () => new YapError("not_found", "the asset to import was not found, or you have no access to it");

/**
 * The revision to import, if this caller may import it now: they can read files
 * in its bundle, and it is shareable. A caller with no access to the bundle is
 * told the same as for one that does not exist; one who can see the asset there
 * anyway is told what is missing.
 */
async function importableSource(db: Db, userId: string, input: { source_bundle_id: unknown; source_asset: unknown; source_revision: unknown }) {
  const revision = revisionNumber(input.source_revision);
  const opened = await openSource(db, userId, input.source_bundle_id);
  const asset = opened && (await findAsset(db, opened.ctx.bundle.id, input.source_asset));
  const row = asset && (await revisionsOf(db, asset.id)).find((r) => r.revision === revision);
  if (!opened || !asset || !row) throw sourceNotFound();
  if (!opened.role.includes("read_files")) {
    throw forbidden("importing needs read_files on the source bundle", { capability: "read_files" });
  }
  if (row.shareable !== 1) throw notShareable();
  return { asset, row };
}

const notShareable = () =>
  forbidden("this revision may not be imported: someone with edit_bundles on its bundle has to make it shareable first");

/**
 * Copies one revision of another bundle's asset into this bundle: as a new
 * asset, or with `upgrade` as the next revision of the one named. The caller
 * needs edit_bundles here and read_files there, and both are checked again,
 * with the revision's flag, once the bytes are copied.
 */
export async function importAsset(
  env: AssetEnv,
  userId: string,
  bundleId: string,
  input: {
    source_bundle_id: unknown;
    source_asset: unknown;
    source_revision: unknown;
    name: unknown;
    description?: unknown;
    upgrade?: unknown;
  },
): Promise<WrittenAsset> {
  const { db } = env;
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "edit_bundles", ctx);
  const name = requireName(input.name);
  const description = optionalDescription(input.description);
  if (input.source_bundle_id === bundleId) throw invalid("the source is this bundle: use update_asset to publish a new revision");
  const target = await copyTarget(db, bundleId, name, description, input.upgrade);

  const { asset, row } = await importableSource(db, userId, input);
  requireAllowedType(env.config, row.mimeType);
  requireSize(env.config, row.size);
  const bytes = await verifiedBytes(env, asset.name, row);
  const { artifactAssetRevisions: revisions } = db.tables;
  return publish(
    env,
    userId,
    ctx,
    target,
    {
      bytes,
      mimeType: row.mimeType,
      source: { bundleId: asset.bundleId, assetId: asset.id, revision: row.revision },
    },
    {
      recheck: () => importableSource(db, userId, input),
      confirm: function* (tx) {
        const still: unknown[] = yield tx
          .select({ id: revisions.id })
          .from(revisions)
          .where(and(eq(revisions.id, row.id), eq(revisions.shareable, 1)));
        if (still.length === 0) throw notShareable();
      },
    },
  );
}

// ---- What an artifact pins --------------------------------------------------

/** An asset as an artifact holds it. */
export interface PinnedAsset {
  name: string;
  revision: number;
  mimeType: string;
}

/** A pin to write: the revision row it holds on to. `kept`: taken over from what the artifact had, not chosen by the caller. */
export type AssetPin = { name: string; revisionId: string; kept?: boolean };

function pinRows(db: Db, artifactId: string) {
  const { artifactAssetPins: pins, artifactAssetRevisions: revisions } = db.tables;
  return db.client
    .select({ pin: pins, revision: revisions })
    .from(pins)
    .innerJoin(revisions, eq(pins.revisionId, revisions.id))
    .where(eq(pins.artifactId, artifactId))
    .orderBy(asc(pins.name));
}

export async function pinnedAssets(db: Db, artifactId: string): Promise<PinnedAsset[]> {
  const rows = await pinRows(db, artifactId);
  return rows.map(({ pin, revision }) => ({ name: pin.name, revision: revision.revision, mimeType: revision.mimeType }));
}

/**
 * Turns an artifact's `assets` param, the whole list, into pins: each entry a
 * name, or {name, revision} with a number or "latest". A bare name keeps the
 * revision the artifact already has, so naming the others when adding one
 * upgrades nothing; a name new to the artifact gets the newest.
 */
export async function resolvePins(db: Db, bundleId: string, list: unknown, artifactId?: string): Promise<AssetPin[]> {
  if (!Array.isArray(list)) throw invalid('assets must be an array of asset names or {name, revision}, e.g. ["chart.js", {"name": "base.css", "revision": 2}]');
  if (list.length > MAX_ASSETS_PER_ARTIFACT) throw invalid(`an artifact may have ${MAX_ASSETS_PER_ARTIFACT} assets at most (got ${list.length})`);
  const held = artifactId ? await pinRows(db, artifactId) : [];
  const pins: AssetPin[] = [];
  let total = 0;
  for (const entry of list as unknown[]) {
    const { name, revision, ...rest } = (typeof entry === "string" ? { name: entry } : (entry ?? {})) as Record<string, unknown>;
    if (typeof name !== "string" || Object.keys(rest).length > 0) {
      throw invalid(`each of assets must be a name or {name, revision} (got ${JSON.stringify(entry)})`);
    }
    if (pins.some((p) => p.name === name)) throw invalid(`assets names "${name}" twice`);
    const asset = await findAsset(db, bundleId, name);
    // By name only: an id here would leave the page without the name it loads by.
    if (!asset || asset.name !== name) throw notFound("asset", name);
    const kept = given(revision) ? undefined : held.find((h) => h.pin.name === name)?.revision;
    const row = kept ?? (await requireRevision(db, asset, !given(revision) || revision === "latest" ? undefined : revisionNumber(revision)));
    total += row.size;
    pins.push({ name, revisionId: row.id, kept: kept !== undefined });
  }
  if (total > MAX_ARTIFACT_ASSET_BYTES) {
    throw tooLarge(`the artifact's assets are ${total} bytes together; the limit is ${MAX_ARTIFACT_ASSET_BYTES}`, { size: total, limit: MAX_ARTIFACT_ASSET_BYTES });
  }
  return pins;
}

/**
 * Replaces an artifact's pins, inside the transaction that writes the artifact
 * and after that write, which holds off other edits. A pin that was to stay as
 * it was must still be so: another edit may have moved it since it was read.
 */
export function* writePins(db: Db, tx: DbClient, artifactId: string, pins: AssetPin[]): Generator<unknown, void, any> {
  const { artifactAssetPins } = db.tables;
  if (pins.some((p) => p.kept)) {
    const now: { name: string; revisionId: string }[] = yield tx.select().from(artifactAssetPins).where(eq(artifactAssetPins.artifactId, artifactId));
    if (pins.some((p) => p.kept && !now.some((n) => n.name === p.name && n.revisionId === p.revisionId))) {
      throw new YapError("conflict", "the artifact's assets were changed meanwhile; nothing was saved: read it and try again");
    }
  }
  yield tx.delete(artifactAssetPins).where(eq(artifactAssetPins.artifactId, artifactId));
  if (pins.length > 0) yield tx.insert(artifactAssetPins).values(pins.map(({ name, revisionId }) => ({ id: newId(), artifactId, name, revisionId })));
}

/**
 * The bytes of an asset an artifact has pinned, for a caller who has opened the
 * artifact; no capability check. `revision` is the one the page was opened with:
 * if the artifact has since moved to another, the page is told to reload rather
 * than given a mix.
 */
export async function pinnedAssetContent(env: AssetEnv, artifactId: string, name: unknown, revision: unknown): Promise<AssetContent> {
  if (typeof name !== "string") throw invalid("name must be a string");
  const wanted = revisionNumber(revision);
  const found = (await pinRows(env.db, artifactId)).find((r) => r.pin.name === name);
  if (!found) throw notFound("asset", name);
  if (found.revision.revision !== wanted) {
    throw new YapError("conflict", `the artifact now has another revision of asset "${name}": open it again`);
  }
  return toContent(name, found.revision, await verifiedBytes(env, name, found.revision));
}
