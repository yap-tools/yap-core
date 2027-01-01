<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo-light.svg" alt="Yap" width="260">
  </picture>
</p>

<p align="center">
  <strong>Navigable context for AI agents — self-hosted, API-first, MCP-native.</strong>
</p>

<p align="center">
  <a href="https://github.com/yap-tools/yap-core/actions/workflows/ci.yml"><img src="https://github.com/yap-tools/yap-core/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

---

Yap is an API-first, self-hosted, open-source system for building **navigable
contexts** that any AI agent can connect to over MCP. There is no UI: a REST
API is the entire product surface. It runs **on a single machine by
default** — SQLite and local-disk file storage, no external dependencies —
and the same codebase swaps to Postgres and S3-compatible object storage by
configuration alone.

Context is modeled as a filesystem-like tree an agent can descend:

```
context (root)
└── space            (many per system)
    └── bundle       (many per space)
        ├── docs        (one or more; autoloaded binding instructions and read-on-demand docs)
        ├── artifacts   (small HTML tools that work on the bundle)
        ├── assets      (script, style, images and fonts those tools share)
        ├── item-types  (one or more schemas; each holds many items)
        ├── files       (many static files)
        └── services    (many named, driver-backed capabilities agents can run)
```

Spaces do not nest. Combining bundles is a **runtime act** — a session loads
several bundles into an ephemeral working set; bundles are never merged on
disk. The one thing outside the tree is **user docs**: account-level guidance
that travels with a user across all their spaces (optionally autoloading at
session start).

## Quickstart

Install the CLI once, on Linux (WSL included) or macOS. Node 22+ with its
npm is the only prerequisite:

```sh
curl -fsSL https://yap.tools/cli-install.sh | bash
```

Then create an instance:

```sh
mkdir my-yap && cd my-yap
yap init                  # scaffold + install the server into this directory
yap start                 # serve it in the background
yap users create ada      # create your user; prints the key for your MCP or REST client
```

