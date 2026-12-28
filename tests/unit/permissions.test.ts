/** The three permissions: what each includes, and the old names of a connection's role. */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "../../src/config.js";
import { runWithScope, assertAccountWrite, type TokenAuth } from "../../src/core/authScope.js";
import { checkKeyScope } from "../../src/core/keys.js";
import { formatScope, parseScopeParam, parseStoredScope } from "../../src/core/oauth.js";
import { KNOWN_CAPABILITIES, parsePermission, PERMISSION_CAPABILITIES, permissionCovers, PERMISSIONS } from "../../src/core/permissions.js";

const OLD = [
  ["read-only", "read"],
  ["member", "write"],
  ["admin", "manage"],
] as const;

describe("what a permission includes", () => {
  it("read, write and manage are exactly these capabilities", () => {
    expect(PERMISSION_CAPABILITIES.read).toEqual(["read_items", "read_files"]);
    expect([...PERMISSION_CAPABILITIES.write].sort()).toEqual([
      "create_bundles",
      "edit_bundles",
      "edit_docs",
      "edit_files",
      "edit_items",
      "edit_services",
      "read_files",
      "read_items",
      "run_services",
    ]);
    const onlyManage = KNOWN_CAPABILITIES.filter((c) => !PERMISSION_CAPABILITIES.write.includes(c));
    expect(onlyManage).toEqual(["delete_bundles", "manage_roles", "manage_space"]);
    expect(PERMISSION_CAPABILITIES.manage).toEqual(KNOWN_CAPABILITIES);
  });

  it("each covers itself and the ones below", () => {
    const covers = PERMISSIONS.map((held) => PERMISSIONS.filter((needed) => permissionCovers(held, needed)));
    expect(covers).toEqual([["read"], ["read", "write"], ["read", "write", "manage"]]);
  });
});

describe("the old names", () => {
  it.each(OLD)("%s is read as %s wherever a role is given or stored", (old, now) => {
    expect(parsePermission(old)).toBe(now);
    expect(checkKeyScope({ role: old })).toEqual({ role: now });
    expect(parseScopeParam(`role:${old}`)).toEqual({ role: now });
    expect(parseStoredScope(JSON.stringify({ role: old, spaces: ["s1"] }))).toEqual({ role: now, spaces: ["s1"] });
    expect(formatScope(parseStoredScope(JSON.stringify({ role: old }))!)).toBe(`role:${now}`);
    const env = { YAP_SYSADMIN_KEY: "sysadmin-key-0123456789", YAP_MASTER_KEY: randomBytes(32).toString("base64") };
    expect(loadConfig({ ...env, YAP_OAUTH_MAX_ROLE: old }).oauthMaxRole).toBe(now);
    expect(loadConfig({ ...env, YAP_OAUTH_MAX_ROLE: now }).oauthMaxRole).toBe(now);
    expect(() => loadConfig({ ...env, YAP_OAUTH_MAX_ROLE: "owner" })).toThrow(ConfigError);
  });

  it("the old and the new name of one role count as one role asked for, not several", () => {
    expect(parseScopeParam("role:read-only role:read")).toEqual({ role: "read" });
    expect(parseScopeParam("role:admin role:member role:read-only")).toEqual({ role: "write" });
  });

  it("nothing else is a permission, object keys included", () => {
    for (const value of ["", "owner", "Read", "toString", "__proto__", null, undefined, 1, ["read"]]) {
      expect(parsePermission(value), String(value)).toBeNull();
    }
  });
});

describe("a stored scope that cannot be read", () => {
  it("is null, never a scope with a role or a limit missing", () => {
    for (const stored of ['{"role":"root"}', "{}", "null", "not json", '"write"', '{"role":"write","spaces":"s1"}', '{"role":"write","bundles":[1]}']) {
      expect(parseStoredScope(stored), stored).toBeNull();
    }
  });

  it("and a role no check knows would not pass as able to write", () => {
    const auth = { source: "token", userId: "u", grantId: "g", scope: { role: "read-only" } } as unknown as TokenAuth;
    expect(() => runWithScope(auth, assertAccountWrite)).toThrow(/limited to read/);
  });
});
