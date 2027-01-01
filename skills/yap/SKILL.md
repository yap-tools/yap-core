---
name: yap
description: Use when working with a Yap (yap-core) instance — connecting an agent or MCP client, storing or querying context (spaces, bundles, item-types, items, docs, artifacts, files, services — the driver-backed capabilities that generalized hooks) over REST or MCP, or installing, running, upgrading, and administering an instance with the yap CLI. Triggers include "store this in Yap", "my Yap instance", yap init/start/serve, port 8787, or yap-tools/yap-core.
---

# Yap

Self-hosted, API-first context store for AI agents. One server, one port (default **8787**): REST under `/v1`, MCP at `/mcp`, health at `/health`. There is no UI.

## Context model

Do not invent resources like `/notes` or `/todos` — they don't exist. Everything lives in a tree:

```
space                (top level; spaces do not nest)
└── bundle
    ├── docs         (named bundle docs; autoloaded binding instructions and read-on-demand docs)
    ├── artifacts    (small HTML tools that work on the bundle: a day sheet, a board, a chart)
    ├── assets       (script, style, images and fonts those pages share)
    ├── item-types   (schemas; each holds many items — this is where "todos" live)
    ├── files
    └── services     (named, driver-backed capabilities; agents run them, and author them with settings only)
```

Autoloaded bundle docs are where binding operating instructions belong; non-autoloaded bundle docs stay available to read on demand. Outside the tree: **user docs** — account-level notes that travel with the user (optionally autoloaded). A free-form note with no bundle context → user doc. Structured data → items of an item-type inside a bundle. A page that shows or works on those items → an artifact in the same bundle (needs `edit_bundles`), opened for the user with `show_artifact` (read the guide before writing or editing one: MCP `help {topic: "artifacts"}`); keep the data in the items, never in its HTML, which anyone who can read the bundle can read. A library, style, logo or font that several pages need → an asset of the bundle, which each page names in `assets`; `import_asset` copies one from another bundle that allows it, and `sideload_asset` takes one from the web (an exact version, and for script a digest from a source other than the URL; without one, ask the user). If several spaces or bundles could match the user's intent, ask the user rather than guessing.

## Connect

**MCP** (preferred for agents): streamable HTTP at `http://<host>:8787/mcp`, access key as bearer token (`?key=` works as a fallback for URL-only clients; where the operator switched key login off, keys are refused and clients connect through OAuth):

```sh
claude mcp add --transport http yap http://localhost:8787/mcp \
  --header "Authorization: Bearer <access-key>"
```

Tools disclose progressively: `load` → `load_space` → `load_bundle` (required before calling into a bundle) → `get_tools` (full second-tier descriptions and param specs; `load` carries only a lightweight manifest) → `call`. Compliant clients can also connect with zero config via OAuth — each instance is its own authorization server.

**REST**: every request needs `Authorization: Bearer <access-key>` (header only — no query-string auth on REST). Discover, don't guess:

```sh
curl -H "Authorization: Bearer $KEY" http://localhost:8787/v1/spaces
curl -H "Authorization: Bearer $KEY" http://localhost:8787/v1/spaces/<id>/bundles
curl -H "Authorization: Bearer $KEY" http://localhost:8787/v1/bundles/<id>/item-types
# query items (filters = JSON array, URL-encoded):
curl -H "Authorization: Bearer $KEY" \
  "http://localhost:8787/v1/bundles/<id>/items?itemType=Todo&filters=%5B%7B%22property%22%3A%22done%22%2C%22op%22%3A%22eq%22%2C%22value%22%3Afalse%7D%5D"
# create items:
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  http://localhost:8787/v1/bundles/<id>/items \
  -d '{"itemType": "Todo", "items": [{"title": "Ship it", "done": false}]}'
# store a free-form note for the account:
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  http://localhost:8787/v1/user-docs -d '{"name": "Standup", "content": "Moved to 10:30"}'
```

Full endpoint map, query operators, datatypes: [reference.md](reference.md)

## Run an instance

Install the CLI (Linux or macOS, Node 22+; **not on the npm registry** and no npm account needed — npm installs a prebuilt, dependency-free tarball from GitHub Releases):

```sh
curl -fsSL https://yap.tools/cli-install.sh | bash
```

