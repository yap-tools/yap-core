/**
 * `yap check`: tests the database and file storage this instance is
 * configured for (see check/run.ts). The connections need the server's
 * dependencies (pg, the S3 SDK), so it runs in the instance's installed
 * server, the build `serve` runs; only where there is none (a repo checkout)
 * does a full server package check in-process. `yap init` runs it through the installed server too
 * (runInstalledCheck), since that build is the one the instance will start.
 */
import { existsSync } from "node:fs";

import { CliError, usageError } from "../instance/errors.js";
import { entrySupportsCheck, execEntry, vendoredServerEntry } from "../instance/server.js";
import { delegate, unitServerEntry } from "./delegate.js";
import { childStdio, flushWarnings } from "./output.js";
import type { UnitInstance } from "./unit.js";
import { noticeUpdates } from "./update-notice.js";

/** Whether this package ships the check itself (.ts when run from source with tsx). */
function shipsCheck(): boolean {
  return ["../check/run.js", "../check/run.ts"].some((m) => existsSync(new URL(m, import.meta.url)));
}

const TOO_OLD =
  "this instance's server predates `yap check` — run `yap upgrade` to move it to this version of yap or later";

export async function cmdCheck(dir: string, argv: string[], unit?: UnitInstance): Promise<void> {
  // The installed server is the build `serve` runs, so it does the checking
  // when there is one, even when this package could check by itself.
  const entry = unit ? unitServerEntry(unit) : vendoredServerEntry(dir);
  // An older server would answer "unknown command" in its own words; say what to do instead.
  if (entry && !entrySupportsCheck(entry)) throw usageError(TOO_OLD);
  // The installed server writes the document, so a notice goes to stderr first, --json or not.
  await noticeUpdates({ serverDir: unit ? unit.code : dir });
  flushWarnings();
  const r = entry ? await delegate(dir, ["check", ...argv], unit) : { status: "absent" as const };
  if (r.status === "ran") {
    if (r.code !== 0) process.exit(r.code);
    return;
  }
  // No installed server (a repo checkout), or this process is it.
  if (shipsCheck()) return (await import("../check/run.js")).runCheckCommand(argv);
  if (r.status === "self") throw new CliError("this server package is incomplete (check/run.js is missing)");
  throw new CliError("no server installed here — `yap init` first", "not_found");
}

/**
 * Runs `yap check` in the server just installed into `dir`, for `yap init`.
 * Its lines are progress here (on stderr under `--json`); init reports the
 * outcome: true when it passed. Returns null when that server predates the check (an older
 * release pinned with `--version`), so there is nothing to run.
 */
export async function runInstalledCheck(dir: string): Promise<boolean | null> {
  const entry = vendoredServerEntry(dir);
  if (!entry || !entrySupportsCheck(entry)) return null;
  return (await execEntry(entry, dir, ["check"], {}, childStdio())) === 0;
}
