-- Grants, the staff foreign key and row-level security for points_entry of 0013. Existing rows need no backfill: every
-- new column has its starting value as its default, and the columns of bill and shop_settings are covered by the
-- grants their tables already have.

-- Points are written once, like a customer's entries.
GRANT SELECT, INSERT ON "points_entry" TO vyom_app;--> statement-breakpoint

-- Deleting a staff member clears who it was, not the row. The name copy stays.
ALTER TABLE "points_entry" ADD CONSTRAINT "points_entry_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by this policy too.
ALTER TABLE "points_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "points_entry" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY shop_isolation ON "points_entry" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
