/**
 * OS supervision: `yap daemon install` generates a systemd unit (Linux) or
 * launchd plist (macOS) pointing at the instance directory and prints the
 * activation commands. We write a config file and hand control to the OS —
 * the CLI is deliberately not a process supervisor.
 *
 * The service is named after the instance (cli/name.ts): `yap-<name>.service`
 * or `tools.yap.<name>`. `yap rename` is the one place that drives systemctl
 * or launchctl itself, to move an existing service to the new name
 * (`moveService`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { instanceBaseUrl, loadInstanceEnv } from "../instance/env.js";
import { CliError } from "../instance/errors.js";
import { logPath } from "../instance/layout.js";
import { serverEntry } from "../instance/server.js";
import { waitForHealth } from "./lifecycle.js";

/**
 * Where an instance's service lives and how it is switched on and off. It
 * needs no installed server, so `yap rename` can plan one on any instance;
 * the file's content (which runs that server) is made by installService.
 */
export interface ServicePlan {
  /** The instance name it is planned for. */
  name: string;
  platform: "linux" | "darwin";
  /** The service's name as the OS knows it: `yap-<name>.service` or `tools.yap.<name>`. */
  unit: string;
  /** Where the unit/plist is (or would be) written. */
  path: string;
  /** Shell commands the operator runs to activate/deactivate it. */
  activate: string[];
  deactivate: string[];
}

/**
 * The name `yap daemon install` gave an instance's service before instances
 * had names: the folder's own name, when it fits the old rule. A service
 * under it that runs the folder is that instance's.
 */
export function legacyServiceName(dir: string): string | null {
  const name = basename(dir);
  return /^[A-Za-z0-9._-]+$/.test(name) ? name : null;
}

export function systemdUnit(dir: string, entry: string, name: string): string {
  return `[Unit]
Description=Yap instance ${name}
After=network.target

[Service]
ExecStart=${process.execPath} ${entry} serve
WorkingDirectory=${dir}
Restart=always
RestartSec=2

[Install]
WantedBy=${isRoot() ? "multi-user.target" : "default.target"}
`;
}

export function launchdPlist(dir: string, entry: string, name: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>tools.yap.${name}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${entry}</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key><string>${dir}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${logPath(dir)}</string>
  <key>StandardErrorPath</key><string>${logPath(dir)}</string>
</dict>
</plist>
`;
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** Whether `yap daemon` knows how to supervise on this platform. */
export function supervisable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux" || platform === "darwin";
}

/** Throws, naming the platform, where `yap daemon` cannot supervise. */
export function requireSupervisable(platform: NodeJS.Platform = process.platform): void {
  if (!supervisable(platform)) {
    throw new CliError(`\`yap daemon\` supports linux (systemd) and macOS (launchd), not ${platform}`);
  }
}

/** systemctl and its scope: the system's as root, the user's otherwise (as `daemon install` writes). */
function systemctl(): string[] {
  return isRoot() ? ["systemctl"] : ["systemctl", "--user"];
}

export function planService(name: string, platform: NodeJS.Platform = process.platform): ServicePlan {
  if (platform === "darwin") {
    const unit = `tools.yap.${name}`;
    const path = join(homedir(), "Library", "LaunchAgents", `${unit}.plist`);
    return {
      name,
      platform,
      unit,
      path,
      activate: [`launchctl load -w ${path}`],
      deactivate: [`launchctl unload -w ${path}`],
    };
  }
  if (platform === "linux") {
    const unit = `yap-${name}.service`;
    const path = isRoot()
      ? join("/etc/systemd/system", unit)
      : join(homedir(), ".config", "systemd", "user", unit);
    const ctl = systemctl().join(" ");
    const plan: ServicePlan = {
      name,
      platform,
      unit,
      path,
      activate: [`${ctl} daemon-reload`, `${ctl} enable --now ${unit}`],
      deactivate: [`${ctl} disable --now ${unit}`],
    };
    if (!isRoot()) {
      plan.activate.push(`loginctl enable-linger ${process.env.USER ?? "$USER"}  # keep it running after logout`);
    }
    return plan;
  }
  requireSupervisable(platform);
  throw new Error("unreachable");
}

