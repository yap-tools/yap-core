/**
 * The 0023 step adds artifact assets. An artifact saved before it keeps its
 * page and has no assets, and an archive from before it restores and carries on.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { exportBackup } from "../../src/backup/export.js";
import { importArchive } from "../../src/backup/import.js";
import { createBlobStore } from "../../src/blob/index.js";
import type { YapConfig } from "../../src/config.js";
import { getArtifact } from "../../src/core/artifacts.js";
import { listAssets } from "../../src/core/assets.js";
import type { Db } from "../../src/db/index.js";
import { describeEachAdapter } from "../helpers/adapters.js";

const now = "2026-01-01T00:00:00.000Z";
const HTML = "<!doctype html><h1>Before</h1>";

async function seed(db: Db): Promise<void> {
  await db.migrateTo(22);
  await db.insertRows("users", [{ id: "u1", name: "a", created_at: now }]);
  await db.insertRows("spaces", [{ id: "s1", owner_id: "u1", name: "s", personal: 1, created_at: now, updated_at: now }]);
  await db.insertRows("bundles", [{ id: "b1", space_id: "s1", name: "b", created_at: now, updated_at: now }]);
  await db.insertRows("artifacts", [{ id: "a1", bundle_id: "b1", name: "Old", description: "d", html: HTML, created_at: now, updated_at: now }]);
}

async function expectUnchanged(db: Db): Promise<void> {
  expect(await getArtifact(db, "u1", "b1", "Old")).toEqual({
    id: "a1", name: "Old", description: "d", html: HTML, assets: [], createdAt: now, updatedAt: now,
  });
  expect(await listAssets(db, "u1", "b1")).toEqual([]);
}

describeEachAdapter("migration-0023", (adapter) => {
  it("leaves artifacts as they were, with no assets", async () => {
    const db = await adapter.makeFreshDb();
    try {
      await seed(db);
      await db.migrate();
      await expectUnchanged(db);
    } finally {
      await db.close();
    }
  });

  it("follows the restore of an archive from before it", async () => {
    const work = mkdtempSync(join(tmpdir(), "yap-0023-"));
    const blob = await createBlobStore({ blob: { driver: "fs", root: join(work, "blobs") }, masterKey: Buffer.alloc(32), baseUrl: "http://localhost:0" } as YapConfig);
    const archivePath = join(work, "old.tar.gz");
    try {
      const old = await adapter.makeFreshDb();
      await seed(old);
      await exportBackup({ db: old, blob, trigger: "manual", build: { version: "0.0.0", commit: null }, outPath: archivePath });
      await old.close();
      const db = await adapter.makeFreshDb();
      await importArchive({ db, blob, archivePath });
      await db.migrate();
      await expectUnchanged(db);
      await db.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
