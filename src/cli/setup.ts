/**
 * init / upgrade / create / daemon — commands that shape an instance rather
 * than talk to it. The network acts are vendoring the server from GitHub and,
 * through that server, `yap check` reaching the chosen database and storage;
 * everything else is local file generation. Under `--json` each prints one
 * document (see output.ts); npm's and the staged server's own output then
 * goes to stderr with the progress lines.
 */
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { CliError, usageError } from "../instance/errors.js";
import { envPath, stagingDir } from "../instance/layout.js";
import { runningPid, stopInstance } from "../instance/proc.js";
import {
  classifyVersion,
  entrySupportsPreflight,
  execEntry,
  execInServer,
  installServer,
  pinnedSpec,
  readSource,
  serverBuildIn,
  serverEntryIn,
  serverSupportsBackup,
  serverEntry,
  sourceLabel,
  type Runner,
  type Source,
} from "../instance/server.js";
import { displayVersion, type BuildInfo } from "../instance/version.js";
import { runInstalledCheck } from "./check.js";
import { CHOICE_OPTIONS, chooseInstance, DEFAULT_USER, summarize, type ChoiceFlags, type InstanceChoices } from "./choices.js";
import { initInstance, overriddenSettings } from "./init.js";
import { serverInfo, startedLine, startServer, type ServerInfo } from "./lifecycle.js";
import { childStdio, emit, print, say } from "./output.js";
import { askName, defaultName, readName, validName, writeName } from "./name.js";
import type { Asker } from "./prompt.js";
import { chooseAsker, ensureName, renameInstance } from "./rename.js";
import { createUser, printCreatedUser } from "./resources.js";
import {
  existingService,
  installService,
  legacyServiceName,
  planService,
  requireSupervisable,
  uninstallService,
} from "./service.js";
import { localTarget } from "./target.js";
import type { UnitInstance } from "./unit.js";
import { noticeUpdates, startLookup } from "./update-notice.js";
import { upgradeByName } from "./upgrade-unit.js";

export interface InitResult {
  /** The instance's name, as written to .yap/instance.json. */
  name: string;
  envPath: string;
  sysadminKey: string;
  db: InstanceChoices["db"]["kind"];
  storage: InstanceChoices["storage"]["kind"];
  port: number;
  /** As written to the .env; null when it is the localhost default. */
  baseUrl: string | null;
  /** The server installed, or null with --no-install. */
  installed: ServerInfo | null;
  /** True when `yap check` passed; null when it did not run (--no-install, or a server that predates it). */
  checked: true | null;
}

/**
 * `asker` replaces the terminal (tests drive the questions through streams);
 * `--yes` and `--json` still mean nothing is asked.
 */
export async function cmdInit(dir: string, argv: string[], io: { asker?: Asker } = {}): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { ...CHOICE_OPTIONS, name: { type: "string" }, version: { type: "string" }, "no-install": { type: "boolean" } },
  });
  const { result } = await initialize(dir, values, {
    afterFix: "run `yap check` again, then `yap start`",
    asker: io.asker,
  });
  emit(result);
}

