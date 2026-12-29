import { z } from "zod";
import { formatMoney, formatQty, parseMoney, parseQty } from "./decimal.ts";

// Money is numeric(12,2) and quantities numeric(12,3): 12 digits either way, so one limit serves both.
const MAX_AMOUNT = 999_999_999_999n;

const text = (max: number, what: string) =>
  z.string().trim().min(1, `Please enter a ${what}.`).max(max, `Use up to ${max} characters for the ${what}.`);
const memo = (what: string) => z.string().trim().max(200, `Use up to 200 characters for the ${what}.`);

/** Decimal text in, normalised decimal text out ('0002.500' -> '2.5', '1999' -> '1999.00'). */
function amount(
  parse: (text: string) => bigint,
  format: (value: bigint) => string,
  min: bigint,
  message: string,
  max: bigint = MAX_AMOUNT,
) {
  return z.string().trim().transform((input, ctx) => {
    try {
      const value = parse(input);
      if (value >= min && value <= max) return format(value);
    } catch {
      // Not a plain decimal: reported below with the same message as an out-of-range value.
    }
    ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  });
}

const QTY_MSG = "Enter a quantity such as 2 or 2.5, with up to 3 decimal places.";
const quantity = amount(parseQty, formatQty, 0n, QTY_MSG);
export const positiveQuantity = amount(parseQty, formatQty, 1n, "Enter a quantity above zero, such as 2 or 2.5.");
const packSize = amount(parseQty, formatQty, 1_001n, "A pack must hold more than 1, up to 1000000, such as 100 pcs.", 1_000_000_000n);
const level = amount(parseQty, formatQty, 0n, "Enter a level such as 5 or 2.5, up to 999999.", 999_999_000n);
// Loss and stock values multiply two columns, so they can pass one column's limit. No upper bound.
const moneyText = z.string().regex(/^[0-9]+\.[0-9]{2}$/, "Enter an amount such as 1999.00.");
export const money = amount(parseMoney, formatMoney, 0n, "Enter an amount such as 1999 or 1999.50, with up to 2 decimal places.");
// Money that changes hands, or is owed: never zero.
export const positiveMoney = amount(parseMoney, formatMoney, 1n, "Enter an amount above zero, such as 500 or 499.50.");
export const gstRate = z.string().trim().transform((input, ctx) => {
  try {
    const value = parseMoney(input);
    if (value >= 0n && value <= 4_000n) return formatMoney(value);
  } catch {
    // Reported below.
  }
  ctx.addIssue({ code: "custom", message: "GST must be from 0 to 40, with up to 2 decimal places." });
  return z.NEVER;
});

const isRealDate = (s: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s.startsWith("0000")) return false; // PostgreSQL has no year 0
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};
export const date = z.string().trim().refine(isRealDate, "Enter a date as YYYY-MM-DD, such as 2027-04-01.");

// Request ids are lowercased here, once, so a lookup by database id matches whatever case the client sent.
// Responses keep z.uuid(): a transform in a response throws in z.safeEncode.
export const requestId = z.uuid().transform((id) => id.toLowerCase());

export const hsn = z.string().trim().regex(/^(?:[0-9]{4,8})?$/, "HSN is 4 to 8 digits, or leave it empty.");

// Adding a missing code: it cannot be emptied this way.
export const hsnBody = z.strictObject({ hsn: hsn.refine((s) => s !== "", "Enter the HSN code, 4 to 8 digits.") });

// ─── Lists: categories, units, stock-out reasons ───────────────────────────

export const listKind = z.enum(["categories", "units", "reasons", "asset-categories"]);
export type ListKind = z.infer<typeof listKind>;

