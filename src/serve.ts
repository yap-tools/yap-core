import { backupToSink, maybePreMigrationBackup, startBackupScheduler } from "./backup/auto.js";
import { createBackupSink } from "./backup/sink.js";
import { createBlobStore } from "./blob/index.js";
import { resolveEnvFile } from "./instance/env.js";
import { ownBuildInfo } from "./instance/version.js";
import { ConfigError, loadConfig, type YapConfig } from "./config.js";
import { DriverLoadError, loadExternalDrivers } from "./core/drivers/load.js";
import { upgradeLinkTargets } from "./core/linkTargets.js";
import { sweepOrphans } from "./core/files.js";
import { pruneEvents } from "./core/events.js";
import { clearDueRuns, pruneRuns, recoverInterruptedRuns } from "./core/runs.js";
import { backfillServiceConfigs } from "./core/serviceConfig.js";
import { createDb } from "./db/index.js";
import { MigrationRefused } from "./db/migrationGuards.js";
import { createLogger } from "./logger.js";
import { buildServer, createDriverRegistry } from "./server.js";

export async function serve(): Promise<void> {
  // Load an env file before reading config, if one exists: explicit
  // YAP_ENV_FILE, else the instance directory's ./.env (from `yap init` or a
  // checkout). Uses Node's built-in parser — no dependency. Real environment
  // variables already set take precedence over .env entries, so injected
  // secrets in a deployment always win over a file on disk.
  const envFile = resolveEnvFile();
  if (envFile) process.loadEnvFile(envFile);

  const logger = createLogger();
  let config: YapConfig;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`yap: ${err.message}`);
      console.error("Run `yap init` in the instance directory to scaffold an instance, or set the variable in the environment.");
      process.exit(1);
    }
    throw err;
  }
  for (const warning of config.warnings) logger.warn(warning);
  const build = ownBuildInfo();
  const db = await createDb(config.db);
  const blob = await createBlobStore(config);
  // The server runs from the instance directory.
  const backups = { db, blob, build, instanceDir: process.cwd() };

  // One pre-migration backup per start, taken before whichever step first
  // changes data: pending schema migrations, else the link target upgrade.
  let preMigrationBackupTaken = false;
  const takePreMigrationBackup = async (force: boolean): Promise<void> => {
    if (!config.backup.beforeMigrate || preMigrationBackupTaken) return;
    const sink = await createBackupSink(config.backup.sink);
    const ctx = { ...backups, sink };
    const name = force ? await backupToSink(ctx, "pre-migration") : await maybePreMigrationBackup(ctx);
    if (!name) return;
    preMigrationBackupTaken = true;
    logger.info(`pre-migration backup written: ${name} → ${sink.describe()}`);
  };

  try {
    await takePreMigrationBackup(false);
  } catch (err) {
    // The safety promise: never migrate data that could not be backed up.
    logger.error(
      "pre-migration backup failed — refusing to migrate; set YAP_BACKUP_BEFORE_MIGRATE=false to override",
      err,
    );
    await db.close();
    process.exit(1);
  }
  try {
    await db.migrate();
  } catch (err) {
    // A guard (db/migrationGuards.ts) found data a pending migration cannot
    // take; nothing was applied and the message says what to do.
    if (!(err instanceof MigrationRefused)) throw err;
    logger.error(`${err.message} — refusing to start`);
    await db.close();
    process.exit(1);
  }

  // Link properties store their target item type by id. Rows written before
  // that held names; rewrite the unambiguous ones (backing up first, under
  // the same promise as schema migrations) and log the rest. Runs on every
  // start: rows already holding ids are never touched.
  try {
    await upgradeLinkTargets(db, {
      logger,
      beforeRewrite: () => takePreMigrationBackup(true),
    });
  } catch (err) {
    logger.error(
      "link target upgrade failed — refusing to start (nothing was rewritten if its pre-migration backup failed; " +
        "YAP_BACKUP_BEFORE_MIGRATE=false skips that backup)",
      err,
    );
    await db.close();
    process.exit(1);
  }

  // Minted upload/download/widget links are absolute and built from baseUrl.
  // If the server binds publicly but baseUrl still defaults to localhost, those
  // links point a remote client at its own machine — warn loudly.
  const boundPublic = config.host !== "127.0.0.1" && config.host !== "localhost" && config.host !== "::1";
  if (!process.env.YAP_BASE_URL && boundPublic) {
    logger.warn(
      `YAP_BASE_URL is unset while binding to ${config.host}; minted file/widget links will use ${config.baseUrl} ` +
        `and will not work for remote clients. Set YAP_BASE_URL to this server's externally reachable origin.`,
    );
  }

  // baseUrl doubles as the OAuth issuer identity. OAuth 2.1 requires TLS except
  // on loopback, so a plain-http issuer on a reachable host means remote OAuth
  // clients (Claude included) will refuse or leak the flow. Warn, don't refuse —
  // LAN and tunnel setups are legitimate during bring-up.
  const issuer = new URL(config.baseUrl);
  if (issuer.protocol === "http:" && !["127.0.0.1", "[::1]", "::1", "localhost"].includes(issuer.hostname)) {
    logger.warn(
      `YAP_BASE_URL (${config.baseUrl}) is plain http on a non-loopback host; OAuth requires https for remote ` +
        `clients. Put a TLS-terminating proxy in front and set YAP_BASE_URL to its https origin.`,
    );
  }

  // Drivers the operator installed join the built-ins before the server is
  // built, so the first request already sees the full table. A broken driver
  // fails the boot rather than silently disappearing from it.
  const registry = createDriverRegistry(config);
  try {
    await loadExternalDrivers(config.driversDir, registry, logger);
  } catch (err) {
    if (err instanceof DriverLoadError) {
      console.error(`yap: ${err.message}`);
      await db.close();
      process.exit(1);
    }
    throw err;
  }

  // Service configs whose driver publishes a config schema are stored as
  // readable settings plus write-only secrets. Services authored before that
  // (or before their driver shipped a schema) are split here, after the
  // external drivers are loaded so their schemas count. Runs on every start:
  // split services are never touched again, and one that cannot be split is
  // logged and left exactly as it is, still running from its sealed config.
  try {
    await backfillServiceConfigs(db, registry, config.masterKey, {
      logger,
      beforeWrite: () => takePreMigrationBackup(true),
    });
  } catch (err) {
    logger.error(
      "service config split failed — refusing to start (no sealed config is ever changed by it; " +
        "YAP_BACKUP_BEFORE_MIGRATE=false skips its pre-migration backup)",
      err,
    );
    await db.close();
    process.exit(1);
  }

  // A run in flight when the process died is stranded in a non-terminal state;
  // nothing will ever finish it, so the restart is what closes it out. Before
  // the listener opens, not after: once requests are being served, runs this
  // process started itself are `queued`/`running` too, and a sweep meant for
  // the *previous* process would retire them.
  const recovered = await recoverInterruptedRuns(db);
  if (recovered > 0) logger.info(`marked ${recovered} run(s) failed: interrupted by the previous shutdown`);

  // Runs that came due while the server was down. Reads show them as cleared
  // either way, so a failure here is logged and the next sweep tries again.
  await clearDueRuns(db).catch((err) => logger.error("clearing finished runs failed", err));

  const server = buildServer(config, db, blob, logger, registry, build);
  await server.start();
  logger.info(`yap listening on ${config.baseUrl} (REST under /v1, MCP at /mcp)`);

  const sweeper = setInterval(() => {
    sweepOrphans({ db, blob, config }, config.orphanMaxAgeMs).catch((err) =>
      logger.error("orphan sweep failed", err),
    );
  }, config.orphanSweepIntervalMs);
  sweeper.unref();

  // Run retention rides the sweep cadence rather than adding a knob of its
  // own: both are lazy background housekeeping, and the window that matters
  // (YAP_RUN_RETENTION_DAYS) is measured in days.
  // Clearing the params and result of runs that are due (a service's
  // clear_runs_after) goes with it.
  // The change log's retention (YAP_EVENT_RETENTION_DAYS) rides the same
  // interval; pruneEvents deletes in batches, so a large backlog never holds
  // the write lock for long.
  const runPruner = setInterval(() => {
    // One after the other: on Postgres two statements locking the same runs in
    // different orders could deadlock. Each failure is caught on its own.
    void pruneRuns(db, config.runRetentionDays)
      .catch((err) => logger.error("run retention sweep failed", err))
      .then(() => clearDueRuns(db))
      .catch((err) => logger.error("clearing finished runs failed", err));
    pruneEvents(db, config.eventRetentionDays).catch((err) => logger.error("change log retention sweep failed", err));
  }, config.orphanSweepIntervalMs);
  runPruner.unref();

  // After recovery on purpose: a stale `queued` run from before a crash would
  // otherwise read as "still going" and skip its schedule's ticks forever.
  if (config.schedulerEnabled) {
    await server.scheduler.start();
    logger.info("service scheduler active");
  } else {
    logger.info("service scheduler off (YAP_SCHEDULER=off): schedules are kept but not fired by this process");
  }

  let stopScheduler: (() => void) | undefined;
  if (config.backup.schedule) {
    const sink = await createBackupSink(config.backup.sink);
    stopScheduler = startBackupScheduler({ ...backups, sink }, config.backup.schedule, config.backup.keep, logger);
    logger.info(
      `backup scheduler active (${config.backup.schedule}, keep ${config.backup.keep ?? "all"}) → ${sink.describe()}`,
    );
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      clearInterval(sweeper);
      clearInterval(runPruner);
      stopScheduler?.();
      server.scheduler.stop();
      await server.stop();
      await db.close();
      process.exit(0);
    });
  }
}
