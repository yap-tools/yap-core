/**
 * `yap --name <name> upgrade` (cli/upgrade-unit.ts): staging and preflight
 * in the code folder against the instance folder, the backup in the instance
 * folder, the install into the code folder, `systemctl restart`; the guard
 * for other units on the same code, and `--all`.
 *
 * npm is replaced, as in upgrade.test.ts, by a mock that writes a fake
 * server where the install was aimed. systemd is faked by stubs on PATH
 * (tests/helpers/systemd.ts); spawn is wrapped to see which user a server
 * command would run as.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeServer, fakeSystemd, healthServer, serverRuns, type FakeSystemd, type ServerRun } from "../helpers/systemd.js";
import type { InstallOptions, Source } from "../../src/instance/server.js";

const spawned: { args: string[]; cwd?: string; uid?: number; gid?: number }[] = [];
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn((command: string, args: string[], opts: { cwd?: string; uid?: number; gid?: number }) => {
      spawned.push({ args, cwd: opts?.cwd, uid: opts?.uid, gid: opts?.gid });
      const { uid: _uid, gid: _gid, ...rest } = opts ?? {};
      return real.spawn(command, args, rest);
    }),
  };
});

/** Each install: where it went, and what the instance folders had recorded by then. */
const installs: { dir: string; prefix?: string; spec?: string; source: Source; runsSoFar: Record<string, ServerRun[]> }[] = [];
let watched: string[] = [];
let target = "2.0.0";

vi.mock("../../src/instance/server.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/instance/server.js")>();
  return {
    ...real,
    installServer: vi.fn(async (dir: string, source: Source, opts: InstallOptions = {}) => {
      installs.push({
        dir,
        prefix: opts.prefix,
        spec: opts.spec,
        source,
        runsSoFar: Object.fromEntries(watched.map((d) => [d, serverRuns(d)])),
      });
      fakeServer(opts.prefix ?? dir, target, { who: opts.prefix ? "staged" : "installed" });
      // What the real install records for a git ref: the commit npm resolved.
      if (source.kind === "git") {
        writeFileSync(join(opts.prefix ?? dir, "node_modules", "yap-core", "dist", "build-info.json"), '{"commit":"abc1234"}\n');
      }
    }),
  };
});

const { cmdUpgrade } = await import("../../src/cli/setup.js");
const { findInstance } = await import("../../src/cli/unit.js");
const { readName, writeName } = await import("../../src/cli/name.js");
const { setJsonMode } = await import("../../src/cli/output.js");
const { CliError } = await import("../../src/instance/errors.js");

let systemd: FakeSystemd;
let root: string;
let out: string[];
let written: string[];
const servers: Server[] = [];

beforeEach(() => {
  systemd = fakeSystemd();
  root = realpathSync(mkdtempSync(join(tmpdir(), "yap-upgrade-name-")));
  vi.stubEnv("PATH", `${systemd.bin}:${process.env.PATH}`);
  vi.stubEnv("YAP_ENV_FILE", "");
  delete process.env.YAP_ENV_FILE;
  installs.length = 0;
  spawned.length = 0;
  watched = [];
  target = "2.0.0";
  out = [];
  written = [];
  vi.spyOn(console, "log").mockImplementation((text = "") => void out.push(String(text)));
  vi.spyOn(console, "error").mockImplementation((text = "") => void out.push(String(text)));
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (written.push(String(chunk)), true));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setJsonMode(false);
  systemd.cleanup();
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
  rmSync(root, { recursive: true, force: true });
});

/** The shared code folder, with server 1.0.0 installed. */
function codeFolder(): string {
  const code = join(root, "opt", "yap");
  if (!existsSync(code)) {
    mkdirSync(code, { recursive: true });
    chmodSync(code, 0o755); // only its owner may change it, whatever the umask
    fakeServer(code, "1.0.0", { who: "installed" });
  }
  return code;
}

/** An instance folder run by system unit yap-<name>.service from `code`, running, with a /health. */
async function instance(name: string, opts: { code?: string; named?: boolean; user?: string } = {}): Promise<string> {
  const dir = join(root, "var", "lib", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".env"), `YAP_PORT=${await healthServer(servers)}\n`);
  if (opts.named !== false) writeName(dir, name);
  systemd.unit("system", name, { code: opts.code ?? codeFolder(), dir, user: opts.user });
  systemd.setActive("system", name, true);
  watched.push(dir);
  return dir;
}

async function errorOf(work: Promise<unknown>): Promise<InstanceType<typeof CliError>> {
  const err = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  return err as InstanceType<typeof CliError>;
}

