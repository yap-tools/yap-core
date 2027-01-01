/**
 * Runs: the always-async executor that turns a service call into a durable,
 * inspectable row.
 *
 * Every invocation goes the same way, whether the caller waits or not: a run
 * row is inserted `queued`, execution starts on a floating promise, and the
 * caller's optional `waitMs` merely decides how long it blocks before reading
 * the row back. That single path is what makes a long service call safe — a
 * caller that gives up (or an adapter that clamps the wait to its ceiling)
 * loses nothing but the wait; the run keeps going and the outcome lands on the
 * row for `getRun`/`listRuns` to pick up. Clamping `waitMs` is deliberately
 * *not* done here: adapters clamp what an agent asks for, while internal
 * callers (the legacy hook fire path) pass a wait longer than the action's own
 * budget so they always get back a terminal run.
 *
 * Three secrecy rules hold the services security model in place:
 *
 * - The service config is decrypted only inside execution, only in memory, and
 *   never reaches a returned record. For a split service that means its
 *   settings and secrets merged back into one object (serviceConfig.ts).
 * - A caller may supply only *unpinned* declared parameters; pinned values are
 *   merged in after the caller's half has been validated, so a pin can never
 *   be overridden or discovered by probing.
 * - A driver failure that is not already agent-safe (i.e. not a `YapError`,
 *   which the driver contract requires to be sanitized) is collapsed into a
 *   flat "run failed" — the underlying message can name a hidden host.
 *
 * Timeouts are the runner's business, not the driver's, and the runner *owns*
 * the budget rather than merely asking for it: one AbortController per run,
 * fired at `min(action.timeoutMs, config.runTimeoutCapMs)`, reaches the driver
 * as `ctx.signal`, and the driver's promise is raced against that deadline. A
 * driver that ignores its signal therefore still loses the race and still
 * lands a `failed` row; only its own in-flight work outlives the run. One
 * exception: an in-flight bundle write that has not yet settled defers the
 * row write until it does (see the attempt's `finally`, which awaits the
 * writer's drain unbounded, on purpose — audit integrity outweighs the tail
 * risk), so a write a signal-deaf driver truly cannot finish leaves the row
 * `running` rather than `failed` until boot recovery reclaims it. The egress
 * handle is likewise created and disposed here — one per run, released in a
 * `finally` at race end.
 *
 * One user can have only so many runs in flight
 * (`config.maxRunsInFlightPerUser`), over all bundles and whatever started
 * them: `runService` is the only way a run starts, so the limit sits there.
 * See `takePlace`.
 *
 * A service can have its runs' content cleared a set time after they finish
 * (`clear_runs_after`). The run takes its own copy of the setting at its start,
 * so a later change to the service, or its deletion, does not reach it, and
 * finishing it fixes the moment (`clears_at`). `toRecord`, which every read
 * goes through, hides params and result from that moment on; `clearDueRuns`
 * removes them from the row some time after.
 *
 * The outcome is serialized inside the attempt, not while writing the row: a
 * result JSON cannot represent (circular, BigInt) is the driver's bug and
 * becomes an ordinary failure, never a run stranded in `running`.
 */
