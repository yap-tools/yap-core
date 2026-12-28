/**
 * REST/MCP parity: every per-resource role capability is exercisable over MCP,
 * gated by the same capability as REST. Service authoring (edit_services)
 * included: over MCP it takes settings only, and secrets go through a
 * secret form (tests/integration/mcp-service-authoring.test.ts).
 */
import { describe, expect, it } from "vitest";

import { CONTAINER_CAPABILITIES, CONTENT_CAPABILITIES } from "../../src/core/capabilities.js";
import { secondTier } from "../../src/mcp/call.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

describe("capability coverage (drift guard)", () => {
  it("every role capability is reachable as an MCP tool", () => {
    const viaCall = new Set(Object.values(secondTier).map((t) => t.capability));
    const reachable = new Set<string>([...viaCall, "create_bundles"]); // create_bundles → top-level bundle_create
    for (const cap of [...CONTENT_CAPABILITIES, ...CONTAINER_CAPABILITIES]) {
      expect(reachable.has(cap), `${cap} should be reachable over MCP`).toBe(true);
    }
    for (const name of ["create_service", "update_service", "delete_service", "secret_request"]) {
      expect(secondTier[name]!.capability).toBe("edit_services");
    }
    // Authoring takes settings, never a config with secrets in it.
    expect(Object.keys(secondTier.create_service!.params ?? {})).not.toContain("config");
    // The pre-rename capability string is gone from the catalog.
    expect(viaCall.has("fire_hooks")).toBe(false);
  });

  it("file rename: update_file mirrors PATCH /v1/files/:id under edit_files", () => {
    const tool = secondTier.update_file;
    expect(tool, "update_file should be in the second-tier catalog").toBeTruthy();
    expect(tool!.capability).toBe("edit_files");
    expect(Object.keys(tool!.params ?? {}).sort()).toEqual(["id", "name"]);
    expect(tool!.params!.id!.required).toBe(true);
    expect(tool!.params!.name!.required).toBe(true);
  });

  it("artifacts: written under edit_bundles, read with any access to the bundle", () => {
    for (const name of ["create_artifact", "update_artifact", "patch_artifact", "delete_artifact"]) {
      expect(secondTier[name]?.capability, name).toBe("edit_bundles");
    }
    expect(secondTier.get_artifact!.capability).toBe(secondTier.get_doc!.capability);
    // The html is readable by everyone on the bundle, so whoever writes it is told.
    for (const name of ["create_artifact", "update_artifact", "patch_artifact"]) {
      expect(secondTier[name]!.description, name).toContain("Data belongs in the bundle's items");
    }
  });

  it("run_services is reachable through the run family, with fire_hook only as an alias", () => {
    for (const name of ["run_service", "get_run", "list_runs"]) {
      expect(secondTier[name], `${name} should be in the second-tier catalog`).toBeTruthy();
      expect(secondTier[name]!.capability).toBe("run_services");
    }
    expect(secondTier.run_service!.params?.id?.required).toBe(true);
    expect(Object.keys(secondTier.run_service!.params ?? {}).sort()).toEqual([
      "action",
      "id",
      "params",
      "wait_ms",
    ]);
    expect(Object.keys(secondTier.list_runs!.params ?? {}).sort()).toEqual(["cursor", "limit", "service"]);
    // The alias survives until 1.0 and says so where an agent will read it.
    expect(secondTier.fire_hook!.description).toMatch(/deprecated alias/i);
    expect(secondTier.fire_hook!.description).toContain("run_service");
  });
});

