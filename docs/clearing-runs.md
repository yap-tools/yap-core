# Clearing a run's content

Every run keeps its params and its result until it is pruned, `YAP_RUN_RETENTION_DAYS` after it finished (7 by default), and everyone with `run_services` on the bundle can read them. For a service that returns private content, such as mail, that makes the run log a copy of it. `clear_runs_after` lets the service's author have the content go sooner, while the record that the run happened stays.

The code is in `src/core/runs.ts` (`toRecord`, `clearDueRuns`) and `src/core/services.ts` (the setting).

## The setting

`clear_runs_after` is an optional field on a service: whole seconds, from 60 to 2147483647. Left out or `null`, runs keep their content until they are pruned. A time longer than the run retention is accepted and has no effect.

- It is set with `create_service` and `update_service` over MCP, and with `POST /v1/bundles/:id/services` and `PATCH /v1/services/:id` over REST. `null` removes it. It applies to all of the service's actions.
- Every reader of the bundle sees it, in `load_bundle`, `get_service` and the REST listing: it says how long they have to read a result.
- It is part of what a person approves ([service-approval.md](service-approval.md)). Params and results are the trace of what a service was used for, so an agent cannot shorten it alone.
- Whoever starts a run cannot choose it.
- A service whose config is one sealed secret takes it over REST only, like the rest of its configuration.

A run takes its own copy of the value when it starts. Changing the setting, or deleting the service, does not reach runs that have started.

## What happens to a run

The time counts from `finishedAt`, whether the run succeeded, failed or was interrupted by a restart.

| | `params`, `result` | Marker |
|---|---|---|
| Queued or running | as for any run | none |
| Finished, time not passed | as for any run | `clearsAt` |
| Time passed | `{}` and `null` | `clearedAt` |

`clearsAt` and `clearedAt` are the same moment, `finishedAt` plus the setting. `clearedAt` is never the time the values were removed. A run without either was not set to be cleared, or has not finished. So `clearedAt` tells a cleared result from one that was `null`, and cleared params from empty ones.

From that moment every read over the API answers with the run cleared. The stored values are removed a little later, by the sweep that also prunes runs (every `YAP_ORPHAN_SWEEP_INTERVAL_MS`, 10 minutes by default) or, if the server was down, when it starts.

Clearing adds nothing to the change log and sends no event: a run event would say again that the run finished.

## For a caller

- Read the result before `clearsAt`. Reading does not clear it, so an answer that got lost can be asked for again until then.
- A cleared run did run. Do not run an action with side effects again because its result was cleared: that sends the mail twice.

## What stays

This is a shorter history. It is not a way to never store the content, and not secure erasure. The content is in the database until it is cleared, and some of it can be left in:

- the run's `error` and `writes`, which stay until the run is pruned and can hold some content (`writes` names the files and items the run touched), as do its status, action, service, user and times
- a schedule's own params, which are stored on the schedule
- files and items the run wrote
- backups and exports made before the values were removed, and the database's own log files and free pages
- what the server, the driver or the outside service logs
- what the caller kept