/** Asks `Write this? [Y/n]` until it gets a yes or a no. */
async function confirm(asker: Asker): Promise<boolean> {
  for (;;) {
    const answer = (await asker.ask("Write this? [Y/n]")).toLowerCase();
    if (answer === "" || answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    asker.say("  answer y or n");
  }
}

interface InitFlags extends ChoiceFlags {
  name?: string;
  version?: string;
  "no-install"?: boolean;
}

/**
 * `yap init` without its JSON document, which `create` folds into its own:
 * settle the name and the choices (asking in a terminal), write the .env and
 * .yap/instance.json, install the
 * server and check the database and storage through it. `askUser` (create)
 * adds the first user's name to the questions; `afterFix` is what to do once
 * a failed check is fixed; `nextSteps: false` (create, which carries them out
 * itself) leaves out the closing "Next steps" lines.
 */
async function initialize(
  dir: string,
  values: InitFlags,
  opts: { askUser?: { flag: string | undefined }; afterFix: string; asker?: Asker; nextSteps?: boolean },
): Promise<{ result: InitResult; user?: string }> {
  const path = envPath(dir);
  // Before any question: a typo, or answering them all to be told no, is a waste.
  if (values.name !== undefined) validName(values.name);
  if (existsSync(path)) {
    throw new CliError(
      `${path} already exists — not overwriting. ` +
        "Edit it directly, or remove it and run `yap init` again to start fresh.",
    );
  }

  const asker = chooseAsker(values.yes, opts.asker);
  let chosen: Awaited<ReturnType<typeof chooseInstance>>;
  let name: string;
  try {
    name = values.name ?? (asker ? await askName(asker, "Instance name", defaultName(dir)) : defaultName(dir));
    chosen = await chooseInstance(values, process.env, asker, opts.askUser);
    if (asker) {
      asker.say("");
      asker.say(`About to write ${path}:`);
      asker.say(`  Name        ${name}`);
      for (const line of summarize(chosen.choices, chosen.user)) asker.say(line);
      if (!(await confirm(asker))) throw new CliError("not confirmed — nothing was written");
    }
  } finally {
    asker?.close?.();
  }
  const { choices } = chosen;

  const result = initInstance(dir, choices);
  if (!result.created) throw new CliError(`${result.envPath} appeared meanwhile — not overwriting it`);
  writeName(dir, name);
  const where = [
    choices.db.kind === "postgres" ? "Postgres database" : "SQLite database under ./data",
    choices.storage.kind === "s3" ? `files in S3 bucket ${choices.storage.bucket}` : "files under ./data",
  ].join(", ");
  print(`Scaffolded the Yap instance ${name} in ${dir} (.env with generated keys; ${where}).`);
  const overridden = overriddenSettings(result.envPath, process.env);
  if (overridden.length > 0) {
    // The server lets real variables win over the .env, so the check below and
    // every start from this shell use them, not what was just written.
    console.error(
      `warning: ${overridden.join(", ")} set in this environment override${overridden.length === 1 ? "s" : ""} ` +
        "the .env wherever yap runs with it, `yap check` included; unset to use what was written",
    );
  }
  print("");
  print("Your sysadmin key (shown once here; it stays readable in the .env file):");
  print(`  ${result.sysadminKey}`);

  let installed: ServerInfo | null = null;
  let checked: true | null = null;
  if (!values["no-install"]) {
    const source = classifyVersion(values.version);
    say("");
    say(`Installing the Yap server into ${dir} (${sourceLabel(source)})…`);
    await installServer(dir, source, { stdio: childStdio() });
    installed = serverInfo(dir);
    const shown = installed.version ? displayVersion({ version: installed.version, commit: installed.commit }) : "";
    print(`Installed yap-core ${shown}`.trimEnd() + (source.kind === "git" ? ` (${sourceLabel(source)}).` : "."));

    say("");
    say("Checking the database and file storage through the installed server…");
    const passed = await runInstalledCheck(dir);
    if (passed === false) {
      throw new CliError(
        `the check failed (see above). ${path} is written as it stands: fix it (or the environment), then ${opts.afterFix}.`,
        "refused",
      );
    }
    if (passed === null) {
      say(`note: ${shown || "the installed server"} predates \`yap check\`; the database and storage were not checked`);
    } else checked = true;
  }

  if (opts.nextSteps !== false) {
    print("");
    print("Next steps (from the instance directory, or with --dir):");
    print("  yap start                 # serve this instance in the background");
    print("  yap users create <name>   # create a user; prints the key to give the person's MCP or REST client");
  }
  return {
    result: {
      name,
      envPath: result.envPath,
      sysadminKey: result.sysadminKey,
      db: choices.db.kind,
      storage: choices.storage.kind,
      port: choices.port,
      baseUrl: choices.baseUrl,
      installed,
      checked,
    },
    user: chosen.user,
  };
}

/**
 * Moves an instance to another server version in stages, so a version that
 * could not start on this instance's data is never installed:
 *
 * 1. install the target into a staging directory (.yap/staging), leaving the
 *    instance's own server, and the process running it, untouched;
 * 2. run the staged build's `yap preflight` against the live database, which
 *    runs its pending migrations' guards read-only;
 * 3. on a refusal, print it, remove the staging copy and stop: no backup,
 *    no install, no restart;
 * 4. otherwise back up with the old server, install the target in place and
 *    restart a `yap start` instance.
 *
 * `--check` stops after step 2. A target from before preflight existed has
 * nothing to run in step 2; that is said and the upgrade goes on.
 *
 * Before all of it, an instance from before names is named (ensureName: asked
 * in a terminal, the folder's default otherwise), as `yap rename` would;
 * `--check` names nothing.
 *
 * An instance found by `--name` is upgraded through its unit instead
 * (cli/upgrade-unit.ts), where `--all` also applies.
 */
export async function cmdUpgrade(
  dir: string,
  argv: string[],
  io: { asker?: Asker; unit?: UnitInstance } = {},
): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "no-restart": { type: "boolean" },
      "skip-backup": { type: "boolean" },
      check: { type: "boolean" },
      yes: { type: "boolean" },
      all: { type: "boolean" },
    },
    allowPositionals: true,
  });
  // The newest CLI is looked up while the upgrade runs, and noticed at its end.
  const lookup = startLookup();
  if (io.unit) {
    return upgradeByName(io.unit, {
      lookup,
      version: positionals[0],
      check: Boolean(values.check),
      noRestart: Boolean(values["no-restart"]),
      skipBackup: Boolean(values["skip-backup"]),
      all: Boolean(values.all),
    });
  }
  if (values.all) {
    throw usageError("--all goes with --name: it upgrades every instance that runs from the code folder of a systemd unit");
  }
  const before = serverBuildIn(dir, readSource(dir));
  if (!before) throw new CliError("no server installed here — `yap init` first", "not_found");
  if (!values.check) await ensureName(dir, { yes: values.yes, asker: io.asker });

  // An explicit ref switches (and re-pins) the source; a bare upgrade re-pulls
  // whatever the instance already tracks — the tip of its branch, or the
  // latest release.
  const source = positionals[0] ? classifyVersion(positionals[0]) : readSource(dir);

  const was = displayVersion(before);
  const { spec, target } = await checkStaged(dir, source, was, [
    { dir, label: "this instance", running: () => runningPid(dir) !== undefined },
  ]);
  if (values.check) {
    print(`check only: nothing was installed or backed up (${was} unchanged)`);
    await noticeUpdates({ serverDir: dir, lookup });
    emit({ ...fromTo(before, target), source: source.kind, changed: false, restarted: false, backedUp: false, checkOnly: true });
    return;
  }

  // Portable safety copy of data/ before the code swap, taken by the
  // currently-installed server (which matches the data's schema). Versions
  // that predate backup support can't take one — say so and continue.
  let backedUp = false;
  if (!values["skip-backup"]) {
    if (serverSupportsBackup(dir)) {
      say("backing up before upgrade… (--skip-backup to skip)");
      const r = await execInServer(dir, ["backup", "--trigger", "pre-upgrade"], childStdio());
      if (r.status === "ran" && r.code !== 0) {
        throw new CliError("pre-upgrade backup failed — fix it or rerun with --skip-backup");
      }
      if (r.status === "self") {
        // We are the vendored server upgrading our own instance — back up in-process.
        const { line } = await (await import("../backup/run.js")).takeBackup(dir, ["--trigger", "pre-upgrade"]);
        say(line);
      }
      backedUp = true;
    } else {
      console.error("note: the installed server predates backup support — upgrading without a backup");
    }
  }

  await installServer(dir, source, { spec, stdio: childStdio() });
  const after = serverBuildIn(dir, source);
  const now = after ? displayVersion(after) : null;

  // A git ref keeps the same package version across commits, and a build may
  // not know its commit — assume a branch build always moved, and restart for it.
  const changed = source.kind === "git" ? true : was !== now;
  if (source.kind === "git") {
    print(`reinstalled ${now} (${sourceLabel(source)})`);
  } else {
    print(changed ? `upgraded ${was} → ${now}` : `already at ${now}`);
  }

  let restarted = false;
  if (runningPid(dir) && !values["no-restart"] && changed) {
    say("restarting…");
    await stopInstance(dir);
    say(startedLine(await startServer(dir)));
    restarted = true;
  }
  await noticeUpdates({ serverDir: dir, lookup });
  emit({ ...fromTo(before, after), source: source.kind, changed, restarted, backedUp, checkOnly: false });
}

