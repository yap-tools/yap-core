/**
 * In-process implementations of `yap backup` / `yap restore`, executed inside
 * the vendored server package (or a repo checkout) where the server's
 * dependencies exist. Loads the instance env exactly like serve() does.
 * Results print as text, or as one JSON document under `--json` (see
 * cli/output.ts).
 */
import { createWriteStream, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

import { createBlobStore } from "../blob/index.js";
import { resolveEnvFile } from "../instance/env.js";
import { emit, print, say } from "../cli/output.js";
import { CliError, usageError } from "../instance/errors.js";
import { runningPid } from "../instance/proc.js";
import { ConfigError, loadConfig, type YapConfig } from "../config.js";
import { createDb } from "../db/index.js";
import { ownBuildInfo } from "../instance/version.js";
import { makeWorkFolder, removeStaleWorkFolders } from "../instance/work.js";
import { storeBackup } from "./auto.js";
import { exportBackup } from "./export.js";
import { parseArchiveName, readManifest, writtenBy, type BackupManifest, type BackupTrigger } from "./format.js";
import { importArchive } from "./import.js";
import { createBackupSink, type BackupSink } from "./sink.js";

function loadEnvAndConfig(): YapConfig {
  const envFile = resolveEnvFile();
  if (envFile) process.loadEnvFile(envFile);
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      throw new CliError(
        `${err.message} — run this from an instance directory, or pass --dir (see \`yap init\`)`,
        "not_found",
      );
    }
    throw err;
  }
}

/** What one backup wrote: a file (`path`) or an archive in the sink (`sink`). */
export type BackupResult = { name: string; size: number } & ({ path: string } | { sink: string });

/**
 * An archive's manifest, for `backup list`. It is the archive's last entry, so
 * reading it reads the whole archive: done for archives on local disk, not for
 * ones that would have to be downloaded. Undefined when it cannot be read.
 */
async function localManifest(sink: BackupSink, name: string): Promise<BackupManifest | undefined> {
  if (!sink.localPath) return undefined;
  try {
    return await readManifest(sink.localPath(name));
  } catch {
    return undefined;
  }
}

