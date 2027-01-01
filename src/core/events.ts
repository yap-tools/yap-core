/**
 * The change log: an append-only `events` table with one row per change to
 * bundle content (items, files, docs, artifacts, assets, item-types, services, schedules, runs)
 * and to the bundles and spaces that hold it. A client that wants to react to
 * changes reads it with a cursor instead of polling every list.
 *
 * Three rules hold it together:
 *
 * - **Same transaction.** A write and its events commit together or not at
 *   all: every logged write runs through `transact`, which inserts the events
 *   at the end of the write's own transaction. A rolled-back write leaves no
 *   event, and a committed write always has one.
 * - **No payloads.** An event names what changed (ids, the field names of an
 *   update, a run's new status) and never a value. A reader refetches through
 *   the normal API, which applies that reader's permissions.
 * - **Notify after commit.** Once the transaction has committed, the new ids
 *   go to the in-process listeners (`onEvents`). Never before: a listener that
 *   reads back must find the rows. On Postgres the transaction also sends
 *   `NOTIFY yap_events`, which Postgres delivers to other processes only on
 *   commit (the live feed, eventFeed.ts, listens for it).
 *
 * Who made a change rides AsyncLocalStorage (`runWithOrigin`), set where a
 * change enters the process: the MCP tool wrapper, the REST handler wrapper,
 * a schedule firing, a driver's write-back. A write with no origin is the
 * system's (`source: "system"`, no actor), as boot housekeeping is.
 *
 * Ordering across processes. Several processes may share one Postgres
 * database, and two writers can take ids 10 and 11 and commit 11 first. A
 * reader that took 11 and moved its cursor past 10 would never see 10. Two
 * things stop that:
 *
 * - every transaction that writes events takes one transaction-scoped
 *   advisory lock just before inserting them, as its last statement, and
 *   holds it to commit. Ids are therefore handed out in commit order; the lock
 *   covers only the insert and the commit, not the write before it.
 * - `readEvents` returns rows in id order only up to the first whose writing
 *   transaction (`xid`) is not older than the oldest transaction still
 *   running (`pg_snapshot_xmin`). That also covers a writer that skipped the
 *   lock. It stops there rather than skipping the row: a writer that took its
 *   xid early can still commit the next id after a later one has committed.
 *
 * SQLite has one writer and serialised commits, so its ids are in commit
 * order by construction.
 *
 * Not logged here: grants, access keys, users, OAuth clients and tokens (they
 * are not bundle content). A grant change raises an unlogged in-process
 * signal instead (`onGrantsChanged`), for listeners that cache permissions.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";

import { and, asc, getTableColumns, inArray, lte, max, min, or, sql, type SQL } from "drizzle-orm";

import type { Db, DbClient } from "../db/index.js";
import { nowIso } from "./util.js";

export const EVENT_KINDS = ["item", "file", "doc", "artifact", "asset", "item_type", "service", "schedule", "run", "bundle", "space"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type EventOp = "create" | "update" | "delete" | "status";
/** Where a change came from. The CLI talks to the server over HTTP, so it arrives as `rest`. */
export type EventSource = "mcp" | "rest" | "schedule" | "driver" | "system";

export interface ChangeOrigin {
  source: EventSource;
  /** The user the change was made as; null for the system. */
  actorUserId: string | null;
}

/** One change, as a write describes it. */
export interface Change {
  kind: EventKind;
  op: EventOp;
  entityId: string;
  /** Null for a space-level event. */
  bundleId: string | null;
  /** Looked up from the bundle when left out. A write that deletes the bundle
   *  (or a space) in the same transaction must give it. */
  spaceId?: string;
  /** Items only. */
  itemTypeId?: string;
  /** The changed field or property names of an update. */
  fields?: string[];
  /** Runs only: the run's new status. */
  status?: string;
}

/** One row of the log, as `readEvents` returns it. */
export interface ChangeEvent {
  id: number;
  at: string;
  spaceId: string;
  bundleId: string | null;
  kind: EventKind;
  op: EventOp;
  entityId: string;
  itemTypeId: string | null;
  fields: string[] | null;
  status: string | null;
  actorUserId: string | null;
  source: EventSource;
}

// ---- Origin -----------------------------------------------------------------

const SYSTEM: ChangeOrigin = { source: "system", actorUserId: null };
const origins = new AsyncLocalStorage<ChangeOrigin>();

/** Runs `fn` with every change it makes attributed to `origin`, including work it schedules. */
export function runWithOrigin<T>(origin: ChangeOrigin, fn: () => T): T {
  return origins.run(origin, fn);
}

export function currentOrigin(): ChangeOrigin {
  return origins.getStore() ?? SYSTEM;
}

// ---- Writing ----------------------------------------------------------------