export const categoryBody = z.strictObject({ name: text(60, "category name") });
export const unitBody = z.strictObject({ name: text(20, "unit name"), allowsDecimals: z.boolean() });
// A reason is a loss, used in the shop (isUse), or not counted. isUse left out: as stored; a new reason is not a use.
export const reasonBody = z
  .strictObject({ name: text(60, "reason name"), isLoss: z.boolean(), isUse: z.boolean().optional() })
  .refine((r) => !(r.isLoss && r.isUse), "A reason is a loss or used in the shop, not both.");
export const orderBody = z.strictObject({
  ids: z.array(requestId).refine((ids) => new Set(ids).size === ids.length, "Each item can appear only once."),
});

export const listsResponse = z.object({
  categories: z.array(z.object({ id: z.uuid(), name: z.string(), productCount: z.int().min(0) })),
  units: z.array(z.object({ id: z.uuid(), name: z.string(), allowsDecimals: z.boolean(), productCount: z.int().min(0) })),
  reasons: z.array(z.object({ id: z.uuid(), name: z.string(), isLoss: z.boolean(), isUse: z.boolean() })),
  assetCategories: z.array(z.object({ id: z.uuid(), name: z.string(), assetCount: z.int().min(0) })),
});

// ─── Shop settings ─────────────────────────────────────────────────────────

const settingsFields = z.strictObject({
  usesOptions: z.boolean(),
  usesExpiry: z.boolean(),
  usesPacks: z.boolean(),
  pricesIncludeGst: z.boolean(),
  lowStockLevel: level,
  expiringSoonDays: z.int().min(0, "Use 0 to 365 days.").max(365, "Use 0 to 365 days."),
  sellWithoutStock: z.boolean().optional(),
  showTiles: z.boolean().optional(),
  roundBills: z.boolean().optional(),
  receiptFooter: z.string().trim().max(200, "Use up to 200 characters for the receipt footer.").optional(),
  returnMoney: z.boolean().optional(),
  returnExchange: z.boolean().optional(),
  returnCredit: z.boolean().optional(),
  // null: no time limit.
  returnDays: z.int().min(1, "Use 1 to 365 days.").max(365, "Use 1 to 365 days.").nullable().optional(),
  // Loyalty. These six need loyalty.settings, all the others store.settings.
  loyaltyEnabled: z.boolean().optional(),
  // `earnPoints` for every full `earnPer` of a bill's total.
  earnPoints: z.int().min(0, "Use 0 to 1,000 points.").max(1000, "Use 0 to 1,000 points.").optional(),
  earnPer: money.refine((v) => Number(v) >= 1, "Enter an amount of 1 or more.").optional(),
  pointsPerRupee: z.int().min(1, "Use 1 to 1,000 points.").max(1000, "Use 1 to 1,000 points.").optional(),
  minPoints: z.int().min(0, "Use 0 to 1,000,000 points.").max(1_000_000, "Use 0 to 1,000,000 points.").optional(),
  // The birthday and anniversary offer; a percent or a cap of 0 switches it off.
  offerPercent: money.refine((v) => Number(v) <= 100, "A percentage can be up to 100.").optional(),
  offerCap: money.optional(),
  // Whether staff with a login see their own attendance and pay.
  staffSeeOwn: z.boolean().optional(),
});
// Any of these, at least one: each settings card sends its own. Left out: the stored value stays.
export const settingsBody = settingsFields.partial().refine((body) => Object.keys(body).length > 0, "Nothing to save.");
// Responses are built from plain types: a transform in a response throws in z.safeEncode.
export const settingsResponse = z.object({
  usesOptions: z.boolean(),
  usesExpiry: z.boolean(),
  usesPacks: z.boolean(),
  pricesIncludeGst: z.boolean(),
  lowStockLevel: z.string(),
  expiringSoonDays: z.int().min(0),
  sellWithoutStock: z.boolean(),
  showTiles: z.boolean(),
  roundBills: z.boolean(),
  receiptFooter: z.string(),
  returnMoney: z.boolean(),
  returnExchange: z.boolean(),
  returnCredit: z.boolean(),
  returnDays: z.int().nullable(),
  staffSeeOwn: z.boolean(),
  // Always sent. The six after it only while loyalty is on, or to someone with loyalty.settings.
  loyaltyEnabled: z.boolean().optional(),
  earnPoints: z.int().optional(),
  earnPer: z.string().optional(),
  pointsPerRupee: z.int().optional(),
  minPoints: z.int().optional(),
  offerPercent: z.string().optional(),
  offerCap: z.string().optional(),
});

