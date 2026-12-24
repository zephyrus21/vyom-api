-- Grants, staff foreign keys and row-level security for the cash book and expense tables of 0016, and the starting
-- values of the shops that exist: one bank account "Bank" used by every branch for UPI and card, the expense categories,
-- and the new Cashier role for who had the old one. No cash book line is made for the past.
-- shop, branch and app_user have forced row-level security, which hides their rows from this migration's role, so FORCE
-- is lifted, the rows are written and checked, and FORCE is restored, as 0004 does. money_account and expense_category
-- have no row-level security yet: it is switched on below, after they are filled.
ALTER TABLE "shop" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app_user" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('shop') OR row_security_active('branch') OR row_security_active('app_user') THEN
    RAISE EXCEPTION 'cash book backfill: row-level security still applies, so no rows can be read';
  END IF;
END $$;--> statement-breakpoint
INSERT INTO "money_account" ("shop_id", "name") SELECT "id", 'Bank' FROM "shop";--> statement-breakpoint
UPDATE "branch" b SET "upi_account_id" = a."id", "card_account_id" = a."id" FROM "money_account" a WHERE a."shop_id" = b."shop_id";--> statement-breakpoint
INSERT INTO "expense_category" ("shop_id", "name", "sort_order")
SELECT s."id", v.name, v.sort_order FROM "shop" s CROSS JOIN (VALUES
  ('Rent', 1),
  ('Electricity and water', 2),
  ('Phone and internet', 3),
  ('Transport and fuel', 4),
  ('Packaging', 5),
  ('Repairs', 6),
  ('Cleaning', 7),
  ('Stationery', 8),
  ('Advertising', 9),
  ('Staff food and welfare', 10),
  ('Salaries and wages', 11),
  ('Goods bought', 12),
  ('Bank charges', 13),
  ('Taxes and fees', 14),
  ('Other', 15)
) AS v(name, sort_order);--> statement-breakpoint
-- Exactly the Cashier role of stage 1, part 2a or part 2b: whoever counts the drawer no longer sees what should be in it.
UPDATE "app_user" SET "perms" = array_remove("perms", 'cashbook.view')
WHERE "role" = 'Staff'
  AND ((perms @> ARRAY['bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit', 'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create'] AND perms <@ ARRAY['bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit', 'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create'])
    OR (perms @> ARRAY['bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit', 'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create', 'credit.receive'] AND perms <@ ARRAY['bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit', 'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create', 'credit.receive'])
    OR (perms @> ARRAY['bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit', 'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create', 'credit.receive', 'bill.return'] AND perms <@ ARRAY['bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit', 'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create', 'credit.receive', 'bill.return']));--> statement-breakpoint
ALTER TABLE "shop" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app_user" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "branch" ALTER COLUMN "upi_account_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "branch" ALTER COLUMN "card_account_id" SET NOT NULL;--> statement-breakpoint

-- A branch made without its accounts takes the shop's oldest live one.
CREATE FUNCTION branch_accounts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oldest uuid;
BEGIN
  SELECT "id" INTO oldest FROM "money_account" WHERE "shop_id" = NEW."shop_id" AND "archived_at" IS NULL ORDER BY "created_at", "id" LIMIT 1;
  NEW."upi_account_id" := coalesce(NEW."upi_account_id", oldest);
  NEW."card_account_id" := coalesce(NEW."card_account_id", oldest);
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "branch_accounts" BEFORE INSERT ON "branch" FOR EACH ROW EXECUTE FUNCTION branch_accounts();--> statement-breakpoint

-- Lines, counts and checks are written once; a count takes its one later note. Nothing here but a waiting expense's
-- payments and photos is ever deleted.
GRANT SELECT, INSERT ON "cash_line", "cash_count", "bank_check" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("later_note") ON "cash_count" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "money_account", "expense_category", "expense" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "expense_payment" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "expense_photo" TO vyom_app;--> statement-breakpoint
-- Platform routes write a new shop's account and categories, and the trigger above reads which account is oldest.
GRANT INSERT ON "money_account", "expense_category" TO vyom_platform;--> statement-breakpoint
GRANT SELECT ("id", "shop_id", "archived_at", "created_at") ON "money_account" TO vyom_platform;--> statement-breakpoint

-- Deleting a staff member clears who it was, not the row. The name copy stays.
ALTER TABLE "cash_count" ADD CONSTRAINT "cash_count_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "bank_check" ADD CONSTRAINT "bank_check_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_decided_by_fk"
  FOREIGN KEY ("shop_id", "decided_by") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("decided_by");--> statement-breakpoint

-- Forced: the owner is bound by these policies too.
ALTER TABLE "money_account" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "money_account" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cash_count" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cash_count" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cash_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cash_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_check" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_check" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense_category" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense_category" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense_payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense_payment" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense_photo" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense_photo" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "money_account" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "cash_line" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "bank_check" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "expense_category" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "expense" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "expense_payment" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "expense_photo" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_read ON "cash_count" FOR SELECT TO vyom_app USING (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_insert ON "cash_count" FOR INSERT TO vyom_app WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
-- Once: a count that has a later note is not updated again.
CREATE POLICY later_note_once ON "cash_count" FOR UPDATE TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid AND later_note IS NULL)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY platform_insert ON "money_account" FOR INSERT TO vyom_platform WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_insert ON "expense_category" FOR INSERT TO vyom_platform WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_read ON "money_account" FOR SELECT TO vyom_platform USING (true);