/** The `from`/`to` part of upgrade's document: plain versions, each with its commit. */
export function fromTo(before: BuildInfo, after: BuildInfo | undefined) {
  return {
    from: before.version,
    fromCommit: before.commit,
    to: after?.version ?? null,
    toCommit: after?.commit ?? null,
  };
}

/** An instance a staged build is preflighted against. */
export interface PreflightTarget {
  /** The instance folder: preflight runs there, against its .env and data. */
  dir: string;
  /** How the instance is named in progress and refusals ("this instance", or its unit and folder). */
  label: string;
  /** Who runs its preflight, and with which node (an instance found by --name: its unit's). */
  runner?: Runner;
  /** Whether its server is running, for the refusal's last words. */
  running(): boolean;
}

/**
 * Stages 1–3 of cmdUpgrade: install the target into the code folder's
 * staging directory, run its preflight against every target instance's live
 * database, and throw at the first that refuses. The staging copy is removed
 * whatever happens, and one an interrupted upgrade left behind is cleared at
 * the start (so two upgrades of one code folder must not run at once, as
 * they never could: both would install in place). Returns the pinned spec of
 * what was checked, for the real install, and the target's build (undefined
 * if it reports no version).
 */
export async function checkStaged(
  code: string,
  source: Source,
  was: string,
  targets: PreflightTarget[],
): Promise<{ spec: string | undefined; target: BuildInfo | undefined }> {
  const staging = stagingDir(code);
  rmSync(staging, { recursive: true, force: true }); // a copy left by an interrupted run
  try {
    const against = targets.length === 1 ? targets[0]!.label : `${targets.length} instances`;
    say(`checking ${sourceLabel(source)} against ${against} before installing it…`);
    try {
      await installServer(code, source, { prefix: staging, stdio: childStdio() });
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      throw new CliError(`${err.message} (while staging it to check; nothing was changed)`, err.code, err.details);
    }
    const entry = serverEntryIn(staging);
    // Fail closed: a staged copy without a server is not an older release.
    if (!existsSync(entry)) throw new CliError(`staging ${sourceLabel(source)} produced no server — nothing was changed`);
    const target = serverBuildIn(staging, source);
    const shown = target ? displayVersion(target) : "the target";
    const spec = pinnedSpec(staging, source);
    if (!entrySupportsPreflight(entry)) {
      console.error(`note: ${shown} predates upgrade preflight — nothing to check before installing it`);
      return { spec, target };
    }
    for (const t of targets) {
      // The staged build finds the instance's .env from the instance directory;
      // an explicit YAP_ENV_FILE already in the environment still wins. It runs
      // without --json (it may predate it): its words are progress here.
      if (targets.length > 1) say(`preflight against ${t.label}…`);
      const env: Record<string, string> = {};
      if (!process.env.YAP_ENV_FILE && existsSync(envPath(t.dir))) env.YAP_ENV_FILE = envPath(t.dir);
      const exit = await execEntry(entry, t.dir, ["preflight"], env, childStdio(), t.runner);
      if (exit !== 0) {
        throw new CliError(
          `${shown} cannot start on ${t.label} as it stands (see above) — nothing was installed, ` +
            `and ${was} is still installed${t.running() ? " and running" : ""}`,
          "refused",
        );
      }
    }
    return { spec, target };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function cmdCreate(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...CHOICE_OPTIONS, name: { type: "string" }, user: { type: "string" }, version: { type: "string" } },
    allowPositionals: true,
  });
  const target = positionals[0];
  if (!target) throw usageError("usage: yap create <directory> [--name <name>] [--user <name>] [init's flags]");
  // init makes the directory when it writes the .env, so a refusal or a
  // "no" at the summary leaves nothing behind.
  const dir = resolve(target);

  const { result, user = DEFAULT_USER } = await initialize(dir, values, {
    askUser: { flag: values.user },
    nextSteps: false,
    afterFix: `run \`yap check --dir ${dir}\` again, then \`yap start\` and \`yap users create <name>\` there`,
  });
  say("");
  const started = await startServer(dir);
  say(startedLine(started));
  const instance = localTarget(dir);
  const created = await createUser(instance, [user]);
  printCreatedUser(instance, created);
  print("");
  print(`Instance ready in ${dir}.`);
  emit({
    name: result.name,
    dir,
    url: started.url,
    user: created.body.user,
    personalSpaceId: created.body.personalSpaceId,
    key: created.body.initialKey?.key ?? null,
  });
}