/** A path as the OS resolves it, so a symlinked folder still matches itself. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * The folder a unit or plist runs in, as written in it; null when it names
 * none. systemd takes the last `WorkingDirectory=` (a later one overrides),
 * optionally quoted and with a leading `-`; a plist's value is XML text.
 */
export function serviceFolder(content: string): string | null {
  const units = [...content.matchAll(/^\s*WorkingDirectory\s*=\s*(.*?)\s*$/gm)];
  if (units.length > 0) {
    const value = units.at(-1)![1]!.replace(/^-/, "");
    const quoted = value.match(/^"(.*)"$/) ?? value.match(/^'(.*)'$/);
    return (quoted ? quoted[1]! : value) || null;
  }
  const plist = content.match(/<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/);
  return plist ? plist[1]!.replace(/&(amp|lt|gt|quot|apos);/g, (_m, e: string) => XML_ENTITIES[e]!) : null;
}

/** Whether two paths are one file: on a case-insensitive disk `tools.yap.MyYap.plist` is `tools.yap.myyap.plist`. */
export function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/** systemd's drop-in folder for a unit (`<unit>.d`), which moves with it. */
function dropInDir(plan: ServicePlan): string {
  return `${plan.path}.d`;
}

/**
 * What is at a plan's path: nothing (null), or a service file, the folder it
 * runs, and whether that is this instance's folder.
 */
export function existingService(plan: ServicePlan, dir: string): { forThisFolder: boolean; folder: string | null } | null {
  if (!existsSync(plan.path)) return null;
  const folder = serviceFolder(readFileSync(plan.path, "utf8"));
  return { forThisFolder: folder !== null && canonical(folder) === canonical(dir), folder };
}

/** Writes the unit or plist that runs the instance's installed server (an error when it has none). */
export function installService(dir: string, plan: ServicePlan): void {
  const entry = serverEntry(dir);
  const content = plan.platform === "darwin" ? launchdPlist(dir, entry, plan.name) : systemdUnit(dir, entry, plan.name);
  mkdirSync(dirname(plan.path), { recursive: true });
  writeFileSync(plan.path, content);
}

export function uninstallService(plan: ServicePlan): boolean {
  if (!existsSync(plan.path)) return false;
  rmSync(plan.path);
  return true;
}

/**
 * A service file rewritten for another name: only the parts derived from the
 * name change (systemd's `Description`, launchd's `Label`); anything the
 * operator edited in it stays.
 */
export function renamedServiceContent(content: string, to: string, platform: ServicePlan["platform"]): string {
  if (platform === "darwin") {
    return content.replace(
      /(<key>Label<\/key>\s*<string>)tools\.yap\.[^<]*(<\/string>)/,
      (_m, open: string, close: string) => `${open}tools.yap.${to}${close}`,
    );
  }
  return content.replace(/^Description=Yap instance .*$/m, `Description=Yap instance ${to}`);
}

/**
 * Runs a supervisor query; true when it exited 0, false when it exited
 * otherwise. A command that cannot run at all (not installed) throws, before
 * anything is changed, rather than reading as "stopped".
 */
function succeeds(command: string[]): boolean {
  try {
    execFileSync(command[0]!, command.slice(1), { stdio: "ignore" });
    return true;
  } catch (err) {
    if (typeof (err as { status?: unknown }).status === "number") return false;
    throw new CliError(
      `could not run \`${command.join(" ")}\` (${(err as Error).message}) to see the state of the service — nothing was changed`,
    );
  }
}

/** Runs a supervisor command, throwing with its own error text when it fails. */
function run(command: string[]): void {
  try {
    execFileSync(command[0]!, command.slice(1), { stdio: ["ignore", "ignore", "pipe"] });
  } catch (err) {
    const said = (err as { stderr?: Buffer }).stderr?.toString().trim();
    throw new Error(`\`${command.join(" ")}\` failed${said ? `: ${said}` : ""}`);
  }
}

/** One step of a move: the act, and how an operator would do it by hand. */
interface Step {
  hand: string;
  act(): void | Promise<void>;
}

