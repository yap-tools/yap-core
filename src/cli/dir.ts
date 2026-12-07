/**
 * Which instance a command works on: the folder `--dir` or `YAP_DIR` names,
 * else the cwd; or, with `--name <name>` / `YAP_NAME`, the instance its
 * systemd unit `yap-<name>.service` runs (cli/unit.ts). The two ways are not
 * combined. The instance folder becomes the process's cwd, so everything
 * that reads the cwd, in this process or a child, agrees on it. Help and
 * `version` run even when the named directory can't be entered, and never
 * look a name up. Part of the manager-only CLI package, so it stays
 * dependency-free.
 */
import { resolve } from "node:path";

import { CliError, usageError } from "../instance/errors.js";
import { findCommand, type Command } from "./commands.js";
import { isHelpFlag } from "./target.js";
import { findInstance, type UnitInstance } from "./unit.js";

type Env = Record<string, string | undefined>;

/** Takes `--dir <path>` / `--dir=<path>` out of argv, wherever it appears. The last one wins. */
export function extractDirFlag(argv: string[]): { argv: string[]; dir: string | undefined } {
  const rest: string[] = [];
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    let value: string | undefined;
    if (arg === "--dir") value = argv[++i];
    else if (arg.startsWith("--dir=")) value = arg.slice("--dir=".length);
    else {
      rest.push(arg);
      continue;
    }
    // A following flag is not a path (`--dir=-x` names a directory called -x).
    if (!value || (arg === "--dir" && value.startsWith("-"))) throw usageError("--dir needs a path");
    dir = value;
  }
  return { argv: rest, dir };
}

/** The command a name runs: itself, or what a deprecated name stands for. */
function commandFor(name: string | undefined): Command | undefined {
  const entry = name === undefined ? undefined : findCommand(name);
  if (!entry || entry.removed) return undefined;
  return entry.deprecated ? commandFor(entry.deprecated.replacement) : entry;
}

/**
 * Takes the global `--name <name>` / `--name=<name>` out of argv. Before the
 * command word it is always the global one; after it, a command with a
 * `--name` of its own (init, create, daemon) keeps it. The last one wins.
 */
export function extractNameFlag(argv: string[]): { argv: string[]; name: string | undefined } {
  const rest: string[] = [];
  let name: string | undefined;
  let command: Command | undefined;
  let seen = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const isName = arg === "--name" || arg.startsWith("--name=");
    if (!isName || (seen && command?.ownsNameOption)) {
      if (!seen && !isName) {
        seen = true;
        command = commandFor(arg);
      }
      rest.push(arg);
      continue;
    }
    const value = arg === "--name" ? argv[++i] : arg.slice("--name=".length);
    if (!value || (arg === "--name" && value.startsWith("-"))) throw usageError("--name needs an instance name");
    name = value;
  }
  return { argv: rest, name };
}

/** Makes `path` the cwd, or says in one line why it can't. */
function enter(path: string, hint: string): void {
  try {
    process.chdir(path);
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") throw new CliError(`no such directory: ${path}${hint}`, "not_found");
    throw new CliError(`cannot use directory ${path}: ${message}`);
  }
}

/**
 * Moves into the directory this invocation names and returns it, with the argv
 * the command gets. The returned directory is the cwd as the OS reports it
 * (symlinks resolved), exactly what running from inside it gives, so a unit
 * `daemon install` names after it is found again either way. Where help or
 * `version` can't enter the named directory, the cwd stays and the returned
 * directory is the named one, so nothing is read from a directory not asked for.
 *
 * `YAP_DIR` and `YAP_NAME` are removed from the environment: they have been
 * applied (or do not apply), and a child (the installed server) is started in
 * the directory it should work on, so an inherited value could only point it
 * somewhere else.
 *
 * With a name, `unit` is the instance its unit describes and the directory is
 * its instance folder. A folder this user may not enter (a service user's,
 * looked at without root) is not entered: systemd and the unit still answer
 * for it, and whatever needs its files says who can read them.
 */
export function enterInstanceDir(
  argv: string[],
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): { argv: string[]; dir: string; unit?: UnitInstance } {
  const flag = extractDirFlag(argv);
  let named = flag.dir ?? env.YAP_DIR;
  delete env.YAP_DIR;
  const nameFlag = extractNameFlag(flag.argv);
  const envName = env.YAP_NAME;
  delete env.YAP_NAME;

  const name = nameFlag.argv[0];
  const command = name === undefined ? undefined : findCommand(name);
  const askingForHelp = nameFlag.argv.slice(1).some(isHelpFlag);
  const anyDirectory = command !== undefined && "anyDirectory" in command;

  // Bare `yap` serves; an unknown or removed command is left for dispatch to answer.
  const runs = commandFor(name ?? "serve");
  if (runs && !askingForHelp && !anyDirectory) {
    // `create` names its directory itself, so YAP_NAME does not apply to it, as YAP_DIR does not.
    const byName = nameFlag.name ?? (runs?.takesDirectory ? undefined : envName || undefined);
    if (byName !== undefined) {
      if (runs?.notByName) throw usageError(runs.notByName);
      if (named) throw usageError("--name (YAP_NAME) and --dir (YAP_DIR) name the instance two ways: use one");
      if (platform !== "linux") throw usageError("finding an instance by name needs systemd; use --dir");
      const unit = findInstance(byName);
      try {
        enter(unit.dir, ` (the instance folder ${unit.unit} names)`);
      } catch (err) {
        if (!(err instanceof CliError) || err.code === "not_found") throw err;
      }
      return { argv: nameFlag.argv, dir: unit.dir, unit };
    }
  }
  flag.argv = nameFlag.argv;
  if (command && "takesDirectory" in command) {
    if (flag.dir !== undefined && !askingForHelp) {
      throw usageError(`yap ${command.name} takes its directory as an argument`);
    }
    named = undefined;
  }
  if (named) {
    const path = resolve(named);
    try {
      enter(path, name === "init" ? " (mkdir it first, or use `yap create <dir>`)" : "");
    } catch (err) {
      if (!askingForHelp && !(command && "anyDirectory" in command)) throw err;
      return { argv: flag.argv, dir: path };
    }
  }
  return { argv: flag.argv, dir: process.cwd() };
}
