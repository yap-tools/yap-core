/**
 * The live event feed: the change log (events.ts) served to many readers at
 * once, each seeing only what they may read. Transport-free: the REST route
 * (rest/events.ts) turns a `FeedSession` into Server-Sent Events or a
 * long-poll answer.
 *
 * Three parts:
 *
 * - **EventHub**, one per server. A single shared reader: it wakes when this
 *   process commits events (`onEvents`), and on Postgres also on a `NOTIFY`
 *   from any process sharing the database and on a 2 s poll (so a lost
 *   notification only delays). Each wake reads the new events once, through
 *   `readEvents`, and hands them to every subscription, which filters in
 *   memory. There is never a query per subscriber per event. It also counts
 *   connections against the instance's limits.
 * - **Subscription**, one per connection: what it asked for (spaces,
 *   bundles, kinds) and a bounded queue of events the hub has offered it. A
 *   reader that falls a full queue behind is closed; it resumes from its
 *   cursor.
 * - **FeedAccess**, one per connection: which of the requested bundles and
 *   spaces the caller can read, and with which capabilities, computed in the
 *   caller's own scope (an OAuth token's or scoped key's role mask and
 *   space/bundle limit). Recomputed on the grant-change signal and every
 *   `refreshMs`; until a recompute has finished no event is let through, so a
 *   revoked grant stops events at once. On Postgres the hub passes the
 *   grant-change signal on to the other processes (`NOTIFY yap_grants`), so a
 *   grant revoked through one process stops events in all of them.
 *
 * A `FeedSession` ties them together. It subscribes first, taking the hub's
 * head `H` at that moment: from then on the hub queues every event above `H`.
 * It then replays what came after the caller's cursor up to `H` (paged, in id
 * order, through `readEvents`), and switches to the queue, dropping anything
 * the replay already covered. Its `cursor` is the last id it has looked at,
 * sent or not.
 */
import { randomUUID } from "node:crypto";

import { eq, sql, type SQL } from "drizzle-orm";
import pg from "pg";

import type { Db } from "../db/index.js";
import type { YapLogger } from "../logger.js";
import { runOutsideScope, runWithScope, type ScopedAuth } from "./authScope.js";
import { bundleCapabilityCtx, getBundleContext } from "./bundles.js";
import { effectiveCapabilities } from "./capabilities.js";
import { invalid, notFound, YapError } from "./errors.js";
import {
  EVENT_KINDS,
  EVENTS_CHANNEL,
  headEventId,
  MAX_EVENT_LIMIT,
  oldestEventId,
  onEvents,
  onGrantsChanged,
  readEvents,
  type ChangeEvent,
  type EventKind,
} from "./events.js";
import { getSpaceRow, toSpaceRef, type Space } from "./spaces.js";

/**
 * The capability an event of each kind needs on its bundle. `null` means any
 * capability on the bundle (bundle read access, as for listing and docs).
 * Runs need what `getRun` needs. Space events need any capability on the
 * space itself (see FeedAccess.allows).
 */
export const KIND_CAPABILITY: Record<Exclude<EventKind, "space">, string | null> = {
  item: "read_items",
  file: "read_files",
  run: "run_services",
  doc: null,
  artifact: null,
  asset: null,
  item_type: null,
  service: null,
  schedule: null,
  bundle: null,
};

/** Whether `caps` (the caller's effective capabilities on the event's bundle, or space) let this event through. */
export function capabilitiesAllow(kind: EventKind, caps: ReadonlySet<string>): boolean {
  if (kind === "space") return caps.size > 0;
  const needed = KIND_CAPABILITY[kind];
  return needed === null ? caps.size > 0 : caps.has(needed);
}

/** What a connection asked for. An event passes if it is in one of the spaces or one of the bundles. */
export interface FeedRequest {
  spaceIds: string[];
  bundleIds: string[];
  /** null: every kind. */
  kinds: EventKind[] | null;
  /** Only events about this one entity (an item, a run, a doc: its id). Left out: all. */
  entityId?: string | null;
}

/** How many pages of the log (1000 events each) one `pollFeed` answer scans at most. */
export const MAX_POLL_PAGES = 10;

const CURSOR = /^(0|[1-9]\d{0,15})$/;