/**
 * The service is named after the instance. An instance without a name is
 * named first, as `upgrade` does (or by `--name`, through the rename
 * routine); on a named instance `--name` must be its name, since only
 * `yap rename` changes it. `uninstall` names nothing: on an instance without
 * a name it removes the service `daemon install` made before names, named
 * after the folder (or the one `--name` gives).
 */
export async function cmdDaemon(dir: string, argv: string[], io: { asker?: Asker } = {}): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { name: { type: "string" }, yes: { type: "boolean" } },
    allowPositionals: true,
  });
  const sub = positionals[0];
  if ((sub !== "install" && sub !== "uninstall") || positionals.length > 1) {
    throw usageError("usage: yap daemon install|uninstall [--name <name>]");
  }
  const current = readName(dir);
  // `uninstall` on an instance without a name also takes a service name from
  // before names, which followed a looser rule (`daemon install --name`).
  const legacyUninstall = sub === "uninstall" && current === null;
  if (values.name !== undefined && !(legacyUninstall && /^[A-Za-z0-9._-]+$/.test(values.name))) validName(values.name);
  if (current !== null && values.name !== undefined && values.name !== current) {
    throw usageError(
      `this instance is named ${current}, and its service is named after it — ` +
        `run \`yap rename ${values.name}\` to change the name (it moves an installed service too)`,
    );
  }

  if (sub === "install") {
    // Before anything is named: a platform without supervision, or no server to run.
    requireSupervisable();
    serverEntry(dir);
    let name: string;
    if (current !== null) name = current;
    else if (values.name !== undefined) name = (await renameInstance(dir, values.name)).name;
    else name = await ensureName(dir, { yes: values.yes, asker: io.asker });
    const plan = planService(name);
    const there = existingService(plan, dir);
    if (there && !there.forThisFolder) {
      throw new CliError(
        `a service named ${plan.unit} already exists for ${there.folder ?? "another folder"} (${plan.path}) — not overwriting it. ` +
          "Rename this instance (`yap rename <name>`) or remove that service first.",
        "refused",
        { path: plan.path },
      );
    }
    installService(dir, plan);
    print(`Wrote ${plan.path}`);
    print("");
    print("Activate it (the OS owns restart-on-crash and start-on-boot from here):");
    for (const cmd of plan.activate) print(`  ${cmd}`);
    print("");
    print("Stop `yap start`-style processes first (`yap stop`) so the port is free.");
    emit({ path: plan.path, activate: plan.activate });
    return;
  }
  const name = current ?? values.name ?? legacyServiceName(dir);
  if (name === null) throw new CliError("this instance has no name, so it has no service to remove", "not_found");
  const plan = planService(name);
  const there = existingService(plan, dir);
  if (there && !there.forThisFolder) {
    throw new CliError(`${plan.path} runs ${there.folder ?? "another folder"}, not this instance — not removing it`, "refused", {
      path: plan.path,
    });
  }
  if (!uninstallService(plan)) throw new CliError(`no service file at ${plan.path}`, "not_found");
  print(`Removed ${plan.path}`);
  print("Deactivate it if it was loaded:");
  for (const cmd of plan.deactivate) print(`  ${cmd}`);
  emit({ path: plan.path, deactivate: plan.deactivate });
}
