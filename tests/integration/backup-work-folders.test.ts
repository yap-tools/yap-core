/**
 * Where backup, restore and the partial migration keep their work files:
 * <instance>/.yap/tmp/, never the OS temp dir, and nothing left behind.
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { storeBackup } from "../../src/backup/auto.js";
import { runBackup, runRestore } from "../../src/backup/run.js";
import type { BackupSink } from "../../src/backup/sink.js";
import { createBlobStore } from "../../src/blob/index.js";
import type { YapConfig } from "../../src/config.js";
import { createDb } from "../../src/db/index.js";
import { makeWorkFolder, removeStaleWorkFolders } from "../../src/instance/work.js";

/** What restore and its migration were handed, recorded on the way through. */
const seen = vi.hoisted(() => ({ archives: [] as string[], migrations: [] as string[] }));

vi.mock("../../src/backup/import.js", async (original) => {
  const real = await original<typeof import("../../src/backup/import.js")>();
  return {
    importArchive: (opts: Parameters<typeof real.importArchive>[0]) => {
      seen.archives.push(opts.archivePath);
      return real.importArchive(opts);
    },
  };
});

vi.mock("drizzle-orm/better-sqlite3/migrator", async (original) => {
  const real = await original<typeof import("drizzle-orm/better-sqlite3/migrator")>();
  return {
    migrate: (...args: Parameters<typeof real.migrate>) => {
      seen.migrations.push((args[1] as { migrationsFolder: string }).migrationsFolder);
      return real.migrate(...args);
    },
  };
});

const BUILD = { version: "0.0.0", commit: null };
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let envBefore: NodeJS.ProcessEnv;
const workRoot = (): string => join(dir, ".yap", "tmp");
const leftOver = (): string[] => (existsSync(workRoot()) ? readdirSync(workRoot()) : []);

/** A folder under .yap/tmp last touched `age` ms ago, with a file in it. */
function plant(name: string, age: number): string {
  const path = join(workRoot(), name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "archive"), "x");
  const at = new Date(Date.now() - age);
  utimesSync(path, at, at);
  return path;
}

beforeEach(async () => {
  seen.archives.length = 0;
  seen.migrations.length = 0;
  dir = mkdtempSync(join(tmpdir(), "yap-work-inst-"));
  writeFileSync(
    join(dir, ".env"),
    [
      `YAP_SYSADMIN_KEY=sysadmin-key-0123456789`,
      `YAP_MASTER_KEY=${randomBytes(32).toString("base64")}`,
      `YAP_PORT=39872`,
      `YAP_SQLITE_PATH=${join(dir, "data", "yap.db")}`,
      `YAP_BLOB_FS_ROOT=${join(dir, "data", "blobs")}`,
      `YAP_BACKUP_FS_ROOT=${join(dir, "data", "backups")}`,
      "",
    ].join("\n"),
  );
  const db = await createDb({ dialect: "sqlite", path: join(dir, "data", "yap.db") });
  await db.migrate();
  await db.close();
  envBefore = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith("YAP_") && k !== "YAP_NO_UPDATE_NOTICE") delete process.env[k];
  process.env.YAP_ENV_FILE = join(dir, ".env");
  // Anything still reaching for the OS temp dir fails.
  process.env.TMPDIR = join(dir, "no-such-tmp");
  seen.migrations.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, envBefore);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function backupInto(store: BackupSink["store"]): Promise<void> {
  const db = await createDb({ dialect: "sqlite", path: join(dir, "data", "yap.db") });
  const blob = await createBlobStore({
    blob: { driver: "fs", root: join(dir, "data", "blobs") },
    masterKey: Buffer.alloc(32),
    baseUrl: "http://localhost:0",
  } as YapConfig);
  const sink = { driver: "fs", store, describe: () => "test" } as unknown as BackupSink;
  try {
    await storeBackup({ db, blob, sink, build: BUILD, instanceDir: dir }, "manual");
  } finally {
    await db.close();
  }
}

