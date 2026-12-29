CREATE TABLE "asset" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"name" text NOT NULL,
	"category_id" uuid,
	"place" text DEFAULT '' NOT NULL,
	"make" text DEFAULT '' NOT NULL,
	"serial" text DEFAULT '' NOT NULL,
	"condition" text,
	"state" text DEFAULT 'shop' NOT NULL,
	"person_id" uuid,
	"away_since" date,
	"warranty_until" date,
	"service_months" integer,
	"next_service" date,
	"note" text DEFAULT '' NOT NULL,
	"price" numeric(12, 2),
	"bought_on" date,
	"purchase_id" uuid,
	"line_no" integer,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "asset_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "asset_shop_no_key" UNIQUE("shop_id","no"),
	CONSTRAINT "asset_state_check" CHECK ("asset"."state" in ('shop', 'person', 'repair', 'broken', 'lost', 'gone')),
	CONSTRAINT "asset_person_check" CHECK (("asset"."state" = 'person') = ("asset"."person_id" is not null)),
	CONSTRAINT "asset_condition_check" CHECK ("asset"."condition" in ('new', 'good', 'worn', 'poor')),
	CONSTRAINT "asset_service_months_check" CHECK ("asset"."service_months" between 1 and 120),
	CONSTRAINT "asset_price_check" CHECK ("asset"."price" >= 0 and "asset"."price" <> 'NaN'::numeric and ("asset"."price" is null or "asset"."purchase_id" is null))
);
--> statement-breakpoint
CREATE TABLE "asset_category" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "asset_category_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "asset_counter" (
	"shop_id" uuid PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "asset_file" (
	"shop_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"bytes" "bytea" NOT NULL,
	"size" integer NOT NULL,
	CONSTRAINT "asset_file_shop_id_asset_id_no_pk" PRIMARY KEY("shop_id","asset_id","no"),
	CONSTRAINT "asset_file_no_check" CHECK ("asset_file"."no" between 1 and 10),
	CONSTRAINT "asset_file_type_check" CHECK ("asset_file"."type" in ('image/png', 'image/jpeg', 'image/webp', 'application/pdf'))
);
--> statement-breakpoint
CREATE TABLE "asset_job" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"sent_on" date NOT NULL,
	"back_on" date,
	"done_by" text DEFAULT '' NOT NULL,
	"problem" text DEFAULT '' NOT NULL,
	"done" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_job_shop_id_id_asset_key" UNIQUE("shop_id","id","asset_id"),
	CONSTRAINT "asset_job_kind_check" CHECK ("asset_job"."kind" in ('repair', 'service', 'contract')),
	CONSTRAINT "asset_job_days_check" CHECK ("asset_job"."back_on" >= "asset_job"."sent_on")
);
--> statement-breakpoint
CREATE TABLE "asset_sale" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"on_day" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"way" text NOT NULL,
	"account_id" uuid,
	"buyer" text DEFAULT '' NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_reason" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_sale_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "asset_sale_way_check" CHECK ("asset_sale"."way" in ('cash', 'upi', 'card', 'transfer', 'cheque') and ("asset_sale"."way" = 'cash') = ("asset_sale"."account_id" is null)),
	CONSTRAINT "asset_sale_amount_check" CHECK ("asset_sale"."amount" > 0 and "asset_sale"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "asset_step" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"on_day" date NOT NULL,
	"from_state" text NOT NULL,
	"to_state" text NOT NULL,
	"person_id" uuid,
	"person_name" text DEFAULT '' NOT NULL,
	"to_branch_id" uuid,
	"condition" text,
	"note" text DEFAULT '' NOT NULL,
	"why" text,
	"actor" uuid,
	"actor_name" text NOT NULL,
	CONSTRAINT "asset_step_shop_asset_seq_key" UNIQUE("shop_id","asset_id","seq"),
	CONSTRAINT "asset_step_kind_check" CHECK ("asset_step"."kind" in ('state', 'branch')),
	CONSTRAINT "asset_step_states_check" CHECK ("asset_step"."from_state" in ('shop', 'person', 'repair', 'broken', 'lost', 'gone') and "asset_step"."to_state" in ('shop', 'person', 'repair', 'broken', 'lost', 'gone')),
	CONSTRAINT "asset_step_person_check" CHECK (("asset_step"."person_id" is not null) = ("asset_step"."kind" = 'state' and "asset_step"."to_state" = 'person')),
	CONSTRAINT "asset_step_why_check" CHECK (("asset_step"."why" is not null) = ("asset_step"."kind" = 'state' and "asset_step"."to_state" = 'gone')),
	CONSTRAINT "asset_step_why_word_check" CHECK ("asset_step"."why" in ('sold', 'scrapped', 'given', 'stolen', 'cancelled')),
	CONSTRAINT "asset_step_branch_check" CHECK (("asset_step"."to_branch_id" is not null) = ("asset_step"."kind" = 'branch')),
	CONSTRAINT "asset_step_condition_check" CHECK ("asset_step"."condition" in ('new', 'good', 'worn', 'poor'))
);
--> statement-breakpoint
CREATE TABLE "purchase_asset" (
	"shop_id" uuid NOT NULL,
	"purchase_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"name" text NOT NULL,
	"how_many" integer NOT NULL,
	"price" numeric(12, 2) NOT NULL,
	"gst_rate" numeric(4, 2) NOT NULL,
	CONSTRAINT "purchase_asset_shop_id_purchase_id_line_no_pk" PRIMARY KEY("shop_id","purchase_id","line_no"),
	CONSTRAINT "purchase_asset_how_many_check" CHECK ("purchase_asset"."how_many" between 1 and 50),
	CONSTRAINT "purchase_asset_money_check" CHECK ("purchase_asset"."price" >= 0 and "purchase_asset"."price" <> 'NaN'::numeric and "purchase_asset"."gst_rate" between 0 and 40)
);
--> statement-breakpoint
ALTER TABLE "cash_line" DROP CONSTRAINT "cash_line_kind_check";--> statement-breakpoint
ALTER TABLE "purchase" DROP CONSTRAINT "purchase_kind_check";--> statement-breakpoint
ALTER TABLE "cash_line" ADD COLUMN "asset_sale_id" uuid;--> statement-breakpoint
ALTER TABLE "stock" ADD COLUMN "counted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "asset_id" uuid;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "asset_job_id" uuid;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_shop_id_category_id_asset_category_shop_id_id_fk" FOREIGN KEY ("shop_id","category_id") REFERENCES "public"."asset_category"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_shop_id_purchase_id_line_no_purchase_asset_shop_id_purchase_id_line_no_fk" FOREIGN KEY ("shop_id","purchase_id","line_no") REFERENCES "public"."purchase_asset"("shop_id","purchase_id","line_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_category" ADD CONSTRAINT "asset_category_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_counter" ADD CONSTRAINT "asset_counter_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_file" ADD CONSTRAINT "asset_file_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_file" ADD CONSTRAINT "asset_file_shop_id_asset_id_asset_shop_id_id_fk" FOREIGN KEY ("shop_id","asset_id") REFERENCES "public"."asset"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_job" ADD CONSTRAINT "asset_job_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_job" ADD CONSTRAINT "asset_job_shop_id_asset_id_asset_shop_id_id_fk" FOREIGN KEY ("shop_id","asset_id") REFERENCES "public"."asset"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_sale" ADD CONSTRAINT "asset_sale_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_sale" ADD CONSTRAINT "asset_sale_shop_id_asset_id_asset_shop_id_id_fk" FOREIGN KEY ("shop_id","asset_id") REFERENCES "public"."asset"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_sale" ADD CONSTRAINT "asset_sale_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_sale" ADD CONSTRAINT "asset_sale_shop_id_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_step" ADD CONSTRAINT "asset_step_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_step" ADD CONSTRAINT "asset_step_shop_id_asset_id_asset_shop_id_id_fk" FOREIGN KEY ("shop_id","asset_id") REFERENCES "public"."asset"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_step" ADD CONSTRAINT "asset_step_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_step" ADD CONSTRAINT "asset_step_shop_id_to_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","to_branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_asset" ADD CONSTRAINT "purchase_asset_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_asset" ADD CONSTRAINT "purchase_asset_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asset_shop_branch_idx" ON "asset" USING btree ("shop_id","branch_id");--> statement-breakpoint
CREATE INDEX "asset_shop_person_idx" ON "asset" USING btree ("shop_id","person_id");--> statement-breakpoint
CREATE INDEX "asset_shop_purchase_idx" ON "asset" USING btree ("shop_id","purchase_id") WHERE "asset"."purchase_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "asset_category_shop_name_key" ON "asset_category" USING btree ("shop_id",lower("name"));--> statement-breakpoint
CREATE INDEX "asset_job_shop_asset_idx" ON "asset_job" USING btree ("shop_id","asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "asset_job_shop_open_repair_key" ON "asset_job" USING btree ("shop_id","asset_id") WHERE "asset_job"."kind" = 'repair' and "asset_job"."back_on" is null;--> statement-breakpoint
CREATE INDEX "asset_sale_shop_branch_day_idx" ON "asset_sale" USING btree ("shop_id","branch_id","on_day");--> statement-breakpoint
CREATE UNIQUE INDEX "asset_sale_shop_live_key" ON "asset_sale" USING btree ("shop_id","asset_id") WHERE "asset_sale"."undone_at" is null;--> statement-breakpoint
CREATE INDEX "asset_step_shop_person_idx" ON "asset_step" USING btree ("shop_id","person_id");--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_asset_sale_id_asset_sale_shop_id_id_fk" FOREIGN KEY ("shop_id","asset_sale_id") REFERENCES "public"."asset_sale"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_shop_id_asset_id_asset_shop_id_id_fk" FOREIGN KEY ("shop_id","asset_id") REFERENCES "public"."asset"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_shop_id_asset_job_id_asset_id_asset_job_shop_id_id_asset_id_fk" FOREIGN KEY ("shop_id","asset_job_id","asset_id") REFERENCES "public"."asset_job"("shop_id","id","asset_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cash_line_shop_asset_sale_idx" ON "cash_line" USING btree ("shop_id","asset_sale_id") WHERE "cash_line"."asset_sale_id" is not null;--> statement-breakpoint
CREATE INDEX "expense_shop_asset_idx" ON "expense" USING btree ("shop_id","asset_id") WHERE "expense"."asset_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "expense_shop_asset_job_key" ON "expense" USING btree ("shop_id","asset_job_id") WHERE "expense"."state" in ('waiting', 'paid');--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_kind_check" CHECK ("cash_line"."kind" in ('bill', 'cancel', 'return', 'payment', 'reversal', 'refund', 'expense', 'expense_undone', 'owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move', 'undo', 'start', 'count', 'bank_difference', 'already_counted', 'supplier', 'supplier_undone', 'supplier_back', 'supplier_back_undone', 'staff_pay', 'staff_pay_undone', 'staff_advance', 'staff_advance_undone', 'staff_back', 'staff_back_undone', 'asset_sold', 'asset_sold_undone'));--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_asset_job_check" CHECK ("expense"."asset_job_id" is null or "expense"."asset_id" is not null);--> statement-breakpoint
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_assets_check" CHECK ("purchase"."kind" <> 'assets' or ("purchase"."prices_with_gst" and "purchase"."discount" = 0 and "purchase"."charges" = 0 and "purchase"."typed_total" is null));--> statement-breakpoint
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_kind_check" CHECK ("purchase"."kind" in ('purchase', 'made', 'assets'));--> statement-breakpoint

-- By hand from here: the existing shops' starter categories, grants, the staff foreign key and row-level security.
-- shop has forced row-level security, which hides its rows from this migration's role, so FORCE is lifted and restored.
ALTER TABLE "shop" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('shop') THEN
    RAISE EXCEPTION 'asset category backfill: row-level security still applies to shop, so no shop rows can be read';
  END IF;
END $$;--> statement-breakpoint
INSERT INTO "asset_category" ("shop_id", "name", "sort_order")
SELECT s."id", v.name, v.sort_order FROM "shop" s CROSS JOIN (VALUES
  ('Machines', 1),
  ('Furniture', 2),
  ('Devices', 3),
  ('Vehicles', 4),
  ('Tools', 5),
  ('Other', 6)
) AS v(name, sort_order);--> statement-breakpoint
ALTER TABLE "shop" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Steps are written once. Of a bought line only the price and its GST are corrected, of a job what it took to close
-- it, of a sale only that it was undone.
GRANT SELECT, INSERT, UPDATE, DELETE ON "asset_category", "asset", "asset_file" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "asset_counter" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "asset_step", "purchase_asset", "asset_job", "asset_sale" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("price", "gst_rate") ON "purchase_asset" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("back_on", "done") ON "asset_job" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("undone_at", "undone_reason") ON "asset_sale" TO vyom_app;--> statement-breakpoint
-- The platform route that makes a shop writes its first categories.
GRANT INSERT ON "asset_category" TO vyom_platform;--> statement-breakpoint

-- Deleting a staff member clears who it was, not the row. The name copy stays.
ALTER TABLE "asset_step" ADD CONSTRAINT "asset_step_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "asset_job" ADD CONSTRAINT "asset_job_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "asset_sale" ADD CONSTRAINT "asset_sale_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by these policies too.
ALTER TABLE "asset_category" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_category" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_counter" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_counter" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_step" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_step" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_file" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_file" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_asset" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_asset" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_job" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_job" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_sale" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "asset_sale" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset_category" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset_counter" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset_step" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset_file" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "purchase_asset" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset_job" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "asset_sale" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY platform_insert ON "asset_category" FOR INSERT TO vyom_platform WITH CHECK (true);
