/**
 * The one rule for what version a package is and how it is shown. Both the
 * server package and the CLI package ship this module and stay
 * dependency-free with it.
 */
import { readFileSync } from "node:fs";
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
  return readBuildInfo(fileURLToPath(new URL("../..", import.meta.url)));
}
