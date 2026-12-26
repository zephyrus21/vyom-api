ALTER TABLE "delivery" ADD COLUMN "unit_id" uuid;--> statement-breakpoint
ALTER TABLE "delivery" ADD COLUMN "piece_unit_id" uuid;--> statement-breakpoint
ALTER TABLE "supplier_return_line" ADD COLUMN "value" numeric(12, 2);--> statement-breakpoint
-- A corrected bill date moves the day the goods came; a corrected price moves what returned goods were worth.
GRANT UPDATE ("came_on") ON "delivery" TO vyom_app;--> statement-breakpoint
GRANT UPDATE ("value") ON "supplier_return_line" TO vyom_app;
