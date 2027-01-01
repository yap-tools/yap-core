/**
 * OAuth 2.1 authorization-server core. Each instance is its own complete
 * authority: dynamic client registration (public clients, PKCE mandatory),
 * authorization codes minted at the consent screen against an access key,
 * opaque hashed tokens, rotating refresh tokens with reuse detection, and
 * per-client grants ("connected apps"). A grant authorized with an access key
 * is bound to it, so revoking the key kills every delegation made with it. A
 * grant authorized after a provider login (oidc.ts) belongs to the user
 * directly: it ends when disconnected, when the sysadmin revokes it, when the
 * user is deleted, or at its fixed `expiresAt`, counted from its creation and
 * never extended by refresh.
 *
 * Where key login is switched off (keyLogin.ts), for the instance or for the
 * grant's user, a key-backed grant counts as made with a refused key: its code
 * is not exchanged, its tokens are refused and it is not refreshed. Nothing is
 * deleted, so switching key login back on for the instance restores it.
 * (Setting a user's provider-login-only flag deletes their key-backed grants
 * outright, users.ts.)
 *
 * A token is never more powerful than its key: authorization is always
 * `live grants ∧ scope mask ∧ resource restriction` (see capabilities.ts),
 * so role changes and grant edits apply to outstanding tokens immediately.
 */
import { and, eq, lt } from "drizzle-orm";

import type { YapConfig } from "../config.js";
import {
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
  generateSecret,
  hashKey,
  verifyPkceS256,
} from "../crypto.js";
import type { Db } from "../db/index.js";
import { requireAccountCapability } from "./accountCapabilities.js";
import { assertCanManageCredentials, type TokenAuth, type TokenScope } from "./authScope.js";
import { notFound } from "./errors.js";
import { keyRefusal, type KeyLoginConfig } from "./keyLogin.js";
import { lockedProviderLoginOnly } from "./keys.js";
import { parseConnectionRole } from "./roles.js";
import { getUser } from "./users.js";
import { newId, nowIso } from "./util.js";

/** RFC 6749-shaped error; the OAuth endpoints format it per the RFC instead
 * of Yap's { error: { code, message } } envelope. */
export class OAuthError extends Error {
  constructor(
    public code:
      | "invalid_request"
      | "invalid_client"
      | "invalid_grant"
      | "invalid_scope"
      | "unauthorized_client"
      | "unsupported_grant_type",
    message: string,
  ) {
    super(message);
  }
}

// ---- Scope wire format ------------------------------------------------------

/**
 * Scope strings are space-delimited entries: `role:<reader|writer|editor|manager>`
 * (or its old name, roles.ts), `space:<id>`, `bundle:<id>`. Unknown entries
 * are ignored (RFC 6749 §3.3 allows the server to narrow). Anything but
 * exactly one requested role — none, or several (clients commonly request
 * every advertised scope) — resolves to `editor`: content work and building are
 * possible, deleting bundles and credential/role/space management is not. The
 * consent screen lets the user pick a different role, except that an app
 * asking for `reader` gets no more; the granted scope is echoed in the token
 * response per §3.3.
 */
export function parseScopeParam(raw: string | undefined | null): TokenScope {
  const scope: TokenScope = { role: "editor" };
  const roles = new Set<TokenScope["role"]>();
  const spaces: string[] = [];
  const bundles: string[] = [];
  for (const entry of (raw ?? "").split(/\s+/).filter(Boolean)) {
    if (entry.startsWith("role:")) {
      const role = parseConnectionRole(entry.slice("role:".length));
      if (role) roles.add(role);
    } else if (entry.startsWith("space:")) {
      spaces.push(entry.slice("space:".length));
    } else if (entry.startsWith("bundle:")) {
      bundles.push(entry.slice("bundle:".length));
    }
  }
  if (roles.size === 1) scope.role = [...roles][0]!;
  if (spaces.length > 0) scope.spaces = spaces;
  if (bundles.length > 0) scope.bundles = bundles;
  return scope;
}

/**
 * Reads a stored code's or grant's scope back, with a role stored under its
 * old name as the current one. Null for a scope this version cannot read: the
 * caller refuses it, rather than running it with a role no check knows.
 */
export function parseStoredScope(stored: string): TokenScope | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stored);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { role: storedRole, spaces, bundles } = raw as Record<string, unknown>;
  const role = parseConnectionRole(storedRole);
  if (!role) return null;
  // A place limit that cannot be read must not become no limit.
  if (spaces !== undefined && !isIdList(spaces)) return null;
  if (bundles !== undefined && !isIdList(bundles)) return null;
  return { role, ...(spaces ? { spaces } : {}), ...(bundles ? { bundles } : {}) };
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

