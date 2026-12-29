/**
 * Bundles: the unit a user authors and stores — docs, artifacts, item-types,
 * files, and services live inside. Creation validates the entire design first
 * and applies it atomically-in-effect: invalid input is rejected with
 * actionable errors, never partially applied.
 */
import { and, asc, eq, inArray } from "drizzle-orm";

import { deleteBlobsAfterCommit, type BlobStore } from "../blob/index.js";
import type { Db } from "../db/index.js";
import type { YapLogger } from "../logger.js";
import { assetStorageKeys } from "./assetBlobs.js";
import { effectiveCapabilities, hasAnyCapability, requireCapability, resolveCapability } from "./capabilities.js";
import { forbidden, invalid, notFound } from "./errors.js";
import { logged, signalGrantsChanged, transact } from "./events.js";
import type { GrantTarget } from "./grants.js";
import { clampLimit, decodeCursor, toPage, type Page } from "./pagination.js";
import { serializeConfig, validatePropertyConfig, type PropertyConfig } from "./propertyConfig.js";
import { unknownLinkTargetMessage, withResolvedLinkTarget, type LinkTargetCandidate } from "./linkTargets.js";
import { getSpaceRow, toSpaceRef, type Space } from "./spaces.js";
import { newId, nowIso } from "./util.js";

// item → reference to another item in the same bundle (item://<id>);
// file → reference to a finalized file in the same bundle (file://<id>).
export const DATATYPES = ["text", "number", "boolean", "date", "item", "file"] as const;
export type Datatype = (typeof DATATYPES)[number];

export interface PropertyInput {
  name: string;
  datatype: Datatype;
  required?: boolean;
  /** When true the property holds an ordered list of values of `datatype`. */
  multi?: boolean;
  /** Per-datatype constraints (regex, number bounds/decimals, item bounds, …). */
  config?: PropertyConfig;
}

export interface ItemTypeInput {
  name: string;
  properties: PropertyInput[];
}

export interface BundleDocInput {
  name: string;
  content?: string;
  /** When true, load_bundle returns this doc's content automatically. */
  autoload?: boolean;
}

export interface BundleInput {
  name: string;
  description?: string;
  docs?: BundleDocInput[];
  itemTypes?: ItemTypeInput[];
}

