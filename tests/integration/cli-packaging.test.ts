/**
 * The packed manager-only CLI, end to end: yap-cli.tgz installs with zero
 * dependencies, the installed bin runs, refuses to serve where no server is
 * vendored, and drives a running instance over its API with the sysadmin key
 * from .env — proving the manager needs nothing but Node.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildInfo } from "../../scripts/build-info.mjs";
import { packCli } from "../../scripts/pack-cli.js";
import { bootTestApp, TEST_SYSADMIN_KEY, type TestApp } from "../helpers/app.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");

describe("packed CLI (yap-cli.tgz)", () => {
  let app: TestApp;
  let work: string;
  let entry: string;

  async function yap(
    args: string[],
    cwd: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith("YAP_") || k === "YAP_NO_UPDATE_NOTICE")));
    try {
      const { stdout, stderr } = await run(process.execPath, [entry, ...args], {
        cwd,
        env: env as NodeJS.ProcessEnv,
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  beforeAll(async () => {
    await run("npm", ["run", "build", "--silent"], { cwd: ROOT });
    const tarball = packCli(ROOT);

    work = mkdtempSync(join(tmpdir(), "yap-cli-install-"));
    await run("npm", ["install", "--no-fund", "--no-audit", "--loglevel=error", tarball], { cwd: work });
    entry = join(work, "node_modules", "yap-cli", "dist", "index.js");

    app = await bootTestApp();
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    rmSync(work, { recursive: true, force: true });
    rmSync(join(ROOT, "yap-cli.tgz"), { force: true });
  });

  it("installs with zero dependencies", () => {
    const pkg = JSON.parse(readFileSync(join(work, "node_modules", "yap-cli", "package.json"), "utf8"));
    expect(pkg.dependencies).toBeUndefined();
    // npm installed exactly the one package — no transitive tree.
    const lock = JSON.parse(readFileSync(join(work, "package-lock.json"), "utf8"));
    const installed = Object.keys(lock.packages).filter((p) => p.startsWith("node_modules/"));
    expect(installed).toEqual(["node_modules/yap-cli"]);
  });

  it("`npm run build` records the server package's build too", () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(JSON.parse(readFileSync(join(ROOT, "dist", "build-info.json"), "utf8"))).toEqual(buildInfo(ROOT, version));
  });

  it("ships build-info.json, and version shows the commit it records", async () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const file = join(work, "node_modules", "yap-cli", "dist", "build-info.json");
    const packed = readFileSync(file, "utf8");
    expect(JSON.parse(packed)).toEqual(buildInfo(ROOT, version));

    try {
      for (const [info, shown, commit] of [
        [{ commit: "2440b62" }, `${version}+2440b62`, "2440b62"],
        [{}, version, null],
      ] as const) {
        writeFileSync(file, JSON.stringify(info));
        for (const name of ["version", "--version", "-v"]) {
          const res = await yap([name], work);
          expect(res.code).toBe(0);
          expect(res.stdout.trim()).toBe(shown);
        }
        const json = await yap(["version", "--json"], work);
        expect(JSON.parse(json.stdout)).toEqual({ version, commit, source: { kind: "release" } });
      }
    } finally {
      writeFileSync(file, packed);
    }
  });

  it("refuses to serve where no server is vendored, with a clear error", async () => {
    const bare = join(work, "bare");
    mkdirSync(bare);
    const res = await yap(["serve"], bare);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no server installed here");
    expect(res.stderr).toContain("yap init");
  });

  it("hands `yap check` to the installed server, and refuses one that predates it", async () => {
    const dir = join(work, "check-instance");
    const dist = join(dir, "node_modules", "yap-core", "dist");
    mkdirSync(join(dist, "cli"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "yap-core", "package.json"), JSON.stringify({ version: "0.8.0", type: "module" }));
    writeFileSync(join(dist, "cli", "output.js"), "");
    writeFileSync(join(dist, "index.js"), 'console.log("server got " + process.argv.slice(2).join(" "));\n');

    const old = await yap(["check"], dir);
    expect(old.code).toBe(2);
    expect(old.stderr).toContain("predates `yap check`");
    expect(old.stderr).toContain("yap upgrade");

    mkdirSync(join(dist, "check"));
    writeFileSync(join(dist, "check", "run.js"), "");
    const current = await yap(["check"], dir);
    expect(current.code).toBe(0);
    expect(current.stdout.trim()).toBe("server got check");
  });

  it("drives an instance's API with the sysadmin key, with no server dependencies installed", async () => {
    const dir = join(work, "instance");
    mkdirSync(dir);
    writeFileSync(join(dir, ".env"), `YAP_BASE_URL=${app.baseUrl}\nYAP_SYSADMIN_KEY=${TEST_SYSADMIN_KEY}\n`);

    const created = await yap(["users", "create", "Packed"], dir);
    expect(created.stderr).toBe("");
    expect(created.code).toBe(0);
    expect(created.stdout).toContain(`  MCP  ${app.baseUrl}/mcp  (Authorization: Bearer <key>)`);
    expect(created.stdout).toContain(`  REST ${app.baseUrl}/v1`);

    const listed = await yap(["users", "list", "--json"], dir);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout).data.some((u: { name: string }) => u.name === "Packed")).toBe(true);

    // A content route refuses the sysadmin key; yap api passes the refusal on.
    const content = await yap(["api", "GET", "/v1/spaces"], dir);
    expect(content.code).toBe(1);
    expect(JSON.parse(content.stdout).error).toBeDefined();
  });
}, 180_000);
