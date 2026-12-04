/**
 * The `yap` command table. Dispatch and help both read it, so a command is
 * added, removed or deprecated here and nowhere else. Part of the
 * manager-only CLI package, so it stays dependency-free.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

import { instanceBaseUrl, loadInstanceEnv } from "../instance/env.js";
import { CliError } from "../instance/errors.js";
import { envPath } from "../instance/layout.js";
import { cmdBackup, cmdRestore } from "./backup.js";
import { cmdDriver } from "./driver.js";
import { cmdLogs, cmdServe, cmdStart, cmdStatus, cmdStop } from "./lifecycle.js";
import { cmdPreflight } from "./preflight.js";
import { cmdApi, cmdUsers, refuseSave, USERS_COMMANDS } from "./resources.js";
import { cmdCreate, cmdDaemon, cmdInit, cmdUpgrade } from "./setup.js";
import { isHelpFlag, type Target } from "./target.js";

/** The help sections, in the order they print. */
const GROUPS = {
  Instance: "Instance:",
  Data: "Data:",
  Run: "Run:",
  Drivers: "Drivers (service backends installed into this instance):",
  Manage: "Manage (over the instance API, with the sysadmin key from .env):",
} as const;

export type Group = keyof typeof GROUPS;

export interface Context {
  target: Target;
  /** The instance directory. */
  dir: string;
}

export interface UsageLine {
  /** What follows `yap` on the command line. */
  form: string;
  /** What this form does, where the command's summary doesn't say it. */
  note?: string;
}

interface Named {
  name: string;
  aliases?: string[];
}

export interface Command extends Named {
  deprecated?: undefined;
  removed?: undefined;
  /** Unset for `version` and `help`, which print after the sections. */
  group?: Group;
  usage: UsageLine[];
  summary: string;
  /** Names its directory in its own arguments: `--dir` is refused and `YAP_DIR` ignored. */
  takesDirectory?: true;
  /** Throws for a removed flag, so it answers with one line: no help, no deprecation warning. */
  refuse?(argv: string[]): void;
  run(argv: string[], context: Context): unknown;
}

/** An old name: warns on stderr, then runs its replacement. */
export interface DeprecatedCommand extends Named {
  /** `subcommand`: the only one the old name stood for, as in `user create`. */
  deprecated: { replacement: string; subcommand?: string; removeAt: "1.0" };
  removed?: undefined;
}

/**
 * A command that is gone: running it, or asking for its help, prints one
 * stderr line saying where its work went and exits 1, without a request.
 */
export interface RemovedCommand extends Named {
  deprecated?: undefined;
  removed: { message(dir: string): string; messageUntil: "1.0" };
}

export type Entry = Command | DeprecatedCommand | RemovedCommand;

/**
 * The user lane's resource commands, removed: the CLI is the operator's tool,
 * and a person's content is reached over MCP and REST with their own key.
 */
function userLane(name: string): RemovedCommand {
  return {
    name,
    removed: {
      message: (dir) => {
        // The base URL only when this is an instance directory, so the hint
        // never names a default port that isn't this instance's.
        const base = existsSync(envPath(dir)) ? instanceBaseUrl(loadInstanceEnv(dir)) : "";
        return (
          `\`yap ${name}\` was removed: the CLI is for operators. Work with ${name} over ` +
          `MCP (${base}/mcp) or REST (${base}/v1) with a user's access key.`
        );
      },
      messageUntil: "1.0",
    },
  };
}

/** Remote mode is gone; these global flags are refused wherever they appear. */
export const REMOTE_REMOVED =
  "remote mode was removed: run yap on the instance host. To reach an instance from elsewhere, call its REST API with an access key.";

function namesRemoteFlag(arg: string): boolean {
  return arg === "--url" || arg === "--key" || arg.startsWith("--url=") || arg.startsWith("--key=");
}

/** The help for options that go with any command; dir.ts parses and applies them. */
const GLOBAL_OPTIONS = [
  {
    form: "--dir <path>",
    note: "The instance directory, instead of the current one (or set YAP_DIR; the flag wins). Not for create",
  },
];

