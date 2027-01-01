/**
 * MCP Events (src/mcp/events.ts): the three event types over events/poll and
 * events/stream. Covers filters live and in replay, cursors (null, paged,
 * pruned, ahead of the log, invalid, idle), access at subscribe and at every
 * delivery, credentials that end, names, limits and shutdown.
 */
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import * as docsCore from "../../src/core/bundleDocs.js";
import { DRIVER_API, type DriverDefinition } from "../../src/core/drivers/types.js";
import { FeedAccess } from "../../src/core/eventFeed.js";
import {
  announce,
  insertEvents,
  matchesFilter,
  newestEventId,
  oldestEventId,
  pruneEvents,
  readEvents,
  runWithOrigin,
  type Change,
  type EventFilter,
} from "../../src/core/events.js";
import * as itemsCore from "../../src/core/items.js";
import * as itemTypesCore from "../../src/core/itemTypes.js";
import { runService } from "../../src/core/runs.js";
import * as servicesCore from "../../src/core/services.js";
import { newId } from "../../src/core/util.js";
import type { Db } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectApp, tokenRequest } from "../helpers/oauth.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const MODERN = "2026-07-28";
const EXTENSION = "io.modelcontextprotocol/events";
const FORBIDDEN = "forbidden";

/** The code of each kind of Events error, as the SDK numbers them. */
async function codeOf(kind: "forbidden" | "invalidParams" | "resourceExhausted"): Promise<number> {
  const { EventsError } = await import("@modelcontextprotocol/server/ext/events");
  return new EventsError(kind, "").code;
}

function request(baseUrl: string, key: string, method: string, params: any, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      ...(params.name ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "wire", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
    ...(signal ? { signal } : {}),
  });
}

