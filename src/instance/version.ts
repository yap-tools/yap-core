/**
 * The one rule for what version a package is and how it is shown. Both the
 * server package and the CLI package ship this module and stay
 * dependency-free with it.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package version, and the commit its build recorded between releases (null for a release). */
export interface BuildInfo {
  version: string;
  commit: string | null;
}

/** `0.9.0`, or `0.9.0+abc1234` (semver build metadata) for a build between releases. */
export function displayVersion({ version, commit }: BuildInfo): string {
  return commit ? `${version}+${commit}` : version;
}

/**
 * The build of the package at `packageRoot`: the version from package.json and
 * the commit from dist/build-info.json (written by scripts/build-info.mjs, and
 * by installServer for a server installed from a git ref).
 */
export function readBuildInfo(packageRoot: string): BuildInfo {
  const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string };
  try {
    const info = JSON.parse(readFileSync(join(packageRoot, "dist", "build-info.json"), "utf8")) as { commit?: string };
    return { version, commit: info.commit ?? null };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { version, commit: null };
  }
}

/** The build of the package this code is running from. Resolves from src/ (tsx) and dist/ (built) alike. */
export function ownBuildInfo(): BuildInfo {
  return readBuildInfo(ownPackageRoot());
}

/**
 * What an installed CLI tracks, recorded as `source` in its dist/build-info.json:
 * the latest release, one pinned release (`vX.Y.Z`), or `edge`, the rolling
 * build of main that CI publishes as the `edge` prerelease. `yap self-update`
 * installs the newest build of it, and the update notice compares against it.
 */
export type CliSource = { kind: "release"; version?: string } | { kind: "edge" };

function buildInfoPath(packageRoot: string): string {
  return join(packageRoot, "dist", "build-info.json");
}

/** The record as written, or `{}` when there is none or it cannot be parsed. */
function readRecord(packageRoot: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(buildInfoPath(packageRoot), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A release tag: `vMAJOR.MINOR.PATCH`, with an optional prerelease. */
export const RELEASE_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Accepts only the shapes above; anything else is not a source. */
export function parseCliSource(value: unknown): CliSource | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { kind, version } = value as { kind?: unknown; version?: unknown };
  if (kind === "edge") return { kind: "edge" };
  if (kind !== "release") return undefined;
  return typeof version === "string" && RELEASE_TAG.test(version) ? { kind, version } : { kind };
}

/**
 * The source the CLI package at `packageRoot` tracks. A build that recorded
 * none (built by hand, or a release from before sources) tracks the latest release.
 */
export function readCliSource(packageRoot: string): CliSource {
  return parseCliSource(readRecord(packageRoot).source) ?? { kind: "release" };
}

/** Records the source in the package's build info, keeping its commit; renamed into place. */
export function recordCliSource(packageRoot: string, source: CliSource): void {
  const record = { ...readRecord(packageRoot), source };
  const path = buildInfoPath(packageRoot);
  const partial = `${path}.${process.pid}`;
  writeFileSync(partial, JSON.stringify(record) + "\n");
  renameSync(partial, path);
}

/** A source in words: `latest release`, `release v0.9.1`, `edge build of main`. */
export function describeCliSource(source: CliSource): string {
  if (source.kind === "edge") return "edge build of main";
  return source.version ? `release ${source.version}` : "latest release";
}

/** The CLI package this code runs from. */
export function ownPackageRoot(): string {
  return fileURLToPath(new URL("../..", import.meta.url));
}

/**
 * Orders two package versions by semver precedence (`MAJOR.MINOR.PATCH`, a
 * leading `v` and `+build` metadata ignored, a prerelease before its
 * release): negative when `a` is older, 0 when equal, positive when newer.
 * Null when either cannot be read as a version.
 */
export function compareVersions(a: string, b: string): number | null {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return Math.sign(d);
  }
  const [pa, pb] = [x[4], y[4]];
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const ia = pa.split(".");
  const ib = pb.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
    const [ea, eb] = [ia[i], ib[i]];
    if (ea === undefined) return -1;
    if (eb === undefined) return 1;
    if (ea === eb) continue;
    const [na, nb] = [/^\d+$/.test(ea), /^\d+$/.test(eb)];
    if (na && nb) return Math.sign(Number(ea) - Number(eb));
    if (na) return -1;
    if (nb) return 1;
    return ea < eb ? -1 : 1;
  }
  return 0;
}
