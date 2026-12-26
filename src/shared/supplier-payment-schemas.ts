// Bodies and answers of payments to suppliers. The ways, parts and rules are those of an expense.
import { z } from "zod";
import { expensePayment, expenseUndoBody, expenseWay } from "./expense-schemas.ts";
import { positiveMoney, requestId } from "./product-schemas.ts";

// ─── Requests ───────────────────────────────────────────────────────────────

// Paid with a purchase (POST /purchases, `pay`). `anyway`: although it is more than is owed (MORE_THAN_OWED).
export const doorPayment = expensePayment.extend({ amount: positiveMoney, anyway: z.boolean().optional() });
export type DoorPayment = z.infer<typeof doorPayment>;

export const supplierPaymentBody = doorPayment.extend({
  requestKey: requestId,
  // The bills it is for, paid first. Only with suppliers.financial.
  picks: z.array(requestId).max(100).default([]),
  note: z.string().trim().max(200, "Use up to 200 characters for the note.").default(""),
});

export const supplierPaymentUndoBody = expenseUndoBody.omit({ version: true });
export type SupplierPaymentUndoBody = z.infer<typeof supplierPaymentUndoBody>;

// ─── Responses ──────────────────────────────────────────────────────────────

export const supplierPaymentRow = z.object({
  id: z.uuid(),
  number: z.string(),
  paidOn: z.string(),
  amount: z.string(),
  branchName: z.string(),
  opens: z.boolean(), // of a branch the reader may open it in
  undone: z.boolean(),
});

export const supplierPaymentDetail = z.object({
  id: z.uuid(),
  number: z.string(),
  supplierId: z.uuid(),
  supplierName: z.string(),
  branchId: z.uuid(),
  branchName: z.string(),
  paidOn: z.string(),
  amount: z.string(),
  note: z.string(),
  actorName: z.string(),
  at: z.string(),
  parts: z.array(z.object({ way: expenseWay, accountId: z.uuid().nullable(), accountName: z.string().nullable(), amount: z.string() })),
  bills: z.array(z.object({ purchaseId: z.uuid(), number: z.string(), billNo: z.string() })), // picked; only with suppliers.financial
  undone: z.object({ at: z.string(), reason: z.string(), by: z.string() }).nullable(),
});

// After paying and after undoing: `belowZero` as in the cash book's writtenResponse.
export const supplierPaymentAnswer = supplierPaymentDetail.extend({ belowZero: z.boolean() });
