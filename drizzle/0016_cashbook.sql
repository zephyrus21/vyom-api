CREATE TABLE "bank_check" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"shown" numeric(12, 2) NOT NULL,
	"book" numeric(12, 2),
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_check_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "bank_check_money_check" CHECK ("bank_check"."shown" <> 'NaN'::numeric and "bank_check"."book" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "cash_count" (
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"expected" numeric(12, 2),
	"counted" numeric(12, 2) NOT NULL,
	"difference" numeric(12, 2) NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"later_note" text,
	"opened_at" timestamp with time zone NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "cash_count_shop_id_branch_id_no_pk" PRIMARY KEY("shop_id","branch_id","no"),
	CONSTRAINT "cash_count_no_check" CHECK ("cash_count"."no" >= 1 and ("cash_count"."expected" is null) = ("cash_count"."no" = 1)),
	CONSTRAINT "cash_count_money_check" CHECK ("cash_count"."expected" <> 'NaN'::numeric and "cash_count"."counted" >= 0 and "cash_count"."counted" <> 'NaN'::numeric and "cash_count"."difference" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "cash_line" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "cash_line_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"branch_id" uuid NOT NULL,
	"account_id" uuid,
	"period" integer,
	"amount" numeric(12, 2) NOT NULL,
	"way" text,
	"kind" text NOT NULL,
	"on_date" date NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"bill_id" uuid,
	"return_id" uuid,
	"entry_id" uuid,
	"expense_id" uuid,
	"count_no" integer,
	"check_id" uuid,
	"move_id" uuid,
	"undoes" uuid,
	"covers" uuid,
	CONSTRAINT "cash_line_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "cash_line_amount_check" CHECK ("cash_line"."amount" <> 0 and "cash_line"."amount" <> 'NaN'::numeric),
	CONSTRAINT "cash_line_period_check" CHECK (("cash_line"."period" is null) = ("cash_line"."account_id" is not null) and "cash_line"."period" >= 0),
	CONSTRAINT "cash_line_way_check" CHECK ("cash_line"."way" in ('cash', 'upi', 'card', 'transfer', 'cheque')),
	CONSTRAINT "cash_line_kind_check" CHECK ("cash_line"."kind" in ('bill', 'cancel', 'return', 'payment', 'reversal', 'refund', 'expense', 'expense_undone', 'owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move', 'undo', 'start', 'count', 'bank_difference', 'already_counted'))
);
--> statement-breakpoint
CREATE TABLE "expense" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"number" text NOT NULL,
	"category_id" uuid NOT NULL,
	"cost_date" date NOT NULL,
	"paid_date" date,
	"amount" numeric(12, 2) NOT NULL,
	"gst" numeric(12, 2),
	"payee" text DEFAULT '' NOT NULL,
	"payee_bill_no" text DEFAULT '' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"state" text NOT NULL,
	"taken" boolean DEFAULT false NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"decided_by" uuid,
	"decided_by_name" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "expense_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "expense_state_check" CHECK ("expense"."state" in ('waiting', 'paid', 'refused', 'cancelled')),
	CONSTRAINT "expense_money_check" CHECK ("expense"."amount" > 0 and "expense"."amount" <> 'NaN'::numeric and "expense"."gst" >= 0 and "expense"."gst" < "expense"."amount")
);
--> statement-breakpoint
CREATE TABLE "expense_category" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"sort_order" integer NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "expense_category_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "expense_payment" (
	"shop_id" uuid NOT NULL,
	"expense_id" uuid NOT NULL,
	"way" text NOT NULL,
	"account_id" uuid,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "expense_payment_key" UNIQUE NULLS NOT DISTINCT("shop_id","expense_id","way","account_id"),
	CONSTRAINT "expense_payment_way_check" CHECK ("expense_payment"."way" in ('cash', 'upi', 'card', 'transfer', 'cheque') and ("expense_payment"."way" = 'cash') = ("expense_payment"."account_id" is null)),
	CONSTRAINT "expense_payment_amount_check" CHECK ("expense_payment"."amount" > 0 and "expense_payment"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "expense_photo" (
	"shop_id" uuid NOT NULL,
	"expense_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"bytes" "bytea" NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "expense_photo_shop_id_expense_id_no_pk" PRIMARY KEY("shop_id","expense_id","no"),
	CONSTRAINT "expense_photo_no_check" CHECK ("expense_photo"."no" between 1 and 3),
	CONSTRAINT "expense_photo_type_check" CHECK ("expense_photo"."type" in ('image/png', 'image/jpeg', 'image/webp'))
);
--> statement-breakpoint
CREATE TABLE "money_account" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "money_account_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
ALTER TABLE "bill_counter" DROP CONSTRAINT "bill_counter_series_check";--> statement-breakpoint
ALTER TABLE "branch" ADD COLUMN "upi_account_id" uuid;--> statement-breakpoint
ALTER TABLE "branch" ADD COLUMN "card_account_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_id_key" UNIQUE("shop_id","id");--> statement-breakpoint
ALTER TABLE "bank_check" ADD CONSTRAINT "bank_check_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_check" ADD CONSTRAINT "bank_check_shop_id_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_check" ADD CONSTRAINT "bank_check_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_count" ADD CONSTRAINT "cash_count_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_count" ADD CONSTRAINT "cash_count_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_bill_id_bill_shop_id_id_fk" FOREIGN KEY ("shop_id","bill_id") REFERENCES "public"."bill"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_return_id_bill_return_shop_id_id_fk" FOREIGN KEY ("shop_id","return_id") REFERENCES "public"."bill_return"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_entry_id_customer_entry_shop_id_id_fk" FOREIGN KEY ("shop_id","entry_id") REFERENCES "public"."customer_entry"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_expense_id_expense_shop_id_id_fk" FOREIGN KEY ("shop_id","expense_id") REFERENCES "public"."expense"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_branch_id_count_no_cash_count_shop_id_branch_id_no_fk" FOREIGN KEY ("shop_id","branch_id","count_no") REFERENCES "public"."cash_count"("shop_id","branch_id","no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_check_id_bank_check_shop_id_id_fk" FOREIGN KEY ("shop_id","check_id") REFERENCES "public"."bank_check"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_undoes_cash_line_shop_id_id_fk" FOREIGN KEY ("shop_id","undoes") REFERENCES "public"."cash_line"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_covers_cash_line_shop_id_id_fk" FOREIGN KEY ("shop_id","covers") REFERENCES "public"."cash_line"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_shop_id_category_id_expense_category_shop_id_id_fk" FOREIGN KEY ("shop_id","category_id") REFERENCES "public"."expense_category"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_category" ADD CONSTRAINT "expense_category_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_payment" ADD CONSTRAINT "expense_payment_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_payment" ADD CONSTRAINT "expense_payment_shop_id_expense_id_expense_shop_id_id_fk" FOREIGN KEY ("shop_id","expense_id") REFERENCES "public"."expense"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_payment" ADD CONSTRAINT "expense_payment_shop_id_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_photo" ADD CONSTRAINT "expense_photo_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_photo" ADD CONSTRAINT "expense_photo_shop_id_expense_id_expense_shop_id_id_fk" FOREIGN KEY ("shop_id","expense_id") REFERENCES "public"."expense"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "money_account" ADD CONSTRAINT "money_account_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bank_check_shop_account_idx" ON "bank_check" USING btree ("shop_id","account_id","created_at");--> statement-breakpoint
CREATE INDEX "cash_line_shop_drawer_period_idx" ON "cash_line" USING btree ("shop_id","branch_id","period") WHERE "cash_line"."account_id" is null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_branch_date_idx" ON "cash_line" USING btree ("shop_id","branch_id","on_date","seq");--> statement-breakpoint
CREATE INDEX "cash_line_shop_account_date_idx" ON "cash_line" USING btree ("shop_id","account_id","on_date","seq") WHERE "cash_line"."account_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_bill_idx" ON "cash_line" USING btree ("shop_id","bill_id") WHERE "cash_line"."bill_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_return_idx" ON "cash_line" USING btree ("shop_id","return_id") WHERE "cash_line"."return_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_entry_idx" ON "cash_line" USING btree ("shop_id","entry_id") WHERE "cash_line"."entry_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_expense_idx" ON "cash_line" USING btree ("shop_id","expense_id") WHERE "cash_line"."expense_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_move_idx" ON "cash_line" USING btree ("shop_id","move_id") WHERE "cash_line"."move_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_covers_idx" ON "cash_line" USING btree ("shop_id","covers") WHERE "cash_line"."covers" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "cash_line_shop_undoes_key" ON "cash_line" USING btree ("shop_id","undoes") WHERE "cash_line"."undoes" is not null;--> statement-breakpoint
CREATE INDEX "expense_shop_branch_date_idx" ON "expense" USING btree ("shop_id","branch_id","cost_date");--> statement-breakpoint
CREATE INDEX "expense_shop_branch_waiting_idx" ON "expense" USING btree ("shop_id","branch_id") WHERE "expense"."state" = 'waiting';--> statement-breakpoint
CREATE UNIQUE INDEX "expense_category_shop_name_key" ON "expense_category" USING btree ("shop_id",lower("name")) WHERE "expense_category"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "money_account_shop_name_key" ON "money_account" USING btree ("shop_id",lower("name")) WHERE "money_account"."archived_at" is null;--> statement-breakpoint
ALTER TABLE "branch" ADD CONSTRAINT "branch_shop_id_upi_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","upi_account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branch" ADD CONSTRAINT "branch_shop_id_card_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","card_account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_counter" ADD CONSTRAINT "bill_counter_series_check" CHECK ("bill_counter"."series" in ('gst', 'normal', 'receipt', 'return_gst', 'return', 'expense'));