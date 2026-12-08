/**
 * npm builds a git ref from a source archive without `.git`, so installServer
 * records the commit in the installed server from npm's lockfile. npm is a
 * stub on PATH that writes what a real install leaves behind.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installServer, type Source } from "../../src/instance/server.js";
import { readBuildInfo } from "../../src/instance/version.js";

const SHA = "abc1234" + "0".repeat(33);

/** Installs yap-core with an empty build record, and a lockfile resolving it to FAKE_RESOLVED. */
const FAKE_NPM = `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const at = args.indexOf("--prefix");
const root = at >= 0 ? args[at + 1] : process.cwd();
const pkg = join(root, "node_modules", "yap-core");
mkdirSync(join(pkg, "dist"), { recursive: true });
writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "0.9.0" }));
writeFileSync(join(pkg, "dist", "build-info.json"), "{}");
writeFileSync(join(root, "npm-args.json"), JSON.stringify(args));
const resolved = process.env.FAKE_RESOLVED;
writeFileSync(join(root, "package-lock.json"), JSON.stringify({ packages: { "node_modules/yap-core": { resolved } } }));
`;

let dir: string;
let envBefore: NodeJS.ProcessEnv;

beforeEach(() => {
  envBefore = { ...process.env };
  dir = mkdtempSync(join(tmpdir(), "yap-install-"));
  writeFileSync(join(dir, "npm"), FAKE_NPM);
  chmodSync(join(dir, "npm"), 0o755);
  process.env.PATH = `${dir}:${process.env.PATH}`;
  process.env.FAKE_RESOLVED = `git+ssh://git@example.com/yap-core.git#${SHA}`;
});

afterEach(() => {
  process.env.PATH = envBefore.PATH;
  delete process.env.FAKE_RESOLVED;
  rmSync(dir, { recursive: true, force: true });
});

const git: Source = { kind: "git", ref: "main" };
const build = (prefix: string) => readBuildInfo(join(prefix, "node_modules", "yap-core"));
const npmArgs = (prefix: string): string[] => JSON.parse(readFileSync(join(prefix, "npm-args.json"), "utf8"));

describe("installServer and the installed server's build record", () => {
  it("records the lockfile's commit after an install from a git ref", async () => {
    await installServer(dir, git);
    expect(build(dir)).toEqual({ version: "0.9.0", commit: "abc1234" });
    // Whatever the operator's npm config says: a stale lockfile would name the wrong commit.
    expect(npmArgs(dir)).toContain("--package-lock=true");
  });

  it("records it in a staged copy too", async () => {
    const staging = join(dir, "staging");
    await installServer(dir, git, { prefix: staging });
    expect(build(staging)).toEqual({ version: "0.9.0", commit: "abc1234" });
  });

  it("leaves a release install's record alone", async () => {
    await installServer(dir, { kind: "release" });
    expect(build(dir)).toEqual({ version: "0.9.0", commit: null });
  });

  it("writes nothing when the lockfile has no commit", async () => {
    process.env.FAKE_RESOLVED = "https://example.com/yap-core.tgz";
    await installServer(dir, git);
    expect(readFileSync(join(dir, "node_modules", "yap-core", "dist", "build-info.json"), "utf8")).toBe("{}");
  });
});
