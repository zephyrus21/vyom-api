-- Backfill for shops that already exist: the Any shop list, the same values STARTER_LISTS.any and
-- STARTER_REASONS give a new shop. test/migration-backfill.test.ts fails if these values drift from them.
-- shop has forced row-level security, which hides its rows from this migration's role, so FORCE is lifted,
-- the rows are written and counted, and FORCE is restored. The whole migration runs in one transaction.
ALTER TABLE "shop" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Counting rows is not proof: if row-level security still hid the shops, both counts would be 0 and match.
DO $$
BEGIN
  IF row_security_active('shop') THEN
    RAISE EXCEPTION 'starter backfill: row-level security still applies to shop, so no shop rows can be read';
  END IF;
END $$;--> statement-breakpoint
INSERT INTO "shop_settings" ("shop_id", "uses_options", "uses_expiry", "uses_packs", "prices_include_gst", "low_stock_level", "expiring_soon_days")
SELECT "id", true, true, true, true, 5, 7 FROM "shop";--> statement-breakpoint
INSERT INTO "unit" ("shop_id", "name", "allows_decimals", "sort_order")
SELECT s."id", v.name, v.allows_decimals, v.sort_order
FROM "shop" s CROSS JOIN (VALUES
  ('pcs', false, 1), ('box', false, 2), ('pack', false, 3), ('set', false, 4), ('kg', true, 5),
  ('g', false, 6), ('l', true, 7), ('ml', false, 8), ('m', true, 9)
) AS v(name, allows_decimals, sort_order);--> statement-breakpoint
INSERT INTO "stock_reason" ("shop_id", "name", "is_loss", "sort_order")
SELECT s."id", v.name, v.is_loss, v.sort_order
FROM "shop" s CROSS JOIN (VALUES
  ('Damaged', true, 1), ('Expired', true, 2), ('Lost or stolen', true, 3),
  ('Used in the shop', false, 4), ('Given away', false, 5), ('Correction', false, 6)
) AS v(name, is_loss, sort_order);--> statement-breakpoint
DO $$
BEGIN
  IF (SELECT count(*) FROM "shop_settings") <> (SELECT count(*) FROM "shop") THEN
    RAISE EXCEPTION 'starter backfill wrote % settings rows for % shops',
      (SELECT count(*) FROM "shop_settings"), (SELECT count(*) FROM "shop");
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "shop" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Table grants. The shop role gets only what each table needs; row-level security below decides which rows.
GRANT SELECT, UPDATE ON "shop_settings" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "category", "unit", "stock_reason" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "product", "variant", "product_photo", "stock_batch", "request_key" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "stock" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT ON "stock_movement" TO vyom_app;--> statement-breakpoint
-- Platform routes write the starter rows of a new shop and never read them back.
GRANT INSERT ON "shop_settings", "category", "unit", "stock_reason" TO vyom_platform;--> statement-breakpoint

-- Movement actor is cleared, not the row, when a staff member is deleted, as activity_log does.
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by these policies too, as in 0001.
ALTER TABLE "shop_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "shop_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "category" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "category" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "unit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "unit" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_reason" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_reason" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "variant" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "variant" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_photo" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_photo" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_batch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_batch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_movement" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_movement" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "request_key" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "request_key" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY shop_isolation ON "shop_settings" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "category" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "unit" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "stock_reason" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "product" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "variant" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "product_photo" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "stock" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "stock_batch" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "stock_movement" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "request_key" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY platform_insert ON "shop_settings" FOR INSERT TO vyom_platform WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_insert ON "category" FOR INSERT TO vyom_platform WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_insert ON "unit" FOR INSERT TO vyom_platform WITH CHECK (true);--> statement-breakpoint
CREATE POLICY platform_insert ON "stock_reason" FOR INSERT TO vyom_platform WITH CHECK (true);
