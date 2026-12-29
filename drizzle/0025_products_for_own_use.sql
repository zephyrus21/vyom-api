ALTER TABLE "stock_movement" DROP CONSTRAINT "stock_movement_type_check";--> statement-breakpoint
ALTER TABLE "product" ADD COLUMN "own_use" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "gives_back" uuid;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "person_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "by_count" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_reason" ADD COLUMN "is_use" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_shop_id_gives_back_stock_movement_shop_id_id_fk" FOREIGN KEY ("shop_id","gives_back") REFERENCES "public"."stock_movement"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product" ADD CONSTRAINT "product_own_use_check" CHECK (not "product"."own_use" or "product"."counts_stock");--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_gives_back_check" CHECK (("stock_movement"."type" = 'used_back') = ("stock_movement"."gives_back" is not null));--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_person_check" CHECK ("stock_movement"."person_id" is null or "stock_movement"."type" = 'used');--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_type_check" CHECK ("stock_movement"."type" in ('opening', 'in', 'out', 'write_off', 'expiry_change', 'sale', 'sale_cancel', 'count', 'sale_return', 'used', 'used_back'));--> statement-breakpoint
ALTER TABLE "stock_reason" ADD CONSTRAINT "stock_reason_kind_check" CHECK (not ("stock_reason"."is_loss" and "stock_reason"."is_use"));--> statement-breakpoint
-- What exists: the starter reason "Used in the shop", where it still has that name and is no loss, becomes a use. Movements
-- stay as they were. stock_reason forces row-level security, so FORCE is lifted and restored. No grants: the new columns
-- are of tables the roles already have table grants on, and stock_movement stays insert-only for the shop.
ALTER TABLE "stock_reason" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('stock_reason') THEN
    RAISE EXCEPTION 'own-use backfill: row-level security still applies, so no rows can be read';
  END IF;
END $$;--> statement-breakpoint
UPDATE "stock_reason" SET "is_use" = true WHERE lower(btrim("name")) = 'used in the shop' AND NOT "is_loss";--> statement-breakpoint
ALTER TABLE "stock_reason" FORCE ROW LEVEL SECURITY;
