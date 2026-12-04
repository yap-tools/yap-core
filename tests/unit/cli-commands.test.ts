/**
 * The command table: general and per-command help are generated from it, and
 * asking for help never runs the command.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { COMMANDS, findCommand, renderCommandHelp, renderHelp } from "../../src/cli/commands.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yap-cli-commands-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function yap(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("YAP_")));
  try {
    const { stdout, stderr } = await run(TSX, [ENTRY, ...args], { cwd, env: env as NodeJS.ProcessEnv });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** An instance whose "installed server" records that it was run at all. */
function trappedInstance(): string {
  const dir = tempDir();
  const pkg = join(dir, "node_modules", "yap-core");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.1.0", type: "module" }));
  writeFileSync(
    join(pkg, "dist", "index.js"),
    'import { writeFileSync } from "node:fs";\nwriteFileSync("server-ran", process.argv.slice(2).join(" "));\n',
  );
  return dir;
}

const snapshot = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

describe("command table", () => {
  it("has unique names and aliases", () => {
    const names = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("points every deprecated entry at a live command", () => {
    for (const command of COMMANDS) {
      if (!command.deprecated) continue;
      const replacement = findCommand(command.deprecated.replacement);
      expect(replacement).toBeDefined();
      expect(replacement?.deprecated).toBeUndefined();
    }
  });

  it("lists every command in the general help", () => {
    const help = renderHelp();
    for (const command of COMMANDS) {
      expect(help).toMatch(new RegExp(`^  \\[?${command.name}\\b`, "m"));
    }
  });

  it("groups the general help in order and keeps every form and flag", () => {
    const help = renderHelp();
    const headings = ["Instance:", "Data:", "Run:", "Drivers (", "Manage (", "Remote ("];
    const positions = headings.map((h) => help.indexOf(`\n${h}`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    for (const text of [
      "init [--version v|branch] [--port n] [--no-install]",
      "create <dir> [--user n] [--version v|branch] [--port n]",
      "upgrade [version|branch] [--no-restart] [--skip-backup]",
      "upgrade [version|branch] --check",
      "preflight",
      "backup [--out <path>]",
      "backup list",
      "restore <name|path> | --latest",
      "--force",
      "[serve]",
      "start",
      "stop",
      "status",
      "logs [-n N] [-f]",
      "daemon install|uninstall [--name n]",
      "driver add <spec>",
      "driver remove <name>",
      "driver list",
      "user create <name> [--email <address>] [--save]",
      "api <METHOD> </path> [body|-] [--sysadmin]",
      "users list",
      "users delete <id>",
      "keys list",
      "keys create <name> [--role r]",
      "keys rotate <id>",
      "keys delete <id>",
      "spaces list",
      "spaces show <id>",
      "spaces create <name>",
      "spaces delete <id>",
      "bundles list <spaceId>",
      "bundles show <id>",
      "items query <bundleId> --type t [--filters json]",
      "[--sort p [--desc]] [--limit n]",
      "items get <bundleId> <ids>",
      "connections list",
      "connections revoke <id>",
      "--json",
      "--url <url> --key <accessKey>",
      "YAP_URL / YAP_KEY",
      ".yap/credentials.json",
      "version",
      "help [command]",
    ]) {
      expect(help).toContain(text);
    }
  });

  it("renders a command's own forms and summary", () => {
    const upgrade = renderCommandHelp(findCommand("upgrade")!);
    expect(upgrade).toContain("yap upgrade [version|branch] --check");
    expect(upgrade).toContain("Move this instance to another server version");
    expect(upgrade).not.toContain("backup list");
  });
});

describe("yap help", () => {
  it("prints the general help for help, --help and -h", async () => {
    const dir = tempDir();
    for (const arg of ["help", "--help", "-h"]) {
      const r = await yap([arg], dir);
      expect(r).toEqual({ code: 0, stdout: `${renderHelp()}\n`, stderr: "" });
    }
  });

  it("prints one command's help for `help upgrade`, `upgrade --help` and `upgrade -h`", async () => {
    const dir = trappedInstance();
    const before = snapshot(dir);
    const expected = `${renderCommandHelp(findCommand("upgrade")!)}\n`;
    for (const args of [["help", "upgrade"], ["upgrade", "--help"], ["upgrade", "main", "--check", "-h"]]) {
      expect(await yap(args, dir)).toEqual({ code: 0, stdout: expected, stderr: "" });
    }
    expect(snapshot(dir)).toEqual(before);
  });

  it("runs nothing and writes nothing when a command is asked for help", async () => {
    const dir = trappedInstance();
    const before = snapshot(dir);
    for (const args of [
      ["init", "--help"],
      ["create", "new-instance", "--help"],
      ["restore", "--latest", "--help"],
      ["backup", "-h"],
      ["driver", "add", "some-spec", "--help"],
      ["preflight", "--help"],
      ["serve", "--help"],
      ["daemon", "install", "-h"],
    ]) {
      const r = await yap(args, dir);
      expect({ args, code: r.code, stderr: r.stderr }).toEqual({ args, code: 0, stderr: "" });
      expect(r.stdout).toContain(`yap ${args[0] === "serve" ? "[serve]" : args[0]}`);
    }
    expect(snapshot(dir)).toEqual(before);
  });

  it("answers for a local command even when a remote target is named", async () => {
    const r = await yap(["upgrade", "--help", "--url", "https://yap.example"], tempDir());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("yap upgrade");
  });

  it("is not swallowed as the value of --url or --key", async () => {
    const dir = trappedInstance();
    const before = snapshot(dir);
    for (const flag of ["--key", "--url"]) {
      for (const help of ["--help", "-h"]) {
        const r = await yap(["restore", "--latest", flag, help], dir);
        expect(r).toEqual({ code: 0, stdout: `${renderCommandHelp(findCommand("restore")!)}\n`, stderr: "" });
      }
    }
    const trailing = await yap(["restore", "--latest", "--help", "--key"], dir);
    expect(trailing).toEqual({ code: 0, stdout: `${renderCommandHelp(findCommand("restore")!)}\n`, stderr: "" });
    expect(snapshot(dir)).toEqual(before);
  });

  it("describes the deprecated alias without running or warning", async () => {
    const dir = tempDir();
    const r = await yap(["service", "install", "--help"], dir);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("yap daemon install|uninstall");
    expect(r.stdout).toContain("deprecated");
    expect(snapshot(dir)).toEqual([]);
  });
});

describe("yap with an unknown command", () => {
  it("exits 1 with one stderr line and no help dump", async () => {
    const dir = tempDir();
    for (const args of [["nope"], ["nope", "--help"], ["help", "nope"]]) {
      expect(await yap(args, dir)).toEqual({
        code: 1,
        stdout: "",
        stderr: 'yap: unknown command "nope" (see yap help)\n',
      });
    }
  });
});
