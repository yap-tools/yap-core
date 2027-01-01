import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { exportBackup } from "../../src/backup/export.js";
import { readManifest } from "../../src/backup/format.js";
import { importArchive } from "../../src/backup/import.js";
import { createBlobStore } from "../../src/blob/index.js";
import type { YapConfig } from "../../src/config.js";
import type { Db } from "../../src/db/index.js";
import { describeEachAdapter, type Adapter } from "../helpers/adapters.js";

const BUILD = { version: "0.0.0", commit: "abc1234" };

/** Minimal config for an fs blob store rooted in a temp dir — the fs driver
 * only reads blob.root, masterKey and baseUrl. */
function blobConfig(root: string): YapConfig {
  return {
    blob: { driver: "fs", root },
    masterKey: Buffer.alloc(32),
    baseUrl: "http://localhost:0",
  } as YapConfig;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "yap-rt-"));
  dirs.push(d);
  return d;
};

const USER_ROW = {
  id: "u1",
  name: "ada",
  external_id: "ext-ada",
  denied_capabilities: '["manage_keys"]',
  email: "ada@example.com",
  provider_login_only: 1,
  created_at: "2026-01-01T00:00:00Z",
};

const SCHEDULE_ROW = {
  id: "sc1",
  bundle_id: "b1",
  service_id: "sv1",
  action: "fire",
  params: "{}",
  cron: "0 7 * * *",
  timezone: "Europe/Copenhagen",
  enabled: 1,
  owner_id: "u1",
  last_fired_at: null,
  last_run_id: "r1",
  last_error: null,
  last_skipped_at: null,
  created_at: "x",
  updated_at: "x",
};

const ARTIFACT_ROW = {
  id: "a1",
  bundle_id: "b1",
  name: "Board",
  description: "Items by status",
  html: "<!doctype html>\n<h1>Board 😀</h1>",
  created_at: "x",
  updated_at: "x",
};

const ASSET_ROW = { id: "as1", bundle_id: "b1", name: "chart.js", description: "", last_revision: 2, created_at: "x", updated_at: "x" };
const ASSET_REVISION_ROW = {
  id: "ar2",
  asset_id: "as1",
  revision: 2,
  mime_type: "text/javascript",
  size: 4,
  sha256: "0".repeat(64),
  storage_key: "k/assets/ar2",
  shareable: 1,
  source_bundle_id: "gone",
  source_asset_id: "gone-too",
  source_revision: 7,
  source_url: "https://cdn.example/chart.js",
  created_at: "x",
};
const ASSET_PIN_ROW = { id: "ap1", artifact_id: "a1", name: "chart.js", revision_id: "ar2" };

/** users + space + bundle + doc + artifact with a pinned asset revision (blob bytes "1+1;") + one finalized file row (blob bytes "hello" at k/f1)
 *  + a service with a schedule and the run it started. */
