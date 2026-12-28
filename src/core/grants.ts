/**
 * Grant rows: (user, resource, capability, effect), one per capability. A
 * revoke (deny) is a first-class row. The usual way to give access is a
 * permission (read, write or manage, permissions.ts): setting one replaces the
 * person's rows on that space or bundle with the rows it stands for. Nothing
 * stores the permission itself; it is worked out from the rows when they are
 * listed. Single capabilities can be allowed or denied on top, as exceptions.
 * Personal spaces accept no grants: sharing is disabled there entirely.
 * Rows are read back with the grantee's name and email beside the user id,
 * so whoever manages roles can see who holds what; a grant can name its
 * grantee by email instead of id.
 */
import { and, asc, eq, getTableColumns, inArray, sql } from "drizzle-orm";

import type { Db } from "../db/index.js";
import { CAPABILITY_NAME_PATTERN, normalizeCapability, requireCapability } from "./capabilities.js";
import { invalid, notFound } from "./errors.js";
import { signalGrantsChanged } from "./events.js";
import { isPermission, KNOWN_CAPABILITIES, PERMISSION_CAPABILITIES, PERMISSIONS, type Permission } from "./permissions.js";
import { getSpaceRow, toSpaceRef, type Space } from "./spaces.js";
import { getUser, getUserByEmail } from "./users.js";
import { newId, nowIso } from "./util.js";

export interface Grant {
  id: string;
  userId: string;
  resourceType: string;
  resourceId: string;
  capability: string;
  effect: string;
  createdAt: string;
  /** The grantee's name and email (null when they have none), read with the row. */
  userName: string;
  userEmail: string | null;
}

export interface GrantTarget {
  type: "space" | "bundle";
  id: string;
  /** The space the target lives in (the bundle's space for bundle targets). */
  space: Space;
}

async function requireManageRoles(db: Db, actorId: string, target: GrantTarget): Promise<void> {
  await requireCapability(db, actorId, "manage_roles", {
    space: toSpaceRef(target.space),
    ...(target.type === "bundle" ? { bundleId: target.id } : {}),
  });
}

/** Who a grant is for: exactly one of a user id and an email. */
export interface Grantee {
  userId?: unknown;
  email?: unknown;
}

function checkGrantee(input: Grantee): void {
  const byId = input.userId != null;
  if (byId === (input.email != null)) {
    throw invalid(byId ? "give the grantee by user id or by email, not both" : "a grantee is required: a user id or an email");
  }
  if (byId && typeof input.userId !== "string") throw invalid("user id must be a string");
}

/**
 * The grantee must exist. By email: the stored address, normalised the same
 * way; a user who has not logged in yet (an invite) is a valid grantee, and
 * no user is ever created here.
 */
function findGrantee(db: Db, input: Grantee) {
  return input.userId != null ? getUser(db, input.userId as string) : getUserByEmail(db, input.email);
}

export interface GrantInput extends Grantee {
  /** read, write or manage: replaces what the person had here. Never together with the two below. */
  permission?: unknown;
  /** The advanced way: rows for single capabilities, added to what is there. A deny already there still wins. */
  capabilities?: unknown;
  effect?: unknown;
}

/** Gives a person a permission, or allows or denies them single capabilities. Returns the new rows. */
export async function grantAccess(db: Db, actorId: string, target: GrantTarget, input: GrantInput): Promise<Grant[]> {
  checkGrantee(input);
  if (target.space.personal) throw invalid("the personal space cannot be shared");
  const { permission } = input;
  if (permission != null) {
    if (input.capabilities != null || input.effect != null) {
      throw invalid("give either permission, or capabilities with effect, not both");
    }
    if (!isPermission(permission)) throw invalid("permission must be one of the permissions", { allowed: PERMISSIONS });
  }
  const wanted = permission != null ? permissionRows(target.type, permission) : exceptionRows(input);
  await requireManageRoles(db, actorId, target);
  const grantee = await findGrantee(db, input);

  const { grants, users } = db.tables;
  const now = nowIso();
  const rows = wanted.map((row) => ({
    id: newId(),
    userId: grantee.id,
    resourceType: target.type,
    resourceId: target.id,
    ...row,
    createdAt: now,
  }));
  await db.transaction(function* (tx) {
    if (permission != null) {
      // Locks the grantee's row through a no-op update, so two permissions set
      // at once follow each other instead of leaving the rows of both.
      yield tx.update(users).set({ name: sql`${users.name}` }).where(eq(users.id, grantee.id));
      yield tx
        .delete(grants)
        .where(and(rowsOf(db, target, grantee.id), inArray(grants.capability, [...KNOWN_CAPABILITIES])));
    }
    yield tx.insert(grants).values(rows);
  });
  signalGrantsChanged(db);
  return rows.map((row) => ({ ...row, userName: grantee.name, userEmail: grantee.email }));
}

type CapabilityRow = { capability: string; effect: "allow" | "deny" };

/**
 * A permission as rows. A space needs its allows only, since nothing is
 * inherited there. A bundle inherits from its space, so everything the
 * permission leaves out is denied, or a bundle set to read would keep the
 * space's write.
 */
