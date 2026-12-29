import { z } from "zod";
import { assetCreateBody } from "./asset-schemas.ts";
import { cashBack } from "./bill-schemas.ts";
import { expensePayment, expenseWay } from "./expense-schemas.ts";
import { doorPayment, supplierPaymentRow } from "./supplier-payment-schemas.ts";
import { date, gstRate, money, positiveQuantity, requestId } from "./product-schemas.ts";

export const MAX_PURCHASE_LINES = 100;
export const MAX_PURCHASE_PHOTOS = 3;

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);

// ─── Requests ───────────────────────────────────────────────────────────────

export const purchaseKind = z.enum(["purchase", "made"]);
export const billState = z.enum(["has", "later", "none"]);
// What a saved purchase can be: one of assets is entered and changed from Assets.
const savedKind = z.enum(["purchase", "made", "assets"]);

export const purchaseLineBody = z.strictObject({
  variantId: requestId,
  qty: positiveQuantity, // in packs or units, or in pieces
  inPieces: z.boolean().default(false),
  price: money.nullable().optional(), // of one of what qty counts; missing: not known yet
  gstRate: gstRate.optional(), // left out: the product's
  expiryDate: date.nullable().optional(),
});

const form = z.strictObject({
  requestKey: requestId,
  kind: purchaseKind,
  supplierId: requestId.optional(),
  billNo: upTo(40, "bill number").default(""),
  billState: billState.optional(),
  billDate: date, // of goods made here: their day
  dueDate: date.nullable().optional(), // left out: the supplier's days to pay
  pricesWithGst: z.boolean().default(false),
  discount: money.nullable().optional(),
  charges: money.nullable().optional(),
  typedTotal: money.nullable().optional(), // what their bill says
  typedAnyway: z.boolean().optional(), // although it is more than a rupee off
  sameBillAnyway: z.boolean().optional(), // although the bill number is already entered
  lines: z.array(purchaseLineBody).min(1, "Add at least one product.").max(MAX_PURCHASE_LINES, "One purchase can have up to 100 lines."),
  note: upTo(200, "note").default(""),
});