/** `yap backup [list] [--out <path>]`. */
export async function runBackup(dir: string, argv: string[]): Promise<void> {
  const { positionals } = parseArgs({
    args: argv,
    options: { out: { type: "string" }, trigger: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals[0] === "list" && positionals.length === 1) {
    const config = loadEnvAndConfig();
    const sink = await createBackupSink(config.backup.sink);
    const entries = await sink.list();
    if (entries.length === 0) print(`no backups in ${sink.describe()}`);
    const data = [];
    for (const { name, bytes } of entries) {
      const trigger = parseArchiveName(name)!.trigger;
      const manifest = await localManifest(sink, name);
      const details = [trigger, ...(bytes ? [`${bytes} bytes`] : []), ...(manifest ? [`yap ${writtenBy(manifest)}`] : [])];
      print(`${name}  (${details.join(", ")})`);
      data.push({
        name,
        trigger,
        bytes,
        version: manifest?.yapVersion ?? null,
        commit: manifest?.yapCommit ?? null,
      });
    }
    emit({ data });
    return;
  }
  const { result, line } = await takeBackup(dir, argv);
  print(line);
  emit(result);
}

/**
 * Takes one backup and says what it wrote, as data and as the line a person
 * reads. It prints nothing of its own but warnings: `yap backup` prints the
 * result, and `upgrade` (running as the vendored server itself) reports the
 * line as progress.
 */
export async function takeBackup(dir: string, argv: string[]): Promise<{ result: BackupResult; line: string }> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { out: { type: "string" }, trigger: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length > 0) throw usageError("usage: yap backup [list] [--out <path>]");
  const config = loadEnvAndConfig();

  const trigger = (values.trigger ?? "manual") as BackupTrigger;
  if (!["manual", "pre-migration", "pre-upgrade", "scheduled"].includes(trigger)) {
    throw usageError(`unknown backup trigger ${JSON.stringify(values.trigger)}`);
  }
  const db = await createDb(config.db);
  try {
    if ((await db.appliedMigrations()) === 0) {
      throw new CliError("this instance's database has no schema yet (never served?) — nothing to back up");
    }
    const blob = await createBlobStore(config);
    if (values.out) {
      const out = isAbsolute(values.out) ? values.out : resolve(dir, values.out);
      removeStaleWorkFolders(dir); // --out needs no work folder, but is a backup
      const manifest = await exportBackup({ db, blob, trigger, build: ownBuildInfo(), outPath: out });
      const rows = Object.values(manifest.tables).reduce((a, b) => a + b, 0);
      for (const w of manifest.warnings) console.error(`warning: ${w}`);
      return {
        result: { name: basename(out), path: out, size: statSync(out).size },
        line: `backup written: ${out} (${rows} rows, ${manifest.blobs.count} blobs)`,
      };
    }
    const sink = await createBackupSink(config.backup.sink);
    const { name, bytes } = await storeBackup({ db, blob, sink, build: ownBuildInfo(), instanceDir: dir }, trigger);
    return {
      result: { name, sink: sink.describe(), size: bytes },
      line: `backup written: ${name} → ${sink.describe()}`,
    };
  } finally {
    await db.close();
  }
}

/** `yap restore`; its result says which archive was restored (`restored`) and where it came from (`from`). */
export async function runRestore(dir: string, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { force: { type: "boolean" }, latest: { type: "boolean" } },
    allowPositionals: true,
  });
  const config = loadEnvAndConfig();

  if (runningPid(dir)) throw new CliError("the server is running — `yap stop` (or stop the service) before restoring");
  // Also refuse when something else (e.g. systemd) is serving this instance.
  try {
    const res = await fetch(`http://127.0.0.1:${config.port}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) throw new CliError(`something is serving on port ${config.port} — stop it before restoring`);
  } catch (err) {
    if (err instanceof CliError) throw err; // an unreachable port is the good case
  }

  const ref = positionals[0];
  removeStaleWorkFolders(dir);
  const work = makeWorkFolder(dir, "restore");
  try {
    // Resolve the archive to a local file: a sink name / --latest, or a path.
    let archivePath: string;
    let from: string;
    if (values.latest || (ref && parseArchiveName(ref))) {
      const sink = await createBackupSink(config.backup.sink);
      const entries = await sink.list();
      const name = values.latest ? entries[0]?.name : ref!;
      if (!name || !entries.some((e) => e.name === name)) {
        throw new CliError(
          values.latest ? `no backups in ${sink.describe()}` : `no backup named ${name} in ${sink.describe()}`,
          "not_found",
        );
      }
      archivePath = join(work.path, name);
      from = sink.describe();
      await pipeline(await sink.read(name), createWriteStream(archivePath));
    } else if (ref) {
      archivePath = isAbsolute(ref) ? ref : resolve(dir, ref);
      if (!existsSync(archivePath)) throw new CliError(`no such archive: ${archivePath}`, "not_found");
      from = archivePath;
    } else {
      throw usageError("usage: yap restore <name|path> | yap restore --latest  [--force]");
    }

    const manifest = await readManifest(archivePath);
    say(
      `restoring ${manifest.createdAt} ${manifest.trigger} backup ` +
        `(schema index ${manifest.db.migrationIndex}, from ${manifest.db.dialect}, written by yap ${writtenBy(manifest)})`,
    );

    // Machine-level prep: keep the current data aside until the import succeeds.
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const aside: { from: string; to: string }[] = [];
    if (config.db.dialect === "sqlite" && config.db.path !== ":memory:") {
      const dbPath = resolve(dir, config.db.path);
      for (const suffix of ["", "-wal", "-shm"]) {
        const p = dbPath + suffix;
        if (existsSync(p)) aside.push({ from: p, to: `${p}.pre-restore-${stamp}` });
      }
    } else if (config.db.dialect === "pg" && !values.force) {
      // importArchive verifies emptiness too; surface the requirement early.
      console.error("note: restoring into Postgres replaces the schema; --force is required when the database is not empty");
    }
    if (config.blob.driver === "fs") {
      const root = resolve(dir, config.blob.root);
      if (existsSync(root)) aside.push({ from: root, to: `${root}.pre-restore-${stamp}` });
    } else {
      console.error(
        "warning: S3 blob store — restored blobs are written over the existing bucket contents; stale keys are not removed",
      );
    }
    for (const m of aside) renameSync(m.from, m.to);

    try {
      const db = await createDb(config.db, { instanceDir: dir });
      try {
        const blob = await createBlobStore(config);
        await importArchive({ db, blob, archivePath, force: values.force });
      } finally {
        await db.close();
      }
    } catch (err) {
      // Put the moved-aside data back exactly as it was.
      if (config.db.dialect === "sqlite" && config.db.path !== ":memory:") {
        const dbPath = resolve(dir, config.db.path);
        for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
      }
      for (const m of aside) {
        rmSync(m.from, { recursive: true, force: true });
        renameSync(m.to, m.from);
      }
      throw err;
    }
    for (const m of aside) rmSync(m.to, { recursive: true, force: true });
    print("restore complete — start the server to migrate forward to the current schema");
    emit({ restored: basename(archivePath), from });
  } finally {
    work.remove();
  }
}
