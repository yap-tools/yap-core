-- Deleting a bundle moves from edit_bundles to its own capability, so everyone
-- keeps what they have: each edit_bundles row, denies included, is copied.
INSERT INTO "grants" ("id", "user_id", "resource_type", "resource_id", "capability", "effect", "created_at")
SELECT gen_random_uuid()::text, "user_id", "resource_type", "resource_id", 'delete_bundles', "effect", "created_at"
FROM "grants" WHERE "capability" = 'edit_bundles';
