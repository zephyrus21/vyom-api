CREATE TABLE "category" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "category_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "product" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"category_id" uuid,
	"unit_id" uuid,
	"hsn" text,
	"gst_rate" numeric(4, 2) NOT NULL,
	"tracks_expiry" boolean NOT NULL,
	"low_stock_level" numeric(12, 3),
	"pack_size" numeric(12, 3),
	"piece_unit_id" uuid,
	"option_names" text[] DEFAULT '{}' NOT NULL,
	"details" jsonb DEFAULT '[]' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "product_unit_check" CHECK ("product"."unit_id" is not null or "product"."archived_at" is not null),
	CONSTRAINT "product_gst_rate_check" CHECK ("product"."gst_rate" between 0 and 40),
	CONSTRAINT "product_pack_size_check" CHECK ("product"."pack_size" is null or ("product"."pack_size" > 1 and "product"."pack_size" <> 'NaN'::numeric)),
	CONSTRAINT "product_low_stock_check" CHECK ("product"."low_stock_level" >= 0 and "product"."low_stock_level" <> 'NaN'::numeric),
	CONSTRAINT "product_archive_check" CHECK ("product"."archived_at" is null or ("product"."category_id" is null and "product"."unit_id" is null and "product"."pack_size" is null and "product"."piece_unit_id" is null)),
	CONSTRAINT "product_pack_pair_check" CHECK (("product"."pack_size" is null) = ("product"."piece_unit_id" is null)),
	CONSTRAINT "product_option_names_check" CHECK (cardinality("product"."option_names") <= 3)
);
--> statement-breakpoint
CREATE TABLE "product_photo" (
	"shop_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"bytes" "bytea" NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	CONSTRAINT "product_photo_shop_id_product_id_pk" PRIMARY KEY("shop_id","product_id"),
	CONSTRAINT "product_photo_type_check" CHECK ("product_photo"."type" in ('image/png', 'image/jpeg', 'image/webp'))
);
--> statement-breakpoint
CREATE TABLE "request_key" (
	"shop_id" uuid NOT NULL,
	"key" uuid NOT NULL,
	"scope" text NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "request_key_shop_id_key_pk" PRIMARY KEY("shop_id","key")
);
--> statement-breakpoint
CREATE TABLE "shop_settings" (
	"shop_id" uuid PRIMARY KEY NOT NULL,
	"uses_options" boolean NOT NULL,
	"uses_expiry" boolean NOT NULL,
	"uses_packs" boolean NOT NULL,
	"prices_include_gst" boolean NOT NULL,
	"low_stock_level" numeric(12, 3) NOT NULL,
	"expiring_soon_days" integer NOT NULL,
	CONSTRAINT "shop_settings_low_stock_check" CHECK ("shop_settings"."low_stock_level" >= 0 and "shop_settings"."low_stock_level" <> 'NaN'::numeric),
	CONSTRAINT "shop_settings_expiring_days_check" CHECK ("shop_settings"."expiring_soon_days" between 0 and 365)
);
--> statement-breakpoint
CREATE TABLE "stock" (
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	CONSTRAINT "stock_shop_id_branch_id_variant_id_pk" PRIMARY KEY("shop_id","branch_id","variant_id")
);
--> statement-breakpoint
CREATE TABLE "stock_batch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"expiry_date" date,
	"qty" numeric(12, 3) NOT NULL,
	"loose_qty" numeric(12, 3) DEFAULT '0' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_batch_qty_check" CHECK ("stock_batch"."qty" >= 0 and "stock_batch"."qty" <> 'NaN'::numeric and "stock_batch"."loose_qty" >= 0 and "stock_batch"."loose_qty" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "stock_movement" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"type" text NOT NULL,
	"qty" numeric(12, 3) NOT NULL,
	"in_pieces" boolean DEFAULT false NOT NULL,
	"reason" text,
	"is_loss" boolean DEFAULT false NOT NULL,
	"loss_value" numeric(20, 2),
	"source" text DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_movement_type_check" CHECK ("stock_movement"."type" in ('opening', 'in', 'out', 'write_off', 'expiry_change')),
	CONSTRAINT "stock_movement_qty_check" CHECK (("stock_movement"."qty" > 0 or "stock_movement"."type" = 'expiry_change') and "stock_movement"."qty" <> 'NaN'::numeric),
	CONSTRAINT "stock_movement_loss_value_check" CHECK ("stock_movement"."loss_value" >= 0 and "stock_movement"."loss_value" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "stock_reason" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"is_loss" boolean NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "stock_reason_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "unit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"name" text NOT NULL,
	"allows_decimals" boolean NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "unit_shop_id_id_key" UNIQUE("shop_id","id")
);
--> statement-breakpoint
CREATE TABLE "variant" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"option_values" text[] DEFAULT '{}' NOT NULL,
	"price" numeric(12, 2) NOT NULL,
	"cost_price" numeric(12, 2),
	"piece_price" numeric(12, 2),
	"barcode" text,
	"sort_order" integer NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "variant_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "variant_money_check" CHECK ("variant"."price" >= 0 and "variant"."price" <> 'NaN'::numeric and "variant"."cost_price" >= 0 and "variant"."cost_price" <> 'NaN'::numeric and "variant"."piece_price" >= 0 and "variant"."piece_price" <> 'NaN'::numeric)
);
--> statement-breakpoint
ALTER TABLE "category" ADD CONSTRAINT "category_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_shop_id_category_id_category_shop_id_id_fk" FOREIGN KEY ("shop_id","category_id") REFERENCES "public"."category"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_shop_id_unit_id_unit_shop_id_id_fk" FOREIGN KEY ("shop_id","unit_id") REFERENCES "public"."unit"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_shop_id_piece_unit_id_unit_shop_id_id_fk" FOREIGN KEY ("shop_id","piece_unit_id") REFERENCES "public"."unit"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_photo" ADD CONSTRAINT "product_photo_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_photo" ADD CONSTRAINT "product_photo_shop_id_product_id_product_shop_id_id_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."product"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_key" ADD CONSTRAINT "request_key_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD CONSTRAINT "shop_settings_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock" ADD CONSTRAINT "stock_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock" ADD CONSTRAINT "stock_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock" ADD CONSTRAINT "stock_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_batch" ADD CONSTRAINT "stock_batch_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_batch" ADD CONSTRAINT "stock_batch_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_batch" ADD CONSTRAINT "stock_batch_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_shop_id_variant_id_variant_shop_id_id_fk" FOREIGN KEY ("shop_id","variant_id") REFERENCES "public"."variant"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_reason" ADD CONSTRAINT "stock_reason_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unit" ADD CONSTRAINT "unit_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant" ADD CONSTRAINT "variant_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant" ADD CONSTRAINT "variant_shop_id_product_id_product_shop_id_id_fk" FOREIGN KEY ("shop_id","product_id") REFERENCES "public"."product"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "category_shop_name_key" ON "category" USING btree ("shop_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "product_shop_name_key" ON "product" USING btree ("shop_id",lower(btrim("name"))) WHERE "product"."archived_at" is null;--> statement-breakpoint
CREATE INDEX "request_key_shop_id_created_at_idx" ON "request_key" USING btree ("shop_id","created_at");--> statement-breakpoint
CREATE INDEX "stock_batch_shop_branch_variant_idx" ON "stock_batch" USING btree ("shop_id","branch_id","variant_id");--> statement-breakpoint
CREATE INDEX "stock_movement_shop_variant_created_at_idx" ON "stock_movement" USING btree ("shop_id","variant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_reason_shop_name_key" ON "stock_reason" USING btree ("shop_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "unit_shop_name_key" ON "unit" USING btree ("shop_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "variant_shop_barcode_key" ON "variant" USING btree ("shop_id","barcode") WHERE "variant"."archived_at" is null and "variant"."barcode" is not null;--> statement-breakpoint
CREATE INDEX "variant_shop_id_product_id_idx" ON "variant" USING btree ("shop_id","product_id");--> statement-breakpoint
CREATE INDEX "activity_log_shop_id_created_at_idx" ON "activity_log" USING btree ("shop_id","created_at");--> statement-breakpoint
CREATE INDEX "auth_account_user_id_idx" ON "auth_account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_session_user_id_idx" ON "auth_session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_branch_branch_id_idx" ON "user_branch" USING btree ("branch_id");