/**
 * Records the commit a package is built from, in dist/build-info.json (read by
 * src/instance/version.ts). `npm run build` runs this file, so every server
 * build has one; pack-cli.ts uses the same rule for the CLI package. npm
 * builds a GitHub git ref from a source archive, which has no `.git`; for
 * that case installServer (src/instance/server.ts) records the commit.
 *
 * Plain JavaScript: it needs nothing but Node wherever `prepare` runs.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What dist/build-info.json records: `{ commit }` (short sha) for a build from
 * a git checkout between releases, `{}` for a release build. A release build
 * is a tag run in CI, or a HEAD tagged v<version>. Sources that are not a
 * checkout of their own count as a release, even inside another repository.
 */
export function buildInfo(root, version, env = process.env) {
  if (env.GITHUB_REF_TYPE === "tag" || !existsSync(join(root, ".git"))) return {};
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (git("tag", "--points-at", "HEAD").split("\n").includes(`v${version}`)) return {};
  return { commit: git("rev-parse", "--short", "HEAD") };
}

function writeOwnBuildInfo() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  let info = {};
  try {
    info = buildInfo(root, version);
  } catch (err) {
    // The commit is only a label: a git that cannot answer must not fail the install.
    console.warn(`build-info: no commit recorded (${err.message.split("\n")[0]})`);
  }
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });
  // Renamed into place, so a process reading it never sees half a file.
  const partial = join(dist, `build-info.json.${process.pid}`);
  writeFileSync(partial, JSON.stringify(info) + "\n");
  renameSync(partial, join(dist, "build-info.json"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeOwnBuildInfo();
