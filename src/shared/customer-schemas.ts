import { z } from "zod";
import { cashBack, moneyMethod } from "./bill-schemas.ts";
import { seenCount } from "./cashbook-schemas.ts";
import { date, money, positiveMoney, requestId } from "./product-schemas.ts";
import { address, gstin, gstStateCode } from "./schemas.ts";
import type { EntryType } from "./udhaar.ts";

// The types of a customer's account entries. udhaar.ts explains them.
export const entryType = z.enum([
  "opening",
  "bill",
  "payment",
  "write_off",
  "bill_cancel",
  "reversal",
  "credit_used",
  "credit_kept",
  "refund",
  "return",
  "return_used",
] as const satisfies readonly EntryType[]);

// A phone number as typed: spaces and dashes, a leading +91 and one leading 0 are removed, and 10 digits must be left.
export const phoneInput = z
  .string()
  .overwrite((s) => s.replace(/[\s-]/g, "").replace(/^\+91/, "").replace(/^0/, ""))
  .regex(/^[0-9]{10}$/, "Enter a 10-digit phone number.");

// A birthday or anniversary as day and month, "MM-DD". The year is not asked. 29 February is a day.
export const monthDay = z
  .string()
  .refine((s) => /^[0-9]{2}-[0-9]{2}$/.test(s) && new Date(`2024-${s}T00:00:00Z`).toJSON()?.slice(5, 10) === s, "Choose a day and a month.");
export const occasion = z.enum(["birthday", "anniversary"]);
export const pointsType = z.enum(["earn", "use", "return", "cancel"]);

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);
const reason = upTo(200, "reason").min(1, "Please give a reason.");

// ─── Requests ───────────────────────────────────────────────────────────────

const details = {
  name: upTo(80, "name"),
  gstin,
  stateCode: gstStateCode,
  address,
  note: upTo(200, "note"),
  // null clears the date. Left out: unchanged.
  birthday: monthDay.nullable(),
  anniversary: monthDay.nullable(),
};

export const customerLookupBody = z.strictObject({ phone: phoneInput });
// A body, not a query string: the search text can be a phone number.
export const customerSearchBody = z.strictObject({
  search: upTo(120, "search").optional(),
  lapsed: z.union([z.literal(30), z.literal(60), z.literal(90)]).optional(),
  owing: z.boolean().optional(),
  // Birthday or anniversary: today, or in the 7 days that start today. Only with loyalty on.
  occasion: z.enum(["today", "week"]).optional(),
  sort: z.enum(["name", "spend", "visits", "lastVisit"]),
  offset: z.int().min(0),
});
export const customerCreateBody = z.strictObject({ phone: phoneInput, ...z.object(details).partial().shape });
export const customerPatchBody = z.strictObject({ version: z.int().min(0), ...z.object({ phone: phoneInput, ...details }).partial().shape });
export const creditLimitBody = z.strictObject({ limit: money.nullable() });
export const refundBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, method: moneyMethod });
// `cash`: whether cash was taken now (the default) or before the drawer's last count.
export const paymentBody = refundBody.extend({ cash: z.enum(["now", "before"]).optional(), lastCountAt: seenCount });
export const openingBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, date });
export const debtWriteOffBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, reason });
export const reverseBody = z.strictObject({ requestKey: requestId, reason, cashBack: cashBack.optional() });
export const owingQuery = z.strictObject({
  sort: z.enum(["amount", "age"]),
  offset: z.string().regex(/^[0-9]{1,9}$/, "Use a page number of 0 or more.").transform(Number),
});
export const entriesQuery = z.strictObject({ before: requestId.optional() });

// ─── Responses ──────────────────────────────────────────────────────────────
// Money is text with two decimals; a balance below zero means the shop holds the customer's money.

// Every `loyalty` in an answer, here and elsewhere, is left out altogether while the shop's loyalty is off.
export const customerLookupResponse = z.object({
  customer: z
    .object({
      id: z.uuid(),
      name: z.string(),
      balance: z.string(),
      limitLeft: z.string().nullable(),
      // With bill.create or customers.view. `offer`: the one due today. Never the dates.
      loyalty: z.object({ points: z.int(), offer: occasion.nullable() }).optional(),
    })
    .nullable(),
});
const listRow = z.object({
  id: z.uuid(),
  name: z.string(),
  phone: z.string(),
  balance: z.string(),
  spend: z.string(),
  visits: z.int(),
  lastVisit: z.string().nullable(),
  // `offer`: what a bill made today would get, by the rule of billing.
  loyalty: z.object({ points: z.int(), birthday: monthDay.nullable(), anniversary: monthDay.nullable(), offer: occasion.nullable() }).optional(),
});
export const customerSearchResponse = z.object({ total: z.int(), items: z.array(listRow) });
export const customerResponse = listRow.extend({
  gstin: z.string(),
  stateCode: z.string(),
  address: z.string(),
  note: z.string(),
  creditLimit: z.string().nullable(),
  version: z.int(),
  months: z.array(z.object({ month: z.string(), spent: z.string() })), // the last 12, this one last
});
export const owingResponse = z.object({
  total: z.int(),
  owed: z.string(),
  paidBack: z.string(), // by all customers since the first of this month, less the payments undone
  items: z.array(z.object({ id: z.uuid(), name: z.string(), phone: z.string(), balance: z.string(), since: z.string(), days: z.int() })),
});
export const entriesResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      type: entryType,
      amount: z.string(),
      balance: z.string(),
      on: z.string(),
      at: z.string(),
      branchName: z.string(),
      method: moneyMethod.nullable(),
      note: z.string(),
      receiptNo: z.string().nullable(),
      actorName: z.string(),
      billId: z.uuid().nullable(),
      billNumber: z.string().nullable(),
      reverses: z.uuid().nullable(),
      // Money handed back by a cancel that was entered wrong: no cash left the drawer.
      noCash: z.boolean(),
      // How much can still be reversed; null when nothing can, or the person may not.
      reversible: z.string().nullable(),
    }),
  ),
  next: z.uuid().nullable(),
});
// A customer's points, newest first. `balance` is the sum just after the entry; it can be below zero.
export const customerPointsResponse = z.object({
  points: z.int(),
  items: z.array(
    z.object({
      id: z.uuid(),
      type: pointsType,
      points: z.int(),
      balance: z.int(),
      at: z.string(),
      branchName: z.string(),
      actorName: z.string(),
      billId: z.uuid().nullable(), // null where the person may not open the bill
      billNumber: z.string(),
      returnNumber: z.string().nullable(),
    }),
  ),
  next: z.uuid().nullable(),
});
export const entryChangeResponse = z.object({ id: z.uuid(), balance: z.string() });
export const receiptResponse = z.object({
  id: z.uuid(),
  receiptNo: z.string(),
  date: z.string(),
  at: z.string(),
  amount: z.string(),
  method: moneyMethod,
  balanceAfter: z.string(),
  staffName: z.string(),
  customer: z.object({ name: z.string(), phone: z.string() }),
  shop: z.object({ name: z.string(), tagline: z.string(), currency: z.string(), receiptFooter: z.string() }),
  branch: z.object({ name: z.string(), code: z.string(), address: z.string(), phone: z.string(), gstin: z.string() }),
});
// A receipt printed again. `reversed`: the payment was taken back since.
export const receiptCopyResponse = receiptResponse.extend({ copy: z.literal(true), reversed: z.boolean() });
