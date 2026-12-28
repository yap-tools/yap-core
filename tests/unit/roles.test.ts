/** The four roles: what each includes, the order they decide in, and the old names of a connection's role. */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "../../src/config.js";
import { runWithScope, assertAccountWrite, assertCanCreateSpaces, assertCanManageCredentials, type TokenAuth } from "../../src/core/authScope.js";
import { decide, type GrantRow } from "../../src/core/capabilities.js";
import { checkKeyScope } from "../../src/core/keys.js";
import { formatScope, parseScopeParam, parseStoredScope } from "../../src/core/oauth.js";
import { isRole, KNOWN_CAPABILITIES, parseConnectionRole, ROLE_CAPABILITIES, ROLES, roleWithin } from "../../src/core/roles.js";

const OLD = [
  ["read-only", "reader"],
  ["member", "editor"],
  ["admin", "manager"],
] as const;

describe("what a role includes", () => {
  it("reader, writer, editor and manager are exactly these capabilities", () => {
    const reader = ["read_items", "read_files"];
    const writer = [...reader, "edit_items", "edit_files", "run_services"];
    const editor = [...writer, "edit_docs", "edit_services", "edit_bundles", "create_bundles"];
    const manager = [...editor, "delete_bundles", "manage_roles", "manage_space"];
    expect(ROLE_CAPABILITIES).toEqual({ reader, writer, editor, manager });
    expect([...manager].sort()).toEqual([...KNOWN_CAPABILITIES].sort());
  });

  it("roleWithin compares the lists", () => {
    expect(ROLES.map((limit) => ROLES.filter((role) => roleWithin(role, limit)))).toEqual([
      ["reader"],
      ["reader", "writer"],
      ["reader", "writer", "editor"],
      ["reader", "writer", "editor", "manager"],
    ]);
  });
});

describe("decide, with roles", () => {
  const role = (id: string, name: string): GrantRow => ({ id, role: name, capability: null, effect: null });
  const right = (id: string, capability: string, effect: string): GrantRow => ({ id, role: null, capability, effect });
  const allowed = (bundle: GrantRow[], space: GrantRow[]) => KNOWN_CAPABILITIES.filter((c) => decide(c, bundle, space).allowed);
  const list = (name: keyof typeof ROLE_CAPABILITIES) => KNOWN_CAPABILITIES.filter((c) => ROLE_CAPABILITIES[name].includes(c));

  it("names the role and where it was given", () => {
    expect(decide("edit_items", [], [role("r", "writer")])).toEqual({
      allowed: true,
      decidedBy: { grantId: "r", level: "space", effect: "allow", role: "writer" },
    });
    expect(decide("edit_docs", [role("b", "writer")], [role("s", "editor")])).toEqual({
      allowed: false,
      decidedBy: { grantId: "b", level: "bundle", effect: "deny", role: "writer" },
    });
  });

  it("single rights on a bundle leave the rest to the space's role", () => {
    expect(allowed([right("b1", "edit_docs", "allow"), right("b2", "edit_items", "deny")], [role("s", "writer")]).sort()).toEqual(
      ["edit_docs", "edit_files", "read_files", "read_items", "run_services"],
    );
  });

  it("a role on a bundle decides alone, over single rights on the space too", () => {
    expect(allowed([role("b", "reader")], [right("s", "edit_items", "allow")])).toEqual(list("reader"));
    expect(allowed([role("b", "editor")], [right("s", "edit_items", "deny")])).toEqual(list("editor"));
  });

  it("an unknown role gives nothing and lets nothing through from the space", () => {
    for (const name of ["owner", "admin", "member", "read-only", "Manager", "", "constructor"]) {
      expect(isRole(name)).toBe(false);
      expect(allowed([], [role("s", name)]), name).toEqual([]);
      expect(allowed([role("b", name)], [role("s", "editor")]), name).toEqual([]);
      expect(decide("read_items", [role("b", name)], [role("s", "editor")]).decidedBy).toBe("default_deny");
    }
  });

  it("whoever manages roles on the space does so in a bundle where a role leaves it out", () => {
    const withManageRoles = [...ROLE_CAPABILITIES.reader, "manage_roles"].sort();
    expect(allowed([role("b", "reader")], [role("s", "manager")]).sort()).toEqual(withManageRoles);
    expect(allowed([role("b", "reader")], [right("s", "manage_roles", "allow")]).sort()).toEqual(withManageRoles);
    expect(decide("manage_roles", [right("b", "manage_roles", "deny")], [role("s", "manager")]).allowed).toBe(true);
    // Single rights in both places: a deny on the bundle wins, as before roles.
    expect(decide("manage_roles", [right("b", "manage_roles", "deny")], [right("s", "manage_roles", "allow")]).allowed).toBe(false);
    expect(decide("manage_roles", [role("b", "reader")], [role("s", "editor")]).allowed).toBe(false);
  });

  it("custom capabilities are decided by their own rows, beside a role", () => {
    expect(decide("publish", [role("b", "manager")], []).allowed).toBe(false);
    expect(decide("publish", [role("b", "reader")], [right("s", "publish", "allow")]).allowed).toBe(true);
    expect(decide("publish", [role("b", "reader"), right("d", "publish", "deny")], [right("s", "publish", "allow")]).allowed).toBe(false);
  });
});

describe("the old names", () => {
  it.each(OLD)("%s is read as %s wherever a role is given or stored", (old, now) => {
    expect(parseConnectionRole(old)).toBe(now);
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
    expect(parseScopeParam("role:read-only role:reader")).toEqual({ role: "reader" });
    expect(parseScopeParam("role:admin role:member role:read-only")).toEqual({ role: "editor" });
  });

  it("nothing else is a role, object keys included", () => {
    for (const value of ["", "owner", "Reader", "read", "write", "manage", "toString", "__proto__", null, undefined, 1, ["reader"]]) {
      expect(parseConnectionRole(value), String(value)).toBeNull();
    }
  });
});

describe("a stored scope that cannot be read", () => {
  it("is null, never a scope with a role or a limit missing", () => {
    for (const stored of ['{"role":"root"}', "{}", "null", "not json", '"writer"', '{"role":"writer","spaces":"s1"}', '{"role":"writer","bundles":[1]}']) {
      expect(parseStoredScope(stored), stored).toBeNull();
    }
  });

  it("and a role no check knows would not pass where a role is checked by name", () => {
    for (const role of ["read-only", "member", "admin", "root"]) {
      for (const source of ["token", "key"]) {
        const auth = { source, userId: "u", grantId: "g", keyId: "k", scope: { role } } as unknown as TokenAuth;
        for (const check of [assertAccountWrite, assertCanCreateSpaces, assertCanManageCredentials]) {
          expect(() => runWithScope(auth, check), `${source} ${role} ${check.name}`).toThrow();
        }
      }
    }
  });
});