export const COMMANDS: Entry[] = [
  {
    name: "init",
    group: "Instance",
    usage: [{ form: "init [--version v|branch] [--port n] [--no-install]" }],
    summary: "Scaffold here + install the server from GitHub",
    run: (argv, { dir }) => cmdInit(dir, argv),
  },
  {
    name: "create",
    group: "Instance",
    usage: [{ form: "create <dir> [--user n] [--version v|branch] [--port n]" }],
    summary: "mkdir + init + start + users create, in one go",
    takesDirectory: true,
    run: (argv) => cmdCreate(argv),
  },
  {
    name: "upgrade",
    group: "Instance",
    usage: [
      {
        form: "upgrade [version|branch] [--no-restart] [--skip-backup]",
        note:
          "Check the target against this instance's data, then reinstall the server " +
          "and restart if running; stops first if it can't start",
      },
      {
        form: "upgrade [version|branch] --check",
        note: "Only the check: install nothing, exit 1 if the target would refuse to start",
      },
    ],
    summary: "Move this instance to another server version",
    run: (argv, { dir }) => cmdUpgrade(dir, argv),
  },
  {
    name: "preflight",
    group: "Instance",
    usage: [{ form: "preflight" }],
    summary: "Check the server's pending migrations against this data (read-only; exit 1 if refused)",
    run: (argv, { dir }) => cmdPreflight(dir, argv),
  },
  {
    name: "backup",
    group: "Data",
    usage: [
      { form: "backup [--out <path>]", note: "Write a portable backup (to the sink, or a file)" },
      { form: "backup list", note: "List backups in the configured sink" },
    ],
    summary: "Back up this instance's data",
    run: (argv, { dir }) => cmdBackup(dir, argv),
  },
  {
    name: "restore",
    group: "Data",
    usage: [{ form: "restore <name|path> | --latest [--force]" }],
    summary: "Replace this instance's data from a backup (--force to overwrite)",
    run: (argv, { dir }) => cmdRestore(dir, argv),
  },
  {
    name: "serve",
    group: "Run",
    usage: [{ form: "[serve]" }],
    summary: "Serve in the foreground (Ctrl+C stops)",
    run: (_argv, { dir }) => cmdServe(dir),
  },
  {
    name: "start",
    group: "Run",
    usage: [{ form: "start" }],
    summary: "Start a detached background process (.yap/yap.pid)",
    run: (_argv, { dir }) => cmdStart(dir),
  },
  {
    name: "stop",
    group: "Run",
    usage: [{ form: "stop" }],
    summary: "Stop the background process",
    run: (_argv, { dir }) => cmdStop(dir),
  },
  {
    name: "status",
    group: "Run",
    usage: [{ form: "status" }],
    summary: "Show the server version, process and health",
    run: (_argv, { dir }) => cmdStatus(dir),
  },
  {
    name: "logs",
    group: "Run",
    usage: [{ form: "logs [-n N] [-f]" }],
    summary: "Show .yap/logs/yap.log",
    run: (argv, { dir }) => cmdLogs(dir, argv),
  },
  {
    name: "daemon",
    group: "Run",
    usage: [{ form: "daemon install|uninstall [--name n]" }],
    summary: "Generate a systemd/launchd unit for real supervision",
    run: (argv, { dir }) => cmdDaemon(dir, argv),
  },
  { name: "service", deprecated: { replacement: "daemon", removeAt: "1.0" } },
  {
    name: "driver",
    group: "Drivers",
    usage: [
      { form: "driver add <spec>", note: "Install a driver package (npm spec: name, git, tarball, local path)" },
      { form: "driver remove <name>", note: "Uninstall a driver" },
      { form: "driver list", note: "List installed drivers" },
    ],
    summary: "Manage this instance's driver packages",
    run: (argv, { dir }) => cmdDriver(dir, argv),
  },
  { name: "user", deprecated: { replacement: "users", subcommand: "create", removeAt: "1.0" } },
  {
    name: "users",
    group: "Manage",
    usage: Object.values(USERS_COMMANDS),
    summary: "Manage users, their access keys and connected apps",
    refuse: refuseSave,
    run: (argv, { target }) => cmdUsers(target, argv),
  },
  {
    name: "api",
    group: "Manage",
    usage: [{ form: "api <METHOD> </path> [body|-]" }],
    summary:
      "The sysadmin lane's raw passthrough: sends the sysadmin key from .env and prints the answer. " +
      "Content routes refuse that key; people reach their content over MCP or REST with their own key",
    run: (argv, { target }) => cmdApi(target, argv),
  },
  userLane("spaces"),
  userLane("bundles"),
  userLane("items"),
  userLane("keys"),
  userLane("connections"),
  {
    name: "version",
    aliases: ["--version", "-v"],
    usage: [{ form: "version" }],
    summary: "Print the CLI's version",
    run: () => {
      // Resolves from src/ (tsx) and dist/ (built) alike — both sit two
      // levels below the package root.
      const pkg = createRequire(import.meta.url)("../../package.json") as { version: string };
      console.log(pkg.version);
    },
  },
  {
    name: "help",
    aliases: ["--help", "-h"],
    usage: [{ form: "help [command]" }],
    summary: "Show this help, or one command's",
    run: ([name], { dir }) => console.log(name === undefined ? renderHelp() : renderCommandHelp(lookup(name), dir)),
  },
];

