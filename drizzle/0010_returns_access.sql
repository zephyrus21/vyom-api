-- Grants, the staff foreign key and row-level security for the return tables of 0009, and the one value of existing
-- bills that no default can give: whether they were rounded.

-- A return and its lines are written once. No existing grant changes: the shop role still updates only the cancellation
-- columns of a bill, so neither "rounded" nor "exchange_return_id" can change.
GRANT SELECT, INSERT ON "bill_return", "bill_return_line" TO vyom_app;--> statement-breakpoint

-- Deleting a staff member clears who it was, not the row. The name copy stays.
ALTER TABLE "bill_return" ADD CONSTRAINT "bill_return_actor_fk"
  FOREIGN KEY ("shop_id", "actor") REFERENCES "app_user" ("shop_id", "id") ON DELETE SET NULL ("actor");--> statement-breakpoint

-- Forced: the owner is bound by these policies too.
ALTER TABLE "bill_return" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_return" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_return_line" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bill_return_line" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY shop_isolation ON "bill_return" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY shop_isolation ON "bill_return_line" TO vyom_app
  USING      (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid)
  WITH CHECK (shop_id = nullif(current_setting('app.shop_id', true), '')::uuid);--> statement-breakpoint

-- A bill made before this part was rounded if it has a round off. bill has forced row-level security, which would hide
-- every row from this migration's role, so FORCE is lifted and restored, as 0004 does for shop.
ALTER TABLE "bill" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('bill') THEN
    RAISE EXCEPTION 'rounded backfill: row-level security still applies to bill, so no bill rows can be read';
  END IF;
END $$;--> statement-breakpoint
UPDATE "bill" SET "rounded" = true WHERE "round_off" <> 0;--> statement-breakpoint
ALTER TABLE "bill" FORCE ROW LEVEL SECURITY;
