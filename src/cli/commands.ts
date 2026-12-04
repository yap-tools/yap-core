/**
 * The `yap` command table. Dispatch and help both read it, so a command is
 * added, removed or deprecated here and nowhere else. Part of the
 * manager-only CLI package, so it stays dependency-free.
 */
import { createRequire } from "node:module";

import { CliError } from "../instance/errors.js";
import { cmdBackup, cmdRestore } from "./backup.js";
import { cmdDriver } from "./driver.js";
import { cmdLogs, cmdServe, cmdStart, cmdStatus, cmdStop } from "./lifecycle.js";
import { cmdPreflight } from "./preflight.js";
import { cmdApi, cmdResource, cmdUserCreate } from "./resources.js";
import { cmdCreate, cmdDaemon, cmdInit, cmdUpgrade } from "./setup.js";
import { assertLocal, isHelpFlag, type Target } from "./target.js";

/** The help sections, in the order they print. */
const GROUPS = {
  Instance: "Instance:",
  Data: "Data:",
  Run: "Run:",
  Drivers: "Drivers (service backends installed into this instance):",
  Manage: "Manage (over the instance API, authenticated via .yap/credentials.json):",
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
  /** Unset for `version` and `help`, which print after the sections. */
  group?: Group;
  usage: UsageLine[];
  summary: string;
  /** Manages the instance directory, so it refuses a remote target. */
  local: boolean;
  run(argv: string[], context: Context): unknown;
}

/** An old name: warns on stderr, then runs its replacement. */
export interface DeprecatedCommand extends Named {
  deprecated: { replacement: string; removeAt: "1.0" };
}

export type Entry = Command | DeprecatedCommand;

const USER_CREATE = "user create <name> [--email <address>] [--save]";

/** The `list`, `show`, … commands: fixed mappings onto the REST surface. */
function resource(name: string, summary: string, usage: UsageLine[]): Command {
  return {
    name,
    group: "Manage",
    usage,
    summary,
    local: false,
    run: (argv, { target }) => cmdResource(target, name, argv),
  };
}

