CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` text NOT NULL,
	`space_id` text NOT NULL,
	`bundle_id` text,
	`kind` text NOT NULL,
	`op` text NOT NULL,
	`entity_id` text NOT NULL,
	`item_type_id` text,
	`fields` text,
	`status` text,
	`actor_user_id` text,
	`source` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_bundle_id_idx` ON `events` (`bundle_id`,`id`);--> statement-breakpoint
CREATE INDEX `events_space_id_idx` ON `events` (`space_id`,`id`);--> statement-breakpoint
CREATE INDEX `events_at_idx` ON `events` (`at`);