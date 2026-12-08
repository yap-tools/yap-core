/**
 * Instance names: the rule and the suggested default, setting one at init,
 * `yap rename` (moving a systemd or launchd service along), `daemon install`
 * naming its service after the instance, `upgrade` naming an instance from
 * before names, and `status` showing it.
 *
 * systemctl and launchctl are stub scripts on PATH that log their arguments
 * and answer from environment variables; HOME is a temp folder, so unit files
 * land there. A plain HTTP server stands in for the instance's /health.
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cmdStatus } from "../../src/cli/lifecycle.js";
import { defaultName, nameProblem, readName, writeName } from "../../src/cli/name.js";
import { setJsonMode } from "../../src/cli/output.js";
import { Prompter } from "../../src/cli/prompt.js";
import { cmdRename, ensureName, renameInstance } from "../../src/cli/rename.js";
import { launchdPlist, planService, serviceFolder, systemdUnit } from "../../src/cli/service.js";
import { cmdDaemon, cmdInit } from "../../src/cli/setup.js";
import { CliError } from "../../src/instance/errors.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");

/** As root, units go to /etc/systemd/system: the service tests run as a user only. */
const asRoot = process.getuid?.() === 0;

const tempDirs: string[] = [];
function tempDir(prefix = "yap-name-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

let home: string;
let bin: string;
let out: string[];
const servers: Server[] = [];

/** A stub supervisor command: logs `<name> <args>` to calls.log, exits 1 for args matching FAKE_FAIL. */
function stub(name: string, answers: string): void {
  writeFileSync(
    join(bin, name),
    `#!/bin/sh
echo "${name} $*" >> "${join(bin, "calls.log")}"
case "$*" in
  *"$FAKE_FAIL"*) if [ -n "$FAKE_FAIL" ]; then echo "simulated failure" >&2; exit 1; fi ;;
esac
${answers}
exit 0
`,
  );
  chmodSync(join(bin, name), 0o755);
}

function calls(): string[] {
  const path = join(bin, "calls.log");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
}

beforeEach(() => {
  home = tempDir("yap-name-home-");
  bin = tempDir("yap-name-bin-");
  // is-enabled / is-active / list answer yes only when told to.
  stub(
    "systemctl",
    `case "$*" in
  *is-enabled*) [ "$FAKE_ENABLED" = 1 ] || exit 1 ;;
  *is-active*) [ "$FAKE_ACTIVE" = 1 ] || exit 3 ;;
esac`,
  );
  stub("launchctl", `case "$*" in list*) [ "$FAKE_LOADED" = 1 ] || exit 113 ;; esac`);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  vi.stubEnv("FAKE_FAIL", "");
  vi.stubEnv("FAKE_ENABLED", "");
  vi.stubEnv("FAKE_ACTIVE", "");
  vi.stubEnv("FAKE_LOADED", "");
  out = [];
  vi.spyOn(console, "log").mockImplementation((text = "") => void out.push(String(text)));
  vi.spyOn(console, "error").mockImplementation((text = "") => void out.push(String(text)));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setJsonMode(false);
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** An instance folder with a .env whose port has a /health that answers. */
async function instance(name = "Inst"): Promise<string> {
  const dir = join(tempDir(), name);
  mkdirSync(dir);
  const server = createServer((_req, res) => res.end("ok"));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  writeFileSync(join(dir, ".env"), `YAP_PORT=${(server.address() as AddressInfo).port}\n`);
  // An installed server, as far as `daemon install` looks.
  mkdirSync(join(dir, "node_modules", "yap-core", "dist"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "yap-core", "dist", "index.js"), "");
  return dir;
}

function streams(answers: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => (text += chunk.toString()));
  input.write(answers.map((a) => `${a}\n`).join(""));
  return { prompter: new Prompter(input, output, false), shown: () => text };
}

async function errorOf(work: Promise<unknown>): Promise<CliError> {
  const err = await work.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CliError);
  return err as CliError;
}

const unitPath = (name: string) => join(home, ".config", "systemd", "user", `yap-${name}.service`);
const plistPath = (name: string) => join(home, "Library", "LaunchAgents", `tools.yap.${name}.plist`);

/** Writes the unit (or plist) `daemon install` would have written for dir under name. */
function installedService(dir: string, name: string, platform: NodeJS.Platform = "linux"): string {
  const plan = planService(name, platform);
  const entry = join(dir, "node_modules", "yap-core", "dist", "index.js");
  mkdirSync(resolve(plan.path, ".."), { recursive: true });
  writeFileSync(plan.path, platform === "darwin" ? launchdPlist(dir, entry, name) : systemdUnit(dir, entry, name));
  return plan.path;
}

describe("the name rule and the suggested default", () => {
  it("takes 1-40 of a-z, 0-9 and -, not at either end", () => {
    for (const ok of ["a", "yap", "my-yap", "a1-b2", "x".repeat(40), "0"]) expect(nameProblem(ok), ok).toBeUndefined();
    for (const bad of ["", "-a", "a-", "My", "a_b", "a.b", "a b", "x".repeat(41), "æ"]) {
      expect(nameProblem(bad), bad).toContain("a-z, 0-9 and - only");
    }
  });

  it("suggests the folder's name, lower-cased, runs of anything else as one -, trimmed, cut to 40", () => {
    expect(defaultName("/srv/My Yap")).toBe("my-yap");
    expect(defaultName("/srv/__Prod__.Box__")).toBe("prod-box");
    expect(defaultName("/srv/a" + "b".repeat(38) + "-cdef")).toBe("a" + "b".repeat(38));
    expect(defaultName("/srv/___")).toBe("yap");
    expect(defaultName("/")).toBe("yap");
  });

  it("is kept in .yap/instance.json; a file without a valid name is an error naming rename", () => {
    const dir = tempDir();
    expect(readName(dir)).toBeNull();
    writeName(dir, "box");
    expect(JSON.parse(readFileSync(join(dir, ".yap", "instance.json"), "utf8"))).toEqual({ name: "box" });
    expect(readName(dir)).toBe("box");
    writeFileSync(join(dir, ".yap", "instance.json"), '{"name":"Not Valid"}');
    expect(() => readName(dir)).toThrow("yap rename");
  });
});

describe("yap init names the instance", () => {
  it("asks first, with the folder's name as the default, and shows it in the summary", async () => {
    const dir = await instance("My Box");
    rmSync(join(dir, ".env"));
    const { prompter, shown } = streams(["", "", "", "", "", ""]);
    await cmdInit(dir, ["--no-install"], { asker: prompter });
    expect(shown().startsWith("Instance name [my-box]: ")).toBe(true);
    expect(shown()).toContain("  Name        my-box\n");
    expect(readName(dir)).toBe("my-box");
  });

  it("re-asks an invalid answer, naming the rule", async () => {
    const dir = tempDir();
    const { prompter, shown } = streams(["Bad Name", "good", "", "", "", "", ""]);
    await cmdInit(dir, ["--no-install"], { asker: prompter });
    expect(shown()).toContain("is not an instance name: use 1-40 characters");
    expect(readName(dir)).toBe("good");
  });

  it("takes --name without asking for it", async () => {
    const dir = tempDir();
    const { prompter, shown } = streams(["", "", "", "", ""]);
    await cmdInit(dir, ["--no-install", "--name", "given"], { asker: prompter });
    expect(shown()).not.toContain("Instance name");
    expect(readName(dir)).toBe("given");
  });

  it("takes the default without a terminal or with --yes", async () => {
    const dir = await instance("Yes Box");
    rmSync(join(dir, ".env"));
    const { prompter, shown } = streams([]);
    await cmdInit(dir, ["--no-install", "--yes"], { asker: prompter });
    expect(shown()).toBe("");
    expect(readName(dir)).toBe("yes-box");
  });

  it("refuses an invalid --name before asking or writing anything", async () => {
    const dir = tempDir();
    const { prompter, shown } = streams([]);
    const err = await errorOf(cmdInit(dir, ["--no-install", "--name", "Bad!"], { asker: prompter }));
    expect(err.code).toBe("usage");
    expect(err.message).toContain("a-z, 0-9 and - only");
    expect(shown()).toBe("");
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(existsSync(join(dir, ".yap"))).toBe(false);
  });
});

describe("the real entry, without a terminal", () => {
  async function yap(args: string[], cwd: string) {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith("YAP_") || k === "YAP_NO_UPDATE_NOTICE"))) };
    try {
      const { stdout, stderr } = await run(TSX, [ENTRY, ...args], { cwd, env: env as NodeJS.ProcessEnv });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("init and create exit 2 on an invalid --name and write nothing", async () => {
    const dir = tempDir();
    const init = await yap(["init", "--no-install", "--name", "UPPER"], dir);
    expect(init.code).toBe(2);
    expect(init.stderr).toContain("a-z, 0-9 and - only");
    expect(existsSync(join(dir, ".env"))).toBe(false);

    const target = join(tempDir(), "new");
    const create = await yap(["create", target, "--name", "x_y"], tempDir());
    expect(create.code).toBe(2);
    expect(existsSync(target)).toBe(false);
  });

  it("rename exits 2 on an invalid name or a missing one", async () => {
    const dir = tempDir();
    expect((await yap(["rename", "No"], dir)).code).toBe(2);
    expect((await yap(["rename"], dir)).stderr).toContain("usage: yap rename <new-name>");
    expect(existsSync(join(dir, ".yap"))).toBe(false);
  });
});

