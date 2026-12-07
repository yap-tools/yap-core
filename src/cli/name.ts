/**
 * The instance's name: the one handle an operator uses for an instance.
 * Services are named after it (`yap-<name>.service`, `tools.yap.<name>`).
 * An instance is still a folder; the name is a property of that folder, kept
 * in `.yap/instance.json`. It is set by `yap init` / `yap create` and changed
 * only by `yap rename` (which `upgrade` and `daemon install` also run to
 * name an instance from before names existed).
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { CliError, usageError } from "../instance/errors.js";
import { instanceFilePath } from "../instance/layout.js";
import type { Asker } from "./prompt.js";

export const NAME_MAX = 40;
const NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
export const NAME_RULE = `1-${NAME_MAX} characters, a-z, 0-9 and - only, not starting or ending with -`;

/** Why a name is not allowed, or undefined when it is. */
export function nameProblem(name: string): string | undefined {
  return NAME_PATTERN.test(name) ? undefined : `${JSON.stringify(name)} is not an instance name: use ${NAME_RULE}`;
}

/** The name as given, or a usage error naming the rule. */
export function validName(name: string): string {
  const problem = nameProblem(name);
  if (problem) throw usageError(problem);
  return name;
}

/**
 * The name suggested for a folder: its name lower-cased, every run of other
 * characters turned into one `-`, trimmed of `-`, cut to 40; `yap` if nothing
 * is left. `My Yap` becomes `my-yap`.
 */
export function defaultName(dir: string): string {
  const name = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, NAME_MAX)
    .replace(/-+$/, "");
  return name || "yap";
}

/**
 * The instance's name, or null when it has none (an instance from before
 * names). A file that is there but unreadable, or holds no valid name, is an
 * error naming the file: `yap rename` rewrites it.
 */
export function readName(dir: string): string | null {
  const path = instanceFilePath(dir);
  if (!existsSync(path)) return null;
  let name: unknown;
  try {
    name = (JSON.parse(readFileSync(path, "utf8")) as { name?: unknown } | null)?.name;
  } catch {
    name = undefined;
  }
  if (typeof name !== "string" || nameProblem(name)) {
    throw new CliError(`${path} holds no valid instance name — run \`yap rename <name>\` to rewrite it`);
  }
  return name;
}

/** Writes `.yap/instance.json` whole, through a temporary file, so it is never half-written. */
export function writeName(dir: string, name: string): void {
  const path = instanceFilePath(dir);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ name: validName(name) }, null, 2)}\n`);
  renameSync(temp, path);
}

/** Asks for a name until it gets a valid one; Enter takes the suggestion. */
export async function askName(asker: Asker, question: string, suggestion: string): Promise<string> {
  for (;;) {
    const answer = await asker.ask(question, { default: suggestion });
    const problem = nameProblem(answer);
    if (!problem) return answer;
    asker.say(`  ${problem}`);
  }
}
