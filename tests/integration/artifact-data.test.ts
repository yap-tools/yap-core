/**
 * artifact_data: the one tool an artifact's page works through. Covers each op
 * in the artifact's bundle, that nothing of another bundle can be reached
 * (even by a user who has both), that the caller's own role and scope decide
 * what an op may do, and that every other operation is unknown to it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";
import { connectApp } from "../helpers/oauth.js";

const OPS = [
  "open", "asset", "query_items", "get_items", "create_items", "update_items", "delete_items",
  "get_doc", "read_docs", "list_files", "show_file",
];
const HTML = "<!doctype html><h1>Day sheet</h1>";

/** One bundle's worth of content, made through REST. */
interface Content {
  bundleId: string;
  itemTypeId: string;
  itemId: string;
  docId: string;
  fileId: string;
}

describeEachAdapter("artifact_data", (adapter) => {
  let app: TestApp;
  let sysadmin: ApiClient;
  let alice: ApiClient;
  let aliceKey: string;
  let aliceMcp: McpTestClient;
  let spaceId: string;
  let artifactId: string;
  let own: Content;
  let other: Content;
  const clients: McpTestClient[] = [];

  const connect = async (key: string): Promise<McpTestClient> => {
    const client = await connectMcp(app.baseUrl, key);
    clients.push(client);
    return client;
  };
  const data = (client: McpTestClient, op: string, params?: unknown, id = artifactId) =>
    client.call("artifact_data", { artifact_id: id, op, ...(params === undefined ? {} : { params }) });
  /** The same operation through `call`, on the artifact's bundle. */
  const viaCall = async (client: McpTestClient, tool: string, params: Record<string, unknown> = {}) =>
    (await client.call("call", { space_id: spaceId, calls: [{ bundle_id: own.bundleId, tool, params }] })).results[0];

  /** The title its item has now, read around the tool. */
  const title = async ({ bundleId, itemId }: Content) =>
    (await alice.get(`/v1/bundles/${bundleId}/items?ids=${itemId}`)).body.data[0]?.values.title;

  /** A new user holding `capabilities` on the artifact's bundle, and its grants' ids by capability. */
  const member = async (name: string, capabilities: string[], bundleId = own.bundleId) => {
    const { body } = await sysadmin.post("/v1/users", { name });
    const grant = await alice.post(`/v1/bundles/${bundleId}/grants`, { userId: body.user.id, capabilities, effect: "allow" });
    expect(grant.status, JSON.stringify(grant.body)).toBe(201);
    return { mcp: await connect(body.initialKey.key), userId: body.user.id as string, grants: Object.fromEntries(grant.body.data.map((g: any) => [g.capability, g.id])) as Record<string, string> };
  };

  const fill = async (name: string): Promise<Content> => {
    const bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name })).body.id;
    const itemTypeId = (
      await alice.post(`/v1/bundles/${bundleId}/item-types`, {
        name: "Todos",
        properties: [
          { name: "title", datatype: "text", required: true },
          { name: "status", datatype: "text", config: { enum: ["open", "done"] } },
          { name: "scan", datatype: "file" },
        ],
      })
    ).body.id;
    const item = await alice.post(`/v1/bundles/${bundleId}/items`, { itemType: "Todos", items: [{ title: `${name} item` }] });
    const doc = await alice.post(`/v1/bundles/${bundleId}/docs`, { name: "Notes", content: `${name} doc` });
    const upload = (await alice.post(`/v1/bundles/${bundleId}/files/upload-request`, { name: `${name}.txt`, mime_type: "text/plain" })).body;
    expect((await fetch(upload.upload_url, { method: "PUT", body: `${name} bytes` })).status).toBe(200);
    expect((await alice.post(`/v1/files/${upload.file_id}/complete`, {})).status).toBe(200);
    const made = { bundleId, itemTypeId, itemId: item.body.data[0].id, docId: doc.body.id, fileId: upload.file_id };
    for (const [key, value] of Object.entries(made)) expect(value, key).toEqual(expect.any(String));
    return made;
  };

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    aliceKey = (await sysadmin.post("/v1/users", { name: "Alice" })).body.initialKey.key;
    alice = apiClient(app.baseUrl, aliceKey);
    aliceMcp = await connect(aliceKey);
    spaceId = (await alice.post("/v1/spaces", { name: "Work" })).body.id;
    own = await fill("days");
    other = await fill("other");
    artifactId = (
      await alice.post(`/v1/bundles/${own.bundleId}/artifacts`, { name: "Day sheet", description: "Today", html: HTML })
    ).body.id;
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await app.stop();
  });

  it("is declared for the app only", async () => {
    const tool = (await aliceMcp.client.listTools()).tools.find((t) => t.name === "artifact_data")!;
    expect((tool._meta as any).ui).toEqual({ visibility: ["app"] });
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(["artifact_id", "op", "params"]);
  });

  describe("in the artifact's own bundle", () => {
    it("open gives the page, the bundle's name and schema, and the viewer's capabilities", async () => {
      const loaded = (await aliceMcp.call("load_bundle", { bundle_ids: [own.bundleId] })).bundles[0];
      const opened = await data(aliceMcp, "open");
      expect(opened).toEqual({
        op: "open",
        ok: true,
        durationMs: expect.any(Number),
        result: {
          id: artifactId,
          name: "Day sheet",
          description: "Today",
          html: HTML,
          bundle: { name: "days" },
          item_types: loaded.item_types,
          role: loaded.role,
          assets: [],
        },
      });
      expect(opened.result.item_types[0].properties.map((p: any) => p.name)).toEqual(["title", "status", "scan"]);
      expect((await data(aliceMcp, "open", { html: true })).error.code).toBe("invalid_request");
    });

    it("open takes the artifact's name when told the bundle, and finds it nowhere else", async () => {
      expect((await data(aliceMcp, "open", { bundle_id: own.bundleId }, "Day sheet")).result.id).toBe(artifactId);
      expect((await data(aliceMcp, "open", undefined, "Day sheet")).error.code).toBe("not_found");
      for (const ref of ["Day sheet", artifactId]) {
        expect((await data(aliceMcp, "open", { bundle_id: other.bundleId }, ref)).error, ref).toEqual({ code: "not_found", message: `artifact ${ref} not found` });
      }
      expect((await data(aliceMcp, "open", { bundle_id: 7 }, "Day sheet")).error.code).toBe("invalid_request");
      // Without access, a name that exists and one that does not read the same.
      const outsider = await connect((await sysadmin.post("/v1/users", { name: "Outsider by name" })).body.initialKey.key);
      for (const ref of ["Day sheet", "No such sheet"]) {
        expect((await data(outsider, "open", { bundle_id: own.bundleId }, ref)).error, ref).toEqual({ code: "not_found", message: `artifact ${ref} not found` });
      }
    });

    it("reads give what the second-tier tool of that name gives", async () => {
      const reads: [string, Record<string, unknown>][] = [
        ["query_items", { item_type: "Todos", filters: [{ property: "title", op: "contains", value: "days" }] }],
        ["get_items", { ids: [own.itemId] }],
        ["get_doc", { id: "Notes" }],
        ["read_docs", {}],
        ["list_files", {}],
      ];
      for (const [op, params] of reads) {
        const answer = await data(aliceMcp, op, params);
        expect(answer.ok, JSON.stringify(answer)).toBe(true);
        expect(answer.result, op).toEqual((await viaCall(aliceMcp, op, params)).result);
      }
    });

    it("show_file gives a working link", async () => {
      const shown = await data(aliceMcp, "show_file", { ref: `file://${own.fileId}` });
      expect(shown.ok, JSON.stringify(shown)).toBe(true);
      expect(Object.keys(shown.result).sort()).toEqual(
        Object.keys((await viaCall(aliceMcp, "show_file", { ref: `file://${own.fileId}` })).result).sort(),
      );
      expect(await (await fetch(shown.result.url)).text()).toBe("days bytes");
    });

    it("creates, updates and deletes items, with the same receipts, logged as the viewer's", async () => {
      const { next } = (await viaCall(aliceMcp, "list_events")).result;
      const created = await data(aliceMcp, "create_items", { item_type: "Todos", items: [{ title: "New" }] });
      expect(created.result).toEqual({ created: [{ id: expect.any(String), createdAt: expect.any(String) }] });
      const { id } = created.result.created[0];
      const updated = await data(aliceMcp, "update_items", { updates: [{ id, set: { status: "done" } }], return: "full" });
      expect(updated.result[0].values).toMatchObject({ title: "New", status: "done" });
      expect((await data(aliceMcp, "delete_items", { ids: [id] })).result).toEqual({ deleted: 1 });
      expect((await data(aliceMcp, "get_items", { ids: [id] })).result).toEqual([]);

      const events = (await viaCall(aliceMcp, "list_events", { after: next, entity: id })).result.events;
      const { id: aliceId } = await aliceMcp.call("whoami");
      expect(events.map((e: any) => [e.op, e.source, e.actorUserId])).toEqual(
        ["create", "update", "delete"].map((op) => [op, "mcp", aliceId]),
      );
    });

    it("errors are the second-tier tool's own", async () => {
      const bad: [string, Record<string, unknown>][] = [
        ["query_items", { itemType: "Todos" }],
        ["query_items", {}],
        ["query_items", { item_type: "Nope" }],
        ["get_items", { ids: [] }],
        ["create_items", { item_type: "Todos", items: [{ status: "wat" }] }],
        ["get_doc", { id: "Nope" }],
        ["show_file", {}],
        ["show_file", { ref: "file://nope" }],
      ];
      for (const [op, params] of bad) {
        const answer = await data(aliceMcp, op, params);
        expect(answer.ok, `${op} ${JSON.stringify(params)}`).toBe(false);
        expect(answer.error).toEqual((await viaCall(aliceMcp, op, params)).error);
      }
    });
  });

  describe("another bundle, for a user who has both", () => {
    it("its items cannot be read, changed or deleted", async () => {
      expect((await data(aliceMcp, "get_items", { ids: [other.itemId] })).result).toEqual([]);
      expect((await data(aliceMcp, "query_items", { item_type: other.itemTypeId })).error.code).toBe("not_found");
      expect((await data(aliceMcp, "create_items", { item_type: other.itemTypeId, items: [{ title: "x" }] })).error.code).toBe("not_found");
      expect((await data(aliceMcp, "update_items", { updates: [{ id: other.itemId, set: { title: "x" } }] })).ok).toBe(false);
      expect((await data(aliceMcp, "delete_items", { ids: [other.itemId] })).result).toEqual({ deleted: 0 });
      expect(await title(other)).toBe("other item");
    });

    it("its docs and files cannot be read", async () => {
      expect((await data(aliceMcp, "get_doc", { id: other.docId })).error.code).toBe("not_found");
      expect((await data(aliceMcp, "read_docs", { ids: [other.docId] })).error.code).toBe("not_found");
      expect((await data(aliceMcp, "read_docs")).result.data.map((d: any) => d.content)).toEqual(["days doc"]);
      expect((await data(aliceMcp, "list_files")).result.data.map((f: any) => f.id)).toEqual([own.fileId]);

      const ref = `file://${other.fileId}`;
      expect((await viaCall(aliceMcp, "show_file", { ref })).ok).toBe(true); // `call` does reach it
      const shown = await data(aliceMcp, "show_file", { ref });
      expect(shown.error).toMatchObject({ code: "not_found" });
      expect(shown.result).toBeUndefined();
      // Nor by attaching it to an item here.
      expect((await data(aliceMcp, "create_items", { item_type: "Todos", items: [{ title: "x", scan: ref }] })).ok).toBe(false);
    });

    it("cannot be named: the bundle comes from the artifact", async () => {
      expect((await data(aliceMcp, "get_items", { ids: [other.itemId], bundle_id: other.bundleId })).error.code).toBe("invalid_request");
      const raw = await aliceMcp
        .call("artifact_data", { artifact_id: artifactId, bundle_id: other.bundleId, op: "read_docs" })
        .catch((err: Error) => err);
      // Refused or ignored, never honoured.
      if (!(raw instanceof Error)) expect(raw.result.data.map((d: any) => d.content)).toEqual(["days doc"]);
    });
  });

  it("show_file takes no web address, nor anything else that is not a file reference", async () => {
    for (const ref of ["https://example.com/a.png", "http://example.com", "HTTPS://example.com", own.fileId, "", 7, ["https://example.com"]]) {
      const answer = await data(aliceMcp, "show_file", { ref });
      expect(answer.error?.code, JSON.stringify(ref)).toBe("invalid_request");
    }
  });

  it("refuses every other operation as unknown, listing the valid ones", async () => {
    const { second_tier } = await aliceMcp.call("get_tools");
    const others = Object.keys(second_tier).filter((name) => !OPS.includes(name));
    expect(others).toEqual(expect.arrayContaining(["run_service", "create_service", "add_property", "grant_role", "patch_doc", "get_artifact", "upload_request"]));
    for (const op of [...others, "nope", "", "constructor", "__proto__", "toString"]) {
      const { ok, error } = await data(aliceMcp, op, {});
      expect(ok, op).toBe(false);
      expect(error, op).toEqual({ code: "invalid_request", message: `unknown op "${op}" (available: ${OPS.join(", ")})` });
    }
  });

  describe("the caller's own rights decide", () => {
    it("without read_items: items are refused, and open still works", async () => {
      const { mcp } = await member("Docs only", ["edit_docs"]);
      const opened = await data(mcp, "open");
      expect(opened.result).toMatchObject({ html: HTML, role: ["edit_docs"] });
      for (const [op, params] of [["query_items", { item_type: "Todos" }], ["get_items", { ids: [own.itemId] }]] as const) {
        expect((await data(mcp, op, params)).error, op).toMatchObject({ code: "forbidden", details: { capability: "read_items" } });
      }
      for (const [op, params] of [["list_files", {}], ["show_file", { ref: `file://${own.fileId}` }]] as const) {
        expect((await data(mcp, op, params)).error, op).toMatchObject({ code: "forbidden", details: { capability: "read_files" } });
      }
      expect((await data(mcp, "get_doc", { id: "Notes" })).ok).toBe(true);
    });

    const writes = () =>
      [
        ["create_items", { item_type: "Todos", items: [{ title: "no" }] }],
        ["update_items", { updates: [{ id: own.itemId, set: { title: "no" } }] }],
        ["delete_items", { ids: [own.itemId] }],
      ] as const;
    const expectReadOnly = async (mcp: McpTestClient) => {
      expect((await data(mcp, "get_items", { ids: [own.itemId] })).result[0].values.title).toBe("days item");
      for (const [op, params] of writes()) {
        expect((await data(mcp, op, params)).error, op).toMatchObject({ code: "forbidden", details: { capability: "edit_items" } });
      }
      expect(await title(own)).toBe("days item");
    };

    it("without edit_items: reads, but cannot write", async () => {
      await expectReadOnly((await member("Reader", ["read_items"])).mcp);
    });

    it("a reader connection of an admin cannot write", async () => {
      const key = (await alice.post("/v1/keys", { name: "reader", scope: { role: "reader" } })).body.key;
      const token = (await connectApp(app.baseUrl, aliceKey, "role:reader")).access_token;
      for (const credential of [key, token]) {
        const mcp = await connect(credential);
        expect((await data(mcp, "open")).result.role.sort()).toEqual(["read_files", "read_items"]);
        await expectReadOnly(mcp);
      }
    });

    it("a connection limited to another bundle does not reach the artifact", async () => {
      const elsewhere = await connect((await connectApp(app.baseUrl, aliceKey, `role:manager bundle:${other.bundleId}`)).access_token);
      for (const op of ["open", "read_docs"]) expect((await data(elsewhere, op)).error.code, op).toBe("not_found");
      const here = await connect((await connectApp(app.baseUrl, aliceKey, `role:manager bundle:${own.bundleId}`)).access_token);
      expect((await data(here, "open")).ok).toBe(true);
    });

    it("removing the role stops the next call", async () => {
      const { mcp, grants } = await member("Leaver", ["read_items", "edit_items"]);
      const revoke = async (capability: string) =>
        expect((await alice.delete(`/v1/bundles/${own.bundleId}/grants/${grants[capability]}`)).status).toBe(200);
      expect((await data(mcp, "open")).result.role.sort()).toEqual(["edit_items", "read_items"]);
      await revoke("edit_items");
      await expectReadOnly(mcp);
      await revoke("read_items");
      for (const [op, params] of [["open", {}], ["get_items", { ids: [own.itemId] }], ...writes()] as const) {
        expect((await data(mcp, op, params)).error?.code, op).toBe("not_found");
      }
    });

    it("an artifact out of reach looks like one that does not exist, and names no bundle", async () => {
      const { mcp } = await member("Neighbour", ["read_items"], other.bundleId);
      const missing = "00000000-0000-4000-8000-000000000000";
      for (const op of ["open", "query_items", "show_file"]) {
        for (const id of [artifactId, missing]) {
          expect((await data(mcp, op, {}, id)).error, op).toEqual({ code: "not_found", message: `artifact ${id} not found` });
        }
      }
      // An artifact is named by its id here; a name is only unique in its bundle.
      expect((await data(aliceMcp, "open", {}, "Day sheet")).error.code).toBe("not_found");
    });
  });
});