describe.skipIf(asRoot)("yap rename", () => {
  it("names an unnamed instance and renames a named one, with no service to move", async () => {
    const dir = await instance();
    expect(await renameInstance(dir, "first", "linux")).toEqual({ name: "first", previous: null, service: null });
    expect(out).toContain("Named the instance first.");
    expect(await renameInstance(dir, "second", "linux")).toEqual({ name: "second", previous: "first", service: null });
    expect(out).toContain("Renamed the instance first → second.");
    expect(readName(dir)).toBe("second");
    expect(calls()).toEqual([]);
  });

  it("changes nothing for the same name", async () => {
    const dir = await instance();
    writeName(dir, "same");
    expect(await renameInstance(dir, "same", "linux")).toEqual({ name: "same", previous: "same", service: null });
    expect(out).toContain("The instance is already named same; nothing changed.");
  });

  it("prints its JSON document", async () => {
    const dir = await instance();
    writeName(dir, "old");
    setJsonMode(true);
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (written.push(String(chunk)), true));
    await cmdRename(dir, ["new"]);
    expect(JSON.parse(written.join(""))).toEqual({ name: "new", previous: "old", service: null });
  });

  it("moves a running, enabled systemd service: stop, write, remove, reload, start, /health", async () => {
    const dir = await instance();
    writeName(dir, "old");
    const old = installedService(dir, "old");
    // An operator's edit in the unit survives the move.
    writeFileSync(old, readFileSync(old, "utf8").replace("RestartSec=2", "RestartSec=9"));
    vi.stubEnv("FAKE_ENABLED", "1");
    vi.stubEnv("FAKE_ACTIVE", "1");

    const result = await renameInstance(dir, "new", "linux");
    expect(result).toEqual({ name: "new", previous: "old", service: { from: "yap-old.service", to: "yap-new.service" } });
    expect(existsSync(old)).toBe(false);
    const unit = readFileSync(unitPath("new"), "utf8");
    expect(unit).toContain("Description=Yap instance new");
    expect(unit).toContain("RestartSec=9");
    expect(unit).toContain(`WorkingDirectory=${dir}`);
    expect(calls()).toEqual([
      "systemctl --user is-enabled --quiet yap-old.service",
      "systemctl --user is-active --quiet yap-old.service",
      "systemctl --user disable --now yap-old.service",
      "systemctl --user daemon-reload",
      "systemctl --user enable --now yap-new.service",
    ]);
    expect(readName(dir)).toBe("new");
    expect(out).toContain("Moved the service yap-old.service → yap-new.service.");
  });

  it("moves a stopped, disabled unit's file without starting it", async () => {
    const dir = await instance();
    writeName(dir, "old");
    installedService(dir, "old");
    await renameInstance(dir, "new", "linux");
    expect(existsSync(unitPath("new"))).toBe(true);
    expect(calls()).toEqual([
      "systemctl --user is-enabled --quiet yap-old.service",
      "systemctl --user is-active --quiet yap-old.service",
      "systemctl --user daemon-reload",
    ]);
  });

  it("moves a loaded launchd agent: unload, rewrite the Label, load, /health", async () => {
    const dir = await instance();
    writeName(dir, "old");
    const old = installedService(dir, "old", "darwin");
    vi.stubEnv("FAKE_LOADED", "1");

    const result = await renameInstance(dir, "new", "darwin");
    expect(result.service).toEqual({ from: "tools.yap.old", to: "tools.yap.new" });
    expect(existsSync(old)).toBe(false);
    const plist = readFileSync(plistPath("new"), "utf8");
    expect(plist).toContain("<key>Label</key><string>tools.yap.new</string>");
    expect(plist).toContain(`<key>WorkingDirectory</key><string>${dir}</string>`);
    expect(calls()).toEqual([
      "launchctl list tools.yap.old",
      `launchctl unload -w ${old}`,
      `launchctl load -w ${plistPath("new")}`,
    ]);
  });

  it("moves a systemd drop-in folder along with the unit", async () => {
    const dir = await instance();
    writeName(dir, "old");
    installedService(dir, "old");
    mkdirSync(`${unitPath("old")}.d`);
    writeFileSync(join(`${unitPath("old")}.d`, "override.conf"), "[Service]\nEnvironment=X=1\n");
    await renameInstance(dir, "new", "linux");
    expect(existsSync(`${unitPath("old")}.d`)).toBe(false);
    expect(readFileSync(join(`${unitPath("new")}.d`, "override.conf"), "utf8")).toContain("X=1");
  });

  it("moves onto a path that is the same file (a case-insensitive disk) without losing it", async () => {
    const dir = await instance("MyYap");
    installedService(dir, "MyYap", "darwin");
    // A symlink stands in for a case-insensitive disk: both names reach one file.
    symlinkSync(plistPath("MyYap"), plistPath("myyap"));
    const result = await renameInstance(dir, "myyap", "darwin");
    expect(result.service).toEqual({ from: "tools.yap.MyYap", to: "tools.yap.myyap" });
    expect(readFileSync(plistPath("myyap"), "utf8")).toContain("<string>tools.yap.myyap</string>");
    expect(existsSync(plistPath("MyYap"))).toBe(false);
  });

  it("changes nothing when systemctl cannot run at all", async () => {
    const dir = await instance();
    writeName(dir, "old");
    installedService(dir, "old");
    rmSync(join(bin, "systemctl"));
    vi.stubEnv("PATH", bin);
    const err = await errorOf(renameInstance(dir, "new", "linux"));
    expect(err.message).toContain("nothing was changed");
    expect(existsSync(unitPath("old"))).toBe(true);
    expect(readName(dir)).toBe("old");
  });

  it("leaves a service under the old name that runs another folder alone", async () => {
    const dir = await instance();
    writeName(dir, "old");
    installedService(await instance("elsewhere"), "old");
    expect((await renameInstance(dir, "new", "linux")).service).toBeNull();
    expect(existsSync(unitPath("old"))).toBe(true);
    expect(existsSync(unitPath("new"))).toBe(false);
  });

  it("refuses before changing anything when the new name's service exists", async () => {
    const dir = await instance();
    writeName(dir, "old");
    installedService(dir, "old");
    installedService(await instance("other"), "taken");
    const err = await errorOf(renameInstance(dir, "taken", "linux"));
    expect(err.code).toBe("refused");
    expect(err.message).toContain("yap-taken.service already exists");
    expect(readName(dir)).toBe("old");
    expect(existsSync(unitPath("old"))).toBe(true);
    expect(calls()).toEqual([]);

    // Taken by another folder, it refuses even with nothing to move.
    rmSync(unitPath("old"));
    await errorOf(renameInstance(dir, "taken", "linux"));
    expect(readName(dir)).toBe("old");
  });

  it("moves the folder-named service an unnamed instance was given before names", async () => {
    const dir = await instance("Legacy_Box");
    installedService(dir, "Legacy_Box");
    const result = await renameInstance(dir, "legacy-box", "linux");
    expect(result).toEqual({
      name: "legacy-box",
      previous: null,
      service: { from: "yap-Legacy_Box.service", to: "yap-legacy-box.service" },
    });
    expect(existsSync(unitPath("legacy-box"))).toBe(true);
  });

  it("keeps a service already under the new name that runs this folder", async () => {
    const dir = await instance("box");
    installedService(dir, "box");
    expect((await renameInstance(dir, "box", "linux")).service).toBeNull();
    expect(existsSync(unitPath("box"))).toBe(true);
    expect(readName(dir)).toBe("box");
  });

  it("says what state a failed move left, rolls nothing back, and finishes on a second run", async () => {
    const dir = await instance();
    writeName(dir, "old");
    installedService(dir, "old");
    vi.stubEnv("FAKE_ENABLED", "1");
    vi.stubEnv("FAKE_ACTIVE", "1");
    vi.stubEnv("FAKE_FAIL", "enable --now");

    const err = await errorOf(renameInstance(dir, "new", "linux"));
    expect(err.message).toContain("`systemctl --user enable --now yap-new.service` failed: simulated failure");
    expect(err.message).toContain("Nothing was rolled back.");
    expect(err.message).toContain("  done:     systemctl --user disable --now yap-old.service");
    expect(err.message).toContain("  done:     systemctl --user daemon-reload");
    expect(err.message).toContain("  not done: systemctl --user enable --now yap-new.service");
    expect(err.message).toContain(`${unitPath("old")} is gone; ${unitPath("new")} exists.`);
    expect(err.message).toContain("run `yap rename new` again");
    expect(readName(dir)).toBe("old");

    // Done by hand, then rename again: the unit under the new name is this instance's.
    vi.stubEnv("FAKE_FAIL", "");
    expect((await renameInstance(dir, "new", "linux")).service).toBeNull();
    expect(readName(dir)).toBe("new");
  });

  it("fails the move when /health does not answer after the start", async () => {
    const dir = await instance();
    writeFileSync(join(dir, ".env"), "YAP_PORT=1\n");
    writeName(dir, "old");
    installedService(dir, "old");
    vi.stubEnv("FAKE_ACTIVE", "1");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pending = errorOf(renameInstance(dir, "new", "linux"));
      await vi.runAllTimersAsync();
      const err = await pending;
      expect(err.message).toContain("has not answered after 15s");
      expect(err.message).toContain("  done:     systemctl --user start yap-new.service");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(asRoot)("yap daemon names its service after the instance", () => {
  it("installs yap-<name>.service for a named instance", async () => {
    const dir = await instance();
    writeName(dir, "box");
    await cmdDaemon(dir, ["install"]);
    expect(readFileSync(unitPath("box"), "utf8")).toContain("Description=Yap instance box");
    await cmdDaemon(dir, ["uninstall"]);
    expect(existsSync(unitPath("box"))).toBe(false);
  });

  it("asks for a name on an unnamed instance in a terminal, and takes the default without one", async () => {
    const dir = await instance("Asked Box");
    const { prompter, shown } = streams(["chosen"]);
    await cmdDaemon(dir, ["install"], { asker: prompter });
    expect(shown()).toBe("This instance has no name yet. Name [asked-box]: ");
    expect(readName(dir)).toBe("chosen");
    expect(existsSync(unitPath("chosen"))).toBe(true);

    const other = await instance("Quiet Box");
    await cmdDaemon(other, ["install"]);
    expect(readName(other)).toBe("quiet-box");
    expect(out.join("\n")).toContain("This instance has no name yet; naming it quiet-box");
  });

  it("names an unnamed instance with --name, and refuses a different --name on a named one", async () => {
    const dir = await instance();
    await cmdDaemon(dir, ["install", "--name", "flagged"]);
    expect(readName(dir)).toBe("flagged");
    expect(existsSync(unitPath("flagged"))).toBe(true);
    await cmdDaemon(dir, ["install", "--name", "flagged"]); // its own name is fine

    const err = await errorOf(cmdDaemon(dir, ["install", "--name", "other"]));
    expect(err.code).toBe("usage");
    expect(err.message).toContain("yap rename other");
    expect(existsSync(unitPath("other"))).toBe(false);
  });

  it("names nothing when there is no server to run", async () => {
    const dir = await instance();
    rmSync(join(dir, "node_modules"), { recursive: true });
    expect((await errorOf(cmdDaemon(dir, ["install"]))).code).toBe("not_found");
    expect(readName(dir)).toBeNull();
  });

  it("refuses to overwrite a service of that name that runs another folder", async () => {
    const dir = await instance();
    writeName(dir, "shared");
    const theirs = installedService(await instance("theirs"), "shared");
    const before = readFileSync(theirs, "utf8");
    const err = await errorOf(cmdDaemon(dir, ["install"]));
    expect(err.code).toBe("refused");
    expect(readFileSync(theirs, "utf8")).toBe(before);
    expect((await errorOf(cmdDaemon(dir, ["uninstall"]))).code).toBe("refused");
    expect(existsSync(theirs)).toBe(true);
  });

  it("uninstalls a service named by the old --name rule on an unnamed instance", async () => {
    const dir = await instance();
    installedService(dir, "Prod_Box");
    await cmdDaemon(dir, ["uninstall", "--name", "Prod_Box"]);
    expect(existsSync(unitPath("Prod_Box"))).toBe(false);
    expect(readName(dir)).toBeNull();
  });

  it("uninstalls the folder-named service on an unnamed instance, naming nothing", async () => {
    const dir = await instance("old-style");
    installedService(dir, "old-style");
    await cmdDaemon(dir, ["uninstall"]);
    expect(existsSync(unitPath("old-style"))).toBe(false);
    expect(readName(dir)).toBeNull();
  });
});

describe.skipIf(asRoot)("ensureName (what upgrade runs first)", () => {
  it("keeps an existing name and asks nothing", async () => {
    const dir = await instance();
    writeName(dir, "kept");
    const { prompter, shown } = streams([]);
    expect(await ensureName(dir, { asker: prompter })).toBe("kept");
    expect(shown()).toBe("");
  });

  it("names through rename, so a folder-named service moves with it", async () => {
    const dir = await instance("Old_Box");
    installedService(dir, "Old_Box");
    expect(await ensureName(dir, { yes: true })).toBe("old-box");
    expect(existsSync(unitPath("old-box"))).toBe(true);
    expect(existsSync(unitPath("Old_Box"))).toBe(false);
  });
});

describe("yap status shows the name", () => {
  it("or that there is none, with the command that sets one", async () => {
    const dir = await instance();
    await cmdStatus(dir);
    expect(out[0]).toBe("name       (none): run yap rename <name>");
    setJsonMode(true);
    const unnamed: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (unnamed.push(String(chunk)), true));
    await cmdStatus(dir);
    expect(JSON.parse(unnamed.join("")).name).toBeNull();
    write.mockRestore();
    setJsonMode(false);

    writeName(dir, "shown");
    out.length = 0;
    await cmdStatus(dir);
    expect(out[0]).toBe("name       shown");

    setJsonMode(true);
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (written.push(String(chunk)), true));
    await cmdStatus(dir);
    expect(JSON.parse(written.join("")).name).toBe("shown");
  });
});

describe("the folder a service runs", () => {
  it("is the last WorkingDirectory, unquoted, or the plist's, unescaped", () => {
    expect(serviceFolder("WorkingDirectory=/srv/a\nWorkingDirectory=/srv/b\n")).toBe("/srv/b");
    expect(serviceFolder('WorkingDirectory="/srv/my box"\n')).toBe("/srv/my box");
    expect(serviceFolder("WorkingDirectory=-/srv/c\n")).toBe("/srv/c");
    expect(serviceFolder("<key>WorkingDirectory</key><string>/srv/a&amp;b</string>")).toBe("/srv/a&b");
    expect(serviceFolder("[Service]\n")).toBeNull();
  });
});

describe("unit generation carries the name", () => {
  it("in the systemd Description and the launchd Label", () => {
    expect(systemdUnit("/srv/a", "/srv/a/e.js", "box")).toContain("Description=Yap instance box");
    expect(launchdPlist("/srv/a", "/srv/a/e.js", "box")).toContain("<string>tools.yap.box</string>");
  });
});
