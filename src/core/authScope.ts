/**
 * Scope request context. Two credentials can carry a scope that narrows
 * their user's authority: an OAuth token (a role mask and, optionally, a
 * resource restriction) and a scoped access key (a role mask only). The clamp
 * has to reach capability resolution deep inside core without re-typing every
 * `userId: string` signature, so the scope rides request-scoped
 * AsyncLocalStorage: established at the two transport entry points (the REST
 * handler wrapper and the MCP tool wrapper) and read inside
 * `resolveCapability` / `effectiveCapabilities`.
 *
 * The context says where its scope came from (`source`), because the two are
 * not always interchangeable outside capability resolution: a manager token
 * may manage credentials, a scoped key never may. Neither is ever the person:
 * both are delegated credentials (`onDelegatedCredential`).
 *
 * Absence of a context means full authority of the authenticated user — an
 * unscoped access key, sysadmin provisioning, and background jobs all run
 * unscoped, which is exactly the pre-OAuth behavior.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { forbidden } from "./errors.js";
import type { Role } from "./roles.js";

/** A scoped access key's fixed scope: a role mask only, never a place. */
export interface KeyScope {
  role: Role;
}

export interface TokenScope {
  /** Role mask; "manager" means no capability clamp (full delegation). */
  role: Role;
  /** Resource restriction: when either list is present, only the listed
   * spaces (with everything inside them) and bundles are reachable. */
  spaces?: string[];
  bundles?: string[];
}

/** A scope from an OAuth token: delegated identity, bound to its grant. */
export interface TokenAuth {
  source: "token";
  userId: string;
  grantId: string;
  scope: TokenScope;
}

/**
 * A scope from a scoped access key: the key's fixed role mask. Never a
 * resource restriction — a key scope limits what the key may do, never where;
 * "where" is what grants are for.
 */
export interface KeyAuth {
  source: "key";
  userId: string;
  keyId: string;
  scope: KeyScope;
}

/** Whatever narrows the current request, if anything does. */
export type ScopedAuth = TokenAuth | KeyAuth;

const storage = new AsyncLocalStorage<ScopedAuth>();

export function runWithScope<T>(auth: ScopedAuth, fn: () => T): T {
  return storage.run(auth, fn);
}

export function currentScope(): ScopedAuth | undefined {
  return storage.getStore();
}

/**
 * Runs `fn` with no scope in effect, and so does everything it schedules. For
 * work that outlives the request that started it and acts as someone else: the
 * service scheduler arms a schedule's timer while handling an edit, and a timer
 * inherits the async context it was created in — so every fire runs through
 * this, or it would be judged against the *editor's* scope.
 */
export function runOutsideScope<T>(fn: () => T): T {
  return storage.exit(fn);
}

/**
 * Credential management (access-key CRUD, connected-app grants) is the
 * privilege-escalation path of every scoped credential — a minted key would
 * outlive and out-power the credential that created it. Unscoped keys always
 * may; tokens only at role manager (the explicit "act fully as me" delegation
 * the web app asks for); scoped keys never, whatever their role, so a narrow
 * key can neither widen itself nor mint a wider one.
 */
export function assertCanManageCredentials(): void {
  const auth = currentScope();
  if (!auth) return;
  if (auth.source === "key") {
    throw forbidden("this access key is scoped: managing keys and connected apps needs an unscoped key or an OAuth login with manager", {
      decidedBy: "key_scope",
    });
  }
  if (auth.scope.role !== "manager") {
    throw forbidden(
      "credential management requires an access key or an authorization with manager",
    );
  }
}

// Checks by a connection's role name, for the account-level actions no
// capability covers. Each lists the roles it lets through, so a role it does
// not know is refused.
const ACCOUNT_WRITE_ROLES: readonly Role[] = ["writer", "editor", "manager"];
const TOKEN_CREATE_SPACE_ROLES: readonly Role[] = ["editor", "manager"];
const KEY_CREATE_SPACE_ROLES: readonly Role[] = ["manager"];

/** Account-level writes (user docs) are denied to a reader scope, token or
 * key alike. */
export function assertAccountWrite(): void {
  const auth = currentScope();
  if (auth && !ACCOUNT_WRITE_ROLES.includes(auth.scope.role)) {
    if (auth.source === "key") throw forbidden("this access key is limited to reader", { decidedBy: "key_scope" });
    throw forbidden("this authorization is limited to reader");
  }
}

/**
 * Is the request running on a delegated credential: an OAuth token or a scoped
 * access key, at any role? Such a credential stands in for its user but is
 * never the user in person, so it cannot give the approvals only a person
 * gives (a REST service write counting as its author's approval).
 */
export function onDelegatedCredential(): boolean {
  return currentScope() !== undefined;
}

/** The calling key's scope when the request runs on a scoped key. */
export function currentKeyScope(): KeyScope | undefined {
  const auth = currentScope();
  return auth?.source === "key" ? auth.scope : undefined;
}

/**
 * The scope rule for creating a space, which is account-level (no granted
 * capability to clamp): a token needs role editor or manager, and since
 * `create_spaces` sits outside the role masks, a scoped key needs manager.
 */
export function assertCanCreateSpaces(): void {
  const auth = currentScope();
  if (!auth) return;
  const { role } = auth.scope;
  if (auth.source === "key") {
    if (KEY_CREATE_SPACE_ROLES.includes(role)) return;
    throw forbidden(`this access key is scoped to ${role}: creating spaces needs an unscoped key or one scoped to manager`, {
      decidedBy: "key_scope",
    });
  }
  if (!TOKEN_CREATE_SPACE_ROLES.includes(role)) {
    throw forbidden(`this authorization is limited to ${role}: creating spaces needs editor or manager`);
  }
}