/** Rows per INSERT: 12 columns each stays well inside both dialects' bind limits. */
const INSERT_CHUNK = 500;
/** The advisory lock key that puts event ids in commit order on Postgres. */
const EVENTS_LOCK_KEY = 0x7961_7065; // "yape"

/** Collects the changes a write records; `transact` inserts them. */
export type RecordChanges = (...changes: Change[]) => void;

/**
 * Runs `fn` as one transaction (Db.transaction) and logs the changes it
 * records in that same transaction, after its own statements. Listeners hear
 * about the new events once it has committed.
 */
export async function transact<T>(
  db: Db,
  fn: (tx: DbClient, record: RecordChanges) => Generator<unknown, T, any>,
  opts: { origin?: ChangeOrigin } = {},
): Promise<T> {
  const origin = opts.origin ?? currentOrigin();
  let ids: number[] = [];
  const result = await db.transaction(function* (tx) {
    const changes: Change[] = [];
    const value = yield* fn(tx, (...c) => changes.push(...c));
    ids = yield* insertEvents(db, tx, changes, origin);
    return value;
  });
  announce(db, ids);
  return result;
}

/** An insert, update or delete builder: all three can return the rows they touched. */
type Returning = { returning(): unknown };

/**
 * A one-statement write and its events, in one transaction. The events are
 * recorded only when the statement touched a row: an update or delete that
 * lost a race (its row, or its whole bundle, deleted meanwhile) logs nothing.
 */
export function logged(db: Db, query: (tx: DbClient) => Returning, ...changes: Change[]): Promise<void> {
  return transact(db, function* (tx, record) {
    const touched: unknown[] = yield query(tx).returning();
    if (touched.length > 0) record(...changes);
  });
}

/**
 * Inserts the events for `changes` inside a transaction the caller runs
 * (Db.transaction), as its last statement: on Postgres it takes the lock that
 * puts ids in commit order, held until that transaction ends. The caller
 * announces the returned ids once it has committed. `transact` does all of
 * this; use this only where a write cannot go through it.
 */
export function* insertEvents(db: Db, tx: DbClient, changes: Change[], origin: ChangeOrigin): Generator<unknown, number[], any> {
  if (changes.length === 0) return [];
  if (db.dialect === "pg") {
    yield (tx as unknown as { execute(q: SQL): Promise<unknown> }).execute(sql`SELECT pg_advisory_xact_lock(${EVENTS_LOCK_KEY})`);
  }
  const { events, bundles } = db.tables;
  const at = nowIso();
  const ids: number[] = [];
  for (let i = 0; i < changes.length; i += INSERT_CHUNK) {
    const rows = changes.slice(i, i + INSERT_CHUNK).map((c) => ({
      at,
      spaceId: c.spaceId ?? sql`(SELECT ${bundles.spaceId} FROM ${bundles} WHERE ${bundles.id} = ${c.bundleId})`,
      bundleId: c.bundleId,
      kind: c.kind,
      op: c.op,
      entityId: c.entityId,
      itemTypeId: c.itemTypeId ?? null,
      fields: c.fields ? JSON.stringify(c.fields) : null,
      status: c.status ?? null,
      actorUserId: origin.actorUserId,
      source: origin.source,
    }));
    const inserted: { id: number }[] = yield tx.insert(events).values(rows).returning({ id: events.id });
    ids.push(...inserted.map((r) => Number(r.id)));
  }
  if (db.dialect === "pg") {
    // Wakes the live feed in every process sharing the database. Postgres
    // holds a NOTIFY until its transaction commits and drops it on rollback,
    // so listeners hear only of committed events.
    yield (tx as unknown as { execute(q: SQL): Promise<unknown> }).execute(
      sql`SELECT pg_notify(${EVENTS_CHANNEL}, ${String(Math.max(...ids))})`,
    );
  }
  return ids;
}

/** The Postgres channel that announces committed events to every process (payload: the highest new id). */
export const EVENTS_CHANNEL = "yap_events";

// ---- Listening --------------------------------------------------------------

/** One emitter per database handle: tests and tools may open several in one process. */
const emitters = new WeakMap<Db, EventEmitter>();

function emitterOf(db: Db): EventEmitter {
  let emitter = emitters.get(db);
  if (!emitter) {
    emitter = new EventEmitter();
    emitter.setMaxListeners(0);
    emitters.set(db, emitter);
  }
  return emitter;
}

/**
 * Calls each listener in turn, each in its own try: the write it reports has
 * already committed, so a listener that throws must neither fail that write
 * (its caller would undo work that landed, such as a file's bytes) nor keep
 * the listeners after it from hearing.
 */
function emitSafely(emitter: EventEmitter, name: string, ...args: unknown[]): void {
  for (const listener of emitter.listeners(name)) {
    try {
      (listener as (...a: unknown[]) => void)(...args);
    } catch {
      // A listener's failure is its own; see above.
    }
  }
}