async function seed(db: Db, blobRoot: string): Promise<void> {
  const blob = await createBlobStore(blobConfig(blobRoot));
  await db.insertRows("users", [USER_ROW]);
  await db.insertRows("spaces", [
    {
      id: "s1",
      owner_id: "u1",
      name: "sp",
      description: "",
      keywords: "",
      context: "",
      personal: 0,
      created_at: "x",
      updated_at: "x",
    },
  ]);
  await db.insertRows("bundles", [
    { id: "b1", space_id: "s1", name: "bu", description: "", created_at: "x", updated_at: "x" },
  ]);
  await db.insertRows("bundle_docs", [
    { id: "d1", bundle_id: "b1", name: "instructions", content: "Follow these.", autoload: 1, created_at: "x", updated_at: "x" },
  ]);
  await db.insertRows("artifacts", [ARTIFACT_ROW]);
  await db.insertRows("artifact_assets", [ASSET_ROW]);
  await db.insertRows("artifact_asset_revisions", [ASSET_REVISION_ROW]);
  await db.insertRows("artifact_asset_pins", [ASSET_PIN_ROW]);
  await blob.put("k/assets/ar2", new TextEncoder().encode("1+1;"));
  await db.insertRows("files", [
    {
      id: "f1",
      bundle_id: "b1",
      space_id: "s1",
      owner_id: "u1",
      status: "finalized",
      name: "a.txt",
      mime_type: "text/plain",
      size: 5,
      storage_key: "k/f1",
      upload_consumed: 1,
      created_at: "x",
      finalized_at: "x",
    },
  ]);
  await blob.put("k/f1", new TextEncoder().encode("hello"));
  // A service, a schedule on it, and a run that schedule started: the import
  // has to insert them in that order for the foreign keys to hold.
  await db.insertRows("services", [
    {
      id: "sv1",
      bundle_id: "b1",
      name: "notify",
      description: "",
      driver: "http",
      params: "[]",
      pins: "{}",
      config_encrypted: "v1.x.y.z",
      created_at: "x",
      updated_at: "x",
    },
  ]);
  await db.insertRows("schedules", [SCHEDULE_ROW]);
  await db.insertRows("runs", [
    {
      id: "r1",
      bundle_id: "b1",
      service_id: "sv1",
      service_name: "notify",
      action: "fire",
      status: "succeeded",
      params: "{}",
      writes: "[]",
      created_at: "x",
      user_id: "u1",
      source: "schedule",
      schedule_id: "sc1",
    },
  ]);
}

describeEachAdapter("backup export", (adapter: Adapter) => {
  it("exports rows and blobs with an accurate manifest", async () => {
    const db = await adapter.makeDb();
    const work = tmp();
    await seed(db, join(work, "blobs"));
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));

    const out = join(work, "out.tar.gz");
    const manifest = await exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: out });

    expect(manifest.tables.users).toBe(1);
    expect(manifest.tables.files).toBe(1);
    expect(manifest.blobs).toEqual({ count: 2, bytes: 9 });
    expect(manifest.db.migrationIndex).toBe(db.journalLength() - 1);
    expect(manifest.db.dialect).toBe(adapter.dialect);
    expect(manifest.warnings).toEqual([]);
    expect((await readManifest(out)).trigger).toBe("manual");
    expect(await readManifest(out)).toMatchObject({ yapVersion: "0.0.0", yapCommit: "abc1234" });
    await db.close();
  });

  it("records a warning for a finalized file whose blob is missing", async () => {
    const db = await adapter.makeDb();
    const work = tmp();
    await seed(db, join(work, "blobs"));
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    await db.insertRows("files", [
      {
        id: "f2",
        bundle_id: "b1",
        space_id: "s1",
        owner_id: "u1",
        status: "finalized",
        name: "",
        mime_type: "",
        size: 0,
        storage_key: "gone",
        upload_consumed: 1,
        created_at: "x",
        finalized_at: "x",
      },
    ]);
    const manifest = await exportBackup({
      db,
      blob,
      trigger: "manual",
      build: BUILD,
      outPath: join(work, "o.tar.gz"),
    });
    expect(manifest.warnings).toHaveLength(1);
    expect(manifest.blobs.count).toBe(2);
    await db.close();
  });

  it("refuses to export a schema-less database", async () => {
    const db = await adapter.makeFreshDb();
    const work = tmp();
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    await expect(
      exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: join(work, "o.tar.gz") }),
    ).rejects.toThrow(/no schema/);
    await db.close();
  });
});

