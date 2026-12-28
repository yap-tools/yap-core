/**
 * The capability names, and the four roles built from them: reader, writer,
 * editor and manager. This is their one definition, used for what a person is
 * on a space or bundle (grants.ts stores the role's name) and for what a
 * connection may do at most (an access key's or an OAuth authorization's
 * `role`, authScope.ts). Capabilities stay what is checked; a role is a named
 * list of them.
 *
 * A connection's role used to be called read-only, member or admin. Those
 * names are accepted for good: every value that names a connection's role,
 * from a request, the environment or a stored row, goes through
 * `parseConnectionRole`, so nothing past that point compares an old name. A
 * person's role never had them, and takes the four names only.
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

export const ROLES = ["reader", "writer", "editor", "manager"] as const;
export type Role = (typeof ROLES)[number];

const READER = ["read_items", "read_files"];
const WRITER = [...READER, "edit_items", "edit_files", "run_services"];
const EDITOR = [...WRITER, "edit_docs", "edit_services", "edit_bundles", "create_bundles"];
const MANAGER = [...EDITOR, "delete_bundles", "manage_roles", "manage_space"];

/**
 * What each role includes. On a connection, `manager` is no filter at all
 * (capabilities.ts), so it also passes on custom and later capabilities.
 */
export const ROLE_CAPABILITIES: Record<Role, readonly string[]> = {
  reader: READER,
  writer: WRITER,
  editor: EDITOR,
  manager: MANAGER,
};

const OLD_CONNECTION_ROLES = new Map<unknown, Role>([
  ["read-only", "reader"],
  ["member", "editor"],
  ["admin", "manager"],
]);

export function isRole(value: unknown): value is Role {
  return (ROLES as readonly unknown[]).includes(value);
}

/** The role a connection's value names, by its current or its old name; null for anything else. */
export function parseConnectionRole(value: unknown): Role | null {
  return isRole(value) ? value : (OLD_CONNECTION_ROLES.get(value) ?? null);
}

/** Whether everything on `role`'s list is also on `limit`'s. */
export function roleWithin(role: Role, limit: Role): boolean {
  return ROLE_CAPABILITIES[role].every((capability) => ROLE_CAPABILITIES[limit].includes(capability));
}