/**
 * A cursor as a client sends it: a non-negative integer, as a number or a
 * string. Null when absent or blank; anything else is a 400.
 */
export function parseCursor(raw: unknown, what: string): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!CURSOR.test(value) || !Number.isSafeInteger(Number(value))) {
    throw invalid(`${what} must be an event id (a non-negative integer), got ${JSON.stringify(raw)}`);
  }
  return Number(value);
}

/** A list of event kinds as a client sends it; a 400 naming the ones that do not exist. */
export function parseKinds(raw: string[]): EventKind[] {
  const kinds = [...new Set(raw.map((k) => k.trim()))] as EventKind[];
  const unknown = kinds.filter((k) => !(EVENT_KINDS as readonly string[]).includes(k));
  if (unknown.length > 0) throw invalid(`unknown event kind(s): ${unknown.join(", ")}`, { allowed: EVENT_KINDS });
  return kinds;
}

export interface EventHubOptions {
  /** Postgres only: how often to read even without a wake-up. */
  pollMs: number;
  /** Events a connection may have waiting before it is closed. */
  queueLimit: number;
  /** How often a connection's permissions are recomputed without a grant signal. */
  refreshMs: number;
  /** How often a streaming connection's credential is checked again. */
  recheckMs: number;
  /** How often a streaming connection gets a `: ping` comment. */
  heartbeatMs: number;
  maxConnections: number;
  maxPerUser: number;
}

export const DEFAULT_HUB_OPTIONS: EventHubOptions = {
  pollMs: 2_000,
  queueLimit: 1_000,
  refreshMs: 60_000,
  recheckMs: 60_000,
  heartbeatMs: 25_000,
  maxConnections: 500,
  maxPerUser: 20,
};

/** The Postgres channel that passes the grant-change signal between processes (payload: the sender's tag). */
export const GRANTS_CHANNEL = "yap_grants";

export type CloseReason = "client" | "overflow" | "shutdown" | "reauth" | "done";

// ---- Subscription -------------------------------------------------------------

export class Subscription {
  private readonly queue: ChangeEvent[] = [];
  private waiter: (() => void) | null = null;
  private readonly closeListeners: ((reason: CloseReason) => void)[] = [];
  closed: CloseReason | null = null;

  constructor(
    readonly request: FeedRequest,
    private readonly queueLimit: number,
  ) {}

  /** Whether an event is in what this connection asked for (before permissions). */
  wants(event: ChangeEvent): boolean {
    const { spaceIds, bundleIds, kinds, entityId } = this.request;
    if (kinds && !kinds.includes(event.kind)) return false;
    if (entityId && event.entityId !== entityId) return false;
    if (spaceIds.includes(event.spaceId)) return true;
    return event.bundleId !== null && bundleIds.includes(event.bundleId);
  }

  /** Called by the hub with every new page of events. */
  offer(events: ChangeEvent[]): void {
    if (this.closed) return;
    for (const event of events) {
      if (!this.wants(event)) continue;
      if (this.queue.length >= this.queueLimit) {
        this.close("overflow");
        return;
      }
      this.queue.push(event);
    }
    this.wakeReader();
  }

  /**
   * The next queued event; waits for one, until `deadline` (a Date.now()
   * time) if given. Null once the subscription is closed or the deadline
   * passes. One reader per subscription.
   */
  async next(deadline?: number): Promise<ChangeEvent | null> {
    for (;;) {
      if (this.closed) return null;
      const event = this.queue.shift();
      if (event) return event;
      const remaining = deadline === undefined ? undefined : deadline - Date.now();
      if (remaining !== undefined && remaining <= 0) return null;
      await new Promise<void>((resolve) => {
        const timer = remaining === undefined ? undefined : setTimeout(() => {
          if (this.waiter === wake) this.waiter = null;
          resolve();
        }, remaining);
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        this.waiter = wake;
      });
    }
  }

  /** Events already queued, without waiting. */
  drain(): ChangeEvent[] {
    return this.queue.splice(0);
  }

  onClose(listener: (reason: CloseReason) => void): void {
    if (this.closed) listener(this.closed);
    else this.closeListeners.push(listener);
  }