async function rpc(baseUrl: string, key: string, method: string, params: any = {}): Promise<{ status: number; result?: any; error?: any }> {
  const res = await request(baseUrl, key, method, params);
  const text = await res.text();
  const body = JSON.parse(/^data: (\{.*)$/m.exec(text)?.[1] ?? text);
  return { status: res.status, result: body.result, error: body.error };
}

const short = (method: string) => method.replace("notifications/events/", "");

/** Opens events/stream and collects its messages. */
async function openStream(baseUrl: string, key: string, params: any) {
  const abort = new AbortController();
  const res = await request(baseUrl, key, "events/stream", params, abort.signal);
  const messages: { type: string; params: any; error?: any }[] = [];
  let ended = false;
  const add = (json: string) => {
    const message = JSON.parse(json);
    messages.push({ type: message.method ? short(message.method) : message.error ? "refused" : "result", params: message.params, error: message.error });
  };
  const done = (async () => {
    try {
      if (!res.headers.get("content-type")?.includes("event-stream")) return add(await res.text());
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of res.body!) {
        buffer += decoder.decode(chunk, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) !== -1) {
          const data = /^data: (.*)$/m.exec(buffer.slice(0, cut))?.[1];
          buffer = buffer.slice(cut + 2);
          if (data) add(data);
        }
      }
    } catch {
      // aborted by the test
    } finally {
      ended = true;
    }
  })();
  const waitFor = async (what: string, pred: (m: (typeof messages)[number]) => boolean, ms = 5_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = messages.find(pred);
      if (hit) return hit;
      if (ended || Date.now() > deadline) throw new Error(`no ${what} (${ended ? "stream ended" : "timed out"}); got ${JSON.stringify(messages).slice(0, 2_000)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return {
    messages,
    events: () => messages.filter((m) => m.type === "event").map((m) => m.params),
    entities: () => messages.filter((m) => m.type === "event").map((m) => m.params.data.entityId),
    waitForType: (type: string, ms?: number) => waitFor(type, (m) => m.type === type, ms),
    waitForEntity: (entityId: string, ms?: number) => waitFor(`event for ${entityId}`, (m) => m.type === "event" && m.params.data.entityId === entityId, ms),
    get ended() {
      return ended;
    },
    done,
    close: async () => {
      abort.abort();
      await done;
    },
  };
}
type Stream = Awaited<ReturnType<typeof openStream>>;

const testDriver: DriverDefinition = {
  name: "events-test",
  api: DRIVER_API,
  description: "In-test driver that succeeds or fails.",
  egress: false,
  validateConfig(): void {},
  actions: {
    go: { description: "Succeeds.", params: [], timeoutMs: 5_000 },
    boom: { description: "Fails.", params: [], timeoutMs: 5_000 },
  },
  async run({ action }): Promise<unknown> {
    if (action === "boom") throw new Error("SECRET-ERROR");
    return { answer: "SECRET-RESULT" };
  },
};

describeEachAdapter("MCP Events", (adapter) => {
  let app: TestApp;
  let db: Db;
  let sysadmin: ApiClient;
  let alice: ApiClient;
  let aliceKey: string;
  let aliceId: string;
  let bobKey: string;
  let bobId: string;
  let spaceId: string;
  /** Alice's; Bob may edit docs here, and more while a test lets him. */
  let notesId: string;
  /** Alice's; Bob holds nothing here. */
  let otherId: string;
  let notesType: string;
  let todosType: string;
  let serviceId: string;
  const logged: string[] = [];

  const streams: Stream[] = [];
  const stream = async (key: string, name: string, args: any, more: any = {}) => {
    const s = await openStream(app.baseUrl, key, { name, arguments: args, ...more });
    streams.push(s);
    return s;
  };
  const poll = (key: string, name: string, args: any, more: any = {}) => rpc(app.baseUrl, key, "events/poll", { name, arguments: args, ...more });
  /** Polls until nothing more is waiting. */
  const pollAll = async (key: string, name: string, args: any, cursor: string, more: any = {}) => {
    const events: any[] = [];
    for (;;) {
      const { result, error } = await poll(key, name, args, { cursor, ...more });
      if (error) throw new Error(JSON.stringify(error));
      events.push(...result.events);
      cursor = result.cursor;
      if (!result.hasMore) return { events, cursor };
    }
  };

  const env = () => ({ db, blob: app.blob, config: app.config, registry: app.server.registry, logger: app.logger });
  const as = <T>(actorUserId: string | null, fn: () => Promise<T>) => runWithOrigin({ source: actorUserId ? "rest" : "system", actorUserId }, fn);
  const addItem = async (title: string, opts: { type?: string; bundleId?: string; by?: string | null } = {}) => {
    const { type = "Notes", bundleId = notesId, by = aliceId } = opts;
    return (await as(by, () => itemsCore.createItems(db, aliceId, bundleId, { itemType: type, items: [{ title }] })))[0]!.id;
  };
  const addDoc = async (name: string, bundleId = notesId) => (await as(aliceId, () => docsCore.createDoc(db, aliceId, bundleId, { name }))).id;
  const grant = async (bundleId: string, capabilities: string[]) => {
    const made = (await alice.post(`/v1/bundles/${bundleId}/grants`, { userId: bobId, capabilities, effect: "allow" })).body.data as { id: string }[];
    return async () => {
      for (const { id } of made) await alice.delete(`/v1/bundles/${bundleId}/grants/${id}`);
    };
  };
  const newBundle = async (name: string) => {
    const bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name })).body.id as string;
    await itemTypesCore.createItemType(db, aliceId, bundleId, { name: "Notes", properties: [{ name: "title", datatype: "text" }] });
    return bundleId;
  };
  const head = async () => String(await newestEventId(db));
  const slots = () => app.server.events.stats().connections;
  const until = async (what: string, pred: () => boolean | Promise<boolean>, ms = 5_000) => {
    for (const deadline = Date.now() + ms; !(await pred()); ) {
      if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  /** Writes events straight into the log. */
  const writeLog = async (count: number, change: () => Partial<Change> = () => ({})) => {
    for (let done = 0; done < count; done += 500) {
      const changes = Array.from({ length: Math.min(500, count - done) }, (): Change => ({
        kind: "doc", op: "update", entityId: newId(), bundleId: notesId, spaceId, fields: ["content"], ...change(),
      }));
      announce(db, await db.transaction(function* (tx) {
        return yield* insertEvents(db, tx, changes, { source: "system", actorUserId: null });
      }));
    }
  };

  beforeAll(async () => {
    const sink = { debug() {}, info() {}, log() {}, warn() {}, error: (...args: unknown[]) => void logged.push(args.join(" ")) };
    app = await bootTestApp({}, await adapter.makeDb(), createLogger(sink));
    db = app.db;
    app.server.registry.register(testDriver);
    sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    [aliceKey, aliceId] = [a.body.initialKey.key, a.body.user.id];
    const b = await sysadmin.post("/v1/users", { name: "Bob" });
    [bobKey, bobId] = [b.body.initialKey.key, b.body.user.id];
    alice = apiClient(app.baseUrl, aliceKey);
    spaceId = (await alice.post("/v1/spaces", { name: "Events" })).body.id;
    notesId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "notes" })).body.id;
    otherId = await newBundle("other");
    const type = (name: string) =>
      itemTypesCore.createItemType(db, aliceId, notesId, { name, properties: [{ name: "title", datatype: "text" }] });
    notesType = (await type("Notes")).id;
    todosType = (await type("Todos")).id;
    serviceId = (await servicesCore.createService(env(), aliceId, notesId, { name: "robot", driver: "events-test", config: {} })).id;
    await grant(notesId, ["edit_docs"]);
  });

  afterEach(async () => {
    for (const s of streams.splice(0)) await s.close();
    await until("slots given back", () => slots() === 0);
    app.server.events.options.recheckMs = 60_000;
  });
  afterAll(() => app.stop());

  describe("events/list", () => {
    it("shows the three types with their schemas, both ways of delivery and what exclude_own hides", async () => {
      const { events } = (await rpc(app.baseUrl, aliceKey, "events/list")).result;
      expect(events.map((e: any) => [e.name, e.delivery])).toEqual([
        ["yap.run.finished", ["poll", "push"]],
        ["yap.item.changed", ["poll", "push"]],
        ["yap.change", ["poll", "push"]],
      ]);
      expect(events.map((e: any) => Object.keys(e.inputSchema.properties))).toEqual([
        ["spaces", "bundles", "run"],
        ["spaces", "bundles", "item_types", "ops", "item", "exclude_own"],
        ["spaces", "bundles", "kinds", "entity", "exclude_own"],
      ]);
      for (const e of events) {
        expect(Object.keys(e.payloadSchema.properties)).toEqual(expect.arrayContaining(["entityId", "bundleName", "itemTypeName", "serviceName", "action"]));
      }
      expect(events[1].inputSchema.properties.exclude_own.description).toContain("other agents");
      expect(events[1].description).toContain("no event per item");
    });

    it("is advertised on 2026-07-28 and not on older revisions", async () => {
      const discovered = await rpc(app.baseUrl, aliceKey, "server/discover");
      expect(discovered.result.capabilities.extensions).toEqual({ [EXTENSION]: {} });
      const older = async (method: string, params: any) => {
        const res = await fetch(`${app.baseUrl}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${aliceKey}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const text = await res.text();
        return JSON.parse(/^data: (\{.*)$/m.exec(text)?.[1] ?? text);
      };
      const init = await older("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } });
      expect(init.result.capabilities.extensions).toBeUndefined();
      expect((await older("events/list", {})).error.code).toBe(-32601);
    });
  });

  describe("arguments", () => {
    it("refuses no target, too many, unknown arguments and ids that are not ids", async () => {
      const code = await codeOf("invalidParams");
      const many = Array.from({ length: 60 }, () => newId());
      for (const args of [{}, { spaces: many, bundles: many }, { bundles: [notesId], kind: "doc" }, { bundles: [notesId], entity: "robot" }, { bundles: [notesId], kinds: ["grant"] }]) {
        expect((await poll(aliceKey, "yap.change", args)).error?.code, JSON.stringify(args)).toBe(code);
      }
      expect((await poll(aliceKey, "yap.run.finished", { bundles: [notesId], exclude_own: true })).error.code).toBe(code);
      expect((await poll(aliceKey, "yap.item.changed", { bundles: [notesId], item_types: ["Notes"] })).error.code).toBe(code);
    });
  });

  describe("poll", () => {
    it("starts from now without a cursor, then pages through what follows", async () => {
      await addDoc("before");
      const args = { bundles: [notesId] };
      const first = (await poll(aliceKey, "yap.change", args)).result;
      expect(first).toMatchObject({ events: [], cursor: await head(), truncated: false, hasMore: false, nextPollMs: 5_000 });
      const docs = [await addDoc("p1"), await addDoc("p2"), await addDoc("p3")];
      const page = (await poll(aliceKey, "yap.change", args, { cursor: first.cursor, maxEvents: 2 })).result;
      expect(page.events.map((e: any) => e.data.entityId)).toEqual(docs.slice(0, 2));
      expect(page.hasMore).toBe(true);
      const rest = (await poll(aliceKey, "yap.change", args, { cursor: page.cursor, maxEvents: 2 })).result;
      expect(rest.events.map((e: any) => e.data.entityId)).toEqual(docs.slice(2));
      expect(rest).toMatchObject({ hasMore: false, truncated: false });
    });

    it("moves the cursor past what it does not send", async () => {
      const cursor = await head();
      await addDoc("elsewhere", otherId);
      const { result } = await poll(aliceKey, "yap.change", { bundles: [notesId] }, { cursor });
      expect(result).toMatchObject({ events: [], cursor: await head() });
      expect(result.cursor).not.toBe(cursor);
    });

    it("reports a pruned cursor and one ahead of the log as truncated, and goes on from the oldest event", async () => {
      const cursor = await head();
      await addDoc("t1");
      await addDoc("t2");
      const last = await addDoc("t3");
      await pruneEvents(db, 1, { nowMs: Date.now() + 2 * 86_400_000 });
      for (const lost of [cursor, String(Number(await head()) + 1_000)]) {
        const { result } = await poll(aliceKey, "yap.change", { bundles: [notesId] }, { cursor: lost });
        expect(result.truncated).toBe(true);
        expect(result.events.map((e: any) => e.data.entityId)).toEqual([last]);
        expect(result.cursor).toBe(await head());
      }
      const kept = await poll(aliceKey, "yap.change", { bundles: [notesId] }, { cursor: String((await oldestEventId(db))! - 1) });
      expect(kept.result.truncated).toBe(false);
    });

    it("refuses a cursor it cannot have given out", async () => {
      const { error } = await poll(aliceKey, "yap.change", { bundles: [notesId] }, { cursor: "e1.5" });
      expect(error.code).toBe(await codeOf("invalidParams"));
      expect(error.message).toContain("cursor");
    });
  });

  describe("push", () => {
    it("is active at once and brings a change within about a second, with names", async () => {
      const s = await stream(aliceKey, "yap.item.changed", { bundles: [notesId] });
      expect((await s.waitForType("active", 900)).params).toMatchObject({ cursor: await head(), truncated: false });
      const id = await addItem("SECRET-VALUE");
      const { params } = await s.waitForEntity(id, 2_000);
      const [logRow] = await readEvents(db, { after: Number(params.cursor) - 1, limit: 1 });
      expect(params.data).toEqual({ ...logRow, bundleName: "notes", itemTypeName: "Notes", serviceName: null, action: null });
      expect(params.timestamp).toBe(logRow!.at);
      expect(JSON.stringify(s.messages)).not.toContain("SECRET");
    });

    it("resumes from its cursor without gaps, and delivers far more than one page", async () => {
      const first = await stream(aliceKey, "yap.change", { bundles: [notesId], kinds: ["doc"] });
      await first.waitForType("active");
      const a = await addDoc("resume");
      const { cursor } = (await first.waitForEntity(a)).params;
      await first.close();
      await writeLog(1_250);
      const second = await stream(aliceKey, "yap.change", { bundles: [notesId], kinds: ["doc"] }, { cursor });
      await second.waitForType("active");
      // Queued live behind the replay: more than a page of these too.
      await writeLog(250);
      const last = await addDoc("resume last");
      await second.waitForEntity(last, 15_000);
      const expected: string[] = [];
      for (let after = Number(cursor); ; ) {
        const page = await readEvents(db, { after, limit: 1_000, filter: { bundleIds: [notesId], kinds: ["doc"] } });
        expected.push(...page.map((e) => e.entityId));
        if (page.length < 1_000) break;
        after = page.at(-1)!.id;
      }
      expect(expected.length).toBe(1_501);
      expect(second.entities()).toEqual(expected);
    });

    it("moves an idle stream's cursor forward in its heartbeat", async () => {
      const s = await stream(aliceKey, "yap.item.changed", { bundles: [notesId] }, { heartbeatMs: 5_000 });
      const active = await s.waitForType("active");
      await addDoc("not an item");
      const beat = await s.waitForType("heartbeat", 8_000);
      expect(beat.params.cursor).toBe(await head());
      expect(beat.params.cursor).not.toBe(active.params.cursor);
      expect(s.events()).toEqual([]);
    });

    it("says truncated for a pruned cursor and sends what is left", async () => {
      const cursor = await head();
      await addDoc("s1");
      await addDoc("s2");
      const last = await addDoc("s3");
      await pruneEvents(db, 1, { nowMs: Date.now() + 2 * 86_400_000 });
      const s = await stream(aliceKey, "yap.change", { bundles: [notesId] }, { cursor });
      expect((await s.waitForType("active")).params.truncated).toBe(true);
      await s.waitForEntity(last);
      expect(s.entities()).toEqual([last]);
    });

    it("goes on where it was when the client falls a full queue behind", async () => {
      const { options } = app.server.events;
      const { queueLimit } = options;
      options.queueLimit = 50;
      try {
        const s = await stream(aliceKey, "yap.change", { bundles: [notesId], kinds: ["doc"] });
        await s.waitForType("active");
        const after = Number(await head());
        await writeLog(300);
        const last = await addDoc("after the flood");
        await s.waitForEntity(last, 10_000);
        const all = await readEvents(db, { after, limit: 1_000, filter: { bundleIds: [notesId], kinds: ["doc"] } });
        expect(s.entities()).toEqual(all.map((e) => e.entityId));
      } finally {
        options.queueLimit = queueLimit;
      }
    });

    it("loses nothing when the queue fills while a replay is being read", async () => {
      const hub = app.server.events;
      const { queueLimit } = hub.options;
      const cursor = await head();
      await writeLog(5);
      hub.options.queueLimit = 2;
      const allows = FeedAccess.prototype.allows;
      let calls = 0;
      const spy = vi.spyOn(FeedAccess.prototype, "allows").mockImplementation(async function (this: FeedAccess, event) {
        if (++calls === 3) {
          await writeLog(5);
          const newest = await newestEventId(db);
          await until("the hub to read the burst", () => hub.head >= newest);
        }
        return allows.call(this, event);
      });
      try {
        const s = await stream(aliceKey, "yap.change", { bundles: [notesId] }, { cursor });
        await until("all ten", () => s.events().length >= 10);
        const all = await readEvents(db, { after: Number(cursor), filter: { bundleIds: [notesId] } });
        expect(s.entities()).toEqual(all.map((e) => e.entityId));
      } finally {
        spy.mockRestore();
        hub.options.queueLimit = queueLimit;
      }
    });
  });

  describe("filters", () => {
    it("matchesFilter answers as readEvents does, null actors included", async () => {
      const after = Number(await head());
      const mine = await addItem("mine");
      await addItem("bob's", { type: "Todos", by: bobId });
      await addItem("the system's", { by: null });
      await as(aliceId, () => itemsCore.deleteItems(db, aliceId, notesId, [mine]));
      await addDoc("elsewhere again", otherId);
      await writeLog(1, () => ({ kind: "run", op: "status", status: "failed", fields: undefined }));
      const all = await readEvents(db, { after });
      expect(all).toHaveLength(6);
      const filters: EventFilter[] = [
        {},
        { spaceIds: [spaceId] },
        { spaceIds: [], bundleIds: [notesId] },
        { spaceIds: [], bundleIds: [] },
        { notActorUserId: aliceId },
        { notActorUserId: bobId, kinds: ["item"] },
        { itemTypeIds: [todosType] },
        { itemTypeIds: [] },
        { ops: ["delete", "status"] },
        { ops: [] },
        { kinds: [] },
        { statuses: ["succeeded", "failed"] },
        { statuses: ["succeeded"] },
        { entityId: mine, ops: ["create"] },
      ];
      for (const filter of filters) {
        const replayed = (await readEvents(db, { after, filter })).map((e) => e.id);
        expect(all.filter((e) => matchesFilter(e, filter)).map((e) => e.id), JSON.stringify(filter)).toEqual(replayed);
      }
      const notMine = (await readEvents(db, { after, filter: { notActorUserId: aliceId } })).map((e) => e.actorUserId);
      expect(notMine).toEqual([bobId, null, null]);
    });

    it("gives the same events live and in replay for every argument", async () => {
      const cursor = await head();
      const watched = await addItem("watched");
      const cases: [string, any, (ids: Record<string, string>) => string[]][] = [
        ["yap.item.changed", {}, (i) => [i.watched!, i.mine!, i.todo!, i.system!, i.watched!, i.mine!]],
        ["yap.item.changed", { exclude_own: true }, (i) => [i.todo!, i.system!]],
        ["yap.item.changed", { item_types: [todosType] }, (i) => [i.todo!]],
        ["yap.item.changed", { ops: ["update"] }, (i) => [i.watched!]],
        ["yap.item.changed", { ops: ["delete"] }, (i) => [i.mine!]],
        ["yap.item.changed", { item: watched }, (i) => [i.watched!, i.watched!]],
        ["yap.change", { kinds: ["doc"] }, (i) => [i.doc!]],
        ["yap.change", { exclude_own: true }, (i) => [i.todo!, i.system!]],
      ];
      const open: Stream[] = [];
      for (const [name, args] of cases) {
        const s = await stream(aliceKey, name, { bundles: [notesId], ...args }, { cursor });
        await s.waitForType("active");
        open.push(s);
      }
      const ids: Record<string, string> = { watched };
      ids.mine = await addItem("mine");
      ids.todo = await addItem("bob's", { type: "Todos", by: bobId });
      ids.system = await addItem("the system's", { by: null });
      await as(aliceId, () => itemsCore.updateItems(db, aliceId, notesId, [{ id: watched, set: { title: "again" } }]));
      ids.doc = await addDoc("a doc");
      await as(aliceId, () => itemsCore.deleteItems(db, aliceId, notesId, [ids.mine!]));
      for (const [i, [name, args, expected]] of cases.entries()) {
        const what = `${name} ${JSON.stringify(args)}`;
        await until(`${what} live`, () => open[i]!.events().length >= expected(ids).length);
        const replayed = await pollAll(aliceKey, name, { bundles: [notesId], ...args }, cursor);
        expect(replayed.events.map((e) => e.data.entityId), what).toEqual(expected(ids));
        expect(open[i]!.events().map((e) => e.data), what).toEqual(replayed.events.map((e) => e.data));
      }
    });

    it("tells of finished runs only, with the service and action, and never the result or the error", async () => {
      const cursor = await head();
      const s = await stream(aliceKey, "yap.run.finished", { spaces: [spaceId] });
      await s.waitForType("active");
      const start = (action: string) => as(aliceId, () => runService(env(), aliceId, notesId, { service: serviceId, action, params: {}, source: "rest" }));
      const good = (await start("go")).id;
      await s.waitForEntity(good);
      const bad = (await start("boom")).id;
      await s.waitForEntity(bad);
      const said = s.events().map(({ data }) => [data.entityId, data.op, data.status, data.serviceName, data.action, data.bundleName, data.actorUserId]);
      expect(said).toEqual([
        [good, "status", "succeeded", "robot", "go", "notes", aliceId],
        [bad, "status", "failed", "robot", "boom", "notes", aliceId],
      ]);
      const one = await pollAll(aliceKey, "yap.run.finished", { bundles: [notesId], run: bad }, cursor);
      expect(one.events.map((e) => e.data.entityId)).toEqual([bad]);
      expect(JSON.stringify([s.messages, one])).not.toContain("SECRET");
    });

    it("names a service and an item-type in their own events, and gives null for what is gone", async () => {
      const cursor = await head();
      await as(aliceId, () => servicesCore.updateService(env(), aliceId, serviceId, { description: "Changed." }));
      const type = await as(aliceId, () => itemTypesCore.createItemType(db, aliceId, notesId, { name: "Brief", properties: [{ name: "title", datatype: "text" }] }));
      const item = await addItem("short-lived", { type: "Brief" });
      const args = { bundles: [notesId], kinds: ["service", "item_type", "item"] };
      const named = (await pollAll(aliceKey, "yap.change", args, cursor)).events.map((e) => e.data);
      expect(named.find((e) => e.entityId === serviceId).serviceName).toBe("robot");
      expect(named.find((e) => e.entityId === type.id).itemTypeName).toBe("Brief");
      expect(named.find((e) => e.entityId === item).itemTypeName).toBe("Brief");
      await as(aliceId, () => itemTypesCore.deleteItemType(db, aliceId, type.id));
      const after = (await pollAll(aliceKey, "yap.change", args, cursor)).events.map((e) => e.data);
      expect(after.find((e) => e.entityId === item)).toMatchObject({ itemTypeId: type.id, itemTypeName: null, bundleName: "notes" });
    });
  });

  describe("access", () => {
    it("answers forbidden alike for a target that is missing and one the caller cannot read", async () => {
      const code = await codeOf(FORBIDDEN);
      for (const more of [{}, { cursor: await head() }]) {
        const said = [];
        for (const bundle of [otherId, newId()]) {
          const polled = await poll(bobKey, "yap.change", { bundles: [notesId, bundle] }, more);
          const s = await stream(bobKey, "yap.change", { bundles: [notesId, bundle] }, more);
          const refused = await s.waitForType("refused");
          expect([polled.error.code, refused.error.code]).toEqual([code, code]);
          expect(refused.error.message).toBe(polled.error.message);
          said.push(polled.error.message.replaceAll(bundle, "<id>"));
        }
        expect(said[0]).toBe(said[1]);
      }
      const spaces = [];
      for (const space of [(await alice.post("/v1/spaces", { name: "Private" })).body.id, newId()]) {
        spaces.push((await poll(bobKey, "yap.change", { spaces: [space] })).error.message.replaceAll(space, "<id>"));
      }
      expect(spaces[0]).toBe(spaces[1]);
    });

    it("answers forbidden for a type the caller has the rights for on none of the targets", async () => {
      const code = await codeOf(FORBIDDEN);
      expect((await poll(bobKey, "yap.item.changed", { bundles: [notesId] })).error.code).toBe(code);
      expect((await poll(bobKey, "yap.run.finished", { spaces: [spaceId] })).error.code).toBe(code);
      expect((await poll(bobKey, "yap.change", { bundles: [notesId], kinds: ["item"] })).error.code).toBe(code);
      expect((await poll(bobKey, "yap.change", { bundles: [notesId] })).result.events).toEqual([]);
    });

    it("shows a caller what GET /v1/events shows them", async () => {
      const cursor = await head();
      await addItem("hidden from bob");
      await addDoc("shown to bob");
      await addDoc("in a bundle bob cannot see", otherId);
      await writeLog(1, () => ({ kind: "run", op: "status", status: "succeeded", fields: undefined }));
      const reader = await connectApp(app.baseUrl, aliceKey, "reader");
      for (const key of [aliceKey, bobKey, reader.access_token]) {
        const res = await fetch(`${app.baseUrl}/v1/events?space=${spaceId}&after=${cursor}`, { headers: { authorization: `Bearer ${key}` } });
        const overRest = ((await res.json()) as any).events;
        const overMcp = (await pollAll(key, "yap.change", { spaces: [spaceId] }, cursor)).events;
        expect(overRest.length).toBeGreaterThan(0);
        expect(overMcp.map((e) => e.data.id)).toEqual(overRest.map((e: any) => e.id));
      }
    });

    it("narrows a scoped key to its role", async () => {
      const made = await alice.post("/v1/keys", { name: "narrow", scope: { role: "reader" } });
      const key = made.body.key as string;
      expect(key, JSON.stringify(made.body)).toBeTruthy();
      expect((await poll(key, "yap.run.finished", { bundles: [notesId] })).error?.code).toBe(await codeOf(FORBIDDEN));
      expect((await poll(aliceKey, "yap.run.finished", { bundles: [notesId] })).result.events).toEqual([]);
      const s = await stream(key, "yap.change", { bundles: [notesId] });
      await s.waitForType("active");
      const started = await as(aliceId, () => runService(env(), aliceId, notesId, { service: serviceId, action: "go", params: {}, source: "rest" }));
      await until("the run to finish", async () => (await readEvents(db, { after: 0, limit: 1_000, filter: { entityId: started.id, statuses: ["succeeded"] } })).length > 0);
      const doc = await addDoc("after the run");
      await s.waitForEntity(doc);
      expect(s.entities()).toEqual([doc]);
    });

    it("goes on with the targets that are left, and ends when none is", async () => {
      const second = await newBundle("second");
      const takeNotes = await grant(notesId, ["read_items"]);
      const takeSecond = await grant(second, ["read_items"]);
      const args = { bundles: [notesId, second] };
      const s = await stream(bobKey, "yap.item.changed", args);
      await s.waitForType("active");
      let { cursor } = (await poll(bobKey, "yap.item.changed", args)).result;

      await takeSecond();
      const unseen = await addItem("unseen", { bundleId: second });
      const seen = await addItem("seen");
      await s.waitForEntity(seen);
      const page = (await poll(bobKey, "yap.item.changed", args, { cursor })).result;
      expect(page.events.map((e: any) => e.data.entityId)).toEqual([seen]);
      expect(s.entities()).not.toContain(unseen);
      cursor = page.cursor;

      await takeNotes();
      await addItem("unseen too");
      const ended = await s.waitForType("terminated");
      expect(ended.params.error.code).toBe(await codeOf(FORBIDDEN));
      expect(s.entities()).toEqual([seen]);
      const { error, result } = await poll(bobKey, "yap.item.changed", args, { cursor });
      expect(error?.code, JSON.stringify(result)).toBe(await codeOf(FORBIDDEN));
    });

    it.each(["bundle", "space"])("sends a deleted %s's own delete event, then ends", async (kind) => {
      const space = (await alice.post("/v1/spaces", { name: "Doomed" })).body.id;
      const bundle = (await alice.post(`/v1/spaces/${space}/bundles`, { name: "doomed" })).body.id;
      const [args, target, path] = kind === "bundle"
        ? [{ bundles: [bundle] }, bundle, `/v1/bundles/${bundle}`]
        : [{ spaces: [space] }, space, `/v1/spaces/${space}`];
      const s = await stream(aliceKey, "yap.change", args);
      await s.waitForType("active");
      const items = await stream(aliceKey, "yap.item.changed", args);
      await items.waitForType("active");
      const { cursor } = (await poll(aliceKey, "yap.change", args)).result;
      expect((await alice.delete(path)).status).toBeLessThan(300);

      await s.waitForType("terminated");
      await items.waitForType("terminated");
      expect(s.events().map((e) => [e.data.kind, e.data.op, e.data.entityId, e.data.bundleName])).toEqual([[kind, "delete", target, null]]);
      expect(items.events()).toEqual([]);
      const page = (await poll(aliceKey, "yap.change", args, { cursor })).result;
      expect(page.events.map((e: any) => [e.data.kind, e.data.op, e.data.entityId])).toEqual([[kind, "delete", target]]);
      expect((await poll(aliceKey, "yap.change", args, { cursor: page.cursor })).error.code).toBe(await codeOf(FORBIDDEN));
    });

    it("brings events of a bundle made later in a followed space", async () => {
      const s = await stream(aliceKey, "yap.item.changed", { spaces: [spaceId] });
      await s.waitForType("active");
      const bundleId = await newBundle("later");
      const id = await addItem("in the new bundle", { bundleId });
      expect((await s.waitForEntity(id)).params.data.bundleName).toBe("later");
    });

    it("ends the subscription when the credential is revoked: a key, and a disconnected app", async () => {
      app.server.events.options.recheckMs = 0;
      const made = (await alice.post("/v1/keys", { name: "short" })).body;
      const connected = await connectApp(app.baseUrl, aliceKey);
      const viaKey = await stream(made.key, "yap.change", { bundles: [notesId] });
      const viaApp = await stream(connected.access_token, "yap.change", { bundles: [notesId] });
      await viaKey.waitForType("active");
      await viaApp.waitForType("active");
      const keyId = (await alice.get("/v1/keys")).body.data.find((k: any) => k.name === "short").id;
      expect((await alice.delete(`/v1/keys/${keyId}`)).status).toBeLessThan(300);
      const grants = (await alice.get("/v1/oauth/grants")).body.data;
      for (const g of grants.filter((g: any) => g.client.id === connected.clientId)) await alice.delete(`/v1/oauth/grants/${g.id}`);
      for (const s of [viaKey, viaApp]) {
        const { params } = await s.waitForType("terminated");
        expect(params.error).toMatchObject({ code: await codeOf(FORBIDDEN), message: expect.stringContaining("revoked") });
        await s.done;
      }
    });

    it("closes the stream when the token expires, also after a refresh swept it away, and the client resumes", async () => {
      app.server.events.options.recheckMs = 0;
      const { hashKey } = await import("../../src/crypto.js");
      const { oauthTokens } = db.tables;
      let { access_token, refresh_token, clientId } = await connectApp(app.baseUrl, aliceKey);
      for (const swept of [false, true]) {
        const s = await stream(access_token, "yap.change", { bundles: [notesId] });
        const { cursor } = (await s.waitForType("active")).params;
        const expire = () =>
          db.client.update(oauthTokens).set({ expiresAt: new Date(Date.now() - 1_000).toISOString() }).where(eq(oauthTokens.tokenHash, hashKey(access_token)));
        const refresh = () => tokenRequest(app.baseUrl, { grant_type: "refresh_token", refresh_token, client_id: clientId });
        await expire();
        let fresh = swept ? await refresh() : undefined;
        await s.done;
        expect(s.messages.map((m) => m.type)).toEqual(["active"]);
        const missed = await addDoc(`missed ${swept}`);
        expect((await poll(access_token, "yap.change", { bundles: [notesId] }).catch(() => ({ status: 401 }))).status).toBe(401);
        fresh ??= await refresh();
        ({ access_token, refresh_token } = fresh.body);
        const again = await stream(access_token, "yap.change", { bundles: [notesId] }, { cursor });
        await again.waitForEntity(missed);
      }
    });
  });

  describe("limits and failures", () => {
    it("shares the feed's limits, and gives a slot back after a refusal and a disconnect", async () => {
      const { options } = app.server.events;
      const { maxPerUser } = options;
      options.maxPerUser = 1;
      try {
        const refused = await stream(bobKey, "yap.change", { bundles: [otherId] });
        await refused.waitForType("refused");
        await until("the slot back after a refusal", () => slots() === 0);

        const s = await stream(aliceKey, "yap.change", { bundles: [notesId] });
        await s.waitForType("active");
        expect(slots()).toBe(1);
        const second = await stream(aliceKey, "yap.change", { bundles: [notesId] });
        expect((await second.waitForType("refused")).error.code).toBe(await codeOf("resourceExhausted"));
        const overRest = await fetch(`${app.baseUrl}/v1/events?bundle=${notesId}`, { headers: { authorization: `Bearer ${aliceKey}` } });
        expect(overRest.status).toBe(429);
        await s.close();
        await until("the slot back after a disconnect", () => slots() === 0);
        expect((await poll(aliceKey, "yap.change", { bundles: [notesId] })).error).toBeUndefined();
      } finally {
        options.maxPerUser = maxPerUser;
      }
    });

    it("caps the subscriptions one user polls for, whatever credentials they use", async () => {
      const user = (await sysadmin.post("/v1/users", { name: "Greedy" })).body.initialKey.key;
      const scoped = (await apiClient(app.baseUrl, user).post("/v1/keys", { name: "r", scope: { role: "reader" } })).body.key;
      const refusals = [];
      for (let i = 0; i < 101; i++) refusals.push((await poll(i % 2 ? user : scoped, "yap.change", { bundles: [newId()] })).error.code);
      expect(new Set(refusals.slice(0, 100))).toEqual(new Set([await codeOf(FORBIDDEN)]));
      expect(refusals[100]).toBe(await codeOf("resourceExhausted"));
      expect((await poll(bobKey, "yap.change", { bundles: [notesId] })).error).toBeUndefined();
    });

    it("hides a storage error, logs it, and delivers what it had taken once storage is back", async () => {
      const s = await stream(aliceKey, "yap.item.changed", { bundles: [notesId] });
      const { cursor } = (await s.waitForType("active")).params;
      logged.length = 0;
      // Read when names are looked up, after the events were taken from the queue.
      const { itemTypes } = db.tables;
      const tables = db.tables as any;
      Object.defineProperty(tables, "itemTypes", { configurable: true, get: () => { throw new Error("no such table: secret_things"); } });
      let id: string;
      try {
        await writeLog(1, () => ({ kind: "item", op: "create", itemTypeId: notesType, fields: undefined }));
        id = (await readEvents(db, { after: Number(cursor), limit: 1 }))[0]!.entityId;
        const failed = await s.waitForType("error");
        expect(failed.params.error).toEqual({ code: -32603, message: "internal error" });
        expect((await poll(aliceKey, "yap.item.changed", { bundles: [notesId] }, { cursor })).error).toEqual({ code: -32603, message: "internal error" });
      } finally {
        Object.defineProperty(tables, "itemTypes", { configurable: true, enumerable: true, writable: true, value: itemTypes });
      }
      await s.waitForEntity(id);
      expect(s.entities()).toEqual([id]);
      expect(logged.join("\n")).toContain("secret_things");
      expect(JSON.stringify(s.messages)).not.toContain("secret_things");
    });

    it("shuts down with streams open, ending each without ending its subscription", async () => {
      const second = await bootTestApp({}, undefined, app.logger);
      const key = (await apiClient(second.baseUrl, TEST_SYSADMIN_KEY).post("/v1/users", { name: "Ada" })).body.initialKey.key;
      const space = (await apiClient(second.baseUrl, key).post("/v1/spaces", { name: "S" })).body.id;
      const s = await openStream(second.baseUrl, key, { name: "yap.change", arguments: { spaces: [space] } });
      await s.waitForType("active");
      const started = Date.now();
      second.server.events.close();
      await s.done;
      // A client that comes straight back is told to try later, not that its subscription is over.
      for (const method of ["events/poll", "events/stream"]) {
        const { error } = await rpc(second.baseUrl, key, method, { name: "yap.change", arguments: { spaces: [space] } });
        expect(error).toEqual({ code: -32603, message: "the server is shutting down" });
      }
      await second.stop();
      // The client may hold its idle connection open for a few seconds.
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(s.messages.map((m) => m.type)).toEqual(["active"]);
    });
  });

  it("works with the SDK's own client, by push and by poll", async () => {
    for (const delivery of ["push", "poll"] as const) {
      const events = new EventsClientExtension();
      const client = new Client({ name: "agent", version: "1" }, { versionNegotiation: { mode: "auto" }, extensions: [events] });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${aliceKey}` } } }));
      try {
        expect(events.supported).toBe(true);
        const subscription = await events.subscribe<any>({ name: "yap.item.changed", arguments: { bundles: [notesId] }, delivery });
        const id = await addItem(`for ${delivery}`);
        for await (const event of subscription) {
          expect(event.data).toMatchObject({ entityId: id, op: "create", itemTypeName: "Notes" });
          break;
        }
      } finally {
        await client.close();
      }
    }
  });

  if (adapter.dialect === "pg") {
    it("stops when another process revokes the grant", async () => {
      const bundleId = await newBundle("far away");
      const made = (await alice.post(`/v1/bundles/${bundleId}/grants`, { userId: bobId, capabilities: ["read_items"], effect: "allow" })).body.data;
      const s = await stream(bobKey, "yap.item.changed", { bundles: [bundleId] });
      await s.waitForType("active");
      const { cursor } = (await poll(bobKey, "yap.item.changed", { bundles: [bundleId] })).result;
      const writer = join(ROOT, "tests/fixtures/events-feed/writer.ts");
      await run(join(ROOT, "node_modules/.bin/tsx"), [writer, process.env.YAP_TEST_PG_URL!, "revoke", aliceId, bundleId, made[0].id]);
      await s.waitForType("terminated");
      expect(s.events()).toEqual([]);
      expect((await poll(bobKey, "yap.item.changed", { bundles: [bundleId] }, { cursor })).error.code).toBe(await codeOf(FORBIDDEN));
    });
  }
});

describe("YAP_MCP_EVENTS", () => {
  it("false: the extension is neither offered nor served", async () => {
    const app = await bootTestApp({ YAP_MCP_EVENTS: "false" });
    try {
      const key = (await apiClient(app.baseUrl, TEST_SYSADMIN_KEY).post("/v1/users", { name: "Ada" })).body.initialKey.key;
      expect((await rpc(app.baseUrl, key, "server/discover")).result.capabilities.extensions).toBeUndefined();
      expect((await rpc(app.baseUrl, key, "events/list")).error.code).toBe(-32601);
    } finally {
      await app.stop();
    }
  });
});