describe("backup work folder", () => {
  it("is under .yap/tmp/, private, and gone once the sink has the archive", async () => {
    let work = "";
    await backupInto(async (_name, src) => {
      work = dirname(src);
      expect(existsSync(src)).toBe(true);
      expect(statSync(work).mode & 0o077).toBe(0);
      expect(statSync(workRoot()).mode & 0o777).toBe(0o700);
    });
    expect(dirname(work)).toBe(workRoot());
    expect(existsSync(work)).toBe(false);
    expect(leftOver()).toEqual([]);
  });

  it("is removed when the sink fails", async () => {
    let work = "";
    await expect(
      backupInto(async (_name, src) => {
        work = dirname(src);
        throw new Error("sink is full");
      }),
    ).rejects.toThrow("sink is full");
    expect(dirname(work)).toBe(workRoot());
    expect(leftOver()).toEqual([]);
  });

  it("removes a stale folder first, with --out too", async () => {
    const stale = plant("yap-backup-crashed", 2 * DAY);
    await runBackup(dir, ["--out", join(dir, "out.tar.gz")]);
    expect(existsSync(stale)).toBe(false);

    const again = plant("yap-restore-crashed", 2 * DAY);
    await runBackup(dir, []);
    expect(existsSync(again)).toBe(false);
  });
});

describe("restore work folder", () => {
  it("holds the downloaded archive and the partial migration, and is gone afterwards", async () => {
    await runBackup(dir, []);
    seen.migrations.length = 0;
    const stale = plant("yap-migrate-to-crashed", 2 * DAY);

    await runRestore(dir, ["--latest"]);

    expect(seen.archives).toHaveLength(1);
    expect(dirname(dirname(seen.archives[0]!))).toBe(workRoot());
    expect(seen.migrations).toHaveLength(1);
    expect(dirname(seen.migrations[0]!)).toBe(workRoot());
    expect(existsSync(stale)).toBe(false);
    expect(leftOver()).toEqual([]);
  });

  it("is removed when the import fails", async () => {
    const { writeArchiveRaw, readManifest } = await import("../../src/backup/format.js");
    await runBackup(dir, ["--out", join(dir, "good.tar.gz")]);
    const manifest = await readManifest(join(dir, "good.tar.gz"));
    mkdirSync(join(dir, "data", "backups"), { recursive: true });
    const name = "yap-backup-20260101T000000Z-manual.tar.gz";
    await writeArchiveRaw(join(dir, "data", "backups", name), { ...manifest, entries: [] }, [
      { name: "db/users.jsonl", bytes: Buffer.from("{not json}\n") },
    ]);

    await expect(runRestore(dir, [name])).rejects.toThrow();

    expect(dirname(dirname(seen.archives[0]!))).toBe(workRoot());
    expect(leftOver()).toEqual([]);
  });
});

describe("work folders", () => {
  it("leaves no .yap/ behind when it had to make one", () => {
    const work = makeWorkFolder(dir, "backup");
    work.remove();
    expect(existsSync(join(dir, ".yap"))).toBe(false);
  });

  it("keeps .yap/ and other work in progress", () => {
    mkdirSync(join(dir, ".yap"));
    const first = makeWorkFolder(dir, "backup");
    const second = makeWorkFolder(dir, "restore");
    first.remove();
    expect(existsSync(second.path)).toBe(true);
    second.remove();
    expect(existsSync(join(dir, ".yap"))).toBe(true);
    expect(existsSync(workRoot())).toBe(false);
  });

  it("removes only its own folders, and only after a day", () => {
    const stale = plant("yap-backup-old", DAY + 60_000);
    const recent = plant("yap-backup-new", DAY - 60_000);
    const other = plant("operators-own", 30 * DAY);
    const target = join(dir, "linked");
    mkdirSync(target);
    symlinkSync(target, join(workRoot(), "yap-backup-link"));

    removeStaleWorkFolders(dir);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(target)).toBe(true);
  });

  it("does not sweep through a symlinked tmp/", () => {
    const elsewhere = join(dir, "elsewhere");
    const old = join(elsewhere, "yap-backup-old");
    mkdirSync(old, { recursive: true });
    utimesSync(old, new Date(0), new Date(0));
    mkdirSync(join(dir, ".yap"));
    symlinkSync(elsewhere, workRoot());

    removeStaleWorkFolders(dir);

    expect(existsSync(old)).toBe(true);
  });

  it("does nothing without a .yap/tmp/", () => {
    expect(() => removeStaleWorkFolders(dir)).not.toThrow();
  });
});
