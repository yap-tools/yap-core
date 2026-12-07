/**
 * `yap rename <new-name>`: the only way an instance's name changes, and the
 * routine `upgrade` and `daemon install` run to name an instance from before
 * names existed.
 *
 * 1. The new name is checked; the same name again changes nothing.
 * 2. A service under the old name that runs this folder is moved to the new
 *    name (cli/service.ts, moveService). An instance without a name has no
 *    old name, but a service `daemon install` made for it then is named after
 *    the folder (legacyServiceName), and that one is moved. A service already
 *    under the new name refuses the rename before anything changes, unless it
 *    runs this folder and nothing is being moved onto it: then it is this
 *    instance's already, and is kept.
 * 3. `.yap/instance.json` is written.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { CliError, usageError } from "../instance/errors.js";
import { askName, defaultName, readName, validName, writeName } from "./name.js";
import { emit, jsonMode, print, say } from "./output.js";
import { Prompter, type Asker } from "./prompt.js";
import { existingService, legacyServiceName, moveService, planService, sameFile, supervisable } from "./service.js";

export interface RenameResult {
  name: string;
  previous: string | null;
  /** The service moved to the new name, as the OS names it; null when none was. */
  service: { from: string; to: string } | null;
}

/** The name in .yap/instance.json, or null when there is none or it is unreadable (rename rewrites it). */
function currentName(dir: string): string | null {
  try {
    return readName(dir);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    say(`note: ${err.message}`);
    return null;
  }
}

/** Renames the instance (steps above) and prints what changed. */
export async function renameInstance(
  dir: string,
  newName: string,
  platform: NodeJS.Platform = process.platform,
): Promise<RenameResult> {
  validName(newName);
  const previous = currentName(dir);
  if (previous === newName) {
    print(`The instance is already named ${newName}; nothing changed.`);
    return { name: newName, previous, service: null };
  }

  let service: RenameResult["service"] = null;
  if (supervisable(platform)) {
    const oldName = previous ?? legacyServiceName(dir);
    const from = oldName !== null && oldName !== newName ? planService(oldName, platform) : null;
    const moving = from !== null && existingService(from, dir)?.forThisFolder === true;
    const to = planService(newName, platform);
    // On a case-insensitive disk the new name's file can be the old one itself: no clash.
    const taken = moving && sameFile(from.path, to.path) ? null : existingService(to, dir);
    const takenDropIn = moving && existsSync(`${to.path}.d`) && !sameFile(`${from.path}.d`, `${to.path}.d`);
    if (takenDropIn || (taken && (moving || !taken.forThisFolder))) {
      const where = taken ? to.path : `${to.path}.d`;
      const whose = taken && !taken.forThisFolder ? `, for ${taken.folder ?? "another folder"}` : "";
      throw new CliError(
        `a service named ${to.unit} already exists (${where}${whose}) — nothing was changed. ` +
          "Pick another name, or remove that service first.",
        "refused",
        { path: where },
      );
    }
    if (moving) {
      say(`moving the service ${from.unit} to ${to.unit}…`);
      await moveService(dir, from, to);
      service = { from: from.unit, to: to.unit };
    }
  }

  writeName(dir, newName);
  print(previous === null ? `Named the instance ${newName}.` : `Renamed the instance ${previous} → ${newName}.`);
  if (service) print(`Moved the service ${service.from} → ${service.to}.`);
  return { name: newName, previous, service };
}

export async function cmdRename(dir: string, argv: string[]): Promise<void> {
  const { positionals } = parseArgs({ args: argv, options: {}, allowPositionals: true });
  if (positionals.length !== 1) throw usageError("usage: yap rename <new-name>");
  emit(await renameInstance(dir, positionals[0]!));
}

/**
 * Who answers a question, or null when nothing may be asked: `--yes`,
 * `--json` (an agent is reading), or no terminal on both ends. `given`
 * replaces the terminal in tests.
 */
export function chooseAsker(yes: boolean | undefined, given: Asker | undefined): Asker | null {
  if (yes || jsonMode()) return null;
  if (given) return given;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  return new Prompter(process.stdin, process.stdout, true);
}

/**
 * The instance's name, naming it first when it has none: in a terminal it
 * asks (`This instance has no name yet. Name [<default>]:`), otherwise it
 * takes the folder's default and says so. Either way the name is set through
 * renameInstance, as `yap rename` would.
 */
export async function ensureName(
  dir: string,
  opts: { yes?: boolean; asker?: Asker; platform?: NodeJS.Platform } = {},
): Promise<string> {
  const named = currentName(dir);
  if (named !== null) return named;
  const suggestion = defaultName(dir);
  const asker = chooseAsker(opts.yes, opts.asker);
  let name: string;
  if (asker) {
    try {
      name = await askName(asker, "This instance has no name yet. Name", suggestion);
    } finally {
      asker.close?.();
    }
  } else {
    name = suggestion;
    say(`This instance has no name yet; naming it ${name} (\`yap rename <name>\` changes it).`);
  }
  await renameInstance(dir, name, opts.platform);
  return name;
}
