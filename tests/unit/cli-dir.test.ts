/**
 * `--dir` and `YAP_DIR`: which directory a command works on, and that nothing
 * past that point (the command's own parser, a delegated server) sees either.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { renderHelp } from "../../src/cli/commands.js";
import { extractDirFlag } from "../../src/cli/dir.js";
import { defaultName } from "../../src/cli/name.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");

const tempDirs: string[] = [];
function tempDir(): string {
  // Real path, so a cwd read back by a child compares equal (macOS /tmp).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yap-cli-dir-")));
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

/** An instance whose "installed server" records what it was run with, and from where. */
function recordingInstance(parent = tempDir(), name = "instance"): string {
  const dir = join(parent, name);
  const pkg = join(dir, "node_modules", "yap-core");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.1.0", type: "module" }));
  writeFileSync(
    join(pkg, "dist", "index.js"),
    'import { writeFileSync } from "node:fs";\n' +
      'writeFileSync("server-ran.json", JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), yapDir: process.env.YAP_DIR ?? null }));\n',
  );
  return dir;
}

const ran = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "server-ran.json"), "utf8"));
const instanceLine = (stdout: string): string | undefined => stdout.split("\n").find((l) => l.startsWith("instance "));

describe("extractDirFlag", () => {
  it("takes the flag out wherever it is, in both forms", () => {
    for (const argv of [
      ["--dir", "x", "backup", "list"],
      ["backup", "--dir", "x", "list"],
      ["backup", "list", "--dir=x"],
    ]) {
      expect(extractDirFlag(argv)).toEqual({ dir: "x", argv: ["backup", "list"] });
    }
    expect(extractDirFlag(["status"])).toEqual({ dir: undefined, argv: ["status"] });
  });

  it("lets the last of two win, and leaves look-alike flags alone", () => {
    expect(extractDirFlag(["--dir=a", "status", "--dir", "b"])).toEqual({ dir: "b", argv: ["status"] });
    expect(extractDirFlag(["x", "--directory", "y"])).toEqual({ dir: undefined, argv: ["x", "--directory", "y"] });
  });

  it("refuses a flag without a path", () => {
    for (const argv of [["status", "--dir"], ["--dir", "--help"], ["status", "--dir="]]) {
      expect(() => extractDirFlag(argv)).toThrow("--dir needs a path");
    }
  });
});

