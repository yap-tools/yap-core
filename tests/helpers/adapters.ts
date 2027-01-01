/**
 * The both-adapter test matrix. Suites written with describeEachAdapter run
 * against SQLite in-memory always, and against Postgres when YAP_TEST_PG_URL
 * is set (CI provides a service container). This is what enforces the
 * portability promise mechanically.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { afterAll, describe } from "vitest";

import type { PgDbConfig, SqliteDbConfig } from "../../src/config.js";
import { createDb, type Db } from "../../src/db/index.js";

export interface Adapter {
  dialect: "sqlite" | "pg";
  /** Returns a migrated, empty database. Caller must close() it. */
  makeDb(): Promise<Db>;
  /** Returns an unmigrated (schema-less) database. Caller must close() it. */
  makeFreshDb(): Promise<Db>;
  /**
   * An unmigrated database plus the config that reaches it, for code that
   * opens its own connection (preflight). SQLite gets a file in a temp
   * directory, removed after the suite. Caller must close() the db.
   */
  makeFreshDbWithConfig(): Promise<{ db: Db; config: SqliteDbConfig | PgDbConfig }>;
}

const PG_URL = process.env.YAP_TEST_PG_URL;

// Tables in FK-safe truncation order (children first; TRUNCATE ... CASCADE
// makes order moot on pg, but keep the list explicit and complete).
const ALL_TABLES = [
  "events",
  "oidc_transactions",
  "user_identities",
  "item_values",
  "items",
  "properties",
  "item_types",
  "runs",
  "schedules",
  "secret_requests",
  "service_approvals",
  "services",
  "files",
  "user_docs",
  "grants",
  "bundle_docs",
  "artifact_asset_pins",
  "artifact_asset_revisions",
  "artifact_assets",
  "artifacts",
  "bundles",
  "spaces",
  "oauth_tokens",
  "oauth_codes",
  "oauth_grants",
  "oauth_clients",
  "access_keys",
  "users",
];

let pgMigrated = false;

async function makePgDb(url: string): Promise<Db> {
  const db = await createDb({ dialect: "pg", url });
  if (!pgMigrated) {
    await db.migrate();
    pgMigrated = true;
  }
  // .execute exists on the pg drizzle instance; the shared Db type is
  // sqlite-shaped, so go through a structural cast here (test-only).
  const pgClient = db.client as unknown as { execute(q: unknown): Promise<unknown> };
  await pgClient.execute(sql.raw(`TRUNCATE TABLE ${ALL_TABLES.map((t) => `"${t}"`).join(", ")} CASCADE`));
  return db;
}

async function makeSqliteDb(): Promise<Db> {
  const db = await createDb({ dialect: "sqlite", path: ":memory:" });
  await db.migrate();
  return db;
}

/** Schema-less database: sqlite gets a blank :memory: file; pg gets the shared
 * database with every table (and migration bookkeeping) dropped. */
async function makeFreshSqliteDb(): Promise<Db> {
  return createDb({ dialect: "sqlite", path: ":memory:" });
}

async function makeFreshPgDb(url: string): Promise<Db> {
  const db = await createDb({ dialect: "pg", url });
  await db.dropAllTables();
  pgMigrated = false; // a later makeDb must re-migrate
  return db;
}

const sqliteDirs: string[] = [];

async function makeFreshSqliteFile(): Promise<{ db: Db; config: SqliteDbConfig }> {
  const dir = mkdtempSync(join(tmpdir(), "yap-db-"));
  sqliteDirs.push(dir);
  const config: SqliteDbConfig = { dialect: "sqlite", path: join(dir, "yap.db") };
  return { db: await createDb(config), config };
}

/** The drizzle clients' raw-SQL entry points (test-only structural view). */
type RawClient = {
  run?(q: unknown): unknown;
  all?(q: unknown): Record<string, unknown>[];
  execute?(q: unknown): Promise<{ rows: Record<string, unknown>[] }>;
};

/** Runs one raw SQL statement on either dialect (DDL in tests). */
export async function rawExec(db: Db, statement: string): Promise<void> {
  const client = db.client as unknown as RawClient;
  if (client.execute) await client.execute(sql.raw(statement));
  else client.run!(sql.raw(statement));
}

/** Runs one raw SQL query on either dialect and returns its rows. */
export async function rawAll<T = Record<string, unknown>>(db: Db, query: string): Promise<T[]> {
  const client = db.client as unknown as RawClient;
  const rows = client.execute ? (await client.execute(sql.raw(query))).rows : client.all!(sql.raw(query));
  return rows as T[];
}

export function describeEachAdapter(name: string, fn: (adapter: Adapter) => void): void {
  describe(`${name} [sqlite]`, () => {
    afterAll(() => {
      for (const dir of sqliteDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    fn({
      dialect: "sqlite",
      makeDb: makeSqliteDb,
      makeFreshDb: makeFreshSqliteDb,
      makeFreshDbWithConfig: makeFreshSqliteFile,
    });
  });
  const pgDescribe = PG_URL ? describe : describe.skip;
  pgDescribe(`${name} [pg]`, () => {
    fn({
      dialect: "pg",
      makeDb: () => makePgDb(PG_URL!),
      makeFreshDb: () => makeFreshPgDb(PG_URL!),
      makeFreshDbWithConfig: async () => ({
        db: await makeFreshPgDb(PG_URL!),
        config: { dialect: "pg", url: PG_URL! } satisfies PgDbConfig,
      }),
    });
  });
}