The script never installs Node or uses sudo: without a writable global npm prefix it installs into `~/.local` and prints the `PATH` line to add (call `~/.local/bin/yap` by full path until then). `yap self-update` updates the CLI only (instances move with `yap upgrade`); `--edge` makes it track the rolling build of main, `--release` the latest release, `--version vX.Y.Z` a pin; without write access to its prefix it says to run it with `sudo`. `curl … | YAP_VERSION=vX.Y.Z bash` pins a release, `YAP_REF=main` installs the edge build; `YAP_INSTALL_PREFIX=<dir>` picks the prefix. The same script is the release asset `https://github.com/yap-tools/yap-core/releases/latest/download/install.sh`. By hand: `npm install -g https://github.com/yap-tools/yap-core/releases/latest/download/yap-cli.tgz`.

**An instance is a directory.** One-shot setup:

```sh
yap create my-yap --user ada --yes   # mkdir + init + start + users create, defaults: SQLite, files on disk, port 8787
```

Or stepwise, from inside the directory (or with `--dir <path>` on each command): `yap init` (names the instance in `.yap/instance.json`, writes `.env` with generated sysadmin + master keys — printed once; vendors the server into the directory at the latest release, `--version vX.Y.Z` to pin; then runs `yap check` through it) → `yap start` → `yap users create ada`.

Every instance has a name (1-40 of `a-z`, `0-9`, `-`; default: the folder's name, lower-cased and dashed), which its service is named after; `--name` on `init`/`create` sets it, `yap rename <new-name>` changes it and moves an installed service along, and `yap upgrade` names an instance from before names (in a terminal it asks; as an agent, `--json` or `--yes` takes the default). In a terminal, `init` and `create` ask for the name and every choice not given (Enter keeps the bracketed default) and confirm a summary before writing; as an agent, never rely on that: pass `--yes` or `--json` (neither ever prompts) and give the choices as flags. `--db sqlite|postgres`, `--storage fs|s3`, `--s3-bucket`, `--s3-region` (default `auto`), `--s3-endpoint` (R2, MinIO; leave out for AWS), `--s3-access-key-id`, `--s3-path-style`, `--port` (8787), `--base-url` (default `http://localhost:<port>`), `--name`, and `--user` on create. Secrets are never flags: put the Postgres URL in `YAP_DATABASE_URL` and the S3 secret in `YAP_S3_SECRET_ACCESS_KEY` in the environment (other choices also read their usual `YAP_*` names; a flag wins). A missing required value is a usage error (exit 2) naming the flag or variable, and nothing is written. The database and bucket must already exist. If `yap check` fails, `init` exits 1 (`refused`) with the `.env` written: fix it and run `yap check`; `create` stops before starting.

`yap users create` **prints the user's access key once**, with the MCP (`<baseUrl>/mcp`) and REST (`<baseUrl>/v1`) addresses — that key is the credential to give MCP/REST clients. Nothing is saved. The user mints more keys over REST with that key (`POST /v1/keys`); the operator can issue one for any user (`yap users keys issue <id> <name> [--role reader|writer|editor|manager]`). `--email <address>` records an email on the user, which invites them: when the operator configured a login provider (`YAP_OIDC_*`, see the repo's `docs/oidc-login.md`), the first provider login with that address (verified by the provider, or trusted for it) claims the account. An email is unique: an address another user already has is refused (`409`). That person can then be given access by address before they first log in: `grant_role` with `email` and `role` (REST `POST …/grants {"email", "role": "reader"|"writer"|"editor"|"manager"}`).

The CLI is the operator's tool: every command runs on the instance host, on one instance directory (the current one, or `--dir <path>` / `YAP_DIR`, so there is no need to `cd` first), and the only credential it holds is the sysadmin key from `.env`. It never acts as a user. To work with content from a terminal or a script, call REST with a user's access key (`curl -H "Authorization: Bearer $KEY" <baseUrl>/v1/spaces`), from anywhere that reaches the instance. The old user-lane commands (`yap spaces|bundles|items|keys|connections`), remote mode (`--url`/`--key`) and `users create --save` print one line saying so and exit 2, until 1.0.

**Scripting the CLI:** pass `--json` and parse stdout — it holds exactly one JSON document (the result; shapes in reference.md, under CLI) and nothing else, while progress goes to stderr. Read the exit code before the output: 0 success, 1 failure, 2 usage error (fix the arguments; `yap help <command> --json` lists a command's forms). On a failure stdout is empty and the last stderr line is `{"error":{"code","message","details"?}}`; act on `code` (`usage`, `not_found`, `not_running`, `unreachable`, `refused`, `api` with `details.status` and the API's `details.code`, `failed`), never on the message's wording. `serve` and `logs -f` refuse `--json`; for `backup`, `restore`, `driver`, `preflight` and `check` it needs the instance's server on this version or later (`yap upgrade`).

