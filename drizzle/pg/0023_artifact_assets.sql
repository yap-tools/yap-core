CREATE TABLE "artifact_asset_pins" (
	"id" text PRIMARY KEY NOT NULL,
	"artifact_id" text NOT NULL,
	"name" text NOT NULL,
	"revision_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "artifact_asset_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"revision" integer NOT NULL,
	"mime_type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"shareable" integer DEFAULT 0 NOT NULL,
	"source_bundle_id" text,
	"source_asset_id" text,
	"source_revision" integer,
	"source_url" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "artifact_assets" (
	"id" text PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"last_revision" integer NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "artifact_asset_pins" ADD CONSTRAINT "artifact_asset_pins_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_asset_pins" ADD CONSTRAINT "artifact_asset_pins_revision_id_artifact_asset_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."artifact_asset_revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_asset_revisions" ADD CONSTRAINT "artifact_asset_revisions_asset_id_artifact_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."artifact_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_assets" ADD CONSTRAINT "artifact_assets_bundle_id_bundles_id_fk" FOREIGN KEY ("bundle_id") REFERENCES "public"."bundles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_asset_pins_artifact_name_idx" ON "artifact_asset_pins" USING btree ("artifact_id","name");--> statement-breakpoint
CREATE INDEX "artifact_asset_pins_revision_idx" ON "artifact_asset_pins" USING btree ("revision_id");--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_asset_revisions_asset_revision_idx" ON "artifact_asset_revisions" USING btree ("asset_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "artifact_assets_bundle_name_idx" ON "artifact_assets" USING btree ("bundle_id","name");