/**
 * `yap self-update` and the update notice, against a local fake of the GitHub
 * releases: `latest` redirects to its tag, `download/<tag>/yap-cli.tgz` serves
 * a packed fake yap-cli, and `download/edge/yap-cli.json` names the edge
 * build. Self-update runs the real npm into a temp prefix laid out like a
 * global install (`<prefix>/lib/node_modules/yap-cli`).
 */
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { emit, flushWarnings, setJsonMode, warn } from "../../src/cli/output.js";
import { newestBuild, releasesUrl } from "../../src/cli/releases.js";
import { cmdSelfUpdate, installPrefix, REF_REFUSED, requestedSource } from "../../src/cli/self-update.js";
import { newerCliNotice, noticesOff, serverNewerNotice } from "../../src/cli/update-notice.js";
import { CliError } from "../../src/instance/errors.js";
import { readBuildInfo, readCliSource, type CliSource } from "../../src/instance/version.js";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "../..");
const TSX = join(ROOT, "node_modules/.bin/tsx");
const ENTRY = join(ROOT, "src/index.ts");
const isRoot = process.getuid?.() === 0;

const temps: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "yap-self-update-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  setJsonMode(false);
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of temps.splice(0)) {
    try {
      execFileSync("chmod", ["-R", "u+w", dir]);
    } catch {
      // best effort
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A packed fake yap-cli at a version, with the build info its build recorded. */
function packFake(version: string, info: Record<string, unknown>): Buffer {
  const dir = temp();
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "yap-cli", version, type: "module", bin: { yap: "dist/index.js" }, files: ["dist"] }),
  );
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.js"), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)});\n`);
  writeFileSync(join(dir, "dist", "build-info.json"), JSON.stringify(info));
  const name = execFileSync("npm", ["pack", "--loglevel=error"], { cwd: dir, encoding: "utf8" }).trim().split("\n").pop()!;
  return readFileSync(join(dir, name));
}

interface Fake {
  base: string;
  /** Paths requested, in order. */
  hits: string[];
  latest: string | null;
  tarballs: Map<string, Buffer>;
  edge: { version: string; commit: string } | null;
  /** Never answer anything (for the timeout). */
  hang: boolean;
}

let server: Server;
let fake: Fake;

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    fake.hits.push(path);
    if (fake.hang) return; // never answers
    if (path === "/releases/latest" && fake.latest) {
      res.writeHead(302, { location: `https://example.invalid/yap/releases/tag/${fake.latest}` });
      return res.end();
    }
    if (path === "/releases/download/edge/yap-cli.json" && fake.edge) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(fake.edge));
    }
    const tgz = /^\/releases\/download\/([^/]+)\/yap-cli\.tgz$/.exec(path)?.[1];
    if (tgz && fake.tarballs.has(tgz)) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(fake.tarballs.get(tgz));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  fake = { base: `http://127.0.0.1:${port}/releases`, hits: [], latest: null, tarballs: new Map(), edge: null, hang: false };
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

function resetFake(): void {
  Object.assign(fake, { hits: [], latest: null, tarballs: new Map(), edge: null, hang: false });
}

// Built once: packing takes a moment.
const builds = {
  release090: () => packFake("0.9.0", { source: { kind: "release" } }),
  release091: () => packFake("0.9.1", { source: { kind: "release" } }),
  edgeA: () => packFake("0.9.1", { commit: "aaaaaaa", source: { kind: "edge" } }),
  edgeB: () => packFake("0.9.1", { commit: "bbbbbbb", source: { kind: "edge" } }),
};
let packed: Record<keyof typeof builds, Buffer>;
beforeAll(() => {
  packed = Object.fromEntries(Object.entries(builds).map(([k, f]) => [k, f()])) as typeof packed;
}, 60_000);

/**
 * A prefix with the given fake installed the way install.sh does it, from the
 * fake server (asynchronously: the server answers from this process).
 */