function permissionRows(on: GrantTarget["type"], permission: Permission): CapabilityRow[] {
  const included = PERMISSION_CAPABILITIES[permission];
  return KNOWN_CAPABILITIES.flatMap((capability): CapabilityRow[] => {
    if (included.includes(capability)) return [{ capability, effect: "allow" }];
    return on === "bundle" ? [{ capability, effect: "deny" }] : [];
  });
}

function exceptionRows({ capabilities, effect }: GrantInput): CapabilityRow[] {
  if (capabilities == null && effect == null) {
    throw invalid("give a permission (read, write or manage), or capabilities with effect", { allowed: PERMISSIONS });
  }
  if (effect !== "allow" && effect !== "deny") {
    throw invalid(`effect must be "allow" or "deny"`);
  }
  const names: unknown[] = Array.isArray(capabilities) ? capabilities : [capabilities];
  if (capabilities == null || names.length === 0) {
    throw invalid("capabilities must be a capability name or a non-empty array of them");
  }
  return names.map((capability) => {
    if (typeof capability !== "string" || !CAPABILITY_NAME_PATTERN.test(capability)) {
      throw invalid(`invalid capability name: ${JSON.stringify(capability)}`);
    }
    // Legacy capability names (e.g. "fire_hooks") are normalized before
    // storage, so every stored row carries the current name.
    return { capability: normalizeCapability(capability), effect };
  });
}

/** What one person holds on a space or bundle, as a permission. */
export interface PersonAccess {
  userId: string;
  userName: string;
  userEmail: string | null;
  /** `custom`: their rows match none of the three. */
  permission: Permission | "custom";
}

/**
 * Each person's permission, worked out from their rows here alone, so on a
 * bundle it is `custom` where some capability is left to the space. Rows for
 * custom capabilities do not count: setting a permission leaves them alone.
 */
function permissionsFromRows(on: GrantTarget["type"], rows: Grant[]): PersonAccess[] {
  const people = new Map<string, Grant[]>();
  for (const row of rows) people.set(row.userId, [...(people.get(row.userId) ?? []), row]);
  return [...people.values()].map((held) => {
    const effectOf = (capability: string) => {
      const effects = held.filter((row) => row.capability === capability).map((row) => row.effect);
      if (effects.includes("deny")) return "deny";
      // On a space, no row and a deny come to the same: nothing is inherited.
      return effects.length > 0 ? "allow" : on === "space" ? "deny" : "inherit";
    };
    const permission = PERMISSIONS.find((p) =>
      KNOWN_CAPABILITIES.every(
        (capability) => effectOf(capability) === (PERMISSION_CAPABILITIES[p].includes(capability) ? "allow" : "deny"),
      ),
    );
    const { userId, userName, userEmail } = held[0]!;
    return { userId, userName, userEmail, permission: permission ?? "custom" };
  });
}

/** The rows on a space or bundle, and what they come to for each person. */
export interface GrantListing {
  data: Grant[];
  people: PersonAccess[];
}

function rowsOf(db: Db, target: GrantTarget, userId: string) {
  const { grants } = db.tables;
  return and(eq(grants.userId, userId), eq(grants.resourceType, target.type), eq(grants.resourceId, target.id));
}

export async function listGrants(db: Db, actorId: string, target: GrantTarget): Promise<GrantListing> {
  await requireManageRoles(db, actorId, target);
  const { grants, users } = db.tables;
  // grants.user_id cascades on user delete, so the inner join drops no row.
  const data = await db.client
    .select({ ...getTableColumns(grants), userName: users.name, userEmail: users.email })
    .from(grants)
    .innerJoin(users, eq(users.id, grants.userId))
    .where(and(eq(grants.resourceType, target.type), eq(grants.resourceId, target.id)))
    .orderBy(asc(grants.createdAt), asc(grants.id));
  return { data, people: permissionsFromRows(target.type, data) };
}

export async function deleteGrant(db: Db, actorId: string, target: GrantTarget, grantId: string): Promise<void> {
  // Authorize first — otherwise the 404-vs-403 split lets an unauthorized
  // caller probe which grant ids exist.
  await requireManageRoles(db, actorId, target);
  const { grants } = db.tables;
  const rows = await db.client
    .select({ id: grants.id })
    .from(grants)
    .where(and(eq(grants.id, grantId), eq(grants.resourceType, target.type), eq(grants.resourceId, target.id)));
  if (rows.length === 0) throw notFound("grant", grantId);
  await db.client.delete(grants).where(eq(grants.id, grantId));
  signalGrantsChanged(db);
}

/**
 * Removes every row a person has on this space or bundle, custom capabilities
 * included. On a bundle they are then back to what the space gives them.
 */
export async function removeAccess(db: Db, actorId: string, target: GrantTarget, input: Grantee): Promise<void> {
  checkGrantee(input);
  await requireManageRoles(db, actorId, target);
  const grantee = await findGrantee(db, input);
  const removed = await db.client
    .delete(db.tables.grants)
    .where(rowsOf(db, target, grantee.id))
    .returning({ id: db.tables.grants.id });
  if (removed.length === 0) throw notFound("grants for user", grantee.id);
  signalGrantsChanged(db);
}

/** Resolves a space-level grant target. */
export async function spaceGrantTarget(db: Db, spaceId: string): Promise<GrantTarget> {
  const space = await getSpaceRow(db, spaceId);
  return { type: "space", id: spaceId, space };
}
