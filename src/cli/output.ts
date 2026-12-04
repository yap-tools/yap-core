/**
 * Where a command's words go, with and without the global `--json` flag.
 *
 * Without it, everything prints as it always has: results and progress on
 * stdout, warnings and errors on stderr.
 *
 * With it, stdout carries exactly one JSON document, the command's result,
 * and nothing else, so a script or an agent can parse it whole. Progress and
 * notes move to stderr, human-readable result text is dropped (the document
 * replaces it), and a failure prints `{"error":{"code","message","details"?}}`
 * as one line on stderr with stdout left empty.
 *
 * A command therefore talks through three calls:
 * - `say` for progress and notes (`checking …`, `restarting …`);
 * - `print` for the human form of its result;
 * - `emit` for the JSON form of its result, once.
 *
 * Child processes follow the same rule through `childStdio`: their stdout
 * goes to stderr in JSON mode. Delegated commands are the exception: the
 * vendored server gets `--json` itself and writes the document (see
 * delegate.ts).
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import type { StdioOptions } from "node:child_process";

import { CliError, usageError, type ErrorCode } from "../instance/errors.js";

let json = false;
let emitted = false;

/** Whether this invocation asked for `--json`. */
export function jsonMode(): boolean {
  return json;
}

/** Set once by the entry from argv; tests reset it. */
export function setJsonMode(on: boolean): void {
  json = on;
  emitted = false;
}

/**
 * Takes `--json` out of argv, wherever it appears, like `--dir`. It takes no
 * value: `--json=…` is a usage error rather than a silently ignored flag.
 */
export function extractJsonFlag(argv: string[]): { argv: string[]; json: boolean } {
  const rest: string[] = [];
  let found = false;
  for (const arg of argv) {
    if (arg === "--json") found = true;
    else if (arg.startsWith("--json=")) throw usageError("--json takes no value");
    else rest.push(arg);
  }
  return { argv: rest, json: found };
}

/** Progress and notes: stdout normally, stderr in JSON mode. */
export function say(text = ""): void {
  if (json) console.error(text);
  else console.log(text);
}

/** The human form of a result; dropped in JSON mode, where `emit` stands in for it. */
export function print(text = ""): void {
  if (!json) console.log(text);
}

/**
 * The JSON form of a result: written to stdout in JSON mode, ignored
 * otherwise. A second call in one invocation is a bug (stdout would hold two
 * documents), so it throws instead of writing.
 */
export function emit(doc: unknown): void {
  if (!json) return;
  if (emitted) throw new Error("a command emitted two JSON documents");
  emitted = true;
  process.stdout.write(`${JSON.stringify(doc ?? null, null, 2)}\n`);
}

/** Refuses arguments a command does not take, which would otherwise be ignored. */
export function refuseArgs(command: string, argv: string[]): void {
  if (argv.length > 0) throw usageError(`yap ${command} takes no arguments, got ${argv.join(" ")}`);
}

/** Refuses `--json` for a command that cannot produce one document. */
export function refuseJson(command: string): void {
  if (json) throw usageError(`yap ${command} does not take --json`);
}

/**
 * Stdio for a child process whose output is progress, not the result: npm
 * during an install, the staged preflight and the backup inside an upgrade.
 * In JSON mode its stdout is sent to this process's stderr.
 */
export function childStdio(): StdioOptions {
  return json ? ["inherit", 2, "inherit"] : "inherit";
}

/** Exit codes: 0 success, 1 failure, 2 usage error. */
export function exitCodeFor(code: ErrorCode): number {
  return code === "usage" ? 2 : 1;
}

/**
 * The error a thrown value stands for, or undefined for one the CLI does not
 * own (a bug), which keeps its stack trace in human mode. node:util parseArgs
 * errors (unknown flag, missing value) are usage errors.
 */
function toCliError(err: unknown): CliError | undefined {
  if (err instanceof CliError) return err;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) return usageError((err as Error).message);
  return undefined;
}

/**
 * Prints a failure and returns the exit code. Human mode: `yap: <message>`,
 * and anything that is not a CliError is rethrown. JSON mode: every failure
 * becomes one `{"error": …}` line, unexpected ones as `failed`.
 */
export function reportError(err: unknown): number {
  const known = toCliError(err);
  if (!json) {
    if (!known) throw err;
    console.error(`yap: ${known.message}`);
    return exitCodeFor(known.code);
  }
  const error = known ?? new CliError(err instanceof Error ? err.message : String(err));
  const body: Record<string, unknown> = { code: error.code, message: error.message };
  if (error.details) body.details = error.details;
  console.error(JSON.stringify({ error: body }));
  return exitCodeFor(error.code);
}