async function installed(tag: string, tarball: Buffer, source?: CliSource): Promise<string> {
  const prefix = temp();
  fake.tarballs.set(tag, tarball);
  await run("npm", [
    "install",
    "-g",
    "--prefix",
    prefix,
    "--no-fund",
    "--no-audit",
    "--no-update-notifier",
    "--loglevel=error",
    `${fake.base}/download/${tag}/yap-cli.tgz`,
  ]);
  const root = join(prefix, "lib", "node_modules", "yap-cli");
  if (source) {
    const file = join(root, "dist", "build-info.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), source }));
  }
  return root;
}

/** Runs self-update in JSON mode and returns its document. */
async function selfUpdate(root: string, argv: string[] = []): Promise<any> {
  setJsonMode(true);
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await cmdSelfUpdate(argv, { packageRoot: root, releases: fake.base });
  vi.restoreAllMocks();
  return JSON.parse(out);
}

describe("self-update flags", () => {
  it("track main through edge, go back to releases, or pin one", () => {
    expect(requestedSource([])).toBeUndefined();
    expect(requestedSource(["--edge"])).toEqual({ kind: "edge" });
    expect(requestedSource(["--ref", "main"])).toEqual({ kind: "edge" });
    expect(requestedSource(["--release"])).toEqual({ kind: "release" });
    expect(requestedSource(["--version", "v0.9.1"])).toEqual({ kind: "release", version: "v0.9.1" });
    expect(requestedSource(["--version", "0.9.1"])).toEqual({ kind: "release", version: "v0.9.1" });
  });

  it("refuses any ref but main, two sources at once, and a version that is not one", () => {
    expect(() => requestedSource(["--ref", "feature-x"])).toThrow(REF_REFUSED);
    expect(() => requestedSource(["--edge", "--release"])).toThrow(/give one of/);
    expect(() => requestedSource(["--version", "latest"])).toThrow(/--version takes a release/);
    for (const argv of [["--ref", "dev"], ["--edge", "--version", "v1.0.0"]]) {
      try {
        requestedSource(argv);
      } catch (err) {
        expect((err as CliError).code).toBe("usage");
      }
    }
  });

  it("finds the prefix of an npm global install, and refuses anything else", () => {
    expect(installPrefix("/opt/node/lib/node_modules/yap-cli")).toBe("/opt/node");
    expect(() => installPrefix(ROOT)).toThrow(/not from an installed yap-cli/);
  });
});

describe("yap self-update", () => {
  afterEach(resetFake);

  it("installs the newest release into the prefix it runs from", async () => {
    const root = await installed("v0.9.0", packed.release090);
    fake.latest = "v0.9.1";
    fake.tarballs.set("v0.9.1", packed.release091);
    const doc = await selfUpdate(root);
    expect(doc).toEqual({ from: "0.9.0", fromCommit: null, to: "0.9.1", toCommit: null, source: { kind: "release" }, changed: true });
    expect(readBuildInfo(root).version).toBe("0.9.1");
    expect(readCliSource(root)).toEqual({ kind: "release" });
    expect(fake.hits).toContain("/releases/download/v0.9.1/yap-cli.tgz");
  });

  it("says so when it is already the newest, and installs nothing", async () => {
    const root = await installed("v0.9.1", packed.release091);
    fake.latest = "v0.9.1";
    fake.hits = [];
    const doc = await selfUpdate(root);
    expect(doc.changed).toBe(false);
    expect(doc.to).toBe("0.9.1");
    expect(fake.hits).toEqual(["/releases/latest"]);
  });

  it("follows the edge build of main to a new commit at the same version", async () => {
    const root = await installed("edge", packed.edgeA);
    expect(readCliSource(root)).toEqual({ kind: "edge" });
    fake.edge = { version: "0.9.1", commit: "bbbbbbb" };
    fake.tarballs.set("edge", packed.edgeB);
    const doc = await selfUpdate(root);
    expect(doc).toMatchObject({ from: "0.9.1", fromCommit: "aaaaaaa", to: "0.9.1", toCommit: "bbbbbbb", changed: true });
    expect(readCliSource(root)).toEqual({ kind: "edge" });
  });

  it("is newest on edge when yap-cli.json names its own commit", async () => {
    const root = await installed("edge", packed.edgeA);
    fake.edge = { version: "0.9.1", commit: "aaaaaaa" };
    expect((await selfUpdate(root)).changed).toBe(false);
  });

  it("switches from releases to edge, and records it", async () => {
    const root = await installed("v0.9.0", packed.release090);
    fake.edge = { version: "0.9.1", commit: "bbbbbbb" };
    fake.tarballs.set("edge", packed.edgeB);
    const doc = await selfUpdate(root, ["--edge"]);
    expect(doc).toMatchObject({ to: "0.9.1", toCommit: "bbbbbbb", source: { kind: "edge" }, changed: true });
    expect(readCliSource(root)).toEqual({ kind: "edge" });
  });

  it("switches from edge back to the latest release, even at the same version", async () => {
    const root = await installed("edge", packed.edgeA);
    fake.latest = "v0.9.1";
    fake.tarballs.set("v0.9.1", packed.release091);
    const doc = await selfUpdate(root, ["--release"]);
    expect(doc).toMatchObject({ from: "0.9.1", fromCommit: "aaaaaaa", to: "0.9.1", toCommit: null, changed: true });
    expect(readCliSource(root)).toEqual({ kind: "release" });
  });

  it("pins a release, and a plain self-update then keeps the pin", async () => {
    const root = await installed("v0.9.1", packed.release091);
    fake.tarballs.set("v0.9.0", packed.release090);
    const doc = await selfUpdate(root, ["--version", "v0.9.0"]);
    expect(doc).toMatchObject({ from: "0.9.1", to: "0.9.0", source: { kind: "release", version: "v0.9.0" }, changed: true });
    expect(readCliSource(root)).toEqual({ kind: "release", version: "v0.9.0" });

    fake.latest = "v0.9.1";
    fake.hits = [];
    expect((await selfUpdate(root)).changed).toBe(false);
    expect(fake.hits).toEqual([]); // a pin needs no lookup
  });

  it("refuses a latest redirect that names no release tag", async () => {
    const root = await installed("v0.9.0", packed.release090);
    for (const bad of ["v1.0.0%2F..%2Fx", "nightly"]) {
      fake.latest = bad;
      await expect(cmdSelfUpdate([], { packageRoot: root, releases: fake.base })).rejects.toThrow(/did not point at a release/);
    }
  });

  it("fails without changing anything when the releases cannot be read", async () => {
    const root = await installed("v0.9.0", packed.release090);
    await expect(cmdSelfUpdate([], { packageRoot: root, releases: fake.base })).rejects.toThrow(/did not point at a release/);
    expect(readBuildInfo(root).version).toBe("0.9.0");
  });

  it.skipIf(isRoot)("refuses a prefix it cannot write, names the sudo command and changes nothing", async () => {
    const root = await installed("v0.9.0", packed.release090);
    const modules = join(root, "..");
    fake.latest = "v0.9.1";
    fake.tarballs.set("v0.9.1", packed.release091);
    chmodSync(modules, 0o555);
    const before = statSync(join(root, "package.json")).mtimeMs;
    try {
      const err = await cmdSelfUpdate(["--release"], { packageRoot: root, releases: fake.base }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).message).toContain(`\`sudo ${join(modules, "..", "..", "bin", "yap")} self-update --release\``);
      expect((err as CliError).message).toContain("nothing was changed");
    } finally {
      chmodSync(modules, 0o755);
    }
    expect(readBuildInfo(root).version).toBe("0.9.0");
    expect(statSync(join(root, "package.json")).mtimeMs).toBe(before);
    expect(fake.hits).not.toContain("/releases/download/v0.9.1/yap-cli.tgz");
  });
});

