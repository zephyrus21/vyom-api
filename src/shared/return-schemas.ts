// Bodies and answers of taking a return, of its slip and of the list of returns.
// Money and quantities are decimal text. Nothing here carries a cost.
import { z } from "zod";
import { billKind, moneyMethod } from "./bill-schemas.ts";
import { billBody, billDetail, billLineBody, MAX_BILL_LINES, returnRef } from "./billing-schemas.ts";
import { occasion, phoneInput } from "./customer-schemas.ts";
import { date, money, positiveQuantity, requestId } from "./product-schemas.ts";

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);

// ─── Requests ───────────────────────────────────────────────────────────────

export const returnBody = z.strictObject({
  requestKey: requestId,
  lines: z
    .array(z.strictObject({ lineNo: z.int().min(1), qty: positiveQuantity, sellable: z.boolean() }))
    .min(1, "Choose what comes back.")
    .max(MAX_BILL_LINES, `A return can have up to ${MAX_BILL_LINES} lines.`)
    .refine((lines) => new Set(lines.map((l) => l.lineNo)).size === lines.length, "A line is on this return twice."),
  // Needed only for a return outside the rules.
  reason: upTo(200, "reason").default(""),
  // What happens to the money left to give. null when nothing is left.
  give: z.enum(["money", "credit"]).nullable(),
  method: moneyMethod.optional(), // needed only for "money"
  // Who keeps the credit, where the bill has no customer account (a walk-in, or a deleted customer).
  customer: z.strictObject({ phone: phoneInput, name: upTo(80, "name").default("") }).optional(),
  // The confirmation: past the time limit, or a product that can't be returned.
  outsideRules: z.boolean(),
  // What the form showed, from returnFigures and settle. Compared, never paid out.
  // `returns`: how many earlier returns of the bill the form showed. Without it, a second return of identical units
  // after a lost answer would pass, and the money be given twice.
  seen: z.strictObject({ value: money, lowered: money, give: money, returns: z.int().min(0) }),
});
export type ReturnBody = z.infer<typeof returnBody>;

// An exchange: what comes back, the new bill, and what happens to money left over. One request key for all of it.
export const exchangeBody = z.strictObject({
  requestKey: requestId,
  back: returnBody.pick({ lines: true, reason: true, outsideRules: true }),
  // As POST /bills takes it, without a request key. `swapOf` (a lineNo of the old bill) asks for the old price.
  bill: billBody.omit({ requestKey: true }).extend({
    lines: z
      .array(billLineBody.extend({ swapOf: z.int().min(1).optional() }))
      .min(1, "Add at least one item to the bill.")
      .max(MAX_BILL_LINES, `A bill can have up to ${MAX_BILL_LINES} lines.`),
  }),
  // The money left to give; who keeps it as credit is the new bill's customer.
  rest: z.strictObject({ give: z.enum(["money", "credit"]).nullable(), method: moneyMethod.optional() }),
  // What the form showed: the return's value, the udhaar it lowers, what pays towards the new bill, what is left to give.
  seen: z.strictObject({ value: money, lowered: money, used: money, give: money, returns: z.int().min(0) }),
});
export type ExchangeBody = z.infer<typeof exchangeBody>;

// A body, not a query string: the search text can be a phone number or a name.
export const returnSearchBody = z.strictObject({
  search: upTo(120, "search").optional(), // return number, bill number, name or phone
  from: date.optional(),
  to: date.optional(),
  before: requestId.optional(), // `next` of the page before
});
export type ReturnSearchBody = z.infer<typeof returnSearchBody>;
export const billNumberQuery = z.strictObject({ number: upTo(40, "bill number").min(1, "Scan or type a bill number.") });

// ─── Responses ──────────────────────────────────────────────────────────────

