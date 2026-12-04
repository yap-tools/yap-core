/**
 * init / upgrade / create / daemon — commands that shape an instance rather
 * than talk to it. The one network act is vendoring the server from GitHub;
 * everything else is local file generation. Under `--json` each prints one
 * document (see output.ts); npm's and the staged server's own output then
 * goes to stderr with the progress lines.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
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
  installedGitCommit,
  installServer,
  pinnedSpec,
  readSource,
  serverEntryIn,
  serverSupportsBackup,
  serverVersionIn,
  sourceLabel,
  type Source,
  vendoredServerVersion,
} from "../instance/server.js";
import { initInstance } from "./init.js";
import { serverInfo, startedLine, startServer, type ServerInfo } from "./lifecycle.js";
import { childStdio, emit, print, say } from "./output.js";
import { createUser, printCreatedUser } from "./resources.js";
import { installService, planService, serviceName, uninstallService } from "./service.js";
import { localTarget } from "./target.js";

export interface InitResult {
  envPath: string;
  sysadminKey: string;
  /** The server installed, or null with --no-install. */
  installed: ServerInfo | null;
}

export async function cmdInit(dir: string, argv: string[]): Promise<void> {
  emit(await initialize(dir, argv));
}

/** `yap init` without its JSON document, which `create` folds into its own. */
async function initialize(dir: string, argv: string[]): Promise<InitResult> {
  const { values } = parseArgs({
    args: argv,
    options: { version: { type: "string" }, port: { type: "string" }, "no-install": { type: "boolean" } },
  });
  if (values.port && !/^\d+$/.test(values.port)) throw usageError("--port must be a number");

  const result = initInstance(dir, { port: values.port });
  if (!result.created) {
    throw new CliError(
      `${result.envPath} already exists — not overwriting. ` +
        "Edit it directly, or remove it and run `yap init` again to start fresh.",
    );
  }
  print(`Scaffolded a Yap instance in ${dir} (.env with generated keys, data under ./data).`);
  print("");
  print("Your sysadmin key (shown once here; it stays readable in the .env file):");
  print(`  ${result.sysadminKey}`);

  let installed: ServerInfo | null = null;
  if (!values["no-install"]) {
    const source = classifyVersion(values.version);
    say("");
    say(`Installing the Yap server into ${dir} (${sourceLabel(source)})…`);
    await installServer(dir, source, { stdio: childStdio() });
    installed = serverInfo(dir);
    if (installed.source === "git") {
      const sha = installed.commit;
      print(`Installed yap-core ${sourceLabel(source)}${sha ? ` @ ${sha}` : ""} (reports ${installed.version}).`);
    } else {
      print(`Installed yap-core ${installed.version ?? ""}`.trimEnd() + ".");
    }
  }

  print("");
  print("Next steps (from the instance directory, or with --dir):");
  print("  yap start                 # serve this instance in the background");
  print("  yap users create <name>   # create a user; prints the key to give the person's MCP or REST client");
  return { envPath: result.envPath, sysadminKey: result.sysadminKey, installed };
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
 */
export async function cmdUpgrade(dir: string, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "no-restart": { type: "boolean" },
      "skip-backup": { type: "boolean" },
      check: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const before = vendoredServerVersion(dir);
  if (!before) throw new CliError("no server installed here — `yap init` first", "not_found");

  // An explicit ref switches (and re-pins) the source; a bare upgrade re-pulls
  // whatever the instance already tracks — the tip of its branch, or the
  // latest release.
  const source = positionals[0] ? classifyVersion(positionals[0]) : readSource(dir);

  const { spec, target } = await checkStaged(dir, source, before);
  if (values.check) {
    print(`check only: nothing was installed or backed up (${before} unchanged)`);
    emit({ from: before, to: target, source: source.kind, changed: false, restarted: false, backedUp: false, checkOnly: true });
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
  const after = vendoredServerVersion(dir) ?? null;

  // A git ref keeps the same package version across commits, so the version
  // string can't tell us whether the code moved — assume a branch build always
  // did, and restart for it.
  const changed = source.kind === "git" ? true : before !== after;
  if (source.kind === "git") {
    const sha = installedGitCommit(dir);
    print(`reinstalled ${sourceLabel(source)}${sha ? ` @ ${sha}` : ""} (reports ${after})`);
  } else {
    print(before === after ? `already at ${after}` : `upgraded ${before} → ${after}`);
  }

  let restarted = false;
  if (runningPid(dir) && !values["no-restart"] && changed) {
    say("restarting…");
    await stopInstance(dir);
    say(startedLine(await startServer(dir)));
    restarted = true;
  }
  emit({ from: before, to: after, source: source.kind, changed, restarted, backedUp, checkOnly: false });
}

/**
 * Stages 1–3 of cmdUpgrade: install the target beside the instance, run its
 * preflight against the live database, and throw when it refuses. The
 * staging copy is removed whatever happens, and one an interrupted upgrade
 * left behind is cleared at the start (so two upgrades of one instance must
 * not run at once, as they never could: both would install in place). Returns
 * the pinned spec of what was checked, for the real install, and the version
 * the target reports (null if it reports none).
 */
async function checkStaged(
  dir: string,
  source: Source,
  before: string,
): Promise<{ spec: string | undefined; target: string | null }> {
  const staging = stagingDir(dir);
  rmSync(staging, { recursive: true, force: true }); // a copy left by an interrupted run
  try {
    say(`checking ${sourceLabel(source)} against this instance before installing it…`);
    try {
      await installServer(dir, source, { prefix: staging, stdio: childStdio() });
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      throw new CliError(`${err.message} (while staging it to check; nothing was changed)`, err.code, err.details);
    }
    const entry = serverEntryIn(staging);
    // Fail closed: a staged copy without a server is not an older release.
    if (!existsSync(entry)) throw new CliError(`staging ${sourceLabel(source)} produced no server — nothing was changed`);
    const version = serverVersionIn(staging) ?? null;
    const spec = pinnedSpec(staging, source);
    if (!entrySupportsPreflight(entry)) {
      console.error(`note: ${version ?? "the target"} predates upgrade preflight — nothing to check before installing it`);
      return { spec, target: version };
    }
    // The staged build finds the instance's .env from the instance directory;
    // an explicit YAP_ENV_FILE already in the environment still wins. It runs
    // without --json (it may predate it): its words are progress here.
    const env: Record<string, string> = {};
    if (!process.env.YAP_ENV_FILE && existsSync(envPath(dir))) env.YAP_ENV_FILE = envPath(dir);
    const code = await execEntry(entry, dir, ["preflight"], env, childStdio());
    if (code !== 0) {
      throw new CliError(
        `${version ?? "the target"} cannot start on this instance as it stands (see above) — nothing was installed, ` +
          `and ${before} is still installed${runningPid(dir) ? " and running" : ""}`,
        "refused",
      );
    }
    return { spec, target: version };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export async function cmdCreate(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { user: { type: "string" }, version: { type: "string" }, port: { type: "string" } },
    allowPositionals: true,
  });
  const target = positionals[0];
  if (!target) throw usageError("usage: yap create <directory> [--user <name>] [--version <ref>] [--port <n>]");
  const dir = resolve(target);
  mkdirSync(dir, { recursive: true });

  const initArgs = [
    ...(values.version ? ["--version", values.version] : []),
    ...(values.port ? ["--port", values.port] : []),
  ];
  await initialize(dir, initArgs);
  say("");
  const started = await startServer(dir);
  say(startedLine(started));
  const instance = localTarget(dir);
  const created = await createUser(instance, [values.user ?? "admin"]);
  printCreatedUser(instance, created);
  print("");
  print(`Instance ready in ${dir}.`);
  emit({
    dir,
    url: started.url,
    user: created.body.user,
    personalSpaceId: created.body.personalSpaceId,
    key: created.body.initialKey?.key ?? null,
  });
}

export async function cmdDaemon(dir: string, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { name: { type: "string" } },
    allowPositionals: true,
  });
  const sub = positionals[0];
  if (sub !== "install" && sub !== "uninstall") throw usageError("usage: yap daemon install|uninstall [--name <name>]");
  const plan = planService(dir, serviceName(dir, values.name));

  if (sub === "install") {
    installService(plan);
    print(`Wrote ${plan.path}`);
    print("");
    print("Activate it (the OS owns restart-on-crash and start-on-boot from here):");
    for (const cmd of plan.activate) print(`  ${cmd}`);
    print("");
    print("Stop `yap start`-style processes first (`yap stop`) so the port is free.");
    emit({ path: plan.path, activate: plan.activate });
    return;
  }
  if (!uninstallService(plan)) throw new CliError(`no service file at ${plan.path}`, "not_found");
  print(`Removed ${plan.path}`);
  print("Deactivate it if it was loaded:");
  for (const cmd of plan.deactivate) print(`  ${cmd}`);
  emit({ path: plan.path, deactivate: plan.deactivate });
}
