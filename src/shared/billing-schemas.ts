// Bodies and answers of the billing screen and of a bill. Separate from bill-schemas.ts, which schemas.ts imports.
import { z } from "zod";
import { cashBack, billKind, billMethod, discountKind, moneyMethod } from "./bill-schemas.ts";
import { occasion, phoneInput } from "./customer-schemas.ts";
import { GST_STATES } from "./gst-states.ts";
import { date, gstRate, money, positiveMoney, positiveQuantity, requestId } from "./product-schemas.ts";
import { address, gstin, gstStateCode } from "./schemas.ts";

export const MAX_BILL_LINES = 200;

// ─── Requests ───────────────────────────────────────────────────────────────

const discount = z
  .strictObject({ kind: discountKind, value: money })
  .refine((d) => d.kind === "amount" || Number(d.value) <= 100, "A discount can be up to 100 percent.")
  .nullable();
const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);

export const billLineBody = z.strictObject({
  variantId: requestId,
  inPieces: z.boolean(),
  qty: positiveQuantity,
  discount,
  // Only for a product that asks for its price when billing.
  typedPrice: money.optional(),
  // What the form showed. Compared with the present, never charged.
  seen: z.strictObject({ price: money, gstRate }),
});

export const billBody = z.strictObject({
  requestKey: requestId,
  kind: billKind,
  lines: z.array(billLineBody).min(1, "Add at least one item to the bill.").max(MAX_BILL_LINES, `A bill can have up to ${MAX_BILL_LINES} lines.`),
  discount,
  // Without a phone number no customer is made or changed: the bill only carries what is typed.
  customer: z
    .strictObject({
      phone: phoneInput.optional(),
      name: upTo(80, "name").default(""),
      gstin: gstin.default(""),
      // '' means the branch's own state, read on the server. Any other code must be a state in the list.
      placeOfSupply: gstStateCode
        .refine((code) => code === "" || GST_STATES.some(([known]) => known === code), "That state isn't known. Choose the place of supply from the list.")
        .default(""),
      address: address.default(""),
    })
    .nullable(),
  payments: z.strictObject({
    cash: positiveMoney.optional(),
    upi: positiveMoney.optional(),
    card: positiveMoney.optional(),
    udhaar: positiveMoney.optional(),
    credit: positiveMoney.optional(),
  }),
  cashReceived: money.optional(),
  letGo: z.strictObject({ note: upTo(200, "reason") }).optional(),
  // Points to use. Needs loyalty.redeem and a phone number. Fewer are used where the bill comes to less.
  points: z.int().min(1).optional(),
  seenTotal: money,
  // The settings the form worked its figures out with, and the offer it took off (left out or null: none).
  seen: z.strictObject({ pricesIncludeGst: z.boolean(), roundBills: z.boolean(), offer: occasion.nullable().optional() }),
});
export type BillBody = z.infer<typeof billBody>;

export const billingQuery = z.strictObject({
  search: upTo(120, "search").optional(),
  categoryId: requestId.optional(),
  offset: z.string().regex(/^[0-9]{1,9}$/, "Use a page number of 0 or more.").transform(Number),
});
export const scanQuery = z.strictObject({ barcode: upTo(64, "barcode").min(1, "Scan or type a barcode.") });
export const billingLinesBody = z.strictObject({ variantIds: z.array(requestId).max(MAX_BILL_LINES) });

// A body, not a query string: the search text can be a phone number or a name.
export const billSearchBody = z.strictObject({
  search: upTo(120, "search").optional(), // number, name or phone
  from: date.optional(),
  to: date.optional(),
  cancelled: z.boolean().optional(), // left out: both
  udhaar: z.boolean().optional(), // left out: both
  kind: billKind.optional(),
  returned: z.boolean().optional(), // something on the bill came back; left out: both
  staffId: requestId.optional(),
  // All branches of the person, not only the active one: for the customer's page.
  customerId: requestId.optional(),
  before: requestId.optional(), // `next` of the page before
});
export type BillSearchBody = z.infer<typeof billSearchBody>;
export const daySummaryQuery = z.strictObject({ date });
// The seven days to that date, oldest first. `taken` is the day's net cash, UPI and card, signed.
export const weekSummaryResponse = z.object({ days: z.array(z.object({ date: z.string(), taken: z.string() })) });

