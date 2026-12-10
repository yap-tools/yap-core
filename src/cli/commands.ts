/**
 * The `yap` command table. Dispatch and help both read it, so a command is
 * added, removed or deprecated here and nowhere else. Part of the
 * manager-only CLI package, so it stays dependency-free.
 */
import { existsSync } from "node:fs";

import { instanceBaseUrl, loadInstanceEnv } from "../instance/env.js";
import { usageError } from "../instance/errors.js";
import { envPath } from "../instance/layout.js";
import { displayVersion, ownBuildInfo, ownPackageRoot, readCliSource } from "../instance/version.js";
import { cmdBackup, cmdRestore } from "./backup.js";
import { cmdCheck } from "./check.js";
import { cmdDriver } from "./driver.js";
import { cmdLogs, cmdServe, cmdStart, cmdStatus, cmdStop } from "./lifecycle.js";
import { emit, jsonMode, print, refuseArgs, refuseJson } from "./output.js";
import { cmdPreflight } from "./preflight.js";
import { cmdRename } from "./rename.js";
import { cmdSelfUpdate } from "./self-update.js";
import { cmdApi, cmdUsers, refuseSave, USERS_COMMANDS } from "./resources.js";
import { cmdCreate, cmdDaemon, cmdInit, cmdUpgrade } from "./setup.js";
import { isHelpFlag, type Target } from "./target.js";
import type { UnitInstance } from "./unit.js";
import { noticeUpdates, startLookup } from "./update-notice.js";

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
  /** The instance's systemd unit and layout, when it was found by `--name` (cli/unit.ts). */
  unit?: UnitInstance;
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
  /** Only says something about the CLI: runs even when `--dir` / `YAP_DIR` names no usable directory. */
  anyDirectory?: true;
  /** Has a `--name` option of its own: a `--name` after the command word is the command's, not the global one. */
  ownsNameOption?: true;
  /** Refuses an instance named by the global `--name` / `YAP_NAME`, with this line. */
  notByName?: string;
  /** Throws for a removed flag, so it answers with one line: no help, no deprecation warning. */
  refuse?(argv: string[]): void;
  /**
   * Runs inside the instance's vendored server, which implements `--json`
   * itself; its help says the flag needs that server at this version or later.
   */
  delegated?: true;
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
  /** `ownRest`: a person has these on REST only, and the operator through `yap users`. */
  removed: { message(dir: string): string; ownRest?: true; messageUntil: "1.0" };
}

export type Entry = Command | DeprecatedCommand | RemovedCommand;

/**
 * The instance's base URL, or "" where its .env can't be read, so that a hint
 * never names a default port that isn't this instance's.
 */
function knownBaseUrl(dir: string): string {
  try {
    return existsSync(envPath(dir)) ? instanceBaseUrl(loadInstanceEnv(dir)) : "";
  } catch {
    return "";
  }
}

/**
 * The user lane's resource commands, removed: the CLI is the operator's tool.
 * A person's content is reached over MCP and REST with their own key. Their
 * keys and connected apps are on REST alone (`ownRoute`), and the operator
 * manages anyone's with `yap users`.
 */
