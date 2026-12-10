/**
 * GET /v1/events: the change log as a live feed (core/eventFeed.ts does the
 * reading and the per-caller filtering; this file is the HTTP side).
 *
 * - `Accept: text/event-stream` gets Server-Sent Events: a replay of what came
 *   after the cursor, then live events as they commit, a `: ping` comment
 *   every 25 s, and control events (`ready`, `reset`, `reauth`).
 * - Anything else gets one JSON answer, `{ events, next }`, waiting up to
 *   `wait` ms (at most 25 s) for at least one event: the long-poll fallback
 *   for clients that cannot stream.
 *
 * The stream is written straight to the Node response, not returned as a
 * body: fastmcp's bridge copies a body chunk by chunk and never cancels it
 * when the client goes away, and mcp-proxy answers 404 on any response still
 * open when the handler returns. So the handler holds until the stream has
 * ended, and always ends it, whatever goes wrong after the headers are out.
 */
import type { ServerResponse } from "node:http";

import type { Context } from "hono";

import { currentScope } from "../core/authScope.js";
import { resolveCredential, type CredentialOutcome } from "../core/credential.js";
import { FeedSession, type FeedRequest } from "../core/eventFeed.js";
import { EVENT_KINDS, type ChangeEvent, type EventKind } from "../core/events.js";
import { invalid, YapError } from "../core/errors.js";
import type { YapServer } from "../server.js";
import { bearerFrom, requireUser } from "./auth.js";

/** The longest a long-poll waits, as for `wait_ms` on a run. */
export const MAX_EVENTS_WAIT_MS = 25_000;
/** How many pages of the log (1000 events each) one long-poll answer scans at most. */
export const MAX_POLL_PAGES = 10;
/** How many spaces and bundles one connection may ask for. */
export const MAX_FEED_TARGETS = 100;

const CURSOR = /^(0|[1-9]\d{0,15})$/;

function parseCursor(raw: string | undefined, what: string): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const value = raw.trim();
  if (!CURSOR.test(value) || !Number.isSafeInteger(Number(value))) {
    throw invalid(`${what} must be an event id (a non-negative integer), got ${JSON.stringify(raw)}`);
  }
  return Number(value);
}

function parseRequest(c: Context): FeedRequest {
  const ids = (name: string): string[] => {
    const values = (c.req.queries(name) ?? []).map((v) => v.trim());
    if (values.some((v) => v === "")) throw invalid(`${name} must not be empty`);
    return [...new Set(values)];
  };
  const spaceIds = ids("space");
  const bundleIds = ids("bundle");
  if (spaceIds.length + bundleIds.length === 0) throw invalid("name at least one space or bundle to follow (?space=… or ?bundle=…)");
  if (spaceIds.length + bundleIds.length > MAX_FEED_TARGETS) {
    throw invalid(`at most ${MAX_FEED_TARGETS} spaces and bundles per feed`);
  }
  const rawKinds = c.req.query("kinds");
  let kinds: EventKind[] | null = null;
  if (rawKinds !== undefined) {
    kinds = [...new Set(rawKinds.split(",").map((k) => k.trim()))] as EventKind[];
    const unknown = kinds.filter((k) => !(EVENT_KINDS as readonly string[]).includes(k));
    if (unknown.length > 0) throw invalid(`unknown event kind(s): ${unknown.join(", ")}`, { allowed: EVENT_KINDS });
  }
  return { spaceIds, bundleIds, kinds };
}

/** Whether a credential checked again still names the same principal through the same grant or key. */
function samePrincipal(before: CredentialOutcome, now: CredentialOutcome): boolean {
  if (before.kind === "token") return now.kind === "token" && now.tokenAuth.grantId === before.tokenAuth.grantId && now.userId === before.userId;
  if (before.kind === "user") return now.kind === "user" && now.userId === before.userId && now.keyAuth?.keyId === before.keyAuth?.keyId;
  return false;
}

