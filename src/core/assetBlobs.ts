/**
 * The stored bytes behind a bundle's asset revisions, for whatever deletes a
 * bundle: the rows go with it by foreign key, the bytes have to be deleted by
 * hand. On its own, so bundles, spaces and users can use it without importing
 * core/assets.ts, which imports them.
 */
import { eq, inArray } from "drizzle-orm";

import type { Db, DbClient } from "../db/index.js";

/**
 * Storage keys of every asset revision in these bundles, read inside the
 * deleting transaction before the rows cascade away. In Postgres it locks the
 * bundles and their assets first, so that nothing published meanwhile goes with
 * the bundle and leaves its bytes behind; SQLite runs one transaction at a time.
 */
export function* assetStorageKeys(db: Db, tx: DbClient, bundleIds: string[]): Generator<unknown, string[], any> {
  if (bundleIds.length === 0) return [];
  const { artifactAssets, artifactAssetRevisions, bundles } = db.tables;
  if (db.dialect === "pg") {
    yield (tx.select({ id: bundles.id }).from(bundles).where(inArray(bundles.id, bundleIds)) as any).for("update");
    yield (tx.select({ id: artifactAssets.id }).from(artifactAssets).where(inArray(artifactAssets.bundleId, bundleIds)) as any).for("update");
  }
  const rows: { storageKey: string }[] = yield tx
    .select({ storageKey: artifactAssetRevisions.storageKey })
    .from(artifactAssetRevisions)
    .innerJoin(artifactAssets, eq(artifactAssetRevisions.assetId, artifactAssets.id))
    .where(inArray(artifactAssets.bundleId, bundleIds));
  return rows.map((r) => r.storageKey);
}
