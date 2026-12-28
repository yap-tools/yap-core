CREATE TABLE "artifacts" (
	"id" text PRIMARY KEY NOT NULL,
	"bundle_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"html" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_bundle_id_bundles_id_fk" FOREIGN KEY ("bundle_id") REFERENCES "public"."bundles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_bundle_name_idx" ON "artifacts" USING btree ("bundle_id","name");