function frame(event: string, data: unknown, id?: number): string {
  return `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const changeFrame = (e: ChangeEvent): string => frame("change", e, e.id);
const resetFrame = (oldestId: number): string => frame("reset", { oldestId, cursor: oldestId - 1 });

export async function serveEventFeed(c: Context, auth: CredentialOutcome, server: YapServer): Promise<Response> {
  const userId = requireUser(auth);
  const request = parseRequest(c);
  // An EventSource reconnecting sends the last id it saw; that wins over ?after=.
  const after = parseCursor(c.req.header("last-event-id"), "Last-Event-ID") ?? parseCursor(c.req.query("after"), "after");
  const streaming = (c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream");
  const wait = streaming ? 0 : Math.min(parseCursor(c.req.query("wait"), "wait") ?? 0, MAX_EVENTS_WAIT_MS);

  const hub = server.events;
  const release = hub.admit(userId);
  try {
    const session = await FeedSession.open(hub, server.db, { userId, scope: currentScope(), request, after, logger: server.logger });
    try {
      return streaming ? await stream(c, auth, server, session, after) : await longPoll(c, session, after, wait);
    } finally {
      session.close("done");
    }
  } finally {
    release();
  }
}

async function longPoll(c: Context, session: FeedSession, after: number | null, wait: number): Promise<Response> {
  const deadline = Date.now() + wait;
  if (after !== null) {
    const oldestId = await session.missedPruned();
    if (oldestId !== null) return c.json({ events: [], next: null, reset: { oldestId, cursor: oldestId - 1 } });
  }
  const events: ChangeEvent[] = [];
  // At most MAX_POLL_PAGES pages of the log per answer: a caller who may see
  // little of a busy space gets an empty answer and a `next` further on,
  // rather than one request scanning everything kept.
  let pages = 0;
  for (let page = await session.replayPage(); page !== null; page = await session.replayPage()) {
    events.push(...page);
    if (events.length > 0 || ++pages >= MAX_POLL_PAGES) return c.json({ events, next: session.cursor });
  }
  if (events.length === 0 && wait > 0) {
    const first = await session.nextLive(deadline);
    if (first) events.push(first, ...(await session.drainLive()));
  }
  return c.json({ events, next: session.cursor });
}

async function stream(
  c: Context,
  auth: CredentialOutcome,
  server: YapServer,
  session: FeedSession,
  after: number | null,
): Promise<Response> {
  const res = (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
  if (!res) throw new YapError("internal", "event stream needs the Node response");
  const { options } = server.events;
  const bearer = bearerFrom(c);
  let stopWaiting: (() => void) | null = null;
  session.sub.onClose(() => stopWaiting?.());
  const timers: NodeJS.Timeout[] = [];

  res.on("close", () => session.close("client"));
  // A client that left while its permissions were being worked out has
  // already closed: no "close" will come.
  if (res.destroyed || res.socket?.destroyed !== false) session.close("client");
  // A stream's connection is never handed back for reuse: the edge proxy
  // keeps its upstream connections alive, and one whose stream this side cut
  // (a reader that fell behind) could otherwise be picked for the next
  // request just as it closes.
  res.shouldKeepAlive = false;
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    // nginx and some other proxies buffer responses unless told not to.
    "x-accel-buffering": "no",
  });
  res.flushHeaders();

  /** Resolves on drain, or once the session or the response ends; leaves no listener behind. */
  const drained = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        res.off("drain", done);
        res.off("close", done);
        stopWaiting = null;
        resolve();
      };
      res.on("drain", done);
      res.on("close", done);
      stopWaiting = done;
    });
  /** Writes one frame, waiting for the socket to drain. False once the session has closed. */
  const send = async (text: string): Promise<boolean> => {
    if (session.closed || res.writableEnded || res.destroyed) return false;
    if (!res.write(text)) await drained();
    return !session.closed;
  };

  try {
    timers.push(
      setInterval(() => {
        if (res.destroyed) return session.close("client");
        // A ping is only a keep-alive: skip it while the socket is backed up.
        if (!res.writableNeedDrain && !session.closed) res.write(": ping\n\n");
      }, options.heartbeatMs),
    );
    timers.push(
      setInterval(() => {
        void resolveCredential(server.db, server.config, bearer)
          .then((now) => {
            if (samePrincipal(auth, now) || session.closed) return;
            if (!res.writableNeedDrain) res.write(frame("reauth", {}));
            session.close("reauth");
          })
          .catch((err) => server.logger.error("event feed: checking a credential again failed", err));
      }, options.recheckMs),
    );
    for (const timer of timers) timer.unref();

    if (after === null) {
      await send(frame("ready", { cursor: session.cursor }, session.cursor));
    }
    for (;;) {
      // Checked before each page: retention may prune while a long replay runs.
      const oldestId = await session.missedPruned();
      if (oldestId !== null) {
        await send(resetFrame(oldestId));
        return c.body(null);
      }
      const page = await session.replayPage();
      if (page === null) break;
      for (const event of page) {
        // Asked again just before writing: a grant may have gone while the socket was backed up.
        if (!(await session.access.allows(event))) continue;
        if (!(await send(changeFrame(event)))) return c.body(null);
      }
    }
    for (let event = await session.nextLive(); event; event = await session.nextLive()) {
      if (!(await send(changeFrame(event)))) break;
    }
    return c.body(null);
  } catch (err) {
    // The headers are out: the only way to report a failure now is to end the stream.
    server.logger.error("event feed: stream failed", err);
    return c.body(null);
  } finally {
    for (const timer of timers) clearInterval(timer);
    const reason = session.sub.closed;
    session.close("done");
    if (!res.writableEnded) res.end();
    // A client that stopped reading cannot be ended politely: drop it.
    if (reason === "overflow") res.destroy();
  }
}
