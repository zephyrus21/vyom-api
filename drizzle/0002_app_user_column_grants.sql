-- Shop routes may change only the app_user columns they own. Role, user ID, shop and login link are fixed
-- once a person is created, so a shop route cannot change them by mistake. Platform routes use vyom_platform,
-- which keeps its own grant.
REVOKE UPDATE ON "app_user" FROM vyom_app;--> statement-breakpoint
GRANT UPDATE (name, perms, must_change_password, archived_at, archived_by) ON "app_user" TO vyom_app;
