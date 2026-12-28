/**
 * The capability names, and the three permissions built from them: read, write
 * and manage. This is their one definition, used for a person's grants
 * (grants.ts) and for what a connection may do at most (an access key's or an
 * OAuth authorization's `role`, authScope.ts). Capabilities stay what is
 * checked; a permission is a named set of them.
 *
 * A connection's permission used to be called read-only, member or admin.
 * Those names are accepted for good: every value that names one, from a
 * request, the environment or a stored row, goes through `parsePermission`,
 * so nothing past that point compares an old name.
 */
export const CONTENT_CAPABILITIES = [
  "read_items",
  "edit_items",
  "edit_docs",
  "read_files",
  "edit_files",
  "run_services",
  "edit_services",
] as const;

/** Container capabilities manage the space itself; they cascade mechanically
 * like any capability but gate space-level actions, not bundle content. */
export const CONTAINER_CAPABILITIES = [
  "create_bundles",
  "edit_bundles",
  "delete_bundles",
  "manage_roles",
  "manage_space",
] as const;

export const KNOWN_CAPABILITIES: readonly string[] = [...CONTENT_CAPABILITIES, ...CONTAINER_CAPABILITIES];

/** Lowest first: each includes the ones before it. */
export const PERMISSIONS = ["read", "write", "manage"] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * What each permission includes. On a connection, `manage` is no filter at all
 * (capabilities.ts), so it also passes on custom and later capabilities.
 */
export const PERMISSION_CAPABILITIES: Record<Permission, readonly string[]> = {
  read: ["read_items", "read_files"],
  write: [...CONTENT_CAPABILITIES, "create_bundles", "edit_bundles"],
  manage: KNOWN_CAPABILITIES,
};

const OLD_NAMES = new Map<unknown, Permission>([
  ["read-only", "read"],
  ["member", "write"],
  ["admin", "manage"],
]);

export function isPermission(value: unknown): value is Permission {
  return (PERMISSIONS as readonly unknown[]).includes(value);
}

/** The permission a connection's role names, by its current or its old name; null for anything else. */
export function parsePermission(value: unknown): Permission | null {
  return isPermission(value) ? value : (OLD_NAMES.get(value) ?? null);
}

/** Whether `held` is `needed` or higher. */
export function permissionCovers(held: Permission, needed: Permission): boolean {
  return PERMISSIONS.indexOf(held) >= PERMISSIONS.indexOf(needed);
}
