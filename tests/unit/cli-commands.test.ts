/**
 * The command table: general and per-command help are generated from it, and
 * asking for help never runs the command.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

async function yap(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith("YAP_") || k === "YAP_NO_UPDATE_NOTICE"))),
    ...extraEnv,
  };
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
      if (command.removed) continue;
      expect(help).toMatch(new RegExp(`^  \\[?${command.name}\\b`, "m"));
    }
    expect(help).toMatch(/\n  spaces, bundles, items +Removed: use MCP \(\/mcp\) or REST \(\/v1\) with a user's access key\n/);
    expect(help).toMatch(/\n  keys, connections +Removed: use `yap users keys` \/ `yap users connections`;/);
  });

  it("groups the general help in order and keeps every form and flag", () => {
    const help = renderHelp();
    const headings = ["Instance:", "Data:", "Run:", "Drivers (", "Manage ("];
    const positions = headings.map((h) => help.indexOf(`\n${h}`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);

    for (const text of [
      "init [--name n] [--version v|branch] [--no-install] [--yes] [choices]",
      "init --db sqlite|postgres --storage fs|s3",
      "--s3-access-key-id",
      "YAP_S3_SECRET_ACCESS_KEY",
      "create <dir> [--name n] [--user n] [init's flags]",
      "check",
      "upgrade [version|branch] [--no-restart] [--skip-backup] [--yes]",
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
      "daemon install|uninstall [--name n] [--yes]",
      "rename <new-name>",
      "driver add <spec>",
      "driver remove <name>",
      "driver list",
      "users create <name> [--email <a>] [--external-id <x>] [--provider-login-only] [--deny <cap,cap>]",
      "api <METHOD> </path> [body|-]",
      "users list [--external-id <x>]",
      "--json",
      "users show <id>",
      "users update <id> [--email <a> | --clear-email] [--deny <cap,cap> | --clear-deny]",
      "users delete <id> --yes",
      "users keys list <id>",
      "users keys issue <id> <name> [--role reader|writer|editor|manager]",
      "users keys revoke <id> <keyId>",
      "users connections list <id>",
      "users connections revoke <id> <grantId>",
      "  user create",
      "Deprecated: use users create (removed at 1.0)",
      "with the sysadmin key from .env",
      "version",
      "help [command]",
    ]) {
      expect(help).toContain(text);
    }
    for (const gone of ["--save", "--sysadmin", "--url", "YAP_KEY", "credentials.json", "Remote"]) {
      expect(help).not.toContain(gone);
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

  it("describes the deprecated alias without running or warning", async () => {
    const dir = tempDir();
    const r = await yap(["service", "install", "--help"], dir);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("yap daemon install|uninstall");
    expect(r.stdout).toContain("deprecated");
    expect(snapshot(dir)).toEqual([]);
  });

  it("prints the same deprecation line for yap service as running it does", async () => {
    const dir = tempDir();
    const line = 'yap: "yap service" is now "yap daemon" (deprecated alias, removed at 1.0)';
    expect((await yap(["service"], dir)).stderr.split("\n")[0]).toBe(line);
    for (const args of [["service", "--help"], ["help", "service"]]) {
      expect((await yap(args, dir)).stdout.split("\n")[0]).toBe(line);
    }
  });
});

describe("yap with an unknown command", () => {
  it("exits 2 (usage) with one stderr line and no help dump", async () => {
    const dir = tempDir();
    for (const args of [["nope"], ["nope", "--help"], ["help", "nope"]]) {
      expect(await yap(args, dir)).toEqual({
        code: 2,
        stdout: "",
        stderr: 'yap: unknown command "nope" (see yap help)\n',
      });
    }
  });
});

/** A stand-in instance API that records every request it gets. */
async function recordingServer(): Promise<{ url: string; port: number; seen: Array<{ method?: string; url?: string; auth?: string }>; close(): Promise<void> }> {
  const seen: Array<{ method?: string; url?: string; auth?: string }> = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    seen,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** An instance directory whose API is the given server. */
function instanceFor(baseUrl: string): string {
  const dir = tempDir();
  writeFileSync(join(dir, ".env"), `YAP_BASE_URL=${baseUrl}\nYAP_SYSADMIN_KEY=yap_sys_test\n`);
  return dir;
}

/** Content is on MCP and REST; a user's keys and connected apps are on REST only. */
function removalLine(name: string, base: string): string {
  const route = { keys: "/v1/keys", connections: "/v1/oauth/grants" }[name];
  const head = `\`yap ${name}\` was removed: the CLI is for operators. `;
  return route
    ? `${head}A user manages their own ${name} over REST (${base}${route}) with an access key; ` +
        `the operator manages anyone's with \`yap users ${name}\`.`
    : `${head}Work with ${name} over MCP (${base}/mcp) or REST (${base}/v1) with a user's access key.`;
}

describe("removed commands and flags", () => {
  it("answer with one line and exit 2 (usage), without a request", async () => {
    const api = await recordingServer();
    try {
      const dir = instanceFor(api.url);
      for (const name of ["spaces", "bundles", "items", "keys", "connections"]) {
        const message = removalLine(name, api.url);
        for (const args of [[name], [name, "list"], [name, "--help"], ["help", name]]) {
          expect(await yap(args, dir)).toEqual({ code: 2, stdout: "", stderr: `yap: ${message}\n` });
        }
        expect(await yap([name, "list", "--json"], dir)).toEqual({
          code: 2,
          stdout: "",
          stderr: `${JSON.stringify({ error: { code: "usage", message } })}\n`,
        });
      }
      expect(api.seen).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it("leave the base URL out outside an instance directory", async () => {
    for (const name of ["keys", "connections"]) {
      expect((await yap([name], tempDir())).stderr).toBe(`yap: ${removalLine(name, "")}\n`);
    }
    expect(await yap(["spaces", "list"], tempDir())).toEqual({
      code: 2,
      stdout: "",
      stderr:
        "yap: `yap spaces` was removed: the CLI is for operators. Work with spaces over " +
        "MCP (/mcp) or REST (/v1) with a user's access key.\n",
    });
  });

  it("refuse --url and --key anywhere", async () => {
    const api = await recordingServer();
    try {
      const dir = instanceFor(api.url);
      for (const args of [
        ["--url", api.url, "users", "list"],
        ["users", "list", "--key", "yk_x"],
        ["--url=https://yap.example", "status"],
        ["api", "GET", "/v1/users", "--key=yk_x"],
        ["upgrade", "--help", "--url", "https://yap.example"],
      ]) {
        expect(await yap(args, dir)).toEqual({
          code: 2,
          stdout: "",
          stderr:
            "yap: remote mode was removed: run yap on the instance host. " +
            "To reach an instance from elsewhere, call its REST API with an access key.\n",
        });
      }
      expect(api.seen).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it("refuse user create --save without creating a user", async () => {
    const api = await recordingServer();
    try {
      for (const args of [["user", "create", "ada"], ["users", "create", "ada"], ["users", "create", "--help"]]) {
        expect(await yap([...args, "--save"], instanceFor(api.url))).toEqual({
          code: 2,
          stdout: "",
          stderr:
            "yap: --save was removed: the CLI no longer acts as a user. " +
            "Give the printed key to the person's MCP or REST client.\n",
        });
      }
      expect(api.seen).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it("ignore YAP_URL and YAP_KEY", async () => {
    const api = await recordingServer();
    try {
      const r = await yap(["api", "GET", "/v1/users"], instanceFor(api.url), {
        YAP_URL: "http://127.0.0.1:1",
        YAP_KEY: "yk_env",
      });
      expect(r).toMatchObject({ code: 0, stderr: "" });
      expect(api.seen).toEqual([{ method: "GET", url: "/v1/users", auth: "Bearer yap_sys_test" }]);
    } finally {
      await api.close();
    }
  });
});

describe("yap api", () => {
  it("sends the sysadmin key, with or without the no-op --sysadmin", async () => {
    const api = await recordingServer();
    try {
      const dir = instanceFor(api.url);
      const plain = await yap(["api", "GET", "/v1/users"], dir);
      expect(plain).toEqual({ code: 0, stdout: `${JSON.stringify({ ok: true }, null, 2)}\n`, stderr: "" });
      const flagged = await yap(["api", "--sysadmin", "post", "/v1/users", '{"name":"ada"}'], dir);
      expect(flagged.code).toBe(0);
      expect(flagged.stderr).toBe(
        "yap: --sysadmin is no longer needed: yap api always sends the sysadmin key (ignored, removed at 1.0)\n",
      );
      expect(api.seen).toEqual([
        { method: "GET", url: "/v1/users", auth: "Bearer yap_sys_test" },
        { method: "POST", url: "/v1/users", auth: "Bearer yap_sys_test" },
      ]);
    } finally {
      await api.close();
    }
  });
});

describe("yap user create, the deprecated alias", () => {
  const WARNING = 'yap: "yap user create" is now "yap users create" (deprecated alias, removed at 1.0)\n';

  it("warns in one stderr line, then runs users create", async () => {
    const api = await recordingServer();
    try {
      const dir = instanceFor(api.url);
      // The stand-in's answer names no user, so the command fails after its request.
      const r = await yap(["user", "create", "ada"], dir);
      expect(r.stderr.startsWith(WARNING)).toBe(true);
      expect(api.seen).toEqual([{ method: "POST", url: "/v1/users", auth: "Bearer yap_sys_test" }]);
    } finally {
      await api.close();
    }
  });

  it("stands for create only", async () => {
    const api = await recordingServer();
    try {
      const dir = instanceFor(api.url);
      for (const args of [["user"], ["user", "list"], ["user", "delete", "u1", "--yes"]]) {
        const r = await yap(args, dir);
        expect({ args, code: r.code }).toEqual({ args, code: 2 });
        expect(r.stderr).toMatch(/^yap: usage: yap users create <name> .*\n$/);
      }
      expect(api.seen).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it("shows only the create form as its help", () => {
    const help = renderCommandHelp(findCommand("user")!);
    expect(help).toContain('"yap user create" is now "yap users create" (deprecated alias, removed at 1.0)');
    expect(help).toContain("yap users create <name>");
    expect(help).not.toContain("users delete");
  });
});

describe("yap status", () => {
  const NOTE =
    "note: .yap/credentials.json holds a user access key the CLI no longer uses. " +
    "Delete it, and revoke the key if nothing else uses it.";

  it("notes a leftover credential file, and never deletes it", async () => {
    const api = await recordingServer();
    try {
      const dir = instanceFor(api.url);
      const without = await yap(["status"], dir);
      expect(without.code).toBe(0);
      expect(without.stdout).not.toContain("credentials.json");

      mkdirSync(join(dir, ".yap"));
      writeFileSync(join(dir, ".yap", "credentials.json"), '{"accessKey":"yk_old"}\n');
      const withFile = await yap(["status"], dir);
      expect(withFile.code).toBe(0);
      expect(withFile.stdout.trimEnd().split("\n").at(-1)).toBe(NOTE);
      expect(existsSync(join(dir, ".yap", "credentials.json"))).toBe(true);
    } finally {
      await api.close();
    }
  });
});

describe("yap status server line", () => {
  /** An instance whose installed server records `info` as its build, tracking `ref` when given. */
  function installed(info: object, ref?: string, lockedSha?: string): string {
    const dir = tempDir();
    const pkg = join(dir, "node_modules", "yap-core");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.9.0" }));
    writeFileSync(join(pkg, "dist", "build-info.json"), JSON.stringify(info));
    if (ref) {
      mkdirSync(join(dir, ".yap"));
      writeFileSync(join(dir, ".yap", "source.json"), JSON.stringify({ ref }));
    }
    if (lockedSha) {
      const resolved = `git+ssh://git@example.com/yap-core.git#${lockedSha}`;
      writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/yap-core": { resolved } } }));
    }
    return dir;
  }
  const serverLine = async (dir: string): Promise<string | undefined> =>
    (await yap(["status"], dir)).stdout.split("\n").find((line) => line.startsWith("server"));
  const serverDoc = async (dir: string): Promise<unknown> => JSON.parse((await yap(["status", "--json"], dir)).stdout).server;
  const sha = "f".repeat(40);

  it("shows a release as its plain version", async () => {
    const dir = installed({});
    expect(await serverLine(dir)).toBe("server     0.9.0");
    expect(await serverDoc(dir)).toEqual({ version: "0.9.0", source: "release", ref: null, commit: null });
  });

  it("shows the commit the installed build recorded, ahead of the lockfile's", async () => {
    const dir = installed({ commit: "abc1234" }, "main", sha);
    expect(await serverLine(dir)).toBe("server     0.9.0+abc1234 (main, git)");
    expect(await serverDoc(dir)).toEqual({ version: "0.9.0", source: "git", ref: "main", commit: "abc1234" });
  });

  it("falls back to the lockfile's commit when a git build recorded none", async () => {
    const dir = installed({}, "main", sha);
    expect(await serverLine(dir)).toBe("server     0.9.0+fffffff (main, git)");
  });
});
