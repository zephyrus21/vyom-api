CREATE TABLE "bill_return" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"number" text NOT NULL,
	"kind" text NOT NULL,
	"return_date" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"customer_id" uuid,
	"goods" numeric(12, 2) NOT NULL,
	"round_off" numeric(12, 2) NOT NULL,
	"value" numeric(12, 2) NOT NULL,
	"taxable" numeric(12, 2) NOT NULL,
	"cgst" numeric(12, 2) NOT NULL,
	"sgst" numeric(12, 2) NOT NULL,
	"igst" numeric(12, 2) NOT NULL,
	"lowered" numeric(12, 2) NOT NULL,
	"exchanged" numeric(12, 2) NOT NULL,
	"given_method" text,
	"given" numeric(12, 2) NOT NULL,
	"kept" numeric(12, 2) NOT NULL,
	"covered" numeric(12, 2) NOT NULL,
	"lost" numeric(12, 2) NOT NULL,
	"balance_after" numeric(12, 2),
	"everything" boolean NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"outside_rules" boolean DEFAULT false NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	CONSTRAINT "bill_return_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "bill_return_shop_id_branch_id_id_key" UNIQUE("shop_id","branch_id","id"),
	CONSTRAINT "bill_return_shop_id_id_bill_id_key" UNIQUE("shop_id","id","bill_id"),
	CONSTRAINT "bill_return_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "bill_return_kind_check" CHECK ("bill_return"."kind" in ('gst', 'normal', 'supply')),
	CONSTRAINT "bill_return_money_check" CHECK ("bill_return"."goods" >= 0 and "bill_return"."goods" <> 'NaN'::numeric and "bill_return"."value" >= 0 and "bill_return"."value" <> 'NaN'::numeric and "bill_return"."taxable" >= 0 and "bill_return"."taxable" <> 'NaN'::numeric and "bill_return"."cgst" >= 0 and "bill_return"."cgst" <> 'NaN'::numeric and "bill_return"."sgst" >= 0 and "bill_return"."sgst" <> 'NaN'::numeric and "bill_return"."igst" >= 0 and "bill_return"."igst" <> 'NaN'::numeric and "bill_return"."lowered" >= 0 and "bill_return"."lowered" <> 'NaN'::numeric and "bill_return"."exchanged" >= 0 and "bill_return"."exchanged" <> 'NaN'::numeric and "bill_return"."given" >= 0 and "bill_return"."given" <> 'NaN'::numeric and "bill_return"."kept" >= 0 and "bill_return"."kept" <> 'NaN'::numeric and "bill_return"."covered" >= 0 and "bill_return"."covered" <> 'NaN'::numeric and "bill_return"."lost" >= 0 and "bill_return"."lost" <> 'NaN'::numeric),
	CONSTRAINT "bill_return_round_off_check" CHECK ("bill_return"."round_off" between -1 and 1),
	CONSTRAINT "bill_return_balance_check" CHECK ("bill_return"."balance_after" <> 'NaN'::numeric),
	CONSTRAINT "bill_return_sum_check" CHECK ("bill_return"."lowered" + "bill_return"."exchanged" + "bill_return"."given" + "bill_return"."kept" + "bill_return"."covered" + "bill_return"."lost" = "bill_return"."value"),
	CONSTRAINT "bill_return_given_method_check" CHECK ("bill_return"."given_method" in ('cash', 'upi', 'card')),
	CONSTRAINT "bill_return_given_check" CHECK (("bill_return"."given_method" is null) = ("bill_return"."given" = 0)),
	CONSTRAINT "bill_return_reason_check" CHECK (not "bill_return"."outside_rules" or "bill_return"."reason" <> '')
);
--> statement-breakpoint
CREATE TABLE "bill_return_line" (
	"shop_id" uuid NOT NULL,
	"return_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"qty" numeric(12, 3) NOT NULL,
	"sellable" boolean NOT NULL,
	"stock_problem" text DEFAULT '' NOT NULL,
	"taxable" numeric(12, 2) NOT NULL,
	"cgst" numeric(12, 2) NOT NULL,
	"sgst" numeric(12, 2) NOT NULL,
	"igst" numeric(12, 2) NOT NULL,
	"total" numeric(12, 2) NOT NULL,
	CONSTRAINT "bill_return_line_shop_id_return_id_line_no_pk" PRIMARY KEY("shop_id","return_id","line_no"),
	CONSTRAINT "bill_return_line_qty_check" CHECK ("bill_return_line"."qty" > 0 and "bill_return_line"."qty" <> 'NaN'::numeric),
	CONSTRAINT "bill_return_line_money_check" CHECK ("bill_return_line"."taxable" >= 0 and "bill_return_line"."taxable" <> 'NaN'::numeric and "bill_return_line"."cgst" >= 0 and "bill_return_line"."cgst" <> 'NaN'::numeric and "bill_return_line"."sgst" >= 0 and "bill_return_line"."sgst" <> 'NaN'::numeric and "bill_return_line"."igst" >= 0 and "bill_return_line"."igst" <> 'NaN'::numeric and "bill_return_line"."total" >= 0 and "bill_return_line"."total" <> 'NaN'::numeric)
);
--> statement-breakpoint
ALTER TABLE "bill_counter" DROP CONSTRAINT "bill_counter_series_check";--> statement-breakpoint
ALTER TABLE "bill_payment" DROP CONSTRAINT "bill_payment_method_check";--> statement-breakpoint
ALTER TABLE "customer_entry" DROP CONSTRAINT "customer_entry_type_check";--> statement-breakpoint
ALTER TABLE "customer_entry" DROP CONSTRAINT "customer_entry_amount_check";--> statement-breakpoint
ALTER TABLE "stock_movement" DROP CONSTRAINT "stock_movement_type_check";--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "rounded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "exchange_return_id" uuid;--> statement-breakpoint
ALTER TABLE "bill_line" ADD COLUMN "swap" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD COLUMN "return_id" uuid;--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "returnable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "return_money" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "return_exchange" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "return_credit" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "return_days" integer;--> statement-breakpoint
ALTER TABLE "bill_return" ADD CONSTRAINT "bill_return_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_return" ADD CONSTRAINT "bill_return_shop_id_branch_id_bill_id_bill_shop_id_branch_id_id_fk" FOREIGN KEY ("shop_id","branch_id","bill_id") REFERENCES "public"."bill"("shop_id","branch_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_return" ADD CONSTRAINT "bill_return_shop_id_customer_id_customer_shop_id_id_fk" FOREIGN KEY ("shop_id","customer_id") REFERENCES "public"."customer"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_return_line" ADD CONSTRAINT "bill_return_line_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_return_line" ADD CONSTRAINT "bill_return_line_shop_id_return_id_bill_id_bill_return_shop_id_id_bill_id_fk" FOREIGN KEY ("shop_id","return_id","bill_id") REFERENCES "public"."bill_return"("shop_id","id","bill_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_return_line" ADD CONSTRAINT "bill_return_line_shop_id_bill_id_line_no_bill_line_shop_id_bill_id_line_no_fk" FOREIGN KEY ("shop_id","bill_id","line_no") REFERENCES "public"."bill_line"("shop_id","bill_id","line_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bill_return_shop_bill_idx" ON "bill_return" USING btree ("shop_id","bill_id");--> statement-breakpoint
CREATE INDEX "bill_return_shop_branch_date_idx" ON "bill_return" USING btree ("shop_id","branch_id","return_date");--> statement-breakpoint
CREATE INDEX "bill_return_line_shop_bill_idx" ON "bill_return_line" USING btree ("shop_id","bill_id","line_no");--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_shop_id_branch_id_exchange_return_id_bill_return_shop_id_branch_id_id_fk" FOREIGN KEY ("shop_id","branch_id","exchange_return_id") REFERENCES "public"."bill_return"("shop_id","branch_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_return_id_bill_return_shop_id_id_fk" FOREIGN KEY ("shop_id","return_id") REFERENCES "public"."bill_return"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_shop_exchange_return_key" UNIQUE("shop_id","exchange_return_id");--> statement-breakpoint
ALTER TABLE "bill_counter" ADD CONSTRAINT "bill_counter_series_check" CHECK ("bill_counter"."series" in ('gst', 'normal', 'receipt', 'return_gst', 'return'));--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_method_check" CHECK ("bill_payment"."method" in ('cash', 'upi', 'card', 'udhaar', 'credit', 'exchange'));--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_return_check" CHECK ("customer_entry"."type" not in ('return', 'return_used') or ("customer_entry"."return_id" is not null and "customer_entry"."bill_id" is not null));--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_type_check" CHECK ("customer_entry"."type" in ('opening', 'bill', 'payment', 'write_off', 'bill_cancel', 'reversal', 'credit_used', 'credit_kept', 'refund', 'return', 'return_used'));--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_amount_check" CHECK ("customer_entry"."amount" <> 'NaN'::numeric and case
        when "customer_entry"."type" in ('opening', 'bill', 'credit_used', 'refund', 'return_used') then "customer_entry"."amount" > 0
        when "customer_entry"."type" in ('payment', 'write_off', 'bill_cancel', 'credit_kept', 'return') then "customer_entry"."amount" < 0
        else "customer_entry"."amount" <> 0 end);--> statement-breakpoint
ALTER TABLE "shop_settings" ADD CONSTRAINT "shop_settings_return_days_check" CHECK ("shop_settings"."return_days" between 1 and 365);--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_type_check" CHECK ("stock_movement"."type" in ('opening', 'in', 'out', 'write_off', 'expiry_change', 'sale', 'sale_cancel', 'count', 'sale_return'));