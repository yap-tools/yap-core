/**
 * `--name <name>` / `YAP_NAME`: finding an instance through its systemd unit
 * `yap-<name>.service` (cli/unit.ts), what each command does with it, and the
 * usage errors. systemd is faked by stubs on PATH (tests/helpers/systemd.ts);
 * spawn is wrapped so a test can see which user a server command would run as
 * while it still runs as the test's own.
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeServer, fakeSystemd, healthServer, serverRuns, type FakeSystemd } from "../helpers/systemd.js";

const spawned: { command: string; args: string[]; uid?: number; gid?: number; env?: NodeJS.ProcessEnv }[] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn((command: string, args: string[], opts: { uid?: number; gid?: number; env?: NodeJS.ProcessEnv }) => {
      spawned.push({ command, args, uid: opts?.uid, gid: opts?.gid, env: opts?.env });
      // Recorded, not applied: the test is not root.
      const { uid: _uid, gid: _gid, ...rest } = opts ?? {};
      return real.spawn(command, args, rest);
    }),
  };
});

const { cmdBackup } = await import("../../src/cli/backup.js");
const { cmdCheck } = await import("../../src/cli/check.js");
const { renderHelp } = await import("../../src/cli/commands.js");
const { enterInstanceDir, extractNameFlag } = await import("../../src/cli/dir.js");
const { cmdDriver } = await import("../../src/cli/driver.js");
const { cmdLogs, cmdStart, cmdStatus, cmdStop } = await import("../../src/cli/lifecycle.js");
const { writeName } = await import("../../src/cli/name.js");
const { setJsonMode } = await import("../../src/cli/output.js");
const { cmdPreflight } = await import("../../src/cli/preflight.js");
const { localTarget } = await import("../../src/cli/target.js");
const { asUser, execStartArgv, findInstance, layoutFromUnit, parseShow } = await import("../../src/cli/unit.js");
const { CliError } = await import("../../src/instance/errors.js");

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");

let systemd: FakeSystemd;
let out: string[];
/** What went to stdout: the one --json document. */
let written: string[];
const servers: Server[] = [];
const tempDirs: string[] = [];
const cwd = process.cwd();

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yap-cli-name-")));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  systemd = fakeSystemd();
  vi.stubEnv("PATH", `${systemd.bin}:${process.env.PATH}`);
  vi.stubEnv("FAKE_NO_USER_BUS", "");
  vi.stubEnv("YAP_NAME", "");
  out = [];
  written = [];
  spawned.length = 0;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (written.push(String(chunk)), true));
  vi.spyOn(console, "log").mockImplementation((text = "") => void out.push(String(text)));
  vi.spyOn(console, "error").mockImplementation((text = "") => void out.push(String(text)));
});

