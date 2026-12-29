import { z } from "zod";
import { phoneInput } from "./customer-schemas.ts";
import { formatSignedMoney, parseMoney } from "./decimal.ts";
import { doorPayment, supplierPaymentUndoBody } from "./supplier-payment-schemas.ts";
import { date, money, positiveMoney, requestId } from "./product-schemas.ts";

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);

// ─── Requests ───────────────────────────────────────────────────────────────

const details = {
  name: upTo(80, "name").min(1, "Enter the person's name."),
  phone: z.union([z.literal(""), phoneInput], "Enter a 10-digit phone number, or leave it empty."),
  branchId: requestId,
  note: upTo(200, "note"),
};
// Paid days off a month are for monthly pay, paid shop holidays a question of daily pay: the other one is ignored.
const rate = {
  kind: z.enum(["monthly", "daily"]),
  amount: positiveMoney,
  daysOff: z.string().regex(/^(?:(?:[0-9]|[12][0-9]|30)(?:\.[05])?|31(?:\.0)?)$/, "Enter paid days off from 0 to 31, such as 4 or 2.5."),
  holidaysPaid: z.boolean(),
};
// Money paid to or by someone, as for a supplier. `anyway`: although it is more than is due (MORE_THAN_DUE).
// `bigAdvance`: although the advances then are above a month of pay (BIG_ADVANCE).
export const staffPay = doorPayment.extend({ bigAdvance: z.boolean().optional() });
export type StaffPay = z.infer<typeof staffPay>;

// `from` left out: pay counts from the first day.
export const personRateBody = z.strictObject({ from: date, ...rate });
const opening = { due: money, advance: money, onDate: date };
// `seen`: the figures the person saw, null if none were typed.
export const personOpeningPutBody = z.strictObject({ ...opening, seen: z.strictObject({ due: money, advance: money }).nullable().default(null) });
export const personCreateBody = z.strictObject({
  requestKey: requestId,
  ...details,
  phone: details.phone.default(""),
  note: details.note.default(""),
  appUserId: requestId.optional(),
  firstDay: date,
  rate: z.strictObject({ from: date.optional(), ...rate }).optional(),
  opening: z.strictObject(opening).optional(),
});
// `firstDay` is that of the latest stretch. `appUserId`: null unlinks.
export const personPatchBody = z.strictObject({
  version: z.int().min(1),
  ...z.object(details).partial().shape,
  appUserId: requestId.nullable().optional(),
  firstDay: date.optional(),
});
export const personListQuery = z.strictObject({ left: z.enum(["true", "false"]).optional() });
export const personLeftBody = z.strictObject({ lastDay: date });
export const personBackBody = z.strictObject({ firstDay: date });
export const personQuery = z.strictObject({ all: z.enum(["true", "false"]).optional() });

// ─── Responses ──────────────────────────────────────────────────────────────
// Money is text with two decimals, days off are days ("2.5"). A field the reader has no right to is left out:
// rate, rates, due and opening need salary.view; advance needs salary.view or advance.view.

const rateRow = z.object({ from: z.string(), kind: rate.kind, amount: z.string(), daysOff: z.string(), holidaysPaid: z.boolean() });
const personRow = z.object({
  id: z.uuid(),
  name: z.string(),
  phone: z.string(),
  branchId: z.uuid(),
  branchName: z.string(),
  login: z.object({ id: z.uuid(), userId: z.string(), name: z.string() }).nullable(),
  firstDay: z.string(), // of the latest stretch
  lastDay: z.string().nullable(), // null: still here
  mayTouchPay: z.boolean(), // false for the reader's own record, unless they are the Owner
  rate: rateRow.nullable().optional(), // today's; before the first one starts, that one
  due: z.string().optional(), // still to pay
  advance: z.string().optional(), // to get back
});
export const personListResponse = z.object({ people: z.array(personRow) });
const paymentKind = z.enum(["pay", "advance", "back"]);
const way = z.enum(["cash", "upi", "card", "transfer", "cheque"]);
export const personResponse = personRow.extend({
  note: z.string(),
  version: z.int(),
  stretches: z.array(z.object({ from: z.string(), to: z.string().nullable() })), // oldest first
  rates: z.array(rateRow).optional(), // oldest first
  opening: z.object({ due: z.string(), advance: z.string(), onDate: z.string() }).nullable().optional(), // as typed and corrected
  // Newest first, the latest 60 of each unless ?all=true; `older`: there are more. payslips need salary.view; with only
  // advance.view, payments are the advances and what was paid back.
  payslips: z
    .array(z.object({ id: z.uuid(), number: z.string(), kind: z.enum(["monthly", "daily", "correction"]), from: z.string().nullable(), to: z.string().nullable(), madeAt: z.string(), toPay: z.string(), takenBack: z.string(), undone: z.boolean() }))
    .optional(),
  payments: z
    .array(z.object({ id: z.uuid(), number: z.string(), kind: paymentKind, paidOn: z.string(), amount: z.string(), toAdvance: z.string(), ways: z.array(way), note: z.string(), undone: z.boolean() }))
    .optional(),
  advancesLetGo: z.array(z.object({ id: z.uuid(), amount: z.string(), onDate: z.string(), note: z.string(), undone: z.boolean() })).optional(),
  older: z.literal(true).optional(),
});
export const personCreateResponse = z.object({ id: z.uuid(), warning: z.string().optional() });
export const personPatchResponse = z.object({ warning: z.string().optional() });
// Only when they still have assets; otherwise the answer is 204.
export const personLeftResponse = z.object({ stillHas: z.array(z.object({ no: z.int(), name: z.string() })) });
export const personLoginsResponse = z.object({
  logins: z.array(z.object({ id: z.uuid(), userId: z.string(), name: z.string(), branchIds: z.array(z.uuid()) })),
});

