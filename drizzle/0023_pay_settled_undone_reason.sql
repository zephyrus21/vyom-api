ALTER TABLE "pay_settled" ADD COLUMN "undone_reason" text DEFAULT '' NOT NULL;--> statement-breakpoint
GRANT UPDATE ("undone_reason") ON "pay_settled" TO vyom_app;