export const billCancelBody = z.strictObject({
  requestKey: requestId,
  reason: upTo(200, "reason").min(1, "Please give a reason."),
  // What happens to the money paid at the counter.
  money: z.enum(["give_back", "keep"]),
  method: moneyMethod.optional(), // needed only when money is handed back
  cashBack: cashBack.optional(), // needed only for cash, after CASH_QUESTION
  // `giveBack` as the preview showed it. Compared, never paid out.
  seenGiveBack: money,
  // `mustKeep` as the preview showed it; left out means "0.00". Compared too.
  seenMustKeep: money.optional(),
  // Who keeps the credit where the bill has no live customer account and something is kept (a walk-in's exchange).
  customer: z.strictObject({ phone: phoneInput, name: upTo(80, "name").default("") }).optional(),
});
export type BillCancelBody = z.infer<typeof billCancelBody>;

// ─── Responses ──────────────────────────────────────────────────────────────
// Money and quantities are decimal text. Nothing here carries a cost.

export const billingProduct = z.object({
  id: z.uuid(),
  name: z.string(),
  categoryId: z.uuid().nullable(),
  photoVersion: z.string().nullable(),
  optionNames: z.array(z.string()),
  unitName: z.string(),
  pieceUnitName: z.string().nullable(),
  packSize: z.string().nullable(),
  countsStock: z.boolean(),
  asksPrice: z.boolean(),
  gstRate: z.string(),
  hasHsn: z.boolean(),
  variants: z.array(
    z.object({
      id: z.uuid(),
      optionValues: z.array(z.string()),
      price: z.string(),
      // The price of one piece; null when the product has no pieces.
      piecePrice: z.string().nullable(),
      barcode: z.string(),
      // What can be sold in this branch: expired stock is not counted.
      packs: z.string(),
      loose: z.string(),
      expiredOnly: z.boolean(),
    }),
  ),
});
export type BillingProduct = z.infer<typeof billingProduct>;
export const billingProductsResponse = z.object({ total: z.int(), items: z.array(billingProduct) });
export const scanResponse = z.object({ product: billingProduct, variantId: z.uuid() });
export const billingLinesResponse = z.object({ items: z.array(billingProduct) });

const shownDiscount = z.object({ kind: discountKind, value: z.string() }).nullable();

// A return of a bill, as the bill and the return form list it.
export const returnRef = z.object({ id: z.uuid(), number: z.string(), date: z.string(), value: z.string() });

// Everything a receipt, an A4 invoice and the bill page show, from the bill's own copies. Only `tagline` and `footer`
// are the shop's present ones.
export const billDetail = z.object({
  id: z.uuid(),
  branchId: z.uuid(),
  number: z.string(),
  kind: billKind,
  date: z.string(), // the shop's date
  at: z.string(), // ISO time
  staffName: z.string(),
  seller: z.object({
    name: z.string(),
    currency: z.string(),
    branchName: z.string(),
    branchCode: z.string(),
    address: z.string(),
    phone: z.string(),
    gstin: z.string(),
    stateCode: z.string(),
  }),
  tagline: z.string(),
  footer: z.string(),
  // id is null when no customer account is linked.
  customer: z.object({ id: z.uuid().nullable(), name: z.string(), phone: z.string(), gstin: z.string(), address: z.string() }).nullable(),
  placeOfSupply: z.string(), // state code; '' unless a GST invoice
  interstate: z.boolean(),
  pricesIncludeGst: z.boolean(),
  lines: z.array(
    z.object({
      name: z.string(),
      unitName: z.string(),
      inPieces: z.boolean(),
      qty: z.string(),
      price: z.string(),
      hsn: z.string(),
      gstRate: z.string(),
      discount: shownDiscount, // as typed
      amount: z.string(),
      lineDiscount: z.string(),
      billDiscount: z.string(),
      taxable: z.string(),
      cgst: z.string(),
      sgst: z.string(),
      igst: z.string(),
      total: z.string(), // before round off
      returned: z.string(), // how much of qty came back
      swap: z.boolean(), // on an exchange's new bill: the same product back at what was paid for it
    }),
  ),
  billDiscount: shownDiscount, // as typed
  subtotal: z.string(),
  discount: z.string(),
  taxable: z.string(),
  cgst: z.string(),
  sgst: z.string(),
  igst: z.string(),
  roundOff: z.string(), // may be below zero
  total: z.string(),
  short: z.string(), // let go
  shortNote: z.string(),
  payments: z.array(z.object({ method: billMethod, amount: z.string() })),
  cashReceived: z.string().nullable(),
  change: z.string().nullable(),
  udhaar: z.string(), // added by this bill
  // The customer's balance just after this bill; below zero the shop holds their money. null without an account.
  balanceAfter: z.string().nullable(),
  cancelled: z
    .object({ at: z.string(), byName: z.string(), reason: z.string(), returnedMethod: moneyMethod.nullable(), returnedAmount: z.string(), noCash: z.boolean() })
    .nullable(),
  returns: z.array(returnRef),
  // Set on the new bill of an exchange: the return it is the exchange for.
  exchangeOf: z.object({ returnId: z.uuid(), number: z.string() }).nullable(),
  // Left out while loyalty is off, and for a bill without a customer account or from before loyalty. The offer's and the
  // points' amounts are part of `discount` and of the lines' `billDiscount`.
  loyalty: z
    .object({
      offer: z.object({ kind: occasion, amount: z.string() }).nullable(),
      used: z.int(), // points
      value: z.string(), // what they took off
      earned: z.int(),
      balance: z.int(), // the customer's points just after this bill
    })
    .optional(),
});
export type BillDetail = z.infer<typeof billDetail>;

