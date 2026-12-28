import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";

describeEachAdapter("identity & keys", (adapter) => {
  let app: TestApp;
  let sysadmin: ApiClient;

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb(), undefined, { version: "1.2.3", commit: "abc1234" });
    sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
  });

  afterAll(async () => {
    await app.stop();
  });

  describe("user provisioning (sysadmin key)", () => {
    it("creates a user with a personal space and a one-time initial key", async () => {
      const res = await sysadmin.post("/v1/users", { name: "Alice" });
      expect(res.status).toBe(201);
      expect(res.body.user.name).toBe("Alice");
      expect(res.body.personalSpaceId).toBeTruthy();
      expect(res.body.initialKey.key).toMatch(/^yap_/);

      const user = apiClient(app.baseUrl, res.body.initialKey.key);
      const spacesRes = await user.get("/v1/spaces");
      expect(spacesRes.status).toBe(200);
      const personal = spacesRes.body.data.find((s: any) => s.personal === 1);
      expect(personal).toBeTruthy();
      expect(personal.id).toBe(res.body.personalSpaceId);
      expect(personal.name).toBe("Personal");
    });

    it("rejects user provisioning without the sysadmin key", async () => {
      const created = await sysadmin.post("/v1/users", { name: "Bob" });
      const user = apiClient(app.baseUrl, created.body.initialKey.key);
      const res = await user.post("/v1/users", { name: "Mallory" });
      expect(res.status).toBe(401);
      const anon = apiClient(app.baseUrl);
      expect((await anon.post("/v1/users", { name: "Mallory" })).status).toBe(401);
    });

    it("lists, gets, and deletes users", async () => {
      const created = await sysadmin.post("/v1/users", { name: "Temp" });
      const id = created.body.user.id;
      expect((await sysadmin.get(`/v1/users/${id}`)).body.name).toBe("Temp");
      const list = await sysadmin.get("/v1/users");
      expect(list.body.data.some((u: any) => u.id === id)).toBe(true);
      expect((await sysadmin.delete(`/v1/users/${id}`)).status).toBe(200);
      expect((await sysadmin.get(`/v1/users/${id}`)).status).toBe(404);
      // The deleted user's key no longer authenticates.
      const ghost = apiClient(app.baseUrl, created.body.initialKey.key);
      expect((await ghost.get("/v1/spaces")).status).toBe(401);
    });

    it("returns the standard error shape", async () => {
      const res = await sysadmin.get("/v1/users/nope");
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("not_found");
      expect(typeof res.body.error.message).toBe("string");
    });
  });

  describe("whoami (self)", () => {
    it("returns only the current user identity for a user access key", async () => {
      const created = await sysadmin.post("/v1/users", { name: "CurrentUser" });
      const user = apiClient(app.baseUrl, created.body.initialKey.key);

      const res = await user.get("/v1/whoami");

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: created.body.user.id, name: created.body.user.name,
        externalId: null,
        deniedCapabilities: [],
        providerLoginOnly: false,
        version: "1.2.3",
        commit: "abc1234",
      });
      expect(Object.keys(res.body).sort()).toEqual(["commit", "deniedCapabilities", "externalId", "id", "name", "providerLoginOnly", "version"]);
      expect(res.body).not.toHaveProperty("createdAt");
      expect(res.body).not.toHaveProperty("key");
      expect(res.body).not.toHaveProperty("keyHash");
      expect(res.body).not.toHaveProperty("accessToken");
      expect(res.body).not.toHaveProperty("refreshToken");
      expect(res.body).not.toHaveProperty("scope");
    });

    it("rejects missing, invalid, and sysadmin credentials", async () => {
      expect((await apiClient(app.baseUrl).get("/v1/whoami")).status).toBe(401);
      expect((await apiClient(app.baseUrl, "yap_invalidinvalidinvalid").get("/v1/whoami")).status).toBe(401);
      expect((await sysadmin.get("/v1/whoami")).status).toBe(401);
    });
  });

  describe("access keys (self)", () => {
    let key: string;
    let user: ApiClient;

    beforeAll(async () => {
      const created = await sysadmin.post("/v1/users", { name: "KeyHolder" });
      key = created.body.initialKey.key;
      user = apiClient(app.baseUrl, key);
    });

    it("supports multiple active keys per user", async () => {
      const second = await user.post("/v1/keys", { name: "laptop" });
      expect(second.status).toBe(201);
      expect(second.body.key).toMatch(/^yap_/);
      const viaSecond = apiClient(app.baseUrl, second.body.key);
      expect((await viaSecond.get("/v1/keys")).status).toBe(200);
      expect((await user.get("/v1/keys")).status).toBe(200); // original still works
    });

    it("never returns key secrets in listings", async () => {
      const list = await user.get("/v1/keys");
      expect(JSON.stringify(list.body)).not.toContain("yap_");
      expect(list.body.data.every((k: any) => k.key === undefined && k.keyHash === undefined)).toBe(true);
    });

    it("rotation revokes the old key immediately, no grace period", async () => {
      const extra = await user.post("/v1/keys", { name: "rotate-me" });
      const rotated = await user.post(`/v1/keys/${extra.body.id}/rotate`);
      expect(rotated.status).toBe(200);
      expect(rotated.body.key).toMatch(/^yap_/);
      expect(rotated.body.key).not.toBe(extra.body.key);
      const oldClient = apiClient(app.baseUrl, extra.body.key);
      expect((await oldClient.get("/v1/keys")).status).toBe(401);
      const newClient = apiClient(app.baseUrl, rotated.body.key);
      expect((await newClient.get("/v1/keys")).status).toBe(200);
    });

    it("deleting a key revokes it", async () => {
      const extra = await user.post("/v1/keys", { name: "delete-me" });
      await user.delete(`/v1/keys/${extra.body.id}`);
      const deleted = apiClient(app.baseUrl, extra.body.key);
      expect((await deleted.get("/v1/keys")).status).toBe(401);
    });

    it("the sysadmin key is not a user credential on user endpoints", async () => {
      expect((await sysadmin.get("/v1/keys")).status).toBe(401);
      expect((await sysadmin.get("/v1/spaces")).status).toBe(401);
    });
  });

  describe("scoped access keys (self)", () => {
    let full: ApiClient;
    let userId: string;

    beforeAll(async () => {
      const created = await sysadmin.post("/v1/users", { name: "Scoper" });
      userId = created.body.user.id;
      full = apiClient(app.baseUrl, created.body.initialKey.key);
    });

    const mint = async (role: string, name = role) => {
      const res = await full.post("/v1/keys", { name, scope: { role } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body as { id: string; key: string; scope: unknown };
    };

    it("mints a key with a fixed role scope, shown on the key and in the listing", async () => {
      const minted = await mint("reader", "reader");
      expect(minted.scope).toEqual({ role: "reader" });
      const list = (await full.get("/v1/keys")).body.data;
      expect(list.find((k: any) => k.id === minted.id).scope).toEqual({ role: "reader" });
      // Unscoped keys report scope null.
      expect(list.filter((k: any) => k.id !== minted.id).every((k: any) => k.scope === null)).toBe(true);
    });

    it("accepts every role, manage included, and refuses anything else", async () => {
      for (const role of ["manager", "editor", "writer", "reader"]) expect((await mint(role)).scope).toEqual({ role });
      for (const scope of [{ role: "owner" }, {}, "member", ["member"], { role: "editor", capabilities: ["read_items"] }]) {
        const res = await full.post("/v1/keys", { name: "bad", scope });
        expect(res.status, JSON.stringify(scope)).toBe(400);
      }
    });

    it("refuses spaces and bundles: a key scope limits what, never where", async () => {
      for (const scope of [{ role: "editor", spaces: ["s1"] }, { role: "editor", bundles: ["b1"] }]) {
        const res = await full.post("/v1/keys", { name: "located", scope });
        expect(res.status).toBe(400);
        expect(res.body.error.message).toContain("never where");
      }
    });

    it("whoami reports the calling key's scope, and nothing extra for a full key", async () => {
      const reader = await mint("reader", "who");
      const me = (await apiClient(app.baseUrl, reader.key).get("/v1/whoami")).body;
      expect(me.keyScope).toEqual({ role: "reader" });
      expect(me.id).toBe(userId);
      expect("keyScope" in (await full.get("/v1/whoami")).body).toBe(false);
    });

    it("a scoped key cannot create, list, rotate or revoke keys, at any role", async () => {
      for (const role of ["manager", "editor", "writer", "reader"]) {
        const scoped = await mint(role, `manager-${role}`);
        const as = apiClient(app.baseUrl, scoped.key);
        const refusals = [
          await as.post("/v1/keys", { name: "wider" }),
          await as.post("/v1/keys", { name: "same", scope: { role } }),
          await as.get("/v1/keys"),
          await as.post(`/v1/keys/${scoped.id}/rotate`),
          await as.delete(`/v1/keys/${scoped.id}`),
        ];
        for (const res of refusals) {
          expect(res.status).toBe(403);
          expect(res.body.error.code).toBe("forbidden");
          expect(res.body.error.message).toContain("scoped");
          expect(res.body.error.details.decidedBy).toBe("key_scope");
        }
        // Still alive: none of those revoked it.
        expect((await as.get("/v1/whoami")).status).toBe(200);
      }
    });

    it("an unscoped key rotates a scoped key into one with the same scope, and revokes it", async () => {
      const scoped = await mint("editor", "rotated");
      const rotated = await full.post(`/v1/keys/${scoped.id}/rotate`);
      expect(rotated.status).toBe(200);
      expect(rotated.body.scope).toEqual({ role: "editor" });
      expect((await apiClient(app.baseUrl, rotated.body.key).get("/v1/whoami")).body.keyScope).toEqual({ role: "editor" });
      expect((await full.delete(`/v1/keys/${rotated.body.id}`)).status).toBe(200);
      expect((await apiClient(app.baseUrl, rotated.body.key).get("/v1/whoami")).status).toBe(401);
    });

    it("a full key can revoke itself even when it is the user's last full key", async () => {
      const created = await sysadmin.post("/v1/users", { name: "LockDown" });
      const only = apiClient(app.baseUrl, created.body.initialKey.key);
      const scoped = (await only.post("/v1/keys", { name: "machine", scope: { role: "reader" } })).body;
      expect((await only.delete(`/v1/keys/${created.body.initialKey.id}`)).status).toBe(200);
      expect((await only.get("/v1/whoami")).status).toBe(401);
      // The scoped key keeps working, and still cannot manage keys.
      const machine = apiClient(app.baseUrl, scoped.key);
      expect((await machine.get("/v1/whoami")).status).toBe(200);
      expect((await machine.post("/v1/keys", { name: "back-in" })).status).toBe(403);
    });
  });

  describe("MCP authentication", () => {
    it("rejects missing and invalid keys, and the sysadmin key, on /mcp", async () => {
      const post = (auth?: string, qs = "") =>
        fetch(`${app.baseUrl}/mcp${qs}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
      expect((await post()).status).toBe(401);
      expect((await post("yap_invalidinvalidinvalid")).status).toBe(401);
      expect((await post(TEST_SYSADMIN_KEY)).status).toBe(401);
    });

    it("accepts a user key via bearer and via the ?key= fallback", async () => {
      const created = await sysadmin.post("/v1/users", { name: "McpUser" });
      const key = created.body.initialKey.key;
      const post = (auth?: string, qs = "") =>
        fetch(`${app.baseUrl}/mcp${qs}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
      expect((await post(key)).status).not.toBe(401);
      expect((await post(undefined, `?key=${key}`)).status).not.toBe(401);
    });
  });
});
