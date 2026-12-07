/** The one rule for reading and showing a package's version. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { displayVersion, readBuildInfo } from "../../src/instance/version.js";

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
