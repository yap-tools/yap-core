/**
 * `yap --name <name> upgrade`: the upgrade of an instance found through its
 * systemd unit (cli/unit.ts), where the code folder and the instance folder
 * can be apart. The same stages as the upgrade of an instance folder
 * (cli/setup.ts, cmdUpgrade), each where it belongs:
 *
 * 1. an instance from before names is named after its unit;
 * 2. the target is installed into the code folder's staging directory and
 *    its preflight runs against the instance's database, from the instance
 *    folder (as root, as the unit's user); a refusal stops here;
 * 3. the instance is backed up with the installed server, from the instance
 *    folder, the same way;
 * 4. the checked build is installed into the code folder (as whoever runs
 *    yap: root, for a root-owned code folder);
 * 5. the unit is restarted, if it was running, and its /health waited for.
 *
 * Several instances can run from one code folder. Installing into it moves
 * all of them to the new code at their next restart, unchecked and without a
 * backup, so the upgrade first looks for the other `yap-*.service` units in
 * the same scope whose code folder is this one (symlinks resolved) and stops,
 * naming them, unless `--all` is given. With `--all` every one of them goes
 * through stages 1–3 before the one install, then all are restarted.
 * Instances that no `yap-<name>.service` unit runs cannot be seen.
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { CliError } from "../instance/errors.js";
import {
  classifyVersion,
  execEntry,
  installServer,
  readSource,
  serverBuildIn,
  serverEntryIn,
  serverSupportsBackup,
  sourceLabel,
  type Runner,
} from "../instance/server.js";
import { startUnit } from "./lifecycle.js";
import { readName, writeName } from "./name.js";
import { childStdio, emit, print, say } from "./output.js";
import { displayVersion } from "../instance/version.js";
import { checkStaged, fromTo } from "./setup.js";
import { noticeUpdates } from "./update-notice.js";
import {
  asUser,
  instancesSharingCode,
  requireWritableCode,
  runnerFor,
  unitState,
  type UnitInstance,
} from "./unit.js";

export interface UnitUpgradeOptions {
  /** The version or branch asked for; the code folder's saved source when undefined. */
  version?: string;
  check: boolean;
  noRestart: boolean;
  skipBackup: boolean;
  all: boolean;
  /** The newest-CLI lookup `cmdUpgrade` started, noticed at the end (cli/update-notice.ts). */
  lookup?: Promise<string | undefined>;
}

/** One instance's part in the upgrade, as `--json` lists it. */
interface InstanceResult {
  name: string;
  unit: string;
  dir: string;
  backedUp: boolean;
  restarted: boolean;
}

/** How an instance is named in progress lines and errors: plainly when it is the only one. */
function labelOf(u: UnitInstance, alone: boolean): string {
  return alone ? "this instance" : `the instance ${u.unit} runs (${u.dir})`;
}

function isRunning(u: UnitInstance): boolean {
  try {
    return unitState(u).active;
  } catch {
    return false;
  }
}

/**
 * Names an instance from before names after its unit, as the unit's user.
 * The unit already carries the name, so no service moves (cf. `yap rename`).
 */
function nameAfterUnit(u: UnitInstance, runner: Runner): void {
  if (readName(u.dir) !== null) return;
  asUser(runner, () => writeName(u.dir, u.name));
  say(`${u.dir} had no instance name yet; named it ${u.name}, after ${u.unit} (\`yap rename\` changes it).`);
}