// ─── Payslips ───────────────────────────────────────────────────────────────

const month = z.string().regex(/^[0-9]{4}-(?:0[1-9]|1[0-2])$/, "Enter a month as YYYY-MM, such as 2027-04.");
// Signed as it counts towards the pay: a deduction is below zero.
const signedMoney = z
  .string()
  .trim()
  .regex(/^-?[0-9]{1,10}(?:\.[0-9]{1,2})?$/, "Enter an amount such as 500 or -499.50.")
  .transform((t) => formatSignedMoney(t.startsWith("-") ? -parseMoney(t.slice(1)) : parseMoney(t)))
  .refine((t) => t !== "0.00", "Enter an amount other than zero.");
const ownLine = (kind: "extra" | "deduction") =>
  z.strictObject({ kind: z.literal(kind), reason: upTo(200, "reason").min(1, "Give a reason for every extra and deduction."), amount: signedMoney });
const slipLine = z.discriminatedUnion("kind", [
  ownLine("extra").refine((l) => !l.amount.startsWith("-"), "An extra must be above zero."),
  ownLine("deduction").refine((l) => l.amount.startsWith("-"), "A deduction must be below zero."),
  z.strictObject({ kind: z.literal("correction"), forPayslipId: requestId, reason: upTo(200, "reason").default(""), amount: signedMoney }),
]);
const openDiff = z.object({ payslipId: requestId, amount: z.string() });

export const payMonthQuery = z.strictObject({ month });
export const payNextQuery = z.strictObject({ to: date.optional() });
export const payslipBody = z.strictObject({
  requestKey: requestId,
  to: date.optional(), // daily pay: the last day of the period
  // What the person saw: GET next's `seen`, sent back as it came.
  seen: z.strictObject({ from: z.string().nullable(), to: z.string().nullable(), earned: z.string(), corrections: z.array(openDiff) }),
  early: z.boolean().default(false), // the month is not over, and that is meant
  correctionOnly: z.boolean().default(false), // a payslip with no days, for corrections
  lines: z
    .array(slipLine)
    .max(100)
    .refine((ls) => ls.filter((l) => l.kind !== "correction").length <= 10, "Add up to 10 extras and deductions."),
  takeBack: money,
  // Confirm and pay: paid in the same transaction, out of the branch in x-branch-id.
  pay: staffPay.optional(),
});
export const payslipUndoBody = z.strictObject({ requestKey: requestId, reason: upTo(200, "reason").min(1, "Give a reason.") });
export const payDifferenceBody = z
  .strictObject({ requestKey: requestId, as: z.enum(["advance", "let_go"]), amount: signedMoney, reason: upTo(200, "reason").default("") })
  .refine((b) => b.as === "advance" || b.reason !== "", { message: "Give a reason.", path: ["reason"] });

const earnedFacts = z.object({
  days: z.int(), present: z.int(), half: z.int(), off: z.int(), holiday: z.int(), unmarked: z.int(),
  paidOff: z.string(), beyond: z.string(), // days, such as "1.5"
  salary: z.string(), deduction: z.string(), earned: z.string(),
});
const mark = z.enum(["present", "half", "off", "holiday"]);
const why = z.object({ day: z.string(), was: mark.nullable(), now: mark.nullable() });
export const payNextResponse = z.object({
  period: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("monthly"), month: z.string(), from: z.string(), to: z.string(), early: z.boolean() }),
      z.object({ kind: z.literal("daily"), from: z.string(), to: z.string(), lastTo: z.string() }),
    ])
    .nullable(), // null: nothing to confirm yet
  facts: earnedFacts.nullable(),
  corrections: z.array(z.object({ payslipId: z.uuid(), number: z.string(), from: z.string(), to: z.string(), why: z.array(why), amount: z.string() })),
  due: z.string(),
  advance: z.string(),
  seen: z.object({ from: z.string().nullable(), to: z.string().nullable(), earned: z.string(), corrections: z.array(z.object({ payslipId: z.uuid(), amount: z.string() })) }),
});

