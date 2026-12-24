-- Drizzle cannot express "on delete set null (<column>)" on a composite key, so these
-- three are written by hand. schema.ts deliberately omits them, so drizzle-kit never
-- proposes to drop or rewrite them.
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_archived_by_fk"
  FOREIGN KEY ("shop_id", "archived_by") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("archived_by");--> statement-breakpoint
ALTER TABLE "branch" ADD CONSTRAINT "branch_status_changed_by_fk"
  FOREIGN KEY ("shop_id", "status_changed_by") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("status_changed_by");--> statement-breakpoint

-- Table grants. Row-level security below decides which rows each role can reach.
GRANT SELECT, UPDATE (name, tagline, theme, logo, logo_type, logo_version) ON "shop" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "branch" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_user" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "user_branch" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "activity_log" TO vyom_app;--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE, DELETE ON "auth_user", "auth_session", "auth_account", "auth_verification" TO vyom_auth;--> statement-breakpoint
GRANT SELECT ON "shop", "app_user", "platform_admin" TO vyom_auth;--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE ON "shop", "app_user" TO vyom_platform;--> statement-breakpoint
GRANT SELECT, INSERT ON "branch", "platform_log" TO vyom_platform;--> statement-breakpoint
GRANT SELECT ON "platform_admin" TO vyom_platform;--> statement-breakpoint

-- Forced: the owner is bound by these policies too, so migrations seed nothing.
ALTER TABLE "shop" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "shop" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app_user" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app_user" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "user_branch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "user_branch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY shop_isolation ON "shop" TO vyom_app
  USING      (id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "branch" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "app_user" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "user_branch" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "activity_log" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY platform_all ON "shop" TO vyom_platform USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_all ON "branch" TO vyom_platform USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_all ON "app_user" TO vyom_platform USING (true) WITH CHECK (true);--> statement-breakpoint

CREATE POLICY auth_read ON "shop" FOR SELECT TO vyom_auth USING (true);--> statement-breakpoint
CREATE POLICY auth_read ON "app_user" FOR SELECT TO vyom_auth USING (true);