  close(reason: CloseReason): void {
    if (this.closed) return;
    this.closed = reason;
    this.queue.length = 0;
    this.wakeReader();
    for (const listener of this.closeListeners.splice(0)) {
      try {
        listener(reason);
      } catch {
        // A listener's failure must not keep the others from hearing.
      }
    }
  }

  private wakeReader(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
}

// ---- Hub ------------------------------------------------------------------------

export class EventHub {
  readonly options: EventHubOptions;
  /** The highest id the shared reader has read and handed out. */
  head = 0;
  private readonly subs = new Set<Subscription>();
  private readonly perUser = new Map<string, number>();
  private connections = 0;
  private running: Promise<void> | null = null;
  /** Bumped on every start and stop, so work from an earlier run stands down. */
  private generation = 0;
  private stopListening: (() => void)[] = [];
  private reading = false;
  /** Whether `head` has been read since the hub started. */
  private ready = false;
  private wakeAgain = false;
  private listener: pg.Client | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** Called when who may read what may have changed (FeedAccess.markStale). */
  private readonly permissionListeners = new Set<() => void>();
  private readonly stopGrantSignal: () => void;
  /** Tells this process's own grant notifications from other processes'. */
  private readonly processTag = randomUUID();

  constructor(
    private readonly db: Db,
    private readonly logger: YapLogger,
    options: Partial<EventHubOptions> = {},
    /** Postgres only: how the hub opens its LISTEN connection. */
    private readonly pgUrl?: string,
  ) {
    this.options = { ...DEFAULT_HUB_OPTIONS, ...options };
    // Always on, feeds or not: another process's feeds need to hear of a
    // grant changed through this one.
    this.stopGrantSignal = onGrantsChanged(db, () => {
      this.permissionsChanged();
      if (db.dialect === "pg") {
        (db.client as unknown as { execute(q: SQL): Promise<unknown> })
          .execute(sql`SELECT pg_notify(${GRANTS_CHANNEL}, ${this.processTag})`)
          .catch((err) => this.logger.error("event feed: announcing a grant change failed", err));
      }
    });
  }

  /** Registers a permission cache to drop whenever grants change here or, on Postgres, in another process. */
  onPermissionsChanged(listener: () => void): () => void {
    this.permissionListeners.add(listener);
    return () => this.permissionListeners.delete(listener);
  }

  private permissionsChanged(): void {
    for (const listener of [...this.permissionListeners]) {
      try {
        listener();
      } catch {
        // One cache's failure must not keep the others from hearing.
      }
    }
  }

  /** Open connections now, in total and per user. */
  stats(): { connections: number; users: number } {
    return { connections: this.connections, users: this.perUser.size };
  }

  /**
   * Counts a connection against the limits, or refuses it with 429. Returns
   * the function that gives the slot back (safe to call more than once).
   */
  admit(userId: string): () => void {
    if (this.closed) throw new YapError("too_many_requests", "the server is shutting down");
    if (this.connections >= this.options.maxConnections) {
      throw new YapError("too_many_requests", "too many event feed connections on this server");
    }
    const mine = this.perUser.get(userId) ?? 0;
    if (mine >= this.options.maxPerUser) {
      throw new YapError("too_many_requests", `too many event feed connections for this user (at most ${this.options.maxPerUser})`);
    }
    this.connections++;
    this.perUser.set(userId, mine + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.connections--;
      const left = (this.perUser.get(userId) ?? 1) - 1;
      if (left > 0) this.perUser.set(userId, left);
      else this.perUser.delete(userId);
    };
  }

  /**
   * Adds a subscription. From here on it is offered every event with an id
   * above the returned head; what came before is the caller's to replay.
   */
  async attach(sub: Subscription): Promise<number> {
    // The hub can stop while a start is still on its way (its last other
    // subscriber left meanwhile); then start it again.
    for (;;) {
      if (this.closed) {
        sub.close("shutdown");
        return this.head;
      }
      const run = this.start();
      await run;
      if (this.running === run) break;
    }
    this.subs.add(sub);
    sub.onClose(() => this.detach(sub));
    return this.head;
  }

  private detach(sub: Subscription): void {
    this.subs.delete(sub);
    if (this.subs.size === 0) this.stop();
  }