export const COMMANDS: Entry[] = [
  {
    name: "init",
    group: "Instance",
    usage: [{ form: "init [--version v|branch] [--port n] [--no-install]" }],
    summary: "Scaffold here + install the server from GitHub",
    local: true,
    run: (argv, { dir }) => cmdInit(dir, argv),
  },
  {
    name: "create",
    group: "Instance",
    usage: [{ form: "create <dir> [--user n] [--version v|branch] [--port n]" }],
    summary: "mkdir + init + start + user create, in one go",
    local: true,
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
    local: true,
    run: (argv, { dir }) => cmdUpgrade(dir, argv),
  },
  {
    name: "preflight",
    group: "Instance",
    usage: [{ form: "preflight" }],
    summary: "Check the server's pending migrations against this data (read-only; exit 1 if refused)",
    local: true,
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
    local: true,
    run: (argv, { dir }) => cmdBackup(dir, argv),
  },
  {
    name: "restore",
    group: "Data",
    usage: [{ form: "restore <name|path> | --latest [--force]" }],
    summary: "Replace this instance's data from a backup (--force to overwrite)",
    local: true,
    run: (argv, { dir }) => cmdRestore(dir, argv),
  },
  {
    name: "serve",
    group: "Run",
    usage: [{ form: "[serve]" }],
    summary: "Serve in the foreground (Ctrl+C stops)",
    local: true,
    run: (_argv, { dir }) => cmdServe(dir),
  },
  {
    name: "start",
    group: "Run",
    usage: [{ form: "start" }],
    summary: "Start a detached background process (.yap/yap.pid)",
    local: true,
    run: (_argv, { dir }) => cmdStart(dir),
  },
  {
    name: "stop",
    group: "Run",
    usage: [{ form: "stop" }],
    summary: "Stop the background process",
    local: true,
    run: (_argv, { dir }) => cmdStop(dir),
  },
  {
    name: "status",
    group: "Run",
    usage: [{ form: "status" }],
    summary: "Show the server version, process and health",
    local: true,
    run: (_argv, { dir }) => cmdStatus(dir),
  },
  {
    name: "logs",
    group: "Run",
    usage: [{ form: "logs [-n N] [-f]" }],
    summary: "Show .yap/logs/yap.log",
    local: true,
    run: (argv, { dir }) => cmdLogs(dir, argv),
  },
  {
    name: "daemon",
    group: "Run",
    usage: [{ form: "daemon install|uninstall [--name n]" }],
    summary: "Generate a systemd/launchd unit for real supervision",
    local: true,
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
    local: true,
    run: (argv, { dir }) => cmdDriver(dir, argv),
  },
  {
    name: "user",
    group: "Manage",
    usage: [{ form: USER_CREATE }],
    summary:
      "Create a user (sysadmin lane); prints the key once. --save also keeps it as the CLI " +
      "credential (.yap/credentials.json, never overwriting an existing one)",
    local: false,
    run: (argv, { target, dir }) => {
      if (argv[0] !== "create") throw new CliError(`usage: yap ${USER_CREATE}`);
      return cmdUserCreate(target, dir, argv.slice(1));
    },
  },
  {
    name: "api",
    group: "Manage",
    usage: [{ form: "api <METHOD> </path> [body|-] [--sysadmin]" }],
    summary: "Raw API passthrough — the full /v1 surface",
    local: false,
    run: (argv, { target }) => cmdApi(target, argv),
  },
  resource("users", "List and delete users (sysadmin lane)", [
    { form: "users list [--json]" },
    { form: "users delete <id>" },
  ]),
  resource("keys", "Manage your access keys", [
    { form: "keys list [--json]" },
    { form: "keys create <name> [--role r]" },
    { form: "keys rotate <id>" },
    { form: "keys delete <id>" },
  ]),
  resource("spaces", "Manage spaces", [
    { form: "spaces list [--json]" },
    { form: "spaces show <id>" },
    { form: "spaces create <name> [--description d]" },
    { form: "spaces delete <id>" },
  ]),
  resource("bundles", "Browse bundles", [{ form: "bundles list <spaceId> [--json]" }, { form: "bundles show <id>" }]),
  resource("items", "Read items", [
    { form: "items query <bundleId> --type t [--filters json] [--sort p [--desc]] [--limit n]" },
    { form: "items get <bundleId> <ids>" },
  ]),
  resource("connections", "List and revoke connected OAuth apps", [
    { form: "connections list [--json]" },
    { form: "connections revoke <id>" },
  ]),
  {
    name: "version",
    aliases: ["--version", "-v"],
    usage: [{ form: "version" }],
    summary: "Print the CLI's version",
    local: false,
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
    local: false,
    run: ([name]) => console.log(name === undefined ? renderHelp() : renderCommandHelp(lookup(name))),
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

/** The command an entry runs: itself, or what a deprecated name stands for. */
function resolveEntry(entry: Entry): Command {
  return entry.deprecated ? resolveEntry(lookup(entry.deprecated.replacement)) : entry;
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
  const live = COMMANDS.filter((c): c is Command => !c.deprecated);
  const sections = Object.entries(GROUPS).map(([group, heading]) =>
    [heading, ...live.filter((c) => c.group === group).flatMap(rows)].join("\n"),
  );
  const deprecated = COMMANDS.flatMap((c) =>
    c.deprecated
      ? row(c.name, `Deprecated: use ${c.deprecated.replacement} (removed at ${c.deprecated.removeAt})`)
      : [],
  );
  return [
    "Usage: yap <command>",
    "An instance is a directory; run yap inside it.",
    ...sections,
    [
      "Remote (manage commands only; sysadmin and lifecycle stay on the instance host):",
      ...row("--url <url> --key <accessKey>", "Target a remote instance — or set YAP_URL / YAP_KEY"),
    ].join("\n"),
    [...live.filter((c) => !c.group).flatMap(rows), ...deprecated].join("\n"),
    "`yap help <command>` or `yap <command> --help` shows one command.",
  ].join("\n\n");
}

export function renderCommandHelp(entry: Entry): string {
  const command = resolveEntry(entry);
  const forms = command.usage.flatMap((u) => [
    `  yap ${u.form}`,
    ...(u.note ? wrap(u.note, WIDTH - 6).map((l) => `      ${l}`) : []),
  ]);
  const aliases = command.aliases ? [`Also: ${command.aliases.join(", ")}`] : [];
  const notice = entry.deprecated
    ? [`"yap ${entry.name}" is deprecated: use "yap ${command.name}" (removed at ${entry.deprecated.removeAt}).`, ""]
    : [];
  return [...notice, "Usage:", ...forms, "", ...wrap(command.summary, WIDTH), ...aliases].join("\n");
}

/**
 * Runs one invocation. `argv` has the global --url/--key already stripped.
 * --help or -h anywhere after the command prints its help instead, before the
 * command parses anything or hands its argv to the installed server.
 */
export async function dispatch(argv: string[], context: Context): Promise<void> {
  const [name = "serve", ...rest] = argv;
  const entry = lookup(name);
  if (rest.some(isHelpFlag)) {
    console.log(renderCommandHelp(entry));
    return;
  }
  const command = resolveEntry(entry);
  if (command.local) assertLocal(context.target, name);
  if (entry.deprecated) {
    console.error(
      `yap: "yap ${entry.name}" is now "yap ${command.name}" ` +
        `(deprecated alias, removed at ${entry.deprecated.removeAt})`,
    );
  }
  await command.run(rest, context);
}