import { and, desc, eq, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";

import type { BlobStore } from "../blob/index.js";
import type { YapConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { YapLogger } from "../logger.js";
import { getBundleContext, requireBundleCapability } from "./bundles.js";
import { createEgress, type Egress } from "./drivers/egress.js";
import type { DriverRegistry } from "./drivers/registry.js";
import type { DriverDefinition, RunContext } from "./drivers/types.js";
import { type ErrorCode, invalid, notFound, tooManyRequests, YapError } from "./errors.js";
import { currentOrigin, logged, transact, type Change, type ChangeOrigin } from "./events.js";
import { clampLimit, decodeCursor, toPage } from "./pagination.js";
import {
  createBundleReader,
  createBundleWriter,
  defaultDriverInlineFileCap,
  allowedActions,
  resolveActionParams,
  type ScopedBundleReader,
  type ScopedBundleWriter,
  type ServiceParamSpec,
  type ServicePins,
} from "./services.js";
import { configForRun, type StoredConfigColumns } from "./serviceConfig.js";
import type { Resolver } from "./ssrf.js";
import { newId, nowIso } from "./util.js";

export type RunStatus = "queued" | "running" | "succeeded" | "failed";

/** What started a run: the transport a caller came in on, the legacy hook
 *  fire path, or a schedule firing as its owner. */
export type RunSource = "mcp" | "rest" | "hook" | "schedule";

const TERMINAL: RunStatus[] = ["succeeded", "failed"];
/** "Still going": what boot recovery retires and what a schedule waits out. */
export const IN_FLIGHT: RunStatus[] = ["queued", "running"];

/** How many driver log lines one run keeps. See `execute` — nothing is persisted. */
const LOG_RING_SIZE = 200;

export interface RunRecord {
  id: string;
  /** Null once the service has been deleted — the run outlives it. */
  serviceId: string | null;
  /** Denormalized at creation so a deleted service still has a label. */
  serviceName: string;
  bundleId: string;
  action: string;
  status: RunStatus;
  /** Only what the caller supplied — pinned values are configuration and never
   *  land on the row. See `buildParams`. Empty once the run is cleared. */
  params: Record<string, string>;
  /** Null once the run is cleared. */
  result: unknown | null;
  error: string | null;
  /** The `YapError` code behind `error`, so a translating caller (the legacy
   *  fire surfaces) can re-throw the *driver's* verdict instead of guessing it
   *  back out of the message. Null unless the run failed. */
  errorCode: ErrorCode | null;
  writes: unknown[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** The user the run ran as. Null only on runs recorded before the column. */
  userId: string | null;
  /** Null only on runs recorded before the column. */
  source: RunSource | null;
  /** The schedule that started it; null for every other source, and once the
   *  schedule is deleted. */
  scheduleId: string | null;
  /** When `params` and `result` will be cleared. Only on a finished run of a
   *  service with `clear_runs_after`, and only until that moment. */
  clearsAt?: string;
  /** When they were cleared: the same moment, never the time of the sweep. Its
   *  presence tells a cleared result from one that was null. */
  clearedAt?: string;
}

export interface RunEnv {
  db: Db;
  blob: BlobStore;
  config: YapConfig;
  registry: DriverRegistry;
  resolver?: Resolver;
  fetchImpl?: typeof fetch;
  /** Operator-side sink for a failed run's detail — see `execute`. Optional so
   *  a bare in-process caller (tests, scripts) need not build one; a run that
   *  fails without it is simply undiagnosable, never broken. */
  logger?: YapLogger;
}

export interface ServiceRow {
  id: string;
  bundleId: string;
  name: string;
  driver: string;
  params: string;
  pins: string;
  actions: string | null;
  configEncrypted: string;
  settings: string | null;
  secretsEncrypted: string | null;
  /** Null while the service waits for a person's approval (serviceApprovals.ts). */
  approvedAt: string | null;
  /** Seconds from a run's finish until its content is cleared; null = never. */
  clearRunsAfter: number | null;
}

interface RunRow {
  id: string;
  bundleId: string;
  serviceId: string | null;
  serviceName: string;
  action: string;
  status: string;
  params: string;
  result: string | null;
  error: string | null;
  errorCode: string | null;
  writes: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  userId: string | null;
  source: string | null;
  scheduleId: string | null;
  clearsAt: string | null;
  clearedAt: string | null;
}

/**
 * When a run that finished at `finishedAt` is due to be cleared, or null if it
 * never is.
 */
function clearsAtFor(finishedAt: string, clearAfter: number | null): string | null {
  return clearAfter === null ? null : new Date(Date.parse(finishedAt) + clearAfter * 1000).toISOString();
}

/**
 * A row as the API shows it. A run that is due reads as cleared whether or not
 * `clearDueRuns` has reached it, so what a caller sees never depends on when
 * the sweep runs.
 */
function toRecord(row: RunRow): RunRecord {
  const due = row.clearsAt !== null && row.clearsAt <= nowIso();
  const clearedAt = row.clearedAt ?? (due ? row.clearsAt : null);
  return {
    id: row.id,
    serviceId: row.serviceId,
    serviceName: row.serviceName,
    bundleId: row.bundleId,
    action: row.action,
    status: row.status as RunStatus,
    params: clearedAt !== null ? {} : (JSON.parse(row.params) as Record<string, string>),
    result: clearedAt !== null || row.result === null ? null : (JSON.parse(row.result) as unknown),
    error: row.error,
    // The column is text; every value in it was written from a `YapError` code
    // by `execute`, so the narrowing is the row's own history, not a guess.
    errorCode: row.errorCode as ErrorCode | null,
    writes: JSON.parse(row.writes) as unknown[],
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    userId: row.userId,
    source: row.source as RunSource | null,
    scheduleId: row.scheduleId,
    ...(clearedAt !== null ? { clearedAt } : row.clearsAt !== null ? { clearsAt: row.clearsAt } : {}),
  };
}

async function readRun(db: Db, runId: string): Promise<RunRecord> {
  const { runs } = db.tables;
  const rows = await db.client.select().from(runs).where(eq(runs.id, runId));
  const row = rows[0];
  if (!row) throw notFound("run", runId);
  return toRecord(row);
}

/**
 * Resolves a service reference within one bundle: id first, then name (the
 * same order hooks used, so ids and names stay interchangeable everywhere).
 * An empty reference is the flattening mistake — declared values put where the
 * service name belongs — so it gets a shape-explaining error rather than a
 * bare not_found that reads as a wiring problem. The wording names no tool
 * parameter: this same message reaches `run_service`, the legacy `fire_hook`
 * alias, and REST, each of which spells that field differently.
 *
 * Exported for the legacy hook gate, which resolves the same way this does
 * (id, then name, within one bundle) before deciding whether the row it found
 * is a hook at all.
 */
export async function resolveServiceRow(db: Db, bundleId: string, ref: string | undefined): Promise<ServiceRow> {
  const wanted = ref?.trim();
  if (!wanted) {
    throw invalid(
      "no service specified — pass the service name or id (both are in load_bundle), and put the declared " +
        'values in the nested params object, e.g. {service: "notify", params: {message: "…"}}',
    );
  }
  const { services } = db.tables;
  const byId = await db.client
    .select()
    .from(services)
    .where(and(eq(services.bundleId, bundleId), eq(services.id, wanted)));
  const found =
    byId.length > 0
      ? byId
      : await db.client
          .select()
          .from(services)
          .where(and(eq(services.bundleId, bundleId), eq(services.name, wanted)));
  const service = found[0];
  if (!service) throw notFound("service", wanted);
  return service;
}

function driverFor(registry: DriverRegistry, service: ServiceRow): DriverDefinition {
  if (!registry.has(service.driver)) {
    throw invalid(
      `service "${service.name}" needs the "${service.driver}" driver, which is not installed on this server`,
    );
  }
  return registry.get(service.driver);
}

/**
 * Picks the action to run: an explicit name, or the only one there is. "There
 * is" means the service's allowed set (`allowedActions` — the same computation
 * the listing runs), not the driver's: a disabled action is unknown here, and
 * the hint lists only what the agent was shown. A service whose whole
 * allowlist has gone stale has nothing to run, and says so.
 */
function resolveAction(def: DriverDefinition, service: ServiceRow, requested?: string): string {
  const serviceName = service.name;
  const names = allowedActions(def, service.actions);
  if (names.length === 0) throw invalid(`service "${serviceName}" has no runnable actions`);
  const wanted = requested?.trim();
  if (wanted) {
    if (!names.includes(wanted)) {
      throw invalid(`unknown action "${wanted}" for service "${serviceName}" (available: ${names.join(", ")})`);
    }
    return wanted;
  }
  if (names.length === 1) return names[0]!;
  throw invalid(`service "${serviceName}" needs an action — one of: ${names.join(", ")}`);
}

/**
 * Parameter allowlisting — the safety hinge, inherited from fireHook. Supplied
 * values must match the *callable* specs exactly: pinned names are not among
 * them, so naming one is an explicit error rather than a silent override, and
 * the pinned values are merged only once the caller's half has been validated.
 *
 * Which specs are the action's, and which pins are its own, is
 * `resolveActionParams` — the same computation the agent-visible listing runs,
 * so what an agent is shown and what the runner accepts cannot diverge.
 *
 * The two halves are kept apart on the way out. `params` is the caller's own
 * set and is the only one that reaches the run row: a pin is configuration —
 * a fixed recipient, an embedded token — and echoing it back on a record any
 * `run_services` holder can read would hand it to exactly the caller pins
 * exist to keep it from. `values` is the merged set, which lives only as long
 * as the driver call.
 */
function buildParams(
  def: DriverDefinition,
  service: ServiceRow,
  action: string,
  supplied: Record<string, unknown>,
): { params: Record<string, string>; values: Record<string, string>; pinnedNames: string[] } {
  const { callable, pinned } = resolveActionParams(
    def,
    action,
    JSON.parse(service.params) as ServiceParamSpec[],
    JSON.parse(service.pins) as ServicePins,
  );

  const values: Record<string, string> = {};
  for (const key of Object.keys(supplied)) {
    if (Object.hasOwn(pinned, key)) throw invalid(`parameter "${key}" is fixed by this service configuration`);
    if (!callable.some((spec) => spec.name === key)) {
      throw invalid(`unknown parameter "${key}" (declared: ${callable.map((s) => s.name).join(", ") || "none"})`);
    }
    const value = supplied[key];
    if (value === null || value === undefined) continue;
    if (typeof value === "object") throw invalid(`parameter "${key}" must be a scalar`);
    values[key] = String(value);
  }
  for (const spec of callable) {
    if (spec.required && values[spec.name] === undefined) {
      throw invalid(`required parameter "${spec.name}" is missing`);
    }
  }
  const merged = { ...values };
  for (const [name, value] of Object.entries(pinned)) merged[name] = String(value);
  return { params: values, values: merged, pinnedNames: Object.keys(pinned) };
}

/**
 * Everything `runService` decides before it writes a row: the action, and the
 * caller's parameters checked against that action's callable specs. Exported
 * so a schedule validates its stored action and params at write time by the
 * very same computation a run does at fire time.
 */
/**
 * A service written over MCP, or over REST with an OAuth token or a scoped
 * key, stays off until a person approves it
 * (serviceApprovals.ts). Checked here, the one gate every run and every
 * schedule goes through, before anything else about the call: an agent that
 * wrote the service learns it must ask for approval, not that its params are off.
 */
function requireApproved(service: ServiceRow): void {
  if (service.approvedAt) return;
  throw new YapError(
    "forbidden",
    `service "${service.name}" is waiting for approval: it was written or changed by an agent or an app, and it does not run ` +
      "until a person who holds edit_services on this bundle approves it (approval_request gives them the page)",
  );
}

export function prepareRun(
  registry: DriverRegistry,
  service: ServiceRow,
  requestedAction: string | undefined,
  supplied: Record<string, unknown>,
): { def: DriverDefinition; action: string } & ReturnType<typeof buildParams> {
  requireApproved(service);
  const def = driverFor(registry, service);
  const action = resolveAction(def, service, requestedAction);
  return { def, action, ...buildParams(def, service, action, supplied) };
}

interface Job {
  runId: string;
  userId: string;
  bundleId: string;
  /** For the operator-side failure line only — the row already carries it. */
  serviceName: string;
  def: DriverDefinition;
  action: string;
  values: Record<string, string>;
  pinnedNames: string[];
  /** The service's stored config columns; turned into the driver's config by
   *  `configForRun` once the run starts. */
  storedConfig: StoredConfigColumns;
  /** Whoever started the run: its status changes are logged as theirs. */
  origin: ChangeOrigin;
  /** The run's own copy of the service's `clear_runs_after`. */
  clearAfter: number | null;
}

/** A run's status change, for the change log. */
const statusChange = (job: Pick<Job, "runId" | "bundleId">, status: RunStatus): Change => ({
  kind: "run",
  op: "status",
  entityId: job.runId,
  bundleId: job.bundleId,
  status,
});

/**
 * What `attempt` hands back. The success payload is already JSON *text*:
 * serializing inside the attempt is what keeps a non-serializable driver
 * result from throwing during the row write, where it would be swallowed and
 * leave the run `running` forever.
 *
 * `writes` rides along with both endings on purpose: a run that failed halfway
 * may still have written, and that half has to reach the audit column.
 *
 * A failure carries the driver's `YapError` code alongside its message. That
 * code is the only faithful record of *what kind* of failure it was: by the
 * time a legacy fire surface translates the run back into a thrown error, the
 * message alone is just prose, and guessing a code out of it (as the old
 * regex-matching translators did) turns a rejected header into a 500.
 *
 * `logs` is the run's log ring. It rides out of the attempt for the operator
 * log in `execute` and goes nowhere near the row.
 */
type Failure = { status: "failed"; error: string; errorCode: ErrorCode };
type Ending = { status: "succeeded"; result: string } | Failure;
type Outcome = Ending & { writes: unknown[]; logs: string[] };

const timedOutMessage = (budgetMs: number): string => `run timed out after ${budgetMs}ms`;

/**
 * The one sanctioned way for an out-of-tree driver to put words on the row:
 * `failureOf` below keeps a YapError verbatim, and this is how a driver that
 * imports nothing from Yap makes one. Drivers are plain JS, so the code is
 * checked at runtime too — anything but the two caller-fault verdicts is
 * `invalid_request`, never a code the driver has no business claiming.
 */
const driverFail: RunContext["fail"] = (message, code) =>
  new YapError(code === "not_found" ? "not_found" : "invalid_request", String(message));

/** Turns whatever the driver threw into one agent-safe line plus its code. */
function failureOf(
  err: unknown,
  timedOut: boolean,
  budgetMs: number,
  log: (m: string) => void,
): { error: string; errorCode: ErrorCode } {
  // Only the runner's own deadline may claim a timeout. A driver that throws
  // its own AbortError while the budget is still live — an internal race of its
  // own, a caller-side abort it invented — is an ordinary failure; saying
  // "timed out" there would misreport it (and quote a budget that never fired).
  // The deadline is the runner's fault, not the caller's: "internal".
  if (timedOut) return { error: timedOutMessage(budgetMs), errorCode: "internal" };
  // The driver contract requires a YapError's message to be agent-safe (the
  // http driver, for instance, collapses SSRF and transport errors itself), and
  // its code to be the honest verdict — so both are kept verbatim.
  if (err instanceof YapError) return { error: err.message, errorCode: err.code };
  // Anything else can carry internals — a hidden host, a stack, a stray
  // secret — so it goes to the log ring and never to the row.
  log(`unexpected driver failure: ${String((err as Error | undefined)?.message ?? err)}`);
  return { error: "run failed", errorCode: "internal" };
}

/** Runs the driver under the run's budget. Never throws; returns the outcome. */
async function attempt(env: RunEnv, job: Job): Promise<Outcome> {
  const { db, config } = env;
  const { runs } = db.tables;
  const budgetMs = Math.min(job.def.actions[job.action]!.timeoutMs, config.runTimeoutCapMs ?? Number.POSITIVE_INFINITY);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budgetMs);

  // v1 keeps driver log lines in memory for the duration of the run only:
  // nothing is persisted, so a driver cannot use `log` to write an unbounded
  // (or secret-bearing) trail into the database. The ring exists so a failure
  // detail has somewhere to go instead of the agent-visible error column.
  const logs: string[] = [];
  const log = (message: string): void => {
    logs.push(message);
    if (logs.length > LOG_RING_SIZE) logs.shift();
  };

  // The bundle I/O trail this run leaves behind. The reader and writer append
  // metadata to it; it lands on the row whichever way the run ends.
  const writes: unknown[] = [];

  let egress: Egress | null = null;
  let reader: ScopedBundleReader | null = null;
  let writer: ScopedBundleWriter | null = null;
  try {
    await logged(
      db,
      (tx) => tx.update(runs).set({ status: "running", startedAt: nowIso() }).where(eq(runs.id, job.runId)),
      statusChange(job, "running"),
    );
    // The decrypted config exists only here, only in memory.
    // For a split service that is settings and secrets merged back into the
    // one object the driver always got (serviceConfig.ts).
    const serviceConfig: unknown = configForRun(job.storedConfig, config.masterKey);
    egress = job.def.egress ? createEgress(config, env.resolver, env.fetchImpl) : null;
    // A reader exists only when the driver declared at least one read surface;
    // individual undeclared reader methods reject on the handle itself.
    reader = job.def.reads?.files || job.def.reads?.items
      ? createBundleReader(db, env.blob, job.bundleId, job.def.reads, defaultDriverInlineFileCap(config), (entry) => writes.push(entry))
      : null;
    // Undeclared write surfaces are simply not reachable: no handle, no door.
    // The writer is scoped to *this run's* bundle at construction, so a driver
    // has no way to point it at another one.
    writer = job.def.writes?.items || job.def.writes?.files
      ? createBundleWriter(db, env.blob, config, job.userId, job.bundleId, job.def.writes, (entry) => writes.push(entry))
      : null;
    const running = job.def.run({
      config: serviceConfig,
      action: job.action,
      params: job.values,
      pinned: job.pinnedNames,
      egress,
      reader,
      writer,
      signal: controller.signal,
      log,
      fail: driverFail,
    });
    // Losing the race orphans this promise while the driver is still working,
    // so neuter it up front: a late settlement is discarded (the row is already
    // written), and a late *rejection* can never surface as an unhandled one.
    void running.then(() => {}).catch(() => {});
    // `ctx.signal` is a request; this race is the enforcement. Awaiting the
    // driver alone would let one that never checks its signal hold the run open
    // forever — row stuck `running`, egress never disposed.
    const result = await Promise.race([running, abortedBy(controller.signal)]);
    // The driver may also have *won* the race by resolving after the deadline
    // already fired. The run is over either way: a late success is a timeout.
    if (timedOut) {
      return { status: "failed", error: timedOutMessage(budgetMs), errorCode: "internal", writes, logs };
    }
    return { ...serialize(result, log), writes, logs };
  } catch (err) {
    return { status: "failed", ...failureOf(err, timedOut, budgetMs, log), writes, logs };
  } finally {
    clearTimeout(timer);
    // Same reason the egress handle is disposed: a signal-deaf driver is still
    // running, and a write it lands now would never reach the audit column.
    // Awaited, and awaited *here*: closing refuses new writes at once and then
    // drains the ones already in flight, so their audit entries are pushed onto
    // `writes` before this attempt resolves and `execute` serializes it. An
    // item that landed can therefore never be missing from the run's trail.
    await reader?.close();
    await writer?.close();
    if (egress) {
      try {
        // Safe even while a signal-ignoring driver still holds the handle:
        // dispose poisons it, so the rogue call fails rather than escaping the
        // guard. Whatever socket work such a driver has already started is its
        // own leak — the driver contract is to honour `ctx.signal`.
        await egress.dispose();
      } catch {
        // Pool teardown is best-effort; it must not change the run's outcome.
      }
    }
  }
}

/**
 * A promise that rejects when `signal` aborts and never settles otherwise —
 * the deadline's side of the race in `attempt`.
 */
function abortedBy(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fail = (): void => reject(Object.assign(new Error("run budget elapsed"), { name: "AbortError" }));
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

/**
 * JSON-encodes a driver result. A value JSON cannot represent (circular,
 * BigInt) is the driver's bug: it fails the run with a message that quotes
 * nothing of the value, rather than throwing where it would strand the row.
 */
function serialize(result: unknown, log: (m: string) => void): Ending {
  try {
    // `?? "null"` covers the values JSON drops outright (a function, a bare
    // undefined): the run succeeded, it just has no result to show.
    return { status: "succeeded", result: JSON.stringify(result ?? null) ?? "null" };
  } catch (err) {
    log(`result serialization failed: ${String((err as Error | undefined)?.message ?? err)}`);
    return { status: "failed", error: "run result could not be serialized", errorCode: "internal" };
  }
}

/**
 * The one place a failed run's detail is readable.
 *
 * The row deliberately says as little as it can — "run failed" is what an agent
 * gets, because the real cause can name a hidden host, quote a stored value, or
 * carry a stack. That is right for the agent and useless for the operator, who
 * is left with a failed run and nothing to debug it with. So the same failure
 * is written once to the server log, where the audience is the operator: the
 * run's identity, the driver's verdict, and the run's log ring — every line the
 * driver put there, including the raw cause `failureOf` and the http driver
 * kept off the row.
 *
 * One line per failed run, and nothing here ever flows back into the record.
 */
function logFailure(env: RunEnv, job: Job, outcome: Failure & { logs: string[] }): void {
  if (!env.logger) return;
  const detail = outcome.logs.length > 0 ? outcome.logs.map((line) => `\n    ${line}`).join("") : "";
  env.logger.warn(
    `run ${job.runId} failed: service "${job.serviceName}" action "${job.action}" ` +
      `[${outcome.errorCode}] ${outcome.error}${detail}`,
  );
}

/** The floating half of a run: never rejects, always lands on the row. */
async function execute(env: RunEnv, job: Job): Promise<void> {
  const outcome = await attempt(env, job);
  if (outcome.status === "failed") logFailure(env, job, outcome);
  const { runs } = env.db.tables;
  const finishedAt = nowIso();
  try {
    await transact(
      env.db,
      function* (tx, record) {
        yield tx
          .update(runs)
          .set({
            status: outcome.status,
            ...(outcome.status === "succeeded"
              ? { result: outcome.result }
              : { error: outcome.error, errorCode: outcome.errorCode }),
            writes: JSON.stringify(outcome.writes),
            finishedAt,
            clearsAt: clearsAtFor(finishedAt, job.clearAfter),
          })
          .where(eq(runs.id, job.runId));
        record(statusChange(job, outcome.status));
      },
      { origin: job.origin },
    );
  } catch {
    // Only a genuine write failure can land here now — the outcome was already
    // serialized inside `attempt`. The row is the only channel there is; if the
    // write fails the run stays `running` and boot recovery will retire it.
  }
}

/**
 * The adapters' clamp on a caller's requested wait, in one place because the
 * split it implements is subtle: `runService` uses `waitMs` raw, deliberately,
 * so an internal caller (the legacy fire path) can wait past the cap to keep
 * its synchronous contract — while an agent's or client's ask is untrusted
 * input that would otherwise pin a request open for as long as it liked. So
 * every adapter clamps, and the core never does.
 *
 * `Math.floor`/`Math.max` are here rather than at each adapter because the
 * clamp must be total: REST's zod has already narrowed to a non-negative
 * integer, but MCP's coercion (which stays at that adapter, where its error
 * message belongs) has only established that the number is finite.
 */
export function clampRunWait(config: YapConfig, value: number): number {
  return Math.min(Math.max(0, Math.floor(value)), config.runWaitCapMs);
}

/** Resolves when `promise` settles or `ms` elapses, whichever comes first. */
async function raceWithTimer(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([promise, waited]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs in flight per user id, the user being the one the run runs as. It
 * belongs to the process, not to a caller's `RunEnv`, so every surface shares
 * it. A restart starts from zero, which fits boot recovery: no run survives
 * one. Several processes on one database each keep their own count.
 */
const inFlight = new Map<string, number>();

/**
 * Takes a place among the user's runs in flight, or refuses with 429. Returns
 * the function that gives it back; call it exactly once. Synchronous on
 * purpose: with no `await` between the check and the count, two starts at the
 * same moment cannot both take the last place.
 */
function takePlace(userId: string, limit: number): () => void {
  const mine = inFlight.get(userId) ?? 0;
  if (limit > 0 && mine >= limit) {
    throw tooManyRequests(
      `too many runs in flight for this user (at most ${limit}): wait for a run to finish, then try again`,
      { limit },
    );
  }
  inFlight.set(userId, mine + 1);
  return () => {
    const left = inFlight.get(userId)! - 1;
    if (left > 0) inFlight.set(userId, left);
    else inFlight.delete(userId);
  };
}

/**
 * Starts a run. Returns as soon as `waitMs` elapses or the run finishes,
 * whichever is first — so the returned record may still be `queued`/`running`
 * and the caller polls `getRun`. `waitMs` is used raw: adapters clamp it to
 * `config.runWaitCapMs`, internal callers deliberately exceed the cap.
 *
 * Refused with `too_many_requests`, before a row exists, when the user already
 * has `config.maxRunsInFlightPerUser` runs in flight. The place is held until
 * execution ends, not until this returns.
 */
export async function runService(
  env: RunEnv,
  userId: string,
  bundleId: string,
  input: {
    service: string;
    action?: string;
    params?: Record<string, unknown>;
    waitMs?: number;
    /** Recorded on the row; every caller says where it came from. */
    source: RunSource;
    /** Set by the scheduler only. */
    scheduleId?: string;
  },
): Promise<RunRecord> {
  const { db } = env;
  const bundleCtx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "run_services", bundleCtx);

  const service = await resolveServiceRow(db, bundleId, input.service);
  const { def, action, params, values, pinnedNames } = prepareRun(env.registry, service, input.action, input.params ?? {});

  const runId = newId();
  const { runs } = db.tables;
  const origin = currentOrigin();
  const row = {
    id: runId,
    bundleId,
    serviceId: service.id,
    serviceName: service.name,
    action,
    status: "queued",
    // The caller's half only. Pins are configuration — the merged set exists
    // just long enough to reach the driver and is never written down, so a run
    // record cannot become a read-back channel for a pinned secret.
    params: JSON.stringify(params),
    writes: "[]",
    createdAt: nowIso(),
    userId,
    source: input.source,
    scheduleId: input.scheduleId ?? null,
    clearAfter: service.clearRunsAfter,
  };
  const givePlaceBack = takePlace(userId, env.config.maxRunsInFlightPerUser);
  try {
    await logged(db, (tx) => tx.insert(runs).values(row), {
      kind: "run",
      op: "create",
      entityId: runId,
      bundleId,
      spaceId: bundleCtx.space.id,
      status: "queued",
    });
  } catch (err) {
    givePlaceBack();
    throw err;
  }

  // Floating on purpose: the wait window must be honoured even for a run that
  // outlives it. `execute` swallows every outcome into the row, so this
  // promise can never reject unhandled.
  const execution = execute(env, {
    runId,
    userId,
    bundleId,
    serviceName: service.name,
    def,
    action,
    values,
    pinnedNames,
    storedConfig: {
      configEncrypted: service.configEncrypted,
      settings: service.settings,
      secretsEncrypted: service.secretsEncrypted,
    },
    origin,
    clearAfter: service.clearRunsAfter,
  })
    .catch(() => {
      // `execute` funnels everything into the row and does not reject; this is
      // the belt-and-braces that keeps an unawaited run from ever surfacing as
      // an unhandled rejection.
    })
    .finally(givePlaceBack);
  if (input.waitMs !== undefined && input.waitMs > 0) await raceWithTimer(execution, input.waitMs);
  return await readRun(db, runId);
}

/**
 * Reads one run. Existence hiding here is about the *run*: an id that does not
 * exist and a run living in a bundle the caller cannot see must be
 * indistinguishable, and neither may name the bundle — the bundle-level
 * not_found would hand an outsider a bundle id it was never allowed to learn.
 * A genuine 403 still passes through unchanged: per the bundle-existence
 * convention, a caller who already has a foothold in the bundle gets the
 * informative "missing capability run_services" rather than a 404.
 */
export async function getRun(env: RunEnv, userId: string, runId: string): Promise<RunRecord> {
  const record = await readRun(env.db, runId);
  await requireRunServicesOn(env.db, userId, record.bundleId, () => notFound("run", runId));
  return record;
}

/**
 * Reads one run of a named bundle. The capability is checked on that bundle
 * first, so without it every run id is refused alike; with it, a run of another
 * bundle is not found, in the words of an id that does not exist, whatever the
 * caller may do over there.
 */
export async function getRunInBundle(env: RunEnv, userId: string, bundleId: string, runId: string): Promise<RunRecord> {
  await requireBundleCapability(env.db, userId, "run_services", await getBundleContext(env.db, bundleId));
  const record = await readRun(env.db, runId);
  if (record.bundleId !== bundleId) throw notFound("run", runId);
  return record;
}

/**
 * The `run_services` gate for a record read by its own id (a run, a
 * schedule), with that record's existence hiding: a caller who cannot see the
 * bundle gets `hidden()` — a 404 naming the record, never the bundle — while
 * one with a foothold there but not the capability gets the informative 403.
 */
export async function requireRunServicesOn(
  db: Db,
  userId: string,
  bundleId: string,
  hidden: () => YapError,
): Promise<void> {
  try {
    await requireBundleCapability(db, userId, "run_services", await getBundleContext(db, bundleId));
  } catch (err) {
    if (err instanceof YapError && err.code === "not_found") throw hidden();
    throw err;
  }
}

export async function listRuns(
  env: RunEnv,
  userId: string,
  bundleId: string,
  /** `limit` arrives as a raw query string from REST and as a number from
   *  in-process callers; `clampLimit` accepts either. */
  opts: { service?: string; cursor?: string; limit?: number | string },
): Promise<{ data: RunRecord[]; nextCursor: string | null }> {
  const { db } = env;
  const bundleCtx = await getBundleContext(db, bundleId);
  await requireBundleCapability(db, userId, "run_services", bundleCtx);

  const conditions = [eq(db.tables.runs.bundleId, bundleId)];
  // A blank filter is "no filter" — an empty `?service=` should not read as
  // the flattening mistake resolveService warns about.
  if (opts.service !== undefined && opts.service.trim() !== "") {
    const service = await resolveServiceRow(db, bundleId, opts.service);
    conditions.push(eq(db.tables.runs.serviceId, service.id));
  }

  const limit = clampLimit(opts.limit);
  const offset = decodeCursor(opts.cursor);
  const { runs } = db.tables;
  const rows = await db.client
    .select()
    .from(runs)
    .where(and(...conditions))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(limit + 1)
    .offset(offset);

  const page = toPage(rows, offset, limit);
  return { data: page.data.map(toRecord), nextCursor: page.nextCursor };
}

/**
 * Boot housekeeping: a run that was in flight when the process died has no one
 * left to finish it, so it is retired rather than left to look live forever.
 *
 * This assumes a single yap process owns the database — running it while
 * another instance is live would kill that instance's in-flight runs, since
 * "in flight" and "abandoned" look identical from the row.
 *
 * The status condition is repeated on the UPDATE rather than trusting the ids
 * the SELECT returned: between the two statements a run can legitimately reach
 * a terminal state (this runs at boot, and boot is exactly when a listener may
 * already be accepting calls), and flipping a run that just *succeeded* to
 * "failed" would be a lie written over a good result. Which is also why
 * serve.ts recovers before it starts the server: the window should not exist in
 * the first place, and the condition is what makes it harmless if it does.
 */
export async function recoverInterruptedRuns(db: Db): Promise<number> {
  const { runs } = db.tables;
  const stranded = await db.client
    .select({ id: runs.id, clearAfter: runs.clearAfter })
    .from(runs)
    .where(inArray(runs.status, IN_FLIGHT));
  if (stranded.length === 0) return 0;
  // One UPDATE per clearing time, since that decides the row's clears_at.
  const idsByClearAfter = new Map<number | null, string[]>();
  for (const { id, clearAfter } of stranded) {
    const ids = idsByClearAfter.get(clearAfter);
    if (ids) ids.push(id);
    else idsByClearAfter.set(clearAfter, [id]);
  }
  const finishedAt = nowIso();
  // `returning()` is portable across both adapters (see files.ts's single-use
  // upload claim), so the ids the UPDATE actually touched come back from the
  // UPDATE itself — no third statement, and no inferring the count from a
  // re-SELECT. A candidate missing from this list is one the status guard
  // skipped because it raced to a terminal state after the SELECT above.
  const recovered = await transact(
    db,
    function* (tx, record) {
      const rows: { id: string; bundleId: string }[] = [];
      for (const [clearAfter, ids] of idsByClearAfter) {
        const updated: { id: string; bundleId: string }[] = yield tx
          .update(runs)
          .set({
            status: "failed",
            error: "interrupted by server restart",
            errorCode: "internal",
            finishedAt,
            clearsAt: clearsAtFor(finishedAt, clearAfter),
          })
          .where(and(inArray(runs.id, ids), inArray(runs.status, IN_FLIGHT)))
          .returning({ id: runs.id, bundleId: runs.bundleId });
        rows.push(...updated);
      }
      record(...rows.map((r) => statusChange({ runId: r.id, bundleId: r.bundleId }, "failed")));
      return rows;
    },
    { origin: { source: "system", actorUserId: null } },
  );
  return recovered.length;
}

/**
 * Clearing sweep: removes params and result from every run that is due. Reads
 * already show those runs as cleared (`toRecord`), so this changes what the
 * database holds and not what a caller sees, and it logs no event: a run event
 * would say again that the run finished.
 */
export async function clearDueRuns(db: Db): Promise<number> {
  const { runs } = db.tables;
  const cleared = await db.client
    .update(runs)
    .set({ params: "{}", result: null, clearedAt: sql`${runs.clearsAt}`, clearsAt: null })
    .where(lte(runs.clearsAt, nowIso()))
    .returning({ id: runs.id });
  return cleared.length;
}

/** Retention sweep: finished runs older than the window are deleted. */
export async function pruneRuns(db: Db, retentionDays: number, nowMs?: number): Promise<number> {
  const { runs } = db.tables;
  const cutoff = new Date((nowMs ?? Date.now()) - retentionDays * 86_400_000).toISOString();
  const where = and(inArray(runs.status, TERMINAL), isNotNull(runs.finishedAt), lt(runs.finishedAt, cutoff));
  // One statement: the rows are chosen and deleted under the same predicate,
  // and `returning()` (portable across both adapters) counts them.
  const deleted = await db.client.delete(runs).where(where).returning({ id: runs.id });
  return deleted.length;
}