  /** Read what is new and fan it out. Wakes coalesce: one read loop at a time. */
  wake(): void {
    if (!this.running || !this.ready) return;
    if (this.reading) {
      this.wakeAgain = true;
      return;
    }
    this.reading = true;
    const generation = this.generation;
    void this.readLoop().finally(() => {
      // A restart has its own read loop by now; leave its flag alone.
      if (generation === this.generation) this.reading = false;
    });
  }

  private async readLoop(): Promise<void> {
    const generation = this.generation;
    do {
      this.wakeAgain = false;
      try {
        for (;;) {
          const page = await readEvents(this.db, { after: this.head, limit: MAX_EVENT_LIMIT });
          // The hub stopped or restarted while this read ran: its head is not ours to move.
          if (generation !== this.generation) return;
          if (page.length === 0) break;
          this.head = page[page.length - 1]!.id;
          for (const sub of [...this.subs]) sub.offer(page);
          if (page.length < MAX_EVENT_LIMIT) break;
        }
      } catch (err) {
        this.logger.error("event feed: reading the change log failed", err);
      }
    } while (this.wakeAgain && generation === this.generation);
  }

  private start(): Promise<void> {
    if (!this.running) {
      const generation = ++this.generation;
      this.reading = false;
      this.ready = false;
      this.running = (async () => {
        // Listen before taking the head, then read once: a commit in between
        // is read rather than missed.
        this.stopListening.push(onEvents(this.db, () => this.wake()));
        const head = await headEventId(this.db);
        if (generation !== this.generation) return; // stopped meanwhile
        this.head = head;
        this.ready = true;
        this.wake();
        if (this.db.dialect === "pg") {
          this.pollTimer = setInterval(() => {
            if (!this.listener) void this.listen();
            this.wake();
          }, this.options.pollMs);
          this.pollTimer.unref();
          await this.listen();
        }
      })();
      // A failed start (the database unreachable) is retried by the next attach.
      this.running.catch(() => this.stop());
    }
    return this.running;
  }

