/**
 * The instance directory's shape, in one place. A Yap instance is a
 * directory: its .env (operator configuration and keys), data/ (database and
 * blobs), drivers/ (installed service drivers), vendored server
 * (node_modules/yap-core), and yap's own state (.yap/: the instance's name,
 * pidfile, logs, saved server source, upgrade staging, work files) live
 * together, and `yap` operates on one such directory at a time (cli/dir.ts
 * picks it). Every path below resolves
 * relative to the instance directory so the whole instance stays relocatable.
 */
import { join } from "node:path";

export function envPath(dir: string): string {
  return join(dir, ".env");
}

export function dataDir(dir: string): string {
  return join(dir, "data");
}

/** Where the operator installs drivers: one folder per driver. */
export function driversDir(dir: string): string {
  return join(dir, "drivers");
}

/** State the operator never edits: name, pidfile, logs, server source, staging, work files. */
export function stateDir(dir: string): string {
  return join(dir, ".yap");
}

/**
 * The instance's name (`{ "name": "<name>" }`), written by init, create and
 * `yap rename` only. Kept out of the .env so it is not edited alongside the
 * settings and never reaches the server's environment.
 */
export function instanceFilePath(dir: string): string {
  return join(stateDir(dir), "instance.json");
}

export function pidPath(dir: string): string {
  return join(stateDir(dir), "yap.pid");
}

export function logsDir(dir: string): string {
  return join(stateDir(dir), "logs");
}

export function logPath(dir: string): string {
  return join(logsDir(dir), "yap.log");
}

/** The instance's server source, present only when it tracks a git ref rather than releases. */
export function sourcePath(dir: string): string {
  return join(stateDir(dir), "source.json");
}

/**
 * Where `yap upgrade` installs the target version to check it before
 * touching the instance's own server. Emptied after every upgrade.
 */
export function stagingDir(dir: string): string {
  return join(stateDir(dir), "staging");
}

/** Holds the work folders of backups, restores and partial migrations (work.ts). */
export function workDir(dir: string): string {
  return join(stateDir(dir), "tmp");
}
