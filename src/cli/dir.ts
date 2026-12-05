/**
 * Which directory a command works on: `--dir`, else `YAP_DIR`, else the cwd.
 * A named directory becomes the process's cwd, so everything that reads the
 * cwd, in this process or a child, agrees on it. Help and `version` run even
 * when the named directory can't be entered. Part of the manager-only CLI
 * package, so it stays dependency-free.
 */
import { resolve } from "node:path";

import { CliError, usageError } from "../instance/errors.js";
import { findCommand } from "./commands.js";
import { isHelpFlag } from "./target.js";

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
 * `YAP_DIR` is removed from the environment: it has been applied (or does not
 * apply), and a child (the installed server) is started in the directory it
 * should work on, so an inherited value could only point it somewhere else.
 */
export function enterInstanceDir(argv: string[], env: Env = process.env): { argv: string[]; dir: string } {
  const flag = extractDirFlag(argv);
  let named = flag.dir ?? env.YAP_DIR;
  delete env.YAP_DIR;

  const name = flag.argv[0];
  const command = name === undefined ? undefined : findCommand(name);
  const askingForHelp = flag.argv.slice(1).some(isHelpFlag);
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