const SCOPE_UNREADABLE = "this authorization's scope cannot be read: connect the app again";

export function formatScope(scope: TokenScope): string {
  return [
    `role:${scope.role}`,
    ...(scope.spaces ?? []).map((id) => `space:${id}`),
    ...(scope.bundles ?? []).map((id) => `bundle:${id}`),
  ].join(" ");
}

// ---- Clients ----------------------------------------------------------------

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
  createdAt: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "::1", "localhost"]);

function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname);
}

/** http is only acceptable on loopback (native-app callbacks, RFC 8252);
 * anything else needs https or a private-use scheme. */
function validRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "http:") return isLoopback(url);
  return url.protocol.length > 1; // https: or a private-use scheme
}

/**
 * RFC 8252 §7.3: loopback http redirects match on everything but the port —
 * native clients bind whatever local port is free. All other URIs match
 * exactly.
 */
export function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  let a: URL, b: URL;
  try {
    a = new URL(registered);
    b = new URL(presented);
  } catch {
    return false;
  }
  if (a.protocol !== "http:" || !isLoopback(a) || !isLoopback(b)) return false;
  return b.protocol === "http:" && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

export async function registerClient(
  db: Db,
  input: { clientName?: unknown; redirectUris: unknown },
): Promise<OAuthClient> {
  const uris = input.redirectUris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    throw new OAuthError("invalid_request", "redirect_uris must be an array of 1-10 URIs");
  }
  for (const uri of uris) {
    if (typeof uri !== "string" || !validRedirectUri(uri)) {
      throw new OAuthError(
        "invalid_request",
        `invalid redirect_uri ${JSON.stringify(uri)}: must be https, a private-use scheme, or http on loopback`,
      );
    }
  }
  const name = typeof input.clientName === "string" ? input.clientName.slice(0, 200) : "";
  const { oauthClients } = db.tables;
  const client: OAuthClient = { id: newId(), name, redirectUris: uris as string[], createdAt: nowIso() };
  await db.client.insert(oauthClients).values({
    id: client.id,
    name: client.name,
    redirectUris: JSON.stringify(client.redirectUris),
    createdAt: client.createdAt,
  });
  return client;
}

export async function getClient(db: Db, clientId: string): Promise<OAuthClient | null> {
  const { oauthClients } = db.tables;
  const rows = await db.client.select().from(oauthClients).where(eq(oauthClients.id, clientId));
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirectUris), createdAt: row.createdAt };
}

// ---- Authorization codes ----------------------------------------------------

function isoIn(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function isExpired(iso: string): boolean {
  return new Date(iso).getTime() <= Date.now();
}

/** Whether a grant (or code) made with an access key is refused because key login is off for the instance or its user. */
function keyBackedRefused(config: KeyLoginConfig, keyId: string | null, providerLoginOnly: number): boolean {
  return keyId !== null && keyRefusal(config, providerLoginOnly === 1) !== null;
}

const KEY_GRANT_REFUSED =
  "this authorization was made with an access key, which can't be used here any more: connect the app again";

export async function mintAuthCode(
  db: Db,
  config: YapConfig,
  input: {
    clientId: string;
    userId: string;
    /** The access key logged in with; null after a provider login. */
    keyId: string | null;
    scope: TokenScope;
    codeChallenge: string;
    redirectUri: string;
    /** When the grant this code becomes must end (provider logins); null = until revoked. */
    grantExpiresAt?: string | null;
  },
): Promise<string> {
  const { oauthCodes } = db.tables;
  // Opportunistic cleanup: codes live for seconds, so sweep on mint.
  await db.client.delete(oauthCodes).where(lt(oauthCodes.expiresAt, nowIso()));
  const code = generateSecret();
  await db.client.insert(oauthCodes).values({
    id: newId(),
    codeHash: hashKey(code),
    clientId: input.clientId,
    userId: input.userId,
    keyId: input.keyId,
    scope: JSON.stringify(input.scope),
    codeChallenge: input.codeChallenge,
    redirectUri: input.redirectUri,
    expiresAt: isoIn(config.oauthCodeTtlSeconds),
    grantExpiresAt: input.grantExpiresAt ?? null,
  });
  return code;
}

// ---- Tokens & grants --------------------------------------------------------

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** The earlier of a token's own lifetime and its grant's end. */
function clampTo(iso: string, grantExpiresAt: string | null): string {
  return grantExpiresAt !== null && grantExpiresAt < iso ? grantExpiresAt : iso;
}

async function issueTokenPair(
  db: Db,
  config: YapConfig,
  grantId: string,
  scope: TokenScope,
  grantExpiresAt: string | null,
): Promise<TokenResponse> {
  const { oauthTokens } = db.tables;
  const accessToken = generateSecret(OAUTH_ACCESS_TOKEN_PREFIX);
  const refreshToken = generateSecret(OAUTH_REFRESH_TOKEN_PREFIX);
  const now = nowIso();
  const accessExpiresAt = clampTo(isoIn(config.oauthAccessTokenTtlSeconds), grantExpiresAt);
  await db.client.insert(oauthTokens).values([
    {
      id: newId(),
      tokenHash: hashKey(accessToken),
      grantId,
      kind: "access",
      expiresAt: accessExpiresAt,
      revokedAt: null,
    },
    {
      id: newId(),
      tokenHash: hashKey(refreshToken),
      grantId,
      kind: "refresh",
      expiresAt: clampTo(isoIn(config.oauthRefreshTokenTtlSeconds), grantExpiresAt),
      revokedAt: null,
    },
  ]);
  // Expired rows of this grant are dead weight — sweep while we're here.
  await db.client.delete(oauthTokens).where(and(eq(oauthTokens.grantId, grantId), lt(oauthTokens.expiresAt, now)));
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: Math.max(0, Math.floor((Date.parse(accessExpiresAt) - Date.now()) / 1000)),
    refresh_token: refreshToken,
    scope: formatScope(scope),
  };
}

