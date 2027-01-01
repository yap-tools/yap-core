/**
 * A service's `clear_runs_after`: a run's params and result go that long after
 * it finishes, the rest of its record stays. What is pinned here is when a read
 * stops showing them (at the moment, whatever the sweep has done), what the
 * sweep leaves in the row, and that the run keeps its own copy of the setting.
 * The clock is moved by faking Date alone, so the server's timers run as usual.
 * How the setting goes through approval is in service-approvals.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { exportBackup } from "../../src/backup/export.js";
import { importArchive } from "../../src/backup/import.js";
import { createBlobStore } from "../../src/blob/index.js";
import type { YapConfig } from "../../src/config.js";
import { DRIVER_API, type DriverDefinition } from "../../src/core/drivers/types.js";
import { readEvents } from "../../src/core/events.js";
import { clearDueRuns, recoverInterruptedRuns, type RunRecord } from "../../src/core/runs.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";

const driver: DriverDefinition = {
  name: "private",
  api: DRIVER_API,
  description: "Test driver that answers with its query.",
  egress: false,
  configSchema: { jsonSchema: { type: "object", properties: {} }, secrets: [] },
  validateConfig() {},
  actions: {
    search: { description: "Echo.", params: [{ name: "query" }], timeoutMs: 5000 },
    nothing: { description: "A null result.", params: [], timeoutMs: 5000 },
    fail: { description: "Fails.", params: [{ name: "query" }], timeoutMs: 5000 },
  },
  async run(ctx) {
    if (ctx.action === "fail") throw ctx.fail("no such folder");
    return ctx.action === "nothing" ? null : { found: ctx.params.query };
  },
};

const plus = (iso: string, seconds: number): string => new Date(Date.parse(iso) + seconds * 1000).toISOString();

describeEachAdapter("clearing runs", (adapter) => {
  let app: TestApp;
  let alice: ApiClient;
  let mcp: McpTestClient;
  let readerMcp: McpTestClient;
  let spaceId: string;
  let bundleId: string;
  let count = 0;

  const one = async (client: McpTestClient, tool: string, params: Record<string, unknown>) =>
    (await client.call("call", { space_id: spaceId, calls: [{ bundle_id: bundleId, tool, params }] })).results[0];
  const service = async (extra: Record<string, unknown> = {}): Promise<{ id: string; name: string }> => {
    const res = await alice.post(`/v1/bundles/${bundleId}/services`, { name: `mail-${++count}`, driver: "private", config: {}, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const run = async (serviceId: string, action = "search", params: Record<string, unknown> = { query: "invoice" }): Promise<RunRecord> => {
    const res = await alice.post(`/v1/services/${serviceId}/run`, { action, params, wait_ms: 5000 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  /** The run as each read gives it; they must agree. */
  const read = async (id: string): Promise<RunRecord> => {
    const rest = (await alice.get(`/v1/runs/${id}`)).body;
    const all = [
      (await one(mcp, "get_run", { id })).result,
      (await one(mcp, "list_runs", { limit: 200 })).result.data.find((r: RunRecord) => r.id === id),
      (await alice.get(`/v1/bundles/${bundleId}/runs?limit=200`)).body.data.find((r: RunRecord) => r.id === id),
    ];
    for (const other of all) expect(other).toEqual(rest);
    return rest;
  };
  const rowOf = async (id: string) => {
    const { runs } = app.db.tables;
    return (await app.db.client.select().from(runs).where(eq(runs.id, id)))[0]!;
  };
  const at = (iso: string): void => void vi.setSystemTime(new Date(iso));

  beforeAll(async () => {
    app = await bootTestApp({}, await adapter.makeDb());
    app.server.registry.register(driver);
    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    alice = apiClient(app.baseUrl, a.body.initialKey.key);
    mcp = await connectMcp(app.baseUrl, a.body.initialKey.key);
    const r = await sysadmin.post("/v1/users", { name: "Reader" });
    readerMcp = await connectMcp(app.baseUrl, r.body.initialKey.key);
    spaceId = (await alice.post("/v1/spaces", { name: "Clearing" })).body.id;
    bundleId = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name: "mail" })).body.id;
    await alice.post(`/v1/bundles/${bundleId}/grants`, { userId: r.body.user.id, role: "reader" });
  });
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());
  afterAll(async () => {
    await mcp.close().catch(() => {});
    await readerMcp.close().catch(() => {});
    await app.stop();
  });

  it("takes whole seconds from 60, or null, on both surfaces, and shows them to every reader", async () => {
    const created = await service({ clear_runs_after: 60 });
    expect(created).toMatchObject({ clear_runs_after: 60 });
    expect(await service()).toMatchObject({ clear_runs_after: null });
    const url = `/v1/services/${created.id}`;
    for (const bad of [59, 0, -60, 60.5, 2_147_483_648, "3600", true]) {
      expect((await alice.patch(url, { clear_runs_after: bad })).status, String(bad)).toBe(400);
      const over = await one(mcp, "update_service", { id: created.id, clear_runs_after: bad });
      expect(over.error?.code, String(bad)).toBe("invalid_request");
      expect(over.error.message).toContain("whole number of seconds from 60");
      const made = await one(mcp, "create_service", { name: "bad", driver: "private", settings: {}, clear_runs_after: bad });
      expect(made.error?.code, String(bad)).toBe("invalid_request");
      expect((await alice.post(`/v1/bundles/${bundleId}/services`, { name: "bad", driver: "private", config: {}, clear_runs_after: bad })).status).toBe(400);
    }
    expect((await alice.patch(url, { clear_runs_after: 2_147_483_647 })).body.clear_runs_after).toBe(2_147_483_647);
    expect((await alice.patch(url, { description: "untouched" })).body.clear_runs_after).toBe(2_147_483_647);

    const seen = (await one(readerMcp, "get_service", { id: created.id })).result;
    expect(seen.clear_runs_after).toBe(2_147_483_647);
    expect(seen).not.toHaveProperty("settings");
    const bundle = (await readerMcp.call("load_bundle", { bundle_ids: [bundleId] })).bundles[0];
    expect(bundle.services.find((s: { id: string }) => s.id === created.id).clear_runs_after).toBe(2_147_483_647);

    expect((await alice.patch(url, { clear_runs_after: null })).body.clear_runs_after).toBeNull();
    const made = await one(mcp, "create_service", { name: "over-mcp", driver: "private", settings: {}, clear_runs_after: 3600 });
    expect(made.result).toMatchObject({ clear_runs_after: 3600, approved: false });
    // The longest time still gives a moment that reads and sorts as one.
    const long = await run((await service({ clear_runs_after: 2_147_483_647 })).id);
    expect(long.clearsAt).toBe(plus(long.finishedAt!, 2_147_483_647));
    expect(long.result).toEqual({ found: "invoice" });
  });

  it("is not for the caller of a run to choose", async () => {
    const res = await one(mcp, "run_service", { id: (await service()).id, action: "search", clear_runs_after: 60 });
    expect(res.ok).toBe(false);
  });

  it("shows a run in full until the moment, then cleared, before and after the sweep", async () => {
    const { id } = await service({ clear_runs_after: 3600 });
    const done = await run(id);
    const due = plus(done.finishedAt!, 3600);
    expect(done).toMatchObject({ status: "succeeded", params: { query: "invoice" }, result: { found: "invoice" }, clearsAt: due });
    expect(done).not.toHaveProperty("clearedAt");

    at(plus(due, -0.001));
    expect(await read(done.id)).toEqual(done);
    await clearDueRuns(app.db);
    expect(await read(done.id)).toEqual(done);

    at(due);
    const { clearsAt: _gone, ...rest } = done;
    const cleared = { ...rest, params: {}, result: null, clearedAt: due };
    expect(await read(done.id)).toEqual(cleared);
    expect((await rowOf(done.id)).result).toContain("invoice");

    at(plus(due, 500));
    const before = await readEvents(app.db, { limit: 1000 });
    expect(await clearDueRuns(app.db)).toBeGreaterThanOrEqual(1);
    expect(await rowOf(done.id)).toMatchObject({ params: "{}", result: null, clearsAt: null, clearedAt: due, status: "succeeded" });
    expect(await read(done.id)).toEqual(cleared);
    expect(await clearDueRuns(app.db)).toBe(0);
    expect(await readEvents(app.db, { limit: 1000 })).toEqual(before);
  });

  it("tells a cleared run from one that had nothing to clear", async () => {
    const { id } = await service({ clear_runs_after: 60 });
    const done = await run(id, "nothing", {});
    expect(done).toMatchObject({ params: {}, result: null });
    expect(done).not.toHaveProperty("clearedAt");
    at(plus(done.finishedAt!, 60));
    expect((await read(done.id)).clearedAt).toBe(done.clearsAt);
  });

  it("clears a failed run and keeps its error", async () => {
    const { id } = await service({ clear_runs_after: 60 });
    const failed = await run(id, "fail");
    expect(failed).toMatchObject({ status: "failed", params: { query: "invoice" }, clearsAt: plus(failed.finishedAt!, 60) });
    at(failed.clearsAt!);
    await clearDueRuns(app.db);
    expect(await read(failed.id)).toMatchObject({
      status: "failed", error: "no such folder", errorCode: "invalid_request", params: {}, clearedAt: failed.clearsAt,
    });
  });

  it("holds a run to the setting it started with, also once the service is gone", async () => {
    const changed = await service({ clear_runs_after: 60 });
    const first = await run(changed.id);
    await alice.patch(`/v1/services/${changed.id}`, { clear_runs_after: null });
    const second = await run(changed.id);
    expect(second).not.toHaveProperty("clearsAt");
    const deleted = await service({ clear_runs_after: 120 });
    const third = await run(deleted.id);
    expect((await alice.delete(`/v1/services/${deleted.id}`)).status).toBe(200);

    expect((await read(first.id)).clearsAt).toBe(first.clearsAt);
    at(plus(third.finishedAt!, 120));
    await clearDueRuns(app.db);
    expect((await read(first.id)).clearedAt).toBe(first.clearsAt);
    expect(await read(third.id)).toMatchObject({ serviceId: null, params: {}, result: null, clearedAt: third.clearsAt });
    expect(await read(second.id)).toEqual(second);
  });

  it("leaves runs of a service without it as they were", async () => {
    const done = await run((await service()).id);
    at(plus(done.finishedAt!, 86_400 * 3));
    await clearDueRuns(app.db);
    const later = await read(done.id);
    expect(later).toEqual(done);
    expect(later).not.toHaveProperty("clearsAt");
    expect(later).not.toHaveProperty("clearedAt");
  });

  it("gives a run interrupted by a restart its moment from the time it was retired", async () => {
    const { runs } = app.db.tables;
    const createdAt = new Date().toISOString();
    const ghost = { bundleId, serviceId: null, serviceName: "ghost", action: "search", params: '{"query":"invoice"}', createdAt };
    await app.db.client.insert(runs).values([
      { ...ghost, id: "ghost-60", status: "running", clearAfter: 60 },
      { ...ghost, id: "ghost-90", status: "queued", clearAfter: 90 },
      { ...ghost, id: "ghost-kept", status: "running" },
    ]);
    expect(await read("ghost-60")).toMatchObject({ params: { query: "invoice" } });
    at(plus(createdAt, 1000));
    expect(await recoverInterruptedRuns(app.db)).toBe(3);
    const short = await read("ghost-60");
    expect(short).toMatchObject({ status: "failed", finishedAt: plus(createdAt, 1000), clearsAt: plus(createdAt, 1060) });
    expect((await read("ghost-90")).clearsAt).toBe(plus(createdAt, 1090));
    expect(await read("ghost-kept")).not.toHaveProperty("clearsAt");
    at(plus(createdAt, 1060));
    await clearDueRuns(app.db);
    expect(await read("ghost-60")).toMatchObject({ params: {}, error: "interrupted by server restart", clearedAt: short.clearsAt });
    expect((await read("ghost-90")).params).toEqual({ query: "invoice" });
  });
});

