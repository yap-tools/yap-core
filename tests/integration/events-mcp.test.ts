/**
 * The change log over MCP: `list_events` and `wait_events` (second-tier tools
 * in mcp/call.ts) read through the same session and poll as GET /v1/events
 * (core/eventFeed.ts). Covers cursoring and limits, reset after pruning, the
 * wait timeout, waking on a write and on a run's status, entity and kind
 * filters, and that what a caller sees matches the HTTP feed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as docsCore from "../../src/core/bundleDocs.js";
import { DRIVER_API, type DriverDefinition, type RunContext } from "../../src/core/drivers/types.js";
import { pruneEvents, readEvents, runWithOrigin, type ChangeEvent } from "../../src/core/events.js";
import * as itemsCore from "../../src/core/items.js";
import * as itemTypesCore from "../../src/core/itemTypes.js";
import { runService } from "../../src/core/runs.js";
import * as servicesCore from "../../src/core/services.js";
import type { Db } from "../../src/db/index.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

const noop: DriverDefinition = {
  name: "events-mcp-noop",
  api: DRIVER_API,
  description: "In-test driver that does nothing.",
  egress: false,
  validateConfig(): void {},
  actions: { go: { description: "Does nothing.", params: [], timeoutMs: 5_000 } },
  async run(_ctx: RunContext): Promise<unknown> {
    return { ok: true };
  },
};

describeEachAdapter("change log over MCP", (adapter) => {
  let app: TestApp;
  let db: Db;
  let alice: ApiClient;
  let aliceKey: string;
  let aliceId: string;
  let bobKey: string;
  let spaceId: string;
  /** Alice's; Bob holds edit_docs here. */
  let notesId: string;
  /** Alice's; Bob holds nothing here. */
  let otherId: string;
  let aliceMcp: McpTestClient;
  let bobMcp: McpTestClient;

  const env = () => ({ db, blob: app.blob, config: app.config, registry: app.server.registry, logger: app.logger });
  const asAlice = <T>(fn: () => Promise<T>) => runWithOrigin({ source: "rest", actorUserId: aliceId }, fn);
  const addDoc = async (name: string, bundleId = notesId) => (await asAlice(() => docsCore.createDoc(db, aliceId, bundleId, { name }))).id;
  const addNote = async (title: string, bundleId = notesId) =>
    (await asAlice(() => itemsCore.createItems(db, aliceId, bundleId, { itemType: "Notes", items: [{ title }] })))[0]!.id;

  /** One tool call as the MCP client sees it: the result, or the error. */
  const events = async (
    mcp: McpTestClient,
    tool: "list_events" | "wait_events",
    params: Record<string, unknown> = {},
    bundleId?: string,
  ): Promise<{ ok: boolean; result?: any; error?: { code: string; message: string } }> => {
    const out = await mcp.call("call", { space_id: spaceId, calls: [{ tool, ...(bundleId ? { bundle_id: bundleId } : {}), params }] });
    return out.results[0];
  };
  const head = async () => (await readEvents(db, { after: 0, limit: 1000 })).at(-1)?.id ?? 0;
  const httpPoll = async (key: string, query: string) => {
    const res = await fetch(`${app.baseUrl}/v1/events?${query}`, { headers: { authorization: `Bearer ${key}`, accept: "application/json" } });
    return (await res.json()) as { events: ChangeEvent[]; next: number };
  };

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    db = app.db;
    app.server.registry.register(noop);
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    aliceKey = a.body.initialKey.key;
    aliceId = a.body.user.id;
    const b = await sysadmin.post("/v1/users", { name: "Bob" });
    bobKey = b.body.initialKey.key;
    alice = apiClient(app.baseUrl, aliceKey);
    spaceId = (await alice.post("/v1/spaces", { name: "Events" })).body.id;
    notesId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "notes" })).body.id;
    otherId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "other" })).body.id;
    for (const bundleId of [notesId, otherId]) {
      await itemTypesCore.createItemType(db, aliceId, bundleId, { name: "Notes", properties: [{ name: "title", datatype: "text", required: true }] });
    }
    await alice.post(`/v1/bundles/${notesId}/grants`, { userId: b.body.user.id, capabilities: ["edit_docs"], effect: "allow" });
    aliceMcp = await connectMcp(app.baseUrl, aliceKey);
    bobMcp = await connectMcp(app.baseUrl, bobKey);
  });

  afterAll(async () => {
    await aliceMcp.close().catch(() => {});
    await bobMcp.close().catch(() => {});
    await app.stop();
  });

  it("is in the catalog, on a bundle or a space", async () => {
    const specs = (await aliceMcp.call("get_tools", { names: ["list_events", "wait_events"] })).second_tier;
    for (const name of ["list_events", "wait_events"]) expect(specs[name].targets).toEqual(["bundle", "space"]);
    expect(Object.keys(specs.list_events.params).sort()).toEqual(["after", "entity", "kinds", "limit"]);
    expect(Object.keys(specs.wait_events.params).sort()).toEqual(["after", "entity", "kinds", "limit", "wait_ms"]);
    expect(specs.list_events.description).toContain("never the new values");
    expect(specs.wait_events.description).toContain("YAP_EVENT_RETENTION_DAYS");
    expect(specs.wait_events.description).toContain("kinds [\"run\"]");
  });

  it("without a cursor answers no events and the current head as next", async () => {
    await addDoc("before");
    const out = await events(aliceMcp, "list_events", {}, notesId);
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ events: [], next: await head() });
  });

  it("returns what came after the cursor, and nothing more once caught up", async () => {
    const cursor = await head();
    const doc = await addDoc("cursored");
    const note = await addNote("cursored note");
    const out = await events(aliceMcp, "list_events", { after: cursor }, notesId);
    expect(out.result.events.map((e: ChangeEvent) => [e.kind, e.op, e.entityId])).toEqual([
      ["doc", "create", doc],
      ["item", "create", note],
    ]);
    expect(out.result.next).toBe(await head());
    const again = await events(aliceMcp, "list_events", { after: out.result.next }, notesId);
    expect(again.result).toEqual({ events: [], next: out.result.next });
    // A cursor as text works too.
    expect((await events(aliceMcp, "list_events", { after: String(cursor) }, notesId)).result.events).toHaveLength(2);
  });

  it("pages with limit: next is the last returned id, and the pages join up", async () => {
    const cursor = await head();
    const docs = [await addDoc("p1"), await addDoc("p2"), await addDoc("p3"), await addDoc("p4"), await addDoc("p5")];
    const seen: string[] = [];
    let after = cursor;
    for (let guard = 0; guard < 10; guard++) {
      const page = (await events(aliceMcp, "list_events", { after, limit: 2 }, notesId)).result;
      if (page.events.length === 0) break;
      expect(page.events.length).toBeLessThanOrEqual(2);
      expect(page.next).toBe(page.events.at(-1).id);
      seen.push(...page.events.map((e: ChangeEvent) => e.entityId));
      after = page.next;
    }
    expect(seen).toEqual(docs);
  });

  it("filters by kinds (array or comma list) and by entity", async () => {
    const cursor = await head();
    const doc = await addDoc("kind-doc");
    const note = await addNote("kind-note");
    const docsOnly = await events(aliceMcp, "list_events", { after: cursor, kinds: ["doc"] }, notesId);
    expect(docsOnly.result.events.map((e: ChangeEvent) => e.entityId)).toEqual([doc]);
    const both = await events(aliceMcp, "list_events", { after: cursor, kinds: "doc, item" }, notesId);
    expect(both.result.events.map((e: ChangeEvent) => e.entityId)).toEqual([doc, note]);
    const one = await events(aliceMcp, "list_events", { after: cursor, entity: note }, notesId);
    expect(one.result.events.map((e: ChangeEvent) => e.entityId)).toEqual([note]);
    // Filtered out events still move the cursor.
    expect(one.result.next).toBe(await head());
  });

  it("is a space-wide feed without bundle_id, and one bundle's with it", async () => {
    const cursor = await head();
    const inNotes = await addDoc("space-wide-a");
    const inOther = await addDoc("space-wide-b", otherId);
    const space = (await events(aliceMcp, "list_events", { after: cursor })).result.events.map((e: ChangeEvent) => e.entityId);
    expect(space).toEqual([inNotes, inOther]);
    const bundle = (await events(aliceMcp, "list_events", { after: cursor }, otherId)).result.events.map((e: ChangeEvent) => e.entityId);
    expect(bundle).toEqual([inOther]);
  });

  it("answers what the HTTP feed answers, for each caller", async () => {
    const cursor = await head();
    await addDoc("parity-doc");
    await addNote("parity-note");
    await addDoc("parity-other", otherId);
    for (const [mcp, key] of [[aliceMcp, aliceKey], [bobMcp, bobKey]] as const) {
      for (const [params, query] of [
        [{ after: cursor }, `space=${spaceId}&after=${cursor}`],
        [{ after: cursor, kinds: ["doc"] }, `space=${spaceId}&kinds=doc&after=${cursor}`],
      ] as const) {
        const viaMcp = (await events(mcp, "list_events", params)).result;
        const viaHttp = await httpPoll(key, query);
        expect(viaMcp).toEqual(viaHttp);
      }
    }
  });

  it("gives a caller only what they may read, and a 404 for a bundle they cannot", async () => {
    const cursor = await head();
    const doc = await addDoc("bob-sees");
    await addNote("bob-does-not");
    await addDoc("bob-never", otherId);
    const bob = await events(bobMcp, "list_events", { after: cursor });
    expect(bob.ok).toBe(true);
    // Bob has edit_docs on notes: the doc, not the item, and nothing in the other bundle.
    expect(bob.result.events.map((e: ChangeEvent) => e.entityId)).toEqual([doc]);
    const refused = await events(bobMcp, "list_events", { after: cursor }, otherId);
    expect(refused.ok).toBe(false);
    expect(refused.error!.code).toBe("not_found");
    const refusedWait = await events(bobMcp, "wait_events", { wait_ms: 0 }, otherId);
    expect(refusedWait.ok).toBe(false);
    expect(refusedWait.error!.code).toBe("not_found");
  });

  it("says reset with the oldest kept id when the cursor was pruned", async () => {
    const before = await addDoc("prune-a");
    const cursor = (await readEvents(db, { after: 0, limit: 1000 })).find((e) => e.entityId === before)!.id;
    await addDoc("prune-b");
    await addDoc("prune-c");
    await pruneEvents(db, 1, { nowMs: Date.now() + 2 * 86_400_000 });
    const oldest = (await readEvents(db, { after: 0, limit: 1 }))[0]!.id;
    expect(oldest).toBeGreaterThan(cursor + 1);
    for (const tool of ["list_events", "wait_events"] as const) {
      const out = await events(aliceMcp, tool, { after: cursor }, notesId);
      expect(out.result).toEqual({ reset: true, oldest });
    }
    // Starting again from oldest - 1 misses nothing that is kept.
    const resumed = await events(aliceMcp, "list_events", { after: oldest - 1 }, notesId);
    expect(resumed.result.events[0].id).toBe(oldest);
  });

  it("refuses bad params", async () => {
    for (const params of [{ after: "soon" }, { after: -1 }, { after: true }, { after: {} }, { after: 1.5 }, { limit: 0 }, { limit: 501 }, { limit: "many" }, { kinds: ["nope"] }, { kinds: 3 }, { entity: 7 }]) {
      const out = await events(aliceMcp, "list_events", params, notesId);
      expect(out.ok, JSON.stringify(params)).toBe(false);
      expect(out.error!.code).toBe("invalid_request");
    }
    const bad = await events(aliceMcp, "wait_events", { wait_ms: "soon" }, notesId);
    expect(bad.error!.code).toBe("invalid_request");
  });

  describe("wait_events", () => {
    it("times out with no events and the same cursor", async () => {
      const cursor = await head();
      const t0 = Date.now();
      const out = await events(aliceMcp, "wait_events", { after: cursor, wait_ms: 250 }, notesId);
      expect(out.result).toEqual({ events: [], next: cursor });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(240);
    });

    it("caps wait_ms at the run wait cap", async () => {
      const capped = await bootTestApp({ YAP_RUN_WAIT_CAP_MS: "150" }, await adapter.makeDb());
      try {
        const sys = apiClient(capped.baseUrl, TEST_SYSADMIN_KEY);
        const user = await sys.post("/v1/users", { name: "Cap" });
        const key = user.body.initialKey.key;
        const space = (await apiClient(capped.baseUrl, key).post("/v1/spaces", { name: "Cap" })).body.id;
        const mcp = await connectMcp(capped.baseUrl, key);
        const t0 = Date.now();
        const out = await mcp.call("call", { space_id: space, calls: [{ tool: "wait_events", params: { wait_ms: 60_000 } }] });
        expect(out.results[0].ok).toBe(true);
        expect(out.results[0].result.events).toEqual([]);
        expect(Date.now() - t0).toBeLessThan(5_000);
        await mcp.close();
      } finally {
        await capped.stop();
      }
    });

    it("returns at once when events are already waiting", async () => {
      const cursor = await head();
      const doc = await addDoc("already");
      const t0 = Date.now();
      const out = await events(aliceMcp, "wait_events", { after: cursor, wait_ms: 20_000 }, notesId);
      expect(out.result.events.map((e: ChangeEvent) => e.entityId)).toEqual([doc]);
      expect(Date.now() - t0).toBeLessThan(5_000);
    });

    it("wakes on a write made while it waits, and gives only matching events", async () => {
      const cursor = await head();
      const waiting = events(aliceMcp, "wait_events", { after: cursor, wait_ms: 20_000, kinds: ["item"] }, notesId);
      await new Promise((r) => setTimeout(r, 200));
      await addDoc("not wanted");
      const note = await addNote("wanted");
      const out = await waiting;
      expect(out.result.events.map((e: ChangeEvent) => [e.kind, e.entityId])).toEqual([["item", note]]);
      expect(out.result.next).toBeGreaterThanOrEqual(out.result.events[0].id);
    });

    it("without a cursor waits for the next change from now", async () => {
      await addDoc("older than the call");
      const waiting = events(aliceMcp, "wait_events", { wait_ms: 20_000 }, notesId);
      await new Promise((r) => setTimeout(r, 200));
      const doc = await addDoc("newer");
      expect((await waiting).result.events.map((e: ChangeEvent) => e.entityId)).toEqual([doc]);
    });

    it("sees an item's create, update and delete", async () => {
      const cursor = await head();
      const note = await addNote("lifecycle");
      await asAlice(() => itemsCore.updateItems(db, aliceId, notesId, [{ id: note, set: { title: "lifecycle 2" } }]));
      await asAlice(() => itemsCore.deleteItems(db, aliceId, notesId, [note]));
      const out = await events(aliceMcp, "wait_events", { after: cursor, entity: note, wait_ms: 1_000 }, notesId);
      expect(out.result.events.map((e: ChangeEvent) => [e.op, e.fields])).toEqual([
        ["create", null],
        ["update", ["title"]],
        ["delete", null],
      ]);
    });

    it("waits on a run and gets its succeeded status: one call per change", async () => {
      const svc = await servicesCore.createService(env(), aliceId, notesId, { name: "noop", driver: "events-mcp-noop", config: {} });
      const cursor = (await events(aliceMcp, "list_events", {}, notesId)).result.next as number;
      const started = await runService(env(), aliceId, notesId, { service: svc.id, action: "go", params: {}, source: "rest" });
      const statuses: string[] = [];
      let after = cursor;
      for (let guard = 0; guard < 10 && !["succeeded", "failed"].includes(statuses.at(-1) ?? ""); guard++) {
        const out = await events(aliceMcp, "wait_events", { after, kinds: ["run"], entity: started.id, wait_ms: 5_000 }, notesId);
        expect(out.ok).toBe(true);
        for (const e of out.result.events as ChangeEvent[]) statuses.push(e.status!);
        after = out.result.next;
      }
      expect(statuses.at(-1)).toBe("succeeded");
      expect(statuses).toEqual(["queued", "running", "succeeded"]);
    });

    it("a user who cannot run services gets no run events", async () => {
      const svc = await servicesCore.createService(env(), aliceId, notesId, { name: "noop2", driver: "events-mcp-noop", config: {} });
      const cursor = await head();
      const started = await runService(env(), aliceId, notesId, { service: svc.id, action: "go", params: {}, source: "rest" });
      await events(aliceMcp, "wait_events", { after: cursor, kinds: ["run"], entity: started.id, wait_ms: 5_000 }, notesId);
      const bob = await events(bobMcp, "list_events", { after: cursor, kinds: ["run"] }, notesId);
      expect(bob.result.events).toEqual([]);
    });
  });
});
