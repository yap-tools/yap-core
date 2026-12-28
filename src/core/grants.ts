/**
 * Who has access to a space or bundle. The way to give it is a role (reader,
 * writer, editor or manager, roles.ts), stored by name in one row per person
 * and place; giving one replaces what the person had there. Before roles,
 * access was single rights: rows of (capability, effect), a deny being a
 * first-class row. Those still work and can still be given until 1.0, but in
 * one place a person has a role or single rights, never both: giving a single
 * right to someone with a role first writes the role out as single rights.
 * Custom capabilities are the exception, they keep rows of their own beside a
 * role. Which row decides is capabilities.ts.
 * Personal spaces accept no grants: sharing is disabled there entirely.
 * Rows are read back with the grantee's name and email beside the user id,
 * so whoever manages roles can see who holds what; a grant can name its
 * grantee by email instead of id.
 */
import { and, asc, eq, getTableColumns, inArray, isNotNull, or, sql } from "drizzle-orm";

import type { Db } from "../db/index.js";
import { CAPABILITY_NAME_PATTERN, decide, normalizeCapability, requireCapability, type Effect, type GrantRow } from "./capabilities.js";
import { invalid, notFound } from "./errors.js";
import { signalGrantsChanged } from "./events.js";
import { isRole, KNOWN_CAPABILITIES, ROLES } from "./roles.js";
import { getSpaceRow, toSpaceRef, type Space } from "./spaces.js";
import { getUser, getUserByEmail } from "./users.js";
import { newId, nowIso } from "./util.js";

interface GrantBase {
  id: string;
  userId: string;
  resourceType: string;
  resourceId: string;
  createdAt: string;
  /** The grantee's name and email (null when they have none), read with the row. */
  userName: string;
  userEmail: string | null;
}

/** A single right: one capability, allowed or denied. */
export interface Grant extends GrantBase {
  capability: string;
  effect: string;
}

/** The role a person has in a place. */
export interface RoleGrant extends GrantBase {
  role: string;
}

/** A role as listed: `resourceType` says where it was given. */
export interface ListedRole extends RoleGrant {
  /** On a bundle's list: the role was given on the space and holds here too. */
  fromSpace: boolean;
  /** This version has no role of that name, so it gives nothing. */
  unknown: boolean;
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
  /** One of the four roles: replaces what the person had here. Never together with the two below. */
  role?: unknown;
  /** The old way, until 1.0: single rights, added to what is there. A deny already there still wins. */
  capabilities?: unknown;
  effect?: unknown;
}

/** The new rows, and for single rights a warning that they are on their way out (not for custom capabilities, which no role can give). */
export interface GrantResult {
  data: (Grant | RoleGrant)[];
  warning?: string;
}

const SINGLE_RIGHTS_WARNING =
  "Giving a person single rights (capabilities with effect) goes away in 1.0. Give a role instead: reader, writer, editor or manager.";