afterEach(async () => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setJsonMode(false);
  systemd.cleanup();
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A split layout: code in <root>/opt/yap with a fake server, the instance in <root>/var/lib/yap with a .env. */
async function splitLayout(name = "main"): Promise<{ code: string; dir: string; port: number }> {
  const root = tempDir();
  const code = join(root, "opt", "yap");
  const dir = join(root, "var", "lib", "yap");
  mkdirSync(code, { recursive: true });
  mkdirSync(dir, { recursive: true });
  fakeServer(code, "1.0.0");
  const port = await healthServer(servers);
  writeFileSync(join(dir, ".env"), `YAP_PORT=${port}\n`);
  writeName(dir, name);
  return { code, dir, port };
}

async function errorOf(work: Promise<unknown> | (() => unknown)): Promise<InstanceType<typeof CliError>> {
  const err = await Promise.resolve()
    .then(() => (typeof work === "function" ? work() : work))
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  expect(err).toBeInstanceOf(CliError);
  return err as InstanceType<typeof CliError>;
}

describe("finding an instance by name", () => {
  it("reads a split layout from a system unit, after looking in the user's units", async () => {
    const { code, dir } = await splitLayout();
    systemd.unit("system", "main", { code, dir, user: "yapsvc", group: "yapgrp", node: "/usr/local/bin/node" });

    const u = findInstance("main");
    expect(u).toEqual({
      name: "main",
      unit: "yap-main.service",
      scope: "system",
      dir,
      code,
      node: "/usr/local/bin/node",
      user: "yapsvc",
      group: "yapgrp",
    });
    expect(systemd.calls()).toEqual([
      "systemctl --user show yap-main.service -p LoadState,ExecStart,WorkingDirectory,EnvironmentFiles,User,Group",
      "systemctl show yap-main.service -p LoadState,ExecStart,WorkingDirectory,EnvironmentFiles,User,Group",
    ]);
  });

  it("takes a user unit `daemon install` wrote, where code and instance folder are one", async () => {
    const dir = tempDir();
    fakeServer(dir, "1.0.0");
    writeName(dir, "dev");
    systemd.unit("user", "dev", { code: dir, dir });
    systemd.unit("system", "dev", { code: "/elsewhere", dir: "/elsewhere" });

    const u = findInstance("dev");
    expect(u).toMatchObject({ scope: "user", dir, code: dir, node: process.execPath, user: null, group: null });
  });

  it("looks only at system units as root", async () => {
    vi.spyOn(process, "getuid").mockReturnValue(0);
    const { code, dir } = await splitLayout();
    systemd.unit("user", "main", { code: "/nope", dir: "/nope" });
    systemd.unit("system", "main", { code, dir });
    expect(findInstance("main").scope).toBe("system");
    expect(systemd.calls().every((c) => !c.includes("--user"))).toBe(true);
  });

  it("goes on to system units when there is no user manager", async () => {
    vi.stubEnv("FAKE_NO_USER_BUS", "1");
    const { code, dir } = await splitLayout();
    systemd.unit("system", "main", { code, dir });
    expect(findInstance("main").dir).toBe(dir);
  });

  it("falls back to the folder of the first EnvironmentFile", async () => {
    const { code, dir } = await splitLayout();
    systemd.unit("system", "main", { code, envFile: join(dir, ".env") });
    expect(findInstance("main").dir).toBe(dir);
  });

  it("names the unit when it has no instance folder at all", async () => {
    const { code } = await splitLayout();
    systemd.unit("system", "main", { code });
    expect((await errorOf(() => findInstance("main"))).message).toBe(
      "yap-main.service names no instance folder: it has neither WorkingDirectory nor EnvironmentFile",
    );
  });

  it("says how to make the unit when there is none", async () => {
    const err = await errorOf(() => findInstance("ghost"));
    expect(err.message).toBe("no service yap-ghost.service: run yap daemon install in the instance folder, or use --dir");
    expect(err.code).toBe("not_found");
  });

  it("refuses a unit that does not run a yap-core server, saying what it found", async () => {
    const { dir } = await splitLayout();
    systemd.unit("system", "main", { execStart: "/usr/bin/python3 /srv/app.py", dir });
    expect((await errorOf(() => findInstance("main"))).message).toBe(
      'yap-main.service does not run a yap-core server: its ExecStart is "/usr/bin/python3 /srv/app.py", ' +
        "with no node_modules/yap-core/dist/index.js … serve in it",
    );
  });

  it("refuses an ExecStart that runs the yap-core entry but not serve", async () => {
    const { code, dir } = await splitLayout();
    systemd.unit("system", "main", { execStart: `${process.execPath} ${code}/node_modules/yap-core/dist/index.js start`, dir });
    expect((await errorOf(() => findInstance("main"))).message).toContain("does not run a yap-core server");
  });

  it("refuses when the instance folder carries another name", async () => {
    const { code, dir } = await splitLayout("other");
    systemd.unit("system", "main", { code, dir });
    expect((await errorOf(() => findInstance("main"))).message).toBe(
      `yap-main.service runs ${dir}, but that instance is named other (in .yap/instance.json), not main`,
    );
  });

  it("allows an instance from before names", async () => {
    const { code, dir } = await splitLayout();
    rmSync(join(dir, ".yap"), { recursive: true });
    systemd.unit("system", "main", { code, dir });
    expect(findInstance("main").name).toBe("main");
  });

  it("reads an entry and a node whose paths have spaces, and a relative entry from WorkingDirectory", () => {
    const spaced = layoutFromUnit(
      "x",
      "yap-x.service",
      "system",
      parseShow(
        "ExecStart={ path=/opt/my node/bin/node ; argv[]=/opt/my node/bin/node /opt/yap main/node_modules/yap-core/dist/index.js serve ; x=y }\n" +
          "WorkingDirectory=/var/lib/yap\n",
      ),
    );
    expect(spaced).toMatchObject({ node: "/opt/my node/bin/node", code: "/opt/yap main" });
    const relative = layoutFromUnit(
      "x",
      "yap-x.service",
      "system",
      parseShow("ExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node node_modules/yap-core/dist/index.js serve ; x=y }\nWorkingDirectory=/srv/team\n"),
    );
    expect(relative.code).toBe("/srv/team");
  });

  it("parses systemctl show's ExecStart and repeated properties", () => {
    expect(execStartArgv("{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/yap/x.js serve ; ignore_errors=no }")).toEqual([
      "/usr/bin/node",
      "/opt/yap/x.js",
      "serve",
    ]);
    const props = parseShow("EnvironmentFiles=/a/.env (ignore_errors=no)\nEnvironmentFiles=/b/.env (ignore_errors=yes)\n");
    expect(props.get("EnvironmentFiles")).toHaveLength(2);
    const u = layoutFromUnit(
      "x",
      "yap-x.service",
      "system",
      parseShow(
        "ExecStart={ path=/usr/bin/node ; argv[]=node /opt/yap/node_modules/yap-core/dist/index.js serve ; x=y }\n" +
          "WorkingDirectory=!/var/lib/yap\nUser=\nGroup=\n",
      ),
    );
    expect(u).toMatchObject({ dir: "/var/lib/yap", code: "/opt/yap", node: "/usr/bin/node" });
  });
});

describe("pointing with --name", () => {
  it("takes --name before the command, and after it unless the command has its own --name", () => {
    expect(extractNameFlag(["--name", "a", "status"])).toEqual({ argv: ["status"], name: "a" });
    expect(extractNameFlag(["status", "--name=a", "--json"])).toEqual({ argv: ["status", "--json"], name: "a" });
    expect(extractNameFlag(["init", "--name", "fresh"])).toEqual({ argv: ["init", "--name", "fresh"], name: undefined });
    expect(extractNameFlag(["daemon", "install", "--name", "x"])).toEqual({
      argv: ["daemon", "install", "--name", "x"],
      name: undefined,
    });
    expect(() => extractNameFlag(["status", "--name"])).toThrow("--name needs an instance name");
    expect(() => extractNameFlag(["--name", "--json", "status"])).toThrow("--name needs an instance name");
  });

  it("enters the instance folder and hands back the unit, removing YAP_NAME", async () => {
    const { code, dir } = await splitLayout();
    systemd.unit("system", "main", { code, dir });
    const env: Record<string, string | undefined> = { YAP_NAME: "main" };
    const r = enterInstanceDir(["status"], env, "linux");
    expect(r.dir).toBe(dir);
    expect(r.unit?.code).toBe(code);
    expect(process.cwd()).toBe(dir);
    expect(env.YAP_NAME).toBeUndefined();
  });

  it("refuses --name together with --dir or YAP_DIR, whichever way each is given", async () => {
    for (const [argv, env] of [
      [["--name", "main", "--dir", "/tmp", "status"], {}],
      [["status", "--dir", "/tmp"], { YAP_NAME: "main" }],
      [["--name", "main", "status"], { YAP_DIR: "/tmp" }],
    ] as const) {
      const err = await errorOf(() => enterInstanceDir([...argv], { ...env }, "linux"));
      expect(err.code).toBe("usage");
      expect(err.message).toBe("--name (YAP_NAME) and --dir (YAP_DIR) name the instance two ways: use one");
    }
  });

  it("is a usage error on macOS", async () => {
    const err = await errorOf(() => enterInstanceDir(["--name", "main", "status"], {}, "darwin"));
    expect(err.code).toBe("usage");
    expect(err.message).toBe("finding an instance by name needs systemd; use --dir");
  });

  it("is refused by serve, daemon, rename and init, before any lookup", async () => {
    for (const [argv, words] of [
      [["--name", "main", "serve"], "yap serve does not take --name: systemd runs the server"],
      [["--name", "main"], "yap serve does not take --name"],
      [["--name", "main", "daemon", "install"], "yap daemon takes no global --name (YAP_NAME): run it in the instance folder"],
      [["--name", "main", "service", "install"], "yap daemon takes no global --name"],
      [["rename", "new", "--name", "main"], "yap rename works on the instance folder"],
      [["--name", "main", "init"], "yap init makes a new instance here and takes no global --name"],
      [["--name", "main", "create", "x"], "yap create takes its directory as an argument"],
    ] as const) {
      const err = await errorOf(() => enterInstanceDir([...argv], {}, "linux"));
      expect(err.code).toBe("usage");
      expect(err.message).toContain(words);
    }
    const err = await errorOf(() => enterInstanceDir(["daemon", "uninstall"], { YAP_NAME: "main" }, "linux"));
    expect(err.message).toContain("yap daemon takes no global --name");
    expect(systemd.calls()).toEqual([]);
  });

  it("leaves help, version and create alone with YAP_NAME set", () => {
    for (const argv of [["help"], ["version"], ["status", "--help"]]) {
      expect(enterInstanceDir([...argv], { YAP_NAME: "main" }, "linux").unit).toBeUndefined();
    }
    expect(enterInstanceDir(["create", "x"], { YAP_NAME: "main" }, "linux").unit).toBeUndefined();
    expect(systemd.calls()).toEqual([]);
  });

  it("lists --name and YAP_NAME among the global options", () => {
    expect(renderHelp()).toMatch(/\nGlobal options:\n  --dir <path>[^]*\n  --name <name> +The instance its systemd unit/);
    expect(renderHelp()).toContain("YAP_NAME");
  });
});

describe("commands on an instance found by --name", () => {
  async function found(opts: { user?: string; active?: boolean } = {}) {
    const layout = await splitLayout();
    systemd.unit("system", "main", { code: layout.code, dir: layout.dir, user: opts.user });
    systemd.setActive("system", "main", opts.active ?? false);
    return { ...layout, unit: findInstance("main") };
  }

  it("starts and stops the unit with systemctl, waiting for /health", async () => {
    const { unit, port } = await found();
    await cmdStart(unit.dir, unit);
    expect(systemd.calls()).toContain("systemctl start yap-main.service");
    expect(out).toContain(`started yap-main.service (pid 4321) — http://localhost:${port}`);
    expect(await errorOf(cmdStart(unit.dir, unit))).toMatchObject({
      message: "already running (yap-main.service, pid 4321) — `yap --name main stop` first",
    });

    await cmdStop(unit.dir, unit);
    expect(systemd.calls()).toContain("systemctl stop yap-main.service");
    expect(systemd.isActive("system", "main")).toBe(false);
    expect((await errorOf(cmdStop(unit.dir, unit))).code).toBe("not_running");
  });

  it("reports status from systemd and the code folder, keeping the --json shape", async () => {
    const { unit, code, dir, port } = await found({ active: true });
    setJsonMode(true);
    await cmdStatus(dir, unit);
    expect(JSON.parse(written.join(""))).toEqual({
      name: "main",
      instance: dir,
      server: { version: "1.0.0", source: "release", ref: null, commit: null },
      process: { running: true, pid: 4321, manager: "systemd", unit: "yap-main.service" },
      health: { ok: true, status: 200, url: `http://localhost:${port}/health` },
      notes: [],
    });
    setJsonMode(false);
    out.length = 0;
    await cmdStatus(dir, unit);
    expect(out).toContain(`code       ${code}`);
    expect(out).toContain("process    active (running) (yap-main.service, pid 4321)");
  });

  it("reads logs from the journal", async () => {
    const { unit } = await found();
    setJsonMode(true);
    await cmdLogs(unit.dir, ["-n", "5"], unit);
    expect(JSON.parse(written.join(""))).toEqual({ lines: ["Dec 07 yap[4321]: listening", "Dec 07 yap[4321]: ready"] });
    expect(systemd.calls()).toContain("journalctl -u yap-main.service -n 5 --no-pager -q");
    setJsonMode(false);
    await cmdLogs(unit.dir, ["-n", "7", "-f"], unit);
    expect(systemd.calls()).toContain("journalctl -u yap-main.service -n 7 --no-pager -f");
  });

  it("uses journalctl --user for a user unit", async () => {
    const dir = tempDir();
    fakeServer(dir, "1.0.0");
    systemd.unit("user", "dev", { code: dir, dir });
    await cmdLogs(dir, [], findInstance("dev"));
    expect(systemd.calls()).toContain("journalctl --user -u yap-dev.service -n 50 --no-pager");
  });

  it("runs delegated commands with the code folder's server and the unit's node, from the instance folder", async () => {
    const { unit, code, dir } = await found();
    await cmdBackup(dir, ["--out", "x.tgz"], unit);
    await cmdCheck(dir, [], unit);
    await cmdPreflight(dir, [], unit);
    await cmdDriver(dir, ["list"], unit);
    expect(serverRuns(dir).map((r) => [r.args.join(" "), r.cwd])).toEqual([
      ["backup --out x.tgz", dir],
      ["check", dir],
      ["preflight", dir],
      ["driver list", dir],
    ]);
    const entry = join(code, "node_modules", "yap-core", "dist", "index.js");
    expect(spawned.map((s) => [s.command, s.args[0], s.uid])).toEqual([
      [process.execPath, entry, undefined],
      [process.execPath, entry, undefined],
      [process.execPath, entry, undefined],
      [process.execPath, entry, undefined],
    ]);
  });

  it("as root, runs them as the unit's user and group, with that user's HOME", async () => {
    const { unit, dir } = await found({ user: "yapsvc" });
    vi.spyOn(process, "getuid").mockReturnValue(0);
    await cmdBackup(dir, [], unit);
    await cmdDriver(dir, ["add", "./pkg"], unit);
    expect(spawned.map((s) => [s.uid, s.gid, s.env?.HOME, s.env?.USER, s.env?.YAP_ENV_FILE])).toEqual([
      [990, 991, "/home/yapsvc", "yapsvc", join(dir, ".env")],
      [990, 991, "/home/yapsvc", "yapsvc", join(dir, ".env")],
    ]);
    // None of root's own environment reaches the service user.
    expect(Object.keys(spawned[0]!.env!).filter((k) => !["PATH", "LANG", "LC_ALL", "TZ", "TERM", "NO_COLOR"].includes(k)).sort())
      .toEqual(["HOME", "LOGNAME", "USER", "YAP_ENV_FILE"]);
  });

  it("as root, keeps a root unit's user but takes its Group", async () => {
    const layout = await splitLayout();
    systemd.unit("system", "main", { code: layout.code, dir: layout.dir, group: "yapgrp" });
    const unit = findInstance("main");
    vi.spyOn(process, "getuid").mockReturnValue(0);
    await cmdBackup(layout.dir, [], unit);
    expect(spawned.map((s) => [s.uid, s.gid])).toEqual([[undefined, 992]]);
  });

  it("says where the server should be when the code folder has none", async () => {
    const { unit, code, dir } = await found();
    rmSync(join(code, "node_modules"), { recursive: true });
    const err = await errorOf(cmdBackup(dir, [], unit));
    expect(err.message).toBe(`no server at ${code}/node_modules/yap-core/dist/index.js (the code folder yap-main.service runs)`);
  });

  it.skipIf(process.getuid?.() === 0)("says who can read an .env it cannot", async () => {
    const { unit, dir } = await found({ user: "yapsvc" });
    chmodSync(join(dir, ".env"), 0o000);
    try {
      const target = localTarget(dir, {}, { readableBy: "yapsvc" });
      expect(() => target.baseUrl).toThrow(`cannot read ${dir}/.env: run as root or as yapsvc`);
      expect((await errorOf(cmdStatus(dir, unit))).message).toBe(`cannot read ${dir}/.env: run as root or as yapsvc`);
    } finally {
      chmodSync(join(dir, ".env"), 0o600);
    }
  });

  it("switches to the runner's user and group around work done for it, and back", () => {
    const seen: string[] = [];
    vi.spyOn(process, "getgroups").mockReturnValue([0]);
    vi.spyOn(process, "setgroups").mockImplementation((g) => void seen.push(`groups ${g.join(",")}`));
    vi.spyOn(process, "setegid").mockImplementation((g) => void seen.push(`egid ${g}`));
    vi.spyOn(process, "seteuid").mockImplementation((u) => void seen.push(`euid ${u}`));
    expect(asUser({ uid: 990, gid: 991 }, () => (seen.push("work"), 7))).toBe(7);
    expect(seen).toEqual(["groups 991", "egid 991", "euid 990", "work", "euid 0", "egid 0", "groups 0"]);
    seen.length = 0;
    expect(() => asUser({ uid: 990, gid: 991 }, () => {
      throw new Error("boom");
    })).toThrow("boom");
    expect(seen.slice(-3)).toEqual(["euid 0", "egid 0", "groups 0"]);
    seen.length = 0;
    asUser({ node: "/usr/bin/node" }, () => seen.push("work"));
    expect(seen).toEqual(["work"]);
  });

  it("reaches users and api with the sysadmin key from the instance folder's .env", async () => {
    const { dir, port } = await found();
    writeFileSync(join(dir, ".env"), `${readFileSync(join(dir, ".env"), "utf8")}YAP_SYSADMIN_KEY=sys-key\n`);
    const target = localTarget(dir, {}, { readableBy: "yapsvc" });
    expect(target.sysKey()).toBe("sys-key");
    expect(target.baseUrl).toBe(`http://localhost:${port}`);
  });
});

describe("the yap command with --name", () => {
  async function yap(args: string[], extraEnv: Record<string, string> = {}) {
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith("YAP_") || k === "YAP_NO_UPDATE_NOTICE"))),
      ...extraEnv,
    };
    try {
      const { stdout, stderr } = await run(TSX, [ENTRY, ...args], { cwd: tempDir(), env: env as NodeJS.ProcessEnv });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("works from anywhere, by flag or by YAP_NAME", async () => {
    const { code, dir } = await splitLayout();
    systemd.unit("system", "main", { code, dir });
    for (const [args, env] of [
      [["--name", "main", "status", "--json"], {}],
      [["status", "--json"], { YAP_NAME: "main" }],
    ] as const) {
      const r = await yap([...args], { ...env });
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ name: "main", instance: dir, process: { manager: "systemd" } });
    }
  });

  it("exits 2 for --name with --dir, and 1 with one line for a missing unit", async () => {
    const both = await yap(["--name", "main", "--dir", tempDir(), "status"]);
    expect(both).toMatchObject({ code: 2, stderr: "yap: --name (YAP_NAME) and --dir (YAP_DIR) name the instance two ways: use one\n" });
    const missing = await yap(["--name", "ghost", "status"]);
    expect(missing).toMatchObject({
      code: 1,
      stderr: "yap: no service yap-ghost.service: run yap daemon install in the instance folder, or use --dir\n",
    });
  });
});
