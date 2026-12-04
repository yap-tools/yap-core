/**
 * The CLI's target: always the instance in the cwd — its base URL and its
 * sysadmin key, both from .env. No user key and no remote instance.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { apiRequest } from "../../src/cli/client.js";
import { localTarget } from "../../src/cli/target.js";
import { getFreeLoopbackPort } from "../../src/rest/edge.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "yap-target-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("localTarget", () => {
  it("resolves the base URL and sysadmin key from the instance's .env", () => {
    const dir = tempDir();
    writeFileSync(join(dir, ".env"), "YAP_PORT=9123\nYAP_SYSADMIN_KEY=yap_sys_local\n");
    const target = localTarget(dir, {});
    expect(target.baseUrl).toBe("http://localhost:9123");
    expect(target.sysKey()).toBe("yap_sys_local");
  });

  it("ignores YAP_URL and YAP_KEY", () => {
    const dir = tempDir();
    writeFileSync(join(dir, ".env"), "YAP_PORT=9123\nYAP_SYSADMIN_KEY=yap_sys_local\n");
    const target = localTarget(dir, { YAP_URL: "https://elsewhere.example", YAP_KEY: "yk_env" });
    expect(target.baseUrl).toBe("http://localhost:9123");
    expect(target.sysKey()).toBe("yap_sys_local");
  });

  it("errors lazily outside an instance directory", () => {
    const target = localTarget(tempDir(), {});
    expect(() => target.sysKey()).toThrow(/no YAP_SYSADMIN_KEY found/);
  });
});

describe("apiRequest connection errors", () => {
  it("suggests `yap start`", async () => {
    const closed = `http://127.0.0.1:${await getFreeLoopbackPort()}`;
    await expect(apiRequest(closed, "GET", "/health", "k")).rejects.toThrow(/could not reach .*yap start/);
  });
});