/** Gives a person a role, or allows or denies them single rights. */
export async function grantAccess(db: Db, actorId: string, target: GrantTarget, input: GrantInput): Promise<GrantResult> {
  checkGrantee(input);
  if (target.space.personal) throw invalid("the personal space cannot be shared");
  const { role } = input;
  if (role != null) {
    if (input.capabilities != null || input.effect != null) {
      throw invalid("give either a role, or capabilities with effect, not both");
    }
    if (!isRole(role)) throw invalid("role must be one of the roles", { allowed: ROLES });
  }
  const rights = role != null ? [] : singleRights(input);
  await requireManageRoles(db, actorId, target);
  const grantee = await findGrantee(db, input);
  const { grants, bundles } = db.tables;
  const now = nowIso();
  const newRow = <T extends object>(fields: T) => ({
    id: newId(),
    userId: grantee.id,
    resourceType: target.type,
    resourceId: target.id,
    ...fields,
    createdAt: now,
  });
  const person = { userName: grantee.name, userEmail: grantee.email };

  if (role != null) {
    const row = newRow({ role });
    await db.transaction(function* (tx) {
      yield lockGrantee(db, tx, grantee.id);
      yield tx
        .delete(grants)
        .where(and(rowsOf(db, target, grantee.id), or(isNotNull(grants.role), inArray(grants.capability, [...KNOWN_CAPABILITIES]))));
      yield tx.insert(grants).values(row);
    });
    signalGrantsChanged(db);
    return { data: [{ ...row, ...person }] };
  }

  const rows = rights.map(newRow);
  const named = rights.map((right) => right.capability);
  const namesKnown = named.some((capability) => KNOWN_CAPABILITIES.includes(capability));
  const writtenOut = await db.transaction(function* (tx) {
    yield lockGrantee(db, tx, grantee.id);
    let held: GrantRow | undefined;
    // A custom capability has its own row beside a role, which then stays.
    if (namesKnown) {
      const rowsNow: (GrantRow & { resourceType: string })[] = yield tx
        .select({
          id: grants.id,
          role: grants.role,
          capability: grants.capability,
          effect: grants.effect,
          resourceType: grants.resourceType,
        })
        .from(grants)
        .where(
          and(
            eq(grants.userId, grantee.id),
            or(
              rowsOf(db, target, grantee.id),
              and(eq(grants.resourceType, "space"), eq(grants.resourceId, target.space.id)),
            ),
          ),
        );
      const onSpace = rowsNow.filter((row) => row.resourceType === "space");
      const onBundle = rowsNow.filter((row) => row.resourceType === "bundle");
      held = (target.type === "bundle" ? onBundle : onSpace).find((row) => row.role !== null);
      if (held) {
        const kept = roleAsRights(target.type, onBundle, onSpace).filter((right) => !named.includes(right.capability));
        yield tx.delete(grants).where(eq(grants.id, held.id));
        if (kept.length > 0) yield tx.insert(grants).values(kept.map(newRow));
        // While their role on the space let them manage roles, a deny of it on
        // a bundle in there decided nothing (`decide`). It goes with the role,
        // or it would start to.
        const managesRoles = [...kept, ...rights].some((r) => r.capability === "manage_roles" && r.effect === "allow");
        if (target.type === "space" && managesRoles && decide("manage_roles", [], onSpace).allowed) {
          yield tx
            .delete(grants)
            .where(
              and(
                eq(grants.userId, grantee.id),
                eq(grants.resourceType, "bundle"),
                eq(grants.capability, "manage_roles"),
                eq(grants.effect, "deny"),
                inArray(grants.resourceId, tx.select({ id: bundles.id }).from(bundles).where(eq(bundles.spaceId, target.id))),
              ),
            );
        }
      }
    }
    yield tx.insert(grants).values(rows);
    return held?.role;
  });
  signalGrantsChanged(db);
  return {
    data: rows.map((row) => ({ ...row, ...person })),
    ...(namesKnown
      ? {
          warning: writtenOut
            ? `${SINGLE_RIGHTS_WARNING} This person was ${writtenOut} here; that is now written out as single rights, with this change made.`
            : SINGLE_RIGHTS_WARNING,
        }
      : {}),
  };
}

/**
 * Locks a grantee's user row through a no-op update, so two changes to what
 * they have follow each other: the second sees what the first left behind,
 * instead of adding rows beside a role or a role beside rows.
 */
function lockGrantee(db: Db, tx: Db["client"], userId: string) {
  const { users } = db.tables;
  return tx.update(users).set({ name: sql`${users.name}` }).where(eq(users.id, userId));
}

type SingleRight = { capability: string; effect: Effect };

/**
 * A role in a place as the single rights that give the same access. A space
 * needs its allows only, since nothing is inherited there. A bundle inherits
 * from its space, so what the role leaves out is denied; except where the
 * space gives it all the same (managing roles, see `decide`), which no row
 * leaves as it was.
 */
function roleAsRights(on: GrantTarget["type"], bundleRows: GrantRow[], spaceRows: GrantRow[]): SingleRight[] {
  return KNOWN_CAPABILITIES.flatMap((capability): SingleRight[] => {
    if (on === "space") {
      return decide(capability, [], spaceRows).allowed ? [{ capability, effect: "allow" }] : [];
    }
    const decision = decide(capability, bundleRows, spaceRows);
    if (!decision.allowed) return [{ capability, effect: "deny" }];
    const own = typeof decision.decidedBy === "object" && decision.decidedBy.level === "bundle";
    return own ? [{ capability, effect: "allow" }] : [];
  });
}

