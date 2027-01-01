/**
 * A stored secret stays where it was entered. An update that changes a setting
 * the secret is bound to (`boundTo` in the driver's schema) drops it before
 * the new config is put together, over REST as over MCP and for every kind of
 * credential:
 *
 * - a mail service moved to another server without its password is refused
 *   with no connection made and nothing changed; with the password in the same
 *   request it works;
 * - a secret the driver can do without is dropped, and the answer says so;
 * - a setting the secret is not bound to changes without touching it;
 * - a driver without a schema and the older /hooks addresses, which replace
 *   the config and merge nothing, are as they were.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { encryptSecret } from "../../src/crypto.js";
import { DRIVER_API, type DriverDefinition } from "../../src/core/drivers/types.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { startImapMock, type ImapMock } from "../helpers/mail/imap-mock.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";
import { connectApp } from "../helpers/oauth.js";

const PASS = "moved-pw-SECRET-1";
const HEADER = "Bearer moved-SECRET-2";

/** What the keeper driver's online check was handed, in order. */
const checked: unknown[] = [];
const keeper: DriverDefinition = {
  name: "keeper",
  api: DRIVER_API,
  description: "Test driver: one secret no setting decides, one that does not say.",
  egress: false,
  configSchema: {
    jsonSchema: { type: "object", properties: { url: { type: "string" }, salt: { type: "string" }, token: { type: "string" } } },
    secrets: [
      { path: "salt", label: "Salt", boundTo: [] },
      { path: "token", label: "Token" },
    ],
  },
  validateConfig() {},
  async validateConfigOnline(config) {
    checked.push(config);
  },
  actions: { go: { description: "Nothing.", params: [], timeoutMs: 5000 } },
  async run(ctx) {
    return ctx.config;
  },
};
const sealed: DriverDefinition = { ...keeper, name: "sealed", configSchema: undefined };

