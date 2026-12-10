/** The one rule for reading and showing a package's version. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  compareVersions,
  displayVersion,
  readBuildInfo,
  readCliSource,
  recordCliSource,
} from "../../src/instance/version.js";

describe("displayVersion", () => {
  it("is the plain version for a release", () => {
    expect(displayVersion({ version: "0.9.0", commit: null })).toBe("0.9.0");
  });

  it("appends the commit as semver build metadata", () => {
    expect(displayVersion({ version: "0.9.0", commit: "abc1234" })).toBe("0.9.0+abc1234");
  });
});

describe("readBuildInfo", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const pkg = (info?: object): string => {
    const dir = mkdtempSync(join(tmpdir(), "yap-version-"));
    dirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    if (info) {
      mkdirSync(join(dir, "dist"));
      writeFileSync(join(dir, "dist", "build-info.json"), JSON.stringify(info));
    }
    return dir;
  };

  it("takes the version from package.json and the commit from dist/build-info.json", () => {
    expect(readBuildInfo(pkg({ commit: "abc1234" }))).toEqual({ version: "1.2.3", commit: "abc1234" });
  });

  it("has no commit for a release build, or where nothing was recorded", () => {
    expect(readBuildInfo(pkg({}))).toEqual({ version: "1.2.3", commit: null });
    expect(readBuildInfo(pkg())).toEqual({ version: "1.2.3", commit: null });
  });
});

describe("compareVersions", () => {
  it.each([
    ["0.10.0", "0.9.0", 1],
    ["0.9.0", "0.9.1", -1],
    ["v1.0.0", "1.0.0", 0],
    ["0.9.0+abc1234", "0.9.0", 0],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0-rc.2", "1.0.0-rc.10", -1],
    ["1.0.0-alpha", "1.0.0-1", 1],
  ])("%s against %s is %i", (a, b, order) => {
    expect(compareVersions(a, b)).toBe(order);
  });

  it("is null for something that is not a version", () => {
    expect(compareVersions("main", "0.9.0")).toBeNull();
  });
});

describe("the CLI's source", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const pkg = (info?: object): string => {
    const dir = mkdtempSync(join(tmpdir(), "yap-source-"));
    dirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    mkdirSync(join(dir, "dist"));
    if (info) writeFileSync(join(dir, "dist", "build-info.json"), JSON.stringify(info));
    return dir;
  };

  it("counts a build that recorded none, or a broken one, as tracking the latest release", () => {
    expect(readCliSource(pkg())).toEqual({ kind: "release" });
    expect(readCliSource(pkg({ commit: "abc1234" }))).toEqual({ kind: "release" });
    expect(readCliSource(pkg({ source: { kind: "nightly" } }))).toEqual({ kind: "release" });
  });

  it("reads edge and pinned releases", () => {
    expect(readCliSource(pkg({ source: { kind: "edge" } }))).toEqual({ kind: "edge" });
    expect(readCliSource(pkg({ source: { kind: "release", version: "v0.9.1" } }))).toEqual({ kind: "release", version: "v0.9.1" });
  });

  it("records a source and keeps the commit", () => {
    const dir = pkg({ commit: "abc1234", source: { kind: "edge" } });
    recordCliSource(dir, { kind: "release", version: "v0.9.0" });
    expect(readBuildInfo(dir)).toEqual({ version: "1.2.3", commit: "abc1234" });
    expect(readCliSource(dir)).toEqual({ kind: "release", version: "v0.9.0" });
  });
});
