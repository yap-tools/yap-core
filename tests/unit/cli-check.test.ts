/**
 * `yap check` through the real entry, run from source (so in-process, as a
 * full server package runs it): SQLite and files on disk pass; an unreachable
 * Postgres, a blob store that cannot be written and an unreachable S3 fail
 * with exit 1, a `refused` error carrying the report, and no secret in what
 * is printed. Against a real Postgres when YAP_TEST_PG_URL is set (the CI
 * Postgres job).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";

import { initInstance } from "../../src/cli/init.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");
const PG_URL = process.env.YAP_TEST_PG_URL;

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yap-check-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function yap(args: string[], cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith("YAP_") || k === "YAP_NO_UPDATE_NOTICE")));
  try {
    const { stdout, stderr } = await run(TSX, [ENTRY, ...args], { cwd, env: env as NodeJS.ProcessEnv });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** The `{error}` line a failed `--json` run ends stderr with. */
function errorOf(r: { code: number; stdout: string; stderr: string }) {
  expect(r.code, r.stderr).toBe(1);
  expect(r.stdout).toBe("");
  return JSON.parse(r.stderr.trim().split("\n").pop()!).error as { code: string; message: string; details: any };
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  await new Promise((r) => server.close(r));
  return port;
}

/** An instance whose .env is the default one plus these lines (later lines win in Node's parser). */
function instanceWith(lines: string[] = []): string {
  const dir = tempDir();
  const { envPath } = initInstance(dir);
  if (lines.length > 0) writeFileSync(envPath, `\n${lines.join("\n")}\n`, { flag: "a" });
  return dir;
}

