/**
 * Read, write and manage end to end: set for people on a space and a bundle
 * over REST and MCP, and held by connections, those stored under the old role
 * names (admin, member, read-only) included.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { exportBackup } from "../../src/backup/export.js";
import { importArchive } from "../../src/backup/import.js";
import { createBlobStore } from "../../src/blob/index.js";
import type { YapConfig } from "../../src/config.js";
import { resolveCredential } from "../../src/core/credential.js";
import { grantAccess, spaceGrantTarget } from "../../src/core/grants.js";
import { KNOWN_CAPABILITIES, PERMISSION_CAPABILITIES, PERMISSIONS, type Permission } from "../../src/core/permissions.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp } from "../helpers/mcp.js";
import { connectApp, pkce, postAuthorize, REDIRECT_URI, registerClient, tokenRequest } from "../helpers/oauth.js";

const sorted = (permission: Permission) => [...PERMISSION_CAPABILITIES[permission]].sort();
const OLD_NAME: Record<Permission, string> = { read: "read-only", write: "member", manage: "admin" };

describeEachAdapter("permissions", (adapter) => {
  let app: TestApp;
  let alice: ApiClient;
  let aliceId: string;
  let aliceKey: string;
  let bob: ApiClient;
  let bobId: string;
  let bobKey: string;
  let spaceId: string;
  let bundleId: string;

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    const b = await sysadmin.post("/v1/users", { name: "Bob", email: "bob@example.com" });
    aliceId = a.body.user.id;
    aliceKey = a.body.initialKey.key;
    bobId = b.body.user.id;
    bobKey = b.body.initialKey.key;
    alice = apiClient(app.baseUrl, aliceKey);
    bob = apiClient(app.baseUrl, bobKey);
  });

  afterAll(async () => {
    await app.stop();
  });

  beforeEach(async () => {
    spaceId = (await alice.post("/v1/spaces", { name: "Work" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "notes" })).body.id;
  });

  const onSpace = () => `/v1/spaces/${spaceId}/grants`;
  const onBundle = () => `/v1/bundles/${bundleId}/grants`;
  const set = async (path: string, permission: string) => {
    const res = await alice.post(path, { userId: bobId, permission });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as any[];
  };
  const spaceRole = async () => (await bob.get(`/v1/spaces/${spaceId}`)).body.role;
  const bundleRole = async () => (await bob.get(`/v1/bundles/${bundleId}`)).body.role;
  const listed = async (path: string) => {
    const { body } = await alice.get(path);
    return {
      permission: body.people.find((p: any) => p.userId === bobId)?.permission,
      rows: body.data.filter((r: any) => r.userId === bobId) as any[],
    };
  };

  describe("for people", () => {
    it("on a space, each gives exactly its set, there and in the bundles", async () => {
      for (const permission of [...PERMISSIONS, "read"] as const) {
        const rows = await set(onSpace(), permission);
        expect(rows.every((r) => r.effect === "allow" && r.userName === "Bob")).toBe(true);
        expect(await spaceRole()).toEqual(sorted(permission));
        expect(await bundleRole()).toEqual(sorted(permission));
        const now = await listed(onSpace());
        expect(now.permission).toBe(permission);
        // Exactly the rows just written: nothing is left of the one before.
        expect(now.rows.map((r) => r.id).sort()).toEqual(rows.map((r) => r.id).sort());
      }
    });

    it("on a bundle, each gives exactly its set whatever the space gives, higher or lower", async () => {
      for (const space of PERMISSIONS) {
        await set(onSpace(), space);
        for (const bundle of PERMISSIONS) {
          const rows = await set(onBundle(), bundle);
          expect(rows).toHaveLength(KNOWN_CAPABILITIES.length);
          expect(await bundleRole(), `${bundle} on a ${space} space`).toEqual(sorted(bundle));
          expect((await listed(onBundle())).permission).toBe(bundle);
        }
        expect(await spaceRole()).toEqual(sorted(space));
      }
    });

    it("on a bundle alone, with nothing on the space", async () => {
      await set(onBundle(), "write");
      expect(await bundleRole()).toEqual(sorted("write"));
      expect(await spaceRole()).toEqual([]);
    });

    it("a manager of the space who is set lower on a bundle cannot lift it there", async () => {
      await set(onSpace(), "manage");
      await set(onBundle(), "read");
      expect((await bob.post(onBundle(), { userId: bobId, permission: "manage" })).status).toBe(403);
      expect((await bob.delete(`${onBundle()}?userId=${bobId}`)).status).toBe(403);
      expect(await bundleRole()).toEqual(sorted("read"));
    });

    it("single capabilities are exceptions on top, shown as custom, until a permission is set again", async () => {
      await set(onSpace(), "write");
      expect((await alice.post(onSpace(), { userId: bobId, capabilities: "run_services", effect: "deny" })).status).toBe(201);
      expect(await spaceRole()).toEqual(sorted("write").filter((c) => c !== "run_services"));
      expect((await listed(onSpace())).permission).toBe("custom");
      await set(onSpace(), "write");
      expect((await listed(onSpace())).permission).toBe("write");
      expect(await spaceRole()).toEqual(sorted("write"));
      await alice.post(onSpace(), { userId: bobId, capabilities: ["delete_bundles"], effect: "allow" });
      expect((await listed(onSpace())).permission).toBe("custom");
    });

    it("on a bundle, an allow counts once the permission's own deny row is removed", async () => {
      const denied = (await set(onBundle(), "read")).find((r) => r.capability === "run_services");
      await alice.post(onBundle(), { userId: bobId, capabilities: ["run_services"], effect: "allow" });
      expect(await bundleRole()).toEqual(sorted("read"));
      expect((await alice.delete(`${onBundle()}/${denied.id}`)).status).toBe(200);
      expect(await bundleRole()).toEqual([...sorted("read"), "run_services"]);
      expect((await listed(onBundle())).permission).toBe("custom");
    });

    it("rows for custom capabilities are left alone and do not count, one named like a permission included", async () => {
      await alice.post(onSpace(), { userId: bobId, capabilities: ["publish", "write"], effect: "allow" });
      expect((await listed(onSpace())).permission).toBe("custom");
      await set(onSpace(), "manage");
      await set(onSpace(), "read");
      const now = await listed(onSpace());
      expect(now.permission).toBe("read");
      expect(await spaceRole()).toEqual(["publish", "read_files", "read_items", "write"]);
    });

    it("rows written one by one show as the permission they come to, or custom", async () => {
      await alice.post(onSpace(), { userId: bobId, capabilities: ["read_items", "read_files", "read_items"], effect: "allow" });
      expect((await listed(onSpace())).permission).toBe("read");
      // The same rows on a bundle leave the rest to the space, so they are not read there.
      await alice.post(onBundle(), { userId: bobId, capabilities: ["read_items", "read_files"], effect: "allow" });
      expect((await listed(onBundle())).permission).toBe("custom");
    });

    it("the creator of a space is listed with manage", async () => {
      const { people } = (await alice.get(onSpace())).body;
      expect(people).toEqual([{ userId: aliceId, userName: "Alice", userEmail: null, permission: "manage" }]);
    });

    it("by email, and removed at once, custom capabilities included", async () => {
      expect((await alice.post(onSpace(), { email: "BOB@example.com", permission: "write" })).status).toBe(201);
      await alice.post(onSpace(), { userId: bobId, capabilities: ["publish"], effect: "allow" });
      await set(onBundle(), "read");
      expect((await alice.delete(`${onBundle()}?email=bob@example.com`)).body).toEqual({ deleted: true });
      expect(await bundleRole()).toContain("edit_items"); // back to what the space gives
      expect((await alice.delete(`${onSpace()}?userId=${bobId}`)).status).toBe(200);
      expect((await listed(onSpace())).rows).toEqual([]);
      expect((await bob.get(`/v1/spaces/${spaceId}`)).status).toBe(404);
      expect((await alice.get(onSpace())).body.people).toHaveLength(1); // Alice keeps hers
      expect((await alice.delete(`${onSpace()}?userId=${bobId}`)).status).toBe(404);
      expect((await alice.delete(onSpace())).status).toBe(400);
      expect((await alice.delete(`${onSpace()}?userId=${bobId}&email=bob@example.com`)).status).toBe(400);
    });

    it("refuses a permission beside capabilities or effect, an old or unknown name, and neither, writing nothing", async () => {
      await set(onSpace(), "read");
      for (const body of [
        { permission: "write", capabilities: ["edit_items"], effect: "allow" },
        { permission: "write", effect: "allow" },
        { permission: "write", capabilities: ["edit_items"] },
        { permission: "admin" },
        { permission: "owner" },
        { capabilities: ["edit_items"] },
        { effect: "allow" },
        {},
      ]) {
        expect((await alice.post(onSpace(), { userId: bobId, ...body })).status, JSON.stringify(body)).toBe(400);
      }
      expect((await listed(onSpace())).permission).toBe("read");
      expect((await listed(onSpace())).rows).toHaveLength(2);
    });

    it("needs manage_roles, and is refused on a personal space", async () => {
      await set(onSpace(), "write");
      expect((await bob.post(onSpace(), { userId: bobId, permission: "manage" })).status).toBe(403);
      expect((await bob.delete(`${onSpace()}?userId=${aliceId}`)).status).toBe(403);
      const personal = (await alice.get("/v1/spaces")).body.data.find((s: any) => s.personal);
      expect((await alice.post(`/v1/spaces/${personal.id}/grants`, { userId: bobId, permission: "read" })).status).toBe(400);
    });

    it("two permissions set at the same moment leave the rows of one", async () => {
      const target = await spaceGrantTarget(app.db, spaceId);
      for (let round = 0; round < 5; round++) {
        await Promise.all(PERMISSIONS.map((permission) => grantAccess(app.db, aliceId, target, { userId: bobId, permission })));
        const { permission, rows } = await listed(onSpace());
        expect(PERMISSIONS).toContain(permission);
        expect(rows).toHaveLength(PERMISSION_CAPABILITIES[permission as Permission].length);
      }
    });

    it("the same over MCP: grant_role, list_grants and revoke_grant", async () => {
      const mcp = await connectMcp(app.baseUrl, aliceKey);
      try {
        const one = async (tool: string, params: Record<string, unknown>) =>
          (await mcp.call("call", { space_id: spaceId, calls: [{ tool, params, bundle_id: bundleId }] })).results[0];
        const granted = await one("grant_role", { email: "bob@example.com", permission: "write" });
        expect(granted.ok, JSON.stringify(granted)).toBe(true);
        expect(await bundleRole()).toEqual(sorted("write"));
        const rest = (await alice.get(onBundle())).body;
        expect((await one("list_grants", {})).result).toEqual(rest);
        expect(rest.people).toEqual([{ userId: bobId, userName: "Bob", userEmail: "bob@example.com", permission: "write" }]);
        for (const params of [
          { user_id: bobId, permission: "read", capabilities: ["read_items"], effect: "allow" },
          { user_id: bobId, permission: "member" },
          { user_id: bobId, permission: "" },
          { user_id: bobId },
        ]) {
          expect((await one("grant_role", params)).error.code, JSON.stringify(params)).toBe("invalid_request");
        }
        expect((await one("revoke_grant", { id: rest.data[0].id, user_id: bobId })).error.code).toBe("invalid_request");
        expect((await one("revoke_grant", {})).error.code).toBe("invalid_request");
        expect((await one("revoke_grant", { user_id: bobId })).result).toEqual({ deleted: true });
        expect((await alice.get(onBundle())).body).toEqual({ data: [], people: [] });
      } finally {
        await mcp.close();
      }
    });
  });

  describe("deleting a bundle", () => {
    it("takes delete_bundles, which edit_bundles does not give", async () => {
      await set(onSpace(), "write");
      const refused = await bob.delete(`/v1/bundles/${bundleId}`);
      expect(refused.status).toBe(403);
      expect(refused.body.error.details.capability).toBe("delete_bundles");
      expect((await bob.patch(`/v1/bundles/${bundleId}`, { name: "renamed" })).status).toBe(200);
      await set(onSpace(), "manage");
      expect((await bob.delete(`/v1/bundles/${bundleId}`)).status).toBe(200);
    });

    it("is over a manage connection only", async () => {
      const write = apiClient(app.baseUrl, (await connectApp(app.baseUrl, aliceKey, "role:write")).access_token);
      const refused = await write.delete(`/v1/bundles/${bundleId}`);
      expect(refused.status).toBe(403);
      expect(refused.body.error.details.decidedBy).toBe("token_scope");
      const manage = apiClient(app.baseUrl, (await connectApp(app.baseUrl, aliceKey, "role:manage")).access_token);
      expect((await manage.delete(`/v1/bundles/${bundleId}`)).status).toBe(200);
    });
  });

  describe("for connections", () => {
    const tables = () => app.db.tables;
    /** What a connection can do: read, write, manage credentials, create a space. */
    const abilities = async (secret: string) => {
      const api = apiClient(app.baseUrl, secret);
      const role = (await api.get(`/v1/bundles/${bundleId}`)).body.role;
      const doc = await api.post(`/v1/bundles/${bundleId}/docs`, { name: `d-${Math.random()}` });
      const userDoc = await api.post("/v1/user-docs", { name: `u-${Math.random()}`, content: "x" });
      const space = await api.post("/v1/spaces", { name: "Made" });
      const keys = await api.get("/v1/keys");
      return { role, doc: doc.status, userDoc: userDoc.status, space: space.status, keys: keys.status };
    };
    const TOKEN = {
      read: { doc: 403, userDoc: 403, space: 403, keys: 403 },
      write: { doc: 201, userDoc: 201, space: 201, keys: 403 },
      manage: { doc: 201, userDoc: 201, space: 201, keys: 200 },
    };
    const KEY = {
      read: TOKEN.read,
      write: { ...TOKEN.write, space: 403 },
      manage: { ...TOKEN.manage, keys: 403 },
    };

    it.each(PERMISSIONS)("a key stored with the old name for %s works as before, and is shown with the new", async (permission) => {
      const old = OLD_NAME[permission];
      const { body } = await alice.post("/v1/keys", { name: old, scope: { role: old } });
      expect(body.scope).toEqual({ role: permission });
      const { accessKeys } = tables();
      await app.db.client.update(accessKeys).set({ scope: JSON.stringify({ role: old }) }).where(eq(accessKeys.id, body.id));

      expect(await abilities(body.key)).toEqual({ role: sorted(permission), ...KEY[permission] });
      expect((await apiClient(app.baseUrl, body.key).get("/v1/whoami")).body.keyScope).toEqual({ role: permission });
      const list = (await alice.get("/v1/keys")).body.data;
      expect(list.find((k: any) => k.id === body.id).scope).toEqual({ role: permission });
      expect((await alice.post(`/v1/keys/${body.id}/rotate`)).body.scope).toEqual({ role: permission });
    });

    it.each(PERMISSIONS)("an app grant stored with the old name for %s keeps working and refreshing", async (permission) => {
      const old = OLD_NAME[permission];
      const connected = await connectApp(app.baseUrl, aliceKey, `role:${old} space:${spaceId}`);
      expect(connected.scope).toBe(`role:${permission} space:${spaceId}`);
      const { oauthGrants } = tables();
      const mine = eq(oauthGrants.clientId, connected.clientId);
      await app.db.client.update(oauthGrants).set({ scope: JSON.stringify({ role: old, spaces: [spaceId] }) }).where(mine);

      const expected = { role: sorted(permission), ...TOKEN[permission] };
      expect(await abilities(connected.access_token)).toEqual(expected);
      const [grant] = await app.db.client.select().from(oauthGrants).where(mine);
      const shown = (await alice.get("/v1/oauth/grants")).body.data.find((g: any) => g.id === grant!.id);
      expect(shown.scope).toBe(`role:${permission} space:${spaceId}`);
      const refreshed = await tokenRequest(app.baseUrl, {
        grant_type: "refresh_token",
        client_id: connected.clientId,
        refresh_token: connected.refresh_token,
      });
      expect(refreshed.body.scope).toBe(`role:${permission} space:${spaceId}`);
      expect(await abilities(refreshed.body.access_token)).toEqual(expected);
    });

    it.each(PERMISSIONS)("a code stored with the old name for %s is exchanged for the new", async (permission) => {
      const client = (await registerClient(app.baseUrl)).body.client_id;
      const { verifier, challenge } = pkce();
      const res = await postAuthorize(app.baseUrl, { clientId: client, key: aliceKey, challenge, role: OLD_NAME[permission] });
      const { oauthCodes } = tables();
      await app.db.client.update(oauthCodes).set({ scope: JSON.stringify({ role: OLD_NAME[permission] }) }).where(eq(oauthCodes.clientId, client));
      const token = await tokenRequest(app.baseUrl, {
        grant_type: "authorization_code",
        client_id: client,
        code: new URL(res.headers.get("location")!).searchParams.get("code")!,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      });
      expect(token.body.scope).toBe(`role:${permission}`);
    });

    it("a grant whose stored role is unknown is refused everywhere, and can still be disconnected", async () => {
      const connected = await connectApp(app.baseUrl, aliceKey, "role:write");
      const { oauthGrants } = tables();
      const mine = eq(oauthGrants.clientId, connected.clientId);
      await app.db.client.update(oauthGrants).set({ scope: '{"role":"root"}' }).where(mine);
      expect((await apiClient(app.baseUrl, connected.access_token).get("/v1/spaces")).status).toBe(401);
      const refreshed = await tokenRequest(app.baseUrl, {
        grant_type: "refresh_token",
        client_id: connected.clientId,
        refresh_token: connected.refresh_token,
      });
      expect(refreshed.body.error).toBe("invalid_grant");
      const [grant] = await app.db.client.select().from(oauthGrants).where(mine);
      const shown = (await alice.get("/v1/oauth/grants")).body.data.find((g: any) => g.id === grant!.id);
      expect(shown.scope).toBe("");
      expect((await alice.delete(`/v1/oauth/grants/${grant!.id}`)).status).toBe(200);
    });

    it("the consent page preselects the role asked for under either name, and discovery lists the new ones", async () => {
      const client = (await registerClient(app.baseUrl)).body.client_id;
      const { challenge } = pkce();
      const selected = async (scope: string) => {
        const query = new URLSearchParams({
          response_type: "code",
          client_id: client,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope,
        });
        const html = await (await fetch(`${app.baseUrl}/oauth/authorize?${query}`)).text();
        expect([...html.matchAll(/name="role" value="([^"]+)"/g)].map((m) => m[1])).toEqual([...PERMISSIONS]);
        return [...html.matchAll(/name="role" value="([^"]+)" checked/g)].map((m) => m[1]);
      };
      for (const permission of PERMISSIONS) {
        expect(await selected(`role:${permission}`)).toEqual([permission]);
        expect(await selected(`role:${OLD_NAME[permission]}`)).toEqual([permission]);
      }
      expect(await selected("")).toEqual(["write"]);
      for (const path of ["oauth-authorization-server", "oauth-protected-resource"]) {
        const doc = (await (await fetch(`${app.baseUrl}/.well-known/${path}`)).json()) as any;
        expect(doc.scopes_supported).toEqual(["role:read", "role:write", "role:manage"]);
      }
    });

    it("manage passes on a custom capability, write does not, and neither adds what the person lacks", async () => {
      await set(onSpace(), "read");
      await alice.post(onSpace(), { userId: bobId, capabilities: ["publish"], effect: "allow" });
      const roleOver = async (role: string) => {
        const { key } = (await bob.post("/v1/keys", { name: role, scope: { role } })).body;
        return (await apiClient(app.baseUrl, key).get(`/v1/spaces/${spaceId}`)).body.role;
      };
      expect(await roleOver("manage")).toEqual(["publish", "read_files", "read_items"]);
      expect(await roleOver("write")).toEqual(["read_files", "read_items"]);
    });
  });
});

