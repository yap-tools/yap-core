/**
 * The four roles end to end: given to people on a space and a bundle over REST
 * and MCP, beside the single rights from before roles, and held by connections, those stored under the old role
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
import { bundleGrantTarget } from "../../src/core/bundles.js";
import { effectiveCapabilities } from "../../src/core/capabilities.js";
import { deleteGrant, grantAccess, removeAccess, spaceGrantTarget } from "../../src/core/grants.js";
import { KNOWN_CAPABILITIES, ROLE_CAPABILITIES, ROLES, type Role } from "../../src/core/roles.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp } from "../helpers/mcp.js";
import { connectApp, pkce, postAuthorize, REDIRECT_URI, registerClient, tokenRequest } from "../helpers/oauth.js";

const sorted = (role: Role) => [...ROLE_CAPABILITIES[role]].sort();
const OLD_NAME = { reader: "read-only", editor: "member", manager: "admin" } as const;
/** The roles that existed before, by their current name. */
const RENAMED = ["reader", "editor", "manager"] as const;

describeEachAdapter("roles", (adapter) => {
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
  const set = async (path: string, role: string) => {
    const res = await alice.post(path, { userId: bobId, role });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.warning).toBeUndefined();
    return res.body.data[0];
  };
  const single = async (path: string, capabilities: string | string[], effect: string) => {
    const res = await alice.post(path, { userId: bobId, capabilities, effect });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const spaceRole = async () => (await bob.get(`/v1/spaces/${spaceId}`)).body.role;
  const bundleRole = async () => (await bob.get(`/v1/bundles/${bundleId}`)).body.role;
  /** Bob's own rows in the database, and Bob as listed. */
  const stored = async (id: string) => {
    const { grants } = app.db.tables;
    return app.db.client.select().from(grants).where(and(eq(grants.userId, bobId), eq(grants.resourceId, id)));
  };
  const listed = async (path: string) => {
    const { body } = await alice.get(path);
    const mine = (rows: any[]) => rows.filter((r) => r.userId === bobId);
    return { roles: mine(body.roles), rights: mine(body.data) };
  };

  describe("for people", () => {
    it("on a space, each gives exactly its list, there and in the bundles", async () => {
      for (const role of ROLES) {
        await set(onSpace(), role);
        expect(await spaceRole()).toEqual(sorted(role));
        expect(await bundleRole()).toEqual(sorted(role));
      }
    });

    it("on a bundle, each gives exactly its list whatever the space gives, lower or higher", async () => {
      for (const space of ROLES) {
        await set(onSpace(), space);
        for (const bundle of ROLES) {
          await set(onBundle(), bundle);
          const expected = new Set(ROLE_CAPABILITIES[bundle]);
          // A manager of the space keeps managing roles in its bundles.
          if (space === "manager") expected.add("manage_roles");
          expect(await bundleRole(), `${bundle} on a ${space} space`).toEqual([...expected].sort());
        }
        expect(await spaceRole()).toEqual(sorted(space));
        await alice.delete(`${onBundle()}?userId=${bobId}`);
      }
    });

    it("on a bundle alone, with nothing on the space, which can still be reached", async () => {
      await set(onBundle(), "reader");
      expect(await bundleRole()).toEqual(sorted("reader"));
      expect(await spaceRole()).toEqual([]);
      expect((await bob.get("/v1/spaces")).body.data.map((s: any) => s.id)).toContain(spaceId);
    });

    it("from manager to reader and back leaves one row, the last one given", async () => {
      await set(onSpace(), "manager");
      await set(onSpace(), "reader");
      const last = await set(onSpace(), "manager");
      expect(await stored(spaceId)).toEqual([expect.objectContaining({ id: last.id, role: "manager", capability: null, effect: null })]);
    });

    it("replaces single rights, and leaves custom capabilities alone", async () => {
      await single(onSpace(), ["edit_items", "manage_roles", "publish"], "allow");
      await single(onSpace(), "read_items", "deny");
      await set(onSpace(), "reader");
      expect(await spaceRole()).toEqual(["publish", ...sorted("reader")]);
      expect((await stored(spaceId)).map((r) => r.role ?? r.capability).sort()).toEqual(["publish", "reader"]);
      // Giving a custom capability to someone with a role leaves the role a role.
      await single(onSpace(), "archive", "allow");
      expect((await listed(onSpace())).roles).toHaveLength(1);
      expect((await single(onSpace(), "archive", "allow")).warning).toBeUndefined();
      await set(onBundle(), "writer");
      expect(await bundleRole()).toEqual([...sorted("writer"), "archive", "publish"].sort());
    });

    it("whoever creates a space is its manager, in one row", async () => {
      const { body } = await alice.get(onSpace());
      expect(body.data).toEqual([]);
      expect(body.roles).toEqual([
        expect.objectContaining({ userId: aliceId, userName: "Alice", userEmail: null, role: "manager", fromSpace: false, unknown: false }),
      ]);
      expect((await alice.get(`/v1/spaces/${spaceId}`)).body.role).toEqual(sorted("manager"));
    });

    it("a bundle lists its own roles and those that come from the space, marked", async () => {
      await set(onSpace(), "editor");
      const mine = async () => (await listed(onBundle())).roles.map((r) => [r.role, r.fromSpace, r.resourceType]);
      expect(await mine()).toEqual([["editor", true, "space"]]);
      // Single rights on the bundle: the space's role still holds for the rest.
      await single(onBundle(), "edit_docs", "deny");
      expect(await mine()).toEqual([["editor", true, "space"]]);
      expect((await listed(onBundle())).rights.map((r) => [r.capability, r.effect])).toEqual([["edit_docs", "deny"]]);
      await set(onBundle(), "reader");
      expect(await mine()).toEqual([["reader", false, "bundle"]]);
      expect((await listed(onSpace())).roles.map((r) => [r.role, r.fromSpace])).toEqual([["editor", false]]);
      // A role that comes from the space is removed there, not here.
      await alice.delete(`${onBundle()}?userId=${bobId}`);
      const [fromSpace] = (await listed(onBundle())).roles;
      expect((await alice.delete(`${onBundle()}/${fromSpace.id}`)).status).toBe(404);
      expect((await alice.delete(`${onSpace()}/${fromSpace.id}`)).status).toBe(200);
      expect((await bob.get(`/v1/bundles/${bundleId}`)).status).toBe(404);
    });

    it("an unknown role in the database gives nothing, and is listed as unknown", async () => {
      const { grants } = app.db.tables;
      await set(onSpace(), "manager");
      await app.db.client.update(grants).set({ role: "owner" }).where(and(eq(grants.userId, bobId), eq(grants.resourceId, spaceId)));
      expect((await bob.get(`/v1/spaces/${spaceId}`)).status).toBe(404);
      expect((await bob.get(`/v1/bundles/${bundleId}`)).status).toBe(404);
      expect((await bob.get(`/v1/bundles/${bundleId}/docs`)).status).toBe(404);
      expect((await bob.get("/v1/spaces")).body.data.map((s: any) => s.id)).not.toContain(spaceId);
      expect((await listed(onSpace())).roles).toEqual([expect.objectContaining({ role: "owner", unknown: true })]);
      // On a bundle it does not fall back to the space either.
      await set(onSpace(), "editor");
      await set(onBundle(), "reader");
      await app.db.client.update(grants).set({ role: "owner" }).where(and(eq(grants.userId, bobId), eq(grants.resourceId, bundleId)));
      expect((await bob.get(`/v1/bundles/${bundleId}`)).status).toBe(404);
      // An old call writes it out as what it gave: nothing.
      await single(onBundle(), "read_items", "allow");
      expect(await bundleRole()).toEqual(["read_items"]);
    });

    it("the database holds one role per person and place, and no row that is both a role and a right", async () => {
      const { grants } = app.db.tables;
      await set(onSpace(), "reader");
      const base = { userId: bobId, resourceType: "space", resourceId: spaceId, createdAt: "2026-01-01T00:00:00.000Z" };
      const insert = async (id: string, row: object) => app.db.client.insert(grants).values({ ...base, id, ...row });
      await expect(insert("x1", { role: "manager" })).rejects.toThrow();
      await expect(insert("x2", { resourceId: "elsewhere", role: "manager", capability: "edit_items", effect: "allow" })).rejects.toThrow();
      await expect(insert("x3", { resourceId: "elsewhere" })).rejects.toThrow();
      await expect(insert("x4", { resourceId: "elsewhere", capability: "edit_items" })).rejects.toThrow();
    });

    it("a manager of the space with reader on a bundle can still give access there, their own included", async () => {
      await set(onSpace(), "manager");
      await set(onBundle(), "reader");
      expect((await bob.delete(`/v1/bundles/${bundleId}`)).status).toBe(403);
      expect((await bob.get(onBundle())).status).toBe(200);
      expect((await bob.post(onBundle(), { userId: bobId, role: "manager" })).status).toBe(201);
      expect(await bundleRole()).toEqual(sorted("manager"));
      await set(onBundle(), "reader");
      expect((await bob.delete(`${onBundle()}?userId=${bobId}`)).status).toBe(200);
      // Not over a connection that leaves managing roles out.
      await set(onBundle(), "reader");
      const editor = (await bob.post("/v1/keys", { name: "e", scope: { role: "editor" } })).body.key;
      expect((await apiClient(app.baseUrl, editor).get(onBundle())).status).toBe(403);
      // And not for an editor of the space.
      await set(onSpace(), "editor");
      expect((await bob.post(onBundle(), { userId: bobId, role: "editor" })).status).toBe(403);
    });

    it("by email, and everything removed at once, custom capabilities included", async () => {
      expect((await alice.post(onSpace(), { email: "BOB@example.com", role: "writer" })).status).toBe(201);
      await single(onSpace(), "publish", "allow");
      await set(onBundle(), "reader");
      expect((await alice.delete(`${onBundle()}?email=bob@example.com`)).body).toEqual({ deleted: true });
      expect(await bundleRole()).toContain("edit_items"); // back to what the space gives
      expect((await alice.delete(`${onSpace()}?userId=${bobId}`)).status).toBe(200);
      expect(await stored(spaceId)).toEqual([]);
      expect((await bob.get(`/v1/spaces/${spaceId}`)).status).toBe(404);
      expect((await alice.get(onSpace())).body.roles).toHaveLength(1); // Alice keeps hers
      expect((await alice.delete(`${onSpace()}?userId=${bobId}`)).status).toBe(404);
      expect((await alice.delete(onSpace())).status).toBe(400);
      expect((await alice.delete(`${onSpace()}?userId=${bobId}&email=bob@example.com`)).status).toBe(400);
    });

    it("refuses a role beside capabilities or effect, an old or unknown name, and neither, writing nothing", async () => {
      await set(onSpace(), "reader");
      for (const body of [
        { role: "writer", capabilities: ["edit_items"], effect: "allow" },
        { role: "writer", effect: "allow" },
        { role: "writer", capabilities: ["edit_items"] },
        { role: "admin" },
        { role: "owner" },
        { capabilities: ["edit_items"] },
        { effect: "allow" },
        {},
      ]) {
        expect((await alice.post(onSpace(), { userId: bobId, ...body })).status, JSON.stringify(body)).toBe(400);
      }
      expect((await stored(spaceId)).map((r) => r.role)).toEqual(["reader"]);
    });

    it("needs manage_roles, and is refused on a personal space", async () => {
      await set(onSpace(), "editor");
      expect((await bob.post(onSpace(), { userId: bobId, role: "manager" })).status).toBe(403);
      expect((await bob.get(onSpace())).status).toBe(403);
      expect((await bob.delete(`${onSpace()}?userId=${aliceId}`)).status).toBe(403);
      const personal = (await alice.get("/v1/spaces")).body.data.find((s: any) => s.personal);
      expect((await alice.post(`/v1/spaces/${personal.id}/grants`, { userId: bobId, role: "reader" })).status).toBe(400);
    });

    it("roles and single rights given at the same moment never leave both", async () => {
      const target = await spaceGrantTarget(app.db, spaceId);
      for (let round = 0; round < 8; round++) {
        await Promise.all([
          ...ROLES.map((role) => grantAccess(app.db, aliceId, target, { userId: bobId, role })),
          grantAccess(app.db, aliceId, target, { userId: bobId, capabilities: ["edit_docs"], effect: "allow" }),
        ]);
        const rows = await stored(spaceId);
        const roles = rows.filter((r) => r.role !== null);
        expect(roles.length === 1 ? rows.length === 1 : roles.length === 0, JSON.stringify(rows)).toBe(true);
      }
    });

    it("revoking a role while it is being written out leaves nothing it gave", async () => {
      const target = await spaceGrantTarget(app.db, spaceId);
      for (let round = 0; round < 15; round++) {
        await alice.delete(`${onSpace()}?userId=${bobId}`);
        const { id } = await set(onSpace(), "manager");
        const [, revoked] = await Promise.allSettled([
          grantAccess(app.db, aliceId, target, { userId: bobId, capabilities: ["edit_docs"], effect: "allow" }),
          deleteGrant(app.db, aliceId, target, id),
        ]);
        // Revoked first: only the right given after it. Written out first: the role was gone, and the caller is told.
        const caps = (await stored(spaceId)).map((r) => r.capability);
        if (revoked.status === "fulfilled") expect(caps).toEqual(["edit_docs"]);
        else expect(caps).toHaveLength(KNOWN_CAPABILITIES.length);
      }
    });

    it("the same over MCP: grant_role, list_grants and revoke_grant", async () => {
      const mcp = await connectMcp(app.baseUrl, aliceKey);
      try {
        const one = async (tool: string, params: Record<string, unknown>) =>
          (await mcp.call("call", { space_id: spaceId, calls: [{ tool, params, bundle_id: bundleId }] })).results[0];
        const granted = await one("grant_role", { email: "bob@example.com", role: "editor" });
        expect(granted.ok, JSON.stringify(granted)).toBe(true);
        expect(granted.result.warning).toBeUndefined();
        expect(await bundleRole()).toEqual(sorted("editor"));
        const rest = (await alice.get(onBundle())).body;
        expect((await one("list_grants", {})).result).toEqual(rest);
        expect(rest.roles.map((r: any) => [r.userName, r.role, r.fromSpace]).sort()).toEqual([
          ["Alice", "manager", true],
          ["Bob", "editor", false],
        ]);
        for (const params of [
          { user_id: bobId, role: "reader", capabilities: ["read_items"], effect: "allow" },
          { user_id: bobId, role: "member" },
          { user_id: bobId, role: "" },
          { user_id: bobId },
        ]) {
          expect((await one("grant_role", params)).error.code, JSON.stringify(params)).toBe("invalid_request");
        }
        const old = await one("grant_role", { user_id: bobId, capabilities: "edit_docs", effect: "deny" });
        expect(old.result.warning).toMatch(/1\.0.*Give a role instead.*was editor here/);
        expect(await bundleRole()).toEqual(sorted("editor").filter((c) => c !== "edit_docs"));
        const { data } = (await one("list_grants", {})).result;
        expect((await one("revoke_grant", { id: data[0].id, user_id: bobId })).error.code).toBe("invalid_request");
        expect((await one("revoke_grant", {})).error.code).toBe("invalid_request");
        expect((await one("revoke_grant", { user_id: bobId })).result).toEqual({ deleted: true });
        expect(await stored(bundleId)).toEqual([]);
      } finally {
        await mcp.close();
      }
    });
  });

  describe("single rights, the old way", () => {
    it("still work as before for someone without a role, with a warning", async () => {
      const allowed = await single(onSpace(), ["read_items", "edit_items"], "allow");
      expect(allowed.warning).toMatch(/goes away in 1\.0/);
      expect(allowed.warning).not.toMatch(/written out/);
      expect(allowed.data.map((r: any) => [r.capability, r.effect, r.userName])).toEqual([
        ["read_items", "allow", "Bob"],
        ["edit_items", "allow", "Bob"],
      ]);
      await single(onBundle(), "edit_items", "deny");
      await single(onBundle(), "edit_items", "allow"); // a deny beats an allow in the same place
      expect(await spaceRole()).toEqual(["edit_items", "read_items"]);
      expect(await bundleRole()).toEqual(["read_items"]);
      expect((await listed(onSpace())).rights).toHaveLength(2);
      expect((await listed(onSpace())).roles).toEqual([]);
    });

    it("on someone with a role changes only the right it names, on a space and on a bundle", async () => {
      const spaceTarget = await spaceGrantTarget(app.db, spaceId);
      const bundleTarget = await bundleGrantTarget(app.db, bundleId);
      const inSpace = { space: spaceTarget.space };
      const inBundle = { ...inSpace, bundleId };
      const give = (target: typeof spaceTarget, input: object) => grantAccess(app.db, aliceId, target, { userId: bobId, ...input });
      const has = async (where: object) => effectiveCapabilities(app.db, bobId, where as typeof inBundle);
      const withChange = (before: string[], capability: string, effect: string) =>
        [...new Set(effect === "allow" ? [...before, capability] : before.filter((c) => c !== capability))].sort();

      for (const role of ROLES) {
        for (const capability of KNOWN_CAPABILITIES) {
          for (const effect of ["allow", "deny"]) {
            const label = `${effect} ${capability} for a ${role}`;
            await give(spaceTarget, { role });
            const before = await has(inSpace);
            await give(spaceTarget, { capabilities: capability, effect });
            expect(await has(inSpace), `${label} on the space`).toEqual(withChange(before, capability, effect));
            expect(await has(inBundle), `${label} on the space, in the bundle`).toEqual(withChange(before, capability, effect));

            for (const space of ["reader", "manager"] as const) {
              await give(spaceTarget, { role: space });
              await give(bundleTarget, { role });
              const inBundleBefore = await has(inBundle);
              await give(bundleTarget, { capabilities: capability, effect });
              // Managing roles cannot be taken from a manager of the space.
              const kept = space === "manager" && capability === "manage_roles";
              expect(await has(inBundle), `${label} on the bundle of a ${space} space`).toEqual(
                kept ? inBundleBefore : withChange(inBundleBefore, capability, effect),
              );
              expect(await has(inSpace)).toEqual([...ROLE_CAPABILITIES[space]].sort());
              expect((await stored(bundleId)).every((r) => r.role === null)).toBe(true);
              await removeAccess(app.db, aliceId, bundleTarget, { userId: bobId });
            }
          }
        }
      }
    }, 60_000);

    it("a bundle's role written out lets nothing new through when the space changes later", async () => {
      await set(onSpace(), "reader");
      await set(onBundle(), "reader");
      await single(onBundle(), "run_services", "allow");
      expect(await bundleRole()).toEqual([...sorted("reader"), "run_services"]);
      await set(onSpace(), "editor");
      expect(await bundleRole()).toEqual([...sorted("reader"), "run_services"]);
      const rows = await stored(bundleId);
      expect(rows).toHaveLength(KNOWN_CAPABILITIES.length);
      expect(rows.filter((r) => r.capability === "run_services").map((r) => r.effect)).toEqual(["allow"]);
    });

    it("writing out a space manager's role keeps them managing a bundle where they are reader", async () => {
      await set(onSpace(), "manager");
      await set(onBundle(), "reader");
      const before = await bundleRole();
      await single(onSpace(), "edit_docs", "deny");
      expect(await bundleRole()).toEqual(before);
      await single(onBundle(), "edit_docs", "allow");
      expect(await bundleRole()).toEqual([...before, "edit_docs"].sort());
    });

    it("writing out a space manager's role does not wake a deny of managing roles on a bundle", async () => {
      const elsewhere = (await alice.post("/v1/spaces", { name: "Else" })).body.id;
      const other = (await alice.post(`/v1/spaces/${elsewhere}/bundles`, { name: "other" })).body.id;
      await single(`/v1/bundles/${other}/grants`, "manage_roles", "deny");
      await single(onBundle(), ["manage_roles", "edit_items"], "deny");
      await set(onSpace(), "manager");
      const before = await bundleRole();
      expect(before).toContain("manage_roles");
      await single(onSpace(), "edit_docs", "deny");
      expect(await bundleRole()).toEqual(before.filter((c: string) => c !== "edit_docs"));
      expect((await stored(other)).map((r) => r.capability)).toEqual(["manage_roles"]);
      // Taking the right itself leaves the bundle's deny where it is.
      await single(onBundle(), "manage_roles", "deny");
      await set(onSpace(), "manager");
      await single(onSpace(), "manage_roles", "deny");
      expect(await bundleRole()).not.toContain("manage_roles");
      expect((await stored(bundleId)).filter((r) => r.capability === "manage_roles")).toHaveLength(1);
    });

    it("the pre-services names count as the rights they became", async () => {
      await set(onSpace(), "reader");
      await single(onSpace(), "fire_hooks", "allow");
      expect(await spaceRole()).toEqual([...sorted("reader"), "run_services"]);
    });
  });

  describe("deleting a bundle", () => {
    it("takes delete_bundles, which edit_bundles does not give", async () => {
      await set(onSpace(), "editor");
      const refused = await bob.delete(`/v1/bundles/${bundleId}`);
      expect(refused.status).toBe(403);
      expect(refused.body.error.details.capability).toBe("delete_bundles");
      expect((await bob.patch(`/v1/bundles/${bundleId}`, { name: "renamed" })).status).toBe(200);
      await set(onSpace(), "manager");
      expect((await bob.delete(`/v1/bundles/${bundleId}`)).status).toBe(200);
    });

    it("is over a manager connection only", async () => {
      const editor = apiClient(app.baseUrl, (await connectApp(app.baseUrl, aliceKey, "role:editor")).access_token);
      const refused = await editor.delete(`/v1/bundles/${bundleId}`);
      expect(refused.status).toBe(403);
      expect(refused.body.error.details.decidedBy).toBe("token_scope");
      const manager = apiClient(app.baseUrl, (await connectApp(app.baseUrl, aliceKey, "role:manager")).access_token);
      expect((await manager.delete(`/v1/bundles/${bundleId}`)).status).toBe(200);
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
      reader: { doc: 403, userDoc: 403, space: 403, keys: 403 },
      editor: { doc: 201, userDoc: 201, space: 201, keys: 403 },
      manager: { doc: 201, userDoc: 201, space: 201, keys: 200 },
    };
    const KEY = {
      reader: TOKEN.reader,
      editor: { ...TOKEN.editor, space: 403 },
      manager: { ...TOKEN.manager, keys: 403 },
    };

    it.each(RENAMED)("a key stored with the old name for %s works as before, and is shown with the new", async (role) => {
      const old = OLD_NAME[role];
      const { body } = await alice.post("/v1/keys", { name: old, scope: { role: old } });
      expect(body.scope).toEqual({ role });
      const { accessKeys } = tables();
      await app.db.client.update(accessKeys).set({ scope: JSON.stringify({ role: old }) }).where(eq(accessKeys.id, body.id));

      expect(await abilities(body.key)).toEqual({ role: sorted(role), ...KEY[role] });
      expect((await apiClient(app.baseUrl, body.key).get("/v1/whoami")).body.keyScope).toEqual({ role });
      const list = (await alice.get("/v1/keys")).body.data;
      expect(list.find((k: any) => k.id === body.id).scope).toEqual({ role });
      expect((await alice.post(`/v1/keys/${body.id}/rotate`)).body.scope).toEqual({ role });
    });

    it.each(RENAMED)("an app grant stored with the old name for %s keeps working and refreshing", async (role) => {
      const old = OLD_NAME[role];
      const connected = await connectApp(app.baseUrl, aliceKey, `role:${old} space:${spaceId}`);
      expect(connected.scope).toBe(`role:${role} space:${spaceId}`);
      const { oauthGrants } = tables();
      const mine = eq(oauthGrants.clientId, connected.clientId);
      await app.db.client.update(oauthGrants).set({ scope: JSON.stringify({ role: old, spaces: [spaceId] }) }).where(mine);

      const expected = { role: sorted(role), ...TOKEN[role] };
      expect(await abilities(connected.access_token)).toEqual(expected);
      const [grant] = await app.db.client.select().from(oauthGrants).where(mine);
      const shown = (await alice.get("/v1/oauth/grants")).body.data.find((g: any) => g.id === grant!.id);
      expect(shown.scope).toBe(`role:${role} space:${spaceId}`);
      const refreshed = await tokenRequest(app.baseUrl, {
        grant_type: "refresh_token",
        client_id: connected.clientId,
        refresh_token: connected.refresh_token,
      });
      expect(refreshed.body.scope).toBe(`role:${role} space:${spaceId}`);
      expect(await abilities(refreshed.body.access_token)).toEqual(expected);
    });

    it.each(RENAMED)("a code stored with the old name for %s is exchanged for the new", async (role) => {
      const client = (await registerClient(app.baseUrl)).body.client_id;
      const { verifier, challenge } = pkce();
      const res = await postAuthorize(app.baseUrl, { clientId: client, key: aliceKey, challenge, role: OLD_NAME[role] });
      const { oauthCodes } = tables();
      await app.db.client.update(oauthCodes).set({ scope: JSON.stringify({ role: OLD_NAME[role] }) }).where(eq(oauthCodes.clientId, client));
      const token = await tokenRequest(app.baseUrl, {
        grant_type: "authorization_code",
        client_id: client,
        code: new URL(res.headers.get("location")!).searchParams.get("code")!,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      });
      expect(token.body.scope).toBe(`role:${role}`);
    });

    it("a grant whose stored role is unknown is refused everywhere, and can still be disconnected", async () => {
      const connected = await connectApp(app.baseUrl, aliceKey, "role:editor");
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

    it("a writer connection writes items and user docs, and neither builds nor creates spaces", async () => {
      const items = async (secret: string) => {
        const api = apiClient(app.baseUrl, secret);
        await alice.post(`/v1/bundles/${bundleId}/item-types`, { name: "note", properties: [{ name: "title", datatype: "text" }] });
        return (await api.post(`/v1/bundles/${bundleId}/items`, { itemType: "note", items: [{ title: "x" }] })).status;
      };
      const expected = { role: sorted("writer"), doc: 403, userDoc: 201, space: 403, keys: 403 };
      const { access_token } = await connectApp(app.baseUrl, aliceKey, "role:writer");
      expect(await abilities(access_token)).toEqual(expected);
      expect(await items(access_token)).toBe(201);
      const { key } = (await alice.post("/v1/keys", { name: "w", scope: { role: "writer" } })).body;
      expect(await abilities(key)).toEqual(expected);
      expect(await items(key)).toBe(201);
    });

    it("the consent page preselects the role asked for under either name, and discovery lists the new ones", async () => {
      const client = (await registerClient(app.baseUrl)).body.client_id;
      const { challenge } = pkce();
      const page = async (scope: string) => {
        const query = new URLSearchParams({
          response_type: "code",
          client_id: client,
          redirect_uri: REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: "S256",
          scope,
        });
        const html = await (await fetch(`${app.baseUrl}/oauth/authorize?${query}`)).text();
        return {
          offered: [...html.matchAll(/name="role" value="([^"]+)"/g)].map((m) => m[1]),
          selected: [...html.matchAll(/name="role" value="([^"]+)" checked/g)].map((m) => m[1]),
        };
      };
      for (const role of ["writer", "editor", "manager"]) {
        expect(await page(`role:${role}`)).toEqual({ offered: [...ROLES], selected: [role] });
      }
      expect(await page("role:member")).toEqual({ offered: [...ROLES], selected: ["editor"] });
      expect(await page("role:admin")).toEqual({ offered: [...ROLES], selected: ["manager"] });
      expect(await page("")).toEqual({ offered: [...ROLES], selected: ["editor"] });
      expect(await page(ROLES.map((role) => `role:${role}`).join(" "))).toEqual({ offered: [...ROLES], selected: ["editor"] });
      for (const asked of ["role:read-only", "role:reader", "role:read-only role:reader"]) {
        expect(await page(asked), asked).toEqual({ offered: ["reader"], selected: ["reader"] });
      }
      for (const path of ["oauth-authorization-server", "oauth-protected-resource"]) {
        const doc = (await (await fetch(`${app.baseUrl}/.well-known/${path}`)).json()) as any;
        expect(doc.scopes_supported).toEqual(["role:reader", "role:writer", "role:editor", "role:manager"]);
      }
    });

    it("an app that asks for reader gets no more, whatever role the form posts", async () => {
      for (const scope of ["role:read-only", "role:reader"]) {
        const client = (await registerClient(app.baseUrl)).body.client_id;
        const { verifier, challenge } = pkce();
        const res = await postAuthorize(app.baseUrl, { clientId: client, key: aliceKey, challenge, scope, role: "manager" });
        const token = await tokenRequest(app.baseUrl, {
          grant_type: "authorization_code",
          client_id: client,
          code: new URL(res.headers.get("location")!).searchParams.get("code")!,
          code_verifier: verifier,
          redirect_uri: REDIRECT_URI,
        });
        expect(token.body.scope).toBe("role:reader");
      }
    });

    it("manager passes on a custom capability, editor does not, and neither adds what the person lacks", async () => {
      await set(onSpace(), "reader");
      await alice.post(onSpace(), { userId: bobId, capabilities: ["publish"], effect: "allow" });
      const roleOver = async (role: string) => {
        const { key } = (await bob.post("/v1/keys", { name: role, scope: { role } })).body;
        return (await apiClient(app.baseUrl, key).get(`/v1/spaces/${spaceId}`)).body.role;
      };
      expect(await roleOver("manager")).toEqual(["publish", "read_files", "read_items"]);
      expect(await roleOver("editor")).toEqual(["read_files", "read_items"]);
    });
  });
});

describeEachAdapter("roles in a backup from before the upgrade", (adapter) => {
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
      for (const role of RENAMED) {
        const scope = JSON.stringify({ role: OLD_NAME[role] });
        await old.insertRows("access_keys", [
          { id: `k-${role}`, user_id: "u1", name: "", scope, key_hash: hashKey(`yap_${role}`), created_at: now },
        ]);
        await old.insertRows("oauth_grants", [
          { id: `g-${role}`, user_id: "u1", client_id: "c1", scope, created_at: now, last_used_at: now },
        ]);
        await old.insertRows("oauth_tokens", [
          {
            id: `t-${role}`,
            token_hash: hashKey(`${OAUTH_ACCESS_TOKEN_PREFIX}${role}`),
            grant_id: `g-${role}`,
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
      for (const role of RENAMED) {
        const key = await resolveCredential(db, auth, `yap_${role}`);
        expect(key.kind === "user" && key.keyAuth?.scope).toEqual({ role });
        const token = await resolveCredential(db, auth, `${OAUTH_ACCESS_TOKEN_PREFIX}${role}`);
        expect(token.kind === "token" && token.tokenAuth.scope).toEqual({ role });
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
