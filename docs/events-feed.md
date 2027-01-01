# Event feed

`GET /v1/events` serves the [change log](change-log.md) as a live feed. A
client says which spaces and bundles it follows and gets every change in them
that it is allowed to read, as it is committed. It is one-way and plain HTTP:
Server-Sent Events for clients that can hold a stream open, and a long-poll
answer on the same endpoint for those that cannot.

Agents that work over MCP get the same events by subscribing (see
[MCP Events](#mcp-events)), or read the log through two tools (see
[The tools](#the-tools)).

Events carry no values, only what changed (see [the event](change-log.md#the-event)).
A client that needs the new state fetches it through the normal API, which
applies its permissions again.

The code lives in `src/rest/events.ts` (HTTP), `src/mcp/events.ts` (MCP Events)
and `src/core/eventFeed.ts` (reading, fan-out and filtering).

## Request

```
GET /v1/events?space=<id>&bundle=<id>&kinds=item,doc&after=<cursor>
Authorization: Bearer <access key or OAuth access token>
Accept: text/event-stream
Last-Event-ID: <cursor>
```

| Parameter | |
|---|---|
| `space` | A space to follow: every event in it, its own and each of its bundles'. Repeat it for several. |
| `bundle` | A bundle to follow. Repeat it for several. At least one `space` or `bundle`, at most 100 together. |
| `kinds` | Comma list of event kinds to keep (`item`, `file`, `doc`, `artifact`, `asset`, `item_type`, `service`, `schedule`, `run`, `bundle`, `space`). All kinds when left out. |
| `after` | The cursor: the id of the last event the client has. Events after it are replayed first. |
| `Last-Event-ID` header | The same cursor; wins over `after`. A reconnecting SSE client sends it. |
| `wait` | Long-poll only: how long to wait for an event, in ms (at most 25000; default 0). |

Credentials are the usual ones: a user's access key or an OAuth access token.
The sysadmin key is refused, as on every content route. Asking for a space or
bundle the caller cannot read is a 404, exactly as the rest of the API answers,
so the feed tells no one more about what exists than REST does.

## Server-Sent Events

With `Accept: text/event-stream` the answer is a stream:

```
id: 1042
event: change
data: {"id":1042,"at":"2026-12-10T09:14:03.120Z","spaceId":"…","bundleId":"…","kind":"item","op":"update","entityId":"…","itemTypeId":"…","fields":["status"],"status":null,"actorUserId":"…","source":"mcp"}

: ping
```

- **`change`**: one event of the log. `id:` is its id, so a client that keeps
  the last `id:` it saw has its cursor.
- **`ready`**: sent first when the request has no cursor. `id:` and
  `data: {"cursor": <id>}` give the current head: the stream goes live from
  there, and the client should store it as its cursor.
- **`reset`**: the cursor is older than anything still kept (events are pruned
  after `YAP_EVENT_RETENTION_DAYS`), so the client has missed events.
  `data: {"oldestId": <id>, "cursor": <id - 1>}`; the stream then closes. The
  client reloads its state in full and reconnects with `after` set to `cursor`.
- **`reauth`**: the credential stopped working (revoked, or the OAuth token
  expired). The stream then closes. The client gets a fresh token and
  reconnects with its cursor.
- **`: ping`**: a comment every 25 s, so proxies and clients see the
  connection is alive.

On connect the feed first replays everything after the cursor (paged, in id
order), then switches to live events without a gap or a repeat. Events reach
the client in id order.

A client that reads too slowly is cut off: each connection may have 1000
events waiting, and one that fills that is closed without a `reset`. It
reconnects with its cursor and carries on.

### Who sees what

An event is sent only when the caller can read where it happened, with the
capability its kind needs:

| `kind` | Needs, on the event's bundle |
|---|---|
| `item` | `read_items` |
| `file` | `read_files` |
| `run` | `run_services` (what `get_run` needs) |
| `doc`, `artifact`, `asset`, `item_type`, `service`, `schedule`, `bundle` | any capability on the bundle |
| `space` | any capability on the space itself |

The capabilities are the caller's effective ones, so an OAuth token's role and
its space/bundle limit, and a scoped key's role, narrow them exactly as they
narrow every other request. Following a space means following each of its
bundles the caller can read; a caller who reaches a space through a grant on
one bundle gets that bundle's events and none of the space's own.

They are worked out when the stream opens and again whenever a grant changes
(in any process sharing the database) and at least every 60 s. Until that is
done no event goes out, so a revoked grant stops events at once. The
credential itself is checked again every 60 s; a revoked or expired one gets
`reauth`.

A bundle or space that is deleted lets one more event through to those who
could read it: its own `delete`.

## Long-poll

Without `Accept: text/event-stream` the answer is one JSON object, with the
same filtering:

```json
{ "events": [ … ], "next": 1042 }
```

It comes as soon as at least one event can be returned, or when `wait` runs
out (then `events` is empty). `next` is the cursor for the next request. It
can move past events the caller may not see, so always send the `next` you
got back, not the id of the last event. One answer looks through at most
10 000 events of the log; a client far behind on a busy space may get an empty
answer with `next` moved on, and simply asks again. Without a cursor and without `wait`,
the answer is immediate and `next` is the current head: a way to get a
starting cursor. A pruned cursor answers
`{ "events": [], "next": null, "reset": { "oldestId": …, "cursor": … } }`.

## Over MCP

### MCP Events

A client that supports the MCP Events extension (`io.modelcontextprotocol/events`,
protocol revision 2026-07-28 or later) can subscribe, and wake its agent when
something changes. `events/list` describes three event types:

| Event type | Tells of | Optional arguments |
|---|---|---|
| `yap.run.finished` | A run that succeeded or failed, whoever or whatever started it | `run` |
| `yap.item.changed` | Items created, updated or deleted | `item_types` (ids), `ops` (`create`, `update`, `delete`), `item`, `exclude_own` |
| `yap.change` | Anything in the change log | `kinds`, `entity`, `exclude_own` |

Each takes `spaces` and `bundles`, two lists of ids: at least one id, at most
100 together. Deleting an item-type or a bundle logs [one event for the
parent](change-log.md#cascades), so `yap.item.changed` says nothing of the items
that went with it. An approval, a rejection and a filled-in secret form are
`yap.change` events of kind `service`, with `approved`, `approval_rejected` or
`secrets` in `fields`.

The log names users, not agents. An agent is therefore woken by its own changes
too, and `exclude_own: true` leaves out every change made as the same user, those
of the user's other agents included. A change without an actor is never the
caller's own.

**Payload.** `data` is [the event](change-log.md#the-event) as the feed sends it,
plus `bundleName`, `itemTypeName`, `serviceName` (for a run or a service) and
`action` (for a run). The names are looked up when the event is delivered, after
the access check, and are null when the thing is gone. An item's title or values,
a run's result and an error message are never in it: the agent reads those with
the tools.

**Delivery.** Both poll (`events/poll`; the suggested interval is 5 seconds) and
push (`events/stream`). A stream sends `active` when it opens, then each change
within about a second. There are no webhooks.

**Cursors.** The cursor is an event id, as everywhere else in the feed. One older
than the oldest event kept, or ahead of the newest (as after a backup was
restored), is answered with `truncated: true`, and delivery goes on from the
oldest event kept. The cursor also moves past events that are not sent, and a
stream's heartbeat carries it, so a quiet subscription does not fall behind
retention.

**Access** is what [Who sees what](#who-sees-what) says, asked when subscribing
and again for every event:

- A space or bundle that does not exist, or that the caller cannot read, is
  `forbidden`, with the same message for both. So is an event type the caller
  lacks the capability for in every target.
- When access to some of the targets goes, the others carry on. When it is gone
  for all of them the subscription ends with `forbidden`. A deleted bundle's or
  space's own delete event comes first.
- A stream that reconnects is a new subscription, and so is a poll after five
  minutes without one: every target must be readable again.
- A stream's credential is checked again within every 60 s. A revoked one ends the
  subscription. An expired OAuth token only closes the stream: the client signs
  in again and resumes from its cursor. A server that shuts down closes it the
  same way.
- Between two polls nothing watches the caller's grants. If one is taken away and
  its bundle or space deleted before the next poll, that poll still brings the
  delete event, without a name.

An open stream, and a poll while it is answered, count against [the
limits](#limits), and a user may poll for at most 100 subscriptions at once; beyond
either the answer is `resourceExhausted`.

`YAP_MCP_EVENTS=false` turns the extension off. The SDK calls its events API
experimental, so `package.json` pins the exact version of
`@modelcontextprotocol/server`.

**From Claude Code.** Events are a beta there, off by default (version 2.1.345 or
later; [its requirements](https://code.claude.com/docs/en/mcp)). Add the server by
hand, since claude.ai connectors do not carry events yet, and start with events
on:

```sh
claude mcp add --transport http yap https://<your instance>/mcp \
  --header "Authorization: Bearer <access key>"
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude
```

Then ask for it in words:

> Subscribe to yap.item.changed for the Todos in my Household bundle, leaving out
> my own changes. When one is added, tell me what it is.

Claude looks up the ids, asks for permission and subscribes with
`{"bundles": ["<bundle id>"], "item_types": ["<item-type id>"], "exclude_own": true}`.
`/tasks` shows the subscription and stops it.

### The tools

For clients without MCP Events the log is offered as two
second-tier tools, answered through the same long-poll as above. The code is
`pollFeed` in `src/core/eventFeed.ts`, which the HTTP route and the tools
both call, with the same `FeedSession`, so a caller sees exactly what
`GET /v1/events` shows them, per kind and per capability, and a token's or
scoped key's limits narrow it the same way.

Both tools take a bundle (`bundle_id` on the call: that bundle's events) or
none (every bundle of the call's space the caller can read, and the space's
own events).

| Param | |
|---|---|
| `after` | The cursor, the `next` of the last answer. Left out: starts from now, so the answer has no events and `next` is the current head. |
| `kinds` | Array of kinds to keep, or a comma list. All when left out. |
| `entity` | Only events about this id (an item, a doc, a run). Not offered on `GET /v1/events`. |
| `limit` | Events per answer, 1 to 500 (default 100). `next` is then the last event returned, so the rest follows. |
| `wait_ms` | `wait_events` only: how long to wait for an event. Capped at `YAP_RUN_WAIT_CAP_MS` (default 25000), which is also the default. |

`list_events` answers at once; `wait_events` answers when at least one matching
event exists after the cursor, or when `wait_ms` runs out with no events. The
answer is `{ events, next }`, and `next` is what to send as `after` next time
(it can move past events the caller may not see). A cursor older than the
oldest event kept answers `{ reset: true, oldest }`: the caller has missed
events, reloads what it tracks with the normal tools and starts again from
`after: oldest - 1`. A bundle or space the caller cannot read is `not_found`.

A call counts against `YAP_EVENTS_MAX_CONNECTIONS` and `YAP_EVENTS_MAX_PER_USER`
while it runs, as a waiting long-poll does (the error is `too_many_requests`).

**Waiting for a run.** Take a cursor (`list_events` with no params), start the
run, then call `wait_events` with `kinds: ["run"]`, `entity` set to the run's
id and that cursor as `after`. Each answer carries the run's status events
(`queued`, `running`, `succeeded` or `failed` in `status`); send `next` back
and call again until the status is terminal. That is a call per status change
rather than a `get_run` poll, and `get_run` then reads the result. Taking the
cursor before starting the run is what keeps a fast run from finishing between
the start and the wait.

**Waiting for a person.** The same pattern follows an approval request: take the
cursor before giving out the link, then `wait_events` with `kinds: ["service"]`
and `entity` set to the service id, until `fields` says `approved` or
`approval_rejected` (see [service-approval.md](service-approval.md#reject) for
what a rejection does and does not say), and stop at the request's
`expires_in`. A secret form is waited for the same way, until `fields` says
`secrets`.

## Example client

A browser's `EventSource` cannot send an `Authorization` header, so read the
stream with `fetch`. This one keeps its cursor, reconnects after a `reauth` or
a dropped connection, and reloads in full after a `reset`:

```js
async function follow({ baseUrl, getToken, query, cursor, onEvent, reload }) {
  for (;;) {
    const res = await fetch(`${baseUrl}/v1/events?${query}`, {
      headers: {
        authorization: `Bearer ${await getToken()}`,
        accept: "text/event-stream",
        ...(cursor != null ? { "last-event-id": String(cursor) } : {}),
      },
    });
    if (res.status === 429) { await sleep(5000); continue; }
    if (!res.ok) throw new Error(`event feed: ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const frame = Object.fromEntries(
            buffer.slice(0, end).split("\n")
              .filter((line) => !line.startsWith(":"))
              .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]),
          );
          buffer = buffer.slice(end + 2);
          if (frame.event === "change") { await onEvent(JSON.parse(frame.data)); cursor = Number(frame.id); }
          else if (frame.event === "ready") cursor = Number(frame.id);
          else if (frame.event === "reset") { await reload(); cursor = JSON.parse(frame.data).cursor; }
          // "reauth": the stream ends next; the loop reconnects with a fresh token.
        }
      }
    } catch {
      // connection dropped: reconnect from the cursor
    }
    await sleep(1000);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
```

**Keep Yap credentials out of browsers.** A web app should read the feed on
its own server, with its own credential, and pass events on to its pages
(over its own SSE or WebSocket, with its own sessions). A token in a page can
be read by any script on it.

## Several processes and Postgres

Each server process runs one shared reader. It wakes when the process itself
commits events and reads the new ones once, through `readEvents`, then hands
them to every open connection, which filters them in memory. There is never a
query per connection per event.

On Postgres, several processes can share one database. Every writer sends
`NOTIFY yap_events` (payload: the new highest id) inside its transaction, which
Postgres delivers only once it commits. Every process that has feeds open
`LISTEN`s on that channel, and also reads every 2 s, so a notification lost
with a dropped connection only delays events. A grant change is passed on the
same way, on `yap_grants`, so permissions are recomputed in every process.
SQLite has one process and uses the in-process signal alone.

## Limits

`YAP_EVENTS_MAX_CONNECTIONS` (default 500) and `YAP_EVENTS_MAX_PER_USER`
(default 20) cap the open feed connections: streams and waiting long-polls,
over HTTP and MCP together. A connection beyond either is refused with 429. Both count per
process: several processes sharing a database each allow that many.

## Proxies

The response carries `Cache-Control: no-cache` and `X-Accel-Buffering: no`
(which tells nginx not to buffer it). Caddy's `reverse_proxy` flushes
`text/event-stream` responses as they come and needs no change. Any proxy in
front must not time out an open response: Yap's own listener has no request
timeout for this reason, and the 25 s ping keeps idle-connection timeouts from
firing.