describeEachAdapter("permissions in a backup from before the upgrade", (adapter) => {
  it("restores keys and app grants with old role names, and grants that could delete a bundle", async () => {
    const work = mkdtempSync(join(tmpdir(), "yap-perm-"));
    const config = { blob: { driver: "fs", root: join(work, "blobs") }, masterKey: Buffer.alloc(32), baseUrl: "http://localhost:0" } as YapConfig;
    const blob = await createBlobStore(config);
    const archivePath = join(work, "old.tar.gz");
    const now = "2026-01-01T00:00:00.000Z";
    const { hashKey, OAUTH_ACCESS_TOKEN_PREFIX } = await import("../../src/crypto.js");
    try {
      const old = await adapter.makeFreshDb();
      await old.migrateTo(21);
      await old.insertRows("users", [{ id: "u1", name: "ada", created_at: now }]);
      await old.insertRows("oauth_clients", [{ id: "c1", name: "App", redirect_uris: "[]", created_at: now }]);
      for (const permission of PERMISSIONS) {
        const scope = JSON.stringify({ role: OLD_NAME[permission] });
        await old.insertRows("access_keys", [
          { id: `k-${permission}`, user_id: "u1", name: "", scope, key_hash: hashKey(`yap_${permission}`), created_at: now },
        ]);
        await old.insertRows("oauth_grants", [
          { id: `g-${permission}`, user_id: "u1", client_id: "c1", scope, created_at: now, last_used_at: now },
        ]);
        await old.insertRows("oauth_tokens", [
          {
            id: `t-${permission}`,
            token_hash: hashKey(`${OAUTH_ACCESS_TOKEN_PREFIX}${permission}`),
            grant_id: `g-${permission}`,
            kind: "access",
            expires_at: "2999-01-01T00:00:00.000Z",
          },
        ]);
      }
      await old.insertRows("grants", [
        { id: "r1", user_id: "u1", resource_type: "space", resource_id: "s1", capability: "edit_bundles", effect: "allow", created_at: now },
      ]);
      await exportBackup({ db: old, blob, trigger: "manual", build: { version: "0.0.0", commit: "abc1234" }, outPath: archivePath });
      await old.close();

      const db = await adapter.makeFreshDb();
      await importArchive({ db, blob, archivePath });
      await db.migrate();
      const auth = { sysadminKey: "sysadmin-key-0123456789", keyLogin: true, oidc: { providers: [], signup: false, allow: [] } };
      for (const permission of PERMISSIONS) {
        const key = await resolveCredential(db, auth, `yap_${permission}`);
        expect(key.kind === "user" && key.keyAuth?.scope).toEqual({ role: permission });
        const token = await resolveCredential(db, auth, `${OAUTH_ACCESS_TOKEN_PREFIX}${permission}`);
        expect(token.kind === "token" && token.tokenAuth.scope).toEqual({ role: permission });
      }
      const { grants } = db.tables;
      const copied = await db.client.select().from(grants).where(and(eq(grants.userId, "u1"), eq(grants.capability, "delete_bundles")));
      expect(copied).toHaveLength(1);
      await db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