// ─── Products ──────────────────────────────────────────────────────────────

export const variantInput = z.strictObject({
  id: requestId.optional(),
  optionValues: z.array(text(40, "option value")),
  price: money,
  costPrice: money.nullable().optional(),
  piecePrice: money.nullable(),
  barcode: z.string().trim().max(64, "Barcodes can be up to 64 characters."),
  openingQty: quantity.optional(),
  openingExpiry: date.nullable().optional(),
});

const productShape = z.strictObject({
  name: text(120, "product name"),
  categoryId: requestId.nullable(),
  unitId: requestId,
  hsn,
  gstRate,
  tracksExpiry: z.boolean(),
  // Left out: counted and priced as stored; a new product is counted and its price is fixed.
  countsStock: z.boolean().optional(),
  asksPrice: z.boolean().optional(),
  // Left out: as stored; a new product can be returned.
  returnable: z.boolean().optional(),
  // For the shop's own use, not for sale. Left out: as stored; a new product is for sale.
  ownUse: z.boolean().optional(),
  lowStockLevel: level.nullable(),
  packSize: packSize.nullable(),
  pieceUnitId: requestId.nullable(),
  optionNames: z.array(text(30, "option name")).max(3, "Use up to 3 options, such as Size and Colour."),
  details: z
    .array(z.strictObject({ label: text(30, "detail label"), value: text(200, "detail value") }))
    .max(10, "Use up to 10 extra details."),
  variants: z
    .array(variantInput)
    .min(1, "Add at least one variant.")
    .max(100, "A product can have up to 100 variants."),
});

type ProductCheck = z.infer<typeof productShape>;

// Rules that need more than one field: they run for every body that carries product fields.
function checkProduct(p: ProductCheck, ctx: z.RefinementCtx) {
  const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });

  const names = p.optionNames.map((n) => n.toLowerCase());
  if (new Set(names).size !== names.length) fail(["optionNames"], "Option names must be different from each other.");
  if (p.optionNames.length === 0 && p.variants.length !== 1) fail(["variants"], "A product without options has one variant.");

  p.variants.forEach((v, i) => {
    if (v.optionValues.length !== p.optionNames.length) {
      fail(["variants", i, "optionValues"], "Give each variant one value for each option.");
    }
  });

  p.optionNames.forEach((_, k) => {
    const spelling = new Map<string, string>();
    for (const v of p.variants) {
      const value = v.optionValues[k];
      if (value === undefined) continue;
      const seen = spelling.get(value.toLowerCase());
      if (seen !== undefined && seen !== value) {
        fail(["variants"], "The same option value is written two ways, such as Red and red. Use one spelling.");
      }
      spelling.set(value.toLowerCase(), value);
    }
  });

  const combinations = p.variants.map((v) => v.optionValues.map((x) => x.toLowerCase()).join("\u0000"));
  if (new Set(combinations).size !== combinations.length) {
    fail(["variants"], "Two variants have the same combination. Remove one or change a value.");
  }

  if ((p.packSize === null) !== (p.pieceUnitId === null)) {
    fail(["pieceUnitId"], "Set the pack size and the piece unit together, or leave both empty.");
  }
  if (p.packSize === null) {
    p.variants.forEach((v, i) => {
      if (v.piecePrice !== null) fail(["variants", i, "piecePrice"], "A piece price needs a pack size.");
    });
  }

  const barcodes = new Set<string>();
  const ids = new Set<string>();
  p.variants.forEach((v, i) => {
    if (v.barcode !== "") {
      if (barcodes.has(v.barcode)) fail(["variants", i, "barcode"], "Two variants have the same barcode. Give each variant its own.");
      barcodes.add(v.barcode);
    }
    if (v.id !== undefined) {
      if (ids.has(v.id)) fail(["variants", i, "id"], "This variant is listed twice. Remove the repeat.");
      ids.add(v.id);
    }
  });

  const labels = new Set<string>();
  p.details.forEach((d, i) => {
    const key = d.label.toLowerCase();
    if (labels.has(key)) fail(["details", i, "label"], "Two extra details have the same label. Use a different label.");
    labels.add(key);
  });
}

