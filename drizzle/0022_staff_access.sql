-- Grants, staff foreign keys and row-level security for the staff tables of 0021. No row of an existing shop is written.
-- Entries, lines and a payment's parts are written once; a payslip, a settling or a payment only takes its undo mark.
GRANT SELECT, INSERT, UPDATE, DELETE ON "person", "person_stint", "pay_rate", "attendance" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "payslip", "payslip_line", "pay_settled", "staff_payment", "staff_payment_part", "person_entry" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("undone_at", "undone_reason", "undone_by") ON "payslip" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("undone_at") ON "pay_settled" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("undone_at", "undone_reason") ON "staff_payment" TO vyom_app;--> statement-breakpoint

-- Deleting a login keeps the person. Deleting a staff member clears who it was, not the row; the name copy stays.
ALTER TABLE "person" ADD CONSTRAINT "person_app_user_fk"
  FOREIGN KEY ("shop_id", "app_user_id") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("app_user_id");--> statement-breakpoint
ALTER TABLE "pay_rate" ADD CONSTRAINT "pay_rate_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "payslip" ADD CONSTRAINT "payslip_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "payslip" ADD CONSTRAINT "payslip_undone_by_fk"
  FOREIGN KEY ("shop_id", "undone_by") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("undone_by");--> statement-breakpoint
ALTER TABLE "pay_settled" ADD CONSTRAINT "pay_settled_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "staff_payment" ADD CONSTRAINT "staff_payment_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by these policies too.
ALTER TABLE "person" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "person" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "person_stint" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "person_stint" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pay_rate" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pay_rate" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payslip" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payslip" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payslip_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payslip_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pay_settled" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pay_settled" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "staff_payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "staff_payment" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "staff_payment_part" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "staff_payment_part" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "person_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "person_entry" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "person" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "person_stint" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "pay_rate" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "attendance" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "payslip" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "payslip_line" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "pay_settled" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "staff_payment" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "staff_payment_part" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "person_entry" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
