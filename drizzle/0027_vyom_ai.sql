CREATE TABLE "ai_chat" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_chat_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "ai_message" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ai_message_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"shop_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_message_role_check" CHECK ("ai_message"."role" in ('user', 'assistant'))
);
--> statement-breakpoint
CREATE TABLE "ai_usage" (
	"shop_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"day" date NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "ai_usage_shop_id_user_id_day_pk" PRIMARY KEY("shop_id","user_id","day")
);
--> statement-breakpoint
ALTER TABLE "ai_chat" ADD CONSTRAINT "ai_chat_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_chat" ADD CONSTRAINT "ai_chat_shop_id_user_id_app_user_shop_id_id_fk" FOREIGN KEY ("shop_id","user_id") REFERENCES "public"."app_user"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_message" ADD CONSTRAINT "ai_message_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_message" ADD CONSTRAINT "ai_message_shop_id_chat_id_ai_chat_shop_id_id_fk" FOREIGN KEY ("shop_id","chat_id") REFERENCES "public"."ai_chat"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_shop_id_user_id_app_user_shop_id_id_fk" FOREIGN KEY ("shop_id","user_id") REFERENCES "public"."app_user"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_chat_user_idx" ON "ai_chat" USING btree ("shop_id","user_id","updated_at");--> statement-breakpoint
CREATE INDEX "ai_message_chat_idx" ON "ai_message" USING btree ("shop_id","chat_id","id");--> statement-breakpoint

-- By hand from here: grants, row-level security, and the new right for those who have everything an Admin gets.
GRANT SELECT, INSERT, UPDATE, DELETE ON "ai_chat" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "ai_message" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "ai_usage" TO vyom_app;--> statement-breakpoint
ALTER TABLE "ai_chat" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_chat" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "ai_chat" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "ai_message" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_message" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "ai_message" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "ai_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_usage" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "ai_usage" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint

-- Without it a ready-made Admin would now show as Custom. Exactly the ready-made set: whoever's rights were changed by
-- hand keeps them as they are. app_user has forced row-level security, so FORCE is lifted and restored.
ALTER TABLE "app_user" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('app_user') THEN
    RAISE EXCEPTION 'Vyom AI right: row-level security still applies to app_user, so nobody can be read';
  END IF;
END $$;--> statement-breakpoint
UPDATE "app_user" SET "perms" = "perms" || '{ai.use}'::text[]
WHERE "role" = 'Staff'
  AND "perms" @> ARRAY['dashboard.view', 'dashboard.profit', 'bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.delete', 'bill.history', 'bill.return', 'bill.return_any', 'loyalty.redeem', 'stock.view', 'stock.in', 'stock.out', 'stock.expiry', 'items.create', 'items.edit', 'items.delete', 'items.cost', 'customers.view', 'customers.edit', 'credit.give', 'credit.receive', 'credit.manage', 'reports.view', 'reports.export', 'attendance.view', 'attendance.edit', 'suppliers.view', 'suppliers.create', 'suppliers.edit', 'suppliers.status', 'purchases.create', 'purchases.return', 'suppliers.financial', 'suppliers.reports', 'cashbook.view', 'cashbook.entry', 'cashbook.close', 'cashbook.bank', 'cashbook.reopen', 'cashbook.reports', 'expense.view', 'expense.create', 'expense.pay', 'expense.cancel', 'assets.view', 'assets.create', 'assets.edit', 'assets.delete', 'assets.assign', 'assets.maintain', 'assets.reports', 'consumables.view', 'consumables.create', 'consumables.edit', 'consumables.delete', 'consumables.issue', 'consumables.adjust', 'consumables.reports', 'store.settings', 'store.status', 'store.lists', 'loyalty.settings', 'activity.view', 'purchases.pay']
  AND "perms" <@ ARRAY['dashboard.view', 'dashboard.profit', 'bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.delete', 'bill.history', 'bill.return', 'bill.return_any', 'loyalty.redeem', 'stock.view', 'stock.in', 'stock.out', 'stock.expiry', 'items.create', 'items.edit', 'items.delete', 'items.cost', 'customers.view', 'customers.edit', 'credit.give', 'credit.receive', 'credit.manage', 'reports.view', 'reports.export', 'attendance.view', 'attendance.edit', 'suppliers.view', 'suppliers.create', 'suppliers.edit', 'suppliers.status', 'purchases.create', 'purchases.return', 'suppliers.financial', 'suppliers.reports', 'cashbook.view', 'cashbook.entry', 'cashbook.close', 'cashbook.bank', 'cashbook.reopen', 'cashbook.reports', 'expense.view', 'expense.create', 'expense.pay', 'expense.cancel', 'assets.view', 'assets.create', 'assets.edit', 'assets.delete', 'assets.assign', 'assets.maintain', 'assets.reports', 'consumables.view', 'consumables.create', 'consumables.edit', 'consumables.delete', 'consumables.issue', 'consumables.adjust', 'consumables.reports', 'store.settings', 'store.status', 'store.lists', 'loyalty.settings', 'activity.view', 'purchases.pay'];--> statement-breakpoint
ALTER TABLE "app_user" FORCE ROW LEVEL SECURITY;
