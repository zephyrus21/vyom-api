import { z } from "zod";
import { phoneInput } from "./customer-schemas.ts";
import { date, money, positiveMoney, requestId } from "./product-schemas.ts";
import { boughtProducts } from "./purchase-schemas.ts";
import { supplierPaymentRow } from "./supplier-payment-schemas.ts";
import { address, gstin, gstStateCode } from "./schemas.ts";
import type { SupplierEntryKind } from "./purchases.ts";

export const supplierEntryKind = z.enum([
  "opening",
  "purchase",
  "payment",
  "payment_undone",
  "return",
  "money_back",
  "return_undone",
  "money_back_undone",
] as const satisfies readonly SupplierEntryKind[]);

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);

// ─── Requests ───────────────────────────────────────────────────────────────

const details = {
  name: upTo(80, "name").min(1, "Enter the supplier's name."),
  contact: upTo(80, "contact person"),
  phone: z.union([z.literal(""), phoneInput], "Enter a 10-digit phone number, or leave it empty."),
  email: z.union([z.literal(""), z.email().max(120)], "Enter an email address, or leave it empty."),
  address,
  stateCode: gstStateCode,
  gstin,
  daysToPay: z.int().min(0).max(3650).nullable(),
  note: upTo(200, "note"),
};
// What was owed before Vyom, typed with a new supplier.
export const supplierOpeningBody = z.strictObject({ amount: positiveMoney, date });
// Typed later, or corrected. `seen`: the amount the person saw, null if none was typed. A correction may be 0.
export const supplierOpeningPutBody = z.strictObject({ amount: money, date, seen: money.nullable().default(null) });
// `anyway`: save although another supplier has this name, phone or GSTIN.
export const supplierCreateBody = z.strictObject({
  requestKey: requestId,
  ...z.object(details).partial().shape,
  name: details.name,
  opening: supplierOpeningBody.optional(),
  anyway: z.boolean().optional(),
});
export const supplierPatchBody = z.strictObject({ version: z.int().min(1), ...z.object(details).partial().shape, anyway: z.boolean().optional() });
// Owed and overdue order need suppliers.financial.
export const supplierListQuery = z.strictObject({
  search: upTo(120, "search").optional(),
  archived: z.enum(["true", "false"]).optional(),
  sort: z.enum(["name", "owed", "overdue"]).default("name"),
  offset: z.string().regex(/^[0-9]{1,9}$/, "Use a page number of 0 or more.").default("0").transform(Number),
});
export const supplierEntriesQuery = z.strictObject({ before: requestId.optional() });

// ─── Responses ──────────────────────────────────────────────────────────────
// Money is text with two decimals. A balance above zero is owed to the supplier, below zero they owe the shop.
// `money` is left out without suppliers.financial. `final`: false while a purchase still misses a price.

export const supplierListResponse = z.object({
  total: z.int(),
  items: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      contact: z.string(),
      phone: z.string(),
      archived: z.boolean(),
      money: z.object({ balance: z.string(), overdue: z.string(), final: z.boolean() }).optional(),
    }),
  ),
});
export const supplierBill = z.object({
  purchaseId: z.union([z.uuid(), z.literal("opening")]),
  number: z.string(),
  billNo: z.string(),
  branchName: z.string(),
  opens: z.boolean(), // the reader may open the purchase
  billDate: z.string(),
  dueDate: z.string().nullable(),
  amount: z.string(),
  left: z.string(),
  state: z.enum(["paid", "unpaid", "overdue"]),
  final: z.boolean(),
});
export const supplierResponse = z.object({
  id: z.uuid(),
  name: z.string(),
  contact: z.string(),
  phone: z.string(),
  email: z.string(),
  address: z.string(),
  stateCode: z.string(),
  gstin: z.string(),
  daysToPay: z.int().nullable(),
  note: z.string(),
  archived: z.boolean(),
  version: z.int(),
  products: boughtProducts, // bought from them before, newest first
  // Replacements they still owe, oldest first; left out when there are none.
  toCome: z
    .array(z.object({ purchaseId: z.uuid(), number: z.string(), returnId: z.uuid(), lineNo: z.int(), name: z.string(), qty: z.string(), unitName: z.string(), opens: z.boolean() }))
    .optional(),
  money: z
    .object({
      balance: z.string(),
      overdue: z.string(),
      advance: z.string(),
      final: z.boolean(),
      opening: z.object({ amount: z.string(), date: z.string() }).nullable(),
      bills: z.array(supplierBill), // newest first
      payments: z.array(supplierPaymentRow), // newest first
    })
    .optional(),
});
export const supplierEntriesResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      kind: supplierEntryKind,
      amount: z.string(), // signed: + is owed
      balance: z.string(), // just after the entry
      on: z.string(),
      at: z.string(),
      branchName: z.string(),
      number: z.string(), // of the purchase, payment or return; empty for the opening amount
      purchaseId: z.uuid().nullable(),
      opens: z.boolean(),
      note: z.string(),
      actorName: z.string(),
    }),
  ),
  next: z.uuid().nullable(),
});
