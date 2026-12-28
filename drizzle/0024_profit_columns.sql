ALTER TABLE "app_user" ADD COLUMN "dashboard" jsonb;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "months" integer;--> statement-breakpoint
ALTER TABLE "expense" ADD COLUMN "gst_claimed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expense" ADD CONSTRAINT "expense_months_check" CHECK ("expense"."months" between 2 and 120);--> statement-breakpoint
-- The shop role writes only the app_user columns it owns (0002); a person's dashboard cards are one. Row-level
-- security keeps it to the shop; the route keeps it to the person's own row. expense already has its table grant.
GRANT UPDATE ("dashboard") ON "app_user" TO vyom_app;--> statement-breakpoint
-- What exists: whether each expense's branch charges GST now (as kindsFor), and the pay entries of the log, told apart
-- by their text. branch, expense and activity_log force row-level security, so FORCE is lifted and restored.
ALTER TABLE "branch" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_log" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
DO $$
BEGIN
  IF row_security_active('branch') OR row_security_active('expense') OR row_security_active('activity_log') THEN
    RAISE EXCEPTION 'profit backfill: row-level security still applies, so no rows can be read';
  END IF;
END $$;--> statement-breakpoint
UPDATE "expense" e SET "gst_claimed" = true FROM "branch" b
WHERE b."shop_id" = e."shop_id" AND b."id" = e."branch_id"
  AND coalesce(b."gstin", '') <> '' AND b."gst_scheme" <> 'composition' AND coalesce(b."gst_state_code", '') <> '';--> statement-breakpoint
-- The texts of payslips.ts, staff-payments.ts and routes/people.ts. Entries about people, logins and attendance stay.
UPDATE "activity_log" SET "type" = 'pay' WHERE "type" = 'staff' AND "notes" LIKE ANY (ARRAY[
  'Added % to the staff, with pay.', 'Set the pay of %', 'Removed the pay of %',
  'Typed what was open before Vyom for %', 'Corrected what was open before Vyom for %',
  'Confirmed payslip %', 'Undid payslip %', 'Turned a difference into an advance on payslip %', 'Let go a difference on payslip %',
  'Undid turning a difference into an advance on payslip %', 'Undid letting a difference go on payslip %',
  'Recorded staff payment %', 'Undid a payment to %', 'Undid an advance to %', 'Undid money paid back by %',
  'Let go an advance of %', 'Undid letting an advance of %'
]);--> statement-breakpoint
ALTER TABLE "branch" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expense" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_log" FORCE ROW LEVEL SECURITY;
