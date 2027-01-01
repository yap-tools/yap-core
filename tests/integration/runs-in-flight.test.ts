/**
 * The cap on the runs one user can have in flight
 * (`YAP_MAX_RUNS_IN_FLIGHT_PER_USER`): it refuses on every surface before a
 * run exists, never lets simultaneous starts past it, and gives the place back
 * however the run ends, but not when the caller merely stops waiting.
 */
import { createServer, type Server } from "node:http";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { DRIVER_API, type DriverDefinition, type RunContext } from "../../src/core/drivers/types.js";
import { runService, type RunEnv, type RunRecord } from "../../src/core/runs.js";
import type { Db } from "../../src/db/index.js";
import { describeEachAdapter } from "../helpers/adapters.js";
import { apiClient, type ApiClient } from "../helpers/api.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";
import { connectMcp, type McpTestClient } from "../helpers/mcp.js";
import { listenOnLoopback } from "../helpers/ports.js";

const LIMIT = 2;

/** Runs of the `hang` action wait here until a test lets them go. */
const hanging: Array<() => void> = [];

const holdDriver: DriverDefinition = {
  name: "hold",
  api: DRIVER_API,
  description: "In-test driver: runs that stay, end, fail or time out.",
  egress: false,
  validateConfig(): void {},
  actions: {
    hang: { description: "Stays running until released.", params: [], timeoutMs: 30_000 },
    ok: { description: "Succeeds at once.", params: [], timeoutMs: 5_000 },
    boom: { description: "Throws.", params: [], timeoutMs: 5_000 },
    stuck: { description: "Never settles; only the budget ends it.", params: [], timeoutMs: 100 },
  },
  async run(ctx: RunContext): Promise<unknown> {
    if (ctx.action === "hang") await new Promise<void>((resolve) => hanging.push(resolve));
    if (ctx.action === "stuck") await new Promise(() => {});
    if (ctx.action === "boom") throw new Error("boom");
    return { done: true };
  },
};

/** `db`, with its nth transaction from now (1-based) refused. */
function dbFailingTransaction(db: Db, nth: number): Db {
  let seen = 0;
  return {
    ...db,
    transaction: (fn) => (++seen === nth ? Promise.reject(new Error("the disk is full")) : db.transaction(fn)),
  };
}

