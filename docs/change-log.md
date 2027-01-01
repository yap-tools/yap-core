# Change log

Every change to bundle content, and to the bundles and spaces that hold it, is
recorded as one row in an append-only `events` table, written in the same
database transaction as the change itself. A change and its event commit
together or not at all: a write that rolls back leaves no event, and a write
that committed always has one.

The log is meant to be read with a cursor. A client keeps the id of the last
event it saw and asks for what came after it, instead of polling every list it
cares about. It also serves as an activity log for the instance: who changed
what, through which surface, and when.

The code lives in `src/core/events.ts`.

## What is logged

| `kind` | `op` | Written by |
|---|---|---|
| `item` | `create`, `update`, `delete` | creating, updating and deleting items, one event per item (a batch of 50 writes 50 events); a driver's write-back |
| `file` | `create`, `update`, `delete` | a file becoming usable (a direct write, a sideload, or an upload when it is completed), a rename, a delete |
| `doc` | `create`, `update`, `delete` | creating, updating, patching and deleting a bundle doc |
| `artifact` | `create`, `update`, `delete` | creating, updating, patching and deleting an artifact; an update names `name`, `description`, `html` or `assets` |
| `asset` | `create`, `update`, `delete` | publishing, sideloading, importing, sharing and deleting an artifact asset; an update names `revision` (one was added or deleted), `description` or `shareable`. An import is a `create` or `update` in the destination that says nothing of the source, and nothing is logged at the source |
| `item_type` | `create`, `update`, `delete` | creating, renaming and deleting an item-type; adding, changing or deleting one of its properties (an `update` of the item-type) |
| `service` | `create`, `update`, `delete` | authoring a service; approving it (`fields: ["approved"]`); rejecting an approval request for it (`fields: ["approval_rejected"]`, see [service-approval.md](service-approval.md#reject)); entering its secrets through a secret form (`fields: ["secrets"]`) |
| `schedule` | `create`, `update`, `delete` | authoring a schedule; the scheduler's own bookkeeping when it fires, skips or disables one |
| `run` | `create`, `status` | a run being queued (`create`, `status: "queued"`), then one `status` event each time its status changes (`running`, then `succeeded` or `failed`), including runs failed by boot recovery |
| `bundle` | `create`, `update`, `delete` | creating (plus one `doc` and one `item_type` `create` for each the bundle was seeded with), renaming or re-describing, deleting |
| `space` | `create`, `update`, `delete` | creating a space (a user's personal space included), changing it, deleting it (and deleting a user deletes the spaces they own) |

## The event

```json
{
  "id": 1042,
  "at": "2026-12-10T09:14:03.120Z",
  "spaceId": "…",
  "bundleId": "…",
  "kind": "item",
  "op": "update",
  "entityId": "…",
  "itemTypeId": "…",
  "fields": ["status", "notes"],
  "status": null,
  "actorUserId": "…",
  "source": "mcp"
}
```

- `id` is the cursor: an integer that only goes up. Ids are never reused, but
  they can have gaps (a write that rolled back took an id and gave it up).
- `at` is when the change was written (ISO-8601, UTC).
- `spaceId` is always set. `bundleId` is null for a `space` event.
- `entityId` is the id of what changed: the item, file, doc, artifact, asset, item-type,
  service, schedule, run, bundle or space.
- `itemTypeId` is set on `item` events only.
- `fields` is set on `update` events: the names of the fields that changed, or
  for an item the names of its properties. For an item-type, a property change
  is named `properties.<name>` (a rename gives both names). Never values.
- `status` is set on `run` events only: the run's new status.
- `actorUserId` is the user the change was made as; null when the system made
  it (boot recovery, housekeeping, a sysadmin-key request) or nobody was
  logged in (a rejection on the approve page).
- `source` says where it came from: `mcp`, `rest`, `schedule` (a schedule
  firing, as its owner), `driver` (a service's write-back, as the user the run
  runs as) or `system`. The CLI talks to the server over HTTP, so its changes
  arrive as `rest`. A run's `status` events carry the source and user of
  whoever started the run; the approve page and the secret form are `rest`,
  made as the person who logged in on them. Rejecting on the approve page
  needs no login, so that event has no actor.

**No payloads.** An event carries ids and field names only. A client refetches
what it needs through the normal API, which applies that client's permissions.
That is also why the log can be read without exposing anything a reader may
not see, provided it is filtered by what the reader can reach.

## Cascades

Deleting a bundle, a space or an item-type deletes everything under it through
the database's foreign keys. The log records **one event, for the parent**
(`kind: "bundle" | "space" | "item_type"`, `op: "delete"`), and nothing for
each item, file, doc, artifact, asset, service, schedule or run that went with it. A client that
receives one must drop everything it holds under that bundle, space or
item-type.

The same goes for a property change that rewrites or removes item values (a
date property switched between day and instant, a property deleted): the
item-type's `update` event covers it, with no event per item. A client that
caches items of that type should refetch them.

## What is not logged

- Grants, access keys, users, OAuth clients, grants and tokens: they are not
  bundle content. A grant change (a grant made or removed, or a space or bundle
  deleted with its grants) raises an in-process signal instead
  (`onGrantsChanged`), so a reader that caches who may see what can drop its
  cache.
- An upload that is reserved but not yet completed, and the sweep that removes
  abandoned ones: no listing shows such a file, so it is announced once, as
  `create`, when it is completed.
- Housekeeping that keeps meaning: run retention (`YAP_RUN_RETENTION_DAYS`),
  and the startup upgrades that rewrite stored link targets and split service
  configs.
- User docs: they belong to one user, not to a bundle.

## Reading it

`readEvents(db, { after, limit, filter })` returns events with an id above
`after`, oldest first, at most `limit` (default 100, at most 1000). `filter`
narrows it: `spaceIds` (every event in those spaces), `bundleIds` (every event
in those bundles; an event matching either list passes), `kinds`, `entityId`,
`itemTypeIds`, `ops`, `statuses` and `notActorUserId` (leaves out one user's
changes, and keeps those without an actor). `matchesFilter(event, filter)` gives
the same answer for an event already read, which is how the live feed filters.
`oldestEventId(db)` is the lowest id still kept: a cursor below it has missed
pruned events and has to start over from a fresh read. `newestEventId(db)` is the
highest id committed: a cursor above it is from another log, such as the one a
restored backup replaced.

In the same process, `onEvents(db, listener)` calls the listener with the new
ids once a write has committed, never before, so a listener that reads back
finds the rows. Writes made by another process sharing the database are not
heard this way. On Postgres every write also sends `NOTIFY yap_events` (the new
highest id) inside its transaction, which Postgres delivers only on commit, so
a process can `LISTEN` for the others' writes. A listener that throws is
ignored: the write it reports has already committed and is not undone.

`headEventId(db)` is the highest id a reader can start from without missing
anything: just below the first event whose writer is not yet past the horizon
described below, or the newest id.

Over HTTP the log is served live, filtered per caller, at `GET /v1/events`:
see [events-feed.md](events-feed.md). Over MCP, agents subscribe to it with
[MCP Events](events-feed.md#mcp-events), or read it with `list_events` and
`wait_events`, described there too.

### Ordering when several processes share Postgres

Several Yap processes may share one Postgres database. Two writers could take
ids 10 and 11 and commit 11 first; a reader that moved its cursor to 11 in
between would never see 10. Two things prevent it:

1. Every transaction that writes events inserts them as its last statement,
   after taking one transaction-scoped advisory lock that it holds until it
   commits. Ids are therefore handed out in commit order. The lock covers only
   that insert and the commit, not the work before it.
2. `readEvents` returns rows in id order only up to the first one whose
   writing transaction (the Postgres-only `xid` column) is not yet older than
   the oldest transaction still running
   (`pg_snapshot_xmin(pg_current_snapshot())`). It stops there instead of
   skipping that row, because a transaction that is still running, and took
   its transaction id earlier, can still commit the next id after it.

The second rule means one long-running transaction anywhere on the database
server holds back new events until it ends. On SQLite there is one writer and
commits are serialised, so ids are in commit order and `readEvents` simply
reads `id > after`.

## Retention

`YAP_EVENT_RETENTION_DAYS` (default 7) is how long events are kept; `0` keeps
them forever, for an instance that wants the log as a full activity history.
Pruning runs on the same interval as the reserved-upload sweep and run
retention (`YAP_ORPHAN_SWEEP_INTERVAL_MS`), deleting the oldest events in
batches of 1000, each its own short write, so a large backlog never holds the
write lock for long.

Pruning cuts by id: it removes every event up to the newest one that has
expired, so the log never has a gap in the middle (which a clock stepping back
could otherwise cause), and the lowest id kept (`oldestEventId`) tells a reader
exactly what it may have missed. The newest event is always kept, so the
highest id survives into a backup.

## Backups

A backup includes the `events` table, and a restore brings it back with its
ids; new events continue after the highest restored id. The Postgres `xid` of
each row is left out of the archive (it means nothing in another database) and
a restore writes its own.
