ALTER TABLE "grants" ALTER COLUMN "capability" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "grants" ALTER COLUMN "effect" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "role" text;--> statement-breakpoint
CREATE UNIQUE INDEX "grants_role_idx" ON "grants" USING btree ("user_id","resource_type","resource_id") WHERE role IS NOT NULL;--> statement-breakpoint
ALTER TABLE "grants" ADD CONSTRAINT "grants_role_or_right" CHECK ((role IS NULL) = (capability IS NOT NULL) AND (role IS NULL) = (effect IS NOT NULL));--> statement-breakpoint
-- Deleting a bundle moves from edit_bundles to its own capability, so everyone
-- keeps what they have: each edit_bundles row, denies included, is copied. A
-- row that already used the name as a custom capability is renamed first, so it
-- keeps counting as one and does not start to decide this.
UPDATE "grants" SET "capability" = 'custom_delete_bundles' WHERE "capability" = 'delete_bundles';--> statement-breakpoint
INSERT INTO "grants" ("id", "user_id", "resource_type", "resource_id", "capability", "effect", "created_at")
SELECT gen_random_uuid()::text, "user_id", "resource_type", "resource_id", 'delete_bundles', "effect", "created_at"
FROM "grants" WHERE "capability" = 'edit_bundles';