/** Tells this process's listeners about committed events. */
export function announce(db: Db, ids: number[]): void {
  if (ids.length > 0) emitSafely(emitterOf(db), "events", ids);
}

/**
 * Calls `listener` with the ids of the events each committed write added, in
 * this process. Writes from another process sharing the database are not
 * heard: read the log for those. Returns the unsubscribe function.
 */
export function onEvents(db: Db, listener: (ids: number[]) => void): () => void {
  const emitter = emitterOf(db);
  emitter.on("events", listener);
  return () => emitter.off("events", listener);
}

/**
 * Grants are not logged, but who may read what changes with them. Raised
 * after a grant (or a space or bundle carrying grants) is created or deleted
 * in this process, so a listener can drop what it cached.
 */
export function signalGrantsChanged(db: Db): void {
  emitSafely(emitterOf(db), "grants");
}

export function onGrantsChanged(db: Db, listener: () => void): () => void {
  const emitter = emitterOf(db);
  emitter.on("grants", listener);
  return () => emitter.off("grants", listener);
}

// ---- Reading ----------------------------------------------------------------

export interface EventFilter {
  /** Events in these spaces (space-level and every bundle's in them). */
  spaceIds?: string[];
  /** Events in these bundles. With `spaceIds`, an event matching either passes. */
  bundleIds?: string[];
  kinds?: EventKind[];
  /** Events about this one entity (an item, a run, a doc: its id). */
  entityId?: string;
  /** Item events of these item-types. */
  itemTypeIds?: string[];
  ops?: EventOp[];
  /** Run events with one of these statuses. */
  statuses?: string[];
  /** Leaves out what this user did. An event without an actor stays in. */
  notActorUserId?: string;
}

/**
 * Whether an event passes the filter: the same answer in memory, for the live
 * feed, as `filterConditions` gives in SQL.
 */
export function matchesFilter(event: ChangeEvent, filter: EventFilter): boolean {
  const { spaceIds, bundleIds, kinds, entityId, itemTypeIds, ops, statuses, notActorUserId } = filter;
  if (entityId !== undefined && event.entityId !== entityId) return false;
  if (kinds && !kinds.includes(event.kind)) return false;
  if (itemTypeIds && (event.itemTypeId === null || !itemTypeIds.includes(event.itemTypeId))) return false;
  if (ops && !ops.includes(event.op)) return false;
  if (statuses && (event.status === null || !statuses.includes(event.status))) return false;
  if (notActorUserId !== undefined && event.actorUserId === notActorUserId) return false;
  if (!spaceIds && !bundleIds) return true;
  if (spaceIds?.includes(event.spaceId)) return true;
  return event.bundleId !== null && (bundleIds?.includes(event.bundleId) ?? false);
}

/** The filter as SQL conditions, `matchesFilter`'s twin. An empty list matches nothing. */
function filterConditions(events: Db["tables"]["events"], filter: EventFilter): SQL[] {
  const { spaceIds, bundleIds, kinds, entityId, itemTypeIds, ops, statuses, notActorUserId } = filter;
  const conditions: SQL[] = [];
  if (entityId !== undefined) conditions.push(sql`${events.entityId} = ${entityId}`);
  if (spaceIds || bundleIds) {
    conditions.push(or(inArray(events.spaceId, spaceIds ?? []), inArray(events.bundleId, bundleIds ?? []))!);
  }
  if (kinds) conditions.push(inArray(events.kind, kinds));
  if (itemTypeIds) conditions.push(inArray(events.itemTypeId, itemTypeIds));
  if (ops) conditions.push(inArray(events.op, ops));
  if (statuses) conditions.push(inArray(events.status, statuses));
  if (notActorUserId !== undefined) {
    conditions.push(sql`(${events.actorUserId} IS NULL OR ${events.actorUserId} <> ${notActorUserId})`);
  }
  return conditions;
}

export const DEFAULT_EVENT_LIMIT = 100;
export const MAX_EVENT_LIMIT = 1000;

/**
 * Events after the cursor `after`, oldest first, at most `limit`. Never
 * returns an event while one with a smaller id could still appear (see the
 * module comment), so a reader that keeps the last id it saw as its cursor
 * misses nothing. An empty `spaceIds` or `bundleIds` list matches nothing.
 */
