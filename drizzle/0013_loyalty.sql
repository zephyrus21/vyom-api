CREATE TABLE "points_entry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"bill_id" uuid NOT NULL,
	"return_id" uuid,
	"type" text NOT NULL,
	"points" integer NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "points_entry_type_check" CHECK ("points_entry"."type" in ('earn', 'use', 'return', 'cancel')),
	CONSTRAINT "points_entry_points_check" CHECK ("points_entry"."points" <> 0)
);
--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "offer_kind" text;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "offer_amount" numeric(12, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "points_used" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "points_value" numeric(12, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "points_earned" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "points_after" integer;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "points_per_rupee" integer;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "earn_points" integer;--> statement-breakpoint
ALTER TABLE "bill" ADD COLUMN "earn_per" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "bill_return" ADD COLUMN "points_back" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bill_return" ADD COLUMN "points_taken" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bill_return" ADD COLUMN "points_after" integer;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "birthday" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "birthday_set_on" date;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "anniversary" text;--> statement-breakpoint
ALTER TABLE "customer" ADD COLUMN "anniversary_set_on" date;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "loyalty_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "earn_points" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "earn_per" numeric(12, 2) DEFAULT '100' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "points_per_rupee" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "min_points" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "offer_percent" numeric(12, 2) DEFAULT '10' NOT NULL;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "offer_cap" numeric(12, 2) DEFAULT '200' NOT NULL;--> statement-breakpoint
ALTER TABLE "points_entry" ADD CONSTRAINT "points_entry_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "points_entry" ADD CONSTRAINT "points_entry_shop_id_customer_id_customer_shop_id_id_fk" FOREIGN KEY ("shop_id","customer_id") REFERENCES "public"."customer"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "points_entry" ADD CONSTRAINT "points_entry_shop_id_branch_id_bill_id_bill_shop_id_branch_id_id_fk" FOREIGN KEY ("shop_id","branch_id","bill_id") REFERENCES "public"."bill"("shop_id","branch_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "points_entry" ADD CONSTRAINT "points_entry_shop_id_return_id_bill_id_bill_return_shop_id_id_bill_id_fk" FOREIGN KEY ("shop_id","return_id","bill_id") REFERENCES "public"."bill_return"("shop_id","id","bill_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "points_entry_shop_customer_idx" ON "points_entry" USING btree ("shop_id","customer_id","created_at");--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_loyalty_check" CHECK ("bill"."offer_kind" in ('birthday', 'anniversary') and "bill"."offer_amount" >= 0 and "bill"."offer_amount" <> 'NaN'::numeric and "bill"."points_used" >= 0 and "bill"."points_value" >= 0 and "bill"."points_value" <> 'NaN'::numeric and "bill"."points_earned" >= 0 and "bill"."earn_per" <> 'NaN'::numeric);--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_birthday_check" CHECK ("customer"."birthday" is null or ("customer"."birthday" ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' and "customer"."birthday_set_on" is not null));--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_anniversary_check" CHECK ("customer"."anniversary" is null or ("customer"."anniversary" ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' and "customer"."anniversary_set_on" is not null));--> statement-breakpoint
ALTER TABLE "shop_settings" ADD CONSTRAINT "shop_settings_loyalty_check" CHECK ("shop_settings"."earn_points" >= 0 and "shop_settings"."earn_per" > 0 and "shop_settings"."earn_per" <> 'NaN'::numeric and "shop_settings"."points_per_rupee" > 0 and "shop_settings"."min_points" >= 0 and "shop_settings"."offer_percent" between 0 and 100 and "shop_settings"."offer_cap" >= 0 and "shop_settings"."offer_cap" <> 'NaN'::numeric);