export const productFields = productShape.superRefine(checkProduct);
export type ProductFields = z.infer<typeof productFields>;
export const productCreateBody = productShape.extend({ requestKey: requestId }).superRefine(checkProduct);
export const productUpdateBody = productShape.extend({ version: z.int().min(0) }).superRefine(checkProduct);

// Goods for sale, or what the shop keeps for its own use: the list and its counts are of one of them.
const use = z.enum(["sale", "own"]).default("sale");
export const productSummaryQuery = z.object({ use });

export const productListQuery = z.strictObject({
  use,
  search: z.string().trim().max(120, "Use up to 120 characters for the search.").optional(),
  categoryId: requestId.optional(),
  status: z.enum(["low", "out", "expiring", "short"]).optional(),
  sort: z.enum(["added", "name", "stock", "expiry"]),
  offset: z.string().regex(/^[0-9]{1,9}$/, "Use a page number of 0 or more.").transform(Number),
});
export type ProductListQuery = z.infer<typeof productListQuery>;

export const variantStatus = z.enum(["out", "low", "ok"]);
export const expiryKind = z.enum(["none", "fresh", "expiring", "expired"]);
export const variantStock = z.object({ packs: z.string(), loose: z.string() });

const productVariantRow = z.object({
  id: z.uuid(),
  optionValues: z.array(z.string()),
  price: z.string(),
  piecePrice: z.string().nullable(),
  barcode: z.string(),
  stock: variantStock,
  status: variantStatus.nullable(), // null: the product's stock isn't counted
  short: variantStock, // sold without stock in this branch, not yet settled
});

export const productRow = z.object({
  id: z.uuid(),
  name: z.string(),
  categoryName: z.string().nullable(),
  unitName: z.string(),
  pieceUnitName: z.string().nullable(),
  packSize: z.string().nullable(),
  tracksExpiry: z.boolean(),
  countsStock: z.boolean(),
  asksPrice: z.boolean(),
  ownUse: z.boolean(),
  photoVersion: z.string().nullable(),
  optionNames: z.array(z.string()),
  lowCount: z.int().min(0),
  outCount: z.int().min(0),
  earliestExpiry: z.iso.date().nullable(),
  expiry: expiryKind,
  matchedBarcode: z.boolean(),
  variants: z.array(productVariantRow),
});

export const productListResponse = z.object({ total: z.int().min(0), items: z.array(productRow) });

// The stored product, as the detail screen shows it: the same fields as productFields, without the
// opening stock and request key, plus what the server adds. Plain types only, see settingsResponse.
export const productDetail = z.strictObject({
  name: z.string(),
  categoryId: z.uuid().nullable(),
  unitId: z.uuid(),
  hsn: z.string(),
  gstRate: z.string(),
  tracksExpiry: z.boolean(),
  countsStock: z.boolean(),
  asksPrice: z.boolean(),
  returnable: z.boolean(),
  ownUse: z.boolean(),
  lowStockLevel: z.string().nullable(),
  packSize: z.string().nullable(),
  pieceUnitId: z.uuid().nullable(),
  optionNames: z.array(z.string()),
  details: z.array(z.strictObject({ label: z.string(), value: z.string() })),
  id: z.uuid(),
  version: z.int().min(0),
  photoVersion: z.string().nullable(),
  categoryName: z.string().nullable(),
  unitName: z.string(),
  pieceUnitName: z.string().nullable(),
  variants: z.array(productVariantRow.extend({ costPrice: z.string().nullable().optional() })),
  otherBranches: z.array(z.object({ branchName: z.string(), variantId: z.uuid(), packs: z.string(), loose: z.string() })),
});