function userLane(name: string, ownRoute?: string): RemovedCommand {
  return {
    name,
    removed: {
      message: (dir) => {
        const base = knownBaseUrl(dir);
        const instead = ownRoute
          ? `A user manages their own ${name} over REST (${base}${ownRoute}) with an access key; ` +
            `the operator manages anyone's with \`yap users ${name}\`.`
          : `Work with ${name} over MCP (${base}/mcp) or REST (${base}/v1) with a user's access key.`;
        return `\`yap ${name}\` was removed: the CLI is for operators. ${instead}`;
      },
      ownRest: ownRoute ? true : undefined,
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
  {
    form: "--name <name>",
    note:
      "The instance its systemd unit yap-<name>.service runs (or set YAP_NAME), from anywhere; Linux only. " +
      "Not together with a directory, nor for init, create, rename, serve or daemon",
  },
  {
    form: "--json",
    note:
      "Print the result as one JSON document on stdout; progress goes to stderr, and a failure prints " +
      '{"error":{"code","message"}} on stderr. Not for serve or logs -f. Exit codes: 0 ok, 1 failed, 2 usage',
  },
];

/** The extra help line for a command that runs inside the vendored server. */
const DELEGATED_JSON_NOTE =
  "--json needs this instance's server on this version of yap or later (`yap upgrade`).";

export const COMMANDS: Entry[] = [
  {
    name: "init",
    group: "Instance",
    usage: [
      {
        form: "init [--name n] [--version v|branch] [--no-install] [--yes] [choices]",
        note:
          "Scaffold here, install the server from GitHub and `yap check` it. In a terminal, asks for the instance's " +
          "name (default: the folder's) and each choice not given (Enter keeps the default); --yes or --json never asks",
      },
      {
        form: "init --db sqlite|postgres --storage fs|s3",
        note:
          "Choices, also --s3-bucket, --s3-region, --s3-endpoint, --s3-access-key-id, --s3-path-style, --port, " +
          "--base-url. Secrets are never flags: YAP_DATABASE_URL and YAP_S3_SECRET_ACCESS_KEY, or a hidden question",
      },
    ],
    summary: "Scaffold here + install the server from GitHub",
    ownsNameOption: true,
    notByName: "yap init makes a new instance here and takes no global --name (YAP_NAME): `yap init --name <name>` names it",
    run: (argv, { dir }) => cmdInit(dir, argv),
  },
  {
    name: "create",
    group: "Instance",
    usage: [{ form: "create <dir> [--name n] [--user n] [init's flags]" }],
    summary: "mkdir + init + start + users create, in one go (asks for the first user's name too; default admin)",
    takesDirectory: true,
    ownsNameOption: true,
    notByName: "yap create takes its directory as an argument and no global --name: `yap create <dir> --name <name>` names it",
    run: (argv) => cmdCreate(argv),
  },
  {
    name: "upgrade",
    group: "Instance",
    usage: [
      {
        form: "upgrade [version|branch] [--no-restart] [--skip-backup] [--yes]",
        note:
          "Check the target against this instance's data, then reinstall the server " +
          "and restart if running; stops first if it can't start. Names an instance that has no name " +
          "first (asks in a terminal; --yes or --json takes the folder's; with --name, the unit's)",
      },
      {
        form: "upgrade [version|branch] --all",
        note:
          "With --name: backs up in the instance folder, installs into the code folder its unit runs and restarts " +
          "the unit. It stops if other yap-*.service units run that code; --all upgrades them all together",
      },
      {
        form: "upgrade [version|branch] --check",
        note: "Only the check: install nothing, exit 1 if the target would refuse to start",
      },
    ],
    summary: "Move this instance to another server version",
    run: (argv, { dir, unit }) => cmdUpgrade(dir, argv, { unit }),
  },
  {
    name: "rename",
    group: "Instance",
    usage: [{ form: "rename <new-name>" }],
    summary:
      "Change the instance's name (a-z, 0-9, -; up to 40), moving its systemd/launchd service " +
      "to the new name and restarting it if it ran",
    notByName: "yap rename works on the instance folder: run it there (or with --dir), not with --name",
    run: (argv, { dir }) => cmdRename(dir, argv),
  },
  {
    name: "preflight",
    delegated: true,
    group: "Instance",
    usage: [{ form: "preflight" }],
    summary: "Check the server's pending migrations against this data (read-only; exit 1 if refused)",
    run: (argv, { dir, unit }) => cmdPreflight(dir, argv, unit),
  },
  {
    name: "check",
    delegated: true,
    group: "Instance",
    usage: [{ form: "check" }],
    summary:
      "Check that the configured database and file storage answer (writes and deletes one probe file; exit 1 if either fails)",
    run: (argv, { dir, unit }) => cmdCheck(dir, argv, unit),
  },
  {
    name: "backup",
    delegated: true,
    group: "Data",
    usage: [
      { form: "backup [--out <path>]", note: "Write a portable backup (to the sink, or a file)" },
      { form: "backup list", note: "List backups in the configured sink" },
    ],
    summary: "Back up this instance's data",
    run: (argv, { dir, unit }) => cmdBackup(dir, argv, unit),
  },
  {
    name: "restore",
    delegated: true,
    group: "Data",
    usage: [{ form: "restore <name|path> | --latest [--force]" }],
    summary: "Replace this instance's data from a backup (--force to overwrite)",
    run: (argv, { dir, unit }) => cmdRestore(dir, argv, unit),
  },
  {
    name: "serve",
    group: "Run",
    usage: [{ form: "[serve]" }],
    summary: "Serve in the foreground (Ctrl+C stops)",
    notByName: "yap serve does not take --name: systemd runs the server (`yap --name <name> start`)",
    run: (argv, { dir }) => {
      refuseJson("serve");
      refuseArgs("serve", argv);
      return cmdServe(dir);
    },
  },
  {
    name: "start",
    group: "Run",
    usage: [{ form: "start" }],
    summary: "Start a detached background process (.yap/yap.pid); with --name, systemctl start the unit",
    run: (argv, { dir, unit }) => {
      refuseArgs("start", argv);
      return cmdStart(dir, unit);
    },
  },
  {
    name: "stop",
    group: "Run",
    usage: [{ form: "stop" }],
    summary: "Stop the background process; with --name, systemctl stop the unit",
    run: (argv, { dir, unit }) => {
      refuseArgs("stop", argv);
      return cmdStop(dir, unit);
    },
  },
  {
    name: "status",
    group: "Run",
    usage: [{ form: "status" }],
    summary: "Show the instance's name, server version, process and health",
    run: (argv, { dir, unit }) => {
      refuseArgs("status", argv);
      return cmdStatus(dir, unit);
    },
  },
  {
    name: "logs",
    group: "Run",
    usage: [{ form: "logs [-n N] [-f]" }],
    summary: "Show .yap/logs/yap.log; with --name, the unit's journal (journalctl)",
    run: (argv, { dir, unit }) => cmdLogs(dir, argv, unit),
  },
  {
    name: "daemon",
    group: "Run",
    usage: [
      {
        form: "daemon install|uninstall [--name n] [--yes]",
        note:
          "Generate a systemd/launchd unit for real supervision, named after the instance (yap-<name>.service, " +
          "tools.yap.<name>). Names an instance that has none first (--name, else asks; --yes or --json takes the folder's)",
      },
    ],
    summary: "Generate a systemd/launchd unit for real supervision",
    ownsNameOption: true,
    notByName: "yap daemon takes no global --name (YAP_NAME): run it in the instance folder (or with --dir)",
    run: (argv, { dir }) => cmdDaemon(dir, argv),
  },
  { name: "service", deprecated: { replacement: "daemon", removeAt: "1.0" } },
  {
    name: "driver",
    delegated: true,
    group: "Drivers",
    usage: [
      { form: "driver add <spec>", note: "Install a driver package (npm spec: name, git, tarball, local path)" },
      { form: "driver remove <name>", note: "Uninstall a driver" },
      { form: "driver list", note: "List installed drivers" },
    ],
    summary: "Manage this instance's driver packages",
    run: (argv, { dir, unit }) => cmdDriver(dir, argv, unit),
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
  userLane("keys", "/v1/keys"),
  userLane("connections", "/v1/oauth/grants"),
  {
    name: "self-update",
    anyDirectory: true,
    usage: [
      {
        form: "self-update",
        note:
          "Install the newest yap for what it tracks (the latest release, a pinned release, or the edge build of main) " +
          "into the npm prefix it is installed in. Needs to write there: otherwise says to run it with sudo",
      },
      { form: "self-update --edge | --ref main", note: "Track main: the edge build CI publishes on every push to main" },
      { form: "self-update --release", note: "Track the latest release again" },
      { form: "self-update --version vX.Y.Z", note: "Pin that release" },
    ],
    summary: "Update the yap command itself",
    run: (argv) => cmdSelfUpdate(argv),
  },
  {
    name: "version",
    aliases: ["--version", "-v"],
    anyDirectory: true,
    usage: [
      {
        form: "version",
        note:
          "Print the CLI's version, and say when a newer yap is published for what it tracks, or when this " +
          "folder's instance runs a newer server (YAP_NO_UPDATE_NOTICE=1: never)",
      },
    ],
    summary: "Print the CLI's version",
    run: async (argv, { dir }) => {
      refuseArgs("version", argv);
      const build = ownBuildInfo();
      const lookup = startLookup();
      print(displayVersion(build));
      await noticeUpdates({ serverDir: dir, lookup });
      emit({ ...build, source: readCliSource(ownPackageRoot()) });
    },
  },
  {
    name: "help",
    aliases: ["--help", "-h"],
    anyDirectory: true,
    usage: [{ form: "help [command]" }],
    summary: "Show this help, or one command's",
    run: ([name], { dir }) => showHelp(name === undefined ? undefined : lookup(name), dir),
  },
];

export function findCommand(name: string): Entry | undefined {
  return COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
}

function lookup(name: string): Entry {
  const entry = findCommand(name);
  if (!entry) throw usageError(`unknown command ${JSON.stringify(name)} (see yap help)`);
  return entry;
}

/**
 * The command an entry runs: itself, or what a deprecated name stands for. A
 * removed entry runs nothing: its message is the whole answer.
 */
function resolveEntry(entry: Entry, dir: string = process.cwd()): Command {
  if (entry.removed) throw usageError(entry.removed.message(dir));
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

/** What running a deprecated name warns with, and what its help opens with. */
function deprecationLine(entry: DeprecatedCommand): string {
  const { from, to } = renamed(entry);
  return `yap: "yap ${from}" is now "yap ${to}" (deprecated alias, removed at ${entry.deprecated.removeAt})`;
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
  const removed = COMMANDS.filter((c): c is RemovedCommand => c.removed !== undefined);
  const removedNames = (ownRest: boolean) =>
    removed.filter((c) => Boolean(c.removed.ownRest) === ownRest).map((c) => c.name).join(", ");
  const removedRows = [
    ...row(removedNames(false), "Removed: use MCP (/mcp) or REST (/v1) with a user's access key"),
    ...row(
      removedNames(true),
      "Removed: use `yap users keys` / `yap users connections`; a user manages their own over REST",
    ),
  ];
  return [
    "Usage: yap <command>",
    "An instance is a directory; run yap inside it, or name it with a global option.",
    ...sections,
    [...live.filter((c) => !c.group).flatMap(rows), ...deprecated, ...removedRows].join("\n"),
    ["Global options:", ...GLOBAL_OPTIONS.flatMap((o) => row(o.form, o.note))].join("\n"),
    "`yap help <command>` or `yap <command> --help` shows one command.",
  ].join("\n\n");
}

/** One command as data, for `help --json`. */
export interface CommandData {
  name: string;
  group: Group | null;
  usage: UsageLine[];
  summary: string;
}

function commandData(command: Command, usage: UsageLine[] = command.usage): CommandData {
  return { name: command.name, group: command.group ?? null, usage, summary: command.summary };
}

/** The live commands as data, in the order the general help lists them. */
export function helpData(): CommandData[] {
  const live = COMMANDS.filter((c): c is Command => !c.deprecated && !c.removed);
  const order = [...Object.keys(GROUPS), undefined];
  return order.flatMap((group) => live.filter((c) => c.group === group).map((c) => commandData(c)));
}

/**
 * The general help, or one command's. As JSON it is the same table as data:
 * every live command, or the one asked about (what a deprecated name still
 * reaches), in an array either way.
 */
function showHelp(entry: Entry | undefined, dir?: string): void {
  if (!jsonMode()) {
    console.log(entry ? renderCommandHelp(entry, dir) : renderHelp());
    return;
  }
  if (!entry) return emit(helpData());
  const command = resolveEntry(entry, dir);
  emit([commandData(command, reachableUsage(entry, command))]);
}

export function renderCommandHelp(entry: Entry, dir?: string): string {
  const command = resolveEntry(entry, dir);
  const usage = reachableUsage(entry, command);
  const forms = usage.flatMap((u) => [
    `  yap ${u.form}`,
    ...(u.note ? wrap(u.note, WIDTH - 6).map((l) => `      ${l}`) : []),
  ]);
  const aliases = command.aliases ? [`Also: ${command.aliases.join(", ")}`] : [];
  const delegated = command.delegated ? ["", ...wrap(DELEGATED_JSON_NOTE, WIDTH)] : [];
  const notice = entry.deprecated ? [deprecationLine(entry), ""] : [];
  // A narrowed alias shows one form, whose note already says what it does.
  const summary = entry.deprecated?.subcommand ? [] : ["", ...wrap(command.summary, WIDTH)];
  return [...notice, "Usage:", ...forms, ...summary, ...aliases, ...delegated].join("\n");
}

/**
 * Runs one invocation. --help or -h anywhere after the command prints its
 * help instead, before the command parses anything or hands its argv to the
 * installed server. A removed command or flag answers with its one line
 * first, help or not.
 */
export async function dispatch(argv: string[], context: Context): Promise<void> {
  if (argv.some(namesRemoteFlag)) throw usageError(REMOTE_REMOVED);
  const [name = "serve", ...rest] = argv;
  const entry = lookup(name);
  const command = resolveEntry(entry, context.dir);
  command.refuse?.(rest);
  if (rest.some(isHelpFlag)) {
    showHelp(entry, context.dir);
    return;
  }
  if (entry.deprecated) {
    const { subcommand } = entry.deprecated;
    if (subcommand && rest[0] !== subcommand) {
      throw usageError(`usage: yap ${reachableUsage(entry, command)[0]!.form}`);
    }
    console.error(deprecationLine(entry));
  }
  await command.run(rest, context);
}