describeEachAdapter("clearing runs: backup and migration", (adapter) => {
  const now = "2026-01-01T00:00:00.000Z";

  it("keeps the setting and the markers through a backup and restore", async () => {
    const work = mkdtempSync(join(tmpdir(), "yap-clearing-"));
    const blob = await createBlobStore({ blob: { driver: "fs", root: join(work, "blobs") }, masterKey: Buffer.alloc(32), baseUrl: "http://localhost:0" } as YapConfig);
    const archivePath = join(work, "a.tar.gz");
    const run = { bundle_id: "b1", service_id: "v1", service_name: "mail", action: "search", status: "succeeded", created_at: now, finished_at: now, clear_after: 60 };
    try {
      const old = await adapter.makeFreshDb();
      await old.migrate();
      await old.insertRows("users", [{ id: "u1", name: "a", created_at: now }]);
      await old.insertRows("spaces", [{ id: "s1", owner_id: "u1", name: "s", personal: 1, created_at: now, updated_at: now }]);
      await old.insertRows("bundles", [{ id: "b1", space_id: "s1", name: "b", created_at: now, updated_at: now }]);
      await old.insertRows("services", [{ id: "v1", bundle_id: "b1", name: "mail", config_encrypted: "x", clear_runs_after: 60, created_at: now, updated_at: now }]);
      await old.insertRows("runs", [
        { ...run, id: "r1", params: '{"q":"x"}', result: '"y"', clears_at: "2026-01-01T00:01:00.000Z" },
        { ...run, id: "r2", params: "{}", cleared_at: "2026-01-01T00:01:00.000Z" },
      ]);
      const rows = async (db: typeof old) => ({
        services: await db.client.select().from(db.tables.services),
        runs: (await db.client.select().from(db.tables.runs)).sort((a, b) => (a.id < b.id ? -1 : 1)),
      });
      const before = await rows(old);
      expect(before.services[0]!.clearRunsAfter).toBe(60);
      await exportBackup({ db: old, blob, trigger: "manual", build: { version: "0.0.0", commit: null }, outPath: archivePath });
      await old.close();

      const db = await adapter.makeFreshDb();
      await importArchive({ db, blob, archivePath });
      await db.migrate();
      expect(await rows(db)).toEqual(before);
      await db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("leaves services and runs from before the columns without a clearing time", async () => {
    const db = await adapter.makeFreshDb();
    try {
      await db.migrateTo(23);
      await db.insertRows("users", [{ id: "u1", name: "a", created_at: now }]);
      await db.insertRows("spaces", [{ id: "s1", owner_id: "u1", name: "s", personal: 1, created_at: now, updated_at: now }]);
      await db.insertRows("bundles", [{ id: "b1", space_id: "s1", name: "b", created_at: now, updated_at: now }]);
      await db.insertRows("services", [{ id: "v1", bundle_id: "b1", name: "mail", config_encrypted: "x", created_at: now, updated_at: now }]);
      await db.insertRows("runs", [{ id: "r1", bundle_id: "b1", service_id: "v1", service_name: "mail", action: "search", status: "succeeded", params: '{"q":"x"}', result: '"y"', created_at: now, finished_at: now }]);
      await db.migrate();
      expect(await clearDueRuns(db)).toBe(0);
      expect((await db.client.select().from(db.tables.services))[0]!.clearRunsAfter).toBeNull();
      expect((await db.client.select().from(db.tables.runs))[0]).toMatchObject({
        params: '{"q":"x"}', result: '"y"', clearAfter: null, clearsAt: null, clearedAt: null,
      });
    } finally {
      await db.close();
    }
  });
});