export interface Bundle {
  id: string;
  spaceId: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Validates a bundle design, returning actionable error details. Validation
 * runs in full before any write so nothing is partially applied.
 */
export function validateBundleInput(input: BundleInput): string[] {
  const errors: string[] = [];
  if (!input.name?.trim()) errors.push("bundle name is required");
  const docNames = new Set<string>();
  for (const [i, doc] of (input.docs ?? []).entries()) {
    const docName = doc.name?.trim();
    if (!docName) {
      errors.push(`docs[${i}]: doc name is required`);
    } else if (docNames.has(docName)) {
      errors.push(`docs[${i}]: duplicate doc name "${docName}"`);
    } else {
      docNames.add(docName);
    }
  }
  const typeNames = new Set<string>();
  for (const [i, itemType] of (input.itemTypes ?? []).entries()) {
    const where = `itemTypes[${i}]`;
    const typeName = itemType.name?.trim();
    if (!typeName) {
      errors.push(`${where}: item-type name is required`);
    } else if (typeNames.has(typeName)) {
      errors.push(`${where}: duplicate item-type name "${typeName}"`);
    } else {
      typeNames.add(typeName);
    }
    const propNames = new Set<string>();
    for (const [j, prop] of (itemType.properties ?? []).entries()) {
      const propWhere = `${where}.properties[${j}]`;
      const propName = prop.name?.trim();
      if (!propName) {
        errors.push(`${propWhere}: property name is required`);
      } else if (propNames.has(propName)) {
        errors.push(`${propWhere}: duplicate property name "${propName}"`);
      } else {
        propNames.add(propName);
      }
      if (!DATATYPES.includes(prop.datatype)) {
        errors.push(
          `${propWhere}: invalid datatype ${JSON.stringify(prop.datatype)} (expected one of: ${DATATYPES.join(", ")})`,
        );
      } else {
        for (const err of validatePropertyConfig(prop.datatype, !!prop.multi, prop.config ?? {})) {
          errors.push(`${propWhere}: ${err}`);
        }
      }
    }
  }
  // Seeded link properties may target any type of this same call, in either
  // order and themselves included, but nothing else: the bundle is new, so
  // there is no other type to point at. Checked here, before any write.
  for (const [i, itemType] of (input.itemTypes ?? []).entries()) {
    for (const [j, prop] of (itemType.properties ?? []).entries()) {
      const target = prop.config?.itemType;
      if (prop.datatype !== "item" || target === undefined || target === null) continue;
      if (!typeNames.has(target)) {
        errors.push(`itemTypes[${i}].properties[${j}]: ${unknownLinkTargetMessage(prop.name?.trim() ?? "", target)}`);
      }
    }
  }
  return errors;
}

export async function createBundle(db: Db, userId: string, spaceId: string, input: BundleInput): Promise<Bundle> {
  const space = await getSpaceRow(db, spaceId);
  await requireCapability(db, userId, "create_bundles", { space: toSpaceRef(space) });

  const errors = validateBundleInput(input);
  if (errors.length > 0) {
    throw invalid("invalid bundle design", { errors });
  }

  const name = input.name.trim();
  const { bundles, bundleDocs, itemTypes, properties } = db.tables;
  const clash = await db.client
    .select({ id: bundles.id })
    .from(bundles)
    .where(and(eq(bundles.spaceId, spaceId), eq(bundles.name, name)));
  if (clash.length > 0) throw invalid(`a bundle named "${name}" already exists in this space`);

  const now = nowIso();
  const bundle: Bundle = {
    id: newId(),
    spaceId,
    name,
    description: input.description ?? "",
    createdAt: now,
    updatedAt: now,
  };
  // Types first, then properties: a link property stores its target's id, and
  // seeded types may link to each other in any order, so every id must exist
  // before the first property is written. validateBundleInput has already
  // refused any target outside this call, so resolution cannot fail here.
  const seeded = (input.itemTypes ?? []).map((itemType) => ({ itemType, id: newId(), name: itemType.name.trim() }));
  const candidates: LinkTargetCandidate[] = seeded.map((t) => ({ id: t.id, name: t.name }));
  const propRows = seeded.flatMap(({ itemType, id: itemTypeId }) =>
    itemType.properties.map((prop, order) => ({
      id: newId(),
      itemTypeId,
      name: prop.name.trim(),
      datatype: prop.datatype,
      required: prop.required ? 1 : 0,
      multi: prop.multi ? 1 : 0,
      config: serializeConfig(withResolvedLinkTarget(prop.name.trim(), prop.config, candidates)),
      sortOrder: order,
    })),
  );
  // One transaction: the bundle, its docs, types and properties land together
  // or not at all, so a failed seed never leaves a half-built bundle behind.
  const docRows = (input.docs ?? []).map((doc) => ({
    id: newId(),
    bundleId: bundle.id,
    name: doc.name.trim(),
    content: doc.content ?? "",
    autoload: doc.autoload ? 1 : 0,
    createdAt: now,
    updatedAt: now,
  }));
  await transact(db, function* (tx, record) {
    yield tx.insert(bundles).values(bundle);
    if (docRows.length > 0) yield tx.insert(bundleDocs).values(docRows);
    if (seeded.length > 0) {
      yield tx
        .insert(itemTypes)
        .values(seeded.map((t) => ({ id: t.id, bundleId: bundle.id, name: t.name, createdAt: now })));
    }
    if (propRows.length > 0) yield tx.insert(properties).values(propRows);
    // The bundle first, then what it was seeded with, one event each.
    const at = { bundleId: bundle.id, spaceId };
    record(
      { kind: "bundle", op: "create", entityId: bundle.id, ...at },
      ...docRows.map((d) => ({ kind: "doc" as const, op: "create" as const, entityId: d.id, ...at })),
      ...seeded.map((t) => ({ kind: "item_type" as const, op: "create" as const, entityId: t.id, ...at })),
    );
  });
  return bundle;
}

export async function getBundleRow(db: Db, bundleId: string): Promise<Bundle> {
  const { bundles } = db.tables;
  const rows = await db.client.select().from(bundles).where(eq(bundles.id, bundleId));
  if (rows.length === 0) throw notFound("bundle", bundleId);
  return rows[0]!;
}

export interface BundleContext {
  bundle: Bundle;
  space: Space;
}

/** Loads a bundle plus its space — the standard capability-check context. */
export async function getBundleContext(db: Db, bundleId: string): Promise<BundleContext> {
  const bundle = await getBundleRow(db, bundleId);
  const space = await getSpaceRow(db, bundle.spaceId);
  return { bundle, space };
}

/** Capability context for a check on this bundle (bundle overrides space). */
export function bundleCapabilityCtx(ctx: BundleContext): { space: ReturnType<typeof toSpaceRef>; bundleId: string } {
  return { space: toSpaceRef(ctx.space), bundleId: ctx.bundle.id };
}

/** Grant target for bundle-level grants. */
export async function bundleGrantTarget(db: Db, bundleId: string): Promise<GrantTarget> {
  const { bundle, space } = await getBundleContext(db, bundleId);
  return { type: "bundle", id: bundle.id, space };
}

/**
 * The caller's effective capabilities on a bundle (the same set MCP reports as
 * `role`), refusing with 404 when it is empty so the bundle's existence stays
 * hidden from outsiders. One grants query serves both the access check and the
 * role.
 */
export async function requireBundleRole(db: Db, userId: string, ctx: BundleContext): Promise<string[]> {
  const role = await effectiveCapabilities(db, userId, bundleCapabilityCtx(ctx));
  if (role.length === 0) throw notFound("bundle", ctx.bundle.id);
  return role;
}

/** Whether the caller holds `capability` on the bundle; never throws for a denial. */
export async function hasBundleCapability(
  db: Db,
  userId: string,
  capability: string,
  ctx: BundleContext,
): Promise<boolean> {
  return (await resolveCapability(db, userId, capability, bundleCapabilityCtx(ctx))).allowed;
}

/** Requires "bundle read access": at least one effective capability. */
export async function requireBundleReadAccess(db: Db, userId: string, ctx: BundleContext): Promise<void> {
  if (!(await hasAnyCapability(db, userId, bundleCapabilityCtx(ctx)))) {
    throw notFound("bundle", ctx.bundle.id);
  }
}

/**
 * The capability gate for everything *inside* a bundle (items, item-types,
 * docs, artifacts, assets, files, services). It keeps the bundle's existence hidden the same way the
 * bundle resource does: a true outsider — reached by no grant and holding no
 * other capability here — gets a 404, never a 403 that would confirm the
 * bundle exists. Anyone who can already see the bundle but lacks this one
 * capability, is explicitly denied it, or is clamped out by a token scope
 * still gets the informative 403 (carrying the deciding row). Use this instead
 * of calling requireCapability directly for any bundle-scoped action.
 */
export async function requireBundleCapability(
  db: Db,
  userId: string,
  capability: string,
  ctx: BundleContext,
): Promise<void> {
  const capCtx = bundleCapabilityCtx(ctx);
  const decision = await resolveCapability(db, userId, capability, capCtx);
  if (decision.allowed) return;
  // Hide existence only from genuine outsiders: an absence-of-grants denial
  // (not an explicit deny row or a token-scope clamp) and no other foothold.
  if (decision.decidedBy === "default_deny" && !(await hasAnyCapability(db, userId, capCtx))) {
    throw notFound("bundle", ctx.bundle.id);
  }
  throw forbidden(`missing capability ${capability}`, { capability, decidedBy: decision.decidedBy });
}

/** A bundle together with the caller's effective capabilities on it. */
export type BundleWithRole = Bundle & { role: string[] };

/**
 * Lists bundles in a space the user can see (any effective capability), each
 * carrying that capability set as `role`. The set computed for the visibility
 * check is kept, so reporting it costs no extra queries.
 */
export async function listBundles(
  db: Db,
  userId: string,
  spaceId: string,
  opts: { cursor?: string; limit?: string | number } = {},
): Promise<Page<BundleWithRole>> {
  const space = await getSpaceRow(db, spaceId);
  const { bundles } = db.tables;
  const limit = clampLimit(opts.limit);
  const offset = decodeCursor(opts.cursor);
  const rows = await db.client
    .select()
    .from(bundles)
    .where(eq(bundles.spaceId, spaceId))
    .orderBy(asc(bundles.createdAt), asc(bundles.id));
  const visible: BundleWithRole[] = [];
  for (const bundle of rows) {
    const role = await effectiveCapabilities(db, userId, { space: toSpaceRef(space), bundleId: bundle.id });
    if (role.length > 0) visible.push({ ...bundle, role });
  }
  return toPage(visible.slice(offset, offset + limit + 1), offset, limit);
}

export async function updateBundle(
  db: Db,
  userId: string,
  bundleId: string,
  patch: { name?: string; description?: string },
): Promise<Bundle> {
  const ctx = await getBundleContext(db, bundleId);
  // Invisible to users with no access at all (404, like GET); holders of some
  // access but not edit_bundles get an explicit 403 with the deciding row.
  await requireBundleReadAccess(db, userId, ctx);
  await requireCapability(db, userId, "edit_bundles", bundleCapabilityCtx(ctx));
  const { bundles } = db.tables;
  const name = patch.name !== undefined ? patch.name.trim() : undefined;
  if (name !== undefined) {
    if (!name) throw invalid("bundle name cannot be empty");
    const clash = await db.client
      .select({ id: bundles.id })
      .from(bundles)
      .where(and(eq(bundles.spaceId, ctx.bundle.spaceId), eq(bundles.name, name)));
    if (clash.some((r) => r.id !== bundleId)) {
      throw invalid(`a bundle named "${name}" already exists in this space`);
    }
  }
  await logged(
    db,
    (tx) =>
      tx
        .update(bundles)
        .set({
          ...(name !== undefined ? { name } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          updatedAt: nowIso(),
        })
        .where(eq(bundles.id, bundleId)),
    {
      kind: "bundle",
      op: "update",
      entityId: bundleId,
      bundleId,
      spaceId: ctx.bundle.spaceId,
      fields: (["name", "description"] as const).filter((f) => patch[f] !== undefined),
    },
  );
  return getBundleRow(db, bundleId);
}

export async function deleteBundle(
  db: Db,
  userId: string,
  bundleId: string,
  blob: BlobStore,
  logger?: Pick<YapLogger, "warn">,
): Promise<void> {
  const ctx = await getBundleContext(db, bundleId);
  await requireBundleReadAccess(db, userId, ctx);
  await requireCapability(db, userId, "delete_bundles", bundleCapabilityCtx(ctx));
  const { bundles, grants, files } = db.tables;
  // The database side is one transaction: capture the blob keys before the
  // file rows cascade away (FK), delete the bundle, and clean up its grant
  // rows (they have no FK to resources). The bytes go after commit, because
  // "deleting a file record deletes the underlying blob immediately" applies
  // to cascade deletions too, and a rollback cannot bring a blob back.
  // The change log gets one event, for the bundle: nothing under it is
  // announced, and a reader drops everything it holds under the bundle.
  const storageKeys = await transact(db, function* (tx, record) {
    const fileRows: { storageKey: string }[] = yield tx
      .select({ storageKey: files.storageKey })
      .from(files)
      .where(eq(files.bundleId, bundleId));
    const assetKeys = yield* assetStorageKeys(db, tx, [bundleId]);
    yield tx.delete(bundles).where(eq(bundles.id, bundleId));
    yield tx.delete(grants).where(and(eq(grants.resourceType, "bundle"), eq(grants.resourceId, bundleId)));
    record({ kind: "bundle", op: "delete", entityId: bundleId, bundleId, spaceId: ctx.bundle.spaceId });
    return [...fileRows.map((r) => r.storageKey), ...assetKeys];
  });
  signalGrantsChanged(db);
  await deleteBlobsAfterCommit(blob, storageKeys, logger);
}

/**
 * Resolves an item-type within a bundle by id, then by name. Item reads and
 * writes name their type either way. Link properties store their target as an
 * id; for a pin, the name step serves the rows the startup upgrade had to
 * leave alone (see linkTargets.ts).
 */
export async function resolveItemType(
  db: Db,
  bundleId: string,
  itemTypeRef: string,
): Promise<{ id: string; bundleId: string; name: string; createdAt: string }> {
  const { itemTypes } = db.tables;
  const rows = await db.client
    .select()
    .from(itemTypes)
    .where(and(eq(itemTypes.bundleId, bundleId), eq(itemTypes.id, itemTypeRef)));
  if (rows.length > 0) return rows[0]!;
  const byName = await db.client
    .select()
    .from(itemTypes)
    .where(and(eq(itemTypes.bundleId, bundleId), eq(itemTypes.name, itemTypeRef)));
  if (byName.length === 0) throw notFound("item-type", itemTypeRef);
  return byName[0]!;
}
