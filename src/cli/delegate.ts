/**
 * Running a command inside the instance's vendored server (backup, restore,
 * driver, preflight), with `--json` handed on. The server implements the same
 * output contract as the CLI (output.ts) and writes the one document itself,
 * so its stdio stays inherited and its exit code is passed through.
 *
 * A server from before that contract would ignore the flag or reject it in
 * its own words, so under `--json` the CLI checks the installed build first
 * and refuses with the way forward (`yap upgrade`).
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { usageError } from "../instance/errors.js";
import { entrySupportsJson, execInServer, vendoredServerEntry, type DelegateResult } from "../instance/server.js";
import { jsonMode } from "./output.js";

export async function delegate(dir: string, args: string[]): Promise<DelegateResult> {
  if (!jsonMode()) return execInServer(dir, args);
  const entry = vendoredServerEntry(dir);
  if (entry && !entrySupportsJson(entry)) {
    throw usageError(
      `yap ${args[0]} --json needs this instance's server on this version of yap or later — run \`yap upgrade\` first`,
    );
  }
  return execInServer(dir, [...args, "--json"]);
}
