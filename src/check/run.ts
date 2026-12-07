/**
 * `yap check`: can this instance reach the database and the file storage its
 * configuration names? Runs inside the server package, because the manager
 * CLI ships neither a Postgres client nor an S3 SDK (cli/check.ts delegates
 * here). `yap init` runs it right after installing the server, so a wrong
 * connection URL or bucket shows up before the instance is called ready.
 *
 * It loads the env and config the way serve does, then:
 * - database: SQLite, that the database file's folder (or the nearest one
 *   that exists, since startup creates the rest) is writable, and the file too
 *   when it exists; Postgres, that it connects and answers `SELECT 1`, with
 *   the server version. A Postgres database holding tables but no Yap
 *   migrations table is a warning: the first start would migrate into
 *   someone else's schema.
 * - storage: puts a few bytes at a random key under `yap-check/`, stats them
 *   and deletes them again, through the same createBlobStore serve uses.
 *
 * A store that stalls past the timeout can leave its probe behind under
 * `yap-check/`; it is a few bytes, and nothing reads that prefix.
 *
 * Nothing else is written, and neither a database nor a bucket is ever
 * created, so it is safe to run on a live instance at any time. Error text
 * names what failed and the driver's own message, with the configured
 * secrets scrubbed from it.
 */
import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, rmdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import pg from "pg";

import { createBlobStore } from "../blob/index.js";
import { ConfigError, loadConfig, type YapConfig } from "../config.js";
import { databaseUrlPasswords } from "../cli/choices.js";
import { emit, jsonMode, print } from "../cli/output.js";
import { resolveEnvFile } from "../instance/env.js";
import { CliError, usageError } from "../instance/errors.js";
import { MIGRATIONS_TABLE } from "../db/index.js";

export interface CheckOutcome {
  ok: boolean;
  /** One line: what was reached, or what failed and why. */
  detail: string;
}

export interface CheckReport {
  ok: boolean;
  /** Named as YAP_DB and `--db` name it. */
  db: CheckOutcome & { dialect: "sqlite" | "postgres" };
  storage: CheckOutcome & { driver: "fs" | "s3" };
  warnings: string[];
}

/**
 * Where the storage probe writes. Never a key the server itself uses (those
 * are ids). Not dot-prefixed: the blob store's key normalizer strips a
 * leading dot, so `.yap-check` would land here anyway.
 */
export const PROBE_PREFIX = "yap-check";

/** How long one check may take before it counts as failed. */
const CHECK_TIMEOUT_MS = 15_000;

/**
 * Shorter secrets are not scrubbed: a three-letter password also spells parts
 * of bucket names and words, and blanking those makes the line unreadable.
 * No driver error quotes a password back anyway; this is a second line.
 */
const MIN_SCRUBBED = 6;

/** The secret values in a config, longest first, to scrub out of error text. */
function secretsOf(config: YapConfig): string[] {
  const secrets: string[] = [];
  if (config.db.dialect === "pg") {
    secrets.push(config.db.url);
    for (const password of databaseUrlPasswords(config.db.url)) {
      secrets.push(password);
      try {
        secrets.push(decodeURIComponent(password));
      } catch {
        // Not percent-encoded; the raw text is already in.
      }
    }
  }
  if (config.blob.driver === "s3") secrets.push(config.blob.secretAccessKey);
  return secrets.filter((s) => s.length >= MIN_SCRUBBED).sort((a, b) => b.length - a.length);
}

export function scrub(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) out = out.split(secret).join("****");
  return out;
}

function errorText(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) {
    // Node's connect gives one per address tried (IPv6 and IPv4); the first says it.
    return errorText(err.errors[0]);
  }
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    const text = err.message || err.name;
    const own = code && !text.includes(code) ? `${text} (${code})` : text;
    // The blob store wraps the S3 error ("Cannot write file…"); the cause says why.
    return err.cause !== undefined ? `${own}: ${errorText(err.cause)}` : own;
  }
  return String(err);
}

