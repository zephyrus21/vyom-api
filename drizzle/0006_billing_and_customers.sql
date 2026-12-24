CREATE TABLE "bill" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"number" text NOT NULL,
	"invoice_type" text NOT NULL,
	"bill_date" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"customer_id" uuid,
	"customer_name" text DEFAULT '' NOT NULL,
	"customer_phone" text DEFAULT '' NOT NULL,
	"customer_gstin" text DEFAULT '' NOT NULL,
	"customer_address" text DEFAULT '' NOT NULL,
	"place_of_supply" text DEFAULT '' NOT NULL,
	"interstate" boolean DEFAULT false NOT NULL,
	"seller" jsonb NOT NULL,
	"prices_include_gst" boolean NOT NULL,
	"discount_kind" text,
	"discount_value" numeric(12, 2),
	"subtotal" numeric(12, 2) NOT NULL,
	"discount" numeric(12, 2) NOT NULL,
	"taxable" numeric(12, 2) NOT NULL,
	"cgst" numeric(12, 2) NOT NULL,
	"sgst" numeric(12, 2) NOT NULL,
	"igst" numeric(12, 2) NOT NULL,
	"round_off" numeric(12, 2) NOT NULL,
	"total" numeric(12, 2) NOT NULL,
	"short" numeric(12, 2) NOT NULL,
	"short_note" text DEFAULT '' NOT NULL,
	"cash_received" numeric(12, 2),
	"credit_balance_after" numeric(12, 2),
	"actor" uuid,
	"actor_name" text NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancelled_by_name" text,
	"cancelled_reason" text,
	"returned_method" text,
	"returned_amount" numeric(12, 2) DEFAULT '0' NOT NULL,
	CONSTRAINT "bill_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "bill_shop_id_branch_id_id_key" UNIQUE("shop_id","branch_id","id"),
	CONSTRAINT "bill_shop_id_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "bill_invoice_type_check" CHECK ("bill"."invoice_type" in ('gst', 'normal', 'supply')),
	CONSTRAINT "bill_discount_check" CHECK (("bill"."discount_kind" is null) = ("bill"."discount_value" is null) and "bill"."discount_kind" in ('percent', 'amount') and "bill"."discount_value" >= 0 and "bill"."discount_value" <> 'NaN'::numeric),
	CONSTRAINT "bill_money_check" CHECK ("bill"."subtotal" >= 0 and "bill"."subtotal" <> 'NaN'::numeric and "bill"."discount" >= 0 and "bill"."discount" <> 'NaN'::numeric and "bill"."taxable" >= 0 and "bill"."taxable" <> 'NaN'::numeric and "bill"."cgst" >= 0 and "bill"."cgst" <> 'NaN'::numeric and "bill"."sgst" >= 0 and "bill"."sgst" <> 'NaN'::numeric and "bill"."igst" >= 0 and "bill"."igst" <> 'NaN'::numeric and "bill"."total" >= 0 and "bill"."total" <> 'NaN'::numeric and "bill"."short" >= 0 and "bill"."short" <> 'NaN'::numeric and "bill"."cash_received" >= 0 and "bill"."cash_received" <> 'NaN'::numeric and "bill"."returned_amount" >= 0 and "bill"."returned_amount" <> 'NaN'::numeric),
	CONSTRAINT "bill_round_off_check" CHECK ("bill"."round_off" between -1 and 1),
	CONSTRAINT "bill_balance_check" CHECK ("bill"."credit_balance_after" <> 'NaN'::numeric),
	CONSTRAINT "bill_returned_method_check" CHECK ("bill"."returned_method" in ('cash', 'upi', 'card'))
);
--> statement-breakpoint
CREATE TABLE "bill_counter" (
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"series" text NOT NULL,
	"year" integer NOT NULL,
	"next_no" integer NOT NULL,
	CONSTRAINT "bill_counter_shop_id_branch_id_series_year_pk" PRIMARY KEY("shop_id","branch_id","series","year"),
	CONSTRAINT "bill_counter_series_check" CHECK ("bill_counter"."series" in ('gst', 'normal', 'receipt')),
	CONSTRAINT "bill_counter_next_no_check" CHECK ("bill_counter"."next_no" >= 1)
);
--> statement-breakpoint
CREATE TABLE "bill_line" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"bill_at" timestamp with time zone NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"unit_name" text NOT NULL,
	"in_pieces" boolean NOT NULL,
	"qty" numeric(12, 3) NOT NULL,
	"price" numeric(12, 2) NOT NULL,
	"cost" numeric(12, 2),
	"hsn" text DEFAULT '' NOT NULL,
	"gst_rate" numeric(4, 2) NOT NULL,
	"discount_kind" text,
	"discount_value" numeric(12, 2),
	"amount" numeric(12, 2) NOT NULL,
	"line_discount" numeric(12, 2) NOT NULL,
	"bill_discount" numeric(12, 2) NOT NULL,
	"taxable" numeric(12, 2) NOT NULL,
	"cgst" numeric(12, 2) NOT NULL,
	"sgst" numeric(12, 2) NOT NULL,
	"igst" numeric(12, 2) NOT NULL,
	"total" numeric(12, 2) NOT NULL,
	"counted" boolean NOT NULL,
	"unit_id" uuid NOT NULL,
	"piece_unit_id" uuid,
	"pack_size" numeric(12, 3),
	"taken" jsonb DEFAULT '[]' NOT NULL,
	"short_qty" numeric(12, 3) DEFAULT '0' NOT NULL,
	CONSTRAINT "bill_line_shop_bill_line_no_key" UNIQUE("shop_id","bill_id","line_no"),
	CONSTRAINT "bill_line_qty_check" CHECK ("bill_line"."qty" > 0 and "bill_line"."qty" <> 'NaN'::numeric and "bill_line"."short_qty" >= 0 and "bill_line"."short_qty" <> 'NaN'::numeric),
	CONSTRAINT "bill_line_discount_check" CHECK (("bill_line"."discount_kind" is null) = ("bill_line"."discount_value" is null) and "bill_line"."discount_kind" in ('percent', 'amount') and "bill_line"."discount_value" >= 0 and "bill_line"."discount_value" <> 'NaN'::numeric),
	CONSTRAINT "bill_line_money_check" CHECK ("bill_line"."price" >= 0 and "bill_line"."price" <> 'NaN'::numeric and "bill_line"."cost" >= 0 and "bill_line"."cost" <> 'NaN'::numeric and "bill_line"."amount" >= 0 and "bill_line"."amount" <> 'NaN'::numeric and "bill_line"."line_discount" >= 0 and "bill_line"."line_discount" <> 'NaN'::numeric and "bill_line"."bill_discount" >= 0 and "bill_line"."bill_discount" <> 'NaN'::numeric and "bill_line"."taxable" >= 0 and "bill_line"."taxable" <> 'NaN'::numeric and "bill_line"."cgst" >= 0 and "bill_line"."cgst" <> 'NaN'::numeric and "bill_line"."sgst" >= 0 and "bill_line"."sgst" <> 'NaN'::numeric and "bill_line"."igst" >= 0 and "bill_line"."igst" <> 'NaN'::numeric and "bill_line"."total" >= 0 and "bill_line"."total" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "bill_payment" (
	"shop_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"method" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "bill_payment_shop_id_bill_id_method_pk" PRIMARY KEY("shop_id","bill_id","method"),
	CONSTRAINT "bill_payment_method_check" CHECK ("bill_payment"."method" in ('cash', 'upi', 'card', 'udhaar', 'credit')),
	CONSTRAINT "bill_payment_amount_check" CHECK ("bill_payment"."amount" > 0 and "bill_payment"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "customer" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"gstin" text DEFAULT '' NOT NULL,
	"state_code" text DEFAULT '' NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"credit_limit" numeric(12, 2),
	"version" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "customer_phone_check" CHECK ("customer"."phone" ~ '^[0-9]{10}$' or ("customer"."phone" = '' and "customer"."archived_at" is not null)),
	CONSTRAINT "customer_credit_limit_check" CHECK ("customer"."credit_limit" >= 0 and "customer"."credit_limit" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "customer_entry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"type" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"bill_id" uuid,
	"reverses" uuid,
	"on_date" date NOT NULL,
	"method" text,
	"note" text DEFAULT '' NOT NULL,
	"receipt_no" text,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "customer_entry_shop_customer_id_key" UNIQUE("shop_id","customer_id","id"),
	CONSTRAINT "customer_entry_shop_receipt_no_key" UNIQUE("shop_id","receipt_no"),
	CONSTRAINT "customer_entry_type_check" CHECK ("customer_entry"."type" in ('opening', 'bill', 'payment', 'write_off', 'bill_cancel', 'reversal', 'credit_used', 'credit_kept', 'refund')),
	CONSTRAINT "customer_entry_amount_check" CHECK ("customer_entry"."amount" <> 'NaN'::numeric and case
        when "customer_entry"."type" in ('opening', 'bill', 'credit_used', 'refund') then "customer_entry"."amount" > 0
        when "customer_entry"."type" in ('payment', 'write_off', 'bill_cancel', 'credit_kept') then "customer_entry"."amount" < 0
        else "customer_entry"."amount" <> 0 end),
	CONSTRAINT "customer_entry_method_check" CHECK ("customer_entry"."method" in ('cash', 'upi', 'card'))
);
--> statement-breakpoint
ALTER TABLE "stock_movement" DROP CONSTRAINT "stock_movement_type_check";--> statement-breakpoint
ALTER TABLE "branch" ADD COLUMN "gst_scheme" text DEFAULT 'regular' NOT NULL;--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "counts_stock" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "asks_price" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "sell_without_stock" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "show_tiles" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "round_bills" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "receipt_footer" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "stock" ADD COLUMN "short_qty" numeric(12, 3) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "stock" ADD COLUMN "short_loose" numeric(12, 3) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "bill_number" text;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_shop_id_customer_id_customer_shop_id_id_fk" FOREIGN KEY ("shop_id","customer_id") REFERENCES "public"."customer"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_counter" ADD CONSTRAINT "bill_counter_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_counter" ADD CONSTRAINT "bill_counter_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_shop_id_branch_id_bill_id_bill_shop_id_branch_id_id_fk" FOREIGN KEY ("shop_id","branch_id","bill_id") REFERENCES "public"."bill"("shop_id","branch_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bill_payment" ADD CONSTRAINT "bill_payment_shop_id_bill_id_bill_shop_id_id_fk" FOREIGN KEY ("shop_id","bill_id") REFERENCES "public"."bill"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_customer_id_customer_shop_id_id_fk" FOREIGN KEY ("shop_id","customer_id") REFERENCES "public"."customer"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_bill_id_bill_shop_id_id_fk" FOREIGN KEY ("shop_id","bill_id") REFERENCES "public"."bill"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_entry" ADD CONSTRAINT "customer_entry_shop_id_customer_id_reverses_customer_entry_shop_id_customer_id_id_fk" FOREIGN KEY ("shop_id","customer_id","reverses") REFERENCES "public"."customer_entry"("shop_id","customer_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bill_line_shop_branch_bill_at_idx" ON "bill_line" USING btree ("shop_id","branch_id","bill_at");--> statement-breakpoint
CREATE INDEX "bill_line_shop_variant_idx" ON "bill_line" USING btree ("shop_id","variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_shop_phone_key" ON "customer" USING btree ("shop_id","phone") WHERE "customer"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "customer_entry_shop_customer_created_at_idx" ON "customer_entry" USING btree ("shop_id","customer_id","created_at");--> statement-breakpoint
ALTER TABLE "branch" ADD CONSTRAINT "branch_gst_scheme_check" CHECK ("branch"."gst_scheme" in ('regular', 'composition'));--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_asks_price_check" CHECK (not ("product"."asks_price" and "product"."counts_stock"));--> statement-breakpoint
ALTER TABLE "stock" ADD CONSTRAINT "stock_short_check" CHECK ("stock"."short_qty" >= 0 and "stock"."short_qty" <> 'NaN'::numeric and "stock"."short_loose" >= 0 and "stock"."short_loose" <> 'NaN'::numeric);--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_type_check" CHECK ("stock_movement"."type" in ('opening', 'in', 'out', 'write_off', 'expiry_change', 'sale', 'sale_cancel', 'count'));