| Need | Command |
|---|---|
| Foreground / detached / supervised | `yap serve` / `yap start`+`stop` / `yap daemon install` |
| Survive reboots | `yap daemon install` — writes a systemd unit `yap-<name>.service` (Linux) or launchd LaunchAgent `tools.yap.<name>` (macOS, starts at login), named after the instance, and prints the activation commands to run. Do not hand-roll one. Run `yap stop` first so the port is free. |
| An instance under systemd, from anywhere | `yap --name <name> <command>` (or `YAP_NAME`): finds it through `yap-<name>.service`, including a code folder kept apart from the instance folder; `sudo yap --name <name> upgrade` is the whole upgrade (`--all` when several units run the same code). Not with `--dir`. |
| Rename the instance (and its service) | `yap rename <new-name>` |
| Health, logs, version bump | `yap status`, `yap logs -f`, `yap upgrade [version]` — checks the target against the data first and stops, changing nothing, if it could not start; `yap upgrade --check` only checks |
| The CLI itself is behind (a `note: … run yap self-update` on stderr, or `warnings` under `--json`) | `yap self-update` (with `sudo` when it says so); `YAP_NO_UPDATE_NOTICE=1` silences the notice |
| Find users and their ids | `yap users list [--external-id x]`, `yap users show <id>` |
| Add, change, remove a user | `yap users create <name> [--email a] [--external-id x] [--provider-login-only] [--deny cap,cap]`; `yap users update <id> [--email a \| --clear-email] [--deny cap,cap \| --clear-deny] [--provider-login-only true\|false]`; `yap users delete <id> --yes` |
| A user's keys and connected apps, as operator | `yap users keys list\|issue\|revoke <id> …`, `yap users connections list\|revoke <id> …` |
| Any other sysadmin call | `yap api <METHOD> </path> [body]` — raw passthrough with the sysadmin key; content routes refuse it |
| Content or a user's own keys from a terminal | REST with that user's key: `curl -H "Authorization: Bearer $KEY" <baseUrl>/v1/spaces` |

## Gotchas

| Trap | Reality |
|---|---|
| Inventing endpoints (`/v1/notes`, `/v1/todos`) | Only the tree resources exist — see reference.md |
| Using the sysadmin key as a user credential | Rejected. It is the operator credential: it provisions users and manages their access keys (`yap users`, `yap api`), and never reads or writes content |
| Showing `item://<id>` / `file://<id>` values to users | Opaque references — resolve them first (get items / `GET /v1/files/<id>/link`); driver-internal file reads use `ctx.reader.readFile` only when the driver declares `reads.files`; driver item reads use `ctx.reader.getItems` only when it declares `reads.items`; driver item write-backs use `ctx.writer.createItems` / `ctx.writer.updateItems` only when it declares `writes.items`; driver file write-backs use `ctx.writer.writeFile` only when it declares `writes.files` |
| Putting a password, token or API-key header into a service over MCP | Refused. `create_service` / `update_service` take settings only; call `secret_request` and give the user its form (widget or `origin_url`), so the secret goes from them straight to the server (they save it with their own full access key). Never ask the user to paste a secret into the chat. `get_service` shows `secretsSet`, never a value |
| Running a service an agent just wrote over MCP | Refused until a person approves it (`approved: false` in listings). Enter its secrets, then call `approval_request` and give the user its page (widget or `origin_url`); they approve with their own access key. Changing its params, pins, actions, `clear_runs_after` or settings over MCP turns it off again; a REST write of the config with a full key approves it (with an app's OAuth token or a scoped key, a REST create, config write, or change to params, pins, actions or `clear_runs_after` waits too). Never ask the user for an access key in the chat |
| Running a service again because its result is gone | A run with `clearedAt` did run: its service clears params and result a set time after each run (`clear_runs_after`). Read the result before `clearsAt`; do not repeat an action with side effects to get it back |
| Giving an agent or a machine a key | Prefer a scoped key: `POST /v1/keys` with `{"name", "scope": {"role": "writer"}}` with the user's own key. It acts as the user narrowed to that role, cannot manage keys, and cannot approve a service or enter its secrets, so the person keeps those decisions. A scope limits what, never where: for "only this space", create a separate user with grants there |
| Expecting open access | Default deny. Give a person the role `reader`, `writer`, `editor` or `manager` on a space or a bundle (`grant_role {email, role}`); one on a bundle decides alone there, higher or lower than the space's. Writing docs and building takes editor; deleting a bundle takes manager, over a manager connection |
