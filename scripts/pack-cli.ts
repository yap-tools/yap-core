/**
 * Packs the manager-only CLI as yap-cli.tgz: the `yap` bin with zero runtime
 * dependencies. The CLI tree imports nothing outside dist/cli and
 * dist/instance (the instance layer both packages share) except crypto.js
 * (pure node:crypto) and — lazily, for the repo-checkout fallbacks — serve.js
 * and backup/run.js, which are deliberately absent here. The full server
 * keeps shipping as yap-core.tgz via plain `npm pack`.
 *
 * The package also gets dist/build-info.json, which `yap version` reads to
 * tell a build between releases from the release itself (see buildInfo).
 *
 * Usage: npm run pack:cli  (expects dist/ to be built)
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CLI_PACKAGE = "yap-cli";

/** What the CLI package ships from dist/ — the entry, the cli and instance trees, crypto. */
export const CLI_DIST_FILES = ["index.js", "cli", "instance", "crypto.js"];

type PackageJson = Record<string, unknown>;

/** The yap-cli variant of package.json: same identity, no dependencies. */
export function cliPackageJson(base: PackageJson): PackageJson {
  const carried = [
    "version",
    "type",
    "license",
    "author",
    "repository",
    "homepage",
    "bugs",
    "keywords",
    "engines",
    "bin",
  ] as const;
  const pkg: PackageJson = {
    name: CLI_PACKAGE,
    description: "The yap command: creates, runs, and manages Yap instances. Manager only — instances vendor their own server (yap-core).",
  };
  for (const field of carried) {
    if (base[field] !== undefined) pkg[field] = base[field];
  }
  pkg.files = ["dist"];
  return pkg;
}

/**
 * What dist/build-info.json records: `{ commit }` (short sha) for a build from
 * a git checkout between releases, `{}` for a release build. A release build
 * is a tag run in CI, or a HEAD tagged v<version>. Sources that are not a
 * checkout of their own count as a release, even inside another repository.
 */
export function buildInfo(root: string, version: string, env: NodeJS.ProcessEnv = process.env): { commit?: string } {
  if (env.GITHUB_REF_TYPE === "tag" || !existsSync(join(root, ".git"))) return {};
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (git("tag", "--points-at", "HEAD").split("\n").includes(`v${version}`)) return {};
  return { commit: git("rev-parse", "--short", "HEAD") };
}

export function packCli(root: string): string {
  const base = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageJson;
  const staging = mkdtempSync(join(tmpdir(), "yap-cli-pack-"));
  try {
    for (const file of CLI_DIST_FILES) {
      cpSync(join(root, "dist", file), join(staging, "dist", file), { recursive: true });
    }
    cpSync(join(root, "LICENSE"), join(staging, "LICENSE"));
    writeFileSync(join(staging, "package.json"), JSON.stringify(cliPackageJson(base), null, 2) + "\n");
    writeFileSync(join(staging, "dist", "build-info.json"), JSON.stringify(buildInfo(root, String(base.version))) + "\n");

    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    // npm writes straight into the repo root: the temp dir can be on another
    // filesystem, which a rename cannot cross.
    const destination = resolve(root);
    const artifact = execFileSync(npm, ["pack", "--loglevel=error", "--pack-destination", destination], {
      cwd: staging,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .pop()!;
    const target = join(destination, "yap-cli.tgz");
    renameSync(join(destination, artifact), target);
    return target;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(packCli(resolve(import.meta.dirname, "..")));
}