  /** Postgres: one connection per process LISTENing for commits made anywhere. */
  private async listen(): Promise<void> {
    if (!this.pgUrl || this.listener) return;
    const client = new pg.Client({ connectionString: this.pgUrl });
    this.listener = client;
    const drop = (err?: Error) => {
      if (err) this.logger.warn(`event feed: LISTEN connection lost (${err.message}); polling until it is back`);
      if (this.listener === client) this.listener = null;
      client.removeAllListeners();
      client.on("error", () => {});
      void client.end().catch(() => {});
    };
    client.on("error", drop);
    client.on("notification", (msg) => {
      if (msg.channel === GRANTS_CHANNEL) {
        if (msg.payload !== this.processTag) this.permissionsChanged();
      } else {
        this.wake();
      }
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${EVENTS_CHANNEL}`);
      await client.query(`LISTEN ${GRANTS_CHANNEL}`);
      if (!this.running || this.listener !== client) drop();
      // Anything committed or revoked while it was down is caught up now.
      else {
        this.permissionsChanged();
        this.wake();
      }
    } catch (err) {
      drop(err as Error);
    }
  }

  private stop(): void {
    this.generation++;
    this.running = null;
    for (const unsubscribe of this.stopListening.splice(0)) unsubscribe();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    const listener = this.listener;
    this.listener = null;
    if (listener) {
      listener.removeAllListeners();
      listener.on("error", () => {});
      void listener.end().catch(() => {});
    }
  }

  /** Ends every subscription (server shutdown) and stops reading. */
  close(): void {
    this.closed = true;
    this.stopGrantSignal();
    for (const sub of [...this.subs]) sub.close("shutdown");
    this.stop();
  }
}

// ---- Access ---------------------------------------------------------------------

/**
 * Which of the requested bundles and spaces the caller can read, and with
 * which capabilities. Built and refreshed inside the caller's scope.
 */
export class FeedAccess {
  /** Effective capabilities per bundle (requested, or in a requested space). */
  private bundleCaps = new Map<string, Set<string>>();
  /** Effective capabilities at the level of each requested space. */
  private spaceCaps = new Map<string, Set<string>>();
  /**
   * Bundles and spaces that were readable and have since been deleted, with
   * the capabilities last known. They let through one thing only: the
   * delete event of that bundle or space itself.
   */
  private tombstones = new Map<string, Set<string>>();
  private refreshing: Promise<void> | null = null;
  private generation = 0;
  private readonly unsubscribe: () => void;
  private readonly timer: NodeJS.Timeout;

  private constructor(
    private readonly db: Db,
    private readonly userId: string,
    private readonly scope: ScopedAuth | undefined,
    private readonly request: FeedRequest,
    hub: EventHub,
    private readonly logger: YapLogger,
  ) {
    this.unsubscribe = hub.onPermissionsChanged(() => this.markStale());
    this.timer = setInterval(() => this.markStale(), hub.options.refreshMs);
    this.timer.unref();
  }

  /**
   * Resolves the caller's access to what they asked for. A requested bundle
   * they cannot read, or a requested space they reach nothing in, is a 404,
   * as everywhere else in the API: the feed tells no one more about what
   * exists than REST already does.
   */
  static async open(
    db: Db,
    hub: EventHub,
    userId: string,
    scope: ScopedAuth | undefined,
    request: FeedRequest,
    logger: YapLogger,
  ): Promise<FeedAccess> {
    const access = new FeedAccess(db, userId, scope, request, hub, logger);
    try {
      await access.compute(true, access.generation);
    } catch (err) {
      access.close();
      throw err;
    }
    return access;
  }

  close(): void {
    this.unsubscribe();
    clearInterval(this.timer);
  }

  /** Drops what is known; no event passes until it is recomputed. */
  markStale(): void {
    this.generation++;
    if (this.refreshing) return;
    this.refreshing = (async () => {
      let seen: number;
      do {
        seen = this.generation;
        try {
          await this.compute(false, seen);
        } catch (err) {
          // Fail closed: nothing passes until a later refresh works.
          this.logger.error("event feed: recomputing permissions failed", err);
          this.bundleCaps = new Map();
          this.spaceCaps = new Map();
          this.tombstones = new Map();
        }
      } while (seen !== this.generation);
      this.refreshing = null;
    })();
  }

  /** Whether the caller may see this event. Waits for a pending recompute. */
  async allows(event: ChangeEvent): Promise<boolean> {
    for (;;) {
      while (this.refreshing) await this.refreshing;
      if (event.op === "delete" && (event.kind === "bundle" || event.kind === "space")) {
        const gone = this.tombstones.get(event.entityId);
        if (gone) return capabilitiesAllow(event.kind, gone);
      }
      if (event.kind === "space" || event.bundleId === null) {
        const caps = this.spaceCaps.get(event.spaceId);
        return caps !== undefined && capabilitiesAllow("space", caps);
      }
      const known = this.bundleCaps.get(event.bundleId);
      if (known) return capabilitiesAllow(event.kind, known);
      // A bundle made after the feed opened, in a space it asked for.
      if (!this.request.spaceIds.includes(event.spaceId)) return false;
      const generation = this.generation;
      const caps = (await this.inScope(() => this.bundleCapabilities(event.bundleId!))) ?? new Set<string>();
      // Grants changed while it was being looked up: look again.
      if (generation !== this.generation) continue;
      this.bundleCaps.set(event.bundleId, caps);
      return capabilitiesAllow(event.kind, caps);
    }
  }

  private inScope<T>(fn: () => Promise<T>): Promise<T> {
    return this.scope ? runWithScope(this.scope, fn) : runOutsideScope(fn);
  }

  /** The caller's capabilities on a bundle; null when it no longer exists. */
  private async bundleCapabilities(bundleId: string): Promise<Set<string> | null> {
    let ctx;
    try {
      ctx = await getBundleContext(this.db, bundleId);
    } catch (err) {
      if (err instanceof YapError && err.code === "not_found") return null;
      throw err;
    }
    return new Set(await effectiveCapabilities(this.db, this.userId, bundleCapabilityCtx(ctx)));
  }

  private async spaceOrNull(spaceId: string): Promise<Space | null> {
    try {
      return await getSpaceRow(this.db, spaceId);
    } catch (err) {
      if (err instanceof YapError && err.code === "not_found") return null;
      throw err;
    }
  }

  /**
   * Builds the maps afresh. A bundle or space that no longer exists becomes a
   * tombstone with the capabilities last known for it: nothing more happens
   * in it but its own delete event, which those who could read it should
   * get. On the first computation (`strict`) a missing or unreadable request
   * is a 404.
   */
  private compute(strict: boolean, generation: number): Promise<void> {
    return this.inScope(async () => {
      const bundleCaps = new Map<string, Set<string>>();
      const spaceCaps = new Map<string, Set<string>>();
      const tombstones = new Map(this.tombstones);
      for (const bundleId of this.request.bundleIds) {
        const caps = await this.bundleCapabilities(bundleId);
        if (strict && (caps === null || caps.size === 0)) throw notFound("bundle", bundleId);
        if (caps) bundleCaps.set(bundleId, caps);
      }
      const { bundles } = this.db.tables;
      for (const spaceId of this.request.spaceIds) {
        const space = await this.spaceOrNull(spaceId);
        if (!space) {
          if (strict) throw notFound("space", spaceId);
          const last = this.spaceCaps.get(spaceId);
          if (last) tombstones.set(spaceId, last);
          continue;
        }
        const ref = toSpaceRef(space);
        const own = new Set(await effectiveCapabilities(this.db, this.userId, { space: ref }));
        spaceCaps.set(spaceId, own);
        let reachesABundle = false;
        const rows = await this.db.client.select({ id: bundles.id }).from(bundles).where(eq(bundles.spaceId, spaceId));
        for (const { id } of rows) {
          const caps = new Set(await effectiveCapabilities(this.db, this.userId, { space: ref, bundleId: id }));
          if (caps.size > 0) reachesABundle = true;
          bundleCaps.set(id, caps);
        }
        if (strict && own.size === 0 && !reachesABundle) throw notFound("space", spaceId);
      }
      for (const [bundleId, caps] of this.bundleCaps) {
        if (!bundleCaps.has(bundleId) && !(await this.bundleExists(bundleId))) tombstones.set(bundleId, caps);
      }
      // Grants changed while this ran: a later computation (already under
      // way, see markStale) has the say; publishing this one could undo it.
      if (generation !== this.generation) return;
      this.bundleCaps = bundleCaps;
      this.spaceCaps = spaceCaps;
      this.tombstones = tombstones;
    });
  }

  private async bundleExists(bundleId: string): Promise<boolean> {
    const { bundles } = this.db.tables;
    const rows = await this.db.client.select({ id: bundles.id }).from(bundles).where(eq(bundles.id, bundleId));
    return rows.length > 0;
  }
}

// ---- Session ----------------------------------------------------------------------

/**
 * One reader's way through the log: replay from its cursor, then live. Both
 * transports drive it; `close` ends it from either side.
 */
export class FeedSession {
  /** The last id looked at (sent or filtered out). */
  cursor: number;
  private live = false;

  private constructor(
    private readonly db: Db,
    readonly sub: Subscription,
    readonly access: FeedAccess,
    cursor: number,
    /** The hub's head when the session subscribed: the replay goes up to here, the queue holds what is above. */
    readonly head: number,
  ) {
    this.cursor = cursor;
  }

  /**
   * Subscribes and resolves the caller's access. `after` null starts from the
   * current head, which is then the session's cursor.
   */
  static async open(
    hub: EventHub,
    db: Db,
    opts: { userId: string; scope: ScopedAuth | undefined; request: FeedRequest; after: number | null; logger: YapLogger },
  ): Promise<FeedSession> {
    const access = await FeedAccess.open(db, hub, opts.userId, opts.scope, opts.request, opts.logger);
    const sub = new Subscription(opts.request, hub.options.queueLimit);
    sub.onClose(() => access.close());
    let head: number;
    try {
      head = await hub.attach(sub);
    } catch (err) {
      sub.close("done");
      throw err;
    }
    return new FeedSession(db, sub, access, opts.after ?? head, head);
  }

  /**
   * When the cursor has fallen behind retention: the oldest id still kept,
   * else null. A cursor just below the oldest id has missed nothing.
   */
  async missedPruned(): Promise<number | null> {
    const oldest = await oldestEventId(this.db);
    return oldest !== null && this.cursor < oldest - 1 ? oldest : null;
  }

  get closed(): boolean {
    return this.sub.closed !== null;
  }

  close(reason: CloseReason): void {
    this.sub.close(reason);
  }

  /**
   * The next page of the replay: events after the cursor, up to the head the
   * session subscribed at, that the caller may see; at most one page of the
   * log scanned. Returns null once the replay is done (then switch to
   * `nextLive`). Every event up to that head was past the Postgres horizon
   * when the hub read it, so a short page means the replay has them all.
   */
  async replayPage(): Promise<ChangeEvent[] | null> {
    if (this.live || this.cursor >= this.head) {
      this.live = true;
      return null;
    }
    const { spaceIds, bundleIds, kinds, entityId } = this.sub.request;
    const page = await readEvents(this.db, {
      after: this.cursor,
      limit: MAX_EVENT_LIMIT,
      filter: { spaceIds, bundleIds, ...(kinds ? { kinds } : {}), ...(entityId ? { entityId } : {}) },
    });
    const out: ChangeEvent[] = [];
    let reachedHead = false;
    for (const event of page) {
      if (this.closed) return null;
      if (event.id > this.head) {
        reachedHead = true; // the queue has this one and the rest
        break;
      }
      this.cursor = event.id;
      if (await this.access.allows(event)) out.push(event);
    }
    // Nothing more up to the head matches, so the replay can stand there.
    if (reachedHead || page.length < MAX_EVENT_LIMIT || this.cursor >= this.head) {
      this.cursor = Math.max(this.cursor, this.head);
      this.live = true;
    }
    return out;
  }

  /** The next live event the caller may see; null once the session is closed or `deadline` (a Date.now() time) passes. */
  async nextLive(deadline?: number): Promise<ChangeEvent | null> {
    for (;;) {
      const event = await this.sub.next(deadline);
      if (!event) return null;
      if (event.id <= this.cursor) continue; // the replay already covered it
      this.cursor = event.id;
      if (await this.access.allows(event)) return event;
    }
  }

  /** Live events already queued that the caller may see, without waiting. */
  async drainLive(): Promise<ChangeEvent[]> {
    const out: ChangeEvent[] = [];
    for (const event of this.sub.drain()) {
      if (event.id <= this.cursor) continue;
      this.cursor = event.id;
      if (await this.access.allows(event)) out.push(event);
    }
    return out;
  }
}

// ---- Long-poll --------------------------------------------------------------------

/** One long-poll answer: events and the cursor for the next request, or a cursor that has fallen behind retention. */
export type PollAnswer =
  | { reset: false; events: ChangeEvent[]; next: number }
  | { reset: true; oldestId: number };

/**
 * One request-response read of the feed, the same for every transport that
 * cannot stream (the HTTP long-poll, the MCP tools). Replays what came after
 * `after` (none: starts at the head, so only newer events), then, with
 * `waitMs`, waits for the next live one. Returns as soon as at least one
 * event can be returned, or when `waitMs` runs out.
 *
 * At most MAX_POLL_PAGES pages of the log are scanned per answer: a caller who
 * may see little of a busy space gets an empty answer and a `next` further
 * on, rather than one request scanning everything kept. With `limit`, an
 * answer holds at most that many events and `next` is the last one's id, so
 * the rest comes with the next request.
 */
export async function pollFeed(
  session: FeedSession,
  opts: { after: number | null; waitMs: number; limit?: number },
): Promise<PollAnswer> {
  const { limit } = opts;
  const deadline = Date.now() + opts.waitMs;
  if (opts.after !== null) {
    const oldestId = await session.missedPruned();
    if (oldestId !== null) return { reset: true, oldestId };
  }
  const answer = (events: ChangeEvent[]): PollAnswer => {
    if (limit !== undefined && events.length > limit) {
      return { reset: false, events: events.slice(0, limit), next: events[limit - 1]!.id };
    }
    return { reset: false, events, next: session.cursor };
  };
  const events: ChangeEvent[] = [];
  let pages = 0;
  for (let page = await session.replayPage(); page !== null; page = await session.replayPage()) {
    events.push(...page);
    if (events.length > 0 || ++pages >= MAX_POLL_PAGES) return answer(events);
  }
  if (opts.waitMs > 0) {
    const first = await session.nextLive(deadline);
    if (first) events.push(first, ...(await session.drainLive()));
  }
  return answer(events);
}
