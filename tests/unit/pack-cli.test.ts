/**
 * The manager-only CLI package variant: yap-cli.tgz carries the `yap` bin
 * with zero runtime dependencies, derived at pack time from the real
 * package.json. The server package (yap-core.tgz) is untouched.
 */
import { describe, expect, it } from "vitest";

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { cliBuildInfo, cliPackageJson, cliSourceFromEnv, CLI_DIST_FILES } from "../../scripts/pack-cli.js";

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

describe("the source a CLI build records", () => {
  const root = resolve(import.meta.dirname, "../..");
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

  it("comes from YAP_CLI_SOURCE: release, edge or nothing", () => {
    expect(cliSourceFromEnv({})).toBeUndefined();
    expect(cliSourceFromEnv({ YAP_CLI_SOURCE: "release" })).toEqual({ kind: "release" });
    expect(cliSourceFromEnv({ YAP_CLI_SOURCE: "edge" })).toEqual({ kind: "edge" });
    expect(() => cliSourceFromEnv({ YAP_CLI_SOURCE: "main" })).toThrow(/release or edge/);
  });

  it("an edge build always records its commit, even where a release would record none", () => {
    // A tag run in CI records no commit for a release; edge keeps it.
    expect(cliBuildInfo(root, "0.0.0", { GITHUB_REF_TYPE: "tag", YAP_CLI_SOURCE: "release" })).toEqual({ source: { kind: "release" } });
    expect(cliBuildInfo(root, "0.0.0", { GITHUB_REF_TYPE: "tag", YAP_CLI_SOURCE: "edge" })).toEqual({
      commit: head,
      source: { kind: "edge" },
    });
  });

  it("records no source for a hand build", () => {
    expect(cliBuildInfo(root, "0.0.0", {}).source).toBeUndefined();
  });
});