describeEachAdapter("backup import", (adapter: Adapter) => {
  it("round-trips all rows and blobs into a fresh database", async () => {
    const db = await adapter.makeDb();
    const work = tmp();
    await seed(db, join(work, "blobs"));
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    const out = join(work, "out.tar.gz");
    await exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: out });
    await db.close();

    const db2 = await adapter.makeFreshDb();
    const blob2 = await createBlobStore(blobConfig(join(work, "blobs2")));
    const result = await importArchive({ db: db2, blob: blob2, archivePath: out });
    expect(result.tables.users).toBe(1);

    const users = await db2.snapshotRead(async (read) => read("users"));
    expect(users).toEqual([USER_ROW]);
    const files = await db2.snapshotRead(async (read) => read("files"));
    expect(files).toHaveLength(1);
    const docs = await db2.snapshotRead(async (read) => read("bundle_docs"));
    expect(docs).toEqual([
      { id: "d1", bundle_id: "b1", name: "instructions", content: "Follow these.", autoload: 1, created_at: "x", updated_at: "x" },
    ]);
    expect(await db2.snapshotRead(async (read) => read("artifacts"))).toEqual([ARTIFACT_ROW]);
    expect(await db2.snapshotRead(async (read) => read("artifact_assets"))).toEqual([ASSET_ROW]);
    expect(await db2.snapshotRead(async (read) => read("artifact_asset_revisions"))).toEqual([ASSET_REVISION_ROW]);
    expect(await db2.snapshotRead(async (read) => read("artifact_asset_pins"))).toEqual([ASSET_PIN_ROW]);
    expect(await blob2.stat("k/assets/ar2")).toMatchObject({ size: 4 });
    expect(await blob2.stat("k/f1")).toMatchObject({ size: 5 });
    expect(await db2.snapshotRead(async (read) => read("schedules"))).toEqual([SCHEDULE_ROW]);
    const runs = await db2.snapshotRead(async (read) => read("runs"));
    expect(runs[0]).toMatchObject({ id: "r1", user_id: "u1", source: "schedule", schedule_id: "sc1" });

    // schema sits at the archive's index; a normal migrate() completes it
    await db2.migrate();
    expect(await db2.appliedMigrations()).toBe(db2.journalLength());
    await db2.close();
  });

  it("refuses a non-empty target without force and replaces it with force", async () => {
    const work = tmp();
    const db = await adapter.makeDb();
    await seed(db, join(work, "blobs"));
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    const out = join(work, "out.tar.gz");
    await exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: out });
    await db.close();

    const target = await adapter.makeDb();
    await target.insertRows("users", [{ id: "old", name: "old", created_at: "x" }]);
    const blob2 = await createBlobStore(blobConfig(join(work, "blobs2")));
    await expect(importArchive({ db: target, blob: blob2, archivePath: out })).rejects.toThrow(/not empty/);

    await importArchive({ db: target, blob: blob2, archivePath: out, force: true });
    const users = await target.snapshotRead(async (read) => read("users"));
    expect(users.map((u) => u.id)).toEqual(["u1"]);
    await target.close();
  });

  it("restores an old-schema export and migrates forward", async () => {
    const work = tmp();
    const db = await adapter.makeFreshDb();
    await db.migrateTo(0);
    await db.insertRows("users", [{ id: "u1", name: "old", created_at: "x" }]);
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    const out = join(work, "old.tar.gz");
    const manifest = await exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: out });
    expect(manifest.db.migrationIndex).toBe(0);
    await db.close();

    const db2 = await adapter.makeFreshDb();
    const blob2 = await createBlobStore(blobConfig(join(work, "blobs2")));
    await importArchive({ db: db2, blob: blob2, archivePath: out });
    expect(await db2.appliedMigrations()).toBe(1);
    await db2.migrate();
    expect(await db2.appliedMigrations()).toBe(db2.journalLength());
    const users = await db2.snapshotRead(async (read) => read("users"));
    expect(users[0]?.id).toBe("u1");
    await db2.close();
  });

  it("restores a pre-services archive and migrates its hooks into services", async () => {
    const work = tmp();
    const db = await adapter.makeFreshDb();
    await db.migrateTo(5); // the pre-services head — the archive still has `hooks`
    await db.insertRows("users", [{ id: "u1", name: "ada", created_at: "x" }]);
    await db.insertRows("spaces", [
      {
        id: "s1",
        owner_id: "u1",
        name: "sp",
        description: "",
        keywords: "",
        context: "",
        personal: 0,
        created_at: "x",
        updated_at: "x",
      },
    ]);
    await db.insertRows("bundles", [
      { id: "b1", space_id: "s1", name: "bu", description: "", created_at: "x", updated_at: "x" },
    ]);
    await db.insertRows("hooks", [
      {
        id: "h1",
        bundle_id: "b1",
        name: "notify",
        description: "",
        params: "[]",
        transport_encrypted: "v1.x.y.z",
        created_at: "x",
        updated_at: "x",
      },
    ]);
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    const out = join(work, "pre-services.tar.gz");
    const manifest = await exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: out });
    expect(manifest.db.migrationIndex).toBe(5);
    expect(manifest.tables.hooks).toBe(1);
    await db.close();

    const db2 = await adapter.makeFreshDb();
    const blob2 = await createBlobStore(blobConfig(join(work, "blobs2")));
    await importArchive({ db: db2, blob: blob2, archivePath: out });
    await db2.migrate();
    expect(await db2.appliedMigrations()).toBe(db2.journalLength());

    const services = await db2.snapshotRead(async (read) => read("services"));
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({
      id: "h1",
      bundle_id: "b1",
      name: "notify",
      driver: "http",
      pins: "{}",
      config_encrypted: "v1.x.y.z",
    });
    expect(await db2.listDataTables()).not.toContain("hooks");
    await db2.close();
  });

  it("rejects an archive newer than this build's journal", async () => {
    const work = tmp();
    const db = await adapter.makeDb();
    await seed(db, join(work, "blobs"));
    const blob = await createBlobStore(blobConfig(join(work, "blobs")));
    const out = join(work, "out.tar.gz");
    const manifest = await exportBackup({ db, blob, trigger: "manual", build: BUILD, outPath: out });
    await db.close();

    const { writeArchiveRaw } = await import("../../src/backup/format.js");
    const future = join(work, "future.tar.gz");
    await writeArchiveRaw(
      future,
      { ...manifest, db: { ...manifest.db, migrationIndex: 9999 }, entries: [] },
      [],
    );
    const db2 = await adapter.makeFreshDb();
    const blob2 = await createBlobStore(blobConfig(join(work, "blobs2")));
    await expect(importArchive({ db: db2, blob: blob2, archivePath: future })).rejects.toThrow(/upgrade yap-core/);
    await db2.close();
  });
});