describe("naming the instance directory", () => {
  it("takes the flag over YAP_DIR over the cwd, as an absolute path", async () => {
    const parent = tempDir();
    const [byFlag, byEnv, cwd] = ["by-flag", "by-env", "cwd"].map((n) => recordingInstance(parent, n)) as [
      string,
      string,
      string,
    ];

    const flag = await yap(["status", "--dir", relative(cwd, byFlag)], cwd, { YAP_DIR: byEnv });
    expect(instanceLine(flag.stdout)).toBe(`instance   ${byFlag}`);
    const env = await yap(["status"], cwd, { YAP_DIR: relative(cwd, byEnv) });
    expect(instanceLine(env.stdout)).toBe(`instance   ${byEnv}`);
    const neither = await yap(["status"], cwd, { YAP_DIR: "" });
    expect(instanceLine(neither.stdout)).toBe(`instance   ${cwd}`);
  });

  it("reports the named instance from another cwd, reading its .env", async () => {
    const instance = recordingInstance();
    writeFileSync(join(instance, ".env"), "YAP_PORT=1\n");
    const r = await yap(["status", `--dir=${instance}`], tempDir());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`instance   ${instance}\nserver     0.1.0\n`);
    expect(r.stdout).toContain("(http://localhost:1/health)");
  });

  it("takes a symlinked directory for the one it points at, as running from inside it does", async () => {
    const instance = recordingInstance();
    const link = join(tempDir(), "current");
    symlinkSync(instance, link);
    expect(instanceLine((await yap(["status", "--dir", link], tempDir())).stdout)).toBe(`instance   ${instance}`);
  });

  it("strips the flag and YAP_DIR before delegating, and delegates from that directory", async () => {
    const instance = recordingInstance();
    const elsewhere = tempDir();
    for (const [args, env] of [
      [["backup", "--dir", instance, "list"], {}],
      [["--dir=" + instance, "backup", "list"], { YAP_DIR: elsewhere }],
      // Relative: the server must not resolve it a second time, from inside it.
      [["backup", "list"], { YAP_DIR: relative(elsewhere, instance) }],
    ] as Array<[string[], Record<string, string>]>) {
      rmSync(join(instance, "server-ran.json"), { force: true });
      const r = await yap(args, elsewhere, env);
      expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
      expect(ran(instance)).toEqual({ argv: ["backup", "list"], cwd: instance, yapDir: null });
    }
  });

  it("serves the named instance's server for a bare `yap --dir`", async () => {
    const instance = recordingInstance();
    expect((await yap(["--dir", instance], tempDir())).code).toBe(0);
    expect(ran(instance)).toEqual({ argv: ["serve"], cwd: instance, yapDir: null });
  });

  it("answers a missing directory, or a file, with one line and exit 1", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "a-file"), "");
    for (const name of ["nowhere", "a-file", "a-file/below"]) {
      const line = `yap: no such directory: ${join(cwd, name)}\n`;
      expect(await yap(["status", "--dir", name], cwd)).toEqual({ code: 1, stdout: "", stderr: line });
      expect(await yap(["status"], cwd, { YAP_DIR: name })).toEqual({ code: 1, stdout: "", stderr: line });
    }
  });

  it("answers help and version whatever directory is named", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "a-file"), "");
    const stale = { YAP_DIR: "/nope" };
    for (const args of [
      ["help"],
      ["help", "status"],
      ["help", "create"],
      ["--help"],
      ["-h"],
      ["status", "--help"],
      ["backup", "-h"],
      ["version"],
      ["--version"],
      ["-v"],
    ]) {
      for (const [argv, env] of [
        [args, stale],
        [[...args, "--dir", "a-file"], {}],
      ] as Array<[string[], Record<string, string>]>) {
        const r = await yap(argv, cwd, env);
        expect({ argv, code: r.code, stderr: r.stderr }).toEqual({ argv, code: 0, stderr: "" });
        expect(r.stdout).not.toBe("");
      }
    }
    expect(await yap(["status"], cwd, stale)).toEqual({
      code: 1,
      stdout: "",
      stderr: "yap: no such directory: /nope\n",
    });
    expect((await yap(["create", "--help", "--dir", "a-file"], cwd)).code).toBe(0);
  });

  it("takes no base URL from the cwd when the named directory is missing", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, ".env"), "YAP_PORT=4321\n");
    for (const args of [["help", "keys"], ["spaces", "--help"]]) {
      const r = await yap(args, cwd, { YAP_DIR: "/nope" });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("was removed");
      expect(r.stderr).not.toContain("localhost");
    }
  });

  // Root reads any file, so there is nothing to be refused.
  it.skipIf(process.getuid?.() === 0)("answers help and version beside a .env it cannot read", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, ".env"), "YAP_PORT=4321\n", { mode: 0o000 });
    for (const args of [["help"], ["version"], ["status", "--help"]]) {
      const r = await yap([...args, "--dir", dir], tempDir());
      expect({ args, code: r.code, stderr: r.stderr }).toEqual({ args, code: 0, stderr: "" });
    }
    const removed = await yap(["help", "keys", "--dir", dir], tempDir());
    expect(removed.stderr).toContain("over REST (/v1/keys)");
  });

  it("does not make a directory for init, and says how to get one", async () => {
    const cwd = tempDir();
    expect(await yap(["init", "--no-install", "--dir", "new"], cwd)).toEqual({
      code: 1,
      stdout: "",
      stderr: `yap: no such directory: ${join(cwd, "new")} (mkdir it first, or use \`yap create <dir>\`)\n`,
    });
  });

  it("scaffolds into the named directory, and says where", async () => {
    const cwd = tempDir();
    const target = tempDir();
    const r = await yap(["init", "--no-install", "--dir", target], cwd);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Scaffolded the Yap instance ${defaultName(target)} in ${target} `);
    expect(readFileSync(join(target, ".env"), "utf8")).toContain("YAP_SYSADMIN_KEY=");
    expect(() => readFileSync(join(cwd, ".env"))).toThrow();
  });

  it("points the removed commands' hint at the named instance", async () => {
    const instance = recordingInstance();
    writeFileSync(join(instance, ".env"), "YAP_PORT=4321\n");
    const r = await yap(["spaces", "--dir", instance], tempDir());
    expect(r.stderr).toContain("(http://localhost:4321/mcp)");
  });
});

describe("yap create", () => {
  it("refuses --dir, creating nothing", async () => {
    const cwd = tempDir();
    for (const args of [
      ["create", "new", "--dir", cwd],
      ["--dir=missing", "create", "new"],
    ]) {
      expect(await yap(args, cwd)).toEqual({
        code: 2,
        stdout: "",
        stderr: "yap: yap create takes its directory as an argument\n",
      });
    }
    expect(() => readFileSync(join(cwd, "new", ".env"))).toThrow();
  });

  it("ignores YAP_DIR", async () => {
    // No target: create's own usage line shows it got that far, past a YAP_DIR
    // that would be refused anywhere else.
    const r = await yap(["create"], tempDir(), { YAP_DIR: "/nowhere/at/all" });
    expect(r.stderr).toContain("usage: yap create <directory>");
  });
});

describe("help and daemon", () => {
  it("lists --dir and YAP_DIR once, as global options", () => {
    const help = renderHelp();
    expect(help.match(/--dir/g)).toHaveLength(1);
    expect(help.match(/YAP_DIR/g)).toHaveLength(1);
    expect(help).toMatch(/\nGlobal options:\n  --dir <path>/);
  });

  // Not as root: the unit would go to /etc, outside the temp HOME.
  it.skipIf(process.getuid?.() === 0)("writes the resolved directory into the unit", async () => {
    const instance = recordingInstance();
    const cwd = tempDir();
    const r = await yap(["daemon", "install", "--dir", relative(cwd, instance)], cwd, { HOME: tempDir() });
    expect(r.code).toBe(0);
    const unit = readFileSync(r.stdout.match(/^Wrote (.*)$/m)![1]!, "utf8");
    expect(unit).toContain(process.platform === "darwin" ? `<string>${instance}</string>` : `WorkingDirectory=${instance}\n`);
  });
});
