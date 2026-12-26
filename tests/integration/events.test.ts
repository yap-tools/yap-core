/**
 * The change log (core/events.ts): every logged write path produces exactly
 * one event per changed entity, in its own transaction; a rolled-back write
 * leaves none; cascading deletes log only the parent; listeners hear after
 * commit; readEvents filters and pages; retention prunes in batches; and, on
 * Postgres, a reader never passes an id that could still appear.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { exportBackup } from "../../src/backup/export.js";
import { importArchive } from "../../src/backup/import.js";
import * as bundlesCore from "../../src/core/bundles.js";
import * as artifactsCore from "../../src/core/artifacts.js";
import * as docsCore from "../../src/core/bundleDocs.js";
import { DRIVER_API, type DriverDefinition, type RunContext } from "../../src/core/drivers/types.js";
import {
  announce,
  insertEvents,
  logged,
  oldestEventId,
  onEvents,
  onGrantsChanged,
  pruneEvents,
  readEvents,
  runWithOrigin,
  transact,
  type ChangeEvent,
  type ChangeOrigin,
} from "../../src/core/events.js";
import * as filesCore from "../../src/core/files.js";
import * as itemsCore from "../../src/core/items.js";
import * as itemTypesCore from "../../src/core/itemTypes.js";
import { getRun, recoverInterruptedRuns, runService, type RunRecord } from "../../src/core/runs.js";
import { createScheduler } from "../../src/core/scheduler.js";
import * as schedulesCore from "../../src/core/schedules.js";
import * as servicesCore from "../../src/core/services.js";
import * as spacesCore from "../../src/core/spaces.js";
import { newId, nowIso } from "../../src/core/util.js";
import { createDb, type Db } from "../../src/db/index.js";
import { describeEachAdapter, rawAll, rawExec } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp } from "../helpers/mcp.js";

/** Writes one item back per run, through the bundle writer. */
const writerDriver: DriverDefinition = {
  name: "events-writer",
  api: DRIVER_API,
  description: "In-test driver that writes an item back.",
  egress: false,
  validateConfig(): void {},
  writes: { items: true },
  actions: {
    note: { description: "Writes a Note.", params: [{ name: "title", required: true }], timeoutMs: 5_000 },
  },
  async run(ctx: RunContext): Promise<unknown> {
    const ids = await ctx.writer!.createItems("Notes", [{ title: ctx.params.title }]);
    return { ids };
  },
};

const ALICE_REST = (id: string): ChangeOrigin => ({ source: "rest", actorUserId: id });

