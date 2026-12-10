CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"xid" "xid8" DEFAULT pg_current_xact_id() NOT NULL,
	"at" text NOT NULL,
	"space_id" text NOT NULL,
	"bundle_id" text,
	"kind" text NOT NULL,
	"op" text NOT NULL,
	"entity_id" text NOT NULL,
	"item_type_id" text,
	"fields" text,
	"status" text,
	"actor_user_id" text,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "events_bundle_id_idx" ON "events" USING btree ("bundle_id","id");--> statement-breakpoint
CREATE INDEX "events_space_id_idx" ON "events" USING btree ("space_id","id");--> statement-breakpoint
CREATE INDEX "events_at_idx" ON "events" USING btree ("at");