Or all of that in one go: `yap create my-yap`. In a terminal, `init` and
`create` first ask for the instance's name (see
[*Instance names*](#instance-names); the folder's name by default, `--name`
to give it), then where the data goes: the database (SQLite, or Postgres),
files (on disk, or S3 and compatibles such as R2 and MinIO), the port and
the public URL (and, for `create`, the first user's name). Each question
shows its default in brackets, so Enter all the way through gives SQLite
and files under `./data` on port 8787. A summary, secrets masked, comes
before anything is written. `--yes` takes the defaults without asking.

The same choices as flags, for a script or an agent. Secrets are never
flags, so they stay out of shell history: the Postgres URL and the S3
secret come from the environment, or from a hidden question.

```sh
export YAP_DATABASE_URL='postgres://yap:<password>@<db-host>:5432/yap'
export YAP_S3_SECRET_ACCESS_KEY='<secret>'
yap create my-yap --yes --db postgres \
  --storage s3 --s3-bucket yap-files --s3-access-key-id <key-id> \
  --s3-endpoint https://<account>.r2.cloudflarestorage.com \
  --base-url https://yap.example.com
```

The database and the bucket must exist already. After installing the
server, `init` runs `yap check`, which connects to both through it; if
either fails, the `.env` stays as written, and you fix it and run
`yap check` again. `create` stops there instead of starting the instance.

### How the CLI is installed

**No npm account is needed.** Nothing is published to the npm registry: npm
only installs a file, `yap-cli.tgz`, from the GitHub release. The package is
prebuilt and has **zero dependencies**, so no compiler is involved.

The one-liner runs [`scripts/install.sh`](scripts/install.sh), which every
release carries as `install.sh`. The same script straight from GitHub:

```sh
curl -fsSL https://github.com/yap-tools/yap-core/releases/latest/download/install.sh | bash
```

- It stops, and says where to get Node 22, when `node` or `npm` is missing or
  Node is older. It never installs Node and never uses sudo.
- It installs into the global npm prefix. When you cannot write there, it
  installs into `~/.local` instead, and prints the line to add to your shell
  profile if `~/.local/bin` is not on your `PATH`. It edits no profile itself.
- `YAP_VERSION=v0.10.0` installs that release instead of the latest and pins
  it, `YAP_REF=main` installs the edge build of main (below), and
  `YAP_INSTALL_PREFIX=<dir>` installs under that directory. Set them on the
  shell that runs the script: `curl … | YAP_VERSION=v0.10.0 bash`.

By hand, with npm alone:

```sh
npm install -g https://github.com/yap-tools/yap-core/releases/latest/download/yap-cli.tgz
```

### Keeping the CLI up to date

The CLI updates itself; instances are not touched (each moves with
`yap upgrade`):

```sh
yap self-update              # the newest build of what it tracks
yap self-update --edge       # track main instead (also: --ref main)
yap self-update --release    # back to the latest release
yap self-update --version v0.10.0   # pin a release
```

It tracks the latest release unless told otherwise, and remembers the
choice in its own build info. A pinned release stays pinned:
`yap self-update` reinstalls the pin, `--release` unpins it. **Edge** is a
rolling build of `main`: CI replaces the `edge` prerelease on every push to
`main` that passes the tests. Only `main` has one: `--ref` names no other
branch.

It installs into the npm prefix it is installed in, with the same
`npm install -g` the install script uses. If you cannot write there (a
global install owned by root), it changes nothing and prints the
`sudo …/bin/yap self-update` command to run instead.

Nothing checks for updates in the background. `yap status`, `upgrade`,
`check` and `version` (run in an instance) say when the instance's server
is a newer version than the CLI, and `yap upgrade` and `yap version` look
up the newest CLI for what it tracks (a 3-second lookup; silent if GitHub
does not answer) and say `a newer yap is available (0.10.1): run yap
self-update`. A notice goes to stderr, or into a `warnings` array of the
document with `--json`, and never changes the exit code.
`YAP_NO_UPDATE_NOTICE=1` turns them off. `YAP_RELEASES_URL` points the
lookup and `self-update` at an https mirror of the releases.

**An instance is a directory.** `yap init` records the instance's name in
`.yap/instance.json`, writes a `.env` (generated
**sysadmin key** and master key — printed once, never overwritten — and the
database and storage settings chosen, with the options not chosen left in
as comments), a `data/` folder for the database and files, and vendors the
Yap server from GitHub Releases (prebuilt) into the directory's own
`node_modules` at the latest release (`--version v0.2.0` to pin). Then it
runs `yap check` through that server. The global
`yap` is just the manager:
`serve`/`start` always run *the directory's* copy, so every instance keeps
its own version, keys, data, and port (`--port` at init). Run as many
instances as you like — one directory each; `yap upgrade` moves a single
instance forward when you choose.

`yap users create` is the bootstrap: it reads the sysadmin key from `.env`,
creates the user over the instance's own API, and prints the returned access
key once, with the addresses to connect to. Nothing is saved, so the key
lives only in the client it is given to. The CLI never acts as a user: a
person works with their content over MCP and REST. Connect any MCP client to
`http://localhost:8787/mcp` with the key as a bearer
token (or `?key=` as a fallback for URL-only clients — bearer is preferred;
query strings leak into logs, and Yap redacts keys from its own logs for
exactly that reason). Where the operator has switched key login off
(`YAP_KEY_LOGIN=false`, see *Switching key login off*), a key is refused
there, `?key=` included, and clients connect through OAuth instead.

The server listens on `:8787` (one process, one port): REST under `/v1`, MCP
at `/mcp`, origin-hosted widget pages under `/w/`, health at `/health`.

## Teach your agent Yap

A coding agent that hasn't seen Yap will guess at endpoints. The
[Yap skill](skills/yap/SKILL.md) fixes that — one command installs it into
Claude Code, Cursor, Copilot, and most other agents via
[skills.sh](https://skills.sh):

```sh
npx skills add yap-tools/yap-core
```

## The CLI

The CLI is the operator's tool. It runs on the instance host, and the only
credential it holds is the instance's sysadmin key from `.env`. Run commands
from inside the instance directory, or pass `--dir`
([below](#naming-the-instance-directory)). Commands that act on the running instance go
through its HTTP API — the CLI never touches the database — so they have
exactly the sysadmin lane's authority: provisioning users and managing their
keys and connected apps, never reading or writing content. People work with their content over
MCP (`/mcp`) and REST (`/v1`) with their own access key. `yap help` lists the
commands; `yap help <command>` (or `yap <command> --help`) shows one without
running it:

```sh
yap status                      # name, pid, health, server version
yap logs -f                     # follow .yap/logs/yap.log
yap check                       # can the server reach its database and file storage?
```

`yap check` loads the instance's configuration the way the server does and
tests what it names. For SQLite, that the database file's folder is
writable; for Postgres, that it connects and answers, with the server
version, and a warning (not a failure) when the database holds tables but
no Yap migrations. For files, it writes a few bytes under `yap-check/` in
the store, reads them back and deletes them. Nothing else is written and
nothing is created, so it is safe on a live instance. Each check prints
one line; when either fails it exits 1 with the error (secrets left out).
It runs inside the instance's installed server, which has the Postgres and
S3 clients the CLI does not.

### Naming the instance directory

A script or an agent can name the instance instead of changing into it:

```sh
yap status --dir /srv/yap/team      # also --dir=<path>, anywhere on the line
YAP_DIR=/srv/yap/team yap status    # the same, from the environment
```

`--dir` wins over `YAP_DIR`; with neither, the command works on the current
directory. The directory must exist (`yap init` does not make it), except for
help (`yap help`, `--help`) and `yap version`, which work whatever is named.
The command then behaves as if run from inside it, so a relative path in an argument
(`backup --out`, `restore <path>`, `driver add ./pkg`) is relative to the
instance directory. `yap create <dir>` takes its directory as an argument: it
refuses `--dir` and ignores `YAP_DIR`.

On Linux, an instance that runs under systemd can also be named by its name,
from anywhere: `yap --name <name> status` (or `YAP_NAME=<name>`). See
[*Running under systemd*](#running-under-systemd).

### Instance names

Every instance has a name: the one handle an operator uses for it. Its
service is named after it (`yap-<name>.service`, `tools.yap.<name>`). The
instance is still a folder; the name is a property of that folder, kept in
`.yap/instance.json` as `{ "name": "<name>" }`. It is not in the `.env`, so it
is not edited alongside the settings and does not reach the server's
environment.

A name is 1-40 characters of `a-z`, `0-9` and `-`, not starting or ending
with `-`. Anything else is a usage error (exit 2) naming the rule. The
suggested name is the folder's, lower-cased, with every run of other
characters turned into one `-` (`My Yap` becomes `my-yap`), or `yap` if
nothing is left.

`yap init` and `yap create` ask for it first (`Instance name [<default>]`),
or take `--name <name>`. Without a terminal, or with `--yes` or `--json`,
the default is used unless `--name` is given. An invalid `--name` stops
before anything is written. `yap status` shows it.

```sh
yap rename team-prod      # the only way to change it
```

`yap rename <new-name>` works on named and unnamed instances, and the same
name again changes nothing. If the instance has a service under its old name
(or, for an instance from before names, under the folder's name, which is
what `yap daemon install` used then) that runs this folder, the service moves
with it: it is stopped and disabled, the same unit or plist is written under
the new name with only the name-derived parts changed (file name,
`Description`, launchd `Label`), the old file is removed (a systemd drop-in
folder, `yap-<old>.service.d`, moves along), systemd is reloaded, and the new one is enabled and started, then `/health` is waited
for. A service that was not enabled is not enabled under the new name, and one
that was not running is not started. If a service with the new name already
exists, the rename is refused before anything changes, unless it already runs
this folder and nothing is being moved onto it. Then the name is written.
`--json` prints `{name, previous, service: {from, to} | null}`.

Nothing is rolled back when a service step fails midway. The error lists the
steps done and not done, as the commands to finish by hand, and which unit
files exist; the name stays as it was. Finish the steps, then run
`yap rename <new-name>` again to record the name.

An instance from before names keeps working without one; `yap status` shows
`name  (none): run yap rename <name>`. `yap upgrade` names it before anything
else: in a terminal it asks (`This instance has no name yet. Name
[<default>]:`); without one, or with `--yes` or `--json`, it takes the
default and says so. It names the instance the way `yap rename` does, so a
service moves with it, then carries on with the upgrade. `upgrade --check`
names nothing. `yap daemon install` does the same for an unnamed instance,
or takes `--name` as the name.

### Scripting and agents

Every command takes `--json`, anywhere on the line like `--dir`. stdout then
holds exactly one JSON document, the command's result, and nothing else.
Progress (`checking …`, `backing up …`, `restarting …`, npm's install output)
and notes go to stderr. A failure leaves stdout empty and prints one line on
stderr, `{"error":{"code","message","details"?}}`, where `code` is one of
`usage`, `not_found`, `not_running`, `unreachable`, `refused`, `api` (the
instance answered with an error: `details` carries the HTTP `status` and the
API's own `code`) or `failed`. Exit codes, with or without `--json`: 0
success, 1 failure, 2 usage error (bad or missing arguments, an unknown
command or flag). `serve` and `logs -f` refuse `--json`. `backup`, `restore`,
`driver`, `preflight` and `check` run inside the instance's installed server, so their
`--json` needs that server on this version or later (`yap upgrade`); `check`
needs it either way. `init` and `create` never ask anything under `--json`. The
shape each command prints is listed in
[skills/yap/reference.md](skills/yap/reference.md#cli).

### Users

`yap users` is the operator's account surface. `<id>` is the user id that
`yap users list` prints:

```sh
yap users list                  # every user; --external-id <x> finds one
yap users show <id>
yap users create ada --email ada@example.com   # also --external-id, --provider-login-only, --deny
yap users update <id> --deny manage_keys       # restrict an account; --clear-deny lifts it
yap users update <id> --email ada@example.com  # invite: a provider login with this email (verified, or trusted for that provider) claims the account; --clear-email removes it
yap users update <id> --provider-login-only false  # let a provider-login user have a key again
yap users keys list <id>
yap users keys issue <id> recovery --role editor   # printed once; leave --role out for a full key
yap users keys revoke <id> <keyId>
yap users connections list <id>                # a user's connected apps
yap users connections revoke <id> <grantId>
yap users delete <id> --yes     # the user, their personal space and everything in it
```

`--deny` replaces the whole list of denied account capabilities. `delete` does
nothing without `--yes`, and no command prompts, so scripts can run them all.
`yap user create` is a deprecated alias of `yap users create` until 1.0.

Anything else on the sysadmin lane goes through `yap api`, the raw passthrough:

```sh
yap api GET /v1/users/<id>      # the server's JSON as it is
```

`yap api` always sends the sysadmin key. Content routes (`/v1/spaces`,
`/v1/keys`, …) refuse it, and `yap api` prints that refusal as the server
words it. To work with content, or with a user's own keys and connected apps,
call REST with that user's key:

```sh
curl -H "Authorization: Bearer $YAP_USER_KEY" http://localhost:8787/v1/spaces
```

Earlier versions also let the CLI act as a user. The commands that did
(`yap spaces`, `bundles`, `items`, `keys`, `connections`), remote mode
(`--url`/`--key`) and `yap users create --save` now answer with one line
saying where the work went, and exit 2 (a usage error); they go entirely at 1.0.
A user's own keys and connected apps are on REST only (`/v1/keys`,
`/v1/oauth/grants`), so `yap keys` and `yap connections` point there and to
`yap users keys` / `yap users connections`. `--sysadmin`
on `yap api` is accepted and ignored until then. `YAP_URL` and `YAP_KEY` are
ignored. A key saved by `--save` in `.yap/credentials.json` is left in place
and `yap status` points it out: delete it, and revoke the key if nothing else
uses it.

Three ways to run an instance, by how much you need it to survive:

| | Verbs | Survives logout | Survives reboot/crash |
|---|---|---|---|
| Foreground | `yap` / `yap serve` | no | no |
| Detached | `yap start` / `stop` | yes | no |
| Supervised | `yap daemon install` | yes | yes |

`yap daemon install` generates a systemd unit (Linux) or launchd plist
(macOS) pointing at the instance directory and prints the activation
commands — the OS owns supervision; the CLI deliberately is not a process
manager. The service is named after the instance (see
[*Instance names*](#instance-names)): `yap-<name>.service` or
`tools.yap.<name>`. On a named instance, a `--name` other than its own is a
usage error pointing at `yap rename`; a service of that name that runs
another folder is refused, never overwritten. `yap daemon uninstall` removes
the instance's service, or, on an instance without a name, the one named
after the folder (or the one `--name` names, by the looser rule
`daemon install --name` followed before names).

`yap upgrade [version]` reinstalls the vendored server and restarts
a running instance (see *Upgrading* below).

### Upgrading

An instance without a name is named first (see
[*Instance names*](#instance-names)); `--check` names nothing.

`yap upgrade [version]` checks the new version against the instance's data
before it installs anything, so an upgrade cannot leave an instance that
refuses to start:

1. It installs the target into a staging directory (`.yap/staging`), leaving
   the installed server, and the process running it, as they are.
2. It runs the staged version's `yap preflight` against the live database.
   Preflight opens the database read-only and runs the checks of every
   migration that version would apply (see *Backups* for what they guard
   against). A running server keeps serving meanwhile.
3. If a check fails, the upgrade stops: it prints what to change and on which
   rows, installs nothing, takes no backup and does not restart. The old
   version is still installed and running. Make the change, then run
   `yap upgrade` again.
4. Otherwise it backs up with the installed server, installs the exact build
   it checked, and restarts an instance started with `yap start`.

`yap upgrade [version] --check` does steps 1 and 2 only: it reports, exits 1
when the target would refuse to start, and changes nothing. The staging copy
is removed after every run. A target from before preflight has nothing to
run in step 2; the upgrade says so and goes on.

`yap preflight` on its own checks the server installed in the instance
against its data, and exits 0 or 1. Run from a different build of yap-core
(`node <path>/dist/index.js preflight` in the instance directory), it checks
that build.

The check is a snapshot: data written after it can still trip a check. The
server runs the same checks again right before it migrates at startup and
refuses to start, changing nothing, if one fails.

Run in the instance folder under `yap daemon install` (systemd or launchd),
and on any host where the code is installed some other way, `yap upgrade`
does not restart the server, and a server that refuses to start is restarted
over and over by the supervisor. Run `yap upgrade --check` (or, after
installing the new version by hand, `yap preflight`) before you restart it.
On Linux, `yap --name <name> upgrade` does the whole upgrade through the
systemd unit, restart included (see *Running under systemd*).

**Tracking `main` (dev builds).** The `--version` argument (on `init`,
`create`, and `upgrade`) also accepts a branch name or commit instead of a
release tag: `yap init --version main` builds the server from the tip of
`main` from source and vendors it the same way a release is. This needs `git`
on the host (npm builds from source, pulling the toolchain transiently). The
instance remembers the ref, so a bare `yap upgrade` re-pulls the current tip
of that branch, and `yap status` shows it (`0.9.0+a1b2c3d (main, git)`).
`yap upgrade latest` (or any `vX.Y.Z`) switches back to releases. Intended for
test instances that need to run ahead of the latest release.

**Version strings.** A release is its package version (`0.9.0`). A build from
a git checkout between releases adds its commit (`0.9.0+a1b2c3d`, semver
build metadata): `npm run build` records it in `dist/build-info.json`. The
same string is what `yap version`, `yap status`, `init` and `upgrade` print
and what the MCP handshake carries. JSON keeps the two apart, as `version` and
`commit` (null for a release): `--json` output, the MCP `whoami` tool and
`GET /v1/whoami`. npm builds a server installed from a GitHub ref (above) from
a source archive without `.git`, so `init`, `create` and `upgrade` write the
commit npm's lockfile names into the installed server's `build-info.json`.

Running from a checkout: the repo root is itself an instance directory
(`cp .env.example .env`, then `npm run dev` — serve runs in-process when no
vendored server is present). Config comes from the environment, with an env
file as fallback — `YAP_ENV_FILE` if set, else `./.env` (Node's built-in
parser, no dependency). Real environment variables override file entries, so
a deployment can inject secrets via the environment and leave the file for
local dev.

### Running under systemd

`yap daemon install` writes `yap-<name>.service` for the instance (see
*Instance names*). From then on every command can find the instance by that
name, from any folder, instead of being run inside it:

```sh
yap --name team status          # or YAP_NAME=team yap status
yap --name team logs -f         # journalctl -u yap-team.service -f
sudo yap --name team upgrade    # back up, check, install, restart
```

`--name <name>` (or `YAP_NAME`) goes before or after the command, and works
for every command but `init`, `create` and `rename` (which take `--name` as
the new instance's name, or work on a folder), `serve` (systemd runs the
server) and `daemon` (run it in the instance folder). It cannot be combined
with `--dir` or `YAP_DIR`, and it needs systemd: on macOS it is a usage error.

The name maps to the unit `yap-<name>.service`. As root, yap looks for it
among the system's units; otherwise among the user's (`systemctl --user`)
first, then the system's. It reads the layout from the unit, never from the
instance's `.env`:

- the **instance folder** (`.env`, `data/`, `drivers/`, backups,
  `.yap/instance.json`) is the unit's `WorkingDirectory`, or the folder of
  its first `EnvironmentFile`;
- the **code folder** (`node_modules/yap-core`, the saved server source and
  upgrade staging in its `.yap/`) is the part of the `ExecStart` entry
  before `node_modules`;
- the **node** that runs the server's own commands (`check`, `preflight`,
  `backup`, `restore`, `driver`) is `ExecStart`'s first word;
- the **service user** is the unit's `User`/`Group` (root when unset).

The instance folder's `.yap/instance.json` must hold the same name; an
instance from before names is named after the unit at its next upgrade. For a
unit `yap daemon install` wrote, code and instance folder are the same.

With `--name`, `start`, `stop` and `restart`-on-upgrade go through
`systemctl` (waiting for `/health`), `status` reads the unit's state and main
pid (its `--json` says `"manager": "systemd"` and the unit), and `logs` reads
the journal. The pid file and `.yap/logs` are not used. `users` and `api`
read the base URL and sysadmin key from the instance folder's `.env`; when it
can't be read, yap says to run as root or as the service user.

**A hardened layout.** The server's code can sit in a root-owned folder the
service user cannot change, apart from the instance folder that user owns:

```ini
# /etc/systemd/system/yap-main.service
[Unit]
Description=Yap instance main
After=network.target

[Service]
ExecStart=/usr/bin/node /opt/yap/node_modules/yap-core/dist/index.js serve
WorkingDirectory=/var/lib/yap
User=yap
Group=yap
Restart=always

[Install]
WantedBy=multi-user.target
```

`/opt/yap` (with `node_modules/yap-core` in it) is owned by root and
`/var/lib/yap` by `yap`. Then the whole upgrade is:

```sh
sudo yap --name main upgrade
```

It stages the new version in the code folder and runs its preflight against
the instance, backs the instance up, installs into the code folder, restarts
the unit and waits for `/health`. As root, everything that writes the
instance folder (backups, restores, drivers, `yap check`'s probe, naming the
instance) runs as the unit's `User`/`Group`, so nothing there becomes
root-owned, and they get a bare environment (`PATH`, locale, time zone,
`TMPDIR` when set, the user's `HOME`), none of root's other variables. Only
the install into the code folder runs as root, and only into a code folder
root alone can change: if the code folder or its `.yap` is owned by someone
else, or writable by group or others, an upgrade as root for a unit with
another `User` stops before anything happens. Every instance's commands read that instance's own `.env`,
whatever `YAP_ENV_FILE` the shell carries. Run without root by a user who
cannot write the code folder, `upgrade` stops up front: `the code folder
/opt/yap is not writable by <user>: run as root`.

**Several instances on one code folder.** Installing into a code folder moves
every instance that runs from it to the new code at its next restart. So
before it changes anything, `upgrade` lists the other `yap-*.service` units in
the same scope (`systemctl list-unit-files`) whose `ExecStart` runs the same
code folder (symlinks resolved), and if there are any it stops and names them.
`--all` upgrades them together: every instance is named if it has no name yet,
the new version is staged once and preflighted against every instance's
database (any refusal stops it before the code folder is touched), every
instance is backed up, the code is installed once, and every running unit is
restarted and its `/health` waited for, each reported. `--skip-backup`,
`--no-restart` and `--check` apply to all of them; `--json` lists each
instance with its result. Only instances run by a `yap-<name>.service` unit
can be seen: an instance started some other way from the same code folder is
not found, and comes up on the new code at its next restart.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `YAP_ENV_FILE` | — | Explicit env-file path (beats the instance directory's `./.env`) |
| `YAP_SYSADMIN_KEY` | *(required)* | Operator credential: user provisioning and any user's access keys over REST |
| `YAP_MASTER_KEY` | *(required)* | Base64 32 bytes: service-config encryption + link/token signing |
| `YAP_PORT` / `YAP_HOST` / `YAP_BASE_URL` | `8787` / `0.0.0.0` / `http://localhost:8787` | Listener + minted-link base |
| `YAP_DB` | `sqlite` | `sqlite` or `postgres` |
| `YAP_SQLITE_PATH` | `./data/yap.db` | SQLite database file |
| `YAP_DATABASE_URL` | — | Postgres connection string (when `YAP_DB=postgres`; requires Postgres 13+) |
| `YAP_BLOB` | `fs` | `fs` or `s3` |
| `YAP_BLOB_FS_ROOT` | `./data/blobs` | Local blob root |
| `YAP_S3_BUCKET` / `YAP_S3_REGION` / `YAP_S3_ENDPOINT` / `YAP_S3_ACCESS_KEY_ID` / `YAP_S3_SECRET_ACCESS_KEY` / `YAP_S3_FORCE_PATH_STYLE` | — | S3-compatible storage (R2/GCS-interop/MinIO via endpoint) |
| `YAP_DRIVERS_DIR` | `./drivers` | Installed service drivers, one package folder each; loaded at startup |
| `YAP_MAX_FILE_SIZE_BYTES` | 50 MiB | File size cap (uploads and sideloads) |
| `YAP_MIME_ALLOWLIST` | `*` | Comma list; supports `type/*` patterns |
| `YAP_UPLOAD_TTL_SECONDS` / `YAP_DOWNLOAD_TTL_SECONDS` / `YAP_WIDGET_TOKEN_TTL_SECONDS` / `YAP_SECRET_REQUEST_TTL_SECONDS` | 600 / 14400 / 600 / 600 | Link/token lifetimes; the last is how long a secret form or a service approve page stays open |
| `YAP_OAUTH_ACCESS_TOKEN_TTL_SECONDS` / `YAP_OAUTH_REFRESH_TOKEN_TTL_SECONDS` / `YAP_OAUTH_CODE_TTL_SECONDS` | 3600 / 30 days / 60 | OAuth token and authorization-code lifetimes |
| `YAP_OAUTH_MAX_ROLE` | *(unset = manager)* | Highest role the consent screen offers and grants (`reader`, `writer`, `editor`, `manager`), whatever the login method |
| `YAP_OIDC_PROVIDERS` / `YAP_OIDC_<NAME>_ISSUER` / `_CLIENT_ID` / `_CLIENT_SECRET` / `_LABEL` / `_GRANT_MAX_DAYS` | *(none)* | OpenID Connect login providers for Core's own pages; needs `YAP_BASE_URL` ([docs/oidc-login.md](docs/oidc-login.md)) |
| `YAP_OIDC_<NAME>_PRESET` / `_EMAIL_CLAIM` / `_TRUST_EMAIL` / `_SUBJECT_CLAIM` | `generic` (`google` for Google's issuer, `yap` for Yap Login's) | How a provider's ID token is read: a preset (`generic`, `google`, `entra`, `yap`; `yap` also supplies the issuer) and per-claim overrides ([docs/oidc-login.md](docs/oidc-login.md#provider-presets)) |
| `YAP_OIDC_GRANT_MAX_DAYS` / `YAP_OIDC_SIGNUP` / `YAP_OIDC_ALLOW` | 30 / `false` / *(empty)* | Lifetime of a grant made after a provider login; sign-up on a first login; the sign-up allowlist (addresses and `@domain`) |
| `YAP_KEY_LOGIN` | `true` | `false` switches access-key login off for the whole instance: pages offer only the providers, no user key can be made, and user keys are refused on `/v1` and `/mcp`. Needs a provider, or startup fails ([docs/key-login.md](docs/key-login.md)) |
| `YAP_SIDELOAD_ENABLED` | `true` | `false` turns off sideloading (the server fetching a caller-supplied URL into a bundle) for the whole instance, for files and for artifact assets |
| `YAP_SIDELOAD_TIMEOUT_MS` | 60000 | Wall-clock budget for one sideload: DNS, every redirect and the body |
| `YAP_HTTP_TIMEOUT_MS` | 30000 | The http driver's per-call timeout (no automatic retries) |
| `YAP_EGRESS_ALLOW_HOSTS` | *(empty)* | Comma list of exact host names and IP addresses that may reach private addresses through any driver's egress (the SSRF guard's exceptions). No wildcards or CIDR ranges: an entry with `*` or `/` stops startup. An allowed name stands for every address it resolves to, private and metadata addresses included, so list only names you control. The older names `YAP_HOOK_TIMEOUT_MS` and `YAP_HOOK_ALLOW_HOSTS` are still read when the new one is unset, with a warning at startup |
| `YAP_RUN_WAIT_CAP_MS` | 25000 | Ceiling on a caller's `wait_ms`: how long `run_service`/`POST /v1/services/:id/run` may block before returning a still-running run |
| `YAP_RUN_TIMEOUT_CAP_MS` | *(unset = uncapped)* | Operator ceiling on any driver action's own `timeoutMs` |
| `YAP_MAX_RUNS_IN_FLIGHT_PER_USER` | 50 | Service runs one user may have in flight on one process, over all bundles; a start beyond it is refused with 429. `0` = no limit (see *Runs in flight*) |
| `YAP_RUN_RETENTION_DAYS` | 7 | Terminal runs (`succeeded`/`failed`) older than this are pruned. A service can have its runs' params and result cleared sooner (`clear_runs_after`) |
| `YAP_EVENT_RETENTION_DAYS` | 7 | Change-log events older than this are pruned, in batches, on the sweep interval; `0` keeps them forever ([docs/change-log.md](docs/change-log.md)) |
| `YAP_EVENTS_MAX_CONNECTIONS` | 500 | Open event-feed connections (`GET /v1/events`) one process serves at once; beyond it, 429 ([docs/events-feed.md](docs/events-feed.md)) |
| `YAP_EVENTS_MAX_PER_USER` | 20 | Open event-feed connections one user may hold on one process; beyond it, 429 |
| `YAP_SCHEDULER` | `on` | Whether this process fires service schedules: `on` or `off`. Turn it on in exactly one process per database (see *Schedules*) |
| `YAP_ORPHAN_SWEEP_INTERVAL_MS` / `YAP_ORPHAN_MAX_AGE_MS` | 10 min / 60 min | Reserved-placeholder cleanup; the interval also paces run and change-log retention, and removing the params and result of cleared runs |
| `YAP_BACKUP_BEFORE_MIGRATE` | `true` | Snapshot automatically before pending schema migrations |
| `YAP_BACKUP_SINK` | `fs` | Where archives go: `fs` or `s3` |
| `YAP_BACKUP_FS_ROOT` | `./data/backups` | Local archive directory |
| `YAP_BACKUP_S3_BUCKET` / `YAP_BACKUP_S3_PREFIX` / `YAP_BACKUP_S3_REGION` / `YAP_BACKUP_S3_ENDPOINT` / `YAP_BACKUP_S3_ACCESS_KEY_ID` / `YAP_BACKUP_S3_SECRET_ACCESS_KEY` | — | S3 archive sink (credentials fall back to `YAP_S3_*`/`AWS_*`) |
| `YAP_BACKUP_SCHEDULE` | — | Cron expression for scheduled backups (off when unset) |
| `YAP_BACKUP_KEEP` | *(keep all)* | Prune the sink to the newest *n* archives after scheduled runs |

## Backups

Backups are portable by construction: one archive format (a gzipped tar of
per-table JSONL dumps plus blob bytes, with a checksummed manifest) that
restores into **any** storage combination — SQLite or Postgres, local disk or
S3. A backup taken on a laptop's SQLite instance restores into a Postgres/S3
deployment unchanged, which also makes backups the migration path between
backends.

They are taken automatically at the moments data is at risk:

- **Before schema migrations** — at startup, when the server detects pending
  migrations on an existing database, it writes a backup first. If that
  backup fails, the server refuses to start rather than migrate data it
  could not save (`YAP_BACKUP_BEFORE_MIGRATE=false` opts out). A migration
  that cannot take the data as it stands is checked first and applies
  nothing: the server refuses to start and logs what to change. So far one
  does: `0019_unique_user_email` stops when users share an email address and
  names them; give all but one of each a different email or none on the
  previous version (`PATCH /v1/users/:id {"email": null}`), then upgrade again.
  `yap upgrade` runs the same checks before it installs a new version (see
  *Upgrading*), so they normally stop an upgrade instead of a start.
- **Before upgrades** — `yap upgrade` backs up via the currently-installed
  server before swapping code (`--skip-backup` opts out), once the new
  version has passed its preflight against the data (see *Upgrading*); an
  upgrade that stops at preflight takes no backup.
- **On a schedule** — set `YAP_BACKUP_SCHEDULE="0 3 * * *"` and optionally
  `YAP_BACKUP_KEEP=7`; the server runs the schedule in-process, no cron job
  needed.

And by hand:

```sh
yap backup                      # write an archive to the configured sink
yap backup --out snapshot.tar.gz
yap backup list
yap restore --latest            # replace this instance's data (server stopped)
yap restore yap-backup-20260612T030000Z-scheduled.tar.gz
```

A backup is written whole into a work folder under the instance's `.yap/tmp/`
before the sink takes it, and a restore downloads its archive there, so
neither needs free space in `/tmp`. The folder is removed when the run ends;
one left by a crash is removed by the next backup or restore once it is a day
old. The disk holding the instance folder needs room for the archive while a
backup runs (twice that with the `fs` sink on the same disk, which copies it
into place). Whoever takes the backup must be able to write `.yap/`; for
scheduled and pre-migration backups that is the server's user, in the folder
the server runs in. So run a backup or restore as that user (`--name` does):
one run as root and cut short can leave a `.yap/tmp/` only root can write,
which has to be removed by hand.

Restore brings a fresh database to exactly the archive's schema version,
loads the data, then lets the normal startup migration carry it forward. So
rolling back a bad upgrade is: `yap upgrade <previous-version>`, then
`yap restore --latest`. Archives never include `.env` — keys and secrets stay
out of backups; restoring onto a new machine needs the instance's `.env`
restored separately.

An archive's manifest records the version that wrote it (`yapVersion`, and
`yapCommit` for a build between releases). `yap restore` says it, and so does
`yap backup list` for archives on local disk; for an S3 sink the list leaves
it out, since reading it means downloading the archive.

The bytes of files and of artifact assets are both in the archive.
Backups include the change log (see below), and a restore keeps its ids.
An archive made before a run's content was cleared still holds it
([docs/clearing-runs.md](docs/clearing-runs.md)).

## Change log

Every change to bundle content (items, files, docs, artifacts, assets, item-types and their
properties, services, schedules, runs) and to bundles and spaces is written as
one row of an append-only `events` table, in the same transaction as the
change. An event names what changed and never its values: its `kind`, `op`
(`create`, `update`, `delete`, or `status` for a run), the entity's id, the
changed field names of an update, the user who made it and the surface it came
through (`mcp`, `rest`, `schedule`, `driver` or `system`). Its integer `id` is
a cursor that only goes up, so a reader keeps the last id it saw and reads what
came after.

Deleting a bundle, space or item-type logs one event for it and none for what
went with it: a reader drops everything it holds under it. Grants, keys and
users are not logged. Events are kept for `YAP_EVENT_RETENTION_DAYS` (default
7; `0` keeps them forever). The full shape, what is and isn't logged, and how
ordering holds when several processes share one Postgres database are in
[docs/change-log.md](docs/change-log.md).

### Following it live

`GET /v1/events` serves the log as it is written, for the spaces and bundles a
client names, filtered to what that caller may read:

```sh
curl -N -H "Authorization: Bearer $YAP_USER_KEY" -H "Accept: text/event-stream" \
  "http://localhost:8787/v1/events?space=<space id>"
```

It is a Server-Sent Events stream: a replay of everything after the client's
cursor (`after`, or the `Last-Event-ID` header), then each change as it
commits, with `reset` when the cursor has been pruned and `reauth` when the
credential stops working. Without `Accept: text/event-stream` it answers once,
as JSON, waiting up to `wait` ms for an event: a long-poll for clients that
cannot stream. Item events need `read_items`, file events `read_files`, run
events `run_services`, the rest any capability on the bundle. The stream, the
long-poll, a client example and how it works across several processes are in
[docs/events-feed.md](docs/events-feed.md).

Agents, which cannot hold a stream open over MCP, read the same log with the
`list_events` and `wait_events` tools (see [The MCP surface](#the-mcp-surface)).

## The MCP surface

Progressive disclosure — a small fixed tool set that reveals the tree one
layer at a time, so an agent can resolve "show me open todos" by reading
metadata and descending only into the relevant branch:

- **`load`** → reachable spaces (id, name, description, keywords, role) +
  autoloading user docs + a lightweight second-tier tool manifest
- **`load_space`** → the space's instructions and bundles
- **`load_bundle`** → binding docs, the artifacts by name and description, the
  assets their pages can share,
  item-type schemas, files, services (plus a
  legacy `hooks` projection — see [Files, services, widgets](#files-services-widgets))
  (required before calling into a bundle)
- **`get_tools`** → expand the second-tier manifest when full descriptions or
  parameter specs are needed. Pass `names` to fetch only those full specs, or
  omit `names` to fetch the manifest directly.
- **`call`** → the single execution verb: a batch of second-tier operations,
  each targeting a bundle (`bundle_id`) or the call's space (omit it) and
  succeeding/failing independently. Data & content: `query_items`, `get_items`,
  `create_items`, `update_items`, `delete_items`, `get_doc`, `read_docs`,
  `create_doc`, `update_doc`, `patch_doc`, `delete_doc`,
  `get_artifact`, `create_artifact`, `update_artifact`, `patch_artifact`,
  `delete_artifact`,
  `list_assets`, `get_asset`, `read_asset`, `create_asset`, `update_asset`,
  `sideload_asset`, `share_asset`, `import_asset`, `delete_asset`,
  `list_files`, `show_file`, `upload_request`, `upload_complete`, `sideload_file`,
  `update_file`, `delete_file`,
  `run_service`, `get_run`, `list_runs`, `create_schedule`, `update_schedule`,
  `delete_schedule`, `list_schedules`, and the deprecated `fire_hook` alias
  (kept until 1.0). The change log: `list_events` reads it after a cursor and
  `wait_events` waits (up to `wait_ms`, capped like a run's) for the next
  matching event, on a bundle or, without `bundle_id`, on the whole space;
  `wait_events` with `kinds: ["run"]` and `entity` set to a run id returns on
  each status change of that run, so waiting for a run is one call in a loop
  rather than `get_run` polling. Same filtering as `GET /v1/events`
  ([docs/events-feed.md](docs/events-feed.md#over-mcp)). Service authoring (`edit_services`): `get_service`,
  `create_service`, `update_service`, `delete_service`, `secret_request` and
  `approval_request`.
  Management (gated by the matching capability): `update_space` /
  `delete_space`, `list_grants` / `grant_role` / `revoke_grant` (who has
  access, giving a person a role, and taking it away; see
  [Permissions](#permissions)),
  `update_bundle` / `delete_bundle`, `create_item_type` / `update_item_type` /
  `delete_item_type`, `add_property` / `update_property` / `delete_property`.
- **`list_drivers`** → the installed service drivers, their actions, and each
  one's config schema with its secret paths (read-only; never a service's
  config — see [docs/driver-config-schema.md](docs/driver-config-schema.md))
- **`show_artifact`** → opens one of a bundle's artifacts for the user, as a
  widget in the chat (see [Artifacts](#artifacts))
- **`artifact_data`** → what an artifact's page works through, declared for the
  host's app and not for agents (see [Artifacts](#artifacts))
- **`help`** → the reference for these concepts; with `topic: "artifacts"`, the
  guide to writing an artifact's page
- **`show_widget`**, **`space_create`**, **`bundle_create`**, and
  seven user-doc tools (`list/load/get/create/update/patch/delete_user_doc`)

Writes over MCP answer with a short receipt rather than the stored record: the
caller just sent the values, so echoing them back would only cost tokens.
`create_items` returns `{created: [{id, createdAt}]}`, `update_items`
`{updated: [{id, updatedAt}]}`, and the bundle-doc, user-doc and artifact
writes `{id, name, updatedAt, length}`. Pass `return: "full"` for the stored record,
or read it back with `get_items` / `get_doc` / `get_artifact`. REST writes return the full
record.

**Surface parity:** every per-resource role capability — content and container
(`manage_space`, `manage_roles`, `edit_bundles`, …) — is exercisable from
either surface; REST and MCP are two transports over one capability-checked
core. Service authoring is on both, with one difference: over MCP an agent
sends a service's **settings only**, and its secrets reach the server through
a one-off form a human fills in, so they never pass through the agent, and a
service it writes stays off until a person approves it (see
[docs/mcp-service-authoring.md](docs/mcp-service-authoring.md) and
[docs/service-approval.md](docs/service-approval.md)). What stays
REST-only is the **operator/account actions** that aren't role capabilities
(user provisioning via the sysadmin key, and access-key management), and
authoring a service on a driver without a config schema (over MCP such a
service can only be renamed, re-described or deleted). The REST API under
`/v1` also remains the full management plane.

## Artifacts

An **artifact** is a small HTML tool that belongs to a bundle and works on it:
a day sheet, a board, a chart over its items. It has a `name` (unique in the
bundle), a `description` (required: it is what an agent chooses an artifact by)
and its `html`, one self-contained page. Core stores the HTML as given; it does
not parse, clean or judge it. The one limit is its size, 1 MB (1,048,576 bytes
as UTF-8), checked on every write and after a patch is applied: over it, the
write is refused with `413 payload_too_large` and changes nothing.

`load_bundle` and `GET /v1/bundles/:id` list a bundle's artifacts without their
HTML; `get_artifact` and `GET /v1/bundles/:id/artifacts/:ref` read one, by name
or id. `patch_artifact` (over REST, `edits` on the `PATCH`) edits the HTML in
place with the same text ops as `patch_doc`.

A page runs with the rights of whoever opens it, so creating, changing and
deleting an artifact needs `edit_bundles`, the same capability as changing the
schema. Reading one needs any capability on the bundle, as docs do. The HTML is
therefore not secret: data belongs in the bundle's items, never in the page.

`show_artifact {space_id, bundle_id, artifact}` opens one in the chat, on a host
that renders widgets. The page runs in a locked frame without network and gets
one object, `yap`: `yap.call(op, params)` to read and write the bundle and run
its services, `yap.dataURL(ref)` for an image to show, `yap.file(ref)` for a file's bytes and
`yap.script`, `yap.style` and `yap.assetURL` for its assets, and
`yap.context` for the schema, the viewer's capabilities and the theme. The guide
to writing a page, with two examples, is [docs/artifacts.md](docs/artifacts.md);
an agent gets it over MCP with `help {topic: "artifacts"}`. How the page is held
and the known limits are in [docs/artifact-frame.md](docs/artifact-frame.md). One of those limits matters for
who may write one: a page has ways to send data out that browsers do not close,
and it can act through any service its viewer may run, so keep artifacts to bundles where you trust everyone who holds `edit_bundles`.

Behind `yap` is one MCP tool, `artifact_data`, and the widget forwards calls to
no other, always for the one artifact it shows. The server itself cannot tell a
page's call from its user's. The tool takes `{artifact_id, op, params?}` and works only
on the bundle the artifact belongs to; for every op but `open` the bundle is
looked up from the artifact, never taken from the caller. The ops:

| Op | Does |
|---|---|
| `open` | the page and what it works on: `{id, name, description, html, bundle: {name}, item_types, role, assets}`. `role` is the user's capabilities on the bundle, `assets` what the artifact has pinned: `[{name, revision, mimeType}]`. With params `{bundle_id}`, `artifact_id` may be the artifact's name in that bundle. For the widget: a page cannot call it |
| `asset` | the bytes of one of those, with params `{name, revision}`: `{name, revision, mimeType, size, sha256}` with `text` (script and style) or `base64`. Another revision than the pinned one is `conflict`, any other asset `not_found`. For the widget: a page cannot call it |
| `query_items`, `get_items`, `create_items`, `update_items`, `delete_items` | the bundle's items |
| `get_doc`, `read_docs` | the bundle's docs |
| `list_files`, `show_file` | the bundle's files; `show_file` takes only a `file://` reference to a file in this bundle, never a web address |
| `run_service`, `get_run` | the bundle's services: start a run, read one back. Needs `run_services`; approval, allowed actions, params and pins hold as for any caller |

Each op after those two is the `call` tool of the same name, with its params,
results and errors. The answer is `{op, ok, durationMs, result}`, or
`{op, ok: false, durationMs, error: {code, message, details?}}`. Anything else
(the run log, schedules, writing services, schema, roles, doc and file writes)
is refused as an unknown op, and an artifact the user cannot reach is `not_found`.

It runs as the connected user, checked on every call: their current role,
narrowed by the scope of their key or connection. The artifact has no rights of
its own. The tool is declared with `_meta.ui.visibility: ["app"]`, which asks
the host to keep it from the model. That is a hint, not protection, and nothing
in the tool rests on it: it never gives more than the user already has. Every
other tool is declared `["model"]`, asking the host to refuse it to a widget.

### Assets

An **asset** is script, style, an image or a font that a bundle publishes for the
pages of its artifacts, so that several can share one library or logo without
holding a copy each. It has a `name`, unique in the bundle and fixed, and
numbered **revisions**. A revision never changes: its bytes are stored apart
from the bundle's files, also when they were taken from one, and are checked
against a recorded size and SHA-256 on every read. Bytes that do not match are
refused.

An artifact names its assets in `assets` when it is created or changed, and pins
the revision of each. Its page can load those and no others. A new revision moves
no page: an edit keeps what is pinned unless `assets` says otherwise. A pinned
revision cannot be deleted (`conflict`).

| Over MCP (`call`) | REST | Needs |
|---|---|---|
| `list_assets` | `GET /v1/bundles/:id/assets` | any capability on the bundle |
| `get_asset` | `GET /v1/bundles/:id/assets/:ref` | any capability |
| `read_asset` | `GET /v1/bundles/:id/assets/:ref/revisions/:n` | any capability |
| `create_asset` | `POST /v1/bundles/:id/assets` | `edit_bundles`; from a file also `read_files` |
| `update_asset` | `PATCH /v1/bundles/:id/assets/:ref` | the same |
| `sideload_asset` | `POST /v1/bundles/:id/assets/sideload` with `{"url", "name", "integrity"?, "mime_type"?, "description"?, "upgrade"?}` | `edit_bundles` |
| `share_asset` | `PATCH /v1/bundles/:id/assets/:ref/revisions/:n` with `{"shareable"}` | `edit_bundles` |
| `import_asset` | `POST /v1/bundles/:id/assets/import` | `edit_bundles` here, `read_files` on the source |
| `delete_asset` | `DELETE /v1/bundles/:id/assets/:ref`, or `…/revisions/:n` | `edit_bundles` |

`:ref` is the name or id. `load_bundle` and `GET /v1/bundles/:id` carry the list.

- **Publishing makes the bytes readable** by everyone who can open the bundle,
  also those without `read_files`. Script runs with the rights of whoever opens
  a page that loads it. That is why `edit_files` alone cannot publish.
- **A sideload** publishes a file straight from an `https` URL, under the
  rules of [file sideloading](#files-services-widgets): the guarded egress on each
  redirect, which must stay on `https`, the time budget, the type allowlist and
  `YAP_SIDELOAD_ENABLED`. No file is made, and pages never load the URL. Script
  must come with `integrity`, a digest of the exact file (`sha256-`, `sha384-` or
  `sha512-` and base64), and nothing is published unless the bytes match it. The
  URL is kept without its query and shown to those with `edit_bundles`.
- **Content is checked against its type** on every publish: the signature of an
  image or font, UTF-8 for script and style, and that they are not an HTML page.
- **A revision is imported only if its bundle allows it.** `shareable` is off for
  every new revision and every copy. It gives nobody access: whoever imports must
  already be able to read files in the source, and a source out of reach is
  answered as one that does not exist.
- **An import is a copy**, at one revision, made on request and never updated by
  itself. It keeps working when the source is changed, no longer shareable, out
  of reach or deleted; those stop later imports only. `upgrade: true` adds a
  later revision to a copy, and the artifacts are then moved to it.
- **Where a copy came from is shown only to those who may read files in the
  source at that moment.** Everyone else sees `imported: true`. The change log
  does not hold it. Whoever can read the database or a backup can see its ids.
- **Limits:** 1 MB an asset, or `YAP_MAX_FILE_SIZE_BYTES` if that is less; 20 assets
  and 4 MB together for one artifact. `YAP_MIME_ALLOWLIST` holds for assets too.

Loading them in a page, the types and an example of each step are in
[docs/artifacts.md](docs/artifacts.md#assets).

## Items & schemas

Items conform to per-bundle **item-types** — a set of typed **properties**.
Datatypes: `text`, `number`, `boolean`, `date`, plus two references —
`item` (another item in the same bundle, stored as `item://<id>`) and `file`
(a finalized file, `file://<id>`). Values are validated on write and cast on
read. A `date` takes exactly two forms: a bare day, `YYYY-MM-DD` (stored as
midnight UTC), or a timestamp with its zone, `Z` or an offset such as
`2026-11-16T09:00:00+01:00` (stored as that instant in UTC); anything else,
a zoneless timestamp included, is refused. Dates read back as UTC ISO-8601
(`2026-11-16T08:00:00.000Z`). A `date` property that holds a day rather than a
moment (a due date, a birthday) declares `config: {"precision": "day"}`: it
then takes only `YYYY-MM-DD`, stores and returns it exactly as sent
(`2026-11-16`), refuses timestamps, and filters and sorts by day. An existing
property can be switched; its stored values are converted only when every one
is exactly midnight UTC, and the switch is refused, naming the items,
otherwise. See [docs/dates.md](docs/dates.md), which also carries the upgrade
notes: nothing changes for a property until it sets `precision`. For the
other datatypes, a reference is checked to exist in the bundle at write time (a later
delete leaves a dangling reference that resolves to `not_found`, matching the
loose EAV model). A property may be **multi-valued** (`multi: true`), holding an
ordered list of its datatype; such fields are read and written as arrays
(`{"tags": ["a", "b"]}`). A `text` value has no length limit: a long one (a
JSON document, say) saves and reads back in full on both SQLite and Postgres.
The value index covers each value's first 600 characters, which is what keeps
long values within Postgres's limit on index entries; filters and `unique`
still compare the whole value, so two values that differ only after that
prefix stay distinct.

**Writes are all-or-nothing.** A create or update call is validated as a
whole batch before anything is written, and its writes then run as one
database transaction: if any item is invalid, or the database fails part-way,
nothing from the call lands. The same holds for the other writes that take
several statements — creating an item-type with its properties, a bundle with
its seeded docs and types, a space with its owner's grants, and deleting a
bundle or a space. Deleting a bundle or a space removes its files' stored
bytes only after the transaction has committed; a byte delete that fails then
is logged, not raised, and leaves orphaned bytes rather than a broken record. Service runs
are the exception: a run's writer applies each call on its own, so a run that
fails halfway keeps what it already wrote.

A property may declare a **`config`** of constraints, enforced at the core
(so REST and MCP can't drift):

| Datatype | `config` | Effect |
|---|---|---|
| `text` | `{ pattern }` | value must match the regex (`RegExp.test`; anchor with `^…$` for a full match) |
| `text` | `{ enum }` | value must be one of the listed strings (exact, case-sensitive); with `multi` it is a multi-select |
| `number` | `{ min, max, decimals }` | inclusive bounds; at most `decimals` fractional digits (**default 2**) — out-of-precision writes are rejected |
| `date` | `{ precision }` | `"day"`: holds a calendar day, sent and returned as `YYYY-MM-DD`; `"instant"` or left out: a UTC instant. Switching an existing property converts its values — see [docs/dates.md](docs/dates.md) |
| `item` | `{ itemType }` | the referent must be of this item-type (same bundle); send its name or id, it is stored and read back as the id — see [docs/item-links.md](docs/item-links.md) |
| any `multi` | `{ minItems, maxItems }` | bounds on the number of elements (when populated) |
| single-valued `text` / `number` | `{ unique }` | no two items of the type may share a value (exact match on the stored value; absent values never collide) — for ids and other identity fields |

Schemas are freely mutable after items exist (it's EAV): renaming a property
touches no values, adding one leaves existing items without it, removing one
drops its values, and tightening a `config` does not retroactively invalidate
stored values (same as the `required` flag). The exception is `unique`, which
would be a lie if duplicates were grandfathered: enabling it on a property
whose items already share values is rejected (with the shared values named)
until the data is deduplicated. Uniqueness is enforced at the application
layer on the API write paths, like every other constraint — a backup restore
does not re-validate it. The other exception is a date's `precision`, the one
config change that rewrites stored values: switching to `day` converts values
that are exactly midnight UTC to their day, in the same transaction as the
config, and is rejected (naming up to five items) if any other value is
stored; switching back turns each day into midnight UTC. Since an update
replaces `config` whole, a config patch without `precision` switches a day
property back to instant.

Query filters AND-combine and are datatype-aware. Comparison ops — `eq`,
`neq`, `contains`, `gt`, `gte`, `lt`, `lte`, `in` — take an optional
`quantifier` for multi fields: `any` (default; some element matches), `all`
(every element matches), `none`. Set operators match a multi field's whole
set: `has` (contains a value), `has_any` / `has_all` / `has_none` (against an
array). Example: `{"property": "tags", "op": "has_all", "value": ["x", "y"]}`.

## Permissions

Access is given as a **role**. People and connections (access keys and
connected apps) use the same four:

| Role | Includes |
|---|---|
| **reader** | `read_items`, `read_files`: see items, files, docs, artifacts and assets |
| **writer** | reader, and `edit_items`, `edit_files`, `run_services`: fill the bundle, run and schedule its services |
| **editor** | writer, and `edit_docs`, `edit_services`, `edit_bundles`, `create_bundles`: write docs and artifacts, publish and import assets, change item types, set up services, make new bundles |
| **manager** | editor, and `delete_bundles`, `manage_roles`, `manage_space` |

A person is given one on a space or on a bundle, by user id or email, by
someone who holds `manage_roles` there. Whoever creates a space is its manager.

```sh
curl -H "Authorization: Bearer $YAP_USER_KEY" -H "content-type: application/json" \
  -d '{"email": "bob@example.com", "role": "writer"}' \
  http://localhost:8787/v1/spaces/$SPACE_ID/grants
```

It replaces what they had there. A role on a space holds in every bundle where
the person has nothing of their own; a role on a bundle decides alone in that
bundle, lower or higher than the space's. A manager of the space can always
give and remove access in its bundles, whatever their role there.

`GET …/grants` answers `{data, roles}`: `roles` has each person's `role`, on a
bundle also those that come from the space (`fromSpace: true`). A role this
version does not know gives nothing and is marked `unknown: true`.
`DELETE …/grants?userId=…` (or `?email=…`) removes everything a person has
there; on a bundle they are then back to what the space gives them. Over MCP
the same is `grant_role`, `list_grants` and `revoke_grant`. Personal spaces
accept no grants; their owner implicitly holds all capabilities.

### Single rights (until 1.0)

What is checked is always a single **capability**, and before roles that is
also what a person was given: one **allow/deny row** per capability. People who
have such rows keep them, and they can still be given with `capabilities` and
`effect` in place of `role`:
`{"userId": "…", "capabilities": ["run_services"], "effect": "deny"}`. The
answer carries a `warning`: giving single rights goes away in 1.0, and a role
is the way (no warning for custom capabilities, below, which no role gives). `GET …/grants` lists them in `data`, and
`DELETE …/grants/:grantId` removes one.

They are decided most-specific-wins: bundle beats space, deny beats allow in
the same place, absence inherits, default deny. A right with no row on the
bundle comes from the space, from the person's role there or their rows. In one
place a person has a role or single rights, never both: giving a role removes
their single rights there, and a single right given to someone with a role first
writes the role out as single rights that come to the same (on a bundle a deny
for each right the role lacks), then makes its change.

A capability name Core does not know is a custom one: Core stores and reports
it, decides it by its own rows, and keeps those beside a role. (The
pre-services names `fire_hooks`/`edit_hooks` are still accepted everywhere a
capability name is read or written: they normalize to
`run_services`/`edit_services` at every boundary.)

### Scoped access keys

An access key can carry a fixed **scope** that narrows its user's authority,
for a key handed to a machine or an agent: `{"role": "reader"}`, `"writer"`,
`"editor"` or `"manager"`, the [roles](#permissions) above and the same an
OAuth token gets. What gets through is what is on both lists, the person's and
the key's; a key never adds anything. `manager` filters nothing, so custom
capabilities pass too. The names used before, `read-only`, `member` and
`admin`, are still accepted wherever a connection's role is given, for
`reader`, `editor` and `manager`, and answers use the new ones. The scope is
set when the key is created and cannot change:

```sh
curl -H "Authorization: Bearer $YAP_USER_KEY" -H "content-type: application/json" \
  -d '{"name": "agent", "scope": {"role": "writer"}}' http://localhost:8787/v1/keys
```

A scope limits what a key can do, never where: `spaces` and `bundles` are
refused. To limit where a machine acts, give it its own user with grants only
where it needs them. A scoped key, at any role, cannot manage keys or
connected apps. The pages where a person decides for themself (the OAuth
consent screen, connected apps, a service's secret form and its approve page)
refuse it, and a service it writes waits for a person even over REST, where a
full key's write counts as its author's approval (an OAuth token's write waits
the same way). So an agent holding a scoped `editor` or `manager` key can write
a service but never approve it. Creating spaces needs a scoped `manager` key. Key listings show each key's `scope` (`null` for a full
key), and `whoami` reports the calling key's as `keyScope`. A schedule made
with a scoped key runs as its owner and outlives the key; revoking the key
does not stop it.

### Reading your own permissions

Every space and bundle that REST returns (`GET /v1/spaces`,
`GET /v1/spaces/:id`, `GET /v1/spaces/:id/bundles`, `GET /v1/bundles/:id`)
carries a `role` array: the capability names the calling credential holds on
it, computed by the same core function MCP uses for `role` on `load`,
`load_space` and `load_bundle`, so the two transports agree. The array is
never omitted and may be empty. A space's `role` counts space-level rows only:
a user holding just a bundle grant sees `[]` on the space and the granted set
on the bundle. For an OAuth token, the token's role scope and any `space:` /
`bundle:` limits are already applied, and for a scoped access key its role. Account-level restrictions are a
separate set, reported as `deniedCapabilities` on `whoami`.

### Account-level restrictions

Two things a user can do belong to their account rather than to any space:
managing their own credentials, and creating spaces. Every user may do both
unless the operator says otherwise. The sysadmin can deny a user either or
both — `deniedCapabilities` on `POST /v1/users` and `PATCH /v1/users/:id`:

- **`manage_keys`** — all of the user's own credential management, as one
  switch: creating, listing, rotating and revoking access keys, and listing
  and disconnecting connected apps. A user denied it leaves credentials to the
  operator, who still issues, lists and revokes their keys over
  `/v1/users/:id/keys`. That includes cutting off a compromised key or app:
  the user cannot do it themself. Two things stay outside it, because neither
  is the user managing credentials: authorizing a new app on the consent
  screen (the token it gets is bound by the same denials), and an app giving
  up its own token at `/oauth/revoke`.
- **`create_spaces`** — creating new spaces. Spaces the user already owns or
  has been granted access to are untouched.

Nothing is denied by default. A denial is enforced in core, so it holds over
REST and MCP alike and for every credential — access keys and OAuth tokens,
`role:manager` included — and it applies from the user's next request: existing
keys, tokens and open MCP sessions are bound by it without being reissued or
reconnected. It revokes nothing and deletes nothing, and clearing it gives
back only what the credential in use was otherwise allowed. The user's
current denials are in `GET /v1/whoami` and the MCP `whoami` tool, so a
client can hide what would be refused; a refused call is a `403` naming the
capability.

### Switching key login off

Once a login provider is configured, access keys can be switched off, so that
people only ever log in through their provider:

- **For the instance**, `YAP_KEY_LOGIN=false`. The pages Core serves show only
  the provider buttons and never mention keys. No user key can be made by
  anyone, the sysadmin lane included (`POST /v1/users` then creates users
  without one). A user key is refused on `/v1` and `/mcp`, bearer and `?key=`
  alike, with a `401` saying to connect through the provider. OAuth tokens
  from a provider login keep working. Tokens of a grant made with a key are
  refused, not deleted, so switching back on restores them. The sysadmin key
  is unaffected. Startup fails if no provider is configured.
- **For one user**, `providerLoginOnly` on `POST /v1/users` and
  `PATCH /v1/users/:id`, reported by `whoami`. Their keys are refused on the
  pages, on `/v1` and on `/mcp`, and no key can be made or rotated for them,
  by anyone. Setting it deletes the OAuth grants their keys authorized; grants
  made after a provider login stay. Users a provider login creates (sign-up,
  or a claimed invite) have it on; the sysadmin clears it to give one a key.

Neither switch touches the CLI's own credential, the sysadmin key, so
`yap users` and `yap api` keep working. Where a user can have no key,
`yap users create` reports a user created without one and
`yap users keys issue` passes the server's refusal through. How it works: [docs/key-login.md](docs/key-login.md).

## OAuth (connecting apps)

Every instance is its own **OAuth 2.1 authorization server** — no central
identity service. Access keys stay the root credential; tokens are
delegations of a key, issued through authorization code + PKCE with dynamic
client registration (RFC 7591) and discovery (RFC 8414/9728), so a compliant
MCP client connects with a standard authorize prompt and zero manual config.
The authorize screen — served by Core itself — authenticates by a full
(unscoped) access key (Core has no passwords) and binds the grant to that key: revoking the key
revokes every delegation made with it. Tokens are opaque, hashed at rest,
short-lived, and renewed by rotating refresh tokens (reuse kills the grant).

The operator can also configure **login providers** (OpenID Connect: Google,
Microsoft, Okta, Keycloak, Auth0, Yap Login or their own). Then the consent screen, the
connected-apps page, a service's approve page and its secret form lead with
"Continue with {provider}", with the access key as the second option. A
provider login only identifies the person: the decision is always made on the
page rendered after the login, with their name on it. A grant made after a
provider login has no key behind it, belongs to the user, and lives at most
`YAP_OIDC_GRANT_MAX_DAYS` (default 30) from its creation. A first login can
claim an invite (a user the operator created with an `email`) or, with sign-up
on, create an account for an allowlisted address, with a personal space and
no access key. Either way the user is then set to provider login only (see
*Switching key login off*). `YAP_OAUTH_MAX_ROLE` caps the role the consent screen offers
for every login method. How it works: [docs/oidc-login.md](docs/oidc-login.md).

A token's scope is `role:reader | role:writer | role:editor | role:manager` plus optional
`space:<id>` / `bundle:<id>` restrictions; every authorization resolves as
*live grants ∧ scope*, so a delegation can never out-power the key behind it
and role changes apply to outstanding tokens immediately. The default
(unrequested) scope is `editor`: content work and building, but no deleting
bundles and no credential, role, or space management — minting keys or
managing connected apps over the token lane requires `role:manager`. The person
picks the role on the consent screen, except that an app asking for
`role:reader` is offered nothing more. Connected apps are listed and revocable at
`/v1/oauth/grants`, on the self-served `/oauth/connections` page, via
RFC 7009 `/oauth/revoke`, and by the operator at `/v1/users/:id/oauth-grants`. Both lanes — keys and
tokens — work on every REST and MCP endpoint. OAuth needs `YAP_BASE_URL` to
be the instance's externally reachable origin (https except on loopback).

## Files, services, widgets

- **Files** upload in three phases (request → direct-to-storage upload →
  complete, with size read from storage) and download via mint-on-demand
  expiring links. With S3 the bytes never touch the API layer; on local disk
  Yap serves them behind its own signed-token endpoints. Deleting a file
  deletes the blob immediately.

  **Byte ranges.** A download link answers HTTP `Range` requests, so a browser
  can stream and seek audio and video from it. S3 presigned links do this
  themselves; on local disk the `/download` route sends `Accept-Ranges: bytes`,
  an `ETag` and `Last-Modified` on every response, `206` with `Content-Range`
  for a single range (reading only those bytes), and `416` with
  `Content-Range: bytes */<size>` for a range that starts past the end. A
  malformed `Range`, a request for several ranges, or an `If-Range` that no
  longer matches the `ETag` or date gets `200` and the whole file. `HEAD`
  returns the same headers without the body. `Cache-Control: private` lets
  the browser keep the bytes until the link expires, and the edge exposes
  `Accept-Ranges`, `Content-Range`, `Content-Length` and `ETag` to scripts on
  other origins.

  **Renaming** (`update_file` with `{ id, name }`, or `PATCH /v1/files/:id`
  with `{ name }`, both gated by `edit_files`) changes only the record, on a
  reserved or a finalized file: the bytes stay put and `file://` references
  keep resolving, since both key on the id. The name passes the same checks
  as at upload. Links minted after the rename download under the new name.
  An S3 link minted before it keeps the old filename until it expires, as the
  filename is signed into the URL; a local-disk link reads the record when
  fetched, so it serves the new name at once. `upload_complete`'s `name` is a
  finalize-time override only, and completing twice still conflicts.

  The upload dropzone keeps the name given to `upload_request`: it sends the
  browser's own filename at finalize only when its data carries no name.

  An agent holding a URL can skip the three phases: **sideloading**
  (`sideload_file`, or `POST /v1/bundles/:id/files/sideload` with
  `{ url, name?, mime_type? }`) has the server download the file and return
  it finalized in one synchronous call. It is a plain GET of an http(s) URL —
  the caller cannot supply credentials or headers — sent through the same
  guarded egress as service drivers, so private and link-local destinations
  are refused (`YAP_EGRESS_ALLOW_HOSTS` to allowlist) and each of at most five
  redirects is checked again. The size cap and MIME allowlist apply, one time
  budget covers the whole download (`YAP_SIDELOAD_TIMEOUT_MS`), a failed
  sideload leaves nothing behind, and the source URL is not stored. The name
  defaults to the response's `Content-Disposition` filename, then the URL's
  last path segment; the type to the response's `Content-Type`. An upstream
  error answers 502, a timeout 504. `YAP_SIDELOAD_ENABLED=false` turns it off
  for the whole instance: the endpoint refuses and the tool is no longer
  offered to agents.
- **Services** are the bundle-owned, named capabilities agents can run — what
  hooks used to be, generalized. A service is a **driver** (an in-process
  module — the built-in `http` and `mail` drivers, or one an operator adds)
  plus the **configuration** that driver needs. The two halves have very
  different visibility: an agent sees the service's id, name, description,
  driver, and the *callable* parameters of each action, never the config.
  When the driver publishes a config schema, the config is stored in two
  parts: **settings** (URL, hosts, account names: everything that is not a
  secret), which the service's authors (`edit_services`) read back as
  `settings`, and **secrets** (passwords, tokens, header values), which are
  AES-256-GCM-encrypted at rest and write-only, so a read shows only which
  secret paths are set (`secretsSet`). An update that sends `config`
  replaces the settings and keeps any secret it leaves out, as long as the
  object holding it is still there (`null` removes one), so an author can
  edit a service without retyping its credentials. The exception is an
  update, over REST or MCP and with any credential, that changes where a
  secret is sent (an http `url`, a mail server: the secret's `boundTo` in the
  driver's schema). It drops that stored secret, so nobody can point a
  credential they cannot read at another server: send the secret again in the
  same REST request, or enter it through the secret form below. A REST
  update left without a secret its driver needs is refused before it connects
  anywhere, and an update that goes through lists what it dropped in
  `secretsDropped`.
  **Agents author services too**, over MCP: `create_service` and
  `update_service` take the settings, refuse any value at a secret path, and
  check the config as if the missing secrets were filled in; `secret_request`
  then hands the user a one-off form (an MCP widget, or a signed page) whose
  password fields post straight to the server, with the person's login (an
  access key, or a configured login provider):
  the agent can see the form's token, so the token alone does not save a
  secret. The form takes one
  submission, closes if the service's config changes, and expires after `YAP_SECRET_REQUEST_TTL_SECONDS` (default
  600).
  `get_service` shows an author the settings, pins and `secretsSet`.
  The whole flow is in
  [docs/mcp-service-authoring.md](docs/mcp-service-authoring.md).
  **A service an agent writes stays off until a person approves it.** A
  service can send data out, and an agent can be steered by what it read, so
  `run_service` and schedules refuse a service created over MCP, or changed
  there in what it does, where data goes or when its runs are cleared, until
  someone approves it.
  `approval_request` gives them a one-off page (widget or signed link) that
  shows the service as the server has it, where data goes first, and
  approves it once they log in (a full user access key, or a configured login
  provider) and hold
  `edit_services`; the link alone, an OAuth token, a scoped key and the
  sysadmin key are not enough. Services written over REST with a full key,
  and every service from before, count as approved; a REST create
  or change with an OAuth token or a scoped key waits as it would over MCP
  (a rename does not), and with key login off every REST write is such a write.
  Listings show `approved`. Entering a secret through the form keeps the approval.
  Details, and the known limit for an agent that holds a raw access key, in
  [docs/service-approval.md](docs/service-approval.md).
  A driver without a schema keeps its whole config as one encrypted blob
  that nobody reads back. Either way the full config is decrypted only in
  memory inside a run. Services authored before the split are split on the
  next start; see [docs/service-config.md](docs/service-config.md). An
  author can also **pin** a parameter to a
  fixed value at authoring time: a pinned name disappears from the listing
  entirely (an agent cannot even learn it exists, let alone what it's fixed
  to) and is merged in by the runner only after the caller's own parameters
  have been validated, so it can never be overridden. Likewise a service can
  expose only *some* of its driver's **actions** (`actions: [...]` at
  authoring time; omitted or `null` means all of them — and a stored allowlist that cannot be read fails closed): a disabled action is
  absent from every listing and unknown to the runner, so an agent cannot
  learn it exists, and when exactly one action is allowed it is the implicit
  default. Together, pins and allowlists let one driver back services of very
  different reach — with the mail driver, a **reader** (`actions:
  ["folders","search","read"]`), a **triage** service
  (`["search","read","mark","draft"]` — proposes replies, a human sends
  them), and a **notifier** (`["send"]` plus `pins: {to: "ops@…"}` — can
  send, cannot aim).

  The built-in **`http` driver** — what every hook was, and still the default
  when a service names no driver — fires an outbound HTTP request with the
  declared parameters substituted in. Private/link-local destinations are
  denied by default (`YAP_EGRESS_ALLOW_HOSTS` to allowlist), checked at
  authoring time, again at run time, and pinned at connect time so the
  request connects only to the validated address (closing DNS-rebinding).
  JSON bodies use a structured `body_json` whose substituted values are
  escaped on serialization, so a free-text parameter can never break or
  inject JSON; `body_template` carries raw (unescaped) bodies for non-JSON
  formats.

  The built-in **`mail` driver** gives an agent one operator-configured
  IMAP/SMTP account through eight actions — `folders`, `search`, `read`,
  `attachment`, `mark`, `send`, `draft`, `delete_draft` — and the service's
  `actions` allowlist decides which of them a given agent gets. `attachment`
  is the one that writes into Yap: it downloads one attachment `read` listed
  (by its `part`), up to 25 MiB decoded, and stores it as a finalized file
  in the service's bundle, where it stays. `draft` and `send` go the other
  way: their optional `attachments` parameter names files in that same
  bundle (`file://{uuid}` or bare ids, comma-separated; at most 10 files and
  17 MiB in all) and puts them on the message as MIME attachments. That
  reach is the caller's `run_services` on the bundle, so an operator who
  does not want a service to attach pins `attachments` to `""`, which
  removes the parameter. Its config is the account: `user` plus
  either `pass` (an app password) or an `oauth2` block (XOAUTH2 for Google
  Workspace / Microsoft 365), `from` (and an optional display `name`), and
  one or both of `imap: {host, port, security?}` / `smtp: {host, port,
  security?}`; `security` defaults by port (993/465 → `tls`, 143/587 →
  `starttls`) and is never `none` unless written. The three shapes above are
  the intended use: a *reader* that only looks, a *triage* service whose
  `draft` action writes a threaded reply into the account's Drafts folder
  for a human to open, edit, and send from their own mail client (the
  approval surface is one the user already has), and a *notifier* whose
  pinned `to` fixes where mail can go: `to`, `cc`, and `bcc` are treated as
  one, so pinning any of them locks the others (the driver learns which were
  pinned through `ctx.pinned`). Reading never
  marks a message seen; authoring connects and authenticates first, so a
  wrong password fails at `POST /v1/bundles/:id/services`, not on the first
  run; and what the agent sees of a failure is only what it can act on (a
  bad parameter, a missing message, a refused recipient — without the
  address). The full reference — provider matrix, limits, the failure
  contract — is in [docs/mail-driver.md](docs/mail-driver.md).

  Drivers are installed **per instance**, not per bundle: `yap driver add
  <npm-spec>` packs and installs a package (a registry name, git spec,
  tarball URL, or local path — anything `npm pack` resolves) into
  `<instance>/drivers/` and loads it once with the same loader boot uses, so
  a driver that doesn't satisfy the contract fails at install time rather
  than in front of an agent. `yap driver remove <name>` uninstalls it; `yap
  driver list` shows what's installed, with its actions. Services then
  reference an installed driver by name when they're authored. A driver may
  also publish a **config schema**: a JSON Schema for its service config plus
  the paths in it that hold secrets, each with a label, a description and the
  settings that decide where it is sent (`boundTo`; a secret without one is
  named in a warning when the driver loads).
  `GET /v1/drivers` (and `/v1/drivers/:name`, and MCP `list_drivers`) return
  every installed driver's contract with that schema, or `configSchema: null`
  for a driver that has none, so a client can build a config form and know
  which fields to mask. The built-in `http` and `mail` drivers publish one;
  it is optional, and a driver without it works exactly as before. The
  contract and the secret-path syntax are in
  [docs/driver-config-schema.md](docs/driver-config-schema.md). A driver that
  declares `reads: { files: true }` receives `ctx.reader.readFile(refOrId)`,
  scoped to finalized files in the service run's bundle; `file.stream()` is
  the primary byte surface, while `file.bytes()` and `file.text()` are
  capped convenience helpers. A driver that declares `reads: { items: true }`
  receives `ctx.reader.getItems(ids)`, scoped to items in the run bundle and
  materialized with the normal item layer. A driver that declares
  `writes: { items: true }`
  receives `ctx.writer.createItems(itemTypeName, values)` and
  `ctx.writer.updateItems(updates)`, scoped to the run bundle and validated by
  the normal item layer. A run writes with the service's authority, not the
  runner's, so creating or changing a service on a driver that declares
  `writes.items` needs `edit_items` on the bundle as well as `edit_services`,
  and `writes.files` needs `edit_files`. `updateItems` uses the same update shape as the
  REST/MCP item update APIs: an array of `{id, set?, edits?}`. A driver that
  declares `writes: { files: true }` receives `ctx.writer.writeFile({ name,
  mimeType?, bytes })`, which writes a finalized file into the run bundle and
  returns its `file://` ref. Pass `stream` (a Node `Readable`) in place of
  `bytes` for a large file: it is stored as it is read, never held whole in
  memory, and the maximum file size is enforced as it goes. Undeclared read/write surfaces are `null` on the
  run context unless another write surface caused `ctx.writer` to exist, in
  which case undeclared writer methods reject the call.
  [`examples/drivers/smtp`](examples/drivers/smtp) is the minimal reference
  for writing one — a send-only driver in plain JavaScript that imports
  nothing from Yap (the built-in `mail` driver is the full-featured one).

  Calling a service is **always asynchronous**: `run_service` (or `POST
  /v1/services/:id/run`) inserts a `queued` run and returns as soon as either
  the run finishes or the caller's `wait_ms` elapses, whichever comes first
  — so `wait_ms` folds the first poll into the dispatch rather than being a
  separate step, and the run keeps going server-side even if the caller's
  wait was too short. `wait_ms` is capped at `YAP_RUN_WAIT_CAP_MS` (default
  25000); a caller that gets back a non-terminal run polls `get_run` (or
  `GET /v1/runs/:id`) until `status` is `succeeded` or `failed`. Every run is
  a durable, inspectable row — its params (the caller's half only; pins never
  land on a run record), result or error, and its bundle I/O trail — file/item reads and item/file writes recorded as metadata only — pruned
  after `YAP_RUN_RETENTION_DAYS` (default 7) once terminal. Each action
  carries its own time budget, and only the built-in `http` driver's is
  operator-tunable (`YAP_HTTP_TIMEOUT_MS`); the `mail` driver and any
  external driver declare their own budgets, which an operator can bound
  downward — never upward — with `YAP_RUN_TIMEOUT_CAP_MS`. Every run also
  records who started it and how: `userId`, `source` (`mcp`, `rest`, `hook`
  for the legacy fire surfaces, or `schedule`) and, for a scheduled run,
  `scheduleId`. Runs recorded before these fields existed carry them as null.

  **Clearing a run's content.** A service that returns private content can
  have it leave the run log early: with `clear_runs_after` set (whole seconds,
  at least 60), a run's params and result are cleared that long after it
  finishes, for every reader, while the record that it ran stays until it is
  pruned. A finished run shows `clearsAt` until then and `clearedAt` after, so
  read the result in time, and do not run an action with side effects again
  because its result was cleared. Every reader of the bundle sees the setting,
  and a person approves it like the rest of the service. It makes the history
  shorter; it is not secure erasure. What stays, and where copies can be left:
  [docs/clearing-runs.md](docs/clearing-runs.md).

  **Runs in flight.** One user can have at most
  `YAP_MAX_RUNS_IN_FLIGHT_PER_USER` runs going at once (default 50, `0` for no
  limit), counted over all bundles and however they were started: MCP, REST,
  an artifact's page, the legacy hook paths, or a schedule, which counts
  against its owner. At the limit a start is refused with `too_many_requests`
  (429, `details: {limit}`) before a run is created. Nothing is queued: wait
  for a run to finish, then start it again. A run holds its place until it has
  ended, also after the caller's `wait_ms` has run out. The count is kept in
  memory, per process: a restart sets it to zero, and several processes
  sharing a database each allow that many. It limits runs, not the machine: a
  driver that ignores its timeout can go on working after its run has ended.

- **Schedules** run a service on a cron, inside the server — no outside cron
  needed. A schedule is its own object in the bundle, not a field on the
  service, so one service can carry several (different params, different
  times) and the service's configuration is never touched. It holds the
  service, the action, the params (validated when the schedule is written,
  exactly as `run_service` would validate them — pins stay configuration and
  are merged in at run time), a 5-field cron expression (`"0 7 * * 1-5"`;
  croner's standard syntax, minute precision), an IANA timezone (default
  `UTC`), an `enabled` flag, and its owner. Read-only alongside:
  `lastFiredAt`, `nextFireAt`, `lastRunId`, `lastError`, `lastSkippedAt`.

  ```
  POST   /v1/bundles/:id/schedules   {service, action?, params?, cron, timezone?, enabled?}
  GET    /v1/bundles/:id/schedules   [?service=name-or-id]
  GET    /v1/schedules/:id
  PATCH  /v1/schedules/:id           {action?, params?, cron?, timezone?, enabled?}
  DELETE /v1/schedules/:id
  ```

  A schedule **runs as its owner** — the user who created it — and Core has
  no other identity to run it as. Scheduling a service is running it later,
  so it takes the same capability as running it now: `run_services` on the
  bundle, for creating, changing, deleting and reading alike — not
  `edit_services`, and no particular OAuth role (a writer-scoped login that
  can run services can schedule them). Only the owner can change what a
  schedule runs or when, or turn it back on; anyone else with `run_services`
  there can disable or delete it. Agents schedule over MCP with the
  `create_schedule`, `update_schedule`, `delete_schedule` and `list_schedules`
  call tools, which apply the same validation and rules as REST; `load_bundle`
  shows schedules next to services to holders of `run_services`. Authoring
  the services themselves needs `edit_services`.

  On each tick the scheduler goes through the same `run_service` path as any
  other caller, with `source: schedule`. `run_services` is re-checked for the
  owner every time; if they have lost it, the schedule disables itself,
  records why in `lastError`, and starts no run. A tick that lands while the
  schedule's previous run is still `queued` or `running` is skipped and
  recorded in `lastSkippedAt`, not as a failed run. Any other refusal — the
  service's params or pins changed under the schedule, its driver was
  uninstalled, the owner has too many runs in flight — lands in `lastError`
  and the schedule stays on. Missed ticks (the server was down) are not
  caught up; the next one fires normally.
  Deleting a service deletes its schedules; deleting a schedule keeps its
  runs. Failure notifications and retries are not part of Core: a scheduled
  run's outcome is its ordinary run record.

  **One scheduler per database.** Every process with `YAP_SCHEDULER=on` (the
  default) fires every schedule, so an operator running several processes
  against one database — behind a load balancer, say — sets it `on` in
  exactly one and `off` in the rest. This is documented, not enforced: Core
  does no locking or leader election between processes, the same assumption
  the backup scheduler and boot-time run recovery already make. With it `off`
  a process still lets schedules be created, listed and edited.

  **Trust model:** a driver is trusted code running in the server process.
  Installing one is the same class of decision as installing a plugin — it
  runs with the server's privileges, not a sandboxed subset of them. What the
  SSRF egress guard defends against is a different, narrower thing: a
  *hostile parameter* passed through an *honest* driver (an agent trying to
  make a well-behaved `http` service call an internal address). It is not,
  and cannot be, a defense against a driver that was written to misbehave —
  that risk is exactly what an operator accepts at `yap driver add` time, the
  same way it's accepted for any other server-side dependency.

  **Deprecation note.** Hooks are now the `http` driver under the hood, and
  the old surfaces remain, byte-compatible, until 1.0: the `fire_hook` call
  alias (starts a run and waits, like the old synchronous fire), the
  `/v1/**/hooks*` REST routes, and the `hooks` key `load_bundle` still
  returns alongside `services`. New integrations should use `run_service` /
  `get_run` / `list_runs` and the `/v1/services`, `/v1/services/:id/run`,
  `/v1/runs/*` routes instead. A few error-message and status-code details
  changed underneath the compatible surfaces, worth knowing if you scrape
  error text: a missing hook/service now 404s as `service <id> not found`
  (not `hook <id> not found`); the SSRF guard's message now says "service
  destination…" instead of "hook destination…"; an unlisted call parameter
  now says `unknown parameter "…"`; and a timed-out run's error reads `run
  timed out after Nms` (the old "no automatic retries" hint is gone from that
  particular message — it still applies, just isn't repeated there).
- **Widgets** (MCP Apps / SEP-1865) are self-contained `ui://` resources
  rendered three ways: result pointers on `call`, the generic `show_widget`
  shell, or origin-hosted pages at signed expiring URLs for hosts that can't
  render widgets at all. Outside inline display, a widget pads itself by the
  `safeAreaInsets` its host reports, which keeps it clear of the host's own
  controls. Each widget declares its CSP and asks for
  `clipboardRead` under `_meta.ui.permissions`, so a host that honours it lets
  the upload dropzone's "Paste image" button read the clipboard. Ctrl/Cmd-V
  needs no permission: the dropzone takes focus when it safely can (its
  document already has focus, or the pointer first enters it), and says so
  when the clipboard is blocked rather than declined. When the clipboard has
  items but none is an `image/*` type (a photo copied from iOS Photos, say),
  both paste routes say it can't be pasted as an image and point to Choose
  file, with a muted "Clipboard had: …" line listing up to five of the MIME
  types the device offered; an empty clipboard keeps the plain "No image"
  message. An upload the server refuses for its type is named
  ("This image type isn't accepted here (image/heic)…"). The media card takes
  `show_file`'s result as its data, flat (`show_widget(widget="media-card",
  params=<result>)`); a `{widget, data}` or `{data}` wrapper around it is
  unwrapped, so passing the whole `_meta` envelope still renders. Images,
  audio and video play inline (audio with its filename above the player),
  and every card has exactly one Download link.
  The secret input (`secret_request`'s pointer) shows where the secrets will
  be sent, one password field per requested secret path and the person's
  login (provider buttons first when the operator configured any, which open a
  tab of their own inside a host's frame, then a field for an access key), posts them straight to
  `POST /v1/secret-requests/:id/submit` with its own signed token (saving
  needs the login, as approving does), and then shows "Saved" and nothing else; its origin page is
  `/w/secret-input?token=…`. The service approve page (`approval_request`'s
  pointer, origin page `/w/service-approve?token=…`) shows a service that
  waits for a person to approve or reject. Both read what they show from
  the server (`POST …/view`) rather than from data a host passed through the
  model, and both send only to the instance their HTML was served by.

## Development

```sh
npm run dev          # tsx, no build step
npm run typecheck
npm test             # SQLite matrix
YAP_TEST_PG_URL=postgres://user@host/db npm test   # + Postgres matrix
npm run db:generate  # regenerate drizzle migrations after schema changes
```

Integration suites run against **both** storage adapters via
`describeEachAdapter` — that matrix (also in CI) is what enforces the
SQLite/Postgres portability promise. Architecture rules: all domain logic
lives in `src/core/`; the REST routes and MCP tools are thin transports over
it; storage is reached only through the adapter layers (`src/db/`,
`src/blob/` — Drizzle and FlyDrive live there, never inline in domain code).

## Contributing

Issues and pull requests are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md) for the ground rules (short version: tests
green on both database matrices, domain logic stays in `src/core/`). For
anything security-sensitive, follow [SECURITY.md](SECURITY.md) instead of
opening a public issue. Branching, releases and hotfixes (trunk-based: `main`,
release tags, `release/X.Y` only for hotfixes) are described in
[RELEASING.md](RELEASING.md).

## License

[MIT](LICENSE)