describe("the update notice", () => {
  afterEach(resetFake);

  const cli = { version: "0.9.0", commit: null };

  it("offline: a newer server warns, the same version with another commit does not", () => {
    expect(serverNewerNotice("0.10.0", cli, { kind: "release" })).toBe(
      "this instance's server is 0.10.0, newer than this yap (0.9.0): run yap self-update",
    );
    expect(serverNewerNotice("0.9.0", { version: "0.9.0", commit: "abc1234" }, { kind: "edge" })).toBeUndefined();
    expect(serverNewerNotice("0.8.2", cli, { kind: "release" })).toBeUndefined();
    expect(serverNewerNotice(undefined, cli, { kind: "release" })).toBeUndefined();
    expect(serverNewerNotice("0.10.0", cli, { kind: "release", version: "v0.9.0" })).toContain("yap self-update --release");
  });

  it("online: names a newer release, and nothing when this is the newest", async () => {
    fake.latest = "v0.9.1";
    const opts = { releases: fake.base, source: { kind: "release" } as CliSource };
    expect(await newerCliNotice({ ...opts, cli })).toBe("a newer yap is available (0.9.1): run yap self-update");
    expect(await newerCliNotice({ ...opts, cli: { version: "0.9.1", commit: null } })).toBeUndefined();
    // A build between releases is not behind the release of its own version.
    expect(await newerCliNotice({ ...opts, cli: { version: "0.9.1", commit: "abc1234" } })).toBeUndefined();
  });

  it("online: on edge, another commit at the same version is newer", async () => {
    fake.edge = { version: "0.9.0", commit: "bbbbbbb" };
    const opts = { releases: fake.base, source: { kind: "edge" } as CliSource };
    expect(await newerCliNotice({ ...opts, cli: { version: "0.9.0", commit: "aaaaaaa" } })).toBe(
      "a newer yap is available (0.9.0+bbbbbbb): run yap self-update",
    );
    expect(await newerCliNotice({ ...opts, cli: { version: "0.9.0", commit: "bbbbbbb" } })).toBeUndefined();
  });

  it("online: a pinned release looks nothing up", async () => {
    fake.latest = "v0.9.1";
    expect(await newerCliNotice({ releases: fake.base, cli, source: { kind: "release", version: "v0.9.0" } })).toBeUndefined();
    expect(fake.hits).toEqual([]);
  });

  it("online: says nothing when the lookup fails or times out", async () => {
    expect(await newerCliNotice({ releases: fake.base, cli, source: { kind: "release" } })).toBeUndefined(); // 404
    expect(await newerCliNotice({ releases: "http://127.0.0.1:1/releases", cli, source: { kind: "release" } })).toBeUndefined();
    fake.hang = true;
    const started = Date.now();
    expect(await newerCliNotice({ releases: fake.base, cli, source: { kind: "edge" }, timeoutMs: 300 })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reads the releases root from YAP_RELEASES_URL, and newestBuild needs none for a pin", async () => {
    expect(releasesUrl({ YAP_RELEASES_URL: "https://mirror.invalid/r/" })).toBe("https://mirror.invalid/r");
    expect(() => releasesUrl({ YAP_RELEASES_URL: "http://mirror.invalid/r" })).toThrow(/must be https/);
    expect(releasesUrl({})).toBe("https://github.com/yap-tools/yap-core/releases");
    expect(await newestBuild({ kind: "release", version: "v0.8.0" }, "http://127.0.0.1:1", 100)).toEqual({
      version: "0.8.0",
      commit: null,
      tag: "v0.8.0",
    });
  });

  it("is off with YAP_NO_UPDATE_NOTICE=1", () => {
    expect(noticesOff({ YAP_NO_UPDATE_NOTICE: "1" })).toBe(true);
    expect(noticesOff({})).toBe(false);
    expect(noticesOff({ YAP_NO_UPDATE_NOTICE: "0" })).toBe(false);
  });
});

describe("warn", () => {
  it("adds notices to the JSON document as warnings", () => {
    setJsonMode(true);
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out += String(chunk);
      return true;
    });
    warn("one");
    warn("two");
    emit({ ok: true });
    expect(JSON.parse(out)).toEqual({ ok: true, warnings: ["one", "two"] });
  });

  it("goes to stderr without --json, and for a document that is not an object", () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
    warn("plain");
    setJsonMode(true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    warn("beside an array");
    emit([1]);
    warn("flushed");
    flushWarnings();
    expect(errors).toEqual(["note: plain", "note: beside an array", "note: flushed"]);
  });
});