// What the supplier parts of the form must say, for each kind.
function formRules(
  b: {
    kind: "purchase" | "made";
    supplierId?: string;
    billNo: string;
    billState?: "has" | "later" | "none";
    dueDate?: string | null;
    discount?: string | null;
    charges?: string | null;
    typedTotal?: string | null;
    pay?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (b.kind === "made") {
      const sent = (["supplierId", "billState", "dueDate", "discount", "charges", "typedTotal", "pay"] as const).find((k) => b[k] != null);
      if (sent || b.billNo !== "") issue(sent ?? "billNo", "Goods made here have no supplier, bill, charges or payment.");
      return;
    }
    if (!b.supplierId) issue("supplierId", "Choose the supplier.");
    if (!b.billState) issue("billState", "Say whether there is a bill.");
    else if (b.billState === "has" && b.billNo === "") issue("billNo", "Enter the bill number, or tick that it comes later.");
    else if (b.billState !== "has" && b.billNo !== "") issue("billNo", "Leave the bill number empty, or untick the box.");
}

export const purchaseBody = form
  .extend({ pay: doorPayment.optional() }) // paid at the door; needs purchases.pay
  .superRefine(formRules);
export type PurchaseBody = z.infer<typeof purchaseBody>;

// The whole form of a saved purchase. A line keeps its `lineNo`; one without is new, and one left out is removed.
export const purchaseChangeBody = form
  .extend({
    version: z.int(),
    lines: z
      .array(purchaseLineBody.extend({ lineNo: z.int().positive().optional() }))
      .min(1, "Add at least one product.")
      .max(MAX_PURCHASE_LINES, "One purchase can have up to 100 lines."),
  })
  .superRefine(formRules);
export type PurchaseChangeBody = z.infer<typeof purchaseChangeBody>;

export const purchaseCancelBody = z.strictObject({
  requestKey: requestId,
  version: z.int(),
  reason: upTo(200, "reason").min(1, "Say why it is cancelled."),
});
export type PurchaseCancelBody = z.infer<typeof purchaseCancelBody>;

// ─── Assets bought ──────────────────────────────────────────────────────────

// One line: what a new asset says, the price of one with GST, and how many alike.
const assetLine = assetCreateBody.omit({ requestKey: true, branchId: true, boughtOn: true }).extend({ price: money, gstRate });
const bill = { billNo: upTo(40, "bill number").default(""), billState, billDate: date, dueDate: date.nullable().optional(), sameBillAnyway: z.boolean().optional() };

export const assetBuyBody = z
  .strictObject({
    requestKey: requestId,
    supplierId: requestId.optional(),
    newSupplier: z.strictObject({ name: upTo(80, "name").min(1, "Enter the supplier's name.") }).optional(), // needs suppliers.create
    ...bill,
    assets: z.array(assetLine).min(1, "Add at least one asset.").max(50, "One purchase can have up to 50 lines."),
    pay: doorPayment.optional(), // needs purchases.pay
  })
  .superRefine((b, ctx) => {
    if (b.supplierId && b.newSupplier) ctx.addIssue({ code: "custom", path: ["newSupplier"], message: "Choose the supplier or name a new one, not both." });
    formRules({ kind: "purchase", supplierId: b.supplierId ?? b.newSupplier?.name, billNo: b.billNo, billState: b.billState }, ctx);
  });
export type AssetBuyBody = z.infer<typeof assetBuyBody>;

// Every line of the purchase: its price and GST. Assets are neither added nor taken off.
export const assetPurchaseBody = z
  .strictObject({ requestKey: requestId, version: z.int(), ...bill, lines: z.array(z.strictObject({ lineNo: z.int().positive(), price: money, gstRate })).min(1).max(50) })
  .superRefine((b, ctx) => formRules({ kind: "purchase", supplierId: "kept", billNo: b.billNo, billState: b.billState }, ctx));
export type AssetPurchaseBody = z.infer<typeof assetPurchaseBody>;

export const assetBought = z.object({
  purchaseId: z.uuid(),
  number: z.string(),
  assets: z.array(z.object({ id: z.uuid(), no: z.int() })),
  serialUsedBy: z.object({ no: z.int(), name: z.string().optional() }).optional(), // the name only with assets.view
  belowZero: z.boolean().optional(),
});

export const purchaseStateFilter = z.enum(["prices_missing", "bill_missing", "unpaid", "overdue", "cancelled", "still_to_come"]);
export const purchaseSearchBody = z.strictObject({
  from: date.optional(),
  to: date.optional(),
  supplierId: requestId.optional(),
  state: purchaseStateFilter.optional(), // unpaid includes overdue
  show: z.enum(["goods", "assets", "all"]).optional(), // left out: all
  search: upTo(120, "search").optional(),
  before: requestId.optional(), // the last row of the page before
});
export type PurchaseSearchBody = z.infer<typeof purchaseSearchBody>;
export const purchaseFormQuery = z.strictObject({ supplierId: requestId });
export const productDeliveriesQuery = z.strictObject({ before: requestId.optional() });

// ─── Returning goods to the supplier ────────────────────────────────────────

export const returnSettle = z.enum(["less", "money", "replacement"]);
export type ReturnSettle = z.infer<typeof returnSettle>;

const goodsLine = z.strictObject({
  lineNo: z.int().positive(), // of the purchase
  qty: positiveQuantity, // in packs or units, or in pieces
  inPieces: z.boolean().default(false),
  expiryDate: date.nullable().optional(), // going back: take only goods of this date
});
const goodsLines = z.array(goodsLine).min(1, "Choose at least one product.").max(MAX_PURCHASE_LINES, "Too many lines.");

// `valueOff`: what the supplier doesn't give. `money`: how it came back, for settle "money"; its parts add up to the value less valueOff.
export const supplierReturnBody = z.strictObject({
  requestKey: requestId,
  lines: goodsLines,
  reason: upTo(200, "reason").min(1, "Say why they go back."),
  settle: returnSettle,
  valueOff: money.nullable().optional(),
  note: upTo(200, "note").default(""),
  money: expensePayment.optional(),
});
export type SupplierReturnBody = z.infer<typeof supplierReturnBody>;

// A replacement that came.
export const returnArrivedBody = z.strictObject({ requestKey: requestId, lines: goodsLines });
export type ReturnArrivedBody = z.infer<typeof returnArrivedBody>;

// All that is still to come will not come.
export const returnGivenUpBody = z.strictObject({
  requestKey: requestId,
  settle: z.enum(["less", "money"]),
  valueOff: money.nullable().optional(),
  money: expensePayment.optional(),
});
export type ReturnGivenUpBody = z.infer<typeof returnGivenUpBody>;

export const returnUndoBody = z.strictObject({ requestKey: requestId, reason: upTo(200, "reason").min(1, "Say why."), cashBack: cashBack.optional() });
export type ReturnUndoBody = z.infer<typeof returnUndoBody>;

// ─── Responses ──────────────────────────────────────────────────────────────
// Money is text with two decimals. `amounts`, prices and costs are left out without items.cost; `money` (what is owed)
// without suppliers.financial.

const billStanding = z.enum(["paid", "unpaid", "overdue"]);
const flags = { cancelled: z.boolean(), pricesMissing: z.boolean(), billMissing: z.boolean(), stillToCome: z.boolean() };
const purchaseMoney = z.object({ owed: z.string(), left: z.string(), dueDate: z.string().nullable(), state: billStanding });

export const purchaseLineOut = z.object({
  lineNo: z.int(),
  variantId: z.uuid(),
  productId: z.uuid(),
  name: z.string(),
  qty: z.string(),
  inPieces: z.boolean(),
  unitName: z.string(), // of qty
  pieceName: z.string().nullable(),
  packSize: z.string().nullable(), // then onHand, gone and settled count pieces
  gstRate: z.string(),
  expiryDate: z.string().nullable(),
  onHand: z.string(), // left of it; a replacement's goods are not in it
  replacementOnHand: z.string().optional(), // left of what came as replacement, in the units of onHand
  toCome: z.string().optional(), // of a replacement, still to come, in the units of onHand
  gone: z.string(), // sold, lost or returned
  settled: z.string(), // sales that had waited for it
  price: z.string().nullable().optional(), // null: missing
  net: z.string().optional(),
  gst: z.string().optional(),
  total: z.string().optional(),
  value: z.string().nullable().optional(), // the cost of the line
});

const returnGoods = z.object({ lineNo: z.int(), qty: z.string(), inPieces: z.boolean(), arrived: z.string(), givenUp: z.string(), value: z.string().optional() });
const returnSummary = z.object({
  id: z.uuid(),
  number: z.string(),
  onDate: z.string(),
  branchName: z.string(),
  settle: returnSettle,
  value: z.string().optional(),
  less: z.string().optional(), // what came off the debt, or was due as money back; only with items.cost
  undone: z.boolean(),
  undoneReason: z.string(), // '' while not undone
  // What Undo would take back now: the whole return, or only “It won't come”. Left out: nothing.
  undoes: z.enum(['return', 'wontCome']).optional(),
  lines: z.array(returnGoods), // qty, arrived and givenUp in packs or units, or in pieces where inPieces
});

export const purchaseDetail = z.object({
  id: z.uuid(),
  number: z.string(),
  kind: savedKind,
  branchId: z.uuid(),
  branchName: z.string(),
  supplierId: z.uuid().nullable(),
  supplierName: z.string(),
  somePriced: z.boolean(), // then only someone with items.cost can change it
  billNo: z.string(),
  billState,
  billDate: z.string(),
  pricesWithGst: z.boolean(),
  costWithGst: z.boolean(),
  note: z.string(),
  reason: z.string(), // of a cancellation
  actorName: z.string(),
  at: z.string(),
  version: z.int(),
  ...flags,
  amounts: z
    .object({
      discount: z.string(),
      charges: z.string(),
      typedTotal: z.string().nullable(),
      net: z.string(), // goods after the discount, without GST
      gst: z.string(),
      sum: z.string(), // goods with GST, and charges
      rounding: z.string(), // signed: total less sum
      total: z.string(), // what their bill says, else sum
      final: z.boolean(), // false while a price is missing
    })
    .optional(),
  money: purchaseMoney.optional(),
  lines: z.array(purchaseLineOut), // of goods; none for assets
  // Only for assets. Without assets.view the name is "Assets" and no asset is named.
  assetLines: z
    .array(
      z.object({
        lineNo: z.int(),
        name: z.string(),
        howMany: z.int(),
        gstRate: z.string(),
        assets: z.array(z.object({ id: z.uuid(), no: z.int() })),
        price: z.string().optional(), // of one, with GST
        net: z.string().optional(),
        gst: z.string().optional(),
        total: z.string().optional(),
      }),
    )
    .optional(),
  photos: z.array(z.object({ no: z.int(), version: z.string() })),
  // The payments picked for it: all of them with suppliers.financial, else only the one made with this request.
  payments: z.array(supplierPaymentRow),
  // Newest last. `value`: what the goods were worth, only with items.cost and left out while a price is missing.
  returns: z.array(returnSummary),
  history: z.array(
    z.object({
      at: z.string(),
      actorName: z.string(),
      what: z.array(z.object({ line: z.int().optional(), name: z.string().optional(), field: z.string(), old: z.unknown().optional(), new: z.unknown().optional() })),
    }),
  ),
});

// The answer of POST /purchases: `belowZero` when it was paid at the door, as after any payment.
export const purchaseSaved = purchaseDetail.extend({ belowZero: z.boolean().optional() });

// What a change or a cancel did besides: per line, what was already sold and now costs otherwise, and the sales that
// wait for stock again. `qty` is in pieces where the product has packs; `count` is the number of lines.
const soldLines = z.object({ count: z.int(), lines: z.array(z.object({ lineNo: z.int(), name: z.string(), qty: z.string(), unitName: z.string() })) });
export const purchaseChanged = z.object({ purchase: purchaseDetail, updatedSales: soldLines, waitingAgain: soldLines });

export const purchaseSearchResponse = z.object({
  rows: z.array(
    z.object({
      id: z.uuid(),
      number: z.string(),
      kind: savedKind,
      supplierId: z.uuid().nullable(),
      supplierName: z.string(),
      billNo: z.string(),
      billState,
      billDate: z.string(),
      ...flags,
      total: z.string().optional(),
      money: purchaseMoney.optional(),
    }),
  ),
  more: z.boolean(),
  total: z.string().optional(), // of every purchase found, without the cancelled ones
});

export const unpricedResponse = z.object({ count: z.int() });

// Products bought from a supplier, newest first, each with its last price.
export const boughtProducts = z.array(
  z.object({
    variantId: z.uuid(),
    productId: z.uuid(),
    name: z.string(),
    inPieces: z.boolean(), // what the price is for
    unitName: z.string(),
    on: z.string(),
    price: z.string().nullable().optional(),
  }),
);
export const purchaseFormResponse = z.object({ pricesWithGst: z.boolean(), products: boughtProducts });

export const productDeliveriesResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      day: z.string(),
      kind: z.enum(["purchase", "made", "in", "opening", "before", "back", "replacement"]),
      variantId: z.uuid(),
      name: z.string(),
      supplierName: z.string().optional(), // only with suppliers.view
      purchaseId: z.uuid().nullable(),
      number: z.string(),
      qty: z.string(), // in pieces where packSize is set, as left
      left: z.string(),
      unitName: z.string(),
      pieceName: z.string().nullable(),
      packSize: z.string().nullable(),
      expiryDates: z.array(z.string()),
      cost: z.string().nullable().optional(), // of one pack or unit; null: not known yet
    }),
  ),
  more: z.boolean(),
});

// A return as it is now. Values only with items.cost.
export const supplierReturnDetail = returnSummary.extend({
  purchaseId: z.uuid(),
  purchaseNumber: z.string(),
  billNo: z.string(),
  supplierId: z.uuid(),
  supplierName: z.string(),
  branchId: z.uuid(),
  reason: z.string(),
  note: z.string(),
  actorName: z.string(),
  at: z.string(),
  valueOff: z.string().optional(),
  moneyBack: z.array(z.object({ date: z.string(), way: expenseWay, accountName: z.string().nullable(), amount: z.string() })).optional(),
  lines: z.array(
    returnGoods.extend({
      variantId: z.uuid(),
      name: z.string(),
      unitName: z.string(), // of qty
      toCome: z.string(), // still to come, in the unit of qty
    }),
  ),
});
export type SupplierReturnDetail = z.infer<typeof supplierReturnDetail>;

export const supplierReturnAnswer = z.object({ return: supplierReturnDetail, purchase: purchaseDetail });
export const supplierReturnSaved = supplierReturnAnswer.extend({ belowZero: z.boolean().optional() });