describeEachAdapter("change log", (adapter) => {
  let app: TestApp;
  let db: Db;
  let alice: ApiClient;
  let aliceKey: string;
  let aliceId: string;
  let spaceId: string;
  let bundleId: string;
  let notesTypeId: string;
  /** The last event id seen; each test reads what came after it. */
  let cursor = 0;

  const serviceEnv = () => ({ db, blob: app.blob, config: app.config, registry: app.server.registry, logger: app.logger });

  /** Every event after the cursor, then moves the cursor past them. */
  const drain = async (): Promise<ChangeEvent[]> => {
    const out: ChangeEvent[] = [];
    for (;;) {
      const page = await readEvents(db, { after: cursor, limit: 1000 });
      out.push(...page);
      if (page.length > 0) cursor = page.at(-1)!.id;
      if (page.length < 1000) return out;
    }
  };
  const shape = (e: ChangeEvent) => ({ kind: e.kind, op: e.op, entityId: e.entityId });
  const asAlice = <T>(fn: () => Promise<T>) => runWithOrigin(ALICE_REST(aliceId), fn);

  const waitForRun = async (runId: string): Promise<RunRecord> => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const run = await getRun(serviceEnv(), aliceId, runId);
      if (run.status === "succeeded" || run.status === "failed") return run;
      if (Date.now() > deadline) throw new Error(`run ${runId} still ${run.status}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    db = app.db;
    app.server.registry.register(writerDriver);
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    aliceKey = a.body.initialKey.key;
    aliceId = a.body.user.id;
    alice = apiClient(app.baseUrl, aliceKey);
    spaceId = (await alice.post("/v1/spaces", { name: "Log" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "notes" })).body.id;
    const type = await itemTypesCore.createItemType(db, aliceId, bundleId, {
      name: "Notes",
      properties: [
        { name: "title", datatype: "text", required: true },
        { name: "body", datatype: "text" },
      ],
    });
    notesTypeId = type.id;
  });

  afterAll(async () => {
    await app.stop();
  });

  beforeEach(async () => {
    await drain();
  });

  describe("what each write logs", () => {
    it("items: one event per item on create, update and delete, with the item-type and changed property names", async () => {
      const created = await asAlice(() =>
        itemsCore.createItems(db, aliceId, bundleId, { itemType: "Notes", items: [{ title: "a" }, { title: "b" }] }),
      );
      const ids = created.map((i) => i.id);
      expect(await drain()).toEqual(
        ids.map((id) =>
          expect.objectContaining({
            kind: "item",
            op: "create",
            entityId: id,
            bundleId,
            spaceId,
            itemTypeId: notesTypeId,
            fields: null,
            status: null,
            source: "rest",
            actorUserId: aliceId,
          }),
        ),
      );

      await asAlice(() =>
        itemsCore.updateItems(db, aliceId, bundleId, [
          { id: ids[0]!, set: { body: "x" } },
          { id: ids[0]!, set: { title: "a2" } },
          { id: ids[1]!, edits: { body: [{ op: "append", content: "!" }] } },
        ]),
      );
      const updates = await drain();
      expect(updates.map(shape)).toEqual(ids.map((id) => ({ kind: "item", op: "update", entityId: id })));
      expect(updates[0]!.fields!.sort()).toEqual(["body", "title"]);
      expect(updates[1]!.fields).toEqual(["body"]);
      expect(updates.every((e) => e.itemTypeId === notesTypeId)).toBe(true);

      expect(await itemsCore.deleteItems(db, aliceId, bundleId, [...ids, ids[0]!, newId()])).toBe(2);
      expect((await drain()).map(shape)).toEqual(ids.map((id) => ({ kind: "item", op: "delete", entityId: id })));
      // Nothing left to delete: no event.
      expect(await itemsCore.deleteItems(db, aliceId, bundleId, ids)).toBe(0);
      expect(await drain()).toEqual([]);
    });

    it("item delete is one transaction with its events", async () => {
      const [item] = await itemsCore.createItems(db, aliceId, bundleId, { itemType: "Notes", items: [{ title: "t" }] });
      await drain();
      // A delete whose event cannot be written rolls the delete back too.
      await rawExec(db, "ALTER TABLE events RENAME TO events_away");
      try {
        await expect(itemsCore.deleteItems(db, aliceId, bundleId, [item!.id])).rejects.toThrow();
      } finally {
        await rawExec(db, "ALTER TABLE events_away RENAME TO events");
      }
      expect(await itemsCore.getItems(db, aliceId, bundleId, [item!.id])).toHaveLength(1);
      expect(await drain()).toEqual([]);
      await itemsCore.deleteItems(db, aliceId, bundleId, [item!.id]);
      expect((await drain()).map(shape)).toEqual([{ kind: "item", op: "delete", entityId: item!.id }]);
    });

    it("docs: create, update, patch and delete, naming the fields an update changed", async () => {
      const doc = await docsCore.createDoc(db, aliceId, bundleId, { name: "Readme", content: "hi" });
      await docsCore.updateDoc(db, aliceId, bundleId, doc.id, { name: "README", autoload: true });
      await docsCore.patchDoc(db, aliceId, bundleId, doc.id, [{ op: "append", content: "!" }]);
      await docsCore.deleteDoc(db, aliceId, bundleId, doc.id);
      const events = await drain();
      expect(events.map((e) => [e.kind, e.op, e.entityId, e.fields])).toEqual([
        ["doc", "create", doc.id, null],
        ["doc", "update", doc.id, ["name", "autoload"]],
        ["doc", "update", doc.id, ["content"]],
        ["doc", "delete", doc.id, null],
      ]);
      expect(events.every((e) => e.source === "system" && e.actorUserId === null)).toBe(true);
    });

    it("artifacts: create, update, patch and delete, naming the changed fields and never the content", async () => {
      const artifact = await artifactsCore.createArtifact(db, aliceId, bundleId, { name: "Board", description: "secret-d", html: "secret-h" });
      await artifactsCore.updateArtifact(db, aliceId, bundleId, artifact.id, { html: "secret-h2", name: "Day" });
      await artifactsCore.patchArtifact(db, aliceId, bundleId, artifact.id, [{ op: "append", content: "!" }]);
      await artifactsCore.deleteArtifact(db, aliceId, bundleId, artifact.id);
      const events = await drain();
      expect(events.map((e) => [e.kind, e.op, e.entityId, e.fields])).toEqual([
        ["artifact", "create", artifact.id, null],
        ["artifact", "update", artifact.id, ["name", "html"]],
        ["artifact", "update", artifact.id, ["html"]],
        ["artifact", "delete", artifact.id, null],
      ]);
      expect(JSON.stringify(events)).not.toContain("secret");
    });

    it("item-types: create, rename and property changes as updates; a delete is one event and none for its items", async () => {
      const type = await itemTypesCore.createItemType(db, aliceId, bundleId, {
        name: "Tasks",
        properties: [{ name: "name", datatype: "text" }],
      });
      await itemTypesCore.updateItemType(db, aliceId, type.id, { name: "Todos" });
      const due = await itemTypesCore.addProperty(db, aliceId, type.id, { name: "due", datatype: "date" });
      await itemTypesCore.updateProperty(db, aliceId, type.id, due.id, { name: "deadline" });
      await itemTypesCore.deleteProperty(db, aliceId, type.id, due.id);
      expect((await drain()).map((e) => [e.kind, e.op, e.entityId, e.fields])).toEqual([
        ["item_type", "create", type.id, null],
        ["item_type", "update", type.id, ["name"]],
        ["item_type", "update", type.id, ["properties.due"]],
        ["item_type", "update", type.id, ["properties.due", "properties.deadline"]],
        ["item_type", "update", type.id, ["properties.deadline"]],
      ]);

      await itemsCore.createItems(db, aliceId, bundleId, { itemType: "Todos", items: [{ name: "1" }, { name: "2" }] });
      await drain();
      await itemTypesCore.deleteItemType(db, aliceId, type.id);
      expect((await drain()).map(shape)).toEqual([{ kind: "item_type", op: "delete", entityId: type.id }]);
    });

    it("files: created when finalized (not when reserved), renamed, deleted", async () => {
      const env = { db, blob: app.blob, config: app.config };
      const written = await filesCore.writeFileUnchecked(env, aliceId, bundleId, { name: "a.txt", bytes: "a" });
      expect((await drain()).map(shape)).toEqual([{ kind: "file", op: "create", entityId: written.id }]);

      const { file_id: fileId } = await filesCore.requestUpload(env, aliceId, bundleId, { name: "b.txt", mime_type: "text/plain" });
      expect(await drain()).toEqual([]);
      await filesCore.storeUploadedBytes(env, fileId, Buffer.from("bb"));
      await filesCore.completeUpload(env, aliceId, fileId);
      await filesCore.updateFile(env, aliceId, fileId, { name: "c.txt" });
      await filesCore.deleteFile(env, aliceId, fileId);
      await filesCore.deleteFile(env, aliceId, written.id);
      expect((await drain()).map((e) => [e.kind, e.op, e.entityId, e.fields])).toEqual([
        ["file", "create", fileId, null],
        ["file", "update", fileId, ["name"]],
        ["file", "delete", fileId, null],
        ["file", "delete", written.id, null],
      ]);
    });

    it("services: create, update with its fields, delete", async () => {
      const svc = await servicesCore.createService(serviceEnv(), aliceId, bundleId, {
        name: "noter",
        driver: "events-writer",
        config: {},
      });
      await servicesCore.updateService(serviceEnv(), aliceId, svc.id, { description: "writes notes", actions: ["note"] });
      await servicesCore.deleteService(serviceEnv(), aliceId, svc.id);
      expect((await drain()).map((e) => [e.kind, e.op, e.entityId, e.fields])).toEqual([
        ["service", "create", svc.id, null],
        ["service", "update", svc.id, ["description", "actions"]],
        ["service", "delete", svc.id, null],
      ]);
    });

    it("runs: one create when queued, a status event per change, and a driver's write-back as the driver's", async () => {
      const svc = await servicesCore.createService(serviceEnv(), aliceId, bundleId, { name: "runner", driver: "events-writer", config: {} });
      await drain();
      const started = await runWithOrigin({ source: "mcp", actorUserId: aliceId }, () =>
        runService(serviceEnv(), aliceId, bundleId, { service: svc.id, action: "note", params: { title: "from run" }, source: "mcp" }),
      );
      const run = await waitForRun(started.id);
      expect(run.status).toBe("succeeded");
      const events = await drain();
      const runEvents = events.filter((e) => e.kind === "run");
      expect(runEvents.map((e) => [e.op, e.status, e.source, e.actorUserId])).toEqual([
        ["create", "queued", "mcp", aliceId],
        ["status", "running", "mcp", aliceId],
        ["status", "succeeded", "mcp", aliceId],
      ]);
      expect(runEvents.every((e) => e.entityId === run.id)).toBe(true);
      const writeBack = events.filter((e) => e.kind === "item");
      expect(writeBack).toEqual([
        expect.objectContaining({ op: "create", entityId: (run.result as { ids: string[] }).ids[0], source: "driver", actorUserId: aliceId }),
      ]);
      // The write-back lands between running and succeeded.
      expect(events.map((e) => e.kind)).toEqual(["run", "run", "item", "run"]);
      await servicesCore.deleteService(serviceEnv(), aliceId, svc.id);
    });

    it("boot recovery logs each run it retires as the system's", async () => {
      const svc = await servicesCore.createService(serviceEnv(), aliceId, bundleId, { name: "stranded", driver: "events-writer", config: {} });
      const runId = newId();
      await db.client.insert(db.tables.runs).values({
        id: runId,
        bundleId,
        serviceId: svc.id,
        serviceName: "stranded",
        action: "note",
        status: "running",
        createdAt: nowIso(),
      });
      await drain();
      expect(await recoverInterruptedRuns(db)).toBe(1);
      expect((await drain()).map((e) => [e.kind, e.op, e.entityId, e.status, e.source, e.actorUserId])).toEqual([
        ["run", "status", runId, "failed", "system", null],
      ]);
      await servicesCore.deleteService(serviceEnv(), aliceId, svc.id);
    });

    it("schedules: create, update, delete, and a firing's bookkeeping as the schedule's", async () => {
      const svc = await servicesCore.createService(serviceEnv(), aliceId, bundleId, { name: "ticker", driver: "events-writer", config: {} });
      const env = { ...serviceEnv() };
      const schedule = await schedulesCore.createSchedule(env, aliceId, bundleId, {
        service: svc.id,
        action: "note",
        params: { title: "tick" },
        cron: "0 7 * * *",
      });
      await schedulesCore.updateSchedule(env, aliceId, schedule.id, { cron: "0 8 * * *" });
      expect((await drain()).map((e) => [e.kind, e.op, e.fields])).toEqual([
        ["service", "create", null],
        ["schedule", "create", null],
        ["schedule", "update", ["timezone", "cron"]],
      ]);

      const scheduler = createScheduler({ ...serviceEnv() });
      const fired = await scheduler.fire(schedule.id);
      expect(fired.kind).toBe("started");
      await waitForRun((fired as { runId: string }).runId);
      const events = await drain();
      const bookkeeping = events.filter((e) => e.kind === "schedule");
      expect(bookkeeping).toEqual([
        expect.objectContaining({
          op: "update",
          entityId: schedule.id,
          fields: ["lastFiredAt", "lastRunId", "lastError"],
          source: "schedule",
          actorUserId: aliceId,
        }),
      ]);
      expect(events.find((e) => e.kind === "run" && e.op === "create")).toMatchObject({ source: "schedule", actorUserId: aliceId });

      await schedulesCore.deleteSchedule(env, aliceId, schedule.id);
      expect((await drain()).map(shape)).toEqual([{ kind: "schedule", op: "delete", entityId: schedule.id }]);
      await servicesCore.deleteService(serviceEnv(), aliceId, svc.id);
    });

    it("bundles: created with their seeded docs and types, updated, and deleted as one event", async () => {
      const bundle = await bundlesCore.createBundle(db, aliceId, spaceId, {
        name: "seeded",
        docs: [{ name: "Guide", content: "x" }],
        itemTypes: [{ name: "Things", properties: [{ name: "label", datatype: "text" }] }],
      });
      const seeded = await drain();
      expect(seeded.map((e) => [e.kind, e.op, e.bundleId, e.spaceId])).toEqual([
        ["bundle", "create", bundle.id, spaceId],
        ["doc", "create", bundle.id, spaceId],
        ["item_type", "create", bundle.id, spaceId],
      ]);
      await bundlesCore.updateBundle(db, aliceId, bundle.id, { description: "d" });
      await itemsCore.createItems(db, aliceId, bundle.id, { itemType: "Things", items: [{ label: "1" }] });
      await drain();
      await bundlesCore.deleteBundle(db, aliceId, bundle.id, app.blob);
      expect((await drain()).map((e) => [e.kind, e.op, e.entityId, e.bundleId, e.spaceId])).toEqual([
        ["bundle", "delete", bundle.id, bundle.id, spaceId],
      ]);
    });

    it("spaces: create, update and delete, as space-level events; a delete is one event for everything under it", async () => {
      const grantSignals: number[] = [];
      const stop = onGrantsChanged(db, () => grantSignals.push(1));
      try {
        const space = await spacesCore.createSpace(db, aliceId, { name: "Temp" });
        await spacesCore.updateSpace(db, aliceId, space.id, { context: "c", keywords: "k" });
        const inner = await bundlesCore.createBundle(db, aliceId, space.id, { name: "inner" });
        await drain();
        await spacesCore.deleteSpace(db, aliceId, space.id, app.blob);
        const events = await drain();
        expect(events.map((e) => [e.kind, e.op, e.entityId, e.bundleId])).toEqual([["space", "delete", space.id, null]]);
        expect(events.some((e) => e.entityId === inner.id)).toBe(false);
        // Creating a space grants its owner; deleting it drops grants: both raise the signal.
        expect(grantSignals.length).toBeGreaterThanOrEqual(2);
      } finally {
        stop();
      }
    });
  });

  describe("origins", () => {
    it("records REST and MCP writes with their source and user", async () => {
      const rest = await alice.post(`/v1/bundles/${bundleId}/docs`, { name: "via-rest", content: "" });
      expect(rest.status).toBe(201);
      const mcp = await connectMcp(app.baseUrl, aliceKey);
      try {
        const res = await mcp.call("call", {
          space_id: spaceId,
          calls: [{ bundle_id: bundleId, tool: "create_doc", params: { name: "via-mcp", content: "" } }],
        });
        expect(res.results[0].ok, JSON.stringify(res)).toBe(true);
      } finally {
        await mcp.close().catch(() => {});
      }
      expect((await drain()).map((e) => [e.kind, e.source, e.actorUserId])).toEqual([
        ["doc", "rest", aliceId],
        ["doc", "mcp", aliceId],
      ]);
    });
  });

  describe("transactions and listeners", () => {
    it("a rolled-back write leaves no event and no announcement; a committed one is announced after commit", async () => {
      const heard: number[][] = [];
      const stop = onEvents(db, (ids) => heard.push(ids));
      try {
        const id = newId();
        await expect(
          transact(db, function* (tx, record) {
            yield tx.insert(db.tables.bundleDocs).values({ id, bundleId, name: "rolled-back", content: "", createdAt: nowIso(), updatedAt: nowIso() });
            record({ kind: "doc", op: "create", entityId: id, bundleId });
            throw new Error("boom");
          }),
        ).rejects.toThrow("boom");
        expect(await drain()).toEqual([]);
        expect(heard).toEqual([]);
        expect(await rawAll(db, `SELECT id FROM bundle_docs WHERE id = '${id}'`)).toEqual([]);

        // A listener that reads back on announcement finds the rows committed.
        let readBack: ChangeEvent[] = [];
        const stopRead = onEvents(db, (ids) => {
          void readEvents(db, { after: ids[0]! - 1 }).then((rows) => (readBack = rows));
        });
        const doc = await docsCore.createDoc(db, aliceId, bundleId, { name: "announced" });
        stopRead();
        const events = await drain();
        expect(heard).toEqual([events.map((e) => e.id)]);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(readBack.map((e) => e.entityId)).toContain(doc.id);
      } finally {
        stop();
      }
    });

    it("a listener that throws neither fails the committed write nor silences the listeners after it", async () => {
      const heard: number[][] = [];
      const stopThrowing = onEvents(db, () => {
        throw new Error("listener bug");
      });
      const stop = onEvents(db, (ids) => heard.push(ids));
      try {
        const env = { db, blob: app.blob, config: app.config };
        const file = await filesCore.writeFileUnchecked(env, aliceId, bundleId, { name: "kept.txt", bytes: "kept" });
        expect(heard).toHaveLength(1);
        // The bytes are still there: the write was not rolled back after commit.
        const link = await filesCore.describeDownload(env, file.id);
        expect(link.size).toBe(4);
        await drain();
      } finally {
        stopThrowing();
        stop();
      }
    });

    it("a one-statement write that touched no row logs nothing", async () => {
      const gone = newId();
      await logged(db, (tx) => tx.delete(db.tables.bundleDocs).where(eq(db.tables.bundleDocs.id, gone)), {
        kind: "doc",
        op: "delete",
        entityId: gone,
        bundleId: newId(),
      });
      expect(await drain()).toEqual([]);
    });

    it("signals grant changes without logging them", async () => {
      let signals = 0;
      const stop = onGrantsChanged(db, () => signals++);
      try {
        const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
        const bob = await sysadmin.post("/v1/users", { name: "Bob" });
        await drain();
        const granted = await alice.post(`/v1/bundles/${bundleId}/grants`, {
          userId: bob.body.user.id,
          capabilities: ["read_items"],
          effect: "allow",
        });
        expect(granted.status).toBe(201);
        expect((await alice.delete(`/v1/bundles/${bundleId}/grants/${granted.body.data[0].id}`)).status).toBe(200);
        expect(signals).toBe(2);
        expect(await drain()).toEqual([]);
      } finally {
        stop();
      }
    });
  });

  describe("reading", () => {
    it("filters by space, bundle and kind, pages with after and limit, and knows its oldest id", async () => {
      const other = await bundlesCore.createBundle(db, aliceId, spaceId, { name: "other" });
      const space2 = await spacesCore.createSpace(db, aliceId, { name: "Elsewhere" });
      const b2 = await bundlesCore.createBundle(db, aliceId, space2.id, { name: "far" });
      await drain();
      const start = cursor;
      await docsCore.createDoc(db, aliceId, bundleId, { name: "r1" });
      await docsCore.createDoc(db, aliceId, other.id, { name: "r2" });
      await docsCore.createDoc(db, aliceId, b2.id, { name: "r3" });
      const all = await drain();

      const inBundle = await readEvents(db, { after: start, filter: { bundleIds: [bundleId] } });
      expect(inBundle.map((e) => e.bundleId)).toEqual([bundleId]);
      const inSpace = await readEvents(db, { after: start, filter: { spaceIds: [spaceId] } });
      expect(inSpace.map((e) => e.bundleId)).toEqual([bundleId, other.id]);
      const either = await readEvents(db, { after: start, filter: { spaceIds: [space2.id], bundleIds: [bundleId] } });
      expect(either.map((e) => e.bundleId)).toEqual([bundleId, b2.id]);
      expect(await readEvents(db, { after: start, filter: { bundleIds: [] } })).toEqual([]);
      expect(await readEvents(db, { after: 0, filter: { kinds: ["space"] } })).not.toHaveLength(0);
      expect((await readEvents(db, { after: start, filter: { kinds: ["item"] } })).length).toBe(0);

      const firstTwo = await readEvents(db, { after: start, limit: 2 });
      expect(firstTwo.map((e) => e.id)).toEqual(all.slice(0, 2).map((e) => e.id));
      const rest = await readEvents(db, { after: firstTwo[1]!.id });
      expect(rest.map((e) => e.id)).toEqual(all.slice(2).map((e) => e.id));
      // Ids only go up, in commit order.
      const ids = (await readEvents(db, { after: 0, limit: 1000 })).map((e) => e.id);
      expect([...ids].sort((x, y) => x - y)).toEqual(ids);

      expect(await oldestEventId(db)).toBe(ids[0]);
    });
  });

  describe("retention", () => {
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const backdate = async (count: number, daysAgo: number) => {
      const docId = newId();
      for (let i = 0; i < count; i++) {
        await transact(db, function* (_tx, record) {
          record({ kind: "doc", op: "update", entityId: docId, bundleId, fields: ["content"] });
        });
      }
      await drain();
      await rawExec(db, `UPDATE events SET at = '${at(daysAgo)}' WHERE entity_id = '${docId}'`);
      return docId;
    };
    const countOf = async (entityId: string) =>
      Number((await rawAll<{ n: number }>(db, `SELECT COUNT(*) AS n FROM events WHERE entity_id = '${entityId}'`))[0]!.n);

    it("0 keeps everything; 1 and the default prune what is older, in batches", async () => {
      const old = await backdate(5, 30);
      const week = await backdate(3, 3);
      const fresh = await backdate(1, 0);
      expect(await pruneEvents(db, 0)).toBe(0);
      expect(await countOf(old)).toBe(5);

      // The default window: 7 days.
      expect(app.config.eventRetentionDays).toBe(7);
      expect(await pruneEvents(db, app.config.eventRetentionDays, { batchSize: 2 })).toBeGreaterThanOrEqual(5);
      expect(await countOf(old)).toBe(0);
      expect(await countOf(week)).toBe(3);

      expect(await pruneEvents(db, 1, { batchSize: 2 })).toBe(3);
      expect(await countOf(week)).toBe(0);
      // Recent events stay.
      expect(await pruneEvents(db, 1)).toBe(0);
      expect(await countOf(fresh)).toBe(1);
      expect(await oldestEventId(db)).not.toBeNull();
    });

    it("cuts by id, so a clock that stepped back leaves no gap, and always keeps the newest event", async () => {
      const older = await backdate(2, 0); // lower ids, recent timestamps (the clock stepped back after them)
      const expired = await backdate(2, 30); // higher ids, expired
      expect(await pruneEvents(db, 7)).toBeGreaterThanOrEqual(4);
      expect(await countOf(older)).toBe(0);
      // The newest of the expired ones is the newest event of all: it stays.
      expect(await countOf(expired)).toBe(1);
      const kept = await readEvents(db, { after: 0, limit: 1000 });
      expect(kept).toHaveLength(1);
      expect(await oldestEventId(db)).toBe(kept[0]!.id);
    });
  });

  describe("backup and restore", () => {
    it("carries the log, and new events continue after the restored ids", async () => {
      await docsCore.createDoc(db, aliceId, bundleId, { name: "before-backup" });
      const before = await readEvents(db, { after: 0, limit: 1000 });
      const work = mkdtempSync(join(tmpdir(), "yap-events-backup-"));
      try {
        const out = join(work, "b.tar.gz");
        const manifest = await exportBackup({
          db,
          blob: app.blob,
          trigger: "manual",
          build: { version: "0.0.0", commit: null },
          outPath: out,
        });
        expect(manifest.tables.events).toBeGreaterThan(0);
        const target = await adapter.makeFreshDb();
        try {
          await importArchive({ db: target, blob: app.blob, archivePath: out, force: true });
          await target.migrate();
          const restored = await readEvents(target, { after: 0, limit: 1000 });
          expect(restored.map((e) => e.id)).toEqual(before.map((e) => e.id).slice(0, restored.length));
          expect(restored.length).toBe(before.length);
          // The next id follows the restored ones.
          await transact(target, function* (_tx, record) {
            record({ kind: "space", op: "update", entityId: spaceId, bundleId: null, spaceId, fields: ["name"] });
          });
          const next = await readEvents(target, { after: before.at(-1)!.id });
          expect(next).toHaveLength(1);
        } finally {
          await target.close();
        }
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });
  });

  if (adapter.dialect === "pg") {
    describe("ordering across concurrent writers (Postgres)", () => {
      /** A transaction that pauses at `gate` and reports where it got to. */
      const gate = () => {
        let open!: () => void;
        const promise = new Promise<void>((resolve) => (open = resolve));
        return { promise, open };
      };
      const change = (entityId: string) => ({ kind: "doc" as const, op: "update" as const, entityId, bundleId, fields: ["content"] });

      it("ids are handed out in commit order: a second writer waits for the first to commit", async () => {
        const hold = gate();
        const firstId = newId();
        const secondId = newId();
        let firstIds: number[] = [];
        const first = db.transaction(function* (tx) {
          firstIds = yield* insertEvents(db, tx, [change(firstId)], ALICE_REST(aliceId));
          yield hold.promise;
        });
        // Let the first writer take its id and the lock.
        for (let i = 0; i < 100 && firstIds.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
        expect(firstIds).toHaveLength(1);

        let secondDone = false;
        const second = transact(db, function* (_tx, record) {
          record(change(secondId));
        }).then(() => (secondDone = true));
        await new Promise((r) => setTimeout(r, 150));
        expect(secondDone).toBe(false);
        expect((await readEvents(db, { after: cursor })).map((e) => e.entityId)).toEqual([]);

        hold.open();
        await first;
        announce(db, firstIds);
        await second;
        expect((await drain()).map((e) => e.entityId)).toEqual([firstId, secondId]);
      });

      it("a reader never passes an id that could still appear, even when writers commit out of order", async () => {
        // A writer that skips the lock (a raw insert) takes the lower id and
        // stays open; a logged write takes the next id and commits first.
        const hold = gate();
        const slowId = newId();
        const fastId = newId();
        let slowWrote = false;
        const slow = db.transaction(function* (tx) {
          yield (tx as unknown as { execute(q: unknown): Promise<unknown> }).execute(
            sql`INSERT INTO events (at, space_id, bundle_id, kind, op, entity_id, source)
              VALUES (${nowIso()}, ${spaceId}, ${bundleId}, 'doc', 'update', ${slowId}, 'system')`,
          );
          slowWrote = true;
          yield hold.promise;
        });
        for (let i = 0; i < 100 && !slowWrote; i++) await new Promise((r) => setTimeout(r, 10));
        await transact(db, function* (_tx, record) {
          record(change(fastId));
        });
        const ids = await rawAll<{ id: string; entity_id: string }>(
          db,
          `SELECT id, entity_id FROM events WHERE entity_id = '${fastId}'`,
        );
        expect(ids).toHaveLength(1);
        // The faster, higher id is committed but held back: the slow writer is still open.
        expect(await readEvents(db, { after: cursor })).toEqual([]);

        hold.open();
        await slow;
        const seen = await drain();
        expect(seen.map((e) => e.entityId)).toEqual([slowId, fastId]);
      });

      it("stops at an unsettled row instead of skipping it: an early writer commits the next id after a later one", async () => {
        // A takes its transaction id first and waits; B holds the horizon open;
        // C commits event n; then A commits event n+1. While B is open, n is
        // not past the horizon but n+1 is: the reader must return neither.
        const holdA = gate();
        const holdB = gate();
        const aId = newId();
        const cId = newId();
        let aStarted = false;
        let bStarted = false;
        const xact = sql`SELECT pg_current_xact_id()`;
        const exec = (tx: unknown, q: unknown) => (tx as { execute(q: unknown): Promise<unknown> }).execute(q);
        const a = db.transaction(function* (tx) {
          yield exec(tx, xact);
          aStarted = true;
          yield holdA.promise;
          const ids: number[] = yield* insertEvents(db, tx, [change(aId)], ALICE_REST(aliceId));
          return ids;
        });
        for (let i = 0; i < 100 && !aStarted; i++) await new Promise((r) => setTimeout(r, 10));
        const b = db.transaction(function* (tx) {
          yield exec(tx, xact);
          bStarted = true;
          yield holdB.promise;
        });
        for (let i = 0; i < 100 && !bStarted; i++) await new Promise((r) => setTimeout(r, 10));
        await transact(db, function* (_tx, record) {
          record(change(cId));
        });
        holdA.open();
        await a;
        expect(await readEvents(db, { after: cursor })).toEqual([]);
        holdB.open();
        await b;
        expect((await drain()).map((e) => e.entityId)).toEqual([cId, aId]);
      });

      it("an older open transaction holds back events committed after it started", async () => {
        const hold = gate();
        const late = newId();
        let started = false;
        const older = db.transaction(function* (tx) {
          // Takes a transaction id now, writes nothing to the log.
          yield (tx as unknown as { execute(q: unknown): Promise<unknown> }).execute(
            sql`SELECT pg_current_xact_id()`,
          );
          started = true;
          yield hold.promise;
        });
        for (let i = 0; i < 100 && !started; i++) await new Promise((r) => setTimeout(r, 10));
        await transact(db, function* (_tx, record) {
          record(change(late));
        });
        expect(await readEvents(db, { after: cursor })).toEqual([]);
        hold.open();
        await older;
        expect((await drain()).map((e) => e.entityId)).toEqual([late]);
      });
    });
  }
});

describe("change log on a second database handle", () => {
  it("listeners are per handle", async () => {
    const a = await createDb({ dialect: "sqlite", path: ":memory:" });
    const b = await createDb({ dialect: "sqlite", path: ":memory:" });
    await a.migrate();
    await b.migrate();
    const heard: string[] = [];
    onEvents(a, () => heard.push("a"));
    onEvents(b, () => heard.push("b"));
    await transact(a, function* (_tx, record) {
      record({ kind: "space", op: "update", entityId: "s", bundleId: null, spaceId: "s" });
    });
    expect(heard).toEqual(["a"]);
    await a.close();
    await b.close();
  });
});