async function withTimeout<T>(what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${CHECK_TIMEOUT_MS / 1000}s`)), CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The nearest folder at or above `path` that exists: what startup's mkdir starts from. */
function nearestExisting(path: string): string {
  let dir = path;
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return dir;
}

function checkSqlite(path: string): CheckOutcome {
  if (path === ":memory:") return { ok: true, detail: "in memory (nothing is kept between starts)" };
  const file = resolve(path);
  const folder = dirname(file);
  try {
    const writable = nearestExisting(folder);
    if (!statSync(writable).isDirectory()) return { ok: false, detail: `${path}: ${writable} is not a folder` };
    accessSync(writable, constants.W_OK | constants.X_OK);
    if (existsSync(file)) {
      if (!statSync(file).isFile()) return { ok: false, detail: `${path} is not a file` };
      accessSync(file, constants.R_OK | constants.W_OK);
    }
  } catch (err) {
    return { ok: false, detail: `${path}: ${errorText(err)}` };
  }
  return {
    ok: true,
    detail: existsSync(file) ? `${path} (writable)` : `${path} (folder writable; the first start creates the file)`,
  };
}

async function checkPostgres(url: string, warnings: string[]): Promise<CheckOutcome> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: CHECK_TIMEOUT_MS });
  // A broken connection after connect is reported through the query that hits it.
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SELECT 1");
    const version = (await client.query("SHOW server_version")).rows[0]?.server_version as string | undefined;
    const { rows } = await client.query(
      `SELECT to_regclass('${MIGRATIONS_TABLE.pg}') IS NOT NULL AS migrated,
              (SELECT COUNT(*) FROM information_schema.tables
                 WHERE table_schema NOT IN ('pg_catalog', 'information_schema', 'drizzle')) AS tables`,
    );
    const migrated = rows[0]?.migrated === true;
    const tables = Number(rows[0]?.tables ?? 0);
    if (!migrated && tables > 0) {
      warnings.push(
        `the Postgres database holds ${tables} table(s) but no Yap migrations: ` +
          "the first start would create Yap's tables beside them — point YAP_DATABASE_URL at an empty database unless that is intended",
      );
    }
    const state = migrated ? "Yap tables present" : tables > 0 ? "not empty, no Yap tables" : "empty";
    return { ok: true, detail: `connected, PostgreSQL ${version ?? "(version unknown)"}, ${state}` };
  } catch (err) {
    return { ok: false, detail: `could not use the database: ${errorText(err)}` };
  } finally {
    await client.end().catch(() => {});
  }
}

async function checkStorage(config: YapConfig): Promise<CheckOutcome> {
  const where = config.blob.driver === "fs" ? config.blob.root : `bucket ${config.blob.bucket}`;
  const key = `${PROBE_PREFIX}/${randomBytes(12).toString("hex")}`;
  const bytes = new TextEncoder().encode("yap check\n");
  let step = "opening the store";
  try {
    const store = await createBlobStore(config);
    try {
      step = "writing a probe";
      await store.put(key, bytes);
      step = "reading the probe back";
      const stat = await store.stat(key);
      if (!stat) throw new Error("the probe was written but cannot be found");
      if (stat.size !== bytes.length) throw new Error(`the probe reads back as ${stat.size} bytes, not ${bytes.length}`);
    } catch (err) {
      // A write that failed may still have landed: remove it, best effort, and report the first failure.
      await store.delete(key).catch(() => {});
      throw err;
    }
    step = "deleting the probe";
    await store.delete(key);
  } catch (err) {
    return { ok: false, detail: `${where}: ${step} failed: ${errorText(err)}` };
  }
  if (config.blob.driver === "fs") {
    // The fs driver made a folder for the probe; leave the root as it was.
    try {
      rmdirSync(join(config.blob.root, PROBE_PREFIX));
    } catch {
      // Not empty (another check running) or already gone.
    }
  }
  return { ok: true, detail: `${where} (wrote, read and deleted a probe under ${PROBE_PREFIX}/)` };
}

/** Runs both checks against a loaded config. Never throws for what it checks. */
export async function checkInstance(config: YapConfig): Promise<CheckReport> {
  const secrets = secretsOf(config);
  const warnings: string[] = [];
  const guard = async (what: string, work: () => Promise<CheckOutcome>): Promise<CheckOutcome> => {
    try {
      const outcome = await withTimeout(what, work());
      // A passing line holds names and versions only; a failing one quotes the driver's error.
      return outcome.ok ? outcome : { ok: false, detail: scrub(outcome.detail, secrets) };
    } catch (err) {
      return { ok: false, detail: scrub(errorText(err), secrets) };
    }
  };
  const db = await guard("the database", () =>
    config.db.dialect === "sqlite" ? Promise.resolve(checkSqlite(config.db.path)) : checkPostgres(config.db.url, warnings),
  );
  const storage = await guard("the storage", () => checkStorage(config));
  return {
    ok: db.ok && storage.ok,
    db: { ...db, dialect: config.db.dialect === "pg" ? "postgres" : "sqlite" },
    storage: { ...storage, driver: config.blob.driver },
    warnings,
  };
}

/**
 * `yap check`, in-process: loads the env from the instance directory (the
 * cwd) like serve, checks, prints one line per check, and throws a `refused`
 * CliError carrying the report when anything failed.
 */
export async function runCheckCommand(argv: string[]): Promise<void> {
  if (argv.length > 0) throw usageError(`yap check takes no arguments, got ${argv.join(" ")}`);
  const envFile = resolveEnvFile();
  if (envFile) process.loadEnvFile(envFile);
  let config: YapConfig;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    throw new CliError(`the server would not start with this configuration: ${err.message}`, "refused", {
      config: err.message,
    });
  }

  const report = await checkInstance(config);
  const mark = (ok: boolean) => (ok ? "ok    " : "FAILED");
  print(`database  ${mark(report.db.ok)}  ${report.db.dialect}: ${report.db.detail}`);
  print(`storage   ${mark(report.storage.ok)}  ${report.storage.driver}: ${report.storage.detail}`);
  if (!jsonMode()) for (const warning of report.warnings) console.error(`warning: ${warning}`);
  if (!report.ok) {
    const failed = [
      ...(report.db.ok ? [] : [`database: ${report.db.detail}`]),
      ...(report.storage.ok ? [] : [`storage: ${report.storage.detail}`]),
    ];
    throw new CliError(`check failed — ${failed.join("; ")}`, "refused", { ...report });
  }
  print("check passed");
  emit(report);
}