export async function upgradeByName(u: UnitInstance, opts: UnitUpgradeOptions): Promise<void> {
  // Up front, before anything is named, staged or backed up.
  requireWritableCode(u, runnerFor(u));
  const before = serverBuildIn(u.code, readSource(u.code));
  if (!before) throw new CliError(`no server installed in ${u.code}, the code folder ${u.unit} runs`, "not_found");

  const others = opts.check && !opts.all ? [] : instancesSharingCode(u);
  if (others.length > 0 && !opts.all) {
    const units = others.map((o) => o.unit);
    throw new CliError(
      `${units.join(", ")} also run${units.length === 1 ? "s" : ""} from ${u.code}, and would come up on the new code ` +
        `at the next restart without a backup or check. Nothing was changed. ` +
        `\`yap --name ${u.name} upgrade --all\` upgrades them all together.`,
      "refused",
      { units },
    );
  }
  const instances = [u, ...others];
  const alone = instances.length === 1;
  for (const other of others) {
    const recorded = readName(other.dir);
    if (recorded !== null && recorded !== other.name) {
      throw new CliError(
        `${other.unit} runs ${other.dir}, but that instance is named ${recorded} (in .yap/instance.json), not ${other.name} — nothing was changed`,
      );
    }
  }
  // Who each instance's commands run as; a user the system does not know stops here.
  const runners = instances.map(runnerFor);
  const results: InstanceResult[] = instances.map((i) => ({
    name: i.name,
    unit: i.unit,
    dir: i.dir,
    backedUp: false,
    restarted: false,
  }));

  if (!opts.check) instances.forEach((i, n) => nameAfterUnit(i, runners[n]!));

  const source = opts.version ? classifyVersion(opts.version) : readSource(u.code);
  const was = displayVersion(before);
  const { spec, target } = await checkStaged(
    u.code,
    source,
    was,
    instances.map((i, n) => ({ dir: i.dir, label: labelOf(i, alone), runner: runners[n], running: () => isRunning(i) })),
  );
  if (opts.check) {
    print(`check only: nothing was installed or backed up (${was} unchanged)`);
    await noticeUpdates({ serverDir: u.code, lookup: opts.lookup });
    emit({
      ...fromTo(before, target),
      source: source.kind,
      changed: false,
      restarted: false,
      backedUp: false,
      checkOnly: true,
      instances: results,
    });
    return;
  }

  // A safety copy of each instance's data before the code swap, taken by the
  // installed server (which matches the data's schema).
  if (!opts.skipBackup) {
    if (serverSupportsBackup(u.code)) {
      const entry = serverEntryIn(u.code);
      for (const [n, i] of instances.entries()) {
        say(`backing up ${labelOf(i, alone)} before upgrade… (--skip-backup to skip)`);
        const code = await execEntry(entry, i.dir, ["backup", "--trigger", "pre-upgrade"], {}, childStdio(), runners[n]);
        if (code !== 0) {
          throw new CliError(
            `pre-upgrade backup of ${labelOf(i, alone)} failed — nothing was installed; fix it or rerun with --skip-backup`,
          );
        }
        results[n]!.backedUp = true;
      }
    } else {
      console.error("note: the installed server predates backup support — upgrading without a backup");
    }
  }

  await installServer(u.code, source, { spec, stdio: childStdio() });
  const after = serverBuildIn(u.code, source);
  const now = after ? displayVersion(after) : null;
  // A git ref keeps the same package version across commits, and a build may
  // not know its commit — assume a branch build always moved.
  const changed = source.kind === "git" ? true : was !== now;
  if (source.kind === "git") {
    print(`reinstalled ${now} (${sourceLabel(source)})`);
  } else {
    print(changed ? `upgraded ${was} → ${now}` : `already at ${now}`);
  }

  // Every running unit is restarted and its /health waited for; one that
  // fails does not keep the others on the old code, and is reported at the end.
  const failed: string[] = [];
  if (changed && !opts.noRestart) {
    for (const [n, i] of instances.entries()) {
      // A state that can't be read is a failure, not a stopped unit.
      try {
        if (!unitState(i).active) {
          say(`${i.unit} is not running — not started; it runs ${now} when it next starts`);
          continue;
        }
        say(`restarting ${i.unit}…`);
        const { url } = await startUnit(i, "restart");
        say(`restarted ${i.unit} — ${url}`);
        results[n]!.restarted = true;
      } catch (err) {
        if (!(err instanceof CliError)) throw err;
        console.error(`yap: ${err.message}`);
        failed.push(i.unit);
      }
    }
  }
  if (failed.length > 0) {
    throw new CliError(`${now} is installed, but ${failed.join(", ")} did not come back up (see above)`, "unreachable", {
      instances: results,
    });
  }
  await noticeUpdates({ serverDir: u.code, lookup: opts.lookup });
  emit({
    ...fromTo(before, after),
    source: source.kind,
    changed,
    restarted: results.some((r) => r.restarted),
    backedUp: results.every((r) => r.backedUp),
    checkOnly: false,
    instances: results,
  });
}
