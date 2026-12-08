/**
 * Telling the operator their `yap` is behind. Nothing runs in the background
 * and nothing is cached: a notice comes from the command being run.
 *
 * - Offline: a command that reads an instance's server version (status,
 *   upgrade, check, version run in an instance) notices when that server is a
 *   newer version than the CLI. The same version with another commit says
 *   nothing: commits cannot be ordered without the network.
 * - Online: `upgrade` and `version` look up the newest CLI build of the
 *   source this CLI tracks (cli/releases.ts), with a short timeout. A failed
 *   or slow lookup says nothing.
 *
 * A notice never stops a command or changes its exit code. It goes through
 * `warn` (stderr, or `warnings` in the `--json` document). YAP_NO_UPDATE_NOTICE=1
 * turns both off.
 *
 * Part of the manager-only CLI package, so it stays dependency-free.
 */
import { serverVersionIn } from "../instance/server.js";
import {
  compareVersions,
  displayVersion,
  ownBuildInfo,
  ownPackageRoot,
  readCliSource,
  type BuildInfo,
  type CliSource,
} from "../instance/version.js";
import { warn } from "./output.js";
import { newestBuild, releasesUrl } from "./releases.js";

/** How long the online lookup may take before it is given up, silently. */
export const NOTICE_LOOKUP_MS = 3000;

export function noticesOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.YAP_NO_UPDATE_NOTICE;
  return v !== undefined && v !== "" && v !== "0" && v !== "false";
}

/** The command that moves this CLI on: a pinned one has to be unpinned first. */
function selfUpdateCommand(source: CliSource): string {
  return source.kind === "release" && source.version ? "yap self-update --release" : "yap self-update";
}

/** The notice for a server newer than the CLI, or undefined. */
export function serverNewerNotice(
  serverVersion: string | null | undefined,
  cli: BuildInfo,
  source: CliSource,
): string | undefined {
  if (!serverVersion || (compareVersions(serverVersion, cli.version) ?? 0) <= 0) return undefined;
  return (
    `this instance's server is ${serverVersion}, newer than this yap (${displayVersion(cli)}): ` +
    `run ${selfUpdateCommand(source)}`
  );
}

export interface LookupOptions {
  cli?: BuildInfo;
  source?: CliSource;
  releases?: string;
  timeoutMs?: number;
}

/**
 * The notice for a newer CLI build of the tracked source, or undefined: none
 * newer, a pinned release, or the lookup failed. Never rejects.
 */
export async function newerCliNotice(opts: LookupOptions = {}): Promise<string | undefined> {
  try {
    const releases = opts.releases ?? releasesUrl();
    const cli = opts.cli ?? ownBuildInfo();
    const source = opts.source ?? readCliSource(ownPackageRoot());
    // A pin is a choice to stay; the release it names is its newest.
    if (source.kind === "release" && source.version) return undefined;
    const newest = await newestBuild(source, releases, opts.timeoutMs ?? NOTICE_LOOKUP_MS);
    const order = compareVersions(newest.version, cli.version);
    if (order === null) return undefined;
    // The edge build is the tip of main, so another commit at the same version is newer.
    const newer = order > 0 || (order === 0 && source.kind === "edge" && newest.commit !== null && newest.commit !== cli.commit);
    if (!newer) return undefined;
    return `a newer yap is available (${displayVersion(newest)}): run ${selfUpdateCommand(source)}`;
  } catch {
    return undefined;
  }
}

/** Starts the online lookup, unless notices are off. Await it with `noticeUpdates`. */
export function startLookup(opts?: LookupOptions): Promise<string | undefined> | undefined {
  return noticesOff() ? undefined : newerCliNotice(opts);
}

/** The version of the server installed in a folder, or undefined; never throws. */
export function installedServerVersion(dir: string): string | undefined {
  try {
    return serverVersionIn(dir);
  } catch {
    return undefined;
  }
}

/**
 * Warns about what is known: the server in `serverDir` being newer than this
 * CLI, and what a lookup started with `startLookup` found. Call it before the
 * command's `emit`.
 */
export async function noticeUpdates(opts: { serverDir?: string; lookup?: Promise<string | undefined> }): Promise<void> {
  if (noticesOff()) return;
  if (opts.serverDir !== undefined) {
    let notice: string | undefined;
    try {
      notice = serverNewerNotice(installedServerVersion(opts.serverDir), ownBuildInfo(), readCliSource(ownPackageRoot()));
    } catch {
      notice = undefined;
    }
    if (notice) warn(notice);
  }
  const online = await opts.lookup;
  if (online) warn(online);
}
