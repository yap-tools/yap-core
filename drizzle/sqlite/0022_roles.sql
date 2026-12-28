PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`resource_type` text NOT NULL,
	`resource_id` text NOT NULL,
	`role` text,
	`capability` text,
	`effect` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "grants_role_or_right" CHECK((role IS NULL) = (capability IS NOT NULL) AND (role IS NULL) = (effect IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_grants`("id", "user_id", "resource_type", "resource_id", "role", "capability", "effect", "created_at") SELECT "id", "user_id", "resource_type", "resource_id", NULL, "capability", "effect", "created_at" FROM `grants`;--> statement-breakpoint
DROP TABLE `grants`;--> statement-breakpoint
ALTER TABLE `__new_grants` RENAME TO `grants`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `grants_lookup_idx` ON `grants` (`user_id`,`resource_id`,`capability`);--> statement-breakpoint
CREATE UNIQUE INDEX `grants_role_idx` ON `grants` (`user_id`,`resource_type`,`resource_id`) WHERE role IS NOT NULL;--> statement-breakpoint
-- Deleting a bundle moves from edit_bundles to its own capability, so everyone
-- keeps what they have: each edit_bundles row, denies included, is copied. A
-- row that already used the name as a custom capability is renamed first, so it
-- keeps counting as one and does not start to decide this.
UPDATE `grants` SET `capability` = 'custom_delete_bundles' WHERE `capability` = 'delete_bundles';--> statement-breakpoint
INSERT INTO `grants` (`id`, `user_id`, `resource_type`, `resource_id`, `capability`, `effect`, `created_at`)
SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', (abs(random()) % 4) + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))), `user_id`, `resource_type`, `resource_id`, 'delete_bundles', `effect`, `created_at`
FROM `grants` WHERE `capability` = 'edit_bundles';