// All that the return form needs. `lines`, `total`, `short`, `rounded`, `goodsBack` and `valueBack` are what
// returnFigures takes; `standing` is what settle takes (both in returns.ts).
export const returnState = z.object({
  billId: z.uuid(),
  number: z.string(),
  kind: billKind,
  date: z.string(), // of the bill, the shop's date
  // Of the live account, as it is now; otherwise the bill's copy.
  customerName: z.string(),
  customerPhone: z.string(),
  // Of the bill. An exchange's new bill takes these over where the form leaves them empty.
  customerGstin: z.string(),
  customerAddress: z.string(),
  placeOfSupply: z.string(),
  // The bill's customer account. null: a walk-in. "deleted": credit needs a typed number.
  account: z.enum(["live", "deleted"]).nullable(),
  lines: z.array(
    z.object({
      lineNo: z.int(),
      productId: z.uuid(),
      variantId: z.uuid(),
      // A swap is: the same product, in pieces or not as this line, whose present price (of what is sold) is this.
      // null: nothing is a swap for this line (option gone, typed price, unit, packs or GST settings changed).
      swapPrice: z.string().nullable(),
      name: z.string(),
      unitName: z.string(),
      inPieces: z.boolean(),
      price: z.string(),
      sold: z.string(),
      back: z.string(), // came back before
      left: z.string(),
      whole: z.boolean(), // the quantity can't be split
      // The line as sold.
      figures: z.object({
        amount: z.string(),
        lineDiscount: z.string(),
        billDiscount: z.string(),
        taxable: z.string(),
        cgst: z.string(),
        sgst: z.string(),
        igst: z.string(),
        total: z.string(),
      }),
      returnable: z.boolean(), // false: "Can't be returned", as the product is marked today
      counted: z.boolean(), // false: no stock was taken, so there is nothing to choose
      problem: z.string().nullable(), // why nothing goes back into stock for a counted line
      passedDate: z.string().nullable(), // goods coming back are of a date that has passed
    }),
  ),
  total: z.string(),
  short: z.string(),
  rounded: z.boolean(),
  goodsBack: z.string(),
  valueBack: z.string(),
  ways: z.object({ money: z.boolean(), exchange: z.boolean(), credit: z.boolean() }),
  lastDay: z.string().nullable(), // null: no time limit
  late: z.boolean(),
  lateForGst: z.boolean(), // the invoice is too old for its tax to be lowered
  standing: z.object({ open: z.string(), accountPaid: z.string(), counterPaid: z.string(), otherOpen: z.string() }),
  returns: z.array(returnRef), // earlier ones of this bill
  // Only with a live account. `used`, `earned`, `earnPoints`, `earnPer`, `paid` and `carried` (by line of `lines`) are
  // the bill's own, and with `lines` what returnPoints (loyalty.ts) takes. `offer`: due today. `offerIfAllBack`: due for
  // an exchange's new bill when every line of `offerLines` comes back whole and none of them is swapped.
  loyalty: z
    .object({
      points: z.int(),
      used: z.int(),
      earned: z.int(),
      earnPoints: z.int(),
      earnPer: z.string(),
      paid: z.string(),
      carried: z.array(z.object({ used: z.int(), earned: z.int() }).nullable()),
      offer: occasion.nullable(),
      offerIfAllBack: occasion.nullable(),
      offerLines: z.array(z.int()),
    })
    .optional(),
});
export type ReturnState = z.infer<typeof returnState>;

// The return slip, from stored copies. Only `tagline` and `footer` are the shop's present ones.
export const returnDetail = z.object({
  id: z.uuid(),
  branchId: z.uuid(),
  number: z.string(),
  kind: billKind, // the bill's: "gst" and "supply" are titled "Credit note"
  date: z.string(),
  at: z.string(),
  staffName: z.string(),
  billId: z.uuid(),
  billNumber: z.string(),
  billDate: z.string(),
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
  // The bill's stored copy: who the credit note is for.
  customer: z.object({ id: z.uuid().nullable(), name: z.string(), phone: z.string(), gstin: z.string(), address: z.string() }).nullable(),
  // Whose account keeps the credit, where that is a number typed at the return and not the bill's account.
  keptBy: z.object({ name: z.string(), phone: z.string() }).nullable(),
  placeOfSupply: z.string(),
  interstate: z.boolean(),
  pricesIncludeGst: z.boolean(),
  lines: z.array(
    z.object({
      lineNo: z.int(), // of the bill
      name: z.string(),
      unitName: z.string(),
      inPieces: z.boolean(),
      qty: z.string(),
      price: z.string(),
      hsn: z.string(),
      gstRate: z.string(),
      taxable: z.string(),
      cgst: z.string(),
      sgst: z.string(),
      igst: z.string(),
      total: z.string(), // before round off
      sellable: z.boolean(),
      stockProblem: z.string().nullable(), // why nothing was put back into stock
    }),
  ),
  goods: z.string(),
  roundOff: z.string(), // may be below zero
  value: z.string(),
  taxable: z.string(),
  cgst: z.string(),
  sgst: z.string(),
  igst: z.string(),
  // Where the value went. The six add up to it.
  lowered: z.string(),
  exchanged: z.string(),
  given: z.string(),
  givenMethod: moneyMethod.nullable(),
  kept: z.string(),
  covered: z.string(), // paid off other udhaar
  lost: z.string(), // had been written off or let go
  balanceAfter: z.string().nullable(), // of the customer; below zero the shop holds their money
  everything: z.boolean(),
  reason: z.string(),
  outsideRules: z.boolean(),
  lateForGst: z.boolean(),
  exchangeBill: z.object({ id: z.uuid(), number: z.string() }).nullable(),
  // `back`: used points given back. `taken`: earned points taken back. `balance`: the customer's points just after.
  loyalty: z.object({ back: z.int(), taken: z.int(), balance: z.int() }).optional(),
});
export type ReturnDetail = z.infer<typeof returnDetail>;

export const returnSearchResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      number: z.string(),
      kind: billKind,
      date: z.string(),
      at: z.string(),
      billId: z.uuid(),
      billNumber: z.string(),
      customerName: z.string(),
      customerPhone: z.string(),
      value: z.string(),
      given: z.string(),
      staffName: z.string(),
    }),
  ),
  next: z.uuid().nullable(),
});
export const billNumberResponse = z.object({ id: z.uuid() });

export const exchangeAnswer = z.object({ return: returnDetail, bill: billDetail });
export type ExchangeAnswer = z.infer<typeof exchangeAnswer>;