function singleRights({ capabilities, effect }: GrantInput): SingleRight[] {
  if (capabilities == null && effect == null) {
    throw invalid("give a role: reader, writer, editor or manager", { allowed: ROLES });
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

/** Who has access to a space or bundle: single rights in `data`, roles in `roles`. */
export interface GrantListing {
  data: Grant[];
  roles: ListedRole[];
}

function rowsOf(db: Db, target: GrantTarget, userId: string) {
  const { grants } = db.tables;
  return and(eq(grants.userId, userId), eq(grants.resourceType, target.type), eq(grants.resourceId, target.id));
}

/**
 * The roles and single rights given here. On a bundle also the roles that
 * come from its space, marked `fromSpace`: those of everyone without a role
 * of their own on the bundle. Single rights on the space are listed there.
 */
export async function listGrants(db: Db, actorId: string, target: GrantTarget): Promise<GrantListing> {
  await requireManageRoles(db, actorId, target);
  const { grants, users } = db.tables;
  // grants.user_id cascades on user delete, so the inner join drops no row.
  const rows = await db.client
    .select({ ...getTableColumns(grants), userName: users.name, userEmail: users.email })
    .from(grants)
    .innerJoin(users, eq(users.id, grants.userId))
    .where(
      or(
        and(eq(grants.resourceType, target.type), eq(grants.resourceId, target.id)),
        and(eq(grants.resourceType, "space"), eq(grants.resourceId, target.space.id), isNotNull(grants.role)),
      ),
    )
    .orderBy(asc(grants.createdAt), asc(grants.id));
  const data: Grant[] = [];
  const roles: ListedRole[] = [];
  for (const { role, capability, effect, ...row } of rows) {
    if (role !== null) {
      roles.push({ ...row, role, fromSpace: row.resourceType !== target.type, unknown: !isRole(role) });
    } else if (capability !== null && effect !== null) {
      data.push({ ...row, capability, effect });
    }
  }
  const ownRole = new Set(roles.filter((r) => !r.fromSpace).map((r) => r.userId));
  return { data, roles: roles.filter((r) => !r.fromSpace || !ownRole.has(r.userId)) };
}

/** Deletes one row given here, a role or a single right, by its id. */
export async function deleteGrant(db: Db, actorId: string, target: GrantTarget, grantId: string): Promise<void> {
  // Authorize first — otherwise the 404-vs-403 split lets an unauthorized
  // caller probe which grant ids exist.
  await requireManageRoles(db, actorId, target);
  const { grants } = db.tables;
  const row = and(eq(grants.id, grantId), eq(grants.resourceType, target.type), eq(grants.resourceId, target.id));
  const removed = await db.transaction(function* (tx) {
    const found: { userId: string }[] = yield tx.select({ userId: grants.userId }).from(grants).where(row);
    if (found.length === 0) return found;
    // Behind the lock, so a role being written out as single rights is not
    // removed halfway, which would leave the rights behind.
    yield lockGrantee(db, tx, found[0]!.userId);
    const deleted: { userId: string }[] = yield tx.delete(grants).where(row).returning({ userId: grants.userId });
    return deleted;
  });
  if (removed.length === 0) throw notFound("grant", grantId);
  signalGrantsChanged(db);
}

/**
 * Removes everything a person has on this space or bundle: role, single
 * rights and custom capabilities. On a bundle they are then back to what the space gives them.
 */
export async function removeAccess(db: Db, actorId: string, target: GrantTarget, input: Grantee): Promise<void> {
  checkGrantee(input);
  await requireManageRoles(db, actorId, target);
  const grantee = await findGrantee(db, input);
  const { grants } = db.tables;
  const removed = await db.transaction(function* (tx) {
    yield lockGrantee(db, tx, grantee.id);
    const rows: { id: string }[] = yield tx.select({ id: grants.id }).from(grants).where(rowsOf(db, target, grantee.id));
    yield tx.delete(grants).where(rowsOf(db, target, grantee.id));
    return rows;
  });
  if (removed.length === 0) throw notFound("grants for user", grantee.id);
  signalGrantsChanged(db);
}

/** Resolves a space-level grant target. */
export async function spaceGrantTarget(db: Db, spaceId: string): Promise<GrantTarget> {
  const space = await getSpaceRow(db, spaceId);
  return { type: "space", id: spaceId, space };
}
