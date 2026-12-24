-- Grants, staff foreign keys and row-level security for the customer and bill tables of 0006. Rows of existing shops
-- need no backfill: every new column has its starting value as its default.

-- Bills, their lines and payments, and a customer's entries are written once. A bill takes only its cancellation later.
GRANT SELECT, INSERT, UPDATE ON "customer", "bill_counter" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "bill", "bill_line", "bill_payment", "customer_entry" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("cancelled_at", "cancelled_by", "cancelled_by_name", "cancelled_reason", "returned_method", "returned_amount")
  ON "bill" TO vyom_app;--> statement-breakpoint

-- Deleting a staff member clears who it was, not the row, as stock_movement does. The name copy stays.
ALTER TABLE "bill" ADD CONSTRAINT "bill_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_cancelled_by_fk"
  FOREIGN KEY ("shop_id", "cancelled_by") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("cancelled_by");--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by these policies too.
ALTER TABLE "customer" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_payment" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_entry" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_counter" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_counter" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY shop_isolation ON "customer" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "bill" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "bill_line" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "bill_payment" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "customer_entry" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "bill_counter" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
