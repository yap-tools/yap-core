/**
 * Deep unit coverage of the three-state capability resolution algorithm:
 * bundle beats space; deny beats allow at the same level; absence inherits,
 * ultimately default-deny; personal-space ownership bypasses rows entirely.
 */
import { describe, expect, it } from "vitest";

import { runWithScope, type KeyAuth } from "../../src/core/authScope.js";
import { decide, effectiveCapabilities, normalizeCapability, resolveCapability } from "../../src/core/capabilities.js";
import { createDb, type Db } from "../../src/db/index.js";

const row = (id: string, effect: string) => ({ id, effect, role: null, capability: "edit_items" });
const allow = (id: string) => row(id, "allow");
const deny = (id: string) => row(id, "deny");

describe("decide (pure most-specific-wins evaluation)", () => {
  it("defaults to deny when no rows exist", () => {
    expect(decide("edit_items", [], [])).toEqual({ allowed: false, decidedBy: "default_deny" });
  });

  it("space allow grants", () => {
    expect(decide("edit_items", [], [allow("s1")])).toEqual({
      allowed: true,
      decidedBy: { grantId: "s1", level: "space", effect: "allow" },
    });
  });

  it("space deny denies", () => {
    expect(decide("edit_items", [], [deny("s1")])).toEqual({
      allowed: false,
      decidedBy: { grantId: "s1", level: "space", effect: "deny" },
    });
  });

  it("deny beats allow at the space level", () => {
    const decision = decide("edit_items", [], [allow("s1"), deny("s2")]);
    expect(decision.allowed).toBe(false);
    expect(decision.decidedBy).toEqual({ grantId: "s2", level: "space", effect: "deny" });
  });

  it("bundle allow grants with no space rows", () => {
    expect(decide("edit_items", [allow("b1")], [])).toEqual({
      allowed: true,
      decidedBy: { grantId: "b1", level: "bundle", effect: "allow" },
    });
  });

  it("bundle deny overrides a space allow (revoke on one bundle)", () => {
    const decision = decide("edit_items", [deny("b1")], [allow("s1")]);
    expect(decision.allowed).toBe(false);
    expect(decision.decidedBy).toEqual({ grantId: "b1", level: "bundle", effect: "deny" });
  });

  it("bundle allow overrides a space deny", () => {
    const decision = decide("edit_items", [allow("b1")], [deny("s1")]);
    expect(decision.allowed).toBe(true);
    expect(decision.decidedBy).toEqual({ grantId: "b1", level: "bundle", effect: "allow" });
  });

  it("bundle allow with absent space rows grants (no inheritance needed)", () => {
    expect(decide("edit_items", [allow("b1")], []).allowed).toBe(true);
  });

  it("deny beats allow at the bundle level even when space allows", () => {
    const decision = decide("edit_items", [allow("b1"), deny("b2")], [allow("s1")]);
    expect(decision.allowed).toBe(false);
    expect(decision.decidedBy).toEqual({ grantId: "b2", level: "bundle", effect: "deny" });
  });

  it("absence at the bundle level inherits the space decision", () => {
    expect(decide("edit_items", [], [allow("s1")]).allowed).toBe(true);
    expect(decide("edit_items", [], [deny("s1")]).allowed).toBe(false);
  });
});

describe("normalizeCapability", () => {
  it("normalizes legacy hook capabilities", () => {
    expect(normalizeCapability("fire_hooks")).toBe("run_services");
    expect(normalizeCapability("edit_hooks")).toBe("edit_services");
    expect(normalizeCapability("run_services")).toBe("run_services");
  });
});

