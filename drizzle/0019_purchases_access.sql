-- Grants, staff foreign keys and row-level security for the delivery, supplier and purchase tables of 0018, and the
-- starting values of the shops that exist: the stock on hand becomes a delivery at the cost price (unknown where there is
-- none), open shortages wait on the newest bills that sold without stock, and old lines and losses keep their figures.
-- No quantity changes. FORCE is lifted from the old tables, the rows are written, and FORCE is restored, as 0017 does.
-- delivery and delivery_use have no row-level security yet: it is switched on below, after they are filled.
ALTER TABLE "shop" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "variant" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "unit" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_batch" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_movement" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_line" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_return_line" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('shop') OR row_security_active('product') OR row_security_active('variant') OR row_security_active('unit') OR row_security_active('stock') OR row_security_active('stock_batch') OR row_security_active('stock_movement') OR row_security_active('bill') OR row_security_active('bill_line') OR row_security_active('bill_return_line') THEN
    RAISE EXCEPTION 'delivery backfill: row-level security still applies, so no rows can be read';
  END IF;
END $$;--> statement-breakpoint
-- One delivery per variant and branch that has batches. "size" counts pieces for a product with packs, else its unit; the
-- cost price is that of one pack or unit.
INSERT INTO "delivery" ("shop_id", "branch_id", "variant_id", "kind", "size", "value", "pack_size", "unit_name", "piece_name", "came_on")
SELECT v."shop_id", b."branch_id", v."id", 'before', b.size, round(v."cost_price" * b.size / coalesce(p."pack_size", 1), 2),
  p."pack_size", coalesce(u."name", ''), pu."name", (b.since AT TIME ZONE s."timezone")::date
