/**
 * Packs the manager-only CLI as yap-cli.tgz: the `yap` bin with zero runtime
 * dependencies. The CLI tree imports nothing outside dist/cli and
 * dist/instance (the instance layer both packages share) except crypto.js
 * (pure node:crypto) and — lazily, for the repo-checkout fallbacks — serve.js
 * and backup/run.js, which are deliberately absent here. The full server
 * keeps shipping as yap-core.tgz via plain `npm pack`.
 *
 * The package also gets its own dist/build-info.json, which `yap version`
 * reads to tell a build between releases from the release itself (see
 * build-info.mjs), and which records the source the CLI tracks when
 * `YAP_CLI_SOURCE` says it (`release` or `edge`; the release and edge
 * workflows set it; unset, nothing is recorded and the CLI counts as tracking
 * the latest release). Beside yap-cli.tgz it writes yap-cli.json,
 * `{version, commit}`: what the edge prerelease publishes so `yap self-update`
 * and the update notice know what it holds. An edge build always records its
 * commit, even on a tagged commit, so the package and yap-cli.json agree.
 *
 * Usage: npm run pack:cli  (expects dist/ to be built)
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { CliSource } from "../src/instance/version.js";
import { buildInfo } from "./build-info.mjs";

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

/** The source YAP_CLI_SOURCE names, undefined when it is unset; anything else is refused. */
export function cliSourceFromEnv(env: NodeJS.ProcessEnv = process.env): CliSource | undefined {
  const value = env.YAP_CLI_SOURCE;
  if (!value) return undefined;
  if (value === "release" || value === "edge") return { kind: value };
  throw new Error(`YAP_CLI_SOURCE must be release or edge, got ${JSON.stringify(value)}`);
}

/** What the CLI package's dist/build-info.json records. */
export function cliBuildInfo(root: string, version: string, env: NodeJS.ProcessEnv = process.env): { commit?: string; source?: CliSource } {
  const source = cliSourceFromEnv(env);
  const info: { commit?: string; source?: CliSource } = buildInfo(root, version, env);
  if (source?.kind === "edge" && !info.commit) {
    info.commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  }
  if (source) info.source = source;
  return info;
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
    const info = cliBuildInfo(root, String(base.version));
    writeFileSync(join(staging, "dist", "build-info.json"), JSON.stringify(info) + "\n");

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
    const published = { version: String(base.version), commit: info.commit ?? null };
    writeFileSync(join(destination, "yap-cli.json"), JSON.stringify(published) + "\n");
    return target;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(packCli(resolve(import.meta.dirname, "..")));
}