/** Code → grant + first token pair. The code is single-use: consumed (deleted)
 * before validation results are surfaced, so a replay finds nothing. */
export async function exchangeAuthCode(
  db: Db,
  config: YapConfig,
  input: { code: string; codeVerifier: string; clientId: string; redirectUri: string },
): Promise<TokenResponse> {
  const { oauthCodes, oauthGrants, users } = db.tables;
  const rows = await db.client
    .select({ code: oauthCodes, providerLoginOnly: users.providerLoginOnly })
    .from(oauthCodes)
    .innerJoin(users, eq(oauthCodes.userId, users.id))
    .where(eq(oauthCodes.codeHash, hashKey(input.code)));
  const found = rows[0];
  if (!found) throw new OAuthError("invalid_grant", "unknown or already used authorization code");
  const row = found.code;
  await db.client.delete(oauthCodes).where(eq(oauthCodes.id, row.id));
  if (keyBackedRefused(config, row.keyId, found.providerLoginOnly)) throw new OAuthError("invalid_grant", KEY_GRANT_REFUSED);
  if (isExpired(row.expiresAt)) throw new OAuthError("invalid_grant", "authorization code expired");
  if (row.clientId !== input.clientId) throw new OAuthError("invalid_grant", "code was issued to a different client");
  if (row.redirectUri !== input.redirectUri) throw new OAuthError("invalid_grant", "redirect_uri mismatch");
  if (!input.codeVerifier || !verifyPkceS256(input.codeVerifier, row.codeChallenge)) {
    throw new OAuthError("invalid_grant", "PKCE verification failed");
  }

  const scope = parseStoredScope(row.scope);
  if (!scope) throw new OAuthError("invalid_grant", SCOPE_UNREADABLE);
  const grantId = newId();
  const now = nowIso();
  const grant = {
    id: grantId,
    userId: row.userId,
    keyId: row.keyId,
    clientId: row.clientId,
    scope: JSON.stringify(scope),
    createdAt: now,
    lastUsedAt: now,
    expiresAt: row.grantExpiresAt,
  };
  if (row.keyId === null) {
    await db.client.insert(oauthGrants).values(grant);
  } else {
    // A key-backed grant is checked again with the user row locked, so it
    // cannot land after setting the user's flag deleted their key-backed grants.
    await db.transaction(function* (tx) {
      const flagged: boolean = yield* lockedProviderLoginOnly(tx, db.tables, row.userId);
      if (keyBackedRefused(config, row.keyId, flagged ? 1 : 0)) throw new OAuthError("invalid_grant", KEY_GRANT_REFUSED);
      yield tx.insert(oauthGrants).values(grant);
    });
  }
  return issueTokenPair(db, config, grantId, scope, row.grantExpiresAt);
}

/** Refresh rotation. A rotated (revoked) refresh token presented again is
 * treated as theft: the whole grant dies (OAuth 2.1 §4.3.1). */
