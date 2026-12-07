/**
 * The manager-only CLI package variant: yap-cli.tgz carries the `yap` bin
 * with zero runtime dependencies, derived at pack time from the real
 * package.json. The server package (yap-core.tgz) is untouched.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildInfo, cliPackageJson, CLI_DIST_FILES } from "../../scripts/pack-cli.js";

const base = {
  name: "yap-core",
  version: "0.2.1",
  description: "Yap: API-first…",
  type: "module",
  license: "MIT",
  author: "Troels Abrahamsen",
  repository: { type: "git", url: "git+https://github.com/yap-tools/yap-core.git" },
  homepage: "https://github.com/yap-tools/yap-core#readme",
  bugs: { url: "https://github.com/yap-tools/yap-core/issues" },
  keywords: ["mcp"],
  engines: { node: ">=22" },
  bin: { yap: "dist/index.js" },
  files: ["dist", "drizzle", ".env.example"],
  scripts: { prepare: "npm run build", build: "tsc -p tsconfig.build.json" },
  dependencies: { "better-sqlite3": "^12.10.0", pg: "^8.21.0" },
  devDependencies: { vitest: "^4.1.8" },
};

describe("cliPackageJson", () => {
  const pkg = cliPackageJson(base);

  it("renames the package and keeps the bin and version", () => {
    expect(pkg.name).toBe("yap-cli");
    expect(pkg.version).toBe("0.2.1");
    expect(pkg.bin).toEqual({ yap: "dist/index.js" });
  });

  it("has zero dependencies of any kind", () => {
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
  });

  it("drops scripts so packing the staged dir never runs prepare/build", () => {
    expect(pkg.scripts).toBeUndefined();
  });

  it("ships only dist (no drizzle migrations, no .env.example)", () => {
    expect(pkg.files).toEqual(["dist"]);
  });

  it("carries identity fields through", () => {
    expect(pkg.license).toBe("MIT");
    expect(pkg.engines).toEqual({ node: ">=22" });
    expect(pkg.repository).toEqual(base.repository);
  });
});

describe("CLI_DIST_FILES", () => {
  it("covers the entry, the cli and instance trees, and crypto — nothing server-side", () => {
    expect(CLI_DIST_FILES).toContain("index.js");
    expect(CLI_DIST_FILES).toContain("crypto.js");
    expect(CLI_DIST_FILES).toContain("cli");
    expect(CLI_DIST_FILES).toContain("instance");
    expect(CLI_DIST_FILES).not.toContain("serve.js");
    expect(CLI_DIST_FILES).not.toContain("server.js");
  });
});

describe("buildInfo", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "yap-build-info-"));
    dirs.push(dir);
    return dir;
  };
  const git = (dir: string, ...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  /** A checkout with one commit, and that commit's short sha. */
  const checkout = (): { dir: string; sha: string } => {
    const dir = tempDir();
    git(dir, "init", "--quiet");
    git(dir, "commit", "--quiet", "--allow-empty", "-m", "one");
    return { dir, sha: git(dir, "rev-parse", "--short", "HEAD") };
  };

  it("records the commit of an untagged checkout", () => {
    const { dir, sha } = checkout();
    expect(buildInfo(dir, "1.2.3", {})).toEqual({ commit: sha });
    expect(buildInfo(dir, "1.2.3", { GITHUB_REF_TYPE: "branch" })).toEqual({ commit: sha });
  });

  it("records the commit when HEAD carries another version's tag, or has moved past the release tag", () => {
    const { dir, sha } = checkout();
    git(dir, "tag", "v1.2.2");
    expect(buildInfo(dir, "1.2.3", {})).toEqual({ commit: sha });
    git(dir, "tag", "v1.2.3");
    git(dir, "commit", "--quiet", "--allow-empty", "-m", "two");
    expect(buildInfo(dir, "1.2.3", {})).toEqual({ commit: git(dir, "rev-parse", "--short", "HEAD") });
  });

  it("records no commit for a tag build in CI", () => {
    const { dir } = checkout();
    expect(buildInfo(dir, "1.2.3", { GITHUB_REF_TYPE: "tag" })).toEqual({});
  });

  it.each([
    ["lightweight", []],
    ["annotated", ["-a", "-m", "v1.2.3"]],
  ])("records no commit when HEAD is the %s release tag", (_kind, flags) => {
    const { dir } = checkout();
    git(dir, "tag", ...flags, "v1.2.3");
    expect(buildInfo(dir, "1.2.3", {})).toEqual({});
  });

  it("records no commit outside a git checkout", () => {
    expect(buildInfo(tempDir(), "1.2.3", {})).toEqual({});
  });

  it("does not take the commit of a repository that merely surrounds the source", () => {
    const { dir } = checkout();
    const source = join(dir, "unpacked");
    mkdirSync(source);
    expect(buildInfo(source, "1.2.3", {})).toEqual({});
  });
});
