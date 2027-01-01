/**
 * Spaces: the organizational tier below the root. Deliberately flat — spaces
 * do not nest. Space creation is an account-level right, not a granted
 * capability — every user has it unless the operator denies them
 * `create_spaces`; creating a space makes the creator its manager, a stored role like
 * any other, so access stays row-decided and auditable (the personal space is the only
 * implicit-capability place in the system).
 */
import { and, asc, eq, inArray, or } from "drizzle-orm";

import { deleteBlobsAfterCommit, type BlobStore } from "../blob/index.js";
import type { Db } from "../db/index.js";
import type { YapLogger } from "../logger.js";
import { requireAccountCapability } from "./accountCapabilities.js";
import { assetStorageKeys } from "./assetBlobs.js";
import { assertCanCreateSpaces } from "./authScope.js";
import { effectiveCapabilities, hasAnyCapability, requireCapability, type SpaceRef } from "./capabilities.js";
import { invalid, notFound } from "./errors.js";
import { logged, signalGrantsChanged, transact } from "./events.js";
import { clampLimit, decodeCursor, toPage, type Page } from "./pagination.js";
import { isRole, ROLES } from "./roles.js";
import { newId, nowIso } from "./util.js";

export interface Space {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  keywords: string;
  context: string;
  personal: number;
  createdAt: string;
  updatedAt: string;
}

export async function createSpace(
  db: Db,
  userId: string,
  input: { name: string; description?: string; keywords?: string; context?: string },
): Promise<Space> {
  // Space creation is account-level (no granted-capability gate), so the
  // scope clamp has to be asserted here rather than in capability
  // resolution: a token needs editor or manager, a scoped key manager. The
  // operator's `create_spaces` denial is its own check: the scope rule also
  // guards user docs (assertAccountWrite), which a denial must not touch.
  assertCanCreateSpaces();
  await requireAccountCapability(db, userId, "create_spaces");
  const name = input.name?.trim();
  if (!name) throw invalid("space name is required");
  const { spaces, grants } = db.tables;
  const now = nowIso();
  const space: Space = {
    id: newId(),
    ownerId: userId,
    name,
    description: input.description ?? "",
    keywords: input.keywords ?? "",
    context: input.context ?? "",
    personal: 0,
    createdAt: now,
    updatedAt: now,
  };
  // The space and its owner's role are one transaction: either both land
  // or neither does.
  await transact(db, function* (tx, record) {
    yield tx.insert(spaces).values(space);
    record({ kind: "space", op: "create", entityId: space.id, bundleId: null, spaceId: space.id });
    yield tx.insert(grants).values({
      id: newId(),
      userId,
      resourceType: "space",
      resourceId: space.id,
      role: "manager",
      createdAt: now,
    });
  });
  signalGrantsChanged(db);
  return space;
}

/** A space together with the caller's effective capabilities on it. */
export type SpaceWithRole = Space & { role: string[] };

/**
 * The caller's effective capabilities on a space. Bundle-level grants do not
 * count here: someone holding only a bundle grant gets `[]` for the space.
 */
export async function spaceRole(db: Db, userId: string, space: Space): Promise<string[]> {
  return effectiveCapabilities(db, userId, { space: toSpaceRef(space) });
}

/** Like listSpacesForUser, with each space's `role` (one grants query per space). */
export async function listSpacesWithRole(
  db: Db,
  userId: string,
  opts: { cursor?: string; limit?: string | number } = {},
): Promise<Page<SpaceWithRole>> {
  const page = await listSpacesForUser(db, userId, opts);
  const data: SpaceWithRole[] = [];
  for (const space of page.data) data.push({ ...space, role: await spaceRole(db, userId, space) });
  return { ...page, data };
}

/** A space is reachable if the user owns it or holds any grant row on it or on a bundle inside it (a role this version does not know counts as none). */
export async function listSpacesForUser(
  db: Db,
  userId: string,
  opts: { cursor?: string; limit?: string | number } = {},
): Promise<Page<Space>> {
  const { spaces, grants, bundles } = db.tables;
  const rowsHeld = await db.client
    .select({ role: grants.role, resourceType: grants.resourceType, resourceId: grants.resourceId })
    .from(grants)
    .where(eq(grants.userId, userId));
  const granted = rowsHeld.filter((g) => g.role === null || isRole(g.role));
  const spaceIds = new Set<string>(granted.filter((g) => g.resourceType === "space").map((g) => g.resourceId));
  const bundleIds = granted.filter((g) => g.resourceType === "bundle").map((g) => g.resourceId);
  if (bundleIds.length > 0) {
    const rows = await db.client
      .select({ spaceId: bundles.spaceId })
      .from(bundles)
      .where(inArray(bundles.id, bundleIds));
    for (const row of rows) spaceIds.add(row.spaceId);
  }
  const limit = clampLimit(opts.limit);
  const offset = decodeCursor(opts.cursor);
  const reachable = or(
    eq(spaces.ownerId, userId),
    ...(spaceIds.size > 0 ? [inArray(spaces.id, [...spaceIds])] : []),
  );
  const rows = await db.client
    .select()
    .from(spaces)
    .where(reachable)
    .orderBy(asc(spaces.createdAt), asc(spaces.id))
    .limit(limit + 1)
    .offset(offset);
  return toPage(rows, offset, limit);
}

