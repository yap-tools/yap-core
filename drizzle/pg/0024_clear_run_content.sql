ALTER TABLE "runs" ADD COLUMN "clear_after" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "clears_at" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cleared_at" text;--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "clear_runs_after" integer;--> statement-breakpoint
CREATE INDEX "runs_clears_idx" ON "runs" USING btree ("clears_at");