export const billSearchResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      number: z.string(),
      kind: billKind,
      date: z.string(),
      at: z.string(),
      branchId: z.uuid(),
      branchName: z.string(),
      customerName: z.string(),
      customerPhone: z.string(),
      total: z.string(),
      udhaar: z.string(),
      cancelled: z.boolean(),
      staffName: z.string(),
      // The ways it was paid: cash, upi, card, udhaar, credit, exchange, in that order.
      paidBy: z.array(billMethod),
    }),
  ),
  next: z.uuid().nullable(),
  // For the staff filter: who works in the active branch or has made a bill there.
  staff: z.array(z.object({ id: z.uuid(), name: z.string() })),
});

const byWay = z.object({ cash: z.string(), upi: z.string(), card: z.string() });
export const daySummaryResponse = z.object({
  date: z.string(),
  bills: z.int(), // made that day, the cancelled ones included
  cancellations: z.int(), // done that day, of bills of any day
  billPayments: byWay.extend({ udhaar: z.string(), credit: z.string() }), // on the bills made that day
  short: z.string(), // let go on those bills
  udhaarReceived: byWay, // payments against udhaar
  udhaarReversed: byWay, // such payments taken back that day, whenever they were made
  cancelReturns: byWay, // handed back for the cancellations of that day
  cancelWrong: z.string(), // cash of bills cancelled that day as entered wrong: none was handed back
  creditHandedBack: byWay, // held credit handed back without a cancellation
  returnsGiven: byWay, // handed back on the returns and exchanges of that day
  // billPayments + udhaarReceived - udhaarReversed - cancelReturns - cancelWrong - creditHandedBack - returnsGiven; may be below zero
  net: byWay,
  taken: z.string(), // net cash, UPI and card together, signed: the figure of the day's bar
});

export const cancelPreview = z.object({
  number: z.string(),
  total: z.string(),
  paid: z.string(), // at the counter, credit used included
  udhaar: z.string(), // taken off the account
  reversedWriteOff: z.string(),
  overpaid: z.string(), // what had been paid towards this bill's udhaar and nothing else takes
  giveBack: z.string(), // overpaid + paid
  // Of giveBack, what stays as credit even with money "give_back": an exchange's part where the shop gives no money
  // back for returns. "0.00" otherwise. Without a live account the cancel then needs `customer`.
  mustKeep: z.string(),
  keepAllowed: z.boolean(), // false: an exchange's bill in a shop that gives money back and keeps no credit
  // null: no account. "deleted": the money can only be given back.
  account: z.enum(["live", "deleted"]).nullable(),
  // Below zero the shop holds the customer's money. null unless the account is live.
  balance: z.string().nullable(),
  balanceIfGiven: z.string().nullable(),
  balanceIfKept: z.string().nullable(),
  lines: z.array(
    z.object({
      name: z.string(),
      unitName: z.string(),
      inPieces: z.boolean(), // go back as loose pieces
      qty: z.string(),
      counted: z.boolean(), // false: no stock was taken, so nothing goes back
      problem: z.string().nullable(), // why nothing goes back for a counted line
    }),
  ),
  earlierMonth: z.boolean(),
  // Points that go back to the customer (used on the bill) and are taken back (earned). Live accounts only.
  loyalty: z.object({ back: z.int(), taken: z.int() }).optional(),
});
export type CancelPreview = z.infer<typeof cancelPreview>;

export const billCancelResponse = billDetail.extend({
  // The counted lines whose stock did not go back. `line` is the index in `lines`.
  notReturned: z.array(z.object({ line: z.int(), name: z.string(), problem: z.string() })),
});
