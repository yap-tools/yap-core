/**
 * `--json` on every command, through the real entry: stdout holds exactly one
 * parseable document and everything else a command says goes to stderr; a
 * failure is one `{"error": …}` line on stderr with its code, and exits 2 for
 * a usage error, 1 for any other.
 *
 * npm and the vendored server are fakes: a stub `npm` on PATH writes a fake
 * yap-core package (and prints npm-like noise on stdout), whose entry serves
 * /health and POST /v1/users, passes or refuses `preflight` and `check`, and answers
 * anything else with a line on stdout — noise that must never reach the
 * parent's stdout under --json. The users commands talk to a fake API.
 */
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { initInstance } from "../../src/cli/init.js";
import { defaultName } from "../../src/cli/name.js";
import { createDb } from "../../src/db/index.js";
import { readBuildInfo } from "../../src/instance/version.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yap-cli-json-"));
  tempDirs.push(dir);
  return dir;
}

/** Instances a test started; stopped after it, whatever happened. */
const started: string[] = [];

afterEach(async () => {
  for (const dir of started.splice(0)) await yap(["stop"], dir);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

async function yap(args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<Result> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("YAP_") && !k.startsWith("FAKE_"))),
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

/** The one document on stdout; fails the test if stdout holds anything else. */
function doc(r: Result): any {
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
}

/** The error line on stderr (the last line), with stdout empty. */
function failure(r: Result, exit: number): { code: string; message: string; details?: any } {
  expect(r.code, r.stderr).toBe(exit);
  expect(r.stdout).toBe("");
  const last = r.stderr.trimEnd().split("\n").pop()!;
  const parsed = JSON.parse(last) as { error: { code: string; message: string; details?: unknown } };
  expect(Object.keys(parsed)).toEqual(["error"]);
  return parsed.error as { code: string; message: string; details?: any };
}

const FAKE_SERVER = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
const args = process.argv.slice(2);
appendFileSync("calls.log", JSON.stringify(args) + "\\n");
const env = Object.fromEntries(
  (existsSync(".env") ? readFileSync(".env", "utf8") : "").split("\\n").filter((l) => l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
if (args[0] === "serve") {
  console.log("serving");
  createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") return res.end('{"ok":true}');
      if (req.method === "POST" && req.url === "/v1/users") {
        res.statusCode = 201;
        const { name } = JSON.parse(body);
        return res.end(JSON.stringify({ user: { id: "u1", name }, personalSpaceId: "s1", initialKey: { key: "yap_user_key" } }));
      }
      res.statusCode = 404;
      res.end('{"error":{"code":"not_found","message":"no route"}}');
    });
  }).listen(Number(env.YAP_PORT));
} else if (args[0] === "check") {
  console.log(process.env.FAKE_CHECK_EXIT ? "database  FAILED  fake" : "check passed");
  process.exit(Number(process.env.FAKE_CHECK_EXIT ?? 0));
} else if (args[0] === "preflight") {
  console.log("preflight passed: fake");
  process.exit(Number(process.env.FAKE_PREFLIGHT_EXIT ?? 0));
} else {
  // A server on this version sends its progress to stderr under --json.
  (args.includes("--json") ? console.error : console.log)("fake " + args.join(" "));
  if (args.includes("--json")) process.stdout.write(JSON.stringify({ fake: true, args }) + "\\n");
}
`;

const FAKE_NPM = `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const at = args.indexOf("--prefix");
const pkg = join(at >= 0 ? args[at + 1] : process.cwd(), "node_modules", "yap-core");
for (const sub of ["backup", "db", "cli", "check"]) mkdirSync(join(pkg, "dist", sub), { recursive: true });
writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: process.env.FAKE_NPM_VERSION || "1.2.3", type: "module" }));
writeFileSync(join(pkg, "dist", "index.js"), process.env.FAKE_SERVER_SOURCE);
for (const marker of ["backup/run.js", "db/preflight.js", "cli/output.js", "check/run.js"]) writeFileSync(join(pkg, "dist", marker), "");
console.log("added 1 package in 0.1s");
`;

/** Env that puts the fake npm first on PATH. */
function fakeNpmEnv(extra: Record<string, string> = {}): Record<string, string> {
  const bin = tempDir();
  writeFileSync(join(bin, "npm"), FAKE_NPM);
  chmodSync(join(bin, "npm"), 0o755);
  return { PATH: `${bin}:${process.env.PATH}`, FAKE_SERVER_SOURCE: FAKE_SERVER, ...extra };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

describe("--json output", () => {
  it("version and help are data", async () => {
    const dir = tempDir();
    // Run from src/, so the commit is whatever the checkout's last build recorded.
    expect(doc(await yap(["version", "--json"], dir))).toEqual(readBuildInfo(ROOT));

    const all = doc(await yap(["--json", "help"], dir));
    const status = all.find((c: { name: string }) => c.name === "status");
    expect(status).toEqual({ name: "status", group: "Run", usage: [{ form: "status" }], summary: expect.any(String) });
    expect(all.find((c: { name: string }) => c.name === "version").group).toBeNull();
    expect(all.some((c: { name: string }) => c.name === "spaces")).toBe(false);

    const one = doc(await yap(["help", "users", "--json"], dir));
    expect(one).toHaveLength(1);
    expect(one[0].name).toBe("users");
    expect(doc(await yap(["status", "--help", "--json"], dir))[0].name).toBe("status");
  });

  it("init scaffolds and installs, with npm's output on stderr", async () => {
    const bare = tempDir();
    const noInstall = doc(await yap(["init", "--no-install", "--json"], bare));
    expect(noInstall).toEqual({
      name: defaultName(bare),
      envPath: join(bare, ".env"),
      sysadminKey: expect.stringMatching(/^yap_sys_/),
      db: "sqlite",
      storage: "fs",
      port: 8787,
      baseUrl: null,
      installed: null,
      checked: null,
    });

    const dir = tempDir();
    const r = await yap(["init", "--json"], dir, fakeNpmEnv());
    expect(doc(r).installed).toEqual({ version: "1.2.3", source: "release", ref: null, commit: null });
    expect(doc(r).checked).toBe(true);
    expect(r.stderr).toContain("check passed");
    expect(r.stderr).toContain("added 1 package");
    expect(r.stderr).toContain("Installing the Yap server");
  });

  it("init exits 1 when the installed server's check fails, keeping the .env", async () => {
    const dir = tempDir();
    const failed = failure(await yap(["init", "--json"], dir, fakeNpmEnv({ FAKE_CHECK_EXIT: "1" })), 1);
    expect(failed.code).toBe("refused");
    expect(failed.message).toContain("the check failed");
    expect(failed.message).toContain("run `yap check` again");
    expect(existsSync(join(dir, ".env"))).toBe(true);

    const human = await yap(["init"], tempDir(), fakeNpmEnv({ FAKE_CHECK_EXIT: "1" }));
    expect(human.code).toBe(1);
    expect(human.stdout).toContain("database  FAILED  fake");
    expect(human.stderr).toContain("yap: the check failed (see above)");
  });

  it("create stops before start when the check fails", async () => {
    const dir = join(tempDir(), "inst");
    const r = await yap(["create", dir, "--port", String(await freePort())], tempDir(), fakeNpmEnv({ FAKE_CHECK_EXIT: "1" }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("then `yap start`");
    const calls = readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)[0]);
    expect(calls).toEqual(["check"]);
    expect(existsSync(join(dir, ".yap", "yap.pid"))).toBe(false);
  });

  it("create leaves out init's next steps, which it carries out itself", async () => {
    const env = fakeNpmEnv();
    const init = await yap(["init"], tempDir(), env);
    expect(init.code, init.stderr).toBe(0);
    expect(init.stdout).toContain("check passed\n\nNext steps (from the instance directory, or with --dir):\n  yap start ");
    expect(init.stdout).toContain("\n  yap users create <name> ");

    const dir = join(tempDir(), "inst");
    const create = await yap(["create", dir, "--port", String(await freePort())], tempDir(), env);
    started.push(dir);
    expect(create.code, create.stderr).toBe(0);
    expect(create.stdout).not.toContain("Next steps");
    expect(create.stdout).toMatch(/check passed\n\nstarted \(pid /);
    expect(create.stdout).toContain(`Instance ready in ${dir}.`);
  });

  it(
    "create, status, logs, upgrade, daemon and stop on a running instance",
    async () => {
      const home = tempDir();
      const dir = join(tempDir(), "inst");
      const port = await freePort();
      const env = fakeNpmEnv({ HOME: home });

      const create = await yap(["create", dir, "--port", String(port), "--name", "prod", "--user", "Ann", "--json"], tempDir(), env);
      started.push(dir);
      expect(doc(create)).toEqual({
        name: "prod",
        dir,
        url: `http://localhost:${port}`,
        user: { id: "u1", name: "Ann" },
        personalSpaceId: "s1",
        key: "yap_user_key",
      });
      expect(create.stderr).toContain("added 1 package");
      expect(create.stderr).toContain("started (pid");

      const status = doc(await yap(["status", "--json"], dir, env));
      expect(status).toEqual({
        name: "prod",
        instance: expect.stringContaining("inst"),
        server: { version: "1.2.3", source: "release", ref: null, commit: null },
        process: { running: true, pid: expect.any(Number), manager: "pid", unit: null },
        health: { ok: true, status: 200, url: `http://localhost:${port}/health` },
        notes: [],
      });

      // A note is in the document and, as progress, on stderr.
      mkdirSync(join(dir, ".yap"), { recursive: true });
      writeFileSync(join(dir, ".yap", "credentials.json"), "{}");
      const noted = await yap(["status", "--json"], dir, env);
      expect(doc(noted).notes).toEqual([expect.stringContaining("credentials.json")]);
      expect(noted.stderr).toContain("note: .yap/credentials.json");
      rmSync(join(dir, ".yap", "credentials.json"));

      const logs = doc(await yap(["logs", "-n", "5", "--json"], dir));
      expect(logs).toEqual({ lines: ["serving"] });

      const check = await yap(["upgrade", "--check", "--json"], dir, { ...env, FAKE_NPM_VERSION: "2.0.0" });
      expect(doc(check)).toEqual({
        from: "1.2.3",
        fromCommit: null,
        to: "2.0.0",
        toCommit: null,
        source: "release",
        changed: false,
        restarted: false,
        backedUp: false,
        checkOnly: true,
      });
      // The staged build's own stdout is progress here.
      expect(check.stderr).toContain("preflight passed: fake");

      const refused = await yap(["upgrade", "--json"], dir, { ...env, FAKE_NPM_VERSION: "2.0.0", FAKE_PREFLIGHT_EXIT: "1" });
      expect(failure(refused, 1)).toMatchObject({ code: "refused", message: expect.stringContaining("cannot start") });

      const upgrade = await yap(["upgrade", "--json"], dir, { ...env, FAKE_NPM_VERSION: "2.0.0" });
      expect(doc(upgrade)).toEqual({
        from: "1.2.3",
        fromCommit: null,
        to: "2.0.0",
        toCommit: null,
        source: "release",
        changed: true,
        restarted: true,
        backedUp: true,
        checkOnly: false,
      });
      expect(upgrade.stderr).toContain("fake backup --trigger pre-upgrade");
      expect(upgrade.stderr).toContain("restarting…");

      const unit = join(home, ".config", "systemd", "user", "yap-prod.service");
      const install = doc(await yap(["daemon", "install", "--json"], dir, env));
      expect(install).toEqual({ path: unit, activate: expect.arrayContaining(["systemctl --user daemon-reload"]) });
      const uninstall = doc(await yap(["daemon", "uninstall", "--json"], dir, env));
      expect(uninstall).toEqual({ path: unit, deactivate: ["systemctl --user disable --now yap-prod.service"] });

      const stop = doc(await yap(["stop", "--json"], dir));
      expect(stop).toEqual({ pid: expect.any(Number) });
      started.splice(0);

      const start = doc(await yap(["start", "--json"], dir));
      started.push(dir);
      expect(start).toEqual({ pid: expect.any(Number), url: `http://localhost:${port}` });
    },
    90_000,
  );

  it("refuses --json where there is no single document", async () => {
    const dir = tempDir();
    for (const args of [["--json"], ["serve", "--json"], ["logs", "-f", "--json"], ["status", "--json=yes"]]) {
      expect(failure(await yap(args, dir), 2).code, args.join(" ")).toBe("usage");
    }
  });
});