// Cross-dialect restores: a sqlite archive into pg (and back) — the whole
// point of the normalized format. Runs when a pg test database is available.
const PG_URL = process.env.YAP_TEST_PG_URL;
it.runIf(PG_URL)("cross-dialect: sqlite export restores into pg and back", async () => {
  const { createDb } = await import("../../src/db/index.js");
  const work = tmp();
  const sqliteDb = await createDb({ dialect: "sqlite", path: ":memory:" });
  await sqliteDb.migrate();
  await seed(sqliteDb, join(work, "blobs"));
  const blob = await createBlobStore(blobConfig(join(work, "blobs")));
  const out = join(work, "out.tar.gz");
  await exportBackup({ db: sqliteDb, blob, trigger: "manual", build: BUILD, outPath: out });
  await sqliteDb.close();

  const pgDb = await createDb({ dialect: "pg", url: PG_URL! });
  await pgDb.dropAllTables();
  const blob2 = await createBlobStore(blobConfig(join(work, "blobs2")));
  await importArchive({ db: pgDb, blob: blob2, archivePath: out });
  const users = await pgDb.snapshotRead(async (read) => read("users"));
  expect(users).toEqual([USER_ROW]);

  // and back: pg → sqlite
  const back = join(work, "back.tar.gz");
  await exportBackup({ db: pgDb, blob: blob2, trigger: "manual", build: BUILD, outPath: back });
  await pgDb.dropAllTables();
  await pgDb.close();

  const sqlite2 = await createDb({ dialect: "sqlite", path: ":memory:" });
  const blob3 = await createBlobStore(blobConfig(join(work, "blobs3")));
  await importArchive({ db: sqlite2, blob: blob3, archivePath: back });
  const users2 = await sqlite2.snapshotRead(async (read) => read("users"));
  expect(users2.map((u) => u.id)).toEqual(["u1"]);
  await sqlite2.close();
});
