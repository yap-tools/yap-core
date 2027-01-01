/**
 * Structured-data store adapter layer. Domain code receives a `Db` and reaches
 * tables only through it; Drizzle does the dialect translation.
 *
 * Typing strategy for the twin schemas: repositories are written once against
 * the SQLite-typed surface (`Tables`, `DbClient`). The Postgres adapter casts
 * its drizzle instance and table set to the same structural types — the table
 * and column names are identical by construction, the shared query path stays
 * within Drizzle's SQLite∩Postgres subset, and the both-adapter integration
 * test matrix enforces runtime equivalence.
 *
 * The raw-access methods (listDataTables/insertRows/snapshotRead) bypass the
 * TS schema entirely and speak database column names, so backup export and
 * import work at whatever schema version the database file is actually at —
 * including one older than this build (the pre-migration backup case).
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import BetterSqlite3 from "better-sqlite3";
import { drizzle as drizzleSqlite, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate as migrateSqlite } from "drizzle-orm/better-sqlite3/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import type { PgDbConfig, SqliteDbConfig } from "../config.js";
import { makeWorkFolder, type WorkFolder } from "../instance/work.js";
import { checkPendingMigrations, type RawQuery } from "./migrationGuards.js";
import * as sqliteSchema from "./schema-sqlite.js";
import * as pgSchema from "./schema-pg.js";

export type Tables = typeof sqliteSchema;
export type DbClient = BetterSQLite3Database;

export interface Db {
  dialect: "sqlite" | "pg";
  client: DbClient;
  tables: Tables;
  /**
   * Run fn as one transaction: its writes commit together, or — when it
   * throws — none of them land. fn is a generator that yields each query
   * (built on the client it is handed) and gets the query's result back, so
   * one body serves both dialects: SQLite runs it synchronously, start to
   * finish, because its single connection is shared with every other request
   * and an awaited body would let their statements join the transaction;
   * Postgres awaits each query on a connection of its own.
   */
  transaction<T>(fn: (tx: DbClient) => Generator<unknown, T, any>): Promise<T>;
  /** Apply every pending migration. Throws MigrationRefused, applying
   * nothing, when a pending one cannot go ahead on this data (migrationGuards.ts). */
  migrate(): Promise<void>;
  /** Apply migrations only up to (and including) journal index `index`, with the same guards. */
  migrateTo(index: number): Promise<void>;
  /** Number of journal entries shipped with this build. */
  journalLength(): number;
  /** Number of migrations recorded as applied in this database (0 = fresh). */
  appliedMigrations(): Promise<number>;
  /** Data tables present in the database (drizzle bookkeeping excluded). */
  listDataTables(): Promise<string[]>;
  /** Raw insert keyed by database column names — schema-version agnostic. */
  insertRows(table: string, rows: Record<string, unknown>[]): Promise<void>;
  /** Consistent read: all read() calls inside fn see one snapshot. */
  snapshotRead<T>(fn: (read: (table: string) => Promise<Record<string, unknown>[]>) => Promise<T>): Promise<T>;
  /** Drop every data table plus migration bookkeeping (restore --force). */
  dropAllTables(): Promise<void>;
  /** Postgres: the connection string, for a connection of the caller's own (the event feed's LISTEN). */
  url?: string;
  close(): Promise<void>;
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface JournalEntry {
  idx: number;
  tag: string;
}

function journalEntries(dialect: "sqlite" | "pg"): JournalEntry[] {
  const path = resolve(repoRoot, "drizzle", dialect, "meta", "_journal.json");
  return (JSON.parse(readFileSync(path, "utf8")) as { entries: JournalEntry[] }).entries;
}

/** Where the migrator records applied migrations, per dialect (one row each). */
export const MIGRATIONS_TABLE = { sqlite: "__drizzle_migrations", pg: "drizzle.__drizzle_migrations" } as const;

