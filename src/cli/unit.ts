/**
 * Finding an instance by name (`--name <name>` / `YAP_NAME`) through its
 * systemd unit, `yap-<name>.service`. The unit is the authority on where
 * things are, because it is what actually runs the server:
 *
 * - the instance folder (`.env`, `data/`, `drivers/`, backups,
 *   `.yap/instance.json`) is the unit's `WorkingDirectory`, else the folder of
 *   its first `EnvironmentFile`;
 * - the code folder (`node_modules/yap-core`, `.yap/source.json`, upgrade
 *   staging) is the part of the `ExecStart` entry before `node_modules`;
 * - the node binary is `ExecStart`'s first word, and runs the server
 *   commands the CLI hands on (check, preflight, backup, restore, driver);
 * - the service user is `User`/`Group` (root when unset).
 *
 * For a unit `yap daemon install` wrote, the code and instance folders are
 * the same path. A hardened layout keeps them apart: code in a root-owned
 * folder the service user cannot change, the instance folder owned by that
 * user. The layout is read from the unit (root-owned) and never from the
 * instance's `.env`, which the service user can write.
 *
 * As root, anything that writes the instance folder runs as the unit's user
 * (`runnerFor`), so nothing there becomes root-owned.
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { instanceBaseUrl, loadInstanceEnv } from "../instance/env.js";
import { CliError } from "../instance/errors.js";
import { SERVER_PACKAGE, type Runner } from "../instance/server.js";
import { readName, validName } from "./name.js";

export type Scope = "system" | "user";

/** An instance as its unit describes it. */
export interface UnitInstance {
  /** The instance's name, from the unit's name. */
  name: string;
  /** `yap-<name>.service`. */
  unit: string;
  /** Where the unit was found: the system's units or the user's (`systemctl --user`). */
  scope: Scope;
  /** The instance folder. */
  dir: string;
  /** The code folder: the one holding node_modules/yap-core. */
  code: string;
  /** The node that runs the server (ExecStart's first word). */
  node: string;
  /** The unit's `User`; null when unset (root). */
  user: string | null;
  /** The unit's `Group`; null when unset (the user's own group). */
  group: string | null;
}

/** The part of an ExecStart argument that marks the server entry. */
const ENTRY_TAIL = join("node_modules", SERVER_PACKAGE, "dist", "index.js");

const SHOWN = ["LoadState", "ExecStart", "WorkingDirectory", "EnvironmentFiles", "User", "Group"];

export function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** `systemctl` for a scope. */
export function systemctl(scope: Scope): string[] {
  return scope === "user" ? ["systemctl", "--user"] : ["systemctl"];
}

/** `journalctl` for a scope. */
export function journalctl(scope: Scope): string[] {
  return scope === "user" ? ["journalctl", "--user"] : ["journalctl"];
}

/** The scopes searched, in order: as root the system's only; otherwise the user's first. */
export function searchScopes(): Scope[] {
  return isRoot() ? ["system"] : ["user", "system"];
}

/**
 * Runs a command and returns its stdout. A command that cannot run at all
 * (not installed) is an error naming it; a non-zero exit is null, unless
 * `strict`, when it is an error with the command's own words.
 */
function capture(command: string[], strict = false): string | null {
  try {
    return execFileSync(command[0]!, command.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const e = err as { status?: unknown; stderr?: string; message: string };
    if (typeof e.status !== "number") throw new CliError(`could not run \`${command.join(" ")}\`: ${e.message}`);
    if (!strict) return null;
    const said = e.stderr?.toString().trim();
    throw new CliError(`\`${command.join(" ")}\` failed${said ? `: ${said}` : ""}`);
  }
}

/** `systemctl show` output as property → values (a property can repeat, e.g. EnvironmentFiles). */
export function parseShow(text: string): Map<string, string[]> {
  const props = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const values = props.get(key) ?? [];
    values.push(line.slice(eq + 1));
    props.set(key, values);
  }
  return props;
}

/** A unit's properties in a scope; null when that scope can't be asked (no user manager, say). */
function show(scope: Scope, unit: string, properties: string[]): Map<string, string[]> | null {
  const out = capture([...systemctl(scope), "show", unit, "-p", properties.join(",")]);
  return out === null ? null : parseShow(out);
}

function first(props: Map<string, string[]>, key: string): string {
  return props.get(key)?.[0]?.trim() ?? "";
}

/**
 * The argv systemd runs for ExecStart, from `systemctl show`'s
 * `{ path=… ; argv[]=… ; … }` form, split on spaces. A plain command line is
 * taken as it is. systemctl joins the arguments with plain spaces, so a path
 * with a space in it is split here; serverCommand reads the entry out whole.
 */
export function execStartArgv(value: string): string[] {
  return argvText(value).split(/\s+/).filter(Boolean);
}

function argvText(value: string): string {
  return value.match(/argv\[\]=(.*?) ;/)?.[1] ?? (value.startsWith("{") ? "" : value);
}

/**
 * The node, the server entry and whether it serves, from an ExecStart
 * value. The node is `path=` (unambiguous, spaces and all) or the first
 * word; the entry is what follows the node up to the end of the first
 * `node_modules/yap-core/dist/index.js` that a space or the end follows, so
 * a folder with spaces in its name is read whole.
 */
export function serverCommand(value: string): { node: string; entry: string | undefined; serves: boolean } {
  const text = argvText(value).trim();
  const path = value.match(/path=(.*?) ;/)?.[1];
  const node = path ?? text.split(/\s+/)[0] ?? "";
  // argv[0] is usually the path itself; skip it whole, else skip its first word.
  const rest = path && text.startsWith(`${path} `) ? text.slice(path.length + 1) : text.replace(/^\S+\s*/, "");
  const match = rest.match(new RegExp(`^(.*?${ENTRY_TAIL.replace(/[.]/g, "\\.")})(?=\\s|$)`));
  const entry = match?.[1]?.trim();
  const after = match ? rest.slice(match[0].length) : "";
  return { node, entry, serves: after.split(/\s+/).includes("serve") };
}

/** An `EnvironmentFiles` value without systemd's ` (ignore_errors=…)` suffix. */
function environmentFile(value: string): string {
  return value.replace(/\s*\(ignore_errors=\w+\)\s*$/, "").replace(/^-/, "").trim();
}

/**
 * Reads the layout out of a unit's properties. Throws, naming the unit and
 * what it found, when it has no instance folder or does not run a yap-core
 * server's `serve`.
 */
export function layoutFromUnit(name: string, unit: string, scope: Scope, props: Map<string, string[]>): UnitInstance {
  const execStart = first(props, "ExecStart");
  const argv = execStartArgv(execStart);
  const { node, entry: written, serves } = serverCommand(execStart);
  if (!written || !serves) {
    throw new CliError(
      `${unit} does not run a yap-core server: its ExecStart is ${execStart ? `"${argv.join(" ") || execStart}"` : "empty"}, ` +
        `with no ${ENTRY_TAIL} … serve in it`,
    );
  }

  // `!` and `-` prefixes mark a missing folder as fine; the folder is the same.
  const workingDirectory = first(props, "WorkingDirectory").replace(/^[!-]/, "");
  if (workingDirectory === "~") {
    throw new CliError(`${unit} has WorkingDirectory=~, which yap cannot read as a folder: set it to the instance folder`);
  }
  const envFile = (props.get("EnvironmentFiles") ?? []).map(environmentFile).find(Boolean);
  const dir = workingDirectory || (envFile ? dirname(envFile) : "");
  if (!dir) {
    throw new CliError(`${unit} names no instance folder: it has neither WorkingDirectory nor EnvironmentFile`);
  }
  // systemd runs a relative entry from WorkingDirectory; read it the same way.
  const entry = resolve(workingDirectory || "/", written);
  return {
    name,
    unit,
    scope,
    dir,
    code: entry.slice(0, entry.length - ENTRY_TAIL.length).replace(/[\\/]+$/, "") || sep,
    node,
    user: first(props, "User") || null,
    group: first(props, "Group") || null,
  };
}

/** The unit an instance name maps to. */
export function unitName(name: string): string {
  return `yap-${name}.service`;
}

/**
 * Finds the instance `name` names: its unit in the scopes searchScopes gives,
 * its layout, and a check that the instance folder's own name agrees (an
 * instance with no name yet is allowed; `upgrade` names it after the unit).
 */
export function findInstance(name: string): UnitInstance {
  validName(name);
  const unit = unitName(name);
  for (const scope of searchScopes()) {
    const props = show(scope, unit, SHOWN);
    if (!props) continue;
    const state = first(props, "LoadState");
    if (state === "" || state === "not-found") continue;
    const found = layoutFromUnit(name, unit, scope, props);
    const recorded = readName(found.dir);
    if (recorded !== null && recorded !== name) {
      throw new CliError(
        `${unit} runs ${found.dir}, but that instance is named ${recorded} (in .yap/instance.json), not ${name}`,
      );
    }
    return found;
  }
  throw new CliError(`no service ${unit}: run yap daemon install in the instance folder, or use --dir`, "not_found");
}

/** Where the unit stands: whether it is running, systemd's words for it, and its main pid. */
export interface UnitState {
  active: boolean;
  /** `ActiveState (SubState)`, e.g. `active (running)`. */
  state: string;
  pid: number | null;
}

export function unitState(u: UnitInstance): UnitState {
  const out = capture([...systemctl(u.scope), "show", u.unit, "-p", "ActiveState,SubState,MainPID"], true)!;
  const props = parseShow(out);
  const active = first(props, "ActiveState");
  const sub = first(props, "SubState");
  const pid = Number(first(props, "MainPID"));
  return {
    active: active === "active" || active === "reloading",
    state: sub ? `${active} (${sub})` : active,
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
  };
}

/** `systemctl [--user] <verb> <unit>`, failing with systemctl's own words. */
export function controlUnit(u: UnitInstance, verb: "start" | "stop" | "restart"): void {
  capture([...systemctl(u.scope), verb, u.unit], true);
}

/** The unit's journal, `journalctl [--user] -u <unit> -n N [-f]`, printed as it comes; resolves with its exit code. */
export function followJournal(u: UnitInstance, lines: number, follow: boolean): Promise<number> {
  const [cmd, ...args] = journalctl(u.scope);
  args.push("-u", u.unit, "-n", String(lines), "--no-pager");
  if (follow) args.push("-f");
  return new Promise((res, rej) => {
    const child = spawn(cmd!, args, { stdio: "inherit" });
    child.on("error", (err) => rej(new CliError(`could not run \`${[cmd, ...args].join(" ")}\`: ${err.message}`)));
    child.on("exit", (code) => res(code ?? 1));
  });
}

/** The last `lines` lines of the unit's journal, one string each. */
export function journalLines(u: UnitInstance, lines: number): string[] {
  const out = capture([...journalctl(u.scope), "-u", u.unit, "-n", String(lines), "--no-pager", "-q"], true)!;
  return out.replace(/\n$/, "").split("\n").filter((l) => l !== "");
}

/** A path with symlinks resolved, so two spellings of one folder compare equal. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The other instances run from the same code folder as `u`: every
 * `yap-*.service` unit in the same scope (by `systemctl list-unit-files`)
 * whose ExecStart's code folder is `u`'s, symlinks resolved. A unit that does
 * not run a yap-core server, or whose name is not an instance name, is not one.
 * Instances not run by a `yap-<name>.service` unit cannot be seen.
 */
export function instancesSharingCode(u: UnitInstance): UnitInstance[] {
  const listed = capture([...systemctl(u.scope), "list-unit-files", "yap-*.service", "--no-legend", "--no-pager"], true)!;
  const code = realPath(u.code);
  const found: UnitInstance[] = [];
  for (const line of listed.split("\n")) {
    const unit = line.trim().split(/\s+/)[0];
    const name = unit?.match(/^yap-(.+)\.service$/)?.[1];
    if (!unit || !name || unit === u.unit) continue;
    try {
      validName(name);
      const props = show(u.scope, unit, SHOWN);
      if (!props || first(props, "LoadState") === "not-found") continue;
      const other = layoutFromUnit(name, unit, u.scope, props);
      if (realPath(other.code) === code) found.push(other);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
    }
  }
  return found;
}

/** The instance's own .env, read strictly: unreadable is an error saying who can read it. */
export function unitEnv(u: UnitInstance): Record<string, string | undefined> {
  return loadInstanceEnv(u.dir, process.env, { readableBy: u.user ?? "root" });
}

/** The instance's /health URL. */
export function unitHealthUrl(u: UnitInstance): string {
  return `${instanceBaseUrl(unitEnv(u))}/health`;
}

/** One `getent` line's fields, or an error naming what was looked up. */
function getent(database: "passwd" | "group", key: string, unit: string): string[] {
  const out = capture(["getent", database, key]);
  if (!out) throw new CliError(`${unit} runs as ${database === "passwd" ? "user" : "group"} ${key}, which this system does not know`);
  return out.trim().split("\n")[0]!.split(":");
}

/**
 * Who a server command for `u` runs as, and with which node. As root with a
 * unit that names another user, that user and group (the user's own group when
 * the unit names none), with HOME, USER and LOGNAME set to theirs; otherwise
 * this process's user. The unit's node always.
 */
export function runnerFor(u: UnitInstance): Runner {
  // Each instance reads its own .env, whatever YAP_ENV_FILE this shell carries.
  const envFile = { YAP_ENV_FILE: join(u.dir, ".env") };
  if (!isRoot()) return { node: u.node, env: envFile };
  const groupId = (group: string) => (/^\d+$/.test(group) ? Number(group) : Number(getent("group", group, u.unit)[2]));
  if (u.user === null || u.user === "root" || u.user === "0") {
    const gid = u.group === null ? undefined : groupId(u.group);
    if (gid !== undefined && !Number.isInteger(gid)) throw new CliError(`could not read the group ${u.unit} runs as (${u.group})`);
    return { node: u.node, gid, env: envFile };
  }
  const passwd = getent("passwd", u.user, u.unit);
  const uid = Number(passwd[2]);
  const gid = u.group === null ? Number(passwd[3]) : groupId(u.group);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) {
    throw new CliError(`could not read the user and group ${u.unit} runs as (${u.user}${u.group ? `:${u.group}` : ""})`);
  }
  const user = passwd[0]!;
  return { node: u.node, uid, gid, isolated: true, env: { ...envFile, HOME: passwd[5] || u.dir, USER: user, LOGNAME: user } };
}

/**
 * Runs `work` with this process's effective user and group switched to the
 * runner's (root acting in a service user's folder), and back afterwards.
 * File access then is that user's: a symlink the user planted cannot steer a
 * write anywhere the user could not write, and what is created is theirs.
 * Without a runner user it just runs `work`.
 */
export function asUser<T>(runner: Runner, work: () => T): T {
  if (runner.uid === undefined || runner.gid === undefined) return work();
  const groups = process.getgroups!();
  process.setgroups!([runner.gid]);
  process.setegid!(runner.gid);
  process.seteuid!(runner.uid);
  try {
    return work();
  } finally {
    process.seteuid!(0);
    process.setegid!(0);
    process.setgroups!(groups);
  }
}

/** The name of the user this process runs as. */
function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return String(process.getuid?.() ?? "this user");
  }
}

/**
 * Throws, up front, when this user cannot write the code folder an upgrade
 * installs into. As root for a unit that runs as another user, the code
 * folder (and its .yap) must also be root's alone: root runs npm there and
 * follows what .yap/source.json says, so a folder the service user can
 * change would let that user run code as root.
 */
export function requireWritableCode(u: UnitInstance, runner: Runner): void {
  try {
    accessSync(u.code, constants.W_OK);
  } catch {
    throw new CliError(`the code folder ${u.code} is not writable by ${currentUser()}: run as root`);
  }
  if (runner.uid === undefined) return;
  for (const path of [u.code, join(u.code, ".yap")]) {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      continue; // no .yap yet: it is made by root
    }
    // Owned by whoever runs this (root, in practice: geteuid), writable by no one else.
    if (st.uid !== process.geteuid?.() || (st.mode & 0o022) !== 0 || st.isSymbolicLink()) {
      throw new CliError(
        `${path} is not root's alone, and ${u.unit} runs as ${u.user}: as root, yap installs only into a code folder ` +
          `only root can change (chown root, chmod go-w), or run the upgrade as ${u.user}`,
        "refused",
      );
    }
  }
}