describeEachAdapter("runs in flight", (adapter) => {
  let app: TestApp;
  let alice: ApiClient;
  let aliceId: string;
  let bobId: string;
  let spaceId: string;
  let bundleId: string;
  let otherBundleId: string;
  let serviceId: string;
  let agent: McpTestClient;
  let env: RunEnv;
  let target: Server;
  let targetPort: number;

  const refusal = {
    code: "too_many_requests",
    message: expect.stringMatching(/at most 2\b.*wait for a run to finish/),
    details: { limit: LIMIT },
  };

  const start = (action: string, opts: { waitMs?: number; userId?: string; bundle?: string; env?: RunEnv } = {}): Promise<RunRecord> =>
    runService(opts.env ?? env, opts.userId ?? aliceId, opts.bundle ?? bundleId, {
      service: "holder",
      action,
      waitMs: opts.waitMs,
      source: "rest",
    });

  const withLimit = (limit: number): RunEnv => ({ ...env, config: { ...env.config, maxRunsInFlightPerUser: limit } });

  const runCount = async (): Promise<number> => (await app.db.client.select({ id: app.db.tables.runs.id }).from(app.db.tables.runs)).length;

  /** Lets every hanging run go and waits until no run of this suite is open. */
  const settle = async (): Promise<void> => {
    const { runs } = app.db.tables;
    const deadline = Date.now() + 5_000;
    for (;;) {
      for (const release of hanging.splice(0)) release();
      const open = (await app.db.client.select({ status: runs.status }).from(runs)).filter(
        (r) => r.status === "queued" || r.status === "running",
      );
      if (open.length === 0) break;
      if (Date.now() > deadline) throw new Error(`${open.length} runs still open`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // A place is given back just after the run's last write shows. With one
    // place in all, a start is taken only once every other one is free.
    await vi.waitFor(() => start("ok", { env: withLimit(1), waitMs: 5_000 }), { timeout: 5_000, interval: 10 });
  };

  const mcpOne = async (tool: string, params: Record<string, unknown>) =>
    (await agent.call("call", { space_id: spaceId, calls: [{ tool, bundle_id: bundleId, params }] })).results[0];

  beforeAll(async () => {
    target = createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200).end("{}"));
    });
    targetPort = await listenOnLoopback(target);
    app = await bootTestApp(
      { YAP_MAX_RUNS_IN_FLIGHT_PER_USER: String(LIMIT), YAP_EGRESS_ALLOW_HOSTS: "127.0.0.1" },
      await adapter.makeDb(),
    );
    app.server.registry.register(holdDriver);
    env = { db: app.db, blob: app.blob, config: app.config, registry: app.server.registry };

    const sysadmin = apiClient(app.baseUrl, TEST_SYSADMIN_KEY);
    const a = await sysadmin.post("/v1/users", { name: "Alice" });
    alice = apiClient(app.baseUrl, a.body.initialKey.key);
    aliceId = a.body.user.id;
    bobId = (await sysadmin.post("/v1/users", { name: "Bob" })).body.user.id;
    agent = await connectMcp(app.baseUrl, a.body.initialKey.key);

    spaceId = (await alice.post("/v1/spaces", { name: "Ops" })).body.id;
    const makeBundle = async (name: string): Promise<{ bundle: string; service: string }> => {
      const bundle = (await alice.post(`/v1/spaces/${spaceId}/bundles`, { name })).body.id;
      const svc = await alice.post(`/v1/bundles/${bundle}/services`, { name: "holder", driver: "hold", config: {} });
      expect(svc.status).toBe(201);
      return { bundle, service: svc.body.id };
    };
    ({ bundle: bundleId, service: serviceId } = await makeBundle("jobs"));
    ({ bundle: otherBundleId } = await makeBundle("more jobs"));
    const grant = await alice.post(`/v1/bundles/${bundleId}/grants`, { userId: bobId, role: "writer" });
    expect(grant.status).toBeLessThan(300);
  });

  afterEach(settle);

  afterAll(async () => {
    await agent.close();
    await app.stop();
    await new Promise<void>((resolve, reject) => target.close((e) => (e ? reject(e) : resolve())));
  });

  describe("every surface", () => {
    it("REST and MCP refuse a third start, create no run, and take one again once a run has finished", async () => {
      const first = await alice.post(`/v1/services/${serviceId}/run`, { action: "hang" });
      expect(first.status).toBe(200);
      expect((await mcpOne("run_service", { id: "holder", action: "hang" })).ok).toBe(true);
      const before = await runCount();

      const rest = await alice.post(`/v1/services/${serviceId}/run`, { action: "ok" });
      expect(rest.status).toBe(429);
      expect(rest.body.error).toEqual(refusal);
      const mcp = await mcpOne("run_service", { id: "holder", action: "ok" });
      expect(mcp).toMatchObject({ ok: false, error: refusal });
      expect(await runCount()).toBe(before);

      await settle();
      expect((await alice.post(`/v1/services/${serviceId}/run`, { action: "ok", wait_ms: 5_000 })).body.status).toBe("succeeded");
      expect((await mcpOne("run_service", { id: "holder", action: "ok", wait_ms: 5_000 })).result.status).toBe("succeeded");
    });

    it("the legacy hook paths refuse too", async () => {
      const hook = await alice.post(`/v1/bundles/${bundleId}/hooks`, {
        name: "legacy",
        transport: { url: `http://127.0.0.1:${targetPort}/hook`, method: "POST" },
      });
      expect(hook.status).toBe(201);
      await start("hang");
      await start("hang");

      const rest = await alice.post(`/v1/hooks/${hook.body.id}/fire`, {});
      expect(rest.status).toBe(429);
      expect(rest.body.error).toEqual(refusal);
      expect(await mcpOne("fire_hook", { id: "legacy" })).toMatchObject({ ok: false, error: refusal });

      await settle();
      expect((await alice.post(`/v1/hooks/${hook.body.id}/fire`, {})).status).toBe(200);
    });

    it("an artifact's page is refused with the same error", async () => {
      const artifact = await alice.post(`/v1/bundles/${bundleId}/artifacts`, {
        name: "panel",
        description: "Runs the holder.",
        html: "<!doctype html><p>panel</p>",
      });
      expect(artifact.status).toBe(201);
      await start("hang");
      await start("hang");
      const answer = await agent.call("artifact_data", {
        artifact_id: artifact.body.id,
        op: "run_service",
        params: { id: "holder", action: "ok" },
      });
      expect(answer).toMatchObject({ ok: false, error: refusal });
    });

    it("a schedule counts against its owner: refused, it stays on and says why; the next firing works", async () => {
      const created = await alice.post(`/v1/bundles/${bundleId}/schedules`, { service: "holder", action: "ok", cron: "0 7 * * *" });
      expect(created.status).toBe(201);
      await start("hang");
      await start("hang");
      const before = await runCount();

      expect((await app.server.scheduler.fire(created.body.id)).kind).toBe("error");
      expect(await runCount()).toBe(before);
      const refused = (await alice.get(`/v1/schedules/${created.body.id}`)).body;
      expect(refused).toMatchObject({ enabled: true, lastRunId: null, lastError: refusal.message });

      await settle();
      expect((await app.server.scheduler.fire(created.body.id)).kind).toBe("started");
      expect((await alice.get(`/v1/schedules/${created.body.id}`)).body).toMatchObject({ enabled: true, lastError: null });
    });
  });

  describe("counting", () => {
    it("many simultaneous starts never pass the limit", async () => {
      const before = await runCount();
      const outcomes = await Promise.allSettled(Array.from({ length: 20 }, () => start("hang")));
      const refused = outcomes.filter((o) => o.status === "rejected");
      expect(refused).toHaveLength(20 - LIMIT);
      for (const r of refused) expect(r.reason).toMatchObject(refusal);
      expect(await runCount()).toBe(before + LIMIT);
    });

    it("counts over all bundles, and leaves another user alone", async () => {
      await start("hang");
      await start("hang", { bundle: otherBundleId });
      await expect(start("ok")).rejects.toMatchObject(refusal);
      await expect(start("ok", { bundle: otherBundleId })).rejects.toMatchObject(refusal);
      expect((await start("ok", { userId: bobId, waitMs: 5_000 })).status).toBe("succeeded");
    });

    it("0 turns it off", async () => {
      const unlimited = withLimit(0);
      const started = await Promise.all(Array.from({ length: 10 }, () => start("hang", { env: unlimited })));
      expect(started).toHaveLength(10);
    });

    it("a start refused for another reason takes no place", async () => {
      await start("hang");
      for (let i = 0; i < 3; i++) await expect(start("no-such-action")).rejects.toMatchObject({ code: "invalid_request" });
      expect((await start("ok", { waitMs: 5_000 })).status).toBe("succeeded");
    });
  });

  // With one place, each start below works only if the one before gave it back.
  describe("giving the place back", () => {
    it("after success, failure and a timeout", async () => {
      const one = withLimit(1);
      expect((await start("ok", { env: one, waitMs: 5_000 })).status).toBe("succeeded");
      expect((await start("boom", { env: one, waitMs: 5_000 })).status).toBe("failed");
      expect((await start("stuck", { env: one, waitMs: 5_000 })).error).toMatch(/timed out/);
      expect((await start("ok", { env: one, waitMs: 5_000 })).status).toBe("succeeded");
    });

    it("after a failed insert", async () => {
      const one = withLimit(1);
      const before = await runCount();
      await expect(start("ok", { env: { ...one, db: dbFailingTransaction(app.db, 1) } })).rejects.toThrow("the disk is full");
      expect(await runCount()).toBe(before);
      expect((await start("ok", { env: one, waitMs: 5_000 })).status).toBe("succeeded");
    });

    it("after a failed last write, though the row still says running", async () => {
      const one = withLimit(1);
      // Insert, `running`, then the outcome: the third transaction is the last write.
      const stranded = await start("ok", { env: { ...one, db: dbFailingTransaction(app.db, 3) }, waitMs: 5_000 });
      expect(stranded.status).toBe("running");
      expect((await start("ok", { env: one, waitMs: 5_000 })).status).toBe("succeeded");
      const { runs } = app.db.tables;
      await app.db.client.delete(runs).where(eq(runs.id, stranded.id));
    });

    it("not when wait_ms runs out: the run is still going", async () => {
      const one = withLimit(1);
      expect(["queued", "running"]).toContain((await start("hang", { env: one, waitMs: 50 })).status);
      await expect(start("ok", { env: one })).rejects.toMatchObject({ code: "too_many_requests", details: { limit: 1 } });
      await settle();
      expect((await start("ok", { env: one, waitMs: 5_000 })).status).toBe("succeeded");
    });
  });
});
