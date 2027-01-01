ALTER TABLE `runs` ADD `clear_after` integer;--> statement-breakpoint
ALTER TABLE `runs` ADD `clears_at` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `cleared_at` text;--> statement-breakpoint
CREATE INDEX `runs_clears_idx` ON `runs` (`clears_at`);--> statement-breakpoint
ALTER TABLE `services` ADD `clear_runs_after` integer;