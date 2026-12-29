// Bodies and answers of expenses and their categories. Money is decimal text; the shop and branch never come from a body.
import { z } from "zod";
import { cashBack } from "./bill-schemas.ts";
import { seenCount } from "./cashbook-schemas.ts";
import { date, money, positiveMoney, requestId } from "./product-schemas.ts";

export const EXPENSE_WAYS = ["cash", "upi", "card", "transfer", "cheque"] as const;
export const expenseWay = z.enum(EXPENSE_WAYS);
export type ExpenseWay = z.infer<typeof expenseWay>;
export const EXPENSE_STATES = ["waiting", "paid", "refused", "cancelled"] as const;
export const expenseState = z.enum(EXPENSE_STATES);
export type ExpenseState = z.infer<typeof expenseState>;
export const MAX_EXPENSE_PARTS = 5;
export const MAX_EXPENSE_PHOTOS = 3;

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);
const reason = upTo(200, "reason").min(1, "Say why.");
export const MONTHS_PROBLEM = "Enter a number of months from 2 to 120.";
export const spreadMonths = z.int(MONTHS_PROBLEM).min(2, MONTHS_PROBLEM).max(120, MONTHS_PROBLEM);

// ─── Requests ───────────────────────────────────────────────────────────────

const part = z.strictObject({
  way: expenseWay,
  // Always null for cash. Otherwise null takes the branch's account: card its card account, the others its UPI account.
  accountId: requestId.nullable(),
  amount: positiveMoney,
});

export const expensePayment = z.strictObject({
  date, // the day the money moved: today or up to 30 days back
  parts: z
    .array(part)
    .min(1, "Say how it was paid.")
    .max(MAX_EXPENSE_PARTS, `Pay in up to ${MAX_EXPENSE_PARTS} parts.`)
    .refine((parts) => parts.every((p) => p.way !== "cash" || p.accountId === null), "Cash comes from the drawer, not an account."),
  // When the cash moved, where there is a cash part: since the last count (the default) or before it.
  cash: z.enum(["now", "before"]).optional(),
  lastCountAt: seenCount,
});
export type ExpensePaymentBody = z.infer<typeof expensePayment>;

const fields = {
  categoryId: requestId,
  costDate: date,
  amount: positiveMoney,
  gst: money.nullable(), // inside the amount, and less than it
  payee: upTo(80, "name of who was paid"),
  payeeBillNo: upTo(40, "bill number"),
  note: upTo(200, "note"),
};

export const expenseBody = z.strictObject({
  requestKey: requestId,
  ...fields,
  gst: fields.gst.default(null),
  payee: fields.payee.default(""),
  payeeBillNo: fields.payeeBillNo.default(""),
  note: fields.note.default(""),
  // Spread over this many months from that of the cost; null: not spread. Changed later only by its own route.
  months: spreadMonths.nullable().default(null),
  // null: record it and leave it waiting.
  pay: expensePayment.nullable(),
});
export type ExpenseBody = z.infer<typeof expenseBody>;

// Only the fields sent are changed. On a paid expense the amount and the day can't change.
export const expensePatchBody = z.strictObject({ version: z.int().min(1), ...fields }).partial().required({ version: true });
export type ExpensePatchBody = z.infer<typeof expensePatchBody>;

export const expenseMonthsBody = z.strictObject({ version: z.int().min(1), months: spreadMonths.nullable() });
export type ExpenseMonthsBody = z.infer<typeof expenseMonthsBody>;

// pay is null for an expense whose cash was already taken from the drawer, and only for that one.
export const expensePayBody = z.strictObject({ requestKey: requestId, version: z.int().min(1), pay: expensePayment.nullable() });
export type ExpensePayBody = z.infer<typeof expensePayBody>;

// Refusing, withdrawing and cancelling. cashBack answers CASH_QUESTION: was the cash handed back now, or entered wrong?
export const expenseUndoBody = z.strictObject({ requestKey: requestId, version: z.int().min(1), reason, cashBack: cashBack.optional() });
export type ExpenseUndoBody = z.infer<typeof expenseUndoBody>;

// A body, not a query string: the search text can be a name.
export const expenseSearchBody = z.strictObject({
  search: upTo(120, "search").optional(), // number, who was paid, bill number or note
  from: date.optional(), // by the day of the cost
  to: date.optional(),
  categoryId: requestId.optional(),
  state: expenseState.optional(),
  payee: upTo(80, "name of who was paid").optional(), // the whole name, any case
  way: expenseWay.optional(),
  before: requestId.optional(), // `next` of the page before
});
export type ExpenseSearchBody = z.infer<typeof expenseSearchBody>;

const categoryName = upTo(40, "name").min(1, "Enter a name.");
export const expenseCategoryBody = z.strictObject({ name: categoryName });
export const expenseCategoryPatchBody = z.strictObject({ name: categoryName.optional(), archived: z.boolean().optional() });

// ─── Responses ──────────────────────────────────────────────────────────────

const expenseRow = z.object({
  id: z.uuid(),
  // The asset it was for. Its name only with assets.view.
  asset: z.object({ id: z.uuid(), no: z.int(), name: z.string().optional() }).optional(),
  number: z.string(),
  branchId: z.uuid(),
  categoryId: z.uuid(),
  categoryName: z.string(),
  costDate: z.string(),
  paidDate: z.string().nullable(),
  amount: z.string(),
  payee: z.string(),
  payeeBillNo: z.string(),
  note: z.string(),
  state: expenseState,
  taken: z.boolean(), // the cash was taken from the drawer before approval
  recordedBy: z.string(),
  mine: z.boolean(), // recorded by the person asking
});

export const expenseDetail = expenseRow.extend({
  branchName: z.string(),
  gst: z.string().nullable(),
  months: z.int().nullable(), // spread over this many; null: not spread
  reason: z.string(), // of a refusal or cancellation
  decidedBy: z.string().nullable(), // who paid, refused or cancelled it
  at: z.string(), // when it was recorded
  version: z.int(),
  parts: z.array(z.object({ way: expenseWay, accountId: z.uuid().nullable(), accountName: z.string().nullable(), amount: z.string() })),
  photos: z.array(z.object({ no: z.int(), version: z.string() })),
});
export type ExpenseDetail = z.infer<typeof expenseDetail>;

// After a save: another expense with the same bill number for the same person, as a warning. null: none.
export const expenseSaved = expenseDetail.extend({ sameBill: z.object({ id: z.uuid(), number: z.string() }).nullable() });
export type ExpenseSaved = z.infer<typeof expenseSaved>;

// After recording and after approving: `belowZero` as in writtenResponse.
export const expenseCreated = expenseSaved.extend({ belowZero: z.boolean() });
export const expensePaid = expenseDetail.extend({ belowZero: z.boolean() });

export const expenseSearchResponse = z.object({
  items: z.array(expenseRow),
  next: z.uuid().nullable(),
  // Of everything the filter finds, not only this page. Refused and cancelled ones are left out.
  total: z.string(),
  categories: z.array(z.object({ id: z.uuid(), name: z.string(), total: z.string() })),
});
export type ExpenseSearchResponse = z.infer<typeof expenseSearchResponse>;

export const expensePayeesResponse = z.object({ payees: z.array(z.string()) });

export const expenseCategory = z.object({ id: z.uuid(), name: z.string(), archived: z.boolean() });
export const expenseCategoriesResponse = z.object({ items: z.array(expenseCategory) });
