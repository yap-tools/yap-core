/**
 * The rule both builds (`npm run build` and `pack:cli`) use to record the
 * commit a package was built from, and the script that writes it.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildInfo } from "../../scripts/build-info.mjs";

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

describe("scripts/build-info.mjs, as `npm run build` runs it", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A package with the script in it and a `.git` that is not a repository. */
  const pkg = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "yap-build-script-"));
    dirs.push(dir);
    mkdirSync(join(dir, "scripts"));
    cpSync(resolve(import.meta.dirname, "../../scripts/build-info.mjs"), join(dir, "scripts", "build-info.mjs"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    return dir;
  };
  const written = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "dist", "build-info.json"), "utf8"));
  const runScript = (dir: string): void => {
    const env = { ...process.env };
    delete env.GITHUB_REF_TYPE;
    execFileSync(process.execPath, [join(dir, "scripts", "build-info.mjs")], { env, stdio: "pipe" });
  };

  it("writes dist/build-info.json", () => {
    const dir = pkg();
    runScript(dir);
    expect(written(dir)).toEqual({});
  });

  it("records nothing, without failing the build, when git cannot answer", () => {
    const dir = pkg();
    writeFileSync(join(dir, ".git"), "gitdir: nowhere\n");
    runScript(dir);
    expect(written(dir)).toEqual({});
    expect(() => buildInfo(dir, "1.2.3", {})).toThrow();
  });
});