/** Number of migrations this build ships for a dialect (its journal's length). */
export function shippedMigrationCount(dialect: "sqlite" | "pg"): number {
  return journalEntries(dialect).length;
}

/** The migration tag at a journal index (for backup manifests). */
export function journalTag(dialect: "sqlite" | "pg", index: number): string {
  const entry = journalEntries(dialect).find((e) => e.idx === index);
  if (!entry) throw new Error(`no ${dialect} migration at journal index ${index}`);
  return entry.tag;
}

/**
 * Stock-migrator partial apply: copy the migrations folder with the journal
 * truncated to `index` and run the normal migrator against the copy. Its
 * bookkeeping rows match a full run exactly (same hashes, same timestamps),
 * so a later migrate() continues from where this stopped. The copy is a work
 * folder of the instance; the caller removes it.
 */
function truncatedMigrationsFolder(dialect: "sqlite" | "pg", index: number, instanceDir: string): WorkFolder {
  const src = resolve(repoRoot, "drizzle", dialect);
  const journal = JSON.parse(readFileSync(resolve(src, "meta", "_journal.json"), "utf8")) as {
    entries: JournalEntry[];
    [k: string]: unknown;
  };
  if (index < 0 || index >= journal.entries.length) {
    throw new Error(`migration index ${index} out of range (journal has ${journal.entries.length} entries)`);
  }
  const work = makeWorkFolder(instanceDir, "migrate-to");
  try {
    mkdirSync(join(work.path, "meta"));
    const entries = journal.entries.filter((e) => e.idx <= index);
    writeFileSync(join(work.path, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const e of entries) {
      copyFileSync(resolve(src, `${e.tag}.sql`), join(work.path, `${e.tag}.sql`));
    }
  } catch (err) {
    work.remove();
    throw err;
  }
  return work;
}

/** A prepared query in drizzle's SQLite sync mode hands its result over without a promise in between. */
type SyncQuery = { prepare(): { execute(): { sync(): unknown } } };

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`invalid identifier: ${name}`);
  return `"${name}"`;
}

/**
 * Runs SQLite migrations with foreign-key enforcement off, then checks every
 * foreign key before turning it back on. SQLite cannot change a column's
 * constraints in place, so a migration that does rebuilds the table (create a
 * copy, move the rows, drop the old one, rename). The migrator runs inside a
 * transaction, where the `PRAGMA foreign_keys=OFF` drizzle-kit writes into
 * such a migration is a no-op; with enforcement on, the DROP would cascade-
 * delete every row that references the old table (oauth_grants → oauth_tokens
 * in 0017). The pragma takes effect only outside a transaction, so it is set
 * here, around the migrator.
 */
function withForeignKeysOff(sqlite: BetterSqlite3.Database, run: () => void): void {
  sqlite.pragma("foreign_keys = OFF");
  try {
    run();
    const violations = sqlite.pragma("foreign_key_check") as unknown[];
    if (violations.length > 0) {
      throw new Error(`migration left ${violations.length} foreign-key violation(s): ${JSON.stringify(violations.slice(0, 5))}`);
    }
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }
}

/**
 * Puts the migration guards (migrationGuards.ts) in front of a dialect's
 * migrate and migrateTo, so neither applies anything a guard refuses.
 */
function guarded(db: Db & { rawQuery: RawQuery }): Db {
  const { rawQuery, migrate, migrateTo, ...rest } = db;
  return {
    ...rest,
    migrate: async () => {
      await checkPendingMigrations(await db.appliedMigrations(), db.journalLength() - 1, rawQuery);
      await migrate();
    },
    migrateTo: async (index) => {
      await checkPendingMigrations(await db.appliedMigrations(), index, rawQuery);
      await migrateTo(index);
    },
  };
}

/**
 * Whether err is a unique index refusing a write: Postgres names the index,
 * SQLite the column (`table.column`). Drizzle wraps the driver's error, so its
 * causes are looked at too.
 */
