CREATE TABLE `artifact_asset_pins` (
	`id` text PRIMARY KEY NOT NULL,
	`artifact_id` text NOT NULL,
	`name` text NOT NULL,
	`revision_id` text NOT NULL,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`revision_id`) REFERENCES `artifact_asset_revisions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_asset_pins_artifact_name_idx` ON `artifact_asset_pins` (`artifact_id`,`name`);--> statement-breakpoint
CREATE INDEX `artifact_asset_pins_revision_idx` ON `artifact_asset_pins` (`revision_id`);--> statement-breakpoint
CREATE TABLE `artifact_asset_revisions` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`revision` integer NOT NULL,
	`mime_type` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`storage_key` text NOT NULL,
	`shareable` integer DEFAULT 0 NOT NULL,
	`source_bundle_id` text,
	`source_asset_id` text,
	`source_revision` integer,
	`source_url` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `artifact_assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_asset_revisions_asset_revision_idx` ON `artifact_asset_revisions` (`asset_id`,`revision`);--> statement-breakpoint
CREATE TABLE `artifact_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`bundle_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`last_revision` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`bundle_id`) REFERENCES `bundles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifact_assets_bundle_name_idx` ON `artifact_assets` (`bundle_id`,`name`);