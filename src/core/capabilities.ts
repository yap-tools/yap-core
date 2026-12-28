/**
 * Capability resolution — the heart of the permission model.
 *
 * Storage: per user and resource, one role by name, or single rights as
 * allow/deny rows (capability, effect). A role is its list of capabilities
 * (roles.ts) and answers for every known one, so nothing comes through from
 * the space past a role on the bundle; a role name this version does not know
 * gives nothing. Single rights: most-specific-wins. A bundle-level row
 * overrides the space; deny beats allow at the same level; absence inherits,
 * from the space's role or rows, ultimately defaulting to deny. Custom
 * capabilities are single rights only and are decided beside a role. One
 * exception keeps people from locking themselves out of a bundle, see `decide`.
 * The personal space is the one place rows are not consulted: its owner
 * implicitly holds every capability.
 *
 * `decide` is a pure function over the fetched rows so the three-state
 * algorithm can be unit-tested exhaustively; `resolveCapability` is the
 * db-backed wrapper.
 */
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";

import type { Db } from "../db/index.js";
import { currentScope, type TokenScope } from "./authScope.js";
import { forbidden } from "./errors.js";
import { isRole, KNOWN_CAPABILITIES, ROLE_CAPABILITIES } from "./roles.js";

export { CONTAINER_CAPABILITIES, CONTENT_CAPABILITIES, KNOWN_CAPABILITIES } from "./roles.js";

/** Legacy capability names accepted at API boundaries (pre-rename hook
 * capabilities). Grant writes and capability checks normalize through this
 * map so old names keep working; stored rows are already migrated to the new
 * names by migration 0006. */
const LEGACY_CAPABILITY_ALIASES: Record<string, string> = {
  fire_hooks: "run_services",
  edit_hooks: "edit_services",
};

/** Maps a legacy capability name to its current name; unknown/current names
 * pass through unchanged. */
export function normalizeCapability(name: string): string {
  return LEGACY_CAPABILITY_ALIASES[name] ?? name;
}

/** The set is open-ended and extensible: any slug-shaped name is a valid capability. */
export const CAPABILITY_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

export type Effect = "allow" | "deny";

/** A stored grant: a role, or a single right (capability and effect). */
export interface GrantRow {
  id: string;
  role: string | null;
  capability: string | null;
  effect: string | null;
}

export type Decision =
  | { allowed: true; decidedBy: "personal_owner" }
  | { allowed: boolean; decidedBy: { grantId: string; level: "bundle" | "space"; effect: Effect; role?: string } }
  | { allowed: false; decidedBy: "default_deny" }
  | { allowed: false; decidedBy: "token_scope" | "key_scope" };

/**
 * Does the request's scope (if any — an OAuth token's or a scoped access
 * key's) permit this capability on this resource? Evaluated ahead of grant
 * resolution AND ahead of the personal-owner shortcut — a reader token or
 * key stays at reader even in the holder's own personal space.
 * `allowed = liveGrants ∧ mask ∧ restriction`; a key scope has no restriction.
 */
export function scopeAllows(scope: TokenScope, capability: string, ctx: CapabilityContext): boolean {
  const cap = normalizeCapability(capability);
  // Manager is the absence of a mask: full delegation, clamped only by the
  // user's live grants. Anything else, an unknown role included, gets its set.
  if (scope.role !== "manager" && !ROLE_CAPABILITIES[scope.role]?.includes(cap)) return false;
  if (scope.spaces?.length || scope.bundles?.length) {
    const inSpaces = scope.spaces?.includes(ctx.space.id) ?? false;
    const inBundles = (ctx.bundleId !== undefined && scope.bundles?.includes(ctx.bundleId)) ?? false;
    if (!inSpaces && !inBundles) return false;
  }
  return true;
}

/** What one level says about a capability; null when it says nothing and the next level is asked. */
function decideAt(level: "bundle" | "space", capability: string, rows: GrantRow[]): Decision | null {
  const held = KNOWN_CAPABILITIES.includes(capability) ? rows.find((r) => r.role !== null) : undefined;
  if (held) {
    // Nothing, not even a reason that would confirm the place to an outsider.
    if (!isRole(held.role)) return { allowed: false, decidedBy: "default_deny" };
    const allowed = ROLE_CAPABILITIES[held.role].includes(capability);
    return { allowed, decidedBy: { grantId: held.id, level, effect: allowed ? "allow" : "deny", role: held.role } };
  }
  const single = rows.filter((r) => r.capability === capability);
  const denyRow = single.find((r) => r.effect === "deny");
  const row = denyRow ?? single[0];
  if (!row) return null;
  return { allowed: !denyRow, decidedBy: { grantId: row.id, level, effect: denyRow ? "deny" : "allow" } };
}