/** The real entry, with the notice on and the fake releases. */
async function yap(args: string[], cwd: string, env: Record<string, string> = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("YAP_")));
  try {
    const r = await run(TSX, [ENTRY, ...args], { cwd, env: { ...base, YAP_RELEASES_URL: fake.base, ...env } });
    return { code: 0, ...r };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** An instance folder whose installed server is at `version`. */
function instanceAt(version: string): string {
  const dir = temp();
  mkdirSync(join(dir, "node_modules", "yap-core"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "yap-core", "package.json"), JSON.stringify({ version }));
  return dir;
}

describe("notices through the entry", () => {
  afterEach(resetFake);
  const own = () => readBuildInfo(ROOT).version;

  it("yap version notices a newer release on stderr, and a newer server in its folder", async () => {
    fake.latest = "v99.0.0";
    const r = await yap(["version"], instanceAt("98.0.0"));
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(new RegExp(`^${own().replace(/\./g, "\\.")}`));
    expect(r.stderr).toContain("note: this instance's server is 98.0.0, newer than this yap");
    expect(r.stderr).toContain("note: a newer yap is available (99.0.0): run yap self-update");
  });

  it("puts them in warnings under --json, and YAP_NO_UPDATE_NOTICE=1 silences both", async () => {
    fake.latest = "v99.0.0";
    const dir = instanceAt("98.0.0");
    const r = await yap(["version", "--json"], dir);
    expect(r.stderr).toBe("");
    const doc = JSON.parse(r.stdout);
    expect(doc.warnings).toHaveLength(2);
    expect(doc.warnings[1]).toBe("a newer yap is available (99.0.0): run yap self-update");

    fake.hits = [];
    const quiet = await yap(["version", "--json"], dir, { YAP_NO_UPDATE_NOTICE: "1" });
    expect(JSON.parse(quiet.stdout).warnings).toBeUndefined();
    expect(fake.hits).toEqual([]);
  });

  it("a server at the CLI's own version, or an unreachable release server, says nothing and exits 0", async () => {
    const r = await yap(["version"], instanceAt(own()), { YAP_RELEASES_URL: "http://127.0.0.1:1/releases" });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
  });

  it("yap status warns about a newer server and keeps its exit code", async () => {
    const dir = instanceAt("98.0.0");
    writeFileSync(join(dir, ".env"), "YAP_PORT=1\n");
    fake.latest = "v99.0.0";
    const r = await yap(["status", "--json"], dir);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    // status does not look online: only the offline notice.
    expect(doc.warnings).toEqual([expect.stringContaining("this instance's server is 98.0.0")]);
    expect(fake.hits).toEqual([]);
  });

  it("self-update from a checkout refuses with how to install one", async () => {
    const r = await yap(["self-update"], temp());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not from an installed yap-cli");
    expect(existsSync(join(ROOT, "lib"))).toBe(false);
  });
});
