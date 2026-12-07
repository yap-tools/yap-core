/**
 * A fake systemd for CLI tests: `systemctl`, `journalctl` and `getent` are
 * stub scripts on PATH. Units are files under `<root>/units/<scope>/` holding
 * what `systemctl show` would print for them; `<unit>.active` beside one
 * marks it running. Every stub call is logged to `<root>/calls.log`.
 *
 * A fake yap-core server (`fakeServer`) records each run (its args, cwd,
 * YAP_ENV_FILE and HOME) as a JSON line in `calls.log` in its working
 * directory, which is the instance folder.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Scope = "system" | "user";

export interface FakeSystemd {
  root: string;
  bin: string;
  /** Adds a unit as `systemctl show` would describe it. */
  unit(scope: Scope, name: string, props: UnitProps): void;
  /** Marks a unit running (or not). */
  setActive(scope: Scope, name: string, active: boolean): void;
  isActive(scope: Scope, name: string): boolean;
  /** The stub calls so far, `systemctl --user show …` style. */
  calls(): string[];
  cleanup(): void;
}

export interface UnitProps {
  /** The code folder; ExecStart runs <code>/node_modules/yap-core/dist/index.js serve. */
  code?: string;
  /** ExecStart's value as given, instead of one made from `code`. */
  execStart?: string;
  dir?: string;
  envFile?: string;
  user?: string;
  group?: string;
  node?: string;
}

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/**
 * Makes the stubs. `FAKE_NO_USER_BUS=1` makes every `systemctl --user` fail
 * as it does without a user manager. getent knows the user `yapsvc` (uid
 * 990, group 991, home /home/yapsvc) and the group `yapgrp` (992).
 */
export function fakeSystemd(): FakeSystemd {
  const root = mkdtempSync(join(tmpdir(), "yap-fake-systemd-"));
  const bin = join(root, "bin");
  const units = join(root, "units");
  mkdirSync(bin);
  mkdirSync(join(units, "system"), { recursive: true });
  mkdirSync(join(units, "user"), { recursive: true });
  const log = join(root, "calls.log");
  script(
    join(bin, "systemctl"),
    `echo "systemctl $*" >> "${log}"
scope=system
if [ "$1" = "--user" ]; then
  scope=user; shift
  if [ "$FAKE_NO_USER_BUS" = 1 ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi
fi
f="${units}/$scope/$2"
case "$1" in
  show)
    case "$*" in
      *ActiveState*)
        if [ -e "$f.active" ]; then printf 'ActiveState=active\\nSubState=running\\nMainPID=4321\\n'
        else printf 'ActiveState=inactive\\nSubState=dead\\nMainPID=0\\n'; fi ;;
      *) if [ -f "$f" ]; then cat "$f"; else printf 'LoadState=not-found\\nExecStart=\\nWorkingDirectory=\\nUser=\\nGroup=\\n'; fi ;;
    esac ;;
  list-unit-files)
    for u in "${units}/$scope"/yap-*.service; do [ -f "$u" ] && echo "$(basename "$u") enabled enabled"; done ;;
  start|restart) touch "$f.active" ;;
  stop) rm -f "$f.active" ;;
esac
exit 0`,
  );
  script(join(bin, "journalctl"), `echo "journalctl $*" >> "${log}"\necho "Dec 07 yap[4321]: listening"\necho "Dec 07 yap[4321]: ready"`);
  script(
    join(bin, "getent"),
    `echo "getent $*" >> "${log}"
case "$1 $2" in
  "passwd yapsvc") echo "yapsvc:x:990:991::/home/yapsvc:/usr/sbin/nologin" ;;
  "group yapgrp") echo "yapgrp:x:992:" ;;
  *) exit 2 ;;
esac`,
  );

  const path = (scope: Scope, name: string) => join(units, scope, `yap-${name}.service`);
  return {
    root,
    bin,
    unit(scope, name, props) {
      const node = props.node ?? process.execPath;
      const argv = props.execStart ?? `${node} ${props.code}/node_modules/yap-core/dist/index.js serve`;
      const lines = [
        "LoadState=loaded",
        `ExecStart={ path=${argv.split(" ")[0]} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`,
        `WorkingDirectory=${props.dir ?? ""}`,
        ...(props.envFile ? [`EnvironmentFiles=${props.envFile} (ignore_errors=no)`] : []),
        `User=${props.user ?? ""}`,
        `Group=${props.group ?? ""}`,
      ];
      writeFileSync(path(scope, name), lines.join("\n") + "\n");
    },
    setActive(scope, name, active) {
      if (active) writeFileSync(`${path(scope, name)}.active`, "");
      else rmSync(`${path(scope, name)}.active`, { force: true });
    },
    isActive: (scope, name) => existsSync(`${path(scope, name)}.active`),
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** What a fake server run recorded. */
export interface ServerRun {
  who: string;
  args: string[];
  cwd: string;
  envFile: string | null;
  home: string | null;
}

/**
 * A fake yap-core installed under `prefix` (node_modules/yap-core): package.json
 * at `version`, and the files that say it ships backup, preflight, check and
 * the --json contract. Its entry records each run in calls.log in its cwd.
 */
export function fakeServer(prefix: string, version: string, opts: { who?: string; preflightExit?: number } = {}): void {
  const pkg = join(prefix, "node_modules", "yap-core");
  const dist = join(pkg, "dist");
  for (const sub of ["backup", "db", "check", "cli"]) mkdirSync(join(dist, sub), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version }));
  for (const file of ["backup/run.js", "db/preflight.js", "check/run.js", "cli/output.js"]) writeFileSync(join(dist, file), "");
  writeFileSync(
    join(dist, "index.js"),
    `const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(require("node:path").join(process.cwd(), "calls.log"), JSON.stringify({
  who: ${JSON.stringify(opts.who ?? `server ${version}`)}, args, cwd: process.cwd(),
  envFile: process.env.YAP_ENV_FILE ?? null, home: process.env.HOME ?? null,
}) + "\\n");
// A refuse-preflight file in the instance folder makes preflight refuse there.
const refuses = require("node:fs").existsSync("refuse-preflight");
process.exit(args[0] === "preflight" ? (refuses ? 1 : ${opts.preflightExit ?? 0}) : 0);
`,
  );
}

/** The fake server runs recorded in an instance folder. */
export function serverRuns(dir: string): ServerRun[] {
  const path = join(dir, "calls.log");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ServerRun) : [];
}

/** A /health that answers 200; its port goes in an instance's .env. */
export async function healthServer(servers: Server[]): Promise<number> {
  const server = createServer((_req, res) => res.end("ok"));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}