export async function getSpaceRow(db: Db, spaceId: string): Promise<Space> {
  const { spaces } = db.tables;
  const rows = await db.client.select().from(spaces).where(eq(spaces.id, spaceId));
  if (rows.length === 0) throw notFound("space", spaceId);
  return rows[0]!;
}

export function toSpaceRef(space: Space): SpaceRef {
  return { id: space.id, ownerId: space.ownerId, personal: space.personal };
}

/**
 * Space reachability: owner, any effective space-level capability, or a
 * role or an allow on a bundle inside the space (a bundle-only member must still
 * be able to address the space to reach their bundle).
 */
export async function canReachSpace(db: Db, userId: string, space: Space): Promise<boolean> {
  if (space.ownerId === userId) return true;
  if (await hasAnyCapability(db, userId, { space: toSpaceRef(space) })) return true;
  const { grants, bundles } = db.tables;
  const rows = await db.client
    .select({ id: grants.id })
    .from(grants)
    .innerJoin(bundles, eq(grants.resourceId, bundles.id))
    .where(
      and(
        eq(grants.userId, userId),
        eq(grants.resourceType, "bundle"),
        eq(bundles.spaceId, space.id),
        or(eq(grants.effect, "allow"), inArray(grants.role, [...ROLES])),
      ),
    );
  return rows.length > 0;
}

export async function updateSpace(
  db: Db,
  userId: string,
  spaceId: string,
  patch: { name?: string; description?: string; keywords?: string; context?: string },
): Promise<Space> {
  const space = await getSpaceRow(db, spaceId);
  if (space.personal && patch.name !== undefined && patch.name !== space.name) {
    throw invalid("the personal space cannot be renamed");
  }
  await requireCapability(db, userId, "manage_space", { space: toSpaceRef(space) });
  if (patch.name !== undefined && !patch.name.trim()) throw invalid("space name cannot be empty");
  const { spaces } = db.tables;
  const updated = {
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.keywords !== undefined ? { keywords: patch.keywords } : {}),
    ...(patch.context !== undefined ? { context: patch.context } : {}),
    updatedAt: nowIso(),
  };
  await logged(db, (tx) => tx.update(spaces).set(updated).where(eq(spaces.id, spaceId)), {
    kind: "space",
    op: "update",
    entityId: spaceId,
    bundleId: null,
    spaceId,
    fields: (["name", "description", "keywords", "context"] as const).filter((f) => patch[f] !== undefined),
  });
  return getSpaceRow(db, spaceId);
}

export async function deleteSpace(
  db: Db,
  userId: string,
  spaceId: string,
  blob: BlobStore,
  logger?: Pick<YapLogger, "warn">,
): Promise<void> {
  const space = await getSpaceRow(db, spaceId);
  if (space.personal) throw invalid("the personal space cannot be deleted");
  await requireCapability(db, userId, "manage_space", { space: toSpaceRef(space) });
  const { spaces, grants, bundles, files } = db.tables;
  // The database side is one transaction; the blob deletes run after commit,
  // because a rollback cannot bring a blob back. One event, for the space:
  // its bundles and everything in them go unannounced.
  const storageKeys = await transact(db, function* (tx, record) {
    // Grant rows reference resources by id without FK (resource may be a
    // space or a bundle), so clean up explicitly — including rows on
    // cascaded bundles.
    const bundleRows: { id: string }[] = yield tx
      .select({ id: bundles.id })
      .from(bundles)
      .where(eq(bundles.spaceId, spaceId));
    // Capture blob keys before the file rows cascade away.
    const fileRows: { storageKey: string }[] = yield tx
      .select({ storageKey: files.storageKey })
      .from(files)
      .where(eq(files.spaceId, spaceId));
    const assetKeys = yield* assetStorageKeys(db, tx, bundleRows.map((b) => b.id));
    yield tx.delete(spaces).where(eq(spaces.id, spaceId));
    yield tx.delete(grants).where(and(eq(grants.resourceType, "space"), eq(grants.resourceId, spaceId)));
    if (bundleRows.length > 0) {
      yield tx.delete(grants).where(
        and(
          eq(grants.resourceType, "bundle"),
          inArray(grants.resourceId, bundleRows.map((b) => b.id)),
        ),
      );
    }
    record({ kind: "space", op: "delete", entityId: spaceId, bundleId: null, spaceId });
    return [...fileRows.map((r) => r.storageKey), ...assetKeys];
  });
  signalGrantsChanged(db);
  await deleteBlobsAfterCommit(blob, storageKeys, logger);
}