describe("resolveCapability (db-backed)", () => {
  async function setup(): Promise<{
    db: Db;
    userId: string;
    spaceId: string;
    bundleId: string;
    insertGrant: (resourceType: string, resourceId: string, capability: string, effect: string) => Promise<string>;
  }> {
    const db = await createDb({ dialect: "sqlite", path: ":memory:" });
    await db.migrate();
    const now = new Date().toISOString();
    const { users, spaces, bundles, grants } = db.tables;
    await db.client.insert(users).values({ id: "u1", name: "U", createdAt: now });
    await db.client.insert(spaces).values({
      id: "sp1", ownerId: "u1", name: "S", description: "", keywords: "", context: "",
      personal: 0, createdAt: now, updatedAt: now,
    });
    await db.client.insert(bundles).values({
      id: "bn1", spaceId: "sp1", name: "B", description: "", createdAt: now, updatedAt: now,
    });
    let n = 0;
    return {
      db,
      userId: "u1",
      spaceId: "sp1",
      bundleId: "bn1",
      insertGrant: async (resourceType, resourceId, capability, effect) => {
        const id = `g${++n}`;
        await db.client.insert(grants).values({
          id, userId: "u1", resourceType, resourceId, capability, effect, createdAt: now,
        });
        return id;
      },
    };
  }

  const space = (personal = 0, ownerId = "u1") => ({ id: "sp1", ownerId, personal });

  it("space allow cascades to the bundle as baseline", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "run_services", "allow");
    const decision = await resolveCapability(db, "u1", "run_services", { space: space(), bundleId: "bn1" });
    expect(decision.allowed).toBe(true);
    await db.close();
  });

  it("bundle-level deny overrides the space allow, and the deciding row is identifiable", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "run_services", "allow");
    const denyId = await insertGrant("bundle", "bn1", "run_services", "deny");
    const decision = await resolveCapability(db, "u1", "run_services", { space: space(), bundleId: "bn1" });
    expect(decision).toEqual({
      allowed: false,
      decidedBy: { grantId: denyId, level: "bundle", effect: "deny" },
    });
    await db.close();
  });

  it("rows for other bundles do not leak into the check", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "run_services", "allow");
    await insertGrant("bundle", "other-bundle", "run_services", "deny");
    const decision = await resolveCapability(db, "u1", "run_services", { space: space(), bundleId: "bn1" });
    expect(decision.allowed).toBe(true);
    await db.close();
  });

  it("rows for other capabilities do not leak into the check", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "edit_items", "allow");
    const decision = await resolveCapability(db, "u1", "read_items", { space: space(), bundleId: "bn1" });
    expect(decision).toEqual({ allowed: false, decidedBy: "default_deny" });
    await db.close();
  });

  it("personal-space owner holds every capability implicitly, rows unconsulted", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "read_items", "deny"); // would deny if consulted
    const decision = await resolveCapability(db, "u1", "read_items", { space: space(1), bundleId: "bn1" });
    expect(decision).toEqual({ allowed: true, decidedBy: "personal_owner" });
    await db.close();
  });

  it("personal space does not grant non-owners anything", async () => {
    const { db } = await setup();
    const decision = await resolveCapability(db, "u1", "read_items", { space: space(1, "someone-else") });
    expect(decision.allowed).toBe(false);
    await db.close();
  });

  it("open-ended capability names resolve like any other", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "deploy_rockets", "allow");
    const decision = await resolveCapability(db, "u1", "deploy_rockets", { space: space() });
    expect(decision.allowed).toBe(true);
    await db.close();
  });

  it("space-only context ignores bundle rows entirely", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("bundle", "bn1", "manage_roles", "allow");
    const decision = await resolveCapability(db, "u1", "manage_roles", { space: space() });
    expect(decision.allowed).toBe(false);
    await db.close();
  });

  it("effectiveCapabilities applies per-capability overrides", async () => {
    const { db, insertGrant } = await setup();
    await insertGrant("space", "sp1", "read_items", "allow");
    await insertGrant("space", "sp1", "run_services", "allow");
    await insertGrant("bundle", "bn1", "run_services", "deny");
    await insertGrant("bundle", "bn1", "custom_cap", "allow");
    const atSpace = await effectiveCapabilities(db, "u1", { space: space() });
    expect(atSpace).toContain("read_items");
    expect(atSpace).toContain("run_services");
    expect(atSpace).not.toContain("custom_cap");
    const atBundle = await effectiveCapabilities(db, "u1", { space: space(), bundleId: "bn1" });
    expect(atBundle).toContain("read_items"); // inherited baseline
    expect(atBundle).not.toContain("run_services"); // bundle deny overrides
    expect(atBundle).toContain("custom_cap"); // bundle-only allow
    await db.close();
  });

  describe("under a scoped access key", () => {
    const keyAuth = (role: KeyAuth["scope"]["role"]): KeyAuth => ({ source: "key", userId: "u1", keyId: "k1", scope: { role } });

    it("clamps by the role mask ahead of the personal-owner shortcut, naming the key as the reason", async () => {
      const { db } = await setup();
      const ctx = { space: space(1), bundleId: "bn1" };
      const decision = await runWithScope(keyAuth("reader"), () => resolveCapability(db, "u1", "edit_items", ctx));
      expect(decision).toEqual({ allowed: false, decidedBy: "key_scope" });
      expect((await runWithScope(keyAuth("reader"), () => resolveCapability(db, "u1", "read_items", ctx))).allowed).toBe(true);
      expect(await runWithScope(keyAuth("reader"), () => effectiveCapabilities(db, "u1", ctx))).toEqual(["read_files", "read_items"]);
      await db.close();
    });

    it("never adds authority: the user's grants still decide inside the mask", async () => {
      const { db, insertGrant } = await setup();
      await insertGrant("space", "sp1", "read_items", "allow");
      const ctx = { space: space(), bundleId: "bn1" };
      const manager = await runWithScope(keyAuth("manager"), () => effectiveCapabilities(db, "u1", ctx));
      expect(manager).toEqual(["read_items"]);
      const editor = await runWithScope(keyAuth("editor"), () => resolveCapability(db, "u1", "edit_items", ctx));
      expect(editor.allowed).toBe(false);
      expect(editor.decidedBy).toBe("default_deny");
      await db.close();
    });

    it("editor masks deleting bundles and managing the space, manager masks nothing", async () => {
      const { db } = await setup();
      const ctx = { space: space(1) };
      const editor = await runWithScope(keyAuth("editor"), () => effectiveCapabilities(db, "u1", ctx));
      expect(editor).toContain("edit_services");
      expect(editor).toContain("edit_bundles");
      expect(editor).not.toContain("delete_bundles");
      expect(editor).not.toContain("manage_roles");
      expect(editor).not.toContain("manage_space");
      expect(await runWithScope(keyAuth("manager"), () => effectiveCapabilities(db, "u1", ctx))).toEqual(
        await effectiveCapabilities(db, "u1", ctx),
      );
      await db.close();
    });
  });
});