/** A fake instance API; every route the users commands use. */
async function fakeApi(): Promise<{ url: string; close(): Promise<void> }> {
  const json = (res: ServerResponse, status: number, body?: unknown) => {
    res.statusCode = status;
    if (body === undefined) return res.end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };
  const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
    "GET /v1/users": (_q, s) => json(s, 200, { data: [{ id: "u1", name: "Ann" }], nextCursor: null }),
    "POST /v1/users": (_q, s) => json(s, 201, { user: { id: "u2", name: "Bea" }, personalSpaceId: "s2", initialKey: { key: "yap_k" } }),
    "GET /v1/users/u1": (_q, s) => json(s, 200, { id: "u1", name: "Ann" }),
    "PATCH /v1/users/u1": (_q, s) => json(s, 200, { id: "u1", name: "Ann", email: "ann@example.com" }),
    "DELETE /v1/users/u1": (_q, s) => json(s, 204),
    "GET /v1/users/u1/keys": (_q, s) => json(s, 200, { data: [{ id: "k1", name: "laptop" }] }),
    "POST /v1/users/u1/keys": (_q, s) => json(s, 201, { id: "k2", name: "phone", key: "yap_secret" }),
    "DELETE /v1/users/u1/keys/k1": (_q, s) => json(s, 204),
    "GET /v1/users/u1/oauth-grants": (_q, s) => json(s, 200, { data: [{ id: "g1" }] }),
    "DELETE /v1/users/u1/oauth-grants/g1": (_q, s) => json(s, 204),
    "GET /v1/spaces": (_q, s) => json(s, 401, { error: { code: "unauthorized", message: "sysadmin key refused here" } }),
  };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const route = routes[`${req.method} ${req.url}`];
      if (route) route(req, res);
      else json(res, 404, { error: { code: "not_found", message: "no such user" } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

describe("--json on the API commands", () => {
  it("prints the API's body as returned, and a refusal as an api error", async () => {
    const api = await fakeApi();
    try {
      const dir = tempDir();
      writeFileSync(join(dir, ".env"), `YAP_BASE_URL=${api.url}\nYAP_SYSADMIN_KEY=yap_sys_test\n`);
      const cases: Array<[string[], unknown]> = [
        [["users", "list"], { data: [{ id: "u1", name: "Ann" }], nextCursor: null }],
        [["users", "show", "u1"], { id: "u1", name: "Ann" }],
        [["users", "create", "Bea"], { user: { id: "u2", name: "Bea" }, personalSpaceId: "s2", initialKey: { key: "yap_k" } }],
        [["users", "update", "u1", "--email", "ann@example.com"], { id: "u1", name: "Ann", email: "ann@example.com" }],
        [["users", "delete", "u1", "--yes"], null],
        [["users", "keys", "list", "u1"], { data: [{ id: "k1", name: "laptop" }] }],
        [["users", "keys", "issue", "u1", "phone"], { id: "k2", name: "phone", key: "yap_secret" }],
        [["users", "keys", "revoke", "u1", "k1"], null],
        [["users", "connections", "list", "u1"], { data: [{ id: "g1" }] }],
        [["users", "connections", "revoke", "u1", "g1"], null],
        [["api", "GET", "/v1/users/u1"], { id: "u1", name: "Ann" }],
      ];
      for (const [args, body] of cases) {
        const r = await yap([...args, "--json"], dir);
        expect(r.stderr, args.join(" ")).toBe("");
        expect(doc(r), args.join(" ")).toEqual(body);
      }

      expect(failure(await yap(["users", "show", "nope", "--json"], dir), 1)).toEqual({
        code: "api",
        message: "no such user",
        details: { status: 404, code: "not_found" },
      });
      expect(failure(await yap(["api", "GET", "/v1/spaces", "--json"], dir), 1)).toEqual({
        code: "api",
        message: "sysadmin key refused here",
        details: { status: 401, code: "unauthorized" },
      });
    } finally {
      await api.close();
    }
  });
});

describe("errors under --json", () => {
  it("carries a code for each kind of failure, and exits 2 only for usage", async () => {
    const empty = tempDir();
    expect(failure(await yap(["nope", "--json"], empty), 2).code).toBe("usage");
    expect(failure(await yap(["logs", "--bogus", "--json"], empty), 2).code).toBe("usage");
    expect(failure(await yap(["--dir", "--json"], empty), 2).code).toBe("usage");
    expect(failure(await yap(["users", "delete", "u1", "--json"], empty), 2).code).toBe("usage");
    for (const args of [["version", "--bogus"], ["status", "extra"], ["start", "x"], ["stop", "x"], ["driver", "list", "x"]]) {
      expect(failure(await yap([...args, "--json"], empty), 2).code, args.join(" ")).toBe("usage");
    }

    expect(failure(await yap(["start", "--json"], empty), 1).code).toBe("not_found");
    expect(failure(await yap(["users", "list", "--json"], empty), 1).code).toBe("not_found");
    expect(failure(await yap(["status", "--dir", join(empty, "missing"), "--json"], empty), 1).code).toBe("not_found");

    expect(failure(await yap(["stop", "--json"], empty), 1).code).toBe("not_running");

    const closed = tempDir();
    writeFileSync(join(closed, ".env"), `YAP_BASE_URL=http://127.0.0.1:${await freePort()}\nYAP_SYSADMIN_KEY=yap_sys_test\n`);
    expect(failure(await yap(["users", "list", "--json"], closed), 1).code).toBe("unreachable");

    initInstance(empty);
    expect(failure(await yap(["init", "--no-install", "--json"], empty), 1).code).toBe("failed");
  });

  it("keeps the human form without --json, usage errors exiting 2", async () => {
    const r = await yap(["nope"], tempDir());
    expect(r).toEqual({ code: 2, stdout: "", stderr: 'yap: unknown command "nope" (see yap help)\n' });
    const stop = await yap(["stop"], tempDir());
    expect(stop).toEqual({ code: 1, stdout: "", stderr: "yap: not running (no live pid in .yap/yap.pid)\n" });
  });
});

describe("--json on the commands the vendored server runs", () => {
  /** An instance whose vendored server echoes its argv as JSON when given --json. */
  function vendored(supportsJson: boolean): string {
    const dir = tempDir();
    const dist = join(dir, "node_modules", "yap-core", "dist");
    mkdirSync(join(dist, "cli"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "yap-core", "package.json"), JSON.stringify({ version: "1.0.0", type: "module" }));
    writeFileSync(join(dist, "index.js"), FAKE_SERVER);
    if (supportsJson) writeFileSync(join(dist, "cli", "output.js"), "");
    return dir;
  }

  it("hands --json to the server, whose document comes back as stdout", async () => {
    const dir = vendored(true);
    for (const args of [["driver", "list"], ["backup"], ["restore", "x.tar.gz"]]) {
      const r = await yap([...args, "--json"], dir);
      expect(doc(r), args.join(" ")).toEqual({ fake: true, args: [...args, "--json"] });
    }
  });

  it("refuses --json up front when the installed server predates it", async () => {
    const dir = vendored(false);
    const error = failure(await yap(["driver", "list", "--json"], dir), 2);
    expect(error.code).toBe("usage");
    expect(error.message).toContain("yap upgrade");
    expect(existsSync(join(dir, "calls.log"))).toBe(false);
  });
});

describe("--json on the server side (in-process)", () => {
  /** A migrated instance with a user, served on a port nothing listens on. */
  async function migratedInstance(users: { id: string; email: string | null }[] = []): Promise<string> {
    const dir = tempDir();
    initInstance(dir, { port: await freePort() });
    const db = await createDb({ dialect: "sqlite", path: join(dir, "data", "yap.db") });
    if (users.length === 0) await db.migrate();
    else {
      await db.migrateTo(18);
      const now = "2026-01-01T00:00:00.000Z";
      await db.insertRows("users", users.map((u) => ({ ...u, name: u.id, created_at: now })));
    }
    await db.close();
    return dir;
  }

  it(
    "backup, backup list, restore, driver list and preflight print one document",
    async () => {
      const dir = await migratedInstance();
      const out = join(dir, "b.tar.gz");
      const backup = doc(await yap(["backup", "--out", out, "--json"], dir));
      expect(backup).toEqual({ name: "b.tar.gz", path: out, size: expect.any(Number) });
      expect(backup.size).toBeGreaterThan(0);

      const sunk = doc(await yap(["backup", "--json"], dir));
      expect(sunk).toEqual({ name: expect.stringMatching(/^yap-backup-.*-manual\.tar\.gz$/), sink: expect.any(String), size: expect.any(Number) });
      const list = doc(await yap(["backup", "list", "--json"], dir));
      expect(list).toEqual({ data: [{ name: sunk.name, trigger: "manual", bytes: sunk.size, ...readBuildInfo(ROOT) }] });

      const restore = await yap(["restore", out, "--json"], dir);
      expect(doc(restore)).toEqual({ restored: "b.tar.gz", from: out });
      expect(restore.stderr).toContain("restoring");

      expect(doc(await yap(["driver", "list", "--json"], dir))).toEqual({ data: [] });
      expect(doc(await yap(["preflight", "--json"], dir))).toEqual({ ok: true, refusals: [] });
    },
    60_000,
  );

  it("reports a refused preflight with its refusals", async () => {
    const dir = await migratedInstance([
      { id: "u1", email: "same@example.com" },
      { id: "u2", email: "same@example.com" },
    ]);
    const error = failure(await yap(["preflight", "--json"], dir), 1);
    expect(error.code).toBe("refused");
    expect(error.details.refusals).toEqual([expect.stringContaining("migration 0019_unique_user_email cannot be applied")]);
  });
});
