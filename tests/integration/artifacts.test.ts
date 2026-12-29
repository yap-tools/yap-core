/**
 * Artifacts: small HTML tools stored in a bundle, over REST and MCP. Covers
 * the round trip on both surfaces, who may read and who may write, that
 * listings never carry the HTML, and the 1 MB limit on every write path.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_ARTIFACT_HTML_BYTES } from "../../src/core/artifacts.js";
import { describeEachAdapter, rawAll } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

// Odd on purpose: it must come back byte for byte, script and all.
const PAGE = "<!doctype html>\r\n<h1>Dag & nat 😀</h1>\n<script>if (1 < 2) alert('hi')</script>\n<p>unclosed";

describeEachAdapter("artifacts", (adapter) => {
  let app: TestApp;
  let alice: ApiClient;
  let bob: ApiClient;
  let carol: ApiClient;
  let aliceMcp: McpTestClient;
  let bobMcp: McpTestClient;
  let carolMcp: McpTestClient;
  let spaceId: string;
  let bundleId: string;

  const base = () => `/v1/bundles/${bundleId}/artifacts`;
  const run = async (client: McpTestClient, tool: string, params: Record<string, unknown> = {}) =>
    (await client.call("call", { space_id: spaceId, calls: [{ bundle_id: bundleId, tool, params }] })).results[0];

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const [a, b, c] = [
      await sysadmin.post("/v1/users", { name: "Alice" }),
      await sysadmin.post("/v1/users", { name: "Bob" }),
      await sysadmin.post("/v1/users", { name: "Carol" }),
    ];
    alice = apiClient(app.baseUrl, a.body.initialKey.key);
    bob = apiClient(app.baseUrl, b.body.initialKey.key);
    carol = apiClient(app.baseUrl, c.body.initialKey.key);
    aliceMcp = await connectMcp(app.baseUrl, a.body.initialKey.key);
    bobMcp = await connectMcp(app.baseUrl, b.body.initialKey.key);
    carolMcp = await connectMcp(app.baseUrl, c.body.initialKey.key);
    spaceId = (await alice.post("/v1/spaces", { name: "Work" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "days" })).body.id;
    const other = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "other" })).body.id;
    // Bob reads and edits everything in the bundle except its schema. Carol is
    // in the space, through another bundle, and has nothing on this one.
    await alice.post(`/v1/bundles/${bundleId}/grants`, {
      userId: b.body.user.id,
      capabilities: ["read_items", "edit_items", "edit_docs", "edit_files"],
      effect: "allow",
    });
    await alice.post(`/v1/bundles/${other}/grants`, { userId: c.body.user.id, capabilities: ["read_items"], effect: "allow" });
  });

  afterAll(async () => {
    for (const client of [aliceMcp, bobMcp, carolMcp]) await client?.close().catch(() => {});
    await app.stop();
  });

  it("creates, lists, reads, updates, patches and deletes over REST", async () => {
    const created = await alice.post(base(), { name: " Day sheet ", description: "Today's items", html: PAGE });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toEqual({
      id: expect.any(String),
      name: "Day sheet",
      description: "Today's items",
      html: PAGE,
      assets: [],
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    const { id } = created.body;
    const { html: _html, assets: _assets, ...info } = created.body;

    expect((await alice.get(base())).body).toEqual({ data: [info] });
    expect((await alice.get(`/v1/bundles/${bundleId}`)).body.artifacts).toEqual([info]);
    expect((await alice.get(`${base()}/${id}`)).body).toEqual(created.body);
    expect((await alice.get(`${base()}/${encodeURIComponent("Day sheet")}`)).body).toEqual(created.body);

    const updated = await alice.patch(`${base()}/${id}`, { name: "Board", description: "By status" });
    expect(updated.body).toMatchObject({ id, name: "Board", description: "By status", html: PAGE });
    const replaced = await alice.patch(`${base()}/Board`, { html: "<h1>One</h1>" });
    expect(replaced.body).toMatchObject({ id, name: "Board", html: "<h1>One</h1>" });
    const patched = await alice.patch(`${base()}/${id}`, { edits: [{ op: "search_replace", search: "One", replace: "Two" }] });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ id, name: "Board", description: "By status", html: "<h1>Two</h1>" });

    for (const extra of [{ name: "x" }, { description: "x" }, { html: "x" }]) {
      const mixed = await alice.patch(`${base()}/${id}`, { ...extra, edits: [{ op: "append", content: "!" }] });
      expect(mixed.status, JSON.stringify(extra)).toBe(400);
    }
    expect((await alice.get(`${base()}/${id}`)).body).toEqual(patched.body);

    expect((await alice.delete(`${base()}/${id}`)).body).toEqual({ deleted: true });
    expect((await alice.get(`${base()}/${id}`)).status).toBe(404);
    expect((await alice.get(base())).body).toEqual({ data: [] });
  });

  it("creates, reads, updates, patches and deletes over MCP, and load_bundle lists it without the html", async () => {
    const created = await run(aliceMcp, "create_artifact", { name: "Chart", description: "Items per week", html: PAGE });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const { id } = created.result;
    const loaded = (await aliceMcp.call("load_bundle", { bundle_ids: [bundleId] })).bundles[0];
    expect(loaded.artifacts).toEqual([{ id, name: "Chart", description: "Items per week" }]);

    for (const ref of [id, "Chart"]) {
      expect((await run(aliceMcp, "get_artifact", { id: ref })).result).toEqual({
        id,
        name: "Chart",
        description: "Items per week",
        html: PAGE,
        assets: [],
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      });
    }
    // An explicit null means "not given".
    expect((await run(aliceMcp, "update_artifact", { id, name: null, description: "Per month", html: null })).ok).toBe(true);
    expect((await run(aliceMcp, "patch_artifact", { id: "Chart", edits: [{ op: "append", content: "</p>" }] })).ok).toBe(true);
    expect((await run(aliceMcp, "get_artifact", { id })).result).toMatchObject({
      name: "Chart",
      description: "Per month",
      html: `${PAGE}</p>`,
    });
    expect((await run(aliceMcp, "delete_artifact", { id: "Chart" })).result).toEqual({ deleted: true });
    expect((await run(aliceMcp, "get_artifact", { id })).error.code).toBe("not_found");
  });

  it("needs a name, a description and html, and a name free in the bundle", async () => {
    const ok = { name: "Taken", description: "d", html: "<p>" };
    const { id } = (await alice.post(base(), ok)).body;
    const other = (await alice.post(base(), { ...ok, name: "Other" })).body.id;
    for (const bad of [{ name: "  " }, { name: undefined }, { description: "" }, { description: " \n" }, { description: undefined }, { html: undefined }]) {
      const res = await alice.post(base(), { ...ok, name: "New", ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const clash = await alice.post(base(), ok);
    expect(clash.status).toBe(400);
    expect(clash.body.error.message).toContain('"Taken" already exists');
    expect((await alice.patch(`${base()}/${other}`, { name: "Taken" })).status).toBe(400);
    expect((await alice.patch(`${base()}/${other}`, { description: " " })).status).toBe(400);
    // Its own name is not a clash.
    expect((await alice.patch(`${base()}/${id}`, { name: "Taken" })).status).toBe(200);
    // Over MCP nothing has typed the values before the core sees them.
    for (const bad of [{ name: 7 }, { description: ["d"] }, { html: { a: 1 } }]) {
      const res = await run(aliceMcp, "create_artifact", { ...ok, name: "New", ...bad });
      expect(res.error?.code, JSON.stringify(bad)).toBe("invalid_request");
    }
    expect((await alice.get(base())).body.data.map((a: any) => a.name)).toEqual(["Taken", "Other"]);
    for (const ref of [id, other]) await alice.delete(`${base()}/${ref}`);
  });

  describe("access", () => {
    let id: string;
    const writes = () =>
      [
        ["create_artifact", { name: "no", description: "no", html: "no" }],
        ["update_artifact", { id, html: "no" }],
        ["patch_artifact", { id, edits: [{ op: "append", content: "no" }] }],
        ["delete_artifact", { id }],
      ] as const;
    const restWrites = (client: ApiClient) => [
      () => client.post(base(), { name: "no", description: "no", html: "no" }),
      () => client.patch(`${base()}/${id}`, { html: "no" }),
      () => client.patch(`${base()}/${id}`, { edits: [{ op: "append", content: "no" }] }),
      () => client.delete(`${base()}/${id}`),
    ];

    beforeAll(async () => {
      id = (await alice.post(base(), { name: "Shared", description: "d", html: "<p>" })).body.id;
    });

    it("someone on the bundle without edit_bundles reads it but cannot change it", async () => {
      expect((await bob.get(`${base()}/${id}`)).body.html).toBe("<p>");
      expect((await bob.get(base())).body.data).toHaveLength(1);
      expect((await run(bobMcp, "get_artifact", { id })).result.html).toBe("<p>");
      for (const write of restWrites(bob)) {
        const res = await write();
        expect(res.status).toBe(403);
        expect(res.body.error.details.capability).toBe("edit_bundles");
      }
      for (const [tool, params] of writes()) expect((await run(bobMcp, tool, params)).error?.code, tool).toBe("forbidden");
      expect((await alice.get(`${base()}/${id}`)).body.html).toBe("<p>");
    });

    it("someone without access to the bundle gets not found, for reads and writes", async () => {
      for (const read of [base(), `${base()}/${id}`]) expect((await carol.get(read)).status).toBe(404);
      for (const write of restWrites(carol)) expect((await write()).status).toBe(404);
      for (const [tool, params] of [["get_artifact", { id }] as const, ...writes()]) {
        expect((await run(carolMcp, tool, params)).error?.code, tool).toBe("not_found");
      }
      expect((await alice.get(`${base()}/${id}`)).body.html).toBe("<p>");
    });

    it("is reached only through its own bundle", async () => {
      const elsewhere = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "elsewhere" })).body.id;
      expect((await alice.get(`/v1/bundles/${elsewhere}/artifacts/${id}`)).status).toBe(404);
      expect((await alice.delete(`/v1/bundles/${elsewhere}/artifacts/${id}`)).status).toBe(404);
      // The same name is free there.
      const twin = await alice.post(`/v1/bundles/${elsewhere}/artifacts`, { name: "Shared", description: "d", html: "" });
      expect(twin.status).toBe(201);
    });
  });

  describe("the 1 MB limit", () => {
    const full = "x".repeat(MAX_ARTIFACT_HTML_BYTES);
    const refused = (error: any) => {
      expect(error.code).toBe("payload_too_large");
      expect(error.message).toContain("1 MB");
    };

    it("takes exactly 1 MB and refuses a byte more on create, update and patch, changing nothing", async () => {
      const created = await alice.post(base(), { name: "Full", description: "d", html: full });
      expect(created.status).toBe(201);
      const path = `${base()}/${created.body.id}`;

      const attempts = [
        await alice.post(base(), { name: "Over", description: "d", html: `${full}x` }),
        await alice.patch(path, { name: "Renamed", html: `${full}x` }),
        await alice.patch(path, { edits: [{ op: "append", content: "x" }] }),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(413);
        refused(res.body.error);
      }
      const viaMcp = await run(aliceMcp, "patch_artifact", { id: "Full", edits: [{ op: "prepend", content: "x" }] });
      expect(viaMcp.ok).toBe(false);
      refused(viaMcp.error);

      expect((await alice.get(path)).body).toEqual(created.body);
      expect((await alice.get(`${base()}/Over`)).status).toBe(404);

      // What counts is the size after the whole patch, not on the way there.
      const swapped = await alice.patch(path, {
        edits: [
          { op: "prepend", content: "<p>" },
          { op: "search_replace", search: full, replace: "short" },
        ],
      });
      expect(swapped.status).toBe(200);
      expect(swapped.body.html).toBe("<p>short");
      await alice.delete(path);
    });

    it("counts bytes, not characters", async () => {
      const res = await alice.post(base(), { name: "Wide", description: "d", html: "é".repeat(MAX_ARTIFACT_HTML_BYTES / 2 + 1) });
      expect(res.status).toBe(413);
    });
  });

  it("goes with its bundle", async () => {
    const doomed = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "doomed" })).body.id;
    const { id } = (await alice.post(`/v1/bundles/${doomed}/artifacts`, { name: "a", description: "d", html: "h" })).body;
    expect((await alice.delete(`/v1/bundles/${doomed}`)).status).toBe(200);
    expect(await rawAll(app.db, `SELECT id FROM artifacts WHERE id = '${id}'`)).toEqual([]);
  });
});