export async function readEvents(
  db: Db,
  opts: { after?: number; limit?: number; filter?: EventFilter } = {},
): Promise<ChangeEvent[]> {
  const { events } = db.tables;
  const after = Math.max(0, Math.floor(opts.after ?? 0));
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_EVENT_LIMIT)), MAX_EVENT_LIMIT);
  const conditions: SQL[] = [sql`${events.id} > ${after}`, ...filterConditions(events, opts.filter ?? {})];
  // On Postgres each row also says whether its writer is past the horizon:
  // older than the oldest transaction still running. The page stops at the
  // first row that is not, since a transaction still running may yet commit
  // an id below the ones after it.
  const rows = await db.client
    .select({
      ...getTableColumns(events),
      settled: db.dialect === "pg" ? sql<boolean>`"xid" < pg_snapshot_xmin(pg_current_snapshot())` : sql<boolean>`1`,
    })
    .from(events)
    .where(and(...conditions))
    .orderBy(asc(events.id))
    .limit(limit);
  const unsettled = rows.findIndex((r) => !r.settled);
  return (unsettled === -1 ? rows : rows.slice(0, unsettled)).map((r) => ({
    id: Number(r.id),
    at: r.at,
    spaceId: r.spaceId,
    bundleId: r.bundleId,
    kind: r.kind as EventKind,
    op: r.op as EventOp,
    entityId: r.entityId,
    itemTypeId: r.itemTypeId,
    fields: r.fields === null ? null : (JSON.parse(r.fields) as string[]),
    status: r.status,
    actorUserId: r.actorUserId,
    source: r.source as EventSource,
  }));
}

/**
 * The highest id a reader can take as its cursor right now without missing
 * anything: on Postgres, just below the first event whose writer is not yet
 * past the horizon (see readEvents), else the newest id. 0 when the log is
 * empty. A live reader that starts here misses nothing written after it.
 */
export async function headEventId(db: Db): Promise<number> {
  const { events } = db.tables;
  if (db.dialect === "pg") {
    const [row] = await db.client
      .select({
        newest: max(events.id),
        unsettled: min(sql`CASE WHEN "xid" >= pg_snapshot_xmin(pg_current_snapshot()) THEN ${events.id} END`),
      })
      .from(events);
    if (row?.unsettled != null) return Number(row.unsettled) - 1;
    return row?.newest == null ? 0 : Number(row.newest);
  }
  const [row] = await db.client.select({ newest: max(events.id) }).from(events);
  return row?.newest == null ? 0 : Number(row.newest);
}

/** The oldest id still in the log, or null when it is empty. A cursor below it has missed pruned events. */
export async function oldestEventId(db: Db): Promise<number | null> {
  const { events } = db.tables;
  const rows = await db.client.select({ id: min(events.id) }).from(events);
  const id = rows[0]?.id;
  return id === null || id === undefined ? null : Number(id);
}

/** The newest committed id, settled or not (compare `headEventId`), or 0 when the log is empty. No cursor can be above it. */
export async function newestEventId(db: Db): Promise<number> {
  const { events } = db.tables;
  const [row] = await db.client.select({ id: max(events.id) }).from(events);
  return Number(row?.id ?? 0);
}

// ---- Retention --------------------------------------------------------------

export const PRUNE_BATCH = 1000;

/**
 * Deletes events older than `retentionDays` (0 keeps them forever), oldest
 * first, `batchSize` rows per statement. Each batch is its own short write, and
 * the loop yields to the event loop between batches, so a large backlog never
 * holds SQLite's one connection or a long Postgres lock. Returns the count.
 *
 * It cuts by id, not row by row by time: everything up to the newest expired
 * event goes, so a clock that stepped back (or two processes' clocks that
 * disagree) can never leave a gap in the middle of the log, where a reader
 * could not tell it had missed something. And the newest event is always
 * kept, so the highest id survives into a backup and a restored log carries
 * on from it instead of handing out ids a reader has already passed.
 */
export async function pruneEvents(
  db: Db,
  retentionDays: number,
  opts: { nowMs?: number; batchSize?: number } = {},
): Promise<number> {
  if (retentionDays <= 0) return 0;
  const { events } = db.tables;
  const cutoff = new Date((opts.nowMs ?? Date.now()) - retentionDays * 86_400_000).toISOString();
  const batchSize = opts.batchSize ?? PRUNE_BATCH;
  const [bounds] = await db.client
    .select({ expired: max(sql`CASE WHEN ${events.at} < ${cutoff} THEN ${events.id} END`), newest: max(events.id) })
    .from(events);
  if (bounds?.expired == null || bounds.newest == null) return 0;
  const upTo = Math.min(Number(bounds.expired), Number(bounds.newest) - 1);
  let total = 0;
  for (;;) {
    const batch = db.client.select({ id: events.id }).from(events).where(lte(events.id, upTo)).orderBy(asc(events.id)).limit(batchSize);
    const deleted = await db.client.delete(events).where(inArray(events.id, batch)).returning({ id: events.id });
    total += deleted.length;
    if (deleted.length < batchSize) return total;
    await new Promise((resolve) => setImmediate(resolve));
  }
}
