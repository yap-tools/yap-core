#!/usr/bin/env node
/**
 * The `yap` command: a global CLI that creates instances (vendoring the
 * server from GitHub into the instance directory), runs them, and manages
 * them over their own HTTP API. Dependency-free by design — the commands are
 * a table (cli/commands.ts), arguments are node:util parseArgs.
 */
import { dispatch } from "./cli/commands.js";
import { resolveTarget } from "./cli/target.js";
import { CliError } from "./instance/errors.js";

// `yap … | head` closes stdout early; treat that as a normal end, not a crash.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

const { target, argv } = resolveTarget(process.argv.slice(2));

try {
  await dispatch(argv, { target, dir: process.cwd() });
} catch (err) {
  const code = (err as NodeJS.ErrnoException).code;
  if (err instanceof CliError || code?.startsWith("ERR_PARSE_ARGS")) {
    console.error(`yap: ${(err as Error).message}`);
    process.exit(1);
  }
  throw err;
}