export async function refreshTokens(
  db: Db,
  config: YapConfig,
  input: { refreshToken: string; clientId: string },
): Promise<TokenResponse> {
  const { oauthTokens, oauthGrants, users } = db.tables;
  const rows = await db.client
    .select({
      tokenId: oauthTokens.id,
      revokedAt: oauthTokens.revokedAt,
      expiresAt: oauthTokens.expiresAt,
      kind: oauthTokens.kind,
      grantId: oauthGrants.id,
      clientId: oauthGrants.clientId,
      scope: oauthGrants.scope,
      grantExpiresAt: oauthGrants.expiresAt,
      keyId: oauthGrants.keyId,
      providerLoginOnly: users.providerLoginOnly,
    })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthTokens.grantId, oauthGrants.id))
    .innerJoin(users, eq(oauthGrants.userId, users.id))
    .where(eq(oauthTokens.tokenHash, hashKey(input.refreshToken)));
  const row = rows[0];
  if (!row || row.kind !== "refresh") throw new OAuthError("invalid_grant", "unknown refresh token");
  if (row.clientId !== input.clientId) throw new OAuthError("invalid_grant", "refresh token belongs to a different client");
  if (row.revokedAt) {
    await db.client.delete(oauthGrants).where(eq(oauthGrants.id, row.grantId));
    throw new OAuthError("invalid_grant", "refresh token reuse detected; the authorization has been revoked");
  }
  if (row.grantExpiresAt !== null && isExpired(row.grantExpiresAt)) {
    throw new OAuthError("invalid_grant", "this authorization has reached its maximum lifetime: connect the app again");
  }
  if (isExpired(row.expiresAt)) throw new OAuthError("invalid_grant", "refresh token expired");
  // The refresh token is left as it is: switching key login back on makes it work again.
  if (keyBackedRefused(config, row.keyId, row.providerLoginOnly)) throw new OAuthError("invalid_grant", KEY_GRANT_REFUSED);
  const scope = parseStoredScope(row.scope);
  if (!scope) throw new OAuthError("invalid_grant", SCOPE_UNREADABLE);
  await db.client.update(oauthTokens).set({ revokedAt: nowIso() }).where(eq(oauthTokens.id, row.tokenId));
  return issueTokenPair(db, config, row.grantId, scope, row.grantExpiresAt);
}

/**
 * RFC 7009: always succeeds from the caller's view. Revoking a refresh token
 * tears down its whole grant (access tokens included); revoking an access
 * token kills that token only.
 */
export async function revokeToken(db: Db, presented: string): Promise<void> {
  const { oauthTokens, oauthGrants } = db.tables;
  const rows = await db.client.select().from(oauthTokens).where(eq(oauthTokens.tokenHash, hashKey(presented)));
  const row = rows[0];
  if (!row) return;
  if (row.kind === "refresh") {
    await db.client.delete(oauthGrants).where(eq(oauthGrants.id, row.grantId));
  } else {
    await db.client.update(oauthTokens).set({ revokedAt: nowIso() }).where(eq(oauthTokens.id, row.id));
  }
}

/** Resolves a presented access token to its delegation, or null. */
export async function authenticateToken(db: Db, config: KeyLoginConfig, presented: string): Promise<TokenAuth | null> {
  const { oauthTokens, oauthGrants, users } = db.tables;
  const rows = await db.client
    .select({
      kind: oauthTokens.kind,
      revokedAt: oauthTokens.revokedAt,
      expiresAt: oauthTokens.expiresAt,
      grantId: oauthGrants.id,
      userId: oauthGrants.userId,
      scope: oauthGrants.scope,
      grantExpiresAt: oauthGrants.expiresAt,
      keyId: oauthGrants.keyId,
      providerLoginOnly: users.providerLoginOnly,
    })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthTokens.grantId, oauthGrants.id))
    .innerJoin(users, eq(oauthGrants.userId, users.id))
    .where(eq(oauthTokens.tokenHash, hashKey(presented)));
  const row = rows[0];
  if (!row || row.kind !== "access" || row.revokedAt || isExpired(row.expiresAt)) return null;
  // Access tokens are clamped to the grant's end when issued; this covers a
  // grant whose end was moved earlier since.
  if (row.grantExpiresAt !== null && isExpired(row.grantExpiresAt)) return null;
  if (keyBackedRefused(config, row.keyId, row.providerLoginOnly)) return null;
  const scope = parseStoredScope(row.scope);
  if (!scope) return null;
  await db.client.update(oauthGrants).set({ lastUsedAt: nowIso() }).where(eq(oauthGrants.id, row.grantId));
  return { source: "token", userId: row.userId, grantId: row.grantId, scope };
}

/**
 * How an access token that worked before stands now, given the grant it came
 * from. `expired`: the token (or its grant) has only run out, so signing in or
 * refreshing brings the client back. `revoked`: someone ended it.
 */