/**
 * Moves an instance's service from one name to another: stops and disables
 * the old one, writes the same file under the new name with only the
 * name-derived parts changed, removes the old file, moves a systemd drop-in
 * folder (`<unit>.d`) along, reloads systemd, then
 * enables and starts the new one and waits for /health.
 *
 * The move keeps the state it found: a service that was not enabled (or not
 * loaded, on macOS) is not enabled under the new name, and one that was not
 * running is not started.
 *
 * Nothing is rolled back. When a step fails, the error lists the steps done
 * and not done (as commands to finish by hand) and which files exist.
 */
export async function moveService(
  dir: string,
  from: ServicePlan,
  to: ServicePlan,
): Promise<void> {
  const { platform, name: newName } = to;
  const content = renamedServiceContent(readFileSync(from.path, "utf8"), newName, platform);
  // Written beside the target, then the old file removed, then moved into
  // place: on a case-insensitive disk the old and new paths can be one file.
  const temp = `${to.path}.yap-rename`;
  const writeSteps = (what: string): Step[] => [
    { hand: `write ${temp} (${from.path} with ${what})`, act: () => writeFileSync(temp, content) },
    { hand: `rm ${from.path}`, act: () => rmSync(from.path) },
    { hand: `mv ${temp} ${to.path}`, act: () => renameSync(temp, to.path) },
  ];
  const steps: Step[] = [];
  let starts = false;
  if (platform === "darwin") {
    const loaded = succeeds(["launchctl", "list", from.unit]);
    if (loaded) steps.push({ hand: `launchctl unload -w ${from.path}`, act: () => run(["launchctl", "unload", "-w", from.path]) });
    steps.push(...writeSteps(`the Label tools.yap.${newName}`));
    if (loaded) {
      steps.push({ hand: `launchctl load -w ${to.path}`, act: () => run(["launchctl", "load", "-w", to.path]) });
      starts = true;
    }
  } else {
    const ctl = systemctl();
    const show = ctl.join(" ");
    const enabled = succeeds([...ctl, "is-enabled", "--quiet", from.unit]);
    const active = succeeds([...ctl, "is-active", "--quiet", from.unit]);
    if (enabled || active) {
      const args = enabled ? ["disable", "--now", from.unit] : ["stop", from.unit];
      steps.push({ hand: `${show} ${args.join(" ")}`, act: () => run([...ctl, ...args]) });
    }
    steps.push(...writeSteps(`Description=Yap instance ${newName}`));
    if (existsSync(dropInDir(from))) {
      steps.push({ hand: `mv ${dropInDir(from)} ${dropInDir(to)}`, act: () => renameSync(dropInDir(from), dropInDir(to)) });
    }
    steps.push({ hand: `${show} daemon-reload`, act: () => run([...ctl, "daemon-reload"]) });
    if (enabled || active) {
      const args = enabled && active ? ["enable", "--now", to.unit] : enabled ? ["enable", to.unit] : ["start", to.unit];
      steps.push({ hand: `${show} ${args.join(" ")}`, act: () => run([...ctl, ...args]) });
      starts = active;
    }
  }
  if (starts) {
    const url = `${instanceBaseUrl(loadInstanceEnv(dir))}/health`;
    steps.push({
      hand: `check that ${url} answers`,
      act: async () => {
        if (!(await waitForHealth(url))) throw new Error(`${to.unit} was started, but ${url} has not answered after 15s`);
      },
    });
  }

  for (const [i, step] of steps.entries()) {
    try {
      await step.act();
    } catch (err) {
      const done = steps.slice(0, i).map((s) => s.hand);
      const notDone = steps.slice(i).map((s) => s.hand);
      throw new CliError(
        [
          `moving ${from.unit} to ${to.unit} stopped: ${(err as Error).message}. Nothing was rolled back.`,
          ...done.map((s) => `  done:     ${s}`),
          ...notDone.map((s) => `  not done: ${s}`),
          `  ${from.path} ${existsSync(from.path) ? "still exists" : "is gone"}; ` +
            `${to.path} ${existsSync(to.path) ? "exists" : "does not exist"}.`,
          `The instance's name is unchanged. Finish the steps not done by hand, ` +
            `then run \`yap rename ${newName}\` again to record the name.`,
        ].join("\n"),
        "failed",
        { from: from.unit, to: to.unit, done, notDone },
      );
    }
  }
}