describeEachAdapter("MCP management parity", (adapter) => {
  let app: TestApp;
  let sysadmin: ApiClient;
  let aliceRest: ApiClient;
  let alice: McpTestClient;
  let bob: McpTestClient;
  let bobId: string;
  let spaceId: string;
  let bundleId: string;

  const call = (client: McpTestClient, space: string, calls: unknown[]) =>
    client.call("call", { space_id: space, calls }).then((r) => r.results);
  const one = async (client: McpTestClient, space: string, c: unknown) => (await call(client, space, [c]))[0];

  async function setup() {
    app = await bootTestApp({}, await adapter.makeDb());
    sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    aliceRest = apiClient(app.baseUrl, a.body.initialKey.key);
    alice = await connectMcp(app.baseUrl, a.body.initialKey.key);
    const b = await sysadmin.post("/v1/users", { name: "Bob" });
    bobId = b.body.user.id;
    bob = await connectMcp(app.baseUrl, b.body.initialKey.key);
    spaceId = (await aliceRest.post("/v1/spaces", { name: "Work" })).body.id;
    bundleId = (await aliceRest.post(`/v1/spaces/${spaceId}/bundles`, { name: "b" })).body.id;
  }

  it("a scoped access key is clamped over MCP exactly as over REST, and whoami says so", async () => {
    await setup();
    const sessions: McpTestClient[] = [];
    const scoped = async (role: string) => {
      const minted = await aliceRest.post("/v1/keys", { name: `mcp-${role}`, scope: { role } });
      expect(minted.status, JSON.stringify(minted.body)).toBe(201);
      const session = await connectMcp(app.baseUrl, minted.body.key);
      sessions.push(session);
      return session;
    };
    try {
      await aliceRest.post(`/v1/bundles/${bundleId}/item-types`, {
        name: "note",
        properties: [{ name: "title", datatype: "text", required: true }],
      });
      await aliceRest.post(`/v1/bundles/${bundleId}/items`, { itemType: "note", items: [{ title: "seed" }] });

      const reader = await scoped("read-only");
      expect((await reader.call("whoami")).keyScope).toEqual({ role: "read-only" });
      expect("keyScope" in (await alice.call("whoami"))).toBe(false);
      const loaded = (await reader.call("load_bundle", { bundle_ids: [bundleId] })).bundles[0];
      expect(loaded.role).toEqual(["read_files", "read_items"]);
      const read = await one(reader, spaceId, { bundle_id: bundleId, tool: "query_items", params: { item_type: "note" } });
      expect(read.ok, JSON.stringify(read)).toBe(true);
      const writes = [
        { tool: "create_items", params: { item_type: "note", items: [{ title: "no" }] } },
        { tool: "create_doc", params: { name: "no" } },
        { tool: "create_artifact", params: { name: "no", description: "no", html: "no" } },
        { tool: "update_bundle", params: { name: "no" } },
        { tool: "create_service", params: { name: "no", settings: { url: "https://example.com/x", method: "GET" } } },
        { tool: "grant_role", params: { user_id: bobId, capabilities: ["read_items"], effect: "allow" } },
      ];
      for (const write of writes) {
        const res = await one(reader, spaceId, { bundle_id: bundleId, ...write });
        expect(res.ok, write.tool).toBe(false);
        expect(res.error.code, write.tool).toBe("forbidden");
      }
      await expect(reader.call("space_create", { name: "no" })).rejects.toThrow(/forbidden/);
      await expect(reader.call("bundle_create", { space_id: spaceId, name: "no" })).rejects.toThrow(/forbidden/);
      await expect(reader.call("create_user_doc", { name: "no", content: "x" })).rejects.toThrow(/forbidden/);

      const member = await scoped("member");
      const created = await one(member, spaceId, { bundle_id: bundleId, tool: "create_items", params: { item_type: "note", items: [{ title: "yes" }] } });
      expect(created.ok, JSON.stringify(created)).toBe(true);
      const grant = await one(member, spaceId, { bundle_id: bundleId, tool: "grant_role", params: { user_id: bobId, capabilities: ["read_items"], effect: "allow" } });
      expect(grant.ok).toBe(false);
      expect(grant.error.code).toBe("forbidden");
      await expect(member.call("space_create", { name: "no" })).rejects.toThrow(/forbidden/);

      const admin = await scoped("admin");
      expect((await admin.call("space_create", { name: "Scoped admin's" })).name).toBe("Scoped admin's");
    } finally {
      for (const session of sessions) await session.close();
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });

  it("manage_space: owner can update/`delete the space over MCP; a non-member cannot", async () => {
    await setup();
    try {
      // Alice owns the space → manage_space. Space-scoped call omits bundle_id.
      const updated = await one(alice, spaceId, { tool: "update_space", params: { description: "via MCP" } });
      expect(updated.ok).toBe(true);
      expect(updated.result.description).toBe("via MCP");

      // Bob (no grant) cannot even reach the space.
      await expect(call(bob, spaceId, [{ tool: "update_space", params: { name: "x" } }])).rejects.toThrow(
        /not_found/,
      );

      // Scope guard: a space tool with a bundle_id is rejected.
      const misScoped = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "update_space",
        params: { name: "x" },
      });
      expect(misScoped.ok).toBe(false);
      expect(misScoped.error.message).toMatch(/operates on a space/);

      // A throwaway space Alice can actually delete over MCP.
      const tmp = (await aliceRest.post("/v1/spaces", { name: "Temp" })).body.id;
      const del = await one(alice, tmp, { tool: "delete_space" });
      expect(del.ok).toBe(true);
      expect((await aliceRest.get(`/v1/spaces/${tmp}`)).status).toBe(404);
    } finally {
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });

  it("edit_files: a rename over MCP and over REST yield the same file, gated alike", async () => {
    await setup();
    try {
      const requested = (await aliceRest.post(`/v1/bundles/${bundleId}/files/upload-request`, { name: "a.txt" })).body;
      await fetch(requested.upload_url, { method: "PUT", body: "abc" });
      await aliceRest.post(`/v1/files/${requested.file_id}/complete`, {});

      const viaMcp = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "update_file",
        params: { id: requested.file_id, name: "b.txt" },
      });
      expect(viaMcp.ok).toBe(true);
      const viaRest = await aliceRest.patch(`/v1/files/${requested.file_id}`, { name: "b.txt" });
      expect(viaRest.status).toBe(200);
      expect(viaRest.body).toEqual(viaMcp.result);
      const listed = await one(alice, spaceId, { bundle_id: bundleId, tool: "list_files" });
      expect(listed.result.data).toEqual([viaMcp.result]);

      // Read-only Bob is refused over MCP, as over REST (files.test.ts).
      await aliceRest.post(`/v1/bundles/${bundleId}/grants`, {
        userId: bobId,
        capabilities: ["read_files"],
        effect: "allow",
      });
      const mcpDenied = await one(bob, spaceId, {
        bundle_id: bundleId,
        tool: "update_file",
        params: { id: requested.file_id, name: "c.txt" },
      });
      expect(mcpDenied.ok).toBe(false);
      expect(mcpDenied.error.code).toBe("forbidden");
    } finally {
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });

  it("manage_roles: grant/list/revoke over MCP at both space and bundle scope", async () => {
    await setup();
    try {
      // Space-scoped grant (omit bundle_id).
      const granted = await one(alice, spaceId, {
        tool: "grant_role",
        params: { user_id: bobId, capabilities: ["read_items"], effect: "allow" },
      });
      expect(granted.ok).toBe(true);
      expect(granted.result.data).toHaveLength(1);

      // Bundle-scoped grant (provide bundle_id).
      const bundleGrant = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "grant_role",
        params: { user_id: bobId, capabilities: "edit_items", effect: "allow" }, // scalar accepted
      });
      expect(bundleGrant.ok).toBe(true);

      // list_grants reflects both scopes.
      const spaceGrants = await one(alice, spaceId, { tool: "list_grants" });
      expect(spaceGrants.result.data.some((g: any) => g.userId === bobId && g.capability === "read_items")).toBe(
        true,
      );
      const bundleGrants = await one(alice, spaceId, { bundle_id: bundleId, tool: "list_grants" });
      expect(bundleGrants.result.data.some((g: any) => g.capability === "edit_items")).toBe(true);

      // The pre-collapse singular `capability` param is gone — rejected, with a suggestion.
      const oldParam = await one(alice, spaceId, {
        tool: "grant_role",
        params: { user_id: bobId, capability: "read_items", effect: "allow" },
      });
      expect(oldParam.ok).toBe(false);
      expect(oldParam.error.code).toBe("invalid_request");
      expect(oldParam.error.message).toContain("unknown param 'capability'");
      expect(oldParam.error.message).toContain("Did you mean 'capabilities'?");

      // Bob (now read_items at space) can query but cannot grant — manage_roles gate.
      const bobTries = await one(bob, spaceId, {
        tool: "grant_role",
        params: { user_id: bobId, capabilities: "manage_roles", effect: "allow" },
      });
      expect(bobTries.ok).toBe(false);
      expect(bobTries.error.details.capability).toBe("manage_roles");

      // Rows name the grantee, as over REST.
      expect(spaceGrants.result.data.find((g: any) => g.userId === bobId)).toMatchObject({ userName: "Bob", userEmail: null });

      // grant_role by email: the same rows REST returns, mixed case accepted.
      const carol = (await sysadmin.post("/v1/users", { name: "Carol", email: "carol@example.com" })).body.user;
      const byEmail = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "grant_role",
        params: { email: "Carol@Example.com", capabilities: ["read_items"], effect: "allow" },
      });
      expect(byEmail.ok, JSON.stringify(byEmail)).toBe(true);
      expect(byEmail.result.data[0]).toMatchObject({ userId: carol.id, userName: "Carol", userEmail: "carol@example.com" });
      const listed = await one(alice, spaceId, { bundle_id: bundleId, tool: "list_grants" });
      const viaRest = (await aliceRest.get(`/v1/bundles/${bundleId}/grants`)).body.data;
      expect(listed.result.data).toEqual(viaRest);

      const unknown = await one(alice, spaceId, {
        tool: "grant_role",
        params: { email: "nobody@example.com", capabilities: ["read_items"], effect: "allow" },
      });
      expect(unknown.ok).toBe(false);
      expect(unknown.error.code).toBe("not_found");
      const both = await one(alice, spaceId, {
        tool: "grant_role",
        params: { user_id: bobId, email: "carol@example.com", capabilities: ["read_items"], effect: "allow" },
      });
      expect(both.ok).toBe(false);
      expect(both.error.code).toBe("invalid_request");
      const neither = await one(alice, spaceId, { tool: "grant_role", params: { capabilities: ["read_items"], effect: "allow" } });
      expect(neither.ok).toBe(false);
      expect(neither.error.code).toBe("invalid_request");

      // Revoke the bundle grant by id.
      const revoke = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "revoke_grant",
        params: { id: bundleGrant.result.data[0].id },
      });
      expect(revoke.ok).toBe(true);
    } finally {
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });

  it("edit_bundles: full schema authoring + bundle update/delete over MCP, gated", async () => {
    await setup();
    try {
      // Create an item-type, add a (multi) property, write & query — all over MCP.
      const type = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "create_item_type",
        params: { name: "task", properties: [{ name: "title", datatype: "text", required: true }] },
      });
      expect(type.ok).toBe(true);
      const typeId = type.result.id;

      const prop = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "add_property",
        params: { item_type_id: typeId, name: "tags", datatype: "text", multi: true },
      });
      expect(prop.ok).toBe(true);

      const write = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "create_items",
        params: { item_type: "task", items: [{ title: "Ship", tags: ["urgent", "v1"] }], return: "full" },
      });
      expect(write.ok).toBe(true);
      expect(write.result[0].values.tags).toEqual(["urgent", "v1"]);

      // Rename the property, then delete it.
      const renamed = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "update_property",
        params: { item_type_id: typeId, property_id: prop.result.id, name: "labels" },
      });
      expect(renamed.ok).toBe(true);
      expect(renamed.result.name).toBe("labels");
      expect(
        (await one(alice, spaceId, {
          bundle_id: bundleId,
          tool: "delete_property",
          params: { item_type_id: typeId, property_id: prop.result.id },
        })).ok,
      ).toBe(true);

      // update_bundle.
      const ub = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "update_bundle",
        params: { description: "managed over MCP" },
      });
      expect(ub.ok).toBe(true);
      expect(ub.result.description).toBe("managed over MCP");

      // Scope guard: a bundle tool without bundle_id is rejected.
      const misScoped = await one(alice, spaceId, { tool: "update_bundle", params: { name: "x" } });
      expect(misScoped.ok).toBe(false);
      expect(misScoped.error.message).toMatch(/operates on a bundle/);

      // Gate: Bob with only read access cannot author schema.
      await aliceRest.post(`/v1/bundles/${bundleId}/grants`, {
        userId: bobId,
        capabilities: ["read_items"],
        effect: "allow",
      });
      const denied = await one(bob, spaceId, {
        bundle_id: bundleId,
        tool: "add_property",
        params: { item_type_id: typeId, name: "x", datatype: "text" },
      });
      expect(denied.ok).toBe(false);
      expect(denied.error.details.capability).toBe("edit_bundles");

      // delete_bundle over MCP.
      const tmpBundle = (await aliceRest.post(`/v1/spaces/${spaceId}/bundles`, { name: "tmp" })).body.id;
      const del = await one(alice, spaceId, { bundle_id: tmpBundle, tool: "delete_bundle" });
      expect(del.ok).toBe(true);
      expect((await aliceRest.get(`/v1/bundles/${tmpBundle}`)).status).toBe(404);
    } finally {
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });

  it("load_bundle surfaces property ids so delete_property is usable end-to-end over MCP", async () => {
    await setup();
    try {
      // Author a schema, then discover the property id purely from load_bundle.
      await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "create_item_type",
        params: {
          name: "loan",
          properties: [
            { name: "book_title", datatype: "text", required: true },
            { name: "borrowed_by", datatype: "text", required: true },
          ],
        },
      });

      const loaded = await alice.call("load_bundle", { bundle_ids: [bundleId] });
      const type = loaded.bundles[0].item_types.find((t: any) => t.name === "loan");
      const target = type.properties.find((p: any) => p.name === "borrowed_by");
      expect(target.id).toEqual(expect.any(String));

      // Delete it using only the id from load_bundle.
      const del = await one(alice, spaceId, {
        bundle_id: bundleId,
        tool: "delete_property",
        params: { item_type_id: type.id, property_id: target.id },
      });
      expect(del.ok).toBe(true);

      // It no longer appears on reload.
      const reloaded = await alice.call("load_bundle", { bundle_ids: [bundleId] });
      const names = reloaded.bundles[0].item_types
        .find((t: any) => t.name === "loan")
        .properties.map((p: any) => p.name);
      expect(names).toEqual(["book_title"]);
    } finally {
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });

  it("service authoring is second-tier only, and the legacy hook names are not tools", async () => {
    await setup();
    try {
      for (const tool of ["create_hook", "update_hook", "delete_hook"]) {
        const res = await one(alice, spaceId, { bundle_id: bundleId, tool, params: {} });
        expect(res.ok).toBe(false);
        expect(res.error.message).toContain("unknown tool");
      }
      const tools = await alice.client.listTools();
      expect(tools.tools.map((t) => t.name)).not.toContain("create_service");
      const denied = await one(alice, spaceId, { bundle_id: bundleId, tool: "list_runs", params: {} });
      expect(denied.ok).toBe(true);
    } finally {
      await alice.close();
      await bob.close();
      await app.stop();
    }
  });
});