const steps = (dir: string) => serverRuns(dir).map((r) => `${r.who} ${r.args.join(" ")}`);

describe("yap --name <name> upgrade", () => {
  it("stages and preflights in the code folder, backs up in the instance folder, installs into the code folder, restarts the unit", async () => {
    const dir = await instance("main");
    const code = codeFolder();
    await cmdUpgrade(dir, ["v2.0.0"], { unit: findInstance("main") });

    expect(installs.map((i) => [i.dir, i.prefix])).toEqual([
      [code, join(code, ".yap", "staging")],
      [code, undefined],
    ]);
    expect(steps(dir)).toEqual(["staged preflight", "installed backup --trigger pre-upgrade"]);
    expect(serverRuns(dir).every((r) => r.cwd === dir)).toBe(true);
    expect(serverRuns(dir)[0]!.envFile).toBe(join(dir, ".env"));
    expect(existsSync(join(code, ".yap", "staging"))).toBe(false);
    expect(systemd.calls()).toContain("systemctl restart yap-main.service");
    expect(out).toContain("upgraded 1.0.0 → 2.0.0");
  });

  it("reports a git build by its version and commit, like an upgrade by folder", async () => {
    const dir = await instance("main");
    await cmdUpgrade(dir, ["main"], { unit: findInstance("main") });
    expect(installs.map((i) => i.source.kind)).toEqual(["git", "git"]);
    expect(out.some((line) => line.startsWith("reinstalled 2.0.0+abc1234 ("))).toBe(true);

    fakeServer(codeFolder(), "1.0.0", { who: "installed" });
    rmSync(join(codeFolder(), "node_modules", "yap-core", "dist", "build-info.json"));
    setJsonMode(true);
    await cmdUpgrade(dir, ["main"], { unit: findInstance("main") });
    expect(JSON.parse(written.join(""))).toMatchObject({
      from: "1.0.0",
      fromCommit: null,
      to: "2.0.0",
      toCommit: "abc1234",
      source: "git",
      changed: true,
    });
  });

  it("names an instance from before names after its unit", async () => {
    const dir = await instance("main", { named: false });
    await cmdUpgrade(dir, ["v2.0.0"], { unit: findInstance("main") });
    expect(readName(dir)).toBe("main");
  });

  it("--check stages and preflights only: no name, no backup, no install, no restart", async () => {
    const dir = await instance("main", { named: false });
    setJsonMode(true);
    await cmdUpgrade(dir, ["v2.0.0", "--check"], { unit: findInstance("main") });
    expect(installs).toHaveLength(1);
    expect(steps(dir)).toEqual(["staged preflight"]);
    expect(readName(dir)).toBeNull();
    expect(systemd.calls().some((c) => c.includes("restart"))).toBe(false);
    expect(JSON.parse(written.join(""))).toMatchObject({ checkOnly: true, instances: [{ name: "main", backedUp: false }] });
  });

  it("leaves a stopped unit stopped", async () => {
    const dir = await instance("main");
    systemd.setActive("system", "main", false);
    await cmdUpgrade(dir, ["v2.0.0"], { unit: findInstance("main") });
    expect(systemd.calls().some((c) => c.includes("restart"))).toBe(false);
    expect(out).toContain("yap-main.service is not running — not started; it runs 2.0.0 when it next starts");
  });

  it("as root, preflights and backs up as the unit's user; the install stays root's", async () => {
    const dir = await instance("main", { user: "yapsvc" });
    vi.spyOn(process, "getuid").mockReturnValue(0);
    await cmdUpgrade(dir, ["v2.0.0"], { unit: findInstance("main") });
    expect(spawned.map((s) => [s.args.slice(1).join(" "), s.uid, s.gid])).toEqual([
      ["preflight", 990, 991],
      ["backup --trigger pre-upgrade", 990, 991],
    ]);
    expect(installs.map((i) => i.dir)).toEqual([codeFolder(), codeFolder()]);
  });

  it("as root, refuses a code folder the service user could change, before anything else", async () => {
    const dir = await instance("main", { user: "yapsvc" });
    chmodSync(codeFolder(), 0o775);
    vi.spyOn(process, "getuid").mockReturnValue(0);
    const err = await errorOf(cmdUpgrade(dir, ["v2.0.0"], { unit: findInstance("main") }));
    expect(err.message).toContain(`${codeFolder()} is not root's alone, and yap-main.service runs as yapsvc`);
    expect(installs).toEqual([]);
    chmodSync(codeFolder(), 0o755);
  });

  it("hands each instance its own .env, whatever YAP_ENV_FILE the shell carries", async () => {
    const main = await instance("main");
    const team = await instance("team");
    vi.stubEnv("YAP_ENV_FILE", join(main, ".env"));
    await cmdUpgrade(main, ["v2.0.0", "--all"], { unit: findInstance("main") });
    for (const dir of [main, team]) expect(serverRuns(dir).map((r) => r.envFile)).toEqual([join(dir, ".env"), join(dir, ".env")]);
  });

  it.skipIf(process.getuid?.() === 0)("refuses up front when this user cannot write the code folder", async () => {
    const dir = await instance("main");
    const code = codeFolder();
    chmodSync(code, 0o555);
    try {
      const err = await errorOf(cmdUpgrade(dir, ["v2.0.0"], { unit: findInstance("main") }));
      expect(err.message).toMatch(new RegExp(`^the code folder ${code} is not writable by \\S+: run as root$`));
      expect(installs).toEqual([]);
    } finally {
      chmodSync(code, 0o755);
    }
  });

  it("refuses --all without --name", async () => {
    const dir = await instance("main");
    const err = await errorOf(cmdUpgrade(dir, ["--all"]));
    expect(err.code).toBe("usage");
  });
});

