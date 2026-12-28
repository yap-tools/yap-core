/**
 * 0022 lets a grant row hold a role, and gives deleting a bundle its own
 * capability: every edit_bundles row is copied to a delete_bundles row for the
 * same person, place and effect. Nobody's rights change on upgrade.
 */
import { expect, it } from "vitest";

import { describeEachAdapter } from "../helpers/adapters.js";

const now = "2026-01-01T00:00:00.000Z";

describeEachAdapter("migration-0022", (adapter) => {
  it("copies edit_bundles rows, denies and duplicates included, and nothing else", async () => {
    const db = await adapter.makeFreshDb();
    try {
      await db.migrateTo(21);
      await db.insertRows("users", [
        { id: "u1", name: "ada", created_at: now },
        { id: "u2", name: "bob", created_at: now },
      ]);
      const before = [
        ["g1", "u1", "space", "s1", "edit_bundles", "allow"],
        ["g2", "u1", "bundle", "b1", "edit_bundles", "deny"],
        ["g3", "u2", "bundle", "b1", "edit_bundles", "allow"],
        ["g4", "u2", "bundle", "b1", "edit_bundles", "allow"],
        ["g5", "u2", "space", "s1", "manage_space", "allow"],
        ["g6", "u2", "space", "s1", "read_items", "deny"],
        ["g7", "u2", "space", "s1", "publish", "allow"],
      ] as const;
      await db.insertRows(
        "grants",
        // The name was free for a custom capability before: such a row stays one, under another name.
        [...before, ["old", "u2", "space", "s2", "delete_bundles", "allow"] as const].map(([id, user_id, resource_type, resource_id, capability, effect]) => ({
          id, user_id, resource_type, resource_id, capability, effect, created_at: now,
        })),
      );
      await db.migrate();

      const after = await db.client.select().from(db.tables.grants);
      const row = (g: (typeof after)[number]) => [g.id, g.userId, g.resourceType, g.resourceId, g.capability, g.effect];
      const kept = after.filter((g) => before.some(([id]) => id === g.id));
      expect(kept.map(row).sort()).toEqual(before.map((b) => [...b]).sort());
      expect(after.every((g) => g.role === null)).toBe(true);
      const renamed = after.filter((g) => g.id === "old");
      const copies = after.filter((g) => !kept.includes(g) && g.id !== "old");
      expect(copies.map((g) => row(g).slice(1)).sort()).toEqual([
        ["u1", "bundle", "b1", "delete_bundles", "deny"],
        ["u1", "space", "s1", "delete_bundles", "allow"],
        ["u2", "bundle", "b1", "delete_bundles", "allow"],
        ["u2", "bundle", "b1", "delete_bundles", "allow"],
      ]);
      expect(renamed.map(row)).toEqual([["old", "u2", "space", "s2", "custom_delete_bundles", "allow"]]);
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      for (const copy of copies) {
        expect(copy.id).toMatch(uuid);
        expect(copy.createdAt).toBe(now);
      }
    } finally {
      await db.close();
    }
  });
});
