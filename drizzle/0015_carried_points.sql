ALTER TABLE "bill" ADD COLUMN "own_paid" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "bill_line" ADD COLUMN "points_used" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bill_line" ADD COLUMN "points_earned" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bill_line" ADD COLUMN "offer_bill_id" uuid;--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_shop_id_offer_bill_id_bill_shop_id_id_fk" FOREIGN KEY ("shop_id","offer_bill_id") REFERENCES "public"."bill"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bill_line_shop_offer_bill_idx" ON "bill_line" USING btree ("shop_id","offer_bill_id") WHERE "bill_line"."offer_bill_id" is not null;--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_own_paid_check" CHECK ("bill"."own_paid" >= 0 and "bill"."own_paid" <> 'NaN'::numeric);--> statement-breakpoint
ALTER TABLE "bill_line" ADD CONSTRAINT "bill_line_points_check" CHECK ("bill_line"."points_used" >= 0 and "bill_line"."points_earned" >= 0);