describe("several instances on one code folder", () => {
  it("stops before changing anything, naming the other units and suggesting --all (symlinked code counts)", async () => {
    const main = await instance("main");
    const link = join(root, "code-link");
    symlinkSync(codeFolder(), link);
    await instance("team", { code: link });
    await instance("elsewhere", { code: join(root, "other-code") });

    const err = await errorOf(cmdUpgrade(main, ["v2.0.0"], { unit: findInstance("main") }));
    expect(err.code).toBe("refused");
    expect(err.message).toBe(
      `yap-team.service also runs from ${codeFolder()}, and would come up on the new code at the next restart ` +
        "without a backup or check. Nothing was changed. `yap --name main upgrade --all` upgrades them all together.",
    );
    expect(err.details).toEqual({ units: ["yap-team.service"] });
    expect(installs).toEqual([]);
    expect(steps(main)).toEqual([]);
  });

  it("with --all, backs up and preflights every instance before the one install, then restarts each", async () => {
    const main = await instance("main");
    const team = await instance("team", { named: false });
    setJsonMode(true);
    await cmdUpgrade(main, ["v2.0.0", "--all"], { unit: findInstance("main") });

    const real = installs.filter((i) => !i.prefix);
    expect(real).toHaveLength(1);
    for (const dir of [main, team]) {
      expect(real[0]!.runsSoFar[dir]!.map((r) => `${r.who} ${r.args.join(" ")}`)).toEqual([
        "staged preflight",
        "installed backup --trigger pre-upgrade",
      ]);
    }
    expect(readName(team)).toBe("team");
    expect(systemd.calls()).toEqual(
      expect.arrayContaining(["systemctl restart yap-main.service", "systemctl restart yap-team.service"]),
    );
    expect(JSON.parse(written.join(""))).toEqual({
      from: "1.0.0",
      fromCommit: null,
      to: "2.0.0",
      toCommit: null,
      source: "release",
      changed: true,
      restarted: true,
      backedUp: true,
      checkOnly: false,
      instances: [
        { name: "main", unit: "yap-main.service", dir: main, backedUp: true, restarted: true },
        { name: "team", unit: "yap-team.service", dir: team, backedUp: true, restarted: true },
      ],
    });
  });

  it("with --all, a refusal on any one stops before the install and says which", async () => {
    const main = await instance("main");
    const team = await instance("team");
    writeFileSync(join(team, "refuse-preflight"), "");
    const err = await errorOf(cmdUpgrade(main, ["v2.0.0", "--all"], { unit: findInstance("main") }));
    expect(err.code).toBe("refused");
    expect(err.message).toContain(`2.0.0 cannot start on the instance yap-team.service runs (${team}) as it stands`);
    expect(err.message).toContain("nothing was installed, and 1.0.0 is still installed and running");
    expect(installs.filter((i) => !i.prefix)).toEqual([]);
    expect(steps(main)).toEqual(["staged preflight"]);
    expect(systemd.calls().some((c) => c.includes("restart"))).toBe(false);
  });

  it("refuses --all when another instance's folder carries a name that is not its unit's", async () => {
    const main = await instance("main");
    const team = await instance("team");
    writeName(team, "wrong");
    const err = await errorOf(cmdUpgrade(main, ["v2.0.0", "--all"], { unit: findInstance("main") }));
    expect(err.message).toContain("yap-team.service runs");
    expect(err.message).toContain("named wrong");
    expect(installs).toEqual([]);
  });
});
