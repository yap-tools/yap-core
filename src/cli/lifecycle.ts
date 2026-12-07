/**
 * serve/start/stop/status/logs — the instance lifecycle. `serve` always
 * executes the instance's vendored server so the running version is the
 * directory's, never the global CLI's. Each command builds its result as data
 * first, then prints it as text or emits it as JSON (see output.ts).
 */
import { existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { instanceBaseUrl, loadInstanceEnv } from "../instance/env.js";
import { CliError, usageError } from "../instance/errors.js";
import { logPath, stateDir } from "../instance/layout.js";
import { runningPid, startInstance, stopInstance, tailLog, tailLogLines } from "../instance/proc.js";
import { execInServer, installedGitCommit, readSource, vendoredServerVersion } from "../instance/server.js";
import { readName } from "./name.js";
import { emit, jsonMode, print, say } from "./output.js";

/**
 * Foreground serve. Delegates to the vendored server when the directory has
 * one that isn't this very process (`self` keeps a repo checkout, and the
 * vendored copy itself, serving in-process).
 */
export async function cmdServe(dir: string): Promise<void> {
  const r = await execInServer(dir, ["serve"]);
  if (r.status === "ran") process.exit(r.code);
  // In-process serve exists for repo checkouts. The manager-only CLI package
  // (yap-cli) deliberately ships without serve.js and the server's deps.
  let serve: () => Promise<void>;
  try {
    serve = (await import("../serve.js")).serve;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw err;
    throw new CliError("no server installed here — `yap init` first (instances vendor their own server)", "not_found");
  }
  await serve();
}

/**
 * Starts the instance in the background and waits for /health to answer.
 * `create` and `upgrade` reuse it, so it returns what it did and prints
 * nothing; the `start` command prints it.
 */
export async function startServer(dir: string): Promise<{ pid: number; url: string }> {
  const pid = startInstance(dir);
  const url = instanceBaseUrl(loadInstanceEnv(dir));
  if (await waitForHealth(`${url}/health`)) return { pid, url };
  throw new CliError(
    `started pid ${pid}, but ${url}/health has not answered after 15s — check \`yap logs\``,
    "unreachable",
    { pid, url },
  );
}

/** Polls a /health URL until it answers 2xx (true) or `ms` pass (false). */
export async function waitForHealth(url: string, ms = 15_000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 300) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  return false;
}

/** The line `start` prints, and `create` and `upgrade` print as progress. */
export function startedLine({ pid, url }: { pid: number; url: string }): string {
  return `started (pid ${pid}) — ${url}`;
}

export async function cmdStart(dir: string): Promise<void> {
  const started = await startServer(dir);
  print(startedLine(started));
  emit(started);
}

export async function cmdStop(dir: string): Promise<void> {
  const pid = await stopInstance(dir);
  print(`stopped (pid ${pid})`);
  emit({ pid });
}

/** The vendored server's version and where it comes from; `version` is null when none is installed. */
export interface ServerInfo {
  version: string | null;
  source: "release" | "git";
  /** The git ref it tracks; null for a release. */
  ref: string | null;
  /** The short commit it was built from, when known; null for a release. */
  commit: string | null;
}

export function serverInfo(dir: string): ServerInfo {
  const source = readSource(dir);
  const version = vendoredServerVersion(dir) ?? null;
  if (source.kind !== "git") return { version, source: "release", ref: null, commit: null };
  return { version, source: "git", ref: source.ref, commit: (version && installedGitCommit(dir)) || null };
}

/** The server line for `yap status`: just the version for a release, or the
 * version plus the git ref (and commit, when known) for a branch-tracked one. */
function describeServer(server: ServerInfo): string {
  if (!server.version) return "(not installed)";
  if (server.source !== "git") return server.version;
  return `${server.version} (${server.ref}${server.commit ? ` @ ${server.commit}` : ""}, git)`;
}

export async function cmdStatus(dir: string): Promise<void> {
  const pid = runningPid(dir) ?? null;
  const baseUrl = instanceBaseUrl(loadInstanceEnv(dir));
  const health = { ok: false, status: null as number | null, url: `${baseUrl}/health` };
  try {
    const res = await fetch(health.url);
    health.ok = res.ok;
    health.status = res.status;
  } catch {
    // unreachable: status stays null
  }
  const notes: string[] = [];
  if (!pid && health.ok) {
    notes.push("answering but not started by `yap start` — foreground shell or service manager.");
  }
  // Earlier CLIs could save a user's key here (`user create --save`). It is
  // reported, never deleted: it is a live credential the operator may still use.
  if (existsSync(join(stateDir(dir), "credentials.json"))) {
    notes.push(
      ".yap/credentials.json holds a user access key the CLI no longer uses. " +
        "Delete it, and revoke the key if nothing else uses it.",
    );
  }
  const server = serverInfo(dir);
  let name: string | null = null;
  let nameText: string;
  try {
    name = readName(dir);
    nameText = name ?? "(none): run yap rename <name>";
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    nameText = "(unreadable): run yap rename <name>";
    notes.push(err.message);
  }

  const healthText = health.ok ? "ok" : health.status === null ? "unreachable" : `status ${health.status}`;
  print(`name       ${nameText}`);
  print(`instance   ${dir}`);
  print(`server     ${describeServer(server)}`);
  print(`process    ${pid ? `running (pid ${pid})` : "not running (via yap start)"}`);
  print(`health     ${healthText} (${health.url})`);
  for (const note of notes) say(`note: ${note}`);
  emit({ name, instance: dir, server, process: { running: pid !== null, pid }, health, notes });
}

export async function cmdLogs(dir: string, argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { follow: { type: "boolean", short: "f" }, lines: { type: "string", short: "n" } },
  });
  // A stream has no end to close one document with.
  if (values.follow && jsonMode()) throw usageError("yap logs -f does not take --json");
  const requested = values.lines ? Number(values.lines) : 50;
  const count = Number.isFinite(requested) && requested > 0 ? requested : 50;
  if (jsonMode()) {
    emit({ lines: tailLogLines(dir, count) });
    return;
  }
  const existing = tailLog(dir, count);
  if (existing) console.log(existing);

  if (!values.follow) return;
  const path = logPath(dir);
  let offset = (() => {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  })();
  for (;;) {
    await sleep(500);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      continue;
    }
    if (size < offset) offset = 0; // rotated/truncated
    if (size === offset) continue;
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    offset = size;
    process.stdout.write(buf.toString("utf8"));
  }
}