export function findCommand(name: string): Entry | undefined {
  return COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

function lookup(name: string): Entry {
  const entry = findCommand(name);
  if (!entry) throw new CliError(`unknown command ${JSON.stringify(name)} (see yap help)`);
  return entry;
}

/**
 * The command an entry runs: itself, or what a deprecated name stands for. A
 * removed entry runs nothing: its message is the whole answer.
 */
function resolveEntry(entry: Entry, dir: string = process.cwd()): Command {
  if (entry.removed) throw new CliError(entry.removed.message(dir));
  return entry.deprecated ? resolveEntry(lookup(entry.deprecated.replacement), dir) : entry;
}

/** Where the descriptions start in the general help. */
const COLUMN = 40;
const WIDTH = 108;

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** The name a deprecated entry stands under, and the one to type instead. */
function renamed(entry: DeprecatedCommand): { from: string; to: string } {
  const { replacement, subcommand } = entry.deprecated;
  const words = subcommand ? ` ${subcommand}` : "";
  return { from: entry.name + words, to: replacement + words };
}

/** The forms of the replacement that a deprecated entry still reaches. */
function reachableUsage(entry: Entry, command: Command): UsageLine[] {
  if (!entry.deprecated?.subcommand) return command.usage;
  const prefix = `${renamed(entry).to} `;
  return command.usage.filter((u) => u.form.startsWith(prefix));
}

/** `  form    description`, the description wrapped in its own column. */
function row(form: string, text: string): string[] {
  const head = `  ${form}`;
  if (!text) return [head];
  const [first = "", ...rest] = wrap(text, WIDTH - COLUMN);
  const indent = " ".repeat(COLUMN);
  // A form too long for the column pushes its description to the next line.
  const start = head.length + 2 > COLUMN ? [head, indent + first] : [head.padEnd(COLUMN) + first];
  return [...start, ...rest.map((l) => indent + l)];
}

/** A command's forms; one without a note of its own gets the summary, once. */
function rows(command: Command): string[] {
  return command.usage.flatMap((u, i) => row(u.form, u.note ?? (i === 0 ? command.summary : "")));
}

export function renderHelp(): string {
  const live = COMMANDS.filter((c): c is Command => !c.deprecated && !c.removed);
  const sections = Object.entries(GROUPS).map(([group, heading]) =>
    [heading, ...live.filter((c) => c.group === group).flatMap(rows)].join("\n"),
  );
  const deprecated = COMMANDS.flatMap((c) =>
    c.deprecated ? row(renamed(c).from, `Deprecated: use ${renamed(c).to} (removed at ${c.deprecated.removeAt})`) : [],
  );
  const removed = COMMANDS.filter((c) => c.removed).map((c) => c.name);
  const removedRow = row(
    removed.join(", "),
    "Removed: use MCP (/mcp) or REST (/v1) with a user's access key",
  );
  return [
    "Usage: yap <command>",
    "An instance is a directory; run yap inside it, or name it with a global option.",
    ...sections,
    [...live.filter((c) => !c.group).flatMap(rows), ...deprecated, ...removedRow].join("\n"),
    ["Global options:", ...GLOBAL_OPTIONS.flatMap((o) => row(o.form, o.note))].join("\n"),
    "`yap help <command>` or `yap <command> --help` shows one command.",
  ].join("\n\n");
}

export function renderCommandHelp(entry: Entry, dir?: string): string {
  const command = resolveEntry(entry, dir);
  const usage = reachableUsage(entry, command);
  const forms = usage.flatMap((u) => [
    `  yap ${u.form}`,
    ...(u.note ? wrap(u.note, WIDTH - 6).map((l) => `      ${l}`) : []),
  ]);
  const aliases = command.aliases ? [`Also: ${command.aliases.join(", ")}`] : [];
  const notice = entry.deprecated
    ? [`"yap ${renamed(entry).from}" is deprecated: use "yap ${renamed(entry).to}" (removed at ${entry.deprecated.removeAt}).`, ""]
    : [];
  // A narrowed alias shows one form, whose note already says what it does.
  const summary = entry.deprecated?.subcommand ? [] : ["", ...wrap(command.summary, WIDTH)];
  return [...notice, "Usage:", ...forms, ...summary, ...aliases].join("\n");
}

/**
 * Runs one invocation. --help or -h anywhere after the command prints its
 * help instead, before the command parses anything or hands its argv to the
 * installed server. A removed command or flag answers with its one line
 * first, help or not.
 */
export async function dispatch(argv: string[], context: Context): Promise<void> {
  if (argv.some(namesRemoteFlag)) throw new CliError(REMOTE_REMOVED);
  const [name = "serve", ...rest] = argv;
  const entry = lookup(name);
  const command = resolveEntry(entry, context.dir);
  command.refuse?.(rest);
  if (rest.some(isHelpFlag)) {
    console.log(renderCommandHelp(entry));
    return;
  }
  if (entry.deprecated) {
    const { subcommand, removeAt } = entry.deprecated;
    if (subcommand && rest[0] !== subcommand) {
      throw new CliError(`usage: yap ${reachableUsage(entry, command)[0]!.form}`);
    }
    const { from, to } = renamed(entry);
    console.error(`yap: "yap ${from}" is now "yap ${to}" (deprecated alias, removed at ${removeAt})`);
  }
  await command.run(rest, context);
}