export function isUniqueViolation(err: unknown, target: { index: string; column: string }): boolean {
  type DriverError = { code?: unknown; constraint?: unknown; message?: unknown; cause?: unknown };
  let e = err as DriverError | undefined;
  for (let depth = 0; e && depth < 3; depth++, e = e.cause as DriverError | undefined) {
    if (e.code === "23505" && e.constraint === target.index) return true;
    if (e.code === "SQLITE_CONSTRAINT_UNIQUE" && typeof e.message === "string" && e.message.includes(target.column)) {
      return true;
    }
  }
  return false;
}

/** Whether err is a foreign key refusing a write, in either dialect. */
export function isForeignKeyViolation(err: unknown): boolean {
  let e = err as { code?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; e && depth < 3; depth++, e = e.cause as typeof e) {
    if (e.code === "23503" || e.code === "SQLITE_CONSTRAINT_FOREIGNKEY") return true;
  }
  return false;
}

export async function createDb(
  config: SqliteDbConfig | PgDbConfig,
  /** Where migrateTo keeps its work folder. The CLI and the server run from the instance directory. */
  { instanceDir = process.cwd() }: { instanceDir?: string } = {},
): Promise<Db> {
  if (config.dialect === "sqlite") {
    if (config.path !== ":memory:") {
      mkdirSync(dirname(resolve(config.path)), { recursive: true });
    }
    const sqlite = new BetterSqlite3(config.path);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    const client = drizzleSqlite(sqlite);

    const listNames = (): string[] =>
      (
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name",
          )
          .all() as { name: string }[]
      ).map((r) => r.name);

    return guarded({
      dialect: "sqlite",
      client,
      tables: sqliteSchema,
      transaction: async (fn) =>
        sqlite
          .transaction(() => {
            const steps = fn(client);
            let step = steps.next();
            while (!step.done) step = steps.next((step.value as SyncQuery).prepare().execute().sync());
            return step.value;
          })
          .immediate(),
      migrate: async () => {
        withForeignKeysOff(sqlite, () => migrateSqlite(client, { migrationsFolder: resolve(repoRoot, "drizzle/sqlite") }));
      },
      migrateTo: async (index) => {
        const work = truncatedMigrationsFolder("sqlite", index, instanceDir);
        try {
          withForeignKeysOff(sqlite, () => migrateSqlite(client, { migrationsFolder: work.path }));
        } finally {
          work.remove();
        }
      },
      journalLength: () => journalEntries("sqlite").length,
      appliedMigrations: async () => {
        try {
          const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${MIGRATIONS_TABLE.sqlite}`).get() as { n: number };
          return row.n;
        } catch {
          return 0; // bookkeeping table absent — fresh database
        }
      },
      listDataTables: async () => listNames(),
      insertRows: async (table, rows) => {
        if (rows.length === 0) return;
        const cols = Object.keys(rows[0]!);
        const stmt = sqlite.prepare(
          `INSERT INTO ${quoteIdent(table)} (${cols.map(quoteIdent).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        );
        const insertAll = sqlite.transaction((rs: Record<string, unknown>[]) => {
          for (const r of rs) stmt.run(...(cols.map((c) => r[c]) as never[]));
        });
        insertAll(rows);
      },
      snapshotRead: async (fn) => {
        // The serving path shares the main connection; a second read-only
        // connection gives a consistent WAL snapshot without entangling
        // transactions. :memory: cannot be reopened — use the main connection
        // there (single-task contexts only, i.e. tests).
        const conn = config.path === ":memory:" ? sqlite : new BetterSqlite3(config.path, { readonly: true });
        conn.exec("BEGIN");
        try {
          return await fn(async (table) => conn.prepare(`SELECT * FROM ${quoteIdent(table)}`).all() as Record<string, unknown>[]);
        } finally {
          conn.exec("COMMIT");
          if (conn !== sqlite) conn.close();
        }
      },
      dropAllTables: async () => {
        sqlite.pragma("foreign_keys = OFF");
        for (const t of listNames()) sqlite.exec(`DROP TABLE IF EXISTS ${quoteIdent(t)}`);
        sqlite.exec("DROP TABLE IF EXISTS __drizzle_migrations");
        sqlite.pragma("foreign_keys = ON");
      },
      close: async () => {
        sqlite.close();
      },
      rawQuery: async (q) => sqlite.prepare(q).all() as Record<string, unknown>[],
    });
  }

  const pool = new pg.Pool({ connectionString: config.url });
  const client = drizzlePg(pool);

  const listNames = async (): Promise<string[]> =>
    (await pool.query("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).rows.map(
      (r: { name: string }) => r.name,
    );

  return guarded({
    dialect: "pg",
    url: config.url,
    client: client as unknown as DbClient,
    tables: pgSchema as unknown as Tables,
    transaction: (fn) =>
      client.transaction(async (tx) => {
        const steps = fn(tx as unknown as DbClient);
        let step = steps.next();
        while (!step.done) step = steps.next(await step.value);
        return step.value;
      }),
    migrate: async () => {
      await migratePg(client, { migrationsFolder: resolve(repoRoot, "drizzle/pg") });
    },
    migrateTo: async (index) => {
      const work = truncatedMigrationsFolder("pg", index, instanceDir);
      try {
        await migratePg(client, { migrationsFolder: work.path });
      } finally {
        work.remove();
      }
    },
    journalLength: () => journalEntries("pg").length,
    appliedMigrations: async () => {
      try {
        const res = await pool.query(`SELECT COUNT(*)::int AS n FROM ${MIGRATIONS_TABLE.pg}`);
        return (res.rows[0] as { n: number }).n;
      } catch {
        return 0; // bookkeeping table absent — fresh database
      }
    },
    listDataTables: listNames,
    insertRows: async (table, rows) => {
      if (rows.length === 0) return;
      const cols = Object.keys(rows[0]!);
      const conn = await pool.connect();
      try {
        await conn.query("BEGIN");
        const chunkSize = 200;
        for (let at = 0; at < rows.length; at += chunkSize) {
          const chunk = rows.slice(at, at + chunkSize);
          const placeholders = chunk
            .map((_, ri) => `(${cols.map((_, ci) => `$${ri * cols.length + ci + 1}`).join(", ")})`)
            .join(", ");
          await conn.query(
            `INSERT INTO ${quoteIdent(table)} (${cols.map(quoteIdent).join(", ")}) VALUES ${placeholders}`,
            chunk.flatMap((r) => cols.map((c) => r[c])) as unknown[],
          );
        }
        // Rows keep their ids, so a serial id's sequence (the change log's)
        // is moved past the highest one, or the next insert would collide.
        const serial = await conn.query("SELECT pg_get_serial_sequence($1, 'id') AS seq", [table]);
        const seq = (serial.rows[0] as { seq: string | null } | undefined)?.seq;
        if (seq) await conn.query(`SELECT setval($1, (SELECT max(id) FROM ${quoteIdent(table)}))`, [seq]);
        await conn.query("COMMIT");
      } catch (err) {
        await conn.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },
    snapshotRead: async (fn) => {
      const conn = await pool.connect();
      try {
        await conn.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        return await fn(async (table) => (await conn.query(`SELECT * FROM ${quoteIdent(table)}`)).rows);
      } finally {
        await conn.query("COMMIT").catch(() => {});
        conn.release();
      }
    },
    dropAllTables: async () => {
      for (const t of await listNames()) {
        await pool.query(`DROP TABLE IF EXISTS ${quoteIdent(t)} CASCADE`);
      }
      await pool.query("DROP TABLE IF EXISTS drizzle.__drizzle_migrations");
    },
    close: async () => {
      await pool.end();
    },
    rawQuery: async (q) => (await pool.query(q)).rows as Record<string, unknown>[],
  });
}