// Stored figures only, so it never changes; `undone`, `later` and `settled` are what was done about it since.
export const payslipResponse = z.object({
  id: z.uuid(),
  number: z.string(),
  kind: z.enum(["monthly", "daily", "correction"]),
  personId: z.uuid(),
  name: z.string(),
  branchName: z.string(),
  // The payslip's branch as it is today, for the head of the paper.
  branch: z.object({ name: z.string(), address: z.string(), phone: z.string() }),
  from: z.string().nullable(),
  to: z.string().nullable(),
  madeAt: z.string(),
  madeBy: z.string(),
  facts: earnedFacts,
  rates: z.array(rateRow),
  marks: z.record(z.string(), mark),
  lines: z.array(z.object({ kind: z.enum(["extra", "deduction", "correction"]), forPayslipId: z.uuid().nullable(), number: z.string().nullable(), reason: z.string(), amount: z.string() })),
  corrections: z.array(z.object({ payslipId: z.uuid(), number: z.string(), from: z.string(), to: z.string(), why: z.array(why) })),
  rounding: z.string(),
  total: z.string(), // before the advance taken back
  takenBack: z.string(),
  toPay: z.string(),
  paid: z.string(), // of toPay, so far: the oldest payslips are paid first
  advanceLeft: z.string(),
  undone: z.object({ at: z.string(), reason: z.string(), by: z.string().nullable() }).nullable(),
  later: z.array(z.object({ payslipId: z.uuid(), number: z.string(), amount: z.string() })),
  settled: z.array(z.object({ id: z.uuid(), kind: z.enum(["advance", "let_go"]), amount: z.string(), reason: z.string(), by: z.string(), at: z.string(), undone: z.boolean() })),
});
// One's own page: no notes, nobody's reasons for letting go, and not who marked.
export const myPayslipResponse = payslipResponse.omit({ later: true, settled: true });
export const myPayResponse = z.object({
  marks: z.record(z.string(), mark), // of the month asked for, marked days only
  stretches: z.array(z.object({ from: z.string(), to: z.string().nullable() })), // on the staff, oldest first
  daysOff: z.object({ used: z.string(), paid: z.string() }).optional(), // monthly pay only
  payslips: z.array(z.object({ id: z.uuid(), number: z.string(), kind: z.enum(["monthly", "daily", "correction"]), from: z.string().nullable(), to: z.string().nullable(), madeAt: z.string(), toPay: z.string(), takenBack: z.string(), undone: z.boolean() })),
  payments: z.array(z.object({ id: z.uuid(), number: z.string(), kind: z.enum(["pay", "advance", "back"]), paidOn: z.string(), amount: z.string(), toAdvance: z.string(), ways: z.array(z.enum(["cash", "upi", "card", "transfer", "cheque"])), undone: z.boolean() })),
  due: z.string(), // still to pay, today
  advance: z.string(), // to get back, today
  earnedSoFar: z.string().optional(), // daily pay, or daily days still open: earned and not yet on a payslip
});
export const payDifferenceResponse = z.object({ settledId: z.uuid() });
// Confirming: `payment` only when it was paid with it.
export const payslipConfirmResponse = payslipResponse.extend({ payment: z.object({ id: z.uuid(), number: z.string(), belowZero: z.boolean() }).optional() });

// ─── Payments, advances and letting go ──────────────────────────────────────

export const staffPaymentBody = staffPay.extend({ requestKey: requestId, kind: paymentKind, note: upTo(200, "note").default("") });
export const staffPaymentUndoBody = supplierPaymentUndoBody;
export const letGoBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, reason: upTo(200, "reason").min(1, "Give a reason.") });
export const letGoResponse = z.object({ id: z.uuid() });

export const staffPaymentDetail = z.object({
  id: z.uuid(),
  number: z.string(),
  kind: paymentKind,
  personId: z.uuid(),
  personName: z.string(),
  branchId: z.uuid(),
  branchName: z.string(),
  paidOn: z.string(),
  amount: z.string(),
  toAdvance: z.string(), // of amount: what was more than was due
  note: z.string(),
  actorName: z.string(),
  at: z.string(),
  parts: z.array(z.object({ way, accountId: z.uuid().nullable(), accountName: z.string().nullable(), amount: z.string() })),
  undone: z.object({ at: z.string(), reason: z.string(), by: z.string() }).nullable(),
});
export const staffPaymentAnswer = staffPaymentDetail.extend({ belowZero: z.boolean() });

const payTotals = z.object({ earned: z.string(), takenBack: z.string(), paid: z.string(), due: z.string(), advance: z.string(), difference: z.string() });
export const payMonthResponse = z.object({
  people: z.array(
    payTotals.extend({
      id: z.uuid(),
      name: z.string(),
      branchName: z.string(),
      phone: z.string(), // '' when none
      kind: z.enum(["monthly", "daily"]),
      unmarked: z.int(),
      left: z.boolean(), // no longer on the staff
      differences: z.int(), // open ones; `difference` is their sum, which may be zero
      mayTouchPay: z.boolean(),
      payslips: z.array(z.object({ id: z.uuid(), number: z.string(), from: z.string().nullable(), to: z.string().nullable() })),
      next: z
        .discriminatedUnion("kind", [z.object({ kind: z.literal("monthly"), month: z.string() }), z.object({ kind: z.literal("daily"), from: z.string(), lastTo: z.string() })])
        .nullable(),
    }),
  ),
  totals: payTotals,
});
