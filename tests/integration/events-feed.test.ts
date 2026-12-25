/**
 * The live event feed (GET /v1/events, core/eventFeed.ts): Server-Sent Events
 * and the long-poll fallback over the change log, filtered per caller.
 * Covers live delivery, resuming with Last-Event-ID, reset after pruning,
 * reauth when a credential stops working, per-caller permissions (kind
 * capabilities, scoped tokens, revoked grants), slow clients, connection
 * limits, shutdown, and, on Postgres, a second process writing and revoking.
 */
import { execFile } from "node:child_process";
import { connect, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as docsCore from "../../src/core/bundleDocs.js";
import { DRIVER_API, type DriverDefinition, type RunContext } from "../../src/core/drivers/types.js";
import { capabilitiesAllow } from "../../src/core/eventFeed.js";
import { insertEvents, pruneEvents, readEvents, runWithOrigin, type Change, type ChangeEvent } from "../../src/core/events.js";
import * as itemsCore from "../../src/core/items.js";
import * as itemTypesCore from "../../src/core/itemTypes.js";
import { getRun, runService } from "../../src/core/runs.js";
import * as servicesCore from "../../src/core/services.js";
import { newId } from "../../src/core/util.js";
import type { Db } from "../../src/db/index.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectApp } from "../helpers/oauth.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const WRITER = join(ROOT, "tests/fixtures/events-feed/writer.ts");

interface Frame {
  id?: string;
  event: string;
  data?: any;
}

/** A minimal SSE reader over fetch: collects frames until closed. */
async function openFeed(baseUrl: string, key: string, query: string, headers: Record<string, string> = {}) {
  const abort = new AbortController();
  const res = await fetch(`${baseUrl}/v1/events?${query}`, {
    headers: { authorization: `Bearer ${key}`, accept: "text/event-stream", ...headers },
    signal: abort.signal,
  });
  const frames: Frame[] = [];
  let ended = false;
  const done = (async () => {
    if (res.status !== 200 || !res.body) {
      ended = true;
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const frame: Frame = { event: "message" };
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) frame.event = "comment";
            else if (line.startsWith("id: ")) frame.id = line.slice(4);
            else if (line.startsWith("event: ")) frame.event = line.slice(7);
            else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
          }
          frames.push(frame);
        }
      }
    } catch {
      // aborted by the test
    } finally {
      ended = true;
    }
  })();
  const waitFor = async (pred: (f: Frame) => boolean, ms = 5_000): Promise<Frame> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = frames.find(pred);
      if (hit) return hit;
      if (ended) throw new Error(`stream ended without the frame; got ${JSON.stringify(frames.map((f) => f.event))}`);
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(frames.map((f) => [f.event, f.data?.kind, f.data?.entityId]))}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return {
    status: res.status,
    res,
    frames,
    changes: (): ChangeEvent[] => frames.filter((f) => f.event === "change").map((f) => f.data as ChangeEvent),
    waitFor,
    waitForChange: (entityId: string, ms?: number) => waitFor((f) => f.event === "change" && f.data.entityId === entityId, ms),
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
type Feed = Awaited<ReturnType<typeof openFeed>>;

/** Lets anything in flight land, then checks a feed got none of `entityIds`. */
async function expectNone(feed: Feed, entityIds: string[]): Promise<void> {
  await new Promise((r) => setTimeout(r, 150));
  expect(feed.changes().filter((e) => entityIds.includes(e.entityId))).toEqual([]);
}

/** Writes `count` doc events in `bundleId` straight into the log, 500 per transaction. */
async function writeDocEvents(db: Db, bundleId: string, spaceId: string, count: number): Promise<void> {
  const { announce } = await import("../../src/core/events.js");
  for (let done = 0; done < count; done += 500) {
    const changes: Change[] = Array.from({ length: Math.min(500, count - done) }, () => ({
      kind: "doc",
      op: "update",
      entityId: newId(),
      bundleId,
      spaceId,
      fields: ["content"],
    }));
    const ids = await db.transaction(function* (tx) {
      return yield* insertEvents(db, tx, changes, { source: "system", actorUserId: null });
    });
    announce(db, ids);
  }
}

const writerDriver: DriverDefinition = {
  name: "feed-noop",
  api: DRIVER_API,
  description: "In-test driver that does nothing.",
  egress: false,
  validateConfig(): void {},
  actions: { go: { description: "Does nothing.", params: [], timeoutMs: 5_000 } },
  async run(_ctx: RunContext): Promise<unknown> {
    return { ok: true };
  },
};

describe("capabilitiesAllow", () => {
  it("needs read_items for items, read_files for files, run_services for runs, and any capability for the rest", () => {
    const docsOnly = new Set(["edit_docs"]);
    expect(capabilitiesAllow("item", docsOnly)).toBe(false);
    expect(capabilitiesAllow("file", docsOnly)).toBe(false);
    expect(capabilitiesAllow("run", docsOnly)).toBe(false);
    for (const kind of ["doc", "artifact", "item_type", "service", "schedule", "bundle", "space"] as const) {
      expect(capabilitiesAllow(kind, docsOnly)).toBe(true);
      expect(capabilitiesAllow(kind, new Set())).toBe(false);
    }
    expect(capabilitiesAllow("item", new Set(["read_items"]))).toBe(true);
    expect(capabilitiesAllow("file", new Set(["read_files"]))).toBe(true);
    expect(capabilitiesAllow("run", new Set(["run_services"]))).toBe(true);
  });
});

describeEachAdapter("event feed", (adapter) => {
  let app: TestApp;
  let db: Db;
  let sysadmin: ApiClient;
  let alice: ApiClient;
  let aliceKey: string;
  let aliceId: string;
  let bobKey: string;
  let bobId: string;
  let spaceId: string;
  /** Alice's; Bob holds edit_docs here, and read_items while a test grants it. */
  let notesId: string;
  /** Alice's; Bob holds nothing here. */
  let otherId: string;

  const env = () => ({ db, blob: app.blob, config: app.config, registry: app.server.registry, logger: app.logger });
  const asAlice = <T>(fn: () => Promise<T>) => runWithOrigin({ source: "rest", actorUserId: aliceId }, fn);
  const addNote = async (title: string, bundleId = notesId) =>
    (await asAlice(() => itemsCore.createItems(db, aliceId, bundleId, { itemType: "Notes", items: [{ title }] })))[0]!.id;
  const addDoc = async (name: string, bundleId = notesId) => (await asAlice(() => docsCore.createDoc(db, aliceId, bundleId, { name }))).id;
  const grant = async (bundleId: string, userId: string, capabilities: string[]) =>
    (await alice.post(`/v1/bundles/${bundleId}/grants`, { userId, capabilities, effect: "allow" })).body.data as { id: string }[];
  const feeds: Feed[] = [];
  const feed = async (key: string, query: string, headers?: Record<string, string>) => {
    const f = await openFeed(app.baseUrl, key, query, headers);
    feeds.push(f);
    return f;
  };
  const longPoll = async (key: string, query: string) => {
    const res = await fetch(`${app.baseUrl}/v1/events?${query}`, { headers: { authorization: `Bearer ${key}`, accept: "application/json" } });
    return { status: res.status, body: (await res.json()) as any };
  };

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    db = app.db;
    app.server.registry.register(writerDriver);
    Object.assign(app.server.events.options, { recheckMs: 200, heartbeatMs: 200 });
    sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    aliceKey = a.body.initialKey.key;
    aliceId = a.body.user.id;
    const b = await sysadmin.post("/v1/users", { name: "Bob" });
    bobKey = b.body.initialKey.key;
    bobId = b.body.user.id;
    alice = apiClient(app.baseUrl, aliceKey);
    spaceId = (await alice.post("/v1/spaces", { name: "Feed" })).body.id;
    notesId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "notes" })).body.id;
    otherId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "other" })).body.id;
    for (const bundleId of [notesId, otherId]) {
      await itemTypesCore.createItemType(db, aliceId, bundleId, { name: "Notes", properties: [{ name: "title", datatype: "text", required: true }] });
    }
    await grant(notesId, bobId, ["edit_docs"]);
  });

  afterAll(async () => {
    for (const f of feeds) await f.close();
    await app.stop();
  });

  it("streams creates, updates, deletes and run status live, after a ready event carrying the head", async () => {
    const f = await feed(aliceKey, `bundle=${notesId}`);
    expect(f.status).toBe(200);
    expect(f.res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(f.res.headers.get("cache-control")).toBe("no-cache");
    expect(f.res.headers.get("x-accel-buffering")).toBe("no");
    const ready = await f.waitFor((fr) => fr.event === "ready");
    const head = (await readEvents(db, { after: 0, limit: 1000 })).at(-1)?.id ?? 0;
    expect(ready.data).toEqual({ cursor: head });
    expect(ready.id).toBe(String(head));

    const noteId = await addNote("live");
    const created = await f.waitForChange(noteId);
    expect(created.data).toMatchObject({ kind: "item", op: "create", bundleId: notesId, spaceId, source: "rest", actorUserId: aliceId });
    expect(created.id).toBe(String(created.data.id));
    expect(Object.keys(created.data).sort()).toEqual(
      ["id", "at", "spaceId", "bundleId", "kind", "op", "entityId", "itemTypeId", "fields", "status", "actorUserId", "source"].sort(),
    );

    await asAlice(() => itemsCore.updateItems(db, aliceId, notesId, [{ id: noteId, set: { title: "live 2" } }]));
    await f.waitFor((fr) => fr.event === "change" && fr.data.entityId === noteId && fr.data.op === "update");
    await asAlice(() => itemsCore.deleteItems(db, aliceId, notesId, [noteId]));
    await f.waitFor((fr) => fr.event === "change" && fr.data.entityId === noteId && fr.data.op === "delete");

    const svc = await servicesCore.createService(env(), aliceId, notesId, { name: "noop", driver: "feed-noop", config: {} });
    const started = await runService(env(), aliceId, notesId, { service: svc.id, action: "go", params: {}, source: "rest" });
    await f.waitFor((fr) => fr.event === "change" && fr.data.entityId === started.id && fr.data.status === "succeeded");
    expect((await getRun(env(), aliceId, started.id)).status).toBe("succeeded");
    const runStatuses = f.changes().filter((e) => e.entityId === started.id).map((e) => [e.op, e.status]);
    expect(runStatuses).toEqual([
      ["create", "queued"],
      ["status", "running"],
      ["status", "succeeded"],
    ]);

    // In id order, no repeats.
    const ids = f.changes().map((e) => e.id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    expect(new Set(ids).size).toBe(ids.length);
    await f.close();
  });

  it("resumes with Last-Event-ID (over ?after=) without gaps or duplicates, across replay pages, then goes live", async () => {
    const first = await feed(aliceKey, `bundle=${notesId}`);
    const a = await addDoc("resume-a");
    const seen = await first.waitForChange(a);
    await first.close();

    // Written while disconnected: more than one replay page.
    await writeDocEvents(db, notesId, spaceId, 1_200);
    const b = await addDoc("resume-b");
    const expected = (await readAll(db, Number(seen.id))).filter((e) => e.bundleId === notesId).map((e) => e.id);

    const again = await feed(aliceKey, `bundle=${notesId}&after=0`, { "last-event-id": seen.id! });
    await again.waitForChange(b, 10_000);
    const c = await addDoc("resume-c");
    await again.waitForChange(c);
    const got = again.changes().map((e) => e.id);
    expect(again.frames.some((fr) => fr.event === "ready")).toBe(false);
    expect(got.slice(0, expected.length)).toEqual(expected);
    expect(new Set(got).size).toBe(got.length);
    expect(got.at(-1)).toBeGreaterThan(expected.at(-1)!);
    await again.close();
  });

  it("filters by kinds", async () => {
    const f = await feed(aliceKey, `bundle=${notesId}&kinds=doc`);
    await f.waitFor((fr) => fr.event === "ready");
    const note = await addNote("not a doc");
    const doc = await addDoc("a doc");
    await f.waitForChange(doc);
    await expectNone(f, [note]);
    await f.close();
  });

  it("sends reset with the oldest kept id and closes when the cursor was pruned; long-poll says the same", async () => {
    const before = await addDoc("prune-a");
    const cursor = (await readAll(db, 0)).find((e) => e.entityId === before)!.id;
    await addDoc("prune-b");
    await addDoc("prune-c");
    // Everything but the newest event goes.
    await pruneEvents(db, 1, { nowMs: Date.now() + 2 * 86_400_000 });
    const oldest = (await readAll(db, 0))[0]!.id;
    expect(oldest).toBeGreaterThan(cursor + 1);

    const f = await feed(aliceKey, `bundle=${notesId}&after=${cursor}`);
    const reset = await f.waitFor((fr) => fr.event === "reset");
    expect(reset.data).toEqual({ oldestId: oldest, cursor: oldest - 1 });
    await f.done;
    expect(f.ended).toBe(true);
    expect(f.changes()).toEqual([]);

    const poll = await longPoll(aliceKey, `bundle=${notesId}&after=${cursor}`);
    expect(poll.body).toEqual({ events: [], next: null, reset: { oldestId: oldest, cursor: oldest - 1 } });

    // Reconnecting from where reset says misses nothing that is kept.
    const again = await feed(aliceKey, `bundle=${notesId}&after=${oldest - 1}`);
    await again.waitFor((fr) => fr.event === "change" && fr.data.id === oldest);
    await again.close();
  });

  it("sends a ping comment while idle", async () => {
    const f = await feed(aliceKey, `bundle=${notesId}`);
    await f.waitFor((fr) => fr.event === "comment", 2_000);
    await f.close();
  });

  describe("per caller", () => {
    it("without read_items on a bundle: none of its item events, but its doc events", async () => {
      const bob = await feed(bobKey, `bundle=${notesId}`);
      const mine = await feed(aliceKey, `bundle=${notesId}`);
      const bobReady = await bob.waitFor((fr) => fr.event === "ready");
      await mine.waitFor((fr) => fr.event === "ready");
      const note = await addNote("hidden from bob");
      const doc = await addDoc("bob may see");
      await bob.waitForChange(doc);
      await mine.waitForChange(note);
      await expectNone(bob, [note]);
      // The replay applies the same rule.
      const replay = await longPoll(bobKey, `bundle=${notesId}&after=${bobReady.id}`);
      expect(replay.body.events.map((e: ChangeEvent) => e.entityId)).toContain(doc);
      expect(replay.body.events.map((e: ChangeEvent) => e.entityId)).not.toContain(note);
      await bob.close();
      await mine.close();
    });

    it("a bundle the caller cannot read is a 404, as elsewhere in the API; so is an unknown one", async () => {
      const res = await fetch(`${app.baseUrl}/v1/events?bundle=${otherId}`, { headers: { authorization: `Bearer ${bobKey}`, accept: "text/event-stream" } });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).error.code).toBe("not_found");
      expect((await longPoll(bobKey, `bundle=${newId()}`)).status).toBe(404);
      expect((await longPoll(bobKey, `space=${newId()}`)).status).toBe(404);
    });

    it("a space the caller reaches through one bundle: only that bundle's events, and no space events", async () => {
      const bob = await feed(bobKey, `space=${spaceId}`);
      await bob.waitFor((fr) => fr.event === "ready");
      const hidden = await addDoc("in other", otherId);
      await alice.patch(`/v1/spaces/${spaceId}`, { description: "renamed" });
      const shown = await addDoc("in notes");
      await bob.waitForChange(shown);
      await expectNone(bob, [hidden, spaceId]);
      await bob.close();
    });

    it("a token limited to one bundle gets only that bundle, even asking for its space", async () => {
      const { access_token } = await connectApp(app.baseUrl, aliceKey, `role:member bundle:${notesId}`);
      expect((await longPoll(access_token, `bundle=${otherId}`)).status).toBe(404);
      const f = await feed(access_token, `space=${spaceId}`);
      await f.waitFor((fr) => fr.event === "ready");
      const hidden = await addNote("other", otherId);
      await alice.patch(`/v1/spaces/${spaceId}`, { description: "again" });
      const shown = await addNote("notes");
      await f.waitForChange(shown);
      await expectNone(f, [hidden, spaceId]);
      await f.close();
    });

    it("a read-only token sees items but not runs", async () => {
      const { access_token } = await connectApp(app.baseUrl, aliceKey, "role:read-only");
      const f = await feed(access_token, `bundle=${notesId}`);
      await f.waitFor((fr) => fr.event === "ready");
      const svc = await servicesCore.createService(env(), aliceId, notesId, { name: "noop-ro", driver: "feed-noop", config: {} });
      const started = await runService(env(), aliceId, notesId, { service: svc.id, action: "go", params: {}, source: "rest" });
      const note = await addNote("ro");
      await f.waitForChange(note);
      await expectNone(f, [started.id]);
      await f.close();
    });

    it("revoking a grant stops that capability's events at once", async () => {
      const [readGrant] = await grant(notesId, bobId, ["read_items"]);
      const bob = await feed(bobKey, `bundle=${notesId}`);
      await bob.waitFor((fr) => fr.event === "ready");
      const before = await addNote("before revoke");
      await bob.waitForChange(before);
      expect((await alice.delete(`/v1/bundles/${notesId}/grants/${readGrant!.id}`)).status).toBe(200);
      const after = await addNote("after revoke");
      const doc = await addDoc("still visible");
      await bob.waitForChange(doc);
      await expectNone(bob, [after]);
      await bob.close();
    });

    it("a newly created bundle in a followed space shows up for those who can read it", async () => {
      const f = await feed(aliceKey, `space=${spaceId}`);
      await f.waitFor((fr) => fr.event === "ready");
      const fresh = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "fresh" })).body.id as string;
      await f.waitFor((fr) => fr.event === "change" && fr.data.kind === "bundle" && fr.data.entityId === fresh);
      expect((await alice.delete(`/v1/bundles/${fresh}`)).status).toBe(200);
      await f.waitFor((fr) => fr.event === "change" && fr.data.kind === "bundle" && fr.data.op === "delete" && fr.data.entityId === fresh);
      await f.close();
    });
  });

  describe("credentials", () => {
    it("sends reauth and closes once the token is revoked", async () => {
      const { access_token } = await connectApp(app.baseUrl, aliceKey);
      const f = await feed(access_token, `bundle=${notesId}`);
      await f.waitFor((fr) => fr.event === "ready");
      const revoke = await fetch(`${app.baseUrl}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: access_token }) });
      expect(revoke.status).toBe(200);
      await f.waitFor((fr) => fr.event === "reauth", 3_000);
      await f.done;
      expect(f.ended).toBe(true);
    });

    it("sends reauth and closes once the token expires", async () => {
      const { access_token } = await connectApp(app.baseUrl, aliceKey);
      const f = await feed(access_token, `bundle=${notesId}`);
      await f.waitFor((fr) => fr.event === "ready");
      const { oauthTokens } = db.tables;
      await db.client.update(oauthTokens).set({ expiresAt: new Date(Date.now() - 1000).toISOString() }).where(eq(oauthTokens.kind, "access"));
      await f.waitFor((fr) => fr.event === "reauth", 3_000);
      await f.done;
    });

    it("refuses the sysadmin key and missing credentials", async () => {
      expect((await longPoll(TEST_SYSADMIN_KEY, `bundle=${notesId}`)).status).toBe(401);
      const res = await fetch(`${app.baseUrl}/v1/events?bundle=${notesId}`);
      expect(res.status).toBe(401);
    });
  });

  describe("long-poll", () => {
    it("without a cursor and without wait, answers at once with the head as next", async () => {
      const poll = await longPoll(aliceKey, `bundle=${notesId}`);
      expect(poll.status).toBe(200);
      expect(poll.body.events).toEqual([]);
      expect(poll.body.next).toBe((await readAll(db, 0)).at(-1)!.id);
    });

    it("returns as soon as an event arrives, and empty with the same cursor after the wait", async () => {
      const { next } = (await longPoll(aliceKey, `bundle=${notesId}`)).body;
      const started = Date.now();
      const pending = longPoll(aliceKey, `bundle=${notesId}&after=${next}&wait=5000`);
      await new Promise((r) => setTimeout(r, 200));
      const doc = await addDoc("long-polled");
      const got = await pending;
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(got.body.events.map((e: ChangeEvent) => e.entityId)).toEqual([doc]);
      expect(got.body.next).toBe(got.body.events[0].id);

      const quiet = await longPoll(aliceKey, `bundle=${notesId}&after=${got.body.next}&wait=300`);
      expect(quiet.body).toEqual({ events: [], next: got.body.next });
    });

    it("following next across many pages misses nothing and repeats nothing", async () => {
      const { next: start } = (await longPoll(aliceKey, `bundle=${notesId}`)).body;
      await writeDocEvents(db, notesId, spaceId, 2_500);
      const expected = (await readAll(db, start)).filter((e) => e.bundleId === notesId).map((e) => e.id);
      const got: number[] = [];
      for (let cursor = start, i = 0; i < 20; i++) {
        const poll = await longPoll(aliceKey, `bundle=${notesId}&after=${cursor}`);
        got.push(...poll.body.events.map((e: ChangeEvent) => e.id));
        if (poll.body.events.length === 0) break;
        cursor = poll.body.next;
      }
      expect(got).toEqual(expected);
    });

    it("moves next past events the caller may not see", async () => {
      const { next } = (await longPoll(bobKey, `bundle=${notesId}`)).body;
      await addNote("bob cannot see this");
      const poll = await longPoll(bobKey, `bundle=${notesId}&after=${next}`);
      expect(poll.body.events).toEqual([]);
      expect(poll.body.next).toBeGreaterThan(next);
    });

    it("rejects bad parameters", async () => {
      expect((await longPoll(aliceKey, "")).status).toBe(400);
      expect((await longPoll(aliceKey, `bundle=${notesId}&kinds=item,nope`)).status).toBe(400);
      expect((await longPoll(aliceKey, `bundle=${notesId}&after=-1`)).status).toBe(400);
      expect((await longPoll(aliceKey, `bundle=${notesId}&wait=soon`)).status).toBe(400);
    });
  });

  describe("limits", () => {
    it("refuses connections beyond the per-user and instance limits with 429, and counts them", async () => {
      const opts = app.server.events.options;
      const saved = { ...opts };
      try {
        Object.assign(opts, { maxPerUser: 2, maxConnections: 3 });
        const a1 = await feed(aliceKey, `bundle=${notesId}`);
        const a2 = await feed(aliceKey, `bundle=${notesId}`);
        await a1.waitFor((fr) => fr.event === "ready");
        await a2.waitFor((fr) => fr.event === "ready");
        expect(app.server.events.stats()).toEqual({ connections: 2, users: 1 });
        const a3 = await feed(aliceKey, `bundle=${notesId}`);
        expect(a3.status).toBe(429);
        const b1 = await feed(bobKey, `bundle=${notesId}`);
        expect(b1.status).toBe(200);
        const b2 = await feed(bobKey, `bundle=${notesId}`);
        expect(b2.status).toBe(429);
        for (const f of [a1, a2, b1]) await f.close();
        await waitUntil(() => app.server.events.stats().connections === 0);
      } finally {
        Object.assign(opts, saved);
      }
    });

    it("gives the slot back when a client leaves before its stream has opened", async () => {
      await waitUntil(() => app.server.events.stats().connections === 0);
      for (let i = 0; i < 5; i++) {
        const socket = await rawFeed(app.baseUrl, aliceKey, `space=${spaceId}`);
        socket.destroy();
      }
      // Nothing is written in the space meanwhile: only noticing the close frees the slots.
      await waitUntil(() => app.server.events.stats().connections === 0, 3_000);
    });

    it("closes a client that stops reading once its queue is full, without a reset", async () => {
      const opts = app.server.events.options;
      const saved = { ...opts };
      Object.assign(opts, { queueLimit: 20 });
      const socket = await rawFeed(app.baseUrl, aliceKey, `bundle=${notesId}`);
      try {
        await waitUntil(() => app.server.events.stats().connections === 1);
        socket.pause();
        let closed = false;
        socket.on("close", () => (closed = true));
        // Enough bytes to fill every socket buffer between here and the client.
        for (let i = 0; i < 80 && !closed && app.server.events.stats().connections > 0; i++) {
          await writeDocEvents(db, notesId, spaceId, 1_000);
          await new Promise((r) => setTimeout(r, 20));
        }
        await waitUntil(() => app.server.events.stats().connections === 0, 10_000);
      } finally {
        Object.assign(opts, saved);
        socket.destroy();
      }
    }, 60_000);
  });

  it("ends open feeds when the server stops", async () => {
    const other = await bootTestApp({}, db);
    try {
      const f = await openFeed(other.baseUrl, aliceKey, `bundle=${notesId}`);
      await f.waitFor((fr) => fr.event === "ready");
      await Promise.race([other.server.stop(), new Promise((_, reject) => setTimeout(() => reject(new Error("stop hung")), 5_000))]);
      await f.done;
      expect(f.ended).toBe(true);
    } finally {
      await other.server.stop().catch(() => {});
    }
  });

  if (adapter.dialect === "pg") {
    describe("several processes on one Postgres database", () => {
      it("hears a write made by another process through NOTIFY, without waiting for the poll", async () => {
        const opts = app.server.events.options;
        const saved = { ...opts };
        Object.assign(opts, { pollMs: 60_000 });
        try {
          await waitUntil(() => app.server.events.stats().connections === 0);
          const f = await feed(aliceKey, `bundle=${notesId}`);
          await f.waitFor((fr) => fr.event === "ready");
          const { stdout } = await run(TSX, [WRITER, db.url!, "doc", aliceId, notesId, "from another process"], { cwd: ROOT });
          await f.waitForChange(stdout.trim(), 1_500);
          await f.close();
        } finally {
          Object.assign(opts, saved);
        }
      }, 30_000);

      it("stops events when another process revokes the grant", async () => {
        const [readGrant] = await grant(notesId, bobId, ["read_items"]);
        const bob = await feed(bobKey, `bundle=${notesId}`);
        await bob.waitFor((fr) => fr.event === "ready");
        const before = await addNote("seen");
        await bob.waitForChange(before);
        await run(TSX, [WRITER, db.url!, "revoke", aliceId, notesId, readGrant!.id], { cwd: ROOT });
        // The other process's notification arrives well within the 60 s refresh.
        await new Promise((r) => setTimeout(r, 300));
        const after = await addNote("unseen");
        const doc = await addDoc("marker");
        await bob.waitForChange(doc);
        await expectNone(bob, [after]);
        await bob.close();
      }, 30_000);
    });
  }
});

async function readAll(db: Db, after: number): Promise<ChangeEvent[]> {
  const out: ChangeEvent[] = [];
  for (;;) {
    const page = await readEvents(db, { after, limit: 1000 });
    out.push(...page);
    if (page.length < 1000) return out;
    after = page.at(-1)!.id;
  }
}

async function waitUntil(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** An SSE request on a bare socket, so the test can stop reading it. */
async function rawFeed(baseUrl: string, key: string, query: string): Promise<Socket> {
  const url = new URL(baseUrl);
  const socket = connect(Number(url.port), url.hostname);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(
    `GET /v1/events?${query} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${key}\r\nAccept: text/event-stream\r\n\r\n`,
  );
  return socket;
}