FROM (
  SELECT b."shop_id", b."branch_id", b."variant_id", sum(b."qty" * coalesce(p."pack_size", 1) + b."loose_qty") AS size, min(b."created_at") AS since
  FROM "stock_batch" b
  JOIN "variant" v ON v."id" = b."variant_id"
  JOIN "product" p ON p."id" = v."product_id"
  GROUP BY b."shop_id", b."branch_id", b."variant_id"
) b
JOIN "variant" v ON v."id" = b."variant_id"
JOIN "product" p ON p."id" = v."product_id"
JOIN "shop" s ON s."id" = b."shop_id"
LEFT JOIN "unit" u ON u."id" = p."unit_id"
LEFT JOIN "unit" pu ON pu."id" = p."piece_unit_id"
ORDER BY b.since;--> statement-breakpoint
UPDATE "stock_batch" b SET "delivery_id" = d."id" FROM "delivery" d
WHERE d."shop_id" = b."shop_id" AND d."branch_id" = b."branch_id" AND d."variant_id" = b."variant_id";--> statement-breakpoint
-- Open shortages, packs (or units) and loose pieces apart, on the newest bills that sold without stock, up to what each
-- line still has out: its short quantity less what came back. A cancelled bill has given its own back already. What no
-- bill explains waits without one. Rows are written oldest first, so that "seq" is their age.
WITH open AS (
  SELECT s."shop_id", s."branch_id", s."variant_id", x.in_pieces, x.short,
    CASE WHEN x.in_pieces THEN 1 ELSE coalesce(p."pack_size", 1) END AS base, p."unit_id", p."pack_size"
  FROM "stock" s
  JOIN "variant" v ON v."id" = s."variant_id"
  JOIN "product" p ON p."id" = v."product_id"
  CROSS JOIN LATERAL (VALUES (false, s."short_qty"), (true, s."short_loose")) AS x(in_pieces, short)
  WHERE x.short > 0
), sold AS (
  SELECT o."shop_id", o."branch_id", o."variant_id", o.in_pieces, l."bill_id", l."line_no", h."created_at" AS at, o.short, r.rest,
    sum(r.rest) OVER (PARTITION BY o."shop_id", o."branch_id", o."variant_id", o.in_pieces ORDER BY h."created_at" DESC, h."id" DESC, l."line_no" DESC) AS upto
  FROM open o
  JOIN "bill_line" l ON l."shop_id" = o."shop_id" AND l."branch_id" = o."branch_id" AND l."variant_id" = o."variant_id"
    AND l."in_pieces" = o.in_pieces AND l."unit_id" = o."unit_id" AND l."pack_size" IS NOT DISTINCT FROM o."pack_size" AND l."counted"
  JOIN "bill" h ON h."id" = l."bill_id" AND h."cancelled_at" IS NULL
  CROSS JOIN LATERAL (
    SELECT l."short_qty" - coalesce(sum(rl."qty"), 0) AS rest FROM "bill_return_line" rl
    WHERE rl."shop_id" = l."shop_id" AND rl."bill_id" = l."bill_id" AND rl."line_no" = l."line_no"
  ) r
  WHERE r.rest > 0
), matched AS (
  SELECT "shop_id", "branch_id", "variant_id", in_pieces, "bill_id", "line_no", at, least(rest, short - (upto - rest)) AS qty
  FROM sold WHERE short > upto - rest
), waiting AS (
  SELECT * FROM matched
  UNION ALL
  SELECT o."shop_id", o."branch_id", o."variant_id", o.in_pieces, NULL, NULL, NULL,
    o.short - coalesce((SELECT sum(m.qty) FROM matched m WHERE m."shop_id" = o."shop_id" AND m."branch_id" = o."branch_id"
      AND m."variant_id" = o."variant_id" AND m.in_pieces = o.in_pieces), 0)
  FROM open o
)
INSERT INTO "delivery_use" ("shop_id", "branch_id", "variant_id", "place", "qty", "in_pieces", "bill_id", "line_no")
SELECT w."shop_id", w."branch_id", w."variant_id", 'waiting', w.qty * o.base, w.in_pieces, w."bill_id", w."line_no"
FROM waiting w
JOIN open o ON o."shop_id" = w."shop_id" AND o."branch_id" = w."branch_id" AND o."variant_id" = w."variant_id" AND o.in_pieces = w.in_pieces
WHERE w.qty > 0
ORDER BY w.at NULLS FIRST, w."bill_id", w."line_no";--> statement-breakpoint
UPDATE "bill_line" SET "cost_saved" = true;--> statement-breakpoint
UPDATE "stock_movement" SET "loss_saved" = true WHERE "is_loss";--> statement-breakpoint
ALTER TABLE "shop" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "variant" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "unit" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_batch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_movement" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_return_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_batch" ALTER COLUMN "delivery_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_batch" ADD CONSTRAINT "stock_batch_shop_delivery_expiry_key" UNIQUE NULLS NOT DISTINCT("shop_id","delivery_id","expiry_date");--> statement-breakpoint

-- The shop role gets no more than is needed. Uses, entries, the history and a payment's parts and picks are written once.
-- A delivery or use goes only by the cascade from a product that was never sold.
GRANT SELECT, INSERT ON "delivery", "delivery_use", "supplier_entry", "purchase_change", "supplier_payment", "supplier_payment_part",
  "supplier_payment_pick", "supplier_return", "supplier_return_line" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("size", "value") ON "delivery" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("undone_at", "undone_reason") ON "supplier_payment" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("undone_at", "undone_reason", "value_off") ON "supplier_return" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("arrived", "given_up") ON "supplier_return_line" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "purchase", "purchase_line" TO vyom_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "supplier", "purchase_photo" TO vyom_app;--> statement-breakpoint

-- Deleting a staff member clears who it was, not the row. The name copy stays.
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "purchase_change" ADD CONSTRAINT "purchase_change_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "supplier_entry" ADD CONSTRAINT "supplier_entry_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint
ALTER TABLE "supplier_return" ADD CONSTRAINT "supplier_return_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by these policies too.
ALTER TABLE "delivery" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "delivery" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "delivery_use" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "delivery_use" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_photo" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_photo" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_change" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_change" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_entry" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_payment" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_payment" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_payment_part" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_payment_part" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_payment_pick" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_payment_pick" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_return" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_return" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_return_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "supplier_return_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shop_isolation ON "delivery" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "delivery_use" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "purchase" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "purchase_line" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "purchase_photo" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "purchase_change" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier_entry" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier_payment" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier_payment_part" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier_payment_pick" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier_return" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "supplier_return_line" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);
