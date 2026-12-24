ALTER TABLE "bill" DROP CONSTRAINT "bill_round_off_check";--> statement-breakpoint
ALTER TABLE "bill_return" DROP CONSTRAINT "bill_return_round_off_check";--> statement-breakpoint
ALTER TABLE "bill" ADD CONSTRAINT "bill_round_off_check" CHECK ("bill"."round_off" <> 'NaN'::numeric and ("bill"."exchange_return_id" is not null or "bill"."round_off" between -1 and 1));--> statement-breakpoint
ALTER TABLE "bill_return" ADD CONSTRAINT "bill_return_round_off_check" CHECK ("bill_return"."round_off" <> 'NaN'::numeric);