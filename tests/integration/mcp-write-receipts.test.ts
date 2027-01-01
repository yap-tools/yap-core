/**
 * MCP write receipts: create_items, update_items, create_doc, update_doc,
 * patch_doc, the artifact writes and the user-doc writes answer with a short receipt by default,
 * the stored record with return: "full", and refuse any other return value
 * without writing. REST keeps answering with the full record.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

const ISO = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/);

describeEachAdapter("MCP write receipts", (adapter) => {
  let app: TestApp;
  let alice: ApiClient;
  let mcp: McpTestClient;
  let spaceId: string;
  let bundleId: string;

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const key = (await sysadmin.post("/v1/users", { name: "Alice" })).body.initialKey.key;
    alice = apiClient(app.baseUrl, key);
    mcp = await connectMcp(app.baseUrl, key);
    spaceId = (await alice.post("/v1/spaces", { name: "Work" })).body.id;
    bundleId = (
      await alice.post(`/v1/spaces/${spaceId}/bundles`, {
        name: "tasks",
        itemTypes: [
          {
            name: "task",
            properties: [
              { name: "title", datatype: "text", required: true },
              { name: "log", datatype: "text" },
            ],
          },
        ],
      })
    ).body.id;
  });

  afterAll(async () => {
    await mcp.close().catch(() => {});
    await app.stop();
  });

  async function one(tool: string, params: Record<string, unknown>) {
    const res = await mcp.call("call", { space_id: spaceId, calls: [{ bundle_id: bundleId, tool, params }] });
    return res.results[0];
  }

  describe("items", () => {
    it("create_items returns {created: [{id, createdAt}]} in input order", async () => {
      const r = await one("create_items", { item_type: "task", items: [{ title: "A" }, { title: "B" }] });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.result).toEqual({ created: [{ id: expect.any(String), createdAt: ISO }, { id: expect.any(String), createdAt: ISO }] });
      const stored = (await one("get_items", { ids: r.result.created.map((c: any) => c.id) })).result;
      expect(stored.map((i: any) => i.values.title)).toEqual(["A", "B"]);
    });

    it("create_items with return: \"full\" returns the stored items", async () => {
      const r = await one("create_items", { item_type: "task", items: [{ title: "C", log: "x" }], return: "full" });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.result).toEqual([
        { id: expect.any(String), itemType: expect.any(String), createdAt: ISO, updatedAt: ISO, values: { title: "C", log: "x" } },
      ]);
    });

    it("update_items editing a log returns {updated: [{id, updatedAt}]}, not the item", async () => {
      const id = (await one("create_items", { item_type: "task", items: [{ title: "D", log: "old" }] })).result.created[0].id;
      const r = await one("update_items", { updates: [{ id, edits: { log: [{ op: "prepend", content: "new\n" }] } }] });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.result).toEqual({ updated: [{ id, updatedAt: ISO }] });
      expect((await one("get_items", { ids: [id] })).result[0].values.log).toBe("new\nold");
    });

    it("update_items with return: \"full\" returns the stored items", async () => {
      const id = (await one("create_items", { item_type: "task", items: [{ title: "E" }] })).result.created[0].id;
      const r = await one("update_items", { updates: [{ id, set: { log: "set" } }], return: "full" });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.result[0]).toMatchObject({ id, values: { title: "E", log: "set" } });
    });
  });

  describe("bundle docs", () => {
    it("create_doc, update_doc and patch_doc return {id, name, updatedAt, length}", async () => {
      const created = await one("create_doc", { name: "notes", content: "hello" });
      expect(created.ok, JSON.stringify(created)).toBe(true);
      expect(created.result).toEqual({ id: expect.any(String), name: "notes", updatedAt: ISO, length: 5 });
      const id = created.result.id;

      const updated = await one("update_doc", { id, content: "hello there" });
      expect(updated.result).toEqual({ id, name: "notes", updatedAt: ISO, length: 11 });

      const patched = await one("patch_doc", { id, edits: [{ op: "append", content: "!" }] });
      expect(patched.result).toEqual({ id, name: "notes", updatedAt: ISO, length: 12 });
      expect((await one("get_doc", { id })).result.content).toBe("hello there!");
    });

    it("length counts characters, not UTF-16 units", async () => {
      const r = await one("create_doc", { name: "unicode", content: "æø😀\n日本" });
      expect(r.result.length).toBe(6);
    });

    it("return: null is the default receipt", async () => {
      const r = await one("create_doc", { name: "null-return", content: "n", return: null });
      expect(r.result).toEqual({ id: expect.any(String), name: "null-return", updatedAt: ISO, length: 1 });
    });

    it("each doc write returns the stored doc with return: \"full\"", async () => {
      const created = await one("create_doc", { name: "full", content: "a", return: "full" });
      expect(created.result).toEqual({ id: expect.any(String), name: "full", content: "a", autoload: false, createdAt: ISO, updatedAt: ISO });
      const id = created.result.id;
      const updated = await one("update_doc", { id, autoload: true, return: "full" });
      expect(updated.result).toMatchObject({ id, content: "a", autoload: true });
      const patched = await one("patch_doc", { id, edits: [{ op: "append", content: "b" }], return: "full" });
      expect(patched.result).toMatchObject({ id, content: "ab", autoload: true });
    });
  });

  describe("artifacts", () => {
    it("create, update and patch return {id, name, updatedAt, length}, length counting the html", async () => {
      const created = await one("create_artifact", { name: "board", description: "d", html: "<p>😀" });
      expect(created.result).toEqual({ id: expect.any(String), name: "board", updatedAt: ISO, length: 4 });
      const id = created.result.id;
      expect((await one("update_artifact", { id, name: "day" })).result).toEqual({ id, name: "day", updatedAt: ISO, length: 4 });
      const patched = await one("patch_artifact", { id, edits: [{ op: "append", content: "!" }] });
      expect(patched.result).toEqual({ id, name: "day", updatedAt: ISO, length: 5 });
    });

    it("return: \"full\" returns the stored artifact", async () => {
      const created = await one("create_artifact", { name: "full", description: "d", html: "a", return: "full" });
      expect(created.result).toEqual({ id: expect.any(String), name: "full", description: "d", html: "a", assets: [], createdAt: ISO, updatedAt: ISO });
      const id = created.result.id;
      expect((await one("update_artifact", { id, description: "e", return: "full" })).result).toMatchObject({ id, description: "e", html: "a" });
      const patched = await one("patch_artifact", { id, edits: [{ op: "append", content: "b" }], return: "full" });
      expect(patched.result).toMatchObject({ id, html: "ab" });
    });
  });

  describe("user docs", () => {
    it("create, update and patch return the doc receipt by default", async () => {
      const created = await mcp.call("create_user_doc", { name: "prefs", content: "abc" });
      expect(created).toEqual({ id: expect.any(String), name: "prefs", updatedAt: ISO, length: 3 });
      const updated = await mcp.call("update_user_doc", { id: created.id, content: "abcd" });
      expect(updated).toEqual({ id: created.id, name: "prefs", updatedAt: ISO, length: 4 });
      const patched = await mcp.call("patch_user_doc", { id: created.id, edits: [{ op: "append", content: "e" }] });
      expect(patched).toEqual({ id: created.id, name: "prefs", updatedAt: ISO, length: 5 });
      expect((await mcp.call("get_user_doc", { id: created.id })).content).toBe("abcde");
    });

    it("return: \"full\" returns the stored user doc", async () => {
      const created = await mcp.call("create_user_doc", { name: "prefs-full", content: "x", return: "full" });
      expect(created).toEqual({ id: expect.any(String), name: "prefs-full", content: "x", autoload: 0, createdAt: ISO, updatedAt: ISO });
      expect(await mcp.call("update_user_doc", { id: created.id, autoload: true, return: "full" })).toMatchObject({ content: "x", autoload: 1 });
      expect(
        await mcp.call("patch_user_doc", { id: created.id, edits: [{ op: "append", content: "y" }], return: "full" }),
      ).toMatchObject({ content: "xy" });
    });
  });

  describe("a bad return value", () => {
    const BAD = ["short", "FULL", 1, true, ["full"]];

    it("is refused by every call write, naming the two values, and nothing is written", async () => {
      const id = (await one("create_items", { item_type: "task", items: [{ title: "F", log: "keep" }] })).result.created[0].id;
      const docId = (await one("create_doc", { name: "keep", content: "keep" })).result.id;
      const artifactId = (await one("create_artifact", { name: "keep", description: "d", html: "keep" })).result.id;
      for (const value of BAD) {
        for (const [tool, params] of [
          ["create_items", { item_type: "task", items: [{ title: "never" }] }],
          ["update_items", { updates: [{ id, set: { log: "changed" } }] }],
          ["create_doc", { name: `never-${String(value)}` }],
          ["update_doc", { id: docId, content: "changed" }],
          ["patch_doc", { id: docId, edits: [{ op: "append", content: "changed" }] }],
          ["create_artifact", { name: `never-${String(value)}`, description: "d", html: "h" }],
          ["update_artifact", { id: artifactId, html: "changed" }],
          ["patch_artifact", { id: artifactId, edits: [{ op: "append", content: "changed" }] }],
        ] as const) {
          const r = await one(tool, { ...params, return: value });
          expect(r.ok, `${tool} ${JSON.stringify(value)}`).toBe(false);
          expect(r.error.code).toBe("invalid_request");
          expect(r.error.message).toContain('return must be "ref" or "full"');
        }
      }
      const titles = (await one("query_items", { item_type: "task" })).result.data.map((i: any) => i.values.title);
      expect(titles).not.toContain("never");
      expect((await one("get_items", { ids: [id] })).result[0].values.log).toBe("keep");
      expect((await one("get_doc", { id: docId })).result.content).toBe("keep");
      expect((await one("get_artifact", { id: artifactId })).result.html).toBe("keep");
      expect((await alice.get(`/v1/bundles/${bundleId}/artifacts`)).body.data.some((a: any) => a.name.startsWith("never"))).toBe(false);
      expect((await one("read_docs", {})).result.data.some((d: any) => d.name.startsWith("never"))).toBe(false);
    });

    it("is refused by the user-doc writes, and nothing is written", async () => {
      const doc = await mcp.call("create_user_doc", { name: "steady", content: "keep" });
      for (const value of BAD) {
        await expect(mcp.call("create_user_doc", { name: `never-${String(value)}`, return: value })).rejects.toThrow(
          /invalid_request: return must be "ref" or "full"/,
        );
        await expect(mcp.call("update_user_doc", { id: doc.id, content: "changed", return: value })).rejects.toThrow(/invalid_request/);
        await expect(
          mcp.call("patch_user_doc", { id: doc.id, edits: [{ op: "append", content: "changed" }], return: value }),
        ).rejects.toThrow(/invalid_request/);
      }
      expect((await mcp.call("get_user_doc", { id: doc.id })).content).toBe("keep");
      expect((await mcp.call("list_user_docs")).data.some((d: any) => d.name.startsWith("never"))).toBe(false);
    });
  });

  describe("REST is unchanged", () => {
    it("item and doc writes still answer with the full stored record", async () => {
      const created = await alice.post(`/v1/bundles/${bundleId}/items`, { itemType: "task", items: [{ title: "R", log: "1" }] });
      expect(created.body.data[0]).toEqual({
        id: expect.any(String),
        itemType: expect.any(String),
        createdAt: ISO,
        updatedAt: ISO,
        values: { title: "R", log: "1" },
      });
      const id = created.body.data[0].id;
      const patched = await alice.patch(`/v1/items/${id}`, { edits: { log: [{ op: "append", content: "2" }] } });
      const fetched = (await alice.get(`/v1/bundles/${bundleId}/items?ids=${id}`)).body.data[0];
      expect(patched.body).toEqual(fetched);

      const doc = await alice.post(`/v1/bundles/${bundleId}/docs`, { name: "rest", content: "r" });
      expect(doc.body).toMatchObject({ name: "rest", content: "r" });
      const docPatched = await alice.patch(`/v1/bundles/${bundleId}/docs/${doc.body.id}`, { edits: [{ op: "append", content: "s" }] });
      expect(docPatched.body).toMatchObject({ name: "rest", content: "rs" });
      const userDoc = await alice.post("/v1/user-docs", { name: "rest-user", content: "u" });
      expect(userDoc.body).toMatchObject({ name: "rest-user", content: "u" });
    });
  });

  it("advertises the return param on every write tool", async () => {
    const tools = await mcp.call("get_tools", { names: ["create_items", "update_items", "create_doc", "update_doc", "patch_doc"] });
    for (const [name, spec] of Object.entries<any>(tools.second_tier)) {
      expect(spec.params, name).toHaveProperty("return");
      expect(spec.description, name).toContain('return: "full"');
    }
    const listed = await mcp.client.listTools();
    for (const name of ["create_user_doc", "update_user_doc", "patch_user_doc"]) {
      const tool = listed.tools.find((t) => t.name === name)!;
      expect(Object.keys(tool.inputSchema.properties ?? {}), name).toContain("return");
      expect(tool.description, name).toContain('return: "full"');
    }
  });
});
