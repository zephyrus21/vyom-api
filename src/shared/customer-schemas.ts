import { z } from "zod";
import { moneyMethod } from "./bill-schemas.ts";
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
] as const satisfies readonly EntryType[]);

// A phone number as typed: spaces and dashes, a leading +91 and one leading 0 are removed, and 10 digits must be left.
export const phoneInput = z
  .string()
  .overwrite((s) => s.replace(/[\s-]/g, "").replace(/^\+91/, "").replace(/^0/, ""))
  .regex(/^[0-9]{10}$/, "Enter a 10-digit phone number.");

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);
const reason = upTo(200, "reason").min(1, "Please give a reason.");

// ─── Requests ───────────────────────────────────────────────────────────────

const details = {
  name: upTo(80, "name"),
  gstin,
  stateCode: gstStateCode,
  address,
  note: upTo(200, "note"),
};

export const customerLookupBody = z.strictObject({ phone: phoneInput });
// A body, not a query string: the search text can be a phone number.
export const customerSearchBody = z.strictObject({
  search: upTo(120, "search").optional(),
  lapsed: z.union([z.literal(30), z.literal(60), z.literal(90)]).optional(),
  owing: z.boolean().optional(),
  sort: z.enum(["name", "spend", "visits", "lastVisit"]),
  offset: z.int().min(0),
});
export const customerCreateBody = z.strictObject({ phone: phoneInput, ...z.object(details).partial().shape });
export const customerPatchBody = z.strictObject({ version: z.int().min(0), ...z.object({ phone: phoneInput, ...details }).partial().shape });
export const creditLimitBody = z.strictObject({ limit: money.nullable() });
export const paymentBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, method: moneyMethod });
export const refundBody = paymentBody;
export const openingBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, date });
export const debtWriteOffBody = z.strictObject({ requestKey: requestId, amount: positiveMoney, reason });
export const reverseBody = z.strictObject({ requestKey: requestId, reason });
export const owingQuery = z.strictObject({
  sort: z.enum(["amount", "age"]),
  offset: z.string().regex(/^[0-9]{1,9}$/, "Use a page number of 0 or more.").transform(Number),
});
export const entriesQuery = z.strictObject({ before: requestId.optional() });

// ─── Responses ──────────────────────────────────────────────────────────────
// Money is text with two decimals; a balance below zero means the shop holds the customer's money.

export const customerLookupResponse = z.object({
  customer: z.object({ id: z.uuid(), name: z.string(), balance: z.string(), limitLeft: z.string().nullable() }).nullable(),
});
const listRow = z.object({
  id: z.uuid(),
  name: z.string(),
  phone: z.string(),
  balance: z.string(),
  spend: z.string(),
  visits: z.int(),
  lastVisit: z.string().nullable(),
});
export const customerSearchResponse = z.object({ total: z.int(), items: z.array(listRow) });
export const customerResponse = listRow.extend({
  gstin: z.string(),
  stateCode: z.string(),
  address: z.string(),
  note: z.string(),
  creditLimit: z.string().nullable(),
  version: z.int(),
});
export const owingResponse = z.object({
  total: z.int(),
  owed: z.string(),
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
      // How much can still be reversed; null when nothing can, or the person may not.
      reversible: z.string().nullable(),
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