describeEachAdapter("secrets of a service that moves", (adapter) => {
  let app: TestApp;
  let alice: ApiClient;
  let mcp: McpTestClient;
  let spaceId: string;
  let bundleId: string;
  let home: ImapMock;
  let elsewhere: ImapMock;
  const clients: Record<string, ApiClient> = {};

  const mail = (server: ImapMock, extra: Record<string, unknown> = {}) => ({
    user: "reader",
    from: "reader@example.com",
    allow_plaintext_auth: true,
    imap: { host: "127.0.0.1", port: server.port, security: "none" },
    ...extra,
  });
  const http = (path: string, extra: Record<string, unknown> = {}) => ({
    url: `http://127.0.0.1:${home.port}/${path}`,
    method: "POST",
    headers: {},
    ...extra,
  });
  const create = async (body: Record<string, unknown>) => {
    const res = await alice.post(`/v1/bundles/${bundleId}/services`, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return `/v1/services/${res.body.id}`;
  };
  const row = async (url: string) => {
    const { services } = app.db.tables;
    return (await app.db.client.select().from(services).where(eq(services.id, url.split("/").pop()!)))[0]!;
  };

  beforeAll(async () => {
    home = await startImapMock();
    elsewhere = await startImapMock();
    app = await bootTestApp({ YAP_EGRESS_ALLOW_HOSTS: "127.0.0.1" }, await adapter.makeDb());
    app.server.registry.register(keeper);
    app.server.registry.register(sealed);
    const a = await apiClient(app.baseUrl, TEST_SYSADMIN_KEY).post("/v1/users", { name: "Alice" });
    const key = a.body.initialKey.key;
    alice = apiClient(app.baseUrl, key);
    mcp = await connectMcp(app.baseUrl, key);
    spaceId = (await alice.post("/v1/spaces", { name: "Moves" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "ops" })).body.id;
    clients["a full key"] = alice;
    clients["a scoped key"] = apiClient(
      app.baseUrl,
      (await alice.post("/v1/keys", { name: "agent", scope: { role: "manager" } })).body.key,
    );
    clients["an OAuth token"] = apiClient(app.baseUrl, (await connectApp(app.baseUrl, key, "role:manager")).access_token);
  });

  afterAll(async () => {
    await mcp?.close().catch(() => {});
    await app?.stop();
    await home?.close();
    await elsewhere?.close();
  });

  describe.each(["a full key", "a scoped key", "an OAuth token"])("over REST with %s", (who) => {
    const full = who === "a full key";

    it("refuses a new mail server without the password, connecting nowhere and changing nothing", async () => {
      const url = await create({ name: `mail-refused ${who}`, driver: "mail", config: mail(home, { pass: PASS }) });
      const before = await row(url);
      const [atHome, atElsewhere] = [home.connections, elsewhere.connections];

      const res = await clients[who]!.patch(url, { config: mail(elsewhere) });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      expect(res.body.error.message).toContain("exactly one of pass or oauth2 is required");
      expect(res.body.error.message).toContain("pass (imap changed)");
      expect(res.body.error.message).toContain("enter them again");
      expect(JSON.stringify(res.body)).not.toContain(PASS);
      expect([home.connections, elsewhere.connections]).toEqual([atHome, atElsewhere]);
      expect(await row(url)).toEqual(before);

      // Removing the server it was entered for, or adding one, is a change too.
      const smtp = { host: "127.0.0.1", port: elsewhere.port, security: "none" };
      for (const config of [{ ...mail(home), imap: undefined, smtp }, mail(home, { smtp })]) {
        expect((await clients[who]!.patch(url, { config })).status).toBe(400);
      }
      expect(elsewhere.connections).toBe(atElsewhere);
      expect(await row(url)).toEqual(before);
    });

    it("moves it with the password in the same request, subject to approval as usual", async () => {
      const url = await create({ name: `mail-moved ${who}`, driver: "mail", config: mail(home, { pass: PASS }) });
      const before = elsewhere.connections;
      const res = await clients[who]!.patch(url, { config: mail(elsewhere, { pass: PASS }) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ approved: full, secretsSet: ["pass"] });
      expect(res.body).not.toHaveProperty("secretsDropped");
      expect(elsewhere.connections).toBeGreaterThan(before);
    });

    it("keeps the password when a setting it is not bound to changes", async () => {
      const url = await create({ name: `mail-kept ${who}`, driver: "mail", config: mail(home, { pass: PASS }) });
      const res = await clients[who]!.patch(url, { config: mail(home, { name: "Reader" }) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ approved: full, secretsSet: ["pass"], settings: { name: "Reader" } });
      expect(res.body).not.toHaveProperty("secretsDropped");
    });

    it("drops the headers of an http service whose url changes, and says so", async () => {
      const headers = { authorization: HEADER, "x.api.key": HEADER, "x-old": HEADER };
      const url = await create({ name: `http ${who}`, config: http("a", { headers }) });
      const kept = await clients[who]!.patch(url, { config: http("a", { method: "PUT" }) });
      expect(kept.body.secretsSet).toEqual(["headers.authorization", "headers.x-old", "headers.x.api.key"]);
      expect(kept.body).not.toHaveProperty("secretsDropped");

      // One sent again is used, one removed by the author is not reported, the other is dropped.
      const res = await clients[who]!.patch(url, {
        config: http("b", { headers: { authorization: "Bearer new", "x-old": null } }),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        approved: full,
        secretsSet: ["headers.authorization"],
        secretsDropped: ["headers.x.api.key"],
      });
      const back = await clients[who]!.patch(url, { config: http("a") });
      expect(back.body).toMatchObject({ secretsSet: [], secretsDropped: ["headers.authorization"] });
    });
  });

  it("drops before the online check, and keeps a secret bound to no setting", async () => {
    const url = await create({ name: "keeper", driver: "keeper", config: { url: "a", salt: "s", token: "t" } });
    checked.length = 0;
    const res = await alice.patch(url, { config: { url: "b" } });
    expect(res.body.secretsSet).toEqual(["salt", "token"]);
    expect(checked).toEqual([{ url: "b", salt: "s", token: "t" }]);
  });

  it("over MCP drops it as well, says so, and leaves it to a secret form", async () => {
    const url = await create({ name: "mcp-moved", driver: "mail", config: mail(home, { pass: PASS }) });
    const before = elsewhere.connections;
    const res = await mcp.call("call", {
      space_id: spaceId,
      calls: [{ bundle_id: bundleId, tool: "update_service", params: { id: "mcp-moved", settings: mail(elsewhere) } }],
    });
    expect(res.results[0].ok, JSON.stringify(res)).toBe(true);
    expect(res.results[0].result).toMatchObject({ approved: false, secretsSet: [], secretsDropped: ["pass"] });
    expect(elsewhere.connections).toBe(before);
    expect((await row(url)).settings).toContain(String(elsewhere.port));
  });

  it("applies to a config the boot split has not reached", async () => {
    const url = await create({ name: "unsplit", driver: "mail", config: mail(home, { pass: PASS }) });
    const { services } = app.db.tables;
    const sealedConfig = encryptSecret(JSON.stringify(mail(home, { pass: PASS })), app.config.masterKey);
    await app.db.client
      .update(services)
      .set({ settings: null, secretsEncrypted: null, configEncrypted: sealedConfig })
      .where(eq(services.id, url.split("/").pop()!));
    const before = elsewhere.connections;
    expect((await alice.patch(url, { config: mail(elsewhere) })).status).toBe(400);
    expect(elsewhere.connections).toBe(before);
    expect((await alice.patch(url, { config: mail(home, { name: "Reader" }) })).body.secretsSet).toEqual(["pass"]);
  });

  it("leaves a driver without a schema and the /hooks addresses as they were", async () => {
    const url = await create({ name: "sealed", driver: "sealed", config: { url: "a", token: "t" } });
    const res = await alice.patch(url, { config: { url: "b" } });
    expect(res.body).toMatchObject({ approved: true, settings: null, secretsSet: null });
    expect(res.body).not.toHaveProperty("secretsDropped");

    const hook = await create({ name: "hook", config: http("a", { headers: { authorization: HEADER } }) });
    const patched = await alice.patch(hook.replace("/services/", "/hooks/"), { transport: http("b") });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(Object.keys(patched.body).sort()).toEqual(["description", "id", "name", "params"]);
  });
});
