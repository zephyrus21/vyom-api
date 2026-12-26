CREATE TABLE "delivery" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "delivery_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"size" numeric(18, 3) NOT NULL,
	"value" numeric(20, 2),
	"pack_size" numeric(12, 3),
	"unit_name" text NOT NULL,
	"piece_name" text,
	"purchase_id" uuid,
	"line_no" integer,
	"came_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "delivery_kind_check" CHECK ("delivery"."kind" in ('purchase', 'made', 'in', 'opening', 'before', 'back', 'replacement')),
	CONSTRAINT "delivery_amount_check" CHECK ("delivery"."size" >= 0 and "delivery"."size" <> 'NaN'::numeric and "delivery"."value" >= 0 and "delivery"."value" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "delivery_use" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "delivery_use_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"place" text NOT NULL,
	"delivery_id" uuid,
	"expiry_date" date,
	"qty" numeric(18, 3) NOT NULL,
	"in_pieces" boolean DEFAULT false NOT NULL,
	"waited" boolean DEFAULT false NOT NULL,
	"bill_id" uuid,
	"line_no" integer,
	"movement_id" uuid,
	"supplier_return_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_use_place_check" CHECK ("delivery_use"."place" in ('delivery', 'waiting', 'closed') and ("delivery_use"."place" = 'delivery') = ("delivery_use"."delivery_id" is not null)),
	CONSTRAINT "delivery_use_qty_check" CHECK ("delivery_use"."qty" <> 0 and "delivery_use"."qty" <> 'NaN'::numeric),
	CONSTRAINT "delivery_use_source_check" CHECK (num_nonnulls("delivery_use"."bill_id", "delivery_use"."movement_id", "delivery_use"."supplier_return_id") <= 1 and ("delivery_use"."line_no" is null) = ("delivery_use"."bill_id" is null and "delivery_use"."supplier_return_id" is null))
);
--> statement-breakpoint
CREATE TABLE "purchase" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"number" text NOT NULL,
	"kind" text NOT NULL,
	"supplier_id" uuid,
	"bill_no" text DEFAULT '' NOT NULL,
	"bill_state" text NOT NULL,
	"bill_date" date NOT NULL,
	"due_date" date,
	"prices_with_gst" boolean NOT NULL,
	"cost_with_gst" boolean NOT NULL,
	"discount" numeric(12, 2) DEFAULT '0' NOT NULL,
	"charges" numeric(12, 2) DEFAULT '0' NOT NULL,
	"typed_total" numeric(12, 2),
	"note" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'live' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "purchase_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "purchase_kind_check" CHECK ("purchase"."kind" in ('purchase', 'made')),
	CONSTRAINT "purchase_supplier_check" CHECK (("purchase"."supplier_id" is null) = ("purchase"."kind" = 'made')),
	CONSTRAINT "purchase_bill_state_check" CHECK ("purchase"."bill_state" in ('has', 'later', 'none')),
	CONSTRAINT "purchase_state_check" CHECK ("purchase"."state" in ('live', 'cancelled')),
	CONSTRAINT "purchase_money_check" CHECK ("purchase"."discount" >= 0 and "purchase"."discount" <> 'NaN'::numeric and "purchase"."charges" >= 0 and "purchase"."charges" <> 'NaN'::numeric and "purchase"."typed_total" >= 0 and "purchase"."typed_total" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "purchase_change" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"purchase_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"what" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_line" (
	"shop_id" uuid NOT NULL,
	"purchase_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty" numeric(12, 3) NOT NULL,
	"in_pieces" boolean DEFAULT false NOT NULL,
	"price" numeric(12, 2),
	"gst_rate" numeric(4, 2) NOT NULL,
	"expiry_date" date,
	"removed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "purchase_line_shop_id_purchase_id_line_no_pk" PRIMARY KEY("shop_id","purchase_id","line_no"),
	CONSTRAINT "purchase_line_qty_check" CHECK ("purchase_line"."qty" > 0 and "purchase_line"."qty" <> 'NaN'::numeric),
	CONSTRAINT "purchase_line_money_check" CHECK ("purchase_line"."price" >= 0 and "purchase_line"."price" <> 'NaN'::numeric and "purchase_line"."gst_rate" between 0 and 40)
);
--> statement-breakpoint
CREATE TABLE "purchase_photo" (
	"shop_id" uuid NOT NULL,
	"purchase_id" uuid NOT NULL,
	"no" integer NOT NULL,
	"bytes" "bytea" NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "purchase_photo_shop_id_purchase_id_no_pk" PRIMARY KEY("shop_id","purchase_id","no"),
	CONSTRAINT "purchase_photo_no_check" CHECK ("purchase_photo"."no" between 1 and 3),
	CONSTRAINT "purchase_photo_type_check" CHECK ("purchase_photo"."type" in ('image/png', 'image/jpeg', 'image/webp'))
);
--> statement-breakpoint
CREATE TABLE "supplier" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"contact" text DEFAULT '' NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"state_code" text DEFAULT '' NOT NULL,
	"gstin" text DEFAULT '' NOT NULL,
	"days_to_pay" integer,
	"note" text DEFAULT '' NOT NULL,
	"opening" numeric(12, 2) DEFAULT '0' NOT NULL,
	"opening_date" date,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "supplier_days_to_pay_check" CHECK ("supplier"."days_to_pay" >= 0),
	CONSTRAINT "supplier_opening_check" CHECK ("supplier"."opening" >= 0 and "supplier"."opening" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "supplier_entry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "supplier_entry_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"on_date" date NOT NULL,
	"purchase_id" uuid,
	"payment_id" uuid,
	"supplier_return_id" uuid,
	"note" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "supplier_entry_kind_check" CHECK ("supplier_entry"."kind" in ('opening', 'purchase', 'payment', 'payment_undone', 'return', 'money_back', 'return_undone', 'money_back_undone')),
	CONSTRAINT "supplier_entry_amount_check" CHECK ("supplier_entry"."amount" <> 0 and "supplier_entry"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "supplier_payment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"number" text NOT NULL,
	"paid_on" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_reason" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_payment_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "supplier_payment_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "supplier_payment_amount_check" CHECK ("supplier_payment"."amount" > 0 and "supplier_payment"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "supplier_payment_part" (
	"shop_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"way" text NOT NULL,
	"account_id" uuid,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "supplier_payment_part_key" UNIQUE NULLS NOT DISTINCT("shop_id","payment_id","way","account_id"),
	CONSTRAINT "supplier_payment_part_way_check" CHECK ("supplier_payment_part"."way" in ('cash', 'upi', 'card', 'transfer', 'cheque') and ("supplier_payment_part"."way" = 'cash') = ("supplier_payment_part"."account_id" is null)),
	CONSTRAINT "supplier_payment_part_amount_check" CHECK ("supplier_payment_part"."amount" > 0 and "supplier_payment_part"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "supplier_payment_pick" (
	"shop_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"purchase_id" uuid NOT NULL,
	CONSTRAINT "supplier_payment_pick_shop_id_payment_id_purchase_id_pk" PRIMARY KEY("shop_id","payment_id","purchase_id")
);
--> statement-breakpoint
CREATE TABLE "supplier_return" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"purchase_id" uuid NOT NULL,
	"number" text NOT NULL,
	"on_date" date NOT NULL,
	"settle" text NOT NULL,
	"value_off" numeric(12, 2) DEFAULT '0' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_reason" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_return_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "supplier_return_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "supplier_return_settle_check" CHECK ("supplier_return"."settle" in ('less', 'money', 'replacement')),
	CONSTRAINT "supplier_return_value_off_check" CHECK ("supplier_return"."value_off" >= 0 and "supplier_return"."value_off" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "supplier_return_line" (
	"shop_id" uuid NOT NULL,
	"return_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"delivery_id" uuid NOT NULL,
	"qty" numeric(18, 3) NOT NULL,
	"in_pieces" boolean DEFAULT false NOT NULL,
	"arrived" numeric(18, 3) DEFAULT '0' NOT NULL,
	"given_up" numeric(18, 3) DEFAULT '0' NOT NULL,
	CONSTRAINT "supplier_return_line_shop_id_return_id_line_no_pk" PRIMARY KEY("shop_id","return_id","line_no"),
	CONSTRAINT "supplier_return_line_qty_check" CHECK ("supplier_return_line"."qty" > 0 and "supplier_return_line"."qty" <> 'NaN'::numeric and "supplier_return_line"."arrived" >= 0 and "supplier_return_line"."arrived" <> 'NaN'::numeric and "supplier_return_line"."given_up" >= 0 and "supplier_return_line"."given_up" <> 'NaN'::numeric)
);
--> statement-breakpoint
ALTER TABLE "bill_counter" DROP CONSTRAINT "bill_counter_series_check";--> statement-breakpoint
ALTER TABLE "cash_line" DROP CONSTRAINT "cash_line_kind_check";--> statement-breakpoint
ALTER TABLE "bill_line" ADD COLUMN "cost_saved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cash_line" ADD COLUMN "supplier_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "cash_line" ADD COLUMN "supplier_return_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_batch" ADD COLUMN "delivery_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "loss_each" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "loss_saved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "variant" ADD COLUMN "cost_from" uuid;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_shop_id_id_key" UNIQUE("shop_id","id");--> statement-breakpoint
ALTER TABLE "delivery" ADD CONSTRAINT "delivery_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery" ADD CONSTRAINT "delivery_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery" ADD CONSTRAINT "delivery_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery" ADD CONSTRAINT "delivery_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery" ADD CONSTRAINT "delivery_shop_id_purchase_id_line_no_purchase_line_shop_id_purchase_id_line_no_fk" FOREIGN KEY ("shop_id","purchase_id","line_no") REFERENCES "public"."purchase_line"("shop_id","purchase_id","line_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_delivery_id_delivery_shop_id_id_fk" FOREIGN KEY ("shop_id","delivery_id") REFERENCES "public"."delivery"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_bill_id_line_no_bill_line_shop_id_bill_id_line_no_fk" FOREIGN KEY ("shop_id","bill_id","line_no") REFERENCES "public"."bill_line"("shop_id","bill_id","line_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_movement_id_stock_movement_shop_id_id_fk" FOREIGN KEY ("shop_id","movement_id") REFERENCES "public"."stock_movement"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_use" ADD CONSTRAINT "delivery_use_shop_id_supplier_return_id_line_no_supplier_return_line_shop_id_return_id_line_no_fk" FOREIGN KEY ("shop_id","supplier_return_id","line_no") REFERENCES "public"."supplier_return_line"("shop_id","return_id","line_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_shop_id_supplier_id_supplier_shop_id_id_fk" FOREIGN KEY ("shop_id","supplier_id") REFERENCES "public"."supplier"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_change" ADD CONSTRAINT "purchase_change_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_change" ADD CONSTRAINT "purchase_change_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_line" ADD CONSTRAINT "purchase_line_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_line" ADD CONSTRAINT "purchase_line_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_line" ADD CONSTRAINT "purchase_line_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_photo" ADD CONSTRAINT "purchase_photo_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_photo" ADD CONSTRAINT "purchase_photo_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier" ADD CONSTRAINT "supplier_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_shop_id_supplier_id_supplier_shop_id_id_fk" FOREIGN KEY ("shop_id","supplier_id") REFERENCES "public"."supplier"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_shop_id_payment_id_supplier_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","payment_id") REFERENCES "public"."supplier_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_shop_id_supplier_return_id_supplier_return_shop_id_id_fk" FOREIGN KEY ("shop_id","supplier_return_id") REFERENCES "public"."supplier_return"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_shop_id_supplier_id_supplier_shop_id_id_fk" FOREIGN KEY ("shop_id","supplier_id") REFERENCES "public"."supplier"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_part" ADD CONSTRAINT "supplier_payment_part_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_part" ADD CONSTRAINT "supplier_payment_part_shop_id_payment_id_supplier_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","payment_id") REFERENCES "public"."supplier_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_part" ADD CONSTRAINT "supplier_payment_part_shop_id_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_pick" ADD CONSTRAINT "supplier_payment_pick_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_pick" ADD CONSTRAINT "supplier_payment_pick_shop_id_payment_id_supplier_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","payment_id") REFERENCES "public"."supplier_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_payment_pick" ADD CONSTRAINT "supplier_payment_pick_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return" ADD CONSTRAINT "supplier_return_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return" ADD CONSTRAINT "supplier_return_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return" ADD CONSTRAINT "supplier_return_shop_id_purchase_id_purchase_shop_id_id_fk" FOREIGN KEY ("shop_id","purchase_id") REFERENCES "public"."purchase"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return_line" ADD CONSTRAINT "supplier_return_line_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return_line" ADD CONSTRAINT "supplier_return_line_shop_id_return_id_supplier_return_shop_id_id_fk" FOREIGN KEY ("shop_id","return_id") REFERENCES "public"."supplier_return"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_return_line" ADD CONSTRAINT "supplier_return_line_shop_id_delivery_id_delivery_shop_id_id_fk" FOREIGN KEY ("shop_id","delivery_id") REFERENCES "public"."delivery"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_shop_variant_idx" ON "delivery" USING btree ("shop_id","variant_id","branch_id");--> statement-breakpoint
CREATE INDEX "delivery_shop_purchase_idx" ON "delivery" USING btree ("shop_id","purchase_id") WHERE "delivery"."purchase_id" is not null;--> statement-breakpoint
CREATE INDEX "delivery_use_shop_bill_idx" ON "delivery_use" USING btree ("shop_id","bill_id","line_no") WHERE "delivery_use"."bill_id" is not null;--> statement-breakpoint
CREATE INDEX "delivery_use_shop_delivery_idx" ON "delivery_use" USING btree ("shop_id","delivery_id") WHERE "delivery_use"."delivery_id" is not null;--> statement-breakpoint
CREATE INDEX "delivery_use_shop_waiting_idx" ON "delivery_use" USING btree ("shop_id","branch_id","variant_id","seq") WHERE "delivery_use"."place" = 'waiting';--> statement-breakpoint
CREATE INDEX "delivery_use_shop_movement_idx" ON "delivery_use" USING btree ("shop_id","movement_id") WHERE "delivery_use"."movement_id" is not null;--> statement-breakpoint
CREATE INDEX "delivery_use_shop_return_idx" ON "delivery_use" USING btree ("shop_id","supplier_return_id") WHERE "delivery_use"."supplier_return_id" is not null;--> statement-breakpoint
CREATE INDEX "purchase_shop_branch_date_idx" ON "purchase" USING btree ("shop_id","branch_id","bill_date");--> statement-breakpoint
CREATE INDEX "purchase_shop_supplier_idx" ON "purchase" USING btree ("shop_id","supplier_id","bill_date");--> statement-breakpoint
CREATE INDEX "purchase_change_shop_purchase_idx" ON "purchase_change" USING btree ("shop_id","purchase_id","at");--> statement-breakpoint
CREATE INDEX "purchase_line_shop_variant_idx" ON "purchase_line" USING btree ("shop_id","variant_id");--> statement-breakpoint
CREATE INDEX "supplier_entry_shop_supplier_idx" ON "supplier_entry" USING btree ("shop_id","supplier_id","seq");--> statement-breakpoint
CREATE INDEX "supplier_entry_shop_purchase_idx" ON "supplier_entry" USING btree ("shop_id","purchase_id") WHERE "supplier_entry"."purchase_id" is not null;--> statement-breakpoint
CREATE INDEX "supplier_payment_shop_supplier_idx" ON "supplier_payment" USING btree ("shop_id","supplier_id","paid_on");--> statement-breakpoint
CREATE INDEX "supplier_payment_pick_shop_purchase_idx" ON "supplier_payment_pick" USING btree ("shop_id","purchase_id");--> statement-breakpoint
CREATE INDEX "supplier_return_shop_purchase_idx" ON "supplier_return" USING btree ("shop_id","purchase_id");--> statement-breakpoint
CREATE INDEX "supplier_return_line_shop_delivery_idx" ON "supplier_return_line" USING btree ("shop_id","delivery_id");--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_supplier_payment_id_supplier_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","supplier_payment_id") REFERENCES "public"."supplier_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_supplier_return_id_supplier_return_shop_id_id_fk" FOREIGN KEY ("shop_id","supplier_return_id") REFERENCES "public"."supplier_return"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_batch" ADD CONSTRAINT "stock_batch_shop_id_delivery_id_delivery_shop_id_id_fk" FOREIGN KEY ("shop_id","delivery_id") REFERENCES "public"."delivery"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant" ADD CONSTRAINT "variant_shop_id_cost_from_delivery_shop_id_id_fk" FOREIGN KEY ("shop_id","cost_from") REFERENCES "public"."delivery"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cash_line_shop_supplier_payment_idx" ON "cash_line" USING btree ("shop_id","supplier_payment_id") WHERE "cash_line"."supplier_payment_id" is not null;--> statement-breakpoint
CREATE INDEX "cash_line_shop_supplier_return_idx" ON "cash_line" USING btree ("shop_id","supplier_return_id") WHERE "cash_line"."supplier_return_id" is not null;--> statement-breakpoint
ALTER TABLE "bill_counter" ADD CONSTRAINT "bill_counter_series_check" CHECK ("bill_counter"."series" in ('gst', 'normal', 'receipt', 'return_gst', 'return', 'expense', 'purchase', 'supplier_payment', 'supplier_return'));--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_kind_check" CHECK ("cash_line"."kind" in ('bill', 'cancel', 'return', 'payment', 'reversal', 'refund', 'expense', 'expense_undone', 'owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move', 'undo', 'start', 'count', 'bank_difference', 'already_counted', 'supplier', 'supplier_undone', 'supplier_back', 'supplier_back_undone'));--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_loss_each_check" CHECK ("stock_movement"."loss_each" >= 0 and "stock_movement"."loss_each" <> 'NaN'::numeric);