/**
 * Running a command inside the instance's vendored server (backup, restore,
 * driver, preflight, check), with `--json` handed on. The server implements the same
 * output contract as the CLI (output.ts) and writes the one document itself,
 * so its stdio stays inherited and its exit code is passed through.
 *
 * A server from before that contract would ignore the flag or reject it in
 * its own words, so under `--json` the CLI checks the installed build first
 * and refuses with the way forward (`yap upgrade`).
 *
 * An instance found by `--name` (cli/unit.ts) runs the server in its code
 * folder with the unit's node, from the instance folder, and as root as the
 * unit's user, so what it writes there stays the service user's.
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { CliError, usageError } from "../instance/errors.js";
import {
  entrySupportsJson,
  execEntry,
  execInServer,
  serverEntryIn,
  vendoredServerEntry,
  type DelegateResult,
} from "../instance/server.js";
import { jsonMode } from "./output.js";
import { runnerFor, type UnitInstance } from "./unit.js";

function refuseOldJson(entry: string | undefined, command: string | undefined): void {
  if (jsonMode() && entry && !entrySupportsJson(entry)) {
    throw usageError(
      `yap ${command} --json needs this instance's server on this version of yap or later — run \`yap upgrade\` first`,
    );
  }
}

/** The server entry in a unit's code folder, or an error naming where it should be. */
export function unitServerEntry(u: UnitInstance): string {
  const entry = vendoredServerEntry(u.code);
  if (!entry) throw new CliError(`no server at ${serverEntryIn(u.code)} (the code folder ${u.unit} runs)`, "not_found");
  return entry;
}

export async function delegate(dir: string, args: string[], unit?: UnitInstance): Promise<DelegateResult> {
  const withJson = jsonMode() ? [...args, "--json"] : args;
  if (unit) {
    const entry = unitServerEntry(unit);
    refuseOldJson(entry, args[0]);
    return { status: "ran", code: await execEntry(entry, unit.dir, withJson, {}, "inherit", runnerFor(unit)) };
  }
  refuseOldJson(vendoredServerEntry(dir), args[0]);
  return execInServer(dir, withJson);
}
