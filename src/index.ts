#!/usr/bin/env node
/**
 * The `yap` command: the operator's CLI. It creates instances (vendoring the
 * server from GitHub into the instance directory), runs them, and manages
 * their users over their own HTTP API with the sysadmin key from .env. It
 * works on one instance directory: the one `--dir` or `YAP_DIR` names, else
 * the cwd (cli/dir.ts). Dependency-free by design — the
 * commands are a table (cli/commands.ts), arguments are node:util parseArgs.
 */
import { dispatch } from "./cli/commands.js";
import { enterInstanceDir } from "./cli/dir.js";
import { localTarget } from "./cli/target.js";
import { CliError } from "./instance/errors.js";

// `yap … | head` closes stdout early; treat that as a normal end, not a crash.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

try {
  const { argv, dir } = enterInstanceDir(process.argv.slice(2));
  await dispatch(argv, { target: localTarget(dir), dir });
} catch (err) {
  const code = (err as NodeJS.ErrnoException).code;
  if (err instanceof CliError || code?.startsWith("ERR_PARSE_ARGS")) {
    console.error(`yap: ${(err as Error).message}`);
    process.exit(1);
  }
  throw err;
}