describe("yap check", () => {
  it("passes on SQLite and files on disk, and leaves no probe behind", async () => {
    const dir = instanceWith();
    const human = await yap(["check"], dir);
    expect(human.code, human.stderr).toBe(0);
    expect(human.stdout).toMatch(/^database {2}ok {6}sqlite: \.\/data\/yap\.db \(folder writable/m);
    expect(human.stdout).toMatch(/^storage {3}ok {6}fs: \.\/data\/blobs \(wrote, read and deleted a probe/m);
    expect(human.stdout).toContain("check passed");

    const json = await yap(["check", "--json"], dir);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      db: { ok: true, dialect: "sqlite", detail: expect.any(String) },
      storage: { ok: true, driver: "fs", detail: expect.any(String) },
      warnings: [],
    });
    expect(readdirSync(join(dir, "data", "blobs"))).toEqual([]);
    expect(existsSync(join(dir, "data", "yap.db"))).toBe(false);
  });

  it("fails on an unreachable Postgres, naming the error but not the password", async () => {
    const port = await closedPort();
    const dir = instanceWith(["YAP_DB=postgres", `YAP_DATABASE_URL=postgres://yap:hunter2-pw@127.0.0.1:${port}/yap`]);
    const error = errorOf(await yap(["check", "--json"], dir));
    expect(error.code).toBe("refused");
    expect(error.message).toContain("database:");
    expect(error.message).toContain("ECONNREFUSED");
    expect(error.details).toMatchObject({
      ok: false,
      db: { ok: false, dialect: "postgres" },
      storage: { ok: true, driver: "fs" },
      warnings: [],
    });
    const human = await yap(["check"], dir);
    expect(human.code).toBe(1);
    expect(human.stdout).toMatch(/^database {2}FAILED {2}postgres: could not use the database:/m);
    for (const text of [JSON.stringify(error), human.stdout, human.stderr]) expect(text).not.toContain("hunter2-pw");
  });

  it("fails when the blob store cannot be written", async () => {
    const dir = instanceWith(["YAP_BLOB_FS_ROOT=./blocked/blobs"]);
    writeFileSync(join(dir, "blocked"), "a file where a folder should be");
    const error = errorOf(await yap(["check", "--json"], dir));
    expect(error.code).toBe("refused");
    expect(error.message).toContain("storage: ./blocked/blobs: writing a probe failed");
    expect(error.details).toMatchObject({ ok: false, db: { ok: true }, storage: { ok: false, driver: "fs" } });
  });

  it("fails on an unreachable S3 endpoint without showing the secret", async () => {
    const port = await closedPort();
    const dir = instanceWith([
      "YAP_BLOB=s3",
      "YAP_S3_BUCKET=files",
      `YAP_S3_ENDPOINT=http://127.0.0.1:${port}`,
      "YAP_S3_ACCESS_KEY_ID=AKID",
      "YAP_S3_SECRET_ACCESS_KEY=s3-very-secret",
      "YAP_S3_FORCE_PATH_STYLE=true",
    ]);
    const r = await yap(["check", "--json"], dir);
    const error = errorOf(r);
    expect(error.message).toContain("storage: bucket files: writing a probe failed");
    expect(error.details.storage).toMatchObject({ ok: false, driver: "s3" });
    expect(r.stderr).not.toContain("s3-very-secret");
  }, 30_000);

  it("fails with the config error when the server would refuse the configuration", async () => {
    const dir = instanceWith(["YAP_DB=postgres", "YAP_DATABASE_URL="]);
    const error = errorOf(await yap(["check", "--json"], dir));
    expect(error.code).toBe("refused");
    expect(error.message).toContain("YAP_DATABASE_URL is required when YAP_DB=postgres");
  });

  it("fails when the SQLite folder is a file", async () => {
    const dir = instanceWith(["YAP_SQLITE_PATH=./blocked/yap.db"]);
    writeFileSync(join(dir, "blocked"), "a file where a folder should be");
    const error = errorOf(await yap(["check", "--json"], dir));
    expect(error.details.db).toMatchObject({ ok: false, detail: expect.stringContaining("is not a folder") });
  });

  it("hands the check to the installed server, and refuses one that predates it", async () => {
    const dir = instanceWith();
    const dist = join(dir, "node_modules", "yap-core", "dist");
    mkdirSync(join(dist, "cli"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "yap-core", "package.json"), JSON.stringify({ version: "0.8.0", type: "module" }));
    writeFileSync(join(dist, "cli", "output.js"), "");
    writeFileSync(join(dist, "index.js"), 'console.log("installed server got " + process.argv.slice(2).join(" "));\n');
    const old = await yap(["check"], dir);
    expect(old.code).toBe(2);
    expect(old.stderr).toContain("predates `yap check`");

    mkdirSync(join(dist, "check"));
    writeFileSync(join(dist, "check", "run.js"), "");
    const current = await yap(["check"], dir);
    expect(current.code, current.stderr).toBe(0);
    expect(current.stdout.trim()).toBe("installed server got check");
  });

  it("takes no arguments", async () => {
    const r = await yap(["check", "now"], instanceWith());
    expect(r.code).toBe(2);
  });
});

describe.skipIf(!PG_URL)("yap check against Postgres", () => {
  it("connects and reports the server version", async () => {
    const dir = instanceWith(["YAP_DB=postgres", `YAP_DATABASE_URL=${PG_URL}`]);
    const r = await yap(["check", "--json"], dir);
    expect(r.code, r.stderr).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.db).toEqual({ ok: true, dialect: "postgres", detail: expect.stringMatching(/^connected, PostgreSQL \d+/) });
    // A passing line is not scrubbed, so a short password (CI's is "yap") does not blank words in it.
    expect(report.storage.detail).toContain("under yap-check/");
  });

  it("warns, without failing, about a database with tables but no Yap migrations", async () => {
    const name = `yap_check_${process.pid}_${Date.now()}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${name}`);
      const url = new URL(PG_URL!);
      url.pathname = `/${name}`;
      const other = new pg.Client({ connectionString: url.toString() });
      await other.connect();
      await other.query("CREATE TABLE someone_elses (id int)");
      await other.end();

      const dir = instanceWith(["YAP_DB=postgres", `YAP_DATABASE_URL=${url.toString()}`]);
      const r = await yap(["check", "--json"], dir);
      expect(r.code, r.stderr).toBe(0);
      const report = JSON.parse(r.stdout);
      expect(report.ok).toBe(true);
      expect(report.db.detail).toContain("not empty, no Yap tables");
      expect(report.warnings).toEqual([expect.stringContaining("holds 1 table(s) but no Yap migrations")]);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
      await admin.end();
    }
  });
});