export async function tokenStanding(
  db: Db,
  config: KeyLoginConfig,
  presented: string,
  grantId: string,
): Promise<"valid" | "expired" | "revoked"> {
  const { oauthTokens, oauthGrants, users } = db.tables;
  const [row] = await db.client
    .select({
      tokenId: oauthTokens.id,
      revokedAt: oauthTokens.revokedAt,
      expiresAt: oauthTokens.expiresAt,
      grantExpiresAt: oauthGrants.expiresAt,
      keyId: oauthGrants.keyId,
      providerLoginOnly: users.providerLoginOnly,
    })
    .from(oauthGrants)
    .innerJoin(users, eq(oauthGrants.userId, users.id))
    .leftJoin(oauthTokens, and(eq(oauthTokens.grantId, oauthGrants.id), eq(oauthTokens.tokenHash, hashKey(presented))))
    .where(eq(oauthGrants.id, grantId));
  if (!row || row.revokedAt || keyBackedRefused(config, row.keyId, row.providerLoginOnly)) return "revoked";
  // A token missing from a grant that lives was swept away after it expired (issueTokenPair).
  if (row.tokenId === null || row.expiresAt === null || isExpired(row.expiresAt)) return "expired";
  return row.grantExpiresAt !== null && isExpired(row.grantExpiresAt) ? "expired" : "valid";
}

// ---- Grant management (the "connected apps" view) ---------------------------

export interface GrantInfo {
  id: string;
  client: { id: string; name: string };
  scope: string;
  createdAt: string;
  lastUsedAt: string;
  /** When the grant ends by itself (a provider login's maximum lifetime); null = until revoked. */
  expiresAt: string | null;
}

export async function listUserGrants(db: Db, userId: string): Promise<GrantInfo[]> {
  assertCanManageCredentials();
  await requireAccountCapability(db, userId, "manage_keys");
  return selectGrants(db, userId);
}

async function selectGrants(db: Db, userId: string): Promise<GrantInfo[]> {
  const { oauthGrants, oauthClients } = db.tables;
  const rows = await db.client
    .select({
      id: oauthGrants.id,
      clientId: oauthClients.id,
      clientName: oauthClients.name,
      scope: oauthGrants.scope,
      createdAt: oauthGrants.createdAt,
      lastUsedAt: oauthGrants.lastUsedAt,
      expiresAt: oauthGrants.expiresAt,
    })
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.id))
    .where(eq(oauthGrants.userId, userId));
  return rows.map((r) => {
    const scope = parseStoredScope(r.scope);
    return {
      id: r.id,
      client: { id: r.clientId, name: r.clientName },
      // An unreadable scope lets the app do nothing; the grant is still listed, so it can be disconnected.
      scope: scope ? formatScope(scope) : "",
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
      expiresAt: r.expiresAt,
    };
  });
}

/** Disconnects one client: the grant and all its tokens die; the authorizing
 * key and other clients are untouched. */
export async function revokeUserGrant(db: Db, userId: string, grantId: string): Promise<void> {
  assertCanManageCredentials();
  await requireAccountCapability(db, userId, "manage_keys");
  await deleteGrant(db, userId, grantId);
}

/** The sysadmin lane: any user's connected apps, whatever the user's own account capabilities. */
export async function listGrantsForUser(db: Db, userId: string): Promise<GrantInfo[]> {
  await getUser(db, userId);
  return selectGrants(db, userId);
}

/** The sysadmin lane: disconnects one of any user's apps. */
export async function revokeGrantForUser(db: Db, userId: string, grantId: string): Promise<void> {
  await getUser(db, userId);
  await deleteGrant(db, userId, grantId);
}

async function deleteGrant(db: Db, userId: string, grantId: string): Promise<void> {
  const { oauthGrants } = db.tables;
  const rows = await db.client
    .select({ id: oauthGrants.id })
    .from(oauthGrants)
    .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)));
  if (rows.length === 0) throw notFound("grant", grantId);
  await db.client.delete(oauthGrants).where(eq(oauthGrants.id, grantId));
}

/**
 * Key revocation cascade: every delegation authorized with the key dies —
 * including an authorization code not yet exchanged, which would otherwise
 * become a grant on a key that no longer exists to be revoked. Grants made
 * after a provider login carry no key and are untouched.
 */
export async function revokeGrantsForKey(db: Db, keyId: string): Promise<void> {
  const { oauthCodes, oauthGrants } = db.tables;
  await db.client.delete(oauthCodes).where(eq(oauthCodes.keyId, keyId));
  await db.client.delete(oauthGrants).where(eq(oauthGrants.keyId, keyId));
}