export const summaryResponse = z.object({
  products: z.int().min(0),
  stockValue: moneyText,
  lowOrOut: z.int().min(0),
  out: z.int().min(0).optional(), // for own use only, where "low" and "out" are shown apart
  expiring: z.int().min(0),
  short: z.int().min(0),
});

// Detail labels already used in the shop, most used first.
export const detailLabelsResponse = z.object({ items: z.array(z.string()) });

// ─── Stock ─────────────────────────────────────────────────────────────────

export const stockInBody = z.strictObject({
  requestKey: requestId,
  variantId: requestId,
  qty: positiveQuantity,
  inPieces: z.boolean(),
  expiryDate: date.nullable(),
  source: memo("source"),
  notes: memo("notes"),
});
export type StockInBody = z.infer<typeof stockInBody>;

export const stockOutBody = z.strictObject({
  requestKey: requestId,
  variantId: requestId,
  qty: positiveQuantity,
  inPieces: z.boolean(),
  reasonId: requestId,
  isLoss: z.boolean(),
  notes: memo("notes"),
});
export type StockOutBody = z.infer<typeof stockOutBody>;

// `seen` is the shortage the person was shown: a different one now is STOCK_CHANGED.
export const shortageClearBody = z.strictObject({
  requestKey: requestId,
  variantId: requestId,
  notes: memo("notes"),
  seen: z.strictObject({ packs: quantity, loose: quantity }),
});
export type ShortageClearBody = z.infer<typeof shortageClearBody>;

export const batchRow = z.object({
  id: z.uuid(),
  variantId: z.uuid(),
  packs: z.string(),
  loose: z.string(),
  expiryDate: z.string().nullable(),
  version: z.int().min(0),
  cameOn: z.string(), // the day its delivery came
});

export const movementType = z.enum(["opening", "in", "out", "write_off", "expiry_change", "sale", "sale_cancel", "count", "sale_return", "used", "used_back"]);
export type MovementType = z.infer<typeof movementType>;

export const movementRow = z.object({
  id: z.uuid(),
  variantLabel: z.string(),
  type: movementType,
  qty: z.string(),
  inPieces: z.boolean(),
  unitName: z.string().nullable(),
  reason: z.string().nullable(),
  isLoss: z.boolean(),
  lossValue: moneyText.optional(),
  left: z.string().nullable(), // of a use: still to put back, in the same unit
  source: z.string(),
  notes: z.string(),
  actorName: z.string(),
  billNumber: z.string().nullable(),
  createdAt: z.string(),
});

export const batchExpiryBody = z.strictObject({ version: z.int().min(0), expiryDate: date.nullable() });
export const writeOffBody = z.strictObject({ version: z.int().min(0) });
export const historyQuery = z.strictObject({ before: requestId.optional() });

// Responses are built from plain types, see settingsResponse.
export const stockChangeResponse = z.object({ variantId: z.uuid(), stock: variantStock, status: variantStatus });
export const batchesResponse = z.object({ items: z.array(batchRow) });
export const historyResponse = z.object({ items: z.array(movementRow), next: z.uuid().nullable() });

// ─── Import preview ────────────────────────────────────────────────────────

export const importPreview = z.object({
  products: z.int().min(0),
  variants: z.int().min(0),
  newCategories: z.array(z.string()),
  detailLabels: z.array(z.string()),
  errors: z.array(z.object({ row: z.int().min(1), message: z.string() })),
  moreErrors: z.int().min(0),
  openingRows: z.int().min(0),
});