/**
 * Pure evaluation over a user's already-fetched rows on a bundle and its
 * space: the bundle's answer, else the space's, else no.
 *
 * The exception: `manage_roles` on the space also holds on a bundle where a
 * role leaves it out, so whoever manages a space can always give and remove
 * access in it, their own included. Where neither place has a role, a deny on
 * the bundle wins as for any single right.
 */
export function decide(capability: string, bundleRows: GrantRow[], spaceRows: GrantRow[]): Decision {
  const onBundle = decideAt("bundle", capability, bundleRows);
  if (onBundle?.allowed) return onBundle;
  const onSpace = decideAt("space", capability, spaceRows);
  if (onBundle) {
    const hasRole = [...bundleRows, ...spaceRows].some((r) => r.role !== null);
    return capability === "manage_roles" && hasRole && onSpace?.allowed ? onSpace : onBundle;
  }
  return onSpace ?? { allowed: false, decidedBy: "default_deny" };
}

export interface SpaceRef {
  id: string;
  ownerId: string;
  personal: number;
}

export interface CapabilityContext {
  space: SpaceRef;
  bundleId?: string;
}

export async function resolveCapability(
  db: Db,
  userId: string,
  capability: string,
  ctx: CapabilityContext,
): Promise<Decision> {
  const cap = normalizeCapability(capability);
  const scoped = currentScope();
  if (scoped && !scopeAllows(scoped.scope, cap, ctx)) {
    return { allowed: false, decidedBy: scoped.source === "key" ? "key_scope" : "token_scope" };
  }
  if (ctx.space.personal && ctx.space.ownerId === userId) {
    return { allowed: true, decidedBy: "personal_owner" };
  }
  const { grants } = db.tables;
  const rows = await db.client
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
        eq(grants.userId, userId),
        or(eq(grants.capability, cap), isNotNull(grants.role)),
        or(
          and(eq(grants.resourceType, "space"), eq(grants.resourceId, ctx.space.id)),
          ...(ctx.bundleId ? [and(eq(grants.resourceType, "bundle"), eq(grants.resourceId, ctx.bundleId))] : []),
        ),
      ),
    );
  const bundleRows = rows.filter((r) => r.resourceType === "bundle");
  const spaceRows = rows.filter((r) => r.resourceType === "space");
  return decide(cap, bundleRows, spaceRows);
}

/** Throws `forbidden` (with the deciding row identified) unless allowed. */
export async function requireCapability(
  db: Db,
  userId: string,
  capability: string,
  ctx: CapabilityContext,
): Promise<void> {
  const decision = await resolveCapability(db, userId, capability, ctx);
  if (!decision.allowed) {
    throw forbidden(`missing capability ${capability}`, { capability, decidedBy: decision.decidedBy });
  }
}

/**
 * Effective capability set for role display: every capability either known or
 * mentioned in the user's rows on this space/bundle, resolved individually.
 */
export async function effectiveCapabilities(
  db: Db,
  userId: string,
  ctx: CapabilityContext,
): Promise<string[]> {
  const tokenScope = currentScope()?.scope;
  if (ctx.space.personal && ctx.space.ownerId === userId) {
    return KNOWN_CAPABILITIES.filter((cap) => !tokenScope || scopeAllows(tokenScope, cap, ctx)).sort();
  }
  const { grants } = db.tables;
  const resourceIds = ctx.bundleId ? [ctx.space.id, ctx.bundleId] : [ctx.space.id];
  const rows = await db.client
    .select({
      id: grants.id,
      role: grants.role,
      effect: grants.effect,
      capability: grants.capability,
      resourceType: grants.resourceType,
      resourceId: grants.resourceId,
    })
    .from(grants)
    .where(and(eq(grants.userId, userId), inArray(grants.resourceId, resourceIds)));
  const caps = new Set<string>([...KNOWN_CAPABILITIES, ...rows.flatMap((r) => r.capability ?? [])]);
  const bundleRows = rows.filter((r) => r.resourceType === "bundle" && r.resourceId === ctx.bundleId);
  const spaceRows = rows.filter((r) => r.resourceType === "space" && r.resourceId === ctx.space.id);
  const result: string[] = [];
  for (const cap of caps) {
    if (tokenScope && !scopeAllows(tokenScope, cap, ctx)) continue;
    const decision = decide(cap, bundleRows, spaceRows);
    if (decision.allowed) result.push(cap);
  }
  return result.sort();
}

/**
 * "Bundle read access": the user holds at least one effective allow of any
 * capability on the bundle. Gates load_bundle, read_docs, and bundle listing.
 */
export async function hasAnyCapability(db: Db, userId: string, ctx: CapabilityContext): Promise<boolean> {
  const caps = await effectiveCapabilities(db, userId, ctx);
  return caps.length > 0;
}
