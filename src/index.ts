#!/usr/bin/env node
/**
 * The `yap` command: the operator's CLI. It creates instances (vendoring the
 * server from GitHub into the instance directory), runs them, and manages
 * their users over their own HTTP API with the sysadmin key from .env. It
 * works on one instance directory: the one `--dir` or `YAP_DIR` names, else
 * the cwd, or the one the systemd unit `--name` or `YAP_NAME` names runs
 * (cli/dir.ts, cli/unit.ts). With `--json`, stdout carries one JSON document and
 * failures print as JSON on stderr (cli/output.ts). Exit codes: 0 success,
 * 1 failure, 2 usage error. Dependency-free by design — the commands are a
 * table (cli/commands.ts), arguments are node:util parseArgs.
 */
import { dispatch } from "./cli/commands.js";
import { enterInstanceDir } from "./cli/dir.js";
import { extractJsonFlag, reportError, setJsonMode } from "./cli/output.js";
import { localTarget } from "./cli/target.js";

// `yap … | head` closes stdout early; treat that as a normal end, not a crash.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

const raw = process.argv.slice(2);
// Known before anything can fail, so even a bad --dir is reported as JSON.
setJsonMode(raw.some((arg) => arg === "--json" || arg.startsWith("--json=")));
try {
  const flag = extractJsonFlag(raw);
  const { argv, dir, unit } = enterInstanceDir(flag.argv);
  const target = localTarget(dir, process.env, unit ? { readableBy: unit.user ?? "root" } : {});
  await dispatch(argv, { target, dir, unit });
} catch (err) {
  process.exit(reportError(err));
}
