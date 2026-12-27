CREATE TABLE "attendance" (
	"shop_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"day" date NOT NULL,
	"branch_id" uuid NOT NULL,
	"mark" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"changed" boolean DEFAULT false NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_shop_id_person_id_day_pk" PRIMARY KEY("shop_id","person_id","day"),
	CONSTRAINT "attendance_mark_check" CHECK ("attendance"."mark" in ('present', 'half', 'off', 'holiday'))
);
--> statement-breakpoint
CREATE TABLE "pay_rate" (
	"shop_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"from_day" date NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"days_off" numeric(3, 1) NOT NULL,
	"holidays_paid" boolean NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pay_rate_shop_id_person_id_from_day_pk" PRIMARY KEY("shop_id","person_id","from_day"),
	CONSTRAINT "pay_rate_kind_check" CHECK ("pay_rate"."kind" in ('monthly', 'daily')),
	CONSTRAINT "pay_rate_amount_check" CHECK ("pay_rate"."amount" > 0 and "pay_rate"."amount" <> 'NaN'::numeric),
	CONSTRAINT "pay_rate_days_off_check" CHECK ("pay_rate"."days_off" between 0 and 31 and "pay_rate"."days_off" * 2 = trunc("pay_rate"."days_off" * 2)),
	CONSTRAINT "pay_rate_by_kind_check" CHECK (case when "pay_rate"."kind" = 'daily' then "pay_rate"."days_off" = 0 else "pay_rate"."holidays_paid" end)
);
--> statement-breakpoint
CREATE TABLE "pay_settled" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"payslip_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"reason" text NOT NULL,
	"undone_at" timestamp with time zone,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pay_settled_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "pay_settled_kind_check" CHECK ("pay_settled"."kind" in ('advance', 'let_go')),
	CONSTRAINT "pay_settled_amount_check" CHECK ("pay_settled"."amount" <> 0 and "pay_settled"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "payslip" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"number" text NOT NULL,
	"kind" text NOT NULL,
	"from_day" date,
	"to_day" date,
	"earned" numeric(12, 2) NOT NULL,
	"rounding" numeric(12, 2) NOT NULL,
	"total" numeric(12, 2) NOT NULL,
	"taken_back" numeric(12, 2) NOT NULL,
	"basis" jsonb NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_reason" text DEFAULT '' NOT NULL,
	"undone_by" uuid,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payslip_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "payslip_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "payslip_kind_check" CHECK ("payslip"."kind" in ('monthly', 'daily', 'correction')),
	CONSTRAINT "payslip_days_check" CHECK (("payslip"."from_day" is null) = ("payslip"."kind" = 'correction') and ("payslip"."to_day" is null) = ("payslip"."kind" = 'correction') and "payslip"."to_day" >= "payslip"."from_day"),
	CONSTRAINT "payslip_money_check" CHECK ("payslip"."earned" >= 0 and "payslip"."earned" <> 'NaN'::numeric and "payslip"."rounding" <> 'NaN'::numeric and "payslip"."total" >= 0 and "payslip"."total" <> 'NaN'::numeric and "payslip"."taken_back" >= 0 and "payslip"."taken_back" <= "payslip"."total")
);
--> statement-breakpoint
CREATE TABLE "payslip_line" (
	"shop_id" uuid NOT NULL,
	"payslip_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"kind" text NOT NULL,
	"for_payslip_id" uuid,
	"reason" text NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "payslip_line_shop_id_payslip_id_line_no_pk" PRIMARY KEY("shop_id","payslip_id","line_no"),
	CONSTRAINT "payslip_line_kind_check" CHECK ("payslip_line"."kind" in ('extra', 'deduction', 'correction') and ("payslip_line"."kind" = 'correction') = ("payslip_line"."for_payslip_id" is not null)),
	CONSTRAINT "payslip_line_amount_check" CHECK ("payslip_line"."amount" <> 0 and "payslip_line"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
CREATE TABLE "person" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text DEFAULT '' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"app_user_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "person_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "person_shop_app_user_key" UNIQUE("shop_id","app_user_id")
);
--> statement-breakpoint
CREATE TABLE "person_entry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "person_entry_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"person_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"due" numeric(12, 2) NOT NULL,
	"advance" numeric(12, 2) NOT NULL,
	"on_date" date NOT NULL,
	"payslip_id" uuid,
	"payment_id" uuid,
	"settled_id" uuid,
	"undoes" uuid,
	"note" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "person_entry_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "person_entry_kind_check" CHECK ("person_entry"."kind" in ('opening', 'payslip', 'payslip_undone', 'pay', 'pay_undone', 'advance', 'advance_undone', 'back', 'back_undone', 'let_go', 'let_go_undone', 'overpaid', 'overpaid_undone')),
	CONSTRAINT "person_entry_amounts_check" CHECK ("person_entry"."due" <> 'NaN'::numeric and "person_entry"."advance" <> 'NaN'::numeric and ("person_entry"."due" <> 0 or "person_entry"."advance" <> 0))
);
--> statement-breakpoint
CREATE TABLE "person_stint" (
	"shop_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"from_day" date NOT NULL,
	"to_day" date,
	CONSTRAINT "person_stint_shop_id_person_id_from_day_pk" PRIMARY KEY("shop_id","person_id","from_day"),
	CONSTRAINT "person_stint_days_check" CHECK ("person_stint"."to_day" >= "person_stint"."from_day")
);
--> statement-breakpoint
CREATE TABLE "staff_payment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shop_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"number" text NOT NULL,
	"kind" text NOT NULL,
	"paid_on" date NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"to_advance" numeric(12, 2) DEFAULT '0' NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_reason" text DEFAULT '' NOT NULL,
	"actor" uuid,
	"actor_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_payment_shop_id_id_key" UNIQUE("shop_id","id"),
	CONSTRAINT "staff_payment_shop_number_key" UNIQUE("shop_id","number"),
	CONSTRAINT "staff_payment_kind_check" CHECK ("staff_payment"."kind" in ('pay', 'advance', 'back')),
	CONSTRAINT "staff_payment_amount_check" CHECK ("staff_payment"."amount" > 0 and "staff_payment"."amount" <> 'NaN'::numeric),
	CONSTRAINT "staff_payment_to_advance_check" CHECK ("staff_payment"."to_advance" >= 0 and "staff_payment"."to_advance" <= "staff_payment"."amount" and ("staff_payment"."kind" = 'pay' or "staff_payment"."to_advance" = 0))
);
--> statement-breakpoint
CREATE TABLE "staff_payment_part" (
	"shop_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"way" text NOT NULL,
	"account_id" uuid,
	"amount" numeric(12, 2) NOT NULL,
	CONSTRAINT "staff_payment_part_key" UNIQUE NULLS NOT DISTINCT("shop_id","payment_id","way","account_id"),
	CONSTRAINT "staff_payment_part_way_check" CHECK ("staff_payment_part"."way" in ('cash', 'upi', 'card', 'transfer', 'cheque') and ("staff_payment_part"."way" = 'cash') = ("staff_payment_part"."account_id" is null)),
	CONSTRAINT "staff_payment_part_amount_check" CHECK ("staff_payment_part"."amount" > 0 and "staff_payment_part"."amount" <> 'NaN'::numeric)
);
--> statement-breakpoint
ALTER TABLE "bill_counter" DROP CONSTRAINT "bill_counter_series_check";--> statement-breakpoint
ALTER TABLE "cash_line" DROP CONSTRAINT "cash_line_kind_check";--> statement-breakpoint
ALTER TABLE "cash_line" ADD COLUMN "staff_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "shop_settings" ADD COLUMN "staff_see_own" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_rate" ADD CONSTRAINT "pay_rate_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_rate" ADD CONSTRAINT "pay_rate_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_settled" ADD CONSTRAINT "pay_settled_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_settled" ADD CONSTRAINT "pay_settled_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_settled" ADD CONSTRAINT "pay_settled_shop_id_payslip_id_payslip_shop_id_id_fk" FOREIGN KEY ("shop_id","payslip_id") REFERENCES "public"."payslip"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip" ADD CONSTRAINT "payslip_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip" ADD CONSTRAINT "payslip_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip" ADD CONSTRAINT "payslip_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip_line" ADD CONSTRAINT "payslip_line_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip_line" ADD CONSTRAINT "payslip_line_shop_id_payslip_id_payslip_shop_id_id_fk" FOREIGN KEY ("shop_id","payslip_id") REFERENCES "public"."payslip"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payslip_line" ADD CONSTRAINT "payslip_line_shop_id_for_payslip_id_payslip_shop_id_id_fk" FOREIGN KEY ("shop_id","for_payslip_id") REFERENCES "public"."payslip"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_payslip_id_payslip_shop_id_id_fk" FOREIGN KEY ("shop_id","payslip_id") REFERENCES "public"."payslip"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_payment_id_staff_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","payment_id") REFERENCES "public"."staff_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_settled_id_pay_settled_shop_id_id_fk" FOREIGN KEY ("shop_id","settled_id") REFERENCES "public"."pay_settled"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_entry" ADD CONSTRAINT "person_entry_shop_id_undoes_person_entry_shop_id_id_fk" FOREIGN KEY ("shop_id","undoes") REFERENCES "public"."person_entry"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_stint" ADD CONSTRAINT "person_stint_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_stint" ADD CONSTRAINT "person_stint_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_payment" ADD CONSTRAINT "staff_payment_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_payment" ADD CONSTRAINT "staff_payment_shop_id_branch_id_branch_shop_id_id_fk" FOREIGN KEY ("shop_id","branch_id") REFERENCES "public"."branch"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_payment" ADD CONSTRAINT "staff_payment_shop_id_person_id_person_shop_id_id_fk" FOREIGN KEY ("shop_id","person_id") REFERENCES "public"."person"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_payment_part" ADD CONSTRAINT "staff_payment_part_shop_id_shop_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shop"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_payment_part" ADD CONSTRAINT "staff_payment_part_shop_id_payment_id_staff_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","payment_id") REFERENCES "public"."staff_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_payment_part" ADD CONSTRAINT "staff_payment_part_shop_id_account_id_money_account_shop_id_id_fk" FOREIGN KEY ("shop_id","account_id") REFERENCES "public"."money_account"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attendance_shop_branch_day_idx" ON "attendance" USING btree ("shop_id","branch_id","day");--> statement-breakpoint
CREATE INDEX "pay_settled_shop_person_idx" ON "pay_settled" USING btree ("shop_id","person_id");--> statement-breakpoint
CREATE INDEX "pay_settled_shop_payslip_idx" ON "pay_settled" USING btree ("shop_id","payslip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payslip_shop_person_month_key" ON "payslip" USING btree ("shop_id","person_id",date_trunc('month', "from_day"::timestamp)) WHERE "payslip"."kind" = 'monthly' and "payslip"."undone_at" is null;--> statement-breakpoint
CREATE INDEX "payslip_shop_person_idx" ON "payslip" USING btree ("shop_id","person_id","from_day");--> statement-breakpoint
CREATE INDEX "payslip_shop_branch_idx" ON "payslip" USING btree ("shop_id","branch_id","from_day");--> statement-breakpoint
CREATE INDEX "payslip_line_shop_for_idx" ON "payslip_line" USING btree ("shop_id","for_payslip_id") WHERE "payslip_line"."for_payslip_id" is not null;--> statement-breakpoint
CREATE INDEX "person_shop_branch_idx" ON "person" USING btree ("shop_id","branch_id");--> statement-breakpoint
CREATE INDEX "person_entry_shop_person_idx" ON "person_entry" USING btree ("shop_id","person_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "person_entry_shop_undoes_key" ON "person_entry" USING btree ("shop_id","undoes") WHERE "person_entry"."undoes" is not null;--> statement-breakpoint
CREATE INDEX "staff_payment_shop_person_idx" ON "staff_payment" USING btree ("shop_id","person_id","paid_on");--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_shop_id_staff_payment_id_staff_payment_shop_id_id_fk" FOREIGN KEY ("shop_id","staff_payment_id") REFERENCES "public"."staff_payment"("shop_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cash_line_shop_staff_payment_idx" ON "cash_line" USING btree ("shop_id","staff_payment_id") WHERE "cash_line"."staff_payment_id" is not null;--> statement-breakpoint
ALTER TABLE "bill_counter" ADD CONSTRAINT "bill_counter_series_check" CHECK ("bill_counter"."series" in ('gst', 'normal', 'receipt', 'return_gst', 'return', 'expense', 'purchase', 'supplier_payment', 'supplier_return', 'payslip', 'staff_payment'));--> statement-breakpoint
ALTER TABLE "cash_line" ADD CONSTRAINT "cash_line_kind_check" CHECK ("cash_line"."kind" in ('bill', 'cancel', 'return', 'payment', 'reversal', 'refund', 'expense', 'expense_undone', 'owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move', 'undo', 'start', 'count', 'bank_difference', 'already_counted', 'supplier', 'supplier_undone', 'supplier_back', 'supplier_back_undone', 'staff_pay', 'staff_pay_undone', 'staff_advance', 'staff_advance_undone', 'staff_back', 'staff_back_undone'));