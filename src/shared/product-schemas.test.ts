import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as schemas from "./product-schemas.ts";
import {
  categoryBody,
  orderBody,
  productCreateBody,
  productFields,
  productListQuery,
  productUpdateBody,
  reasonBody,
  settingsBody,
  stockInBody,
  stockOutBody,
  unitBody,
  productDetail,
  productListResponse,
  summaryResponse,
  detailLabelsResponse,
  movementRow,
  variantStock,
  variantStatus,
  expiryKind,
} from "./product-schemas.ts";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const KEY = "33333333-3333-4333-8333-333333333333";

const variant = (over: Record<string, unknown> = {}) => ({
  optionValues: [],
  price: "100",
  piecePrice: null,
  barcode: "",
  ...over,
});
const product = (over: Record<string, unknown> = {}) => ({
  name: "Tea",
  categoryId: null,
  unitId: A,
  hsn: "",
  gstRate: "5",
  tracksExpiry: false,
  lowStockLevel: null,
  packSize: null,
  pieceUnitId: null,
  optionNames: [],
  details: [],
  variants: [variant()],
  ...over,
});
const sized = (values: string[]) => variant({ optionValues: values });

describe("product fields: normalising input", () => {
  it("trims names and normalises decimals, so later code sees one form", () => {
    const out = productFields.parse(
      product({ name: "  Tea  ", gstRate: "12", variants: [variant({ price: "1999", barcode: "00123 " })] }),
    );
    expect(out.name).toBe("Tea");
    expect(out.gstRate).toBe("12.00");
    expect(out.variants[0]!.price).toBe("1999.00");
    expect(out.variants[0]!.barcode).toBe("00123");
  });
  it("keeps the cost optional: absent is not sent, null is no cost", () => {
    expect(productFields.parse(product()).variants[0]).not.toHaveProperty("costPrice");
    expect(productFields.parse(product({ variants: [variant({ costPrice: null })] })).variants[0]!.costPrice).toBeNull();
  });
  it("refuses unknown fields", () => {
    expect(productFields.safeParse(product({ colour: "red" })).success).toBe(false);
  });
  it("accepts 12 and refuses 40.01 as GST, with 0 to 40 allowed", () => {
    expect(productFields.safeParse(product({ gstRate: "12" })).success).toBe(true);
    expect(productFields.safeParse(product({ gstRate: "40" })).success).toBe(true);
    expect(productFields.safeParse(product({ gstRate: "40.01" })).success).toBe(false);
    expect(productFields.safeParse(product({ gstRate: "-1" })).success).toBe(false);
  });
  it("takes an HSN of empty or 4 to 8 digits only", () => {
    expect(productFields.safeParse(product({ hsn: "" })).success).toBe(true);
    expect(productFields.safeParse(product({ hsn: "1006" })).success).toBe(true);
    expect(productFields.safeParse(product({ hsn: "10063099" })).success).toBe(true);
    for (const bad of ["100", "100630991", "10a6"]) {
      expect(productFields.safeParse(product({ hsn: bad })).success, bad).toBe(false);
    }
  });
});

describe("product fields: limits fit the database columns", () => {
  it("names up to 120, options 30 and 40, details 30 and 200", () => {
    expect(productFields.safeParse(product({ name: "a".repeat(120) })).success).toBe(true);
    expect(productFields.safeParse(product({ name: "a".repeat(121) })).success).toBe(false);
    expect(productFields.safeParse(product({ name: "  " })).success).toBe(false);
    expect(productFields.safeParse(product({ optionNames: ["a".repeat(30)], variants: [sized(["x"])] })).success).toBe(true);
    expect(productFields.safeParse(product({ optionNames: ["a".repeat(31)], variants: [sized(["x"])] })).success).toBe(false);
    expect(productFields.safeParse(product({ variants: [sized(["a".repeat(41)])], optionNames: ["Size"] })).success).toBe(false);
    const detail = (label: string, value: string) => ({ label, value });
    expect(productFields.safeParse(product({ details: [detail("a".repeat(30), "b".repeat(200))] })).success).toBe(true);
    expect(productFields.safeParse(product({ details: [detail("a".repeat(31), "b")] })).success).toBe(false);
    expect(productFields.safeParse(product({ details: [detail("a", "b".repeat(201))] })).success).toBe(false);
  });
  it("money up to 9,999,999,999.99, the largest value the column keeps", () => {
    expect(productFields.safeParse(product({ variants: [variant({ price: "9999999999.99" })] })).success).toBe(true);
    expect(productFields.safeParse(product({ variants: [variant({ price: "10000000000" })] })).success).toBe(false);
  });
  it("a low stock level up to 999999, and a pack size up to 1000000", () => {
    expect(productFields.safeParse(product({ lowStockLevel: "999999" })).success).toBe(true);
    expect(productFields.safeParse(product({ lowStockLevel: "999999.001" })).success).toBe(false);
    expect(productFields.safeParse(product({ packSize: "1000000", pieceUnitId: B })).success).toBe(true);
    expect(productFields.safeParse(product({ packSize: "1000000.001", pieceUnitId: B })).success).toBe(false);
  });
  it("at most 3 options, 10 details and 100 variants", () => {
    const three = { optionNames: ["A", "B", "C"], variants: [sized(["1", "1", "1"])] };
    expect(productFields.safeParse(product(three)).success).toBe(true);
    expect(productFields.safeParse(product({ ...three, optionNames: ["A", "B", "C", "D"], variants: [sized(["1", "1", "1", "1"])] })).success).toBe(false);
    const ten = Array.from({ length: 10 }, (_, i) => ({ label: `L${i}`, value: "v" }));
    expect(productFields.safeParse(product({ details: ten })).success).toBe(true);
    expect(productFields.safeParse(product({ details: [...ten, { label: "x", value: "y" }] })).success).toBe(false);
    const many = Array.from({ length: 101 }, (_, i) => sized([String(i)]));
    expect(productFields.safeParse(product({ optionNames: ["Size"], variants: many })).success).toBe(false);
  });
});

describe("product fields: options and variants", () => {
  it("refuses option names that differ only by case", () => {
    expect(productFields.safeParse(product({ optionNames: ["Size", "size"], variants: [sized(["1", "2"])] })).success).toBe(false);
  });
  it("refuses one option value written two ways, but not the same value on several variants", () => {
    const names = ["Size", "Colour"];
    expect(productFields.safeParse(product({ optionNames: names, variants: [sized(["M", "Red"]), sized(["L", "Red"])] })).success).toBe(true);
    expect(productFields.safeParse(product({ optionNames: names, variants: [sized(["M", "Red"]), sized(["L", "red"])] })).success).toBe(false);
  });
  it("needs one value per option on every variant", () => {
    expect(productFields.safeParse(product({ optionNames: ["Size", "Colour"], variants: [sized(["M"])] })).success).toBe(false);
  });
  it("refuses the same combination twice", () => {
    const names = ["Size", "Colour"];
    expect(productFields.safeParse(product({ optionNames: names, variants: [sized(["M", "Red"]), sized(["M", "Red"])] })).success).toBe(false);
  });
  it("a product without options has exactly one variant", () => {
    expect(productFields.safeParse(product({ variants: [variant(), variant()] })).success).toBe(false);
    expect(productFields.safeParse(product({ variants: [] })).success).toBe(false);
  });
  it("refuses a barcode over 64 characters", () => {
    expect(productFields.safeParse(product({ variants: [variant({ barcode: "9".repeat(64) })] })).success).toBe(true);
    expect(productFields.safeParse(product({ variants: [variant({ barcode: "9".repeat(65) })] })).success).toBe(false);
  });
});

describe("product fields: packs", () => {
  it("pack size and piece unit come together", () => {
    expect(productFields.safeParse(product({ packSize: "100", pieceUnitId: null })).success).toBe(false);
    expect(productFields.safeParse(product({ packSize: null, pieceUnitId: B })).success).toBe(false);
    expect(productFields.safeParse(product({ packSize: "100", pieceUnitId: B })).success).toBe(true);
  });
  it("pack size is more than 1", () => {
    expect(productFields.safeParse(product({ packSize: "1", pieceUnitId: B })).success).toBe(false);
    expect(productFields.safeParse(product({ packSize: "1.5", pieceUnitId: B })).success).toBe(true);
  });
  it("a piece price needs a pack size", () => {
    expect(productFields.safeParse(product({ variants: [variant({ piecePrice: "3" })] })).success).toBe(false);
    expect(productFields.safeParse(product({ packSize: "100", pieceUnitId: B, variants: [variant({ piecePrice: "3" })] })).success).toBe(true);
  });
});

describe("create and update bodies", () => {
  it("create needs a request key, update needs an integer version", () => {
    expect(productCreateBody.safeParse({ ...product(), requestKey: KEY }).success).toBe(true);
    expect(productCreateBody.safeParse(product()).success).toBe(false);
    expect(productUpdateBody.safeParse({ ...product(), version: 3 }).success).toBe(true);
    expect(productUpdateBody.safeParse({ ...product(), version: 1.5 }).success).toBe(false);
  });
});

describe("stock bodies", () => {
  it("quantities up to 999999999.999, the largest value the column keeps", () => {
    const base = { requestKey: KEY, variantId: A, inPieces: false, expiryDate: null, source: "", notes: "" };
    expect(stockInBody.safeParse({ ...base, qty: "999999999.999" }).success).toBe(true);
    expect(stockInBody.safeParse({ ...base, qty: "1000000000" }).success).toBe(false);
  });
  const stockIn = { requestKey: KEY, variantId: A, qty: "0002.500", inPieces: false, expiryDate: "2027-04-01", source: "  Supplier  ", notes: "" };
  it("normalises the quantity and trims the source", () => {
    const out = stockInBody.parse(stockIn);
    expect(out.qty).toBe("2.5");
    expect(out.source).toBe("Supplier");
    expect(out.notes).toBe("");
  });
  it("needs a positive quantity and a real date", () => {
    expect(stockInBody.safeParse({ ...stockIn, qty: "0" }).success).toBe(false);
    expect(stockInBody.safeParse({ ...stockIn, expiryDate: "2027-02-30" }).success).toBe(false);
    expect(stockInBody.safeParse({ ...stockIn, expiryDate: "27-04-01" }).success).toBe(false);
    expect(stockInBody.safeParse({ ...stockIn, expiryDate: null }).success).toBe(true);
  });
  it("refuses notes over 200 characters", () => {
    expect(stockInBody.safeParse({ ...stockIn, notes: "n".repeat(201) }).success).toBe(false);
  });
  it("stock out takes a reason and its loss answer", () => {
    const out = { requestKey: KEY, variantId: A, qty: "1", inPieces: true, reasonId: B, isLoss: true, notes: "  broken  " };
    expect(stockOutBody.parse(out).notes).toBe("broken");
    expect(stockOutBody.safeParse({ ...out, reasonId: "x" }).success).toBe(false);
  });
});

describe("list bodies", () => {
  it("coerces the offset to a whole number of 0 or more", () => {
    expect(productListQuery.parse({ sort: "name", offset: "50" }).offset).toBe(50);
    for (const bad of ["-1", "1.5", "abc", "1e2", ""]) {
      expect(productListQuery.safeParse({ sort: "name", offset: bad }).success, bad).toBe(false);
    }
  });
  it("refuses an unknown sort", () => {
    expect(productListQuery.safeParse({ sort: "price", offset: "0" }).success).toBe(false);
  });
  it("trims and limits names, and keeps unique ids in an order", () => {
    expect(categoryBody.parse({ name: " Snacks " }).name).toBe("Snacks");
    expect(categoryBody.safeParse({ name: "c".repeat(61) }).success).toBe(false);
    expect(unitBody.safeParse({ name: "u".repeat(21), allowsDecimals: true }).success).toBe(false);
    expect(reasonBody.safeParse({ name: "r".repeat(60), isLoss: false }).success).toBe(true);
    expect(orderBody.safeParse({ ids: [A, B] }).success).toBe(true);
    expect(orderBody.safeParse({ ids: [A, A] }).success).toBe(false);
  });
  it("settings are whole switches and a decimal low level", () => {
    const settings = {
      usesOptions: true,
      usesExpiry: false,
      usesPacks: true,
      pricesIncludeGst: true,
      lowStockLevel: "5",
      expiringSoonDays: 7,
    };
    expect(settingsBody.parse(settings).lowStockLevel).toBe("5");
    expect(settingsBody.safeParse({ ...settings, usesExpiry: "yes" }).success).toBe(false);
  });
});

describe("settings level", () => {
  it("a low stock level up to 999999 and no more", () => {
    const settings = { usesOptions: true, usesExpiry: true, usesPacks: true, pricesIncludeGst: true, expiringSoonDays: 7 };
    expect(settingsBody.safeParse({ ...settings, lowStockLevel: "999999" }).success).toBe(true);
    expect(settingsBody.safeParse({ ...settings, lowStockLevel: "999999.001" }).success).toBe(false);
  });
});

describe("product rows and details", () => {
  const stock = { packs: "2", loose: "40" };
  const row = {
    id: A,
    name: "Tea",
    categoryName: null,
    unitName: "pcs",
    pieceUnitName: null,
    packSize: null,
    tracksExpiry: false,
    countsStock: true,
    asksPrice: false,
    ownUse: false,
    photoVersion: null,
    optionNames: [],
    lowCount: 0,
    outCount: 0,
    earliestExpiry: null,
    expiry: "none",
    matchedBarcode: false,
    variants: [{ id: B, optionValues: [], price: "100.00", piecePrice: null, barcode: "", stock, short: stock, status: "ok" }],
  };
  it("a list row carries stock per variant and the summed counts", () => {
    expect(productListResponse.parse({ total: 1, items: [row] }).items[0]!.variants[0]!.status).toBe("ok");
    expect(productListResponse.safeParse({ total: 1, items: [{ ...row, expiry: "stale" }] }).success).toBe(false);
    expect(productListResponse.safeParse({ total: 1, items: [{ ...row, variants: [{ ...row.variants[0], status: "full" }] }] }).success).toBe(false);
  });
  it("the stock shape and the enums are closed", () => {
    expect(variantStock.parse(stock)).toEqual(stock);
    expect(variantStatus.options).toEqual(["out", "low", "ok"]);
    expect(expiryKind.options).toEqual(["none", "fresh", "expiring", "expired"]);
  });
  it("a detail holds the stored product, its variants and the other branches", () => {
    const detail = {
      name: "Tea",
      categoryId: null,
      unitId: A,
      hsn: "",
      gstRate: "5.00",
      tracksExpiry: false,
      countsStock: true,
      asksPrice: false,
      ownUse: false,
      returnable: true,
      lowStockLevel: null,
      packSize: null,
      pieceUnitId: null,
      optionNames: [],
      details: [],
      id: B,
      version: 4,
      photoVersion: null,
      categoryName: null,
      unitName: "pcs",
      pieceUnitName: null,
      variants: [{ id: B, optionValues: [], price: "100.00", costPrice: null, piecePrice: null, barcode: "", stock, short: stock, status: "low" }],
      otherBranches: [{ branchName: "Two", variantId: B, packs: "1", loose: "0" }],
    };
    expect(productDetail.parse(detail).variants[0]!.costPrice).toBeNull();
    expect(productDetail.safeParse({ ...detail, openingQty: "1" }).success).toBe(false);
    expect(productDetail.safeParse({ ...detail, requestKey: KEY }).success).toBe(false);
  });
});

describe("money with no column limit", () => {
  it("summary stock value and loss values are decimal money text without an upper bound", () => {
    const big = "123456789012345678.90";
    expect(summaryResponse.parse({ products: 1, stockValue: big, lowOrOut: 0, expiring: 0, short: 0 }).stockValue).toBe(big);
    expect(summaryResponse.safeParse({ products: 1, stockValue: "12", lowOrOut: 0, expiring: 0, short: 0 }).success).toBe(false);
    const movement = {
      id: A, variantLabel: "Tea", type: "write_off", qty: "1", inPieces: false, unitName: null, reason: "Damaged", isLoss: true,
      lossValue: big, left: null, source: "", notes: "", actorName: "Asha", billNumber: null, createdAt: "2027-04-01T10:00:00Z",
    };
    expect(movementRow.parse(movement).lossValue).toBe(big);
  });
});

// Every response schema must encode, because the API's serializer runs z.safeEncode on responses.
// A transform in a response schema throws there, so responses are built from plain types only.
// Samples hold a real value for every nullable and optional field and never an empty array: a transform
// behind .nullable() only runs on a real value, so a null sample would let it through unnoticed.
const SAMPLE_VARIANT_ROW = {
  id: B, optionValues: ["M"], price: "100.00", piecePrice: "3.50", barcode: "00123",
  stock: { packs: "2", loose: "40" }, status: "low", short: { packs: "1", loose: "0" },
};
const SELLING_FLAGS = { countsStock: true, asksPrice: false, ownUse: false };
const RETURN_RULES = { returnMoney: true, returnExchange: true, returnCredit: true, returnDays: null };
const SAMPLE_ROW = {
  id: A, name: "Tea", categoryName: "Staples", unitName: "pcs", pieceUnitName: "pcs", packSize: "100",
  tracksExpiry: true, ...SELLING_FLAGS, photoVersion: "2", optionNames: ["Size"], lowCount: 1, outCount: 1,
  earliestExpiry: "2027-04-01", expiry: "expiring", matchedBarcode: true, variants: [SAMPLE_VARIANT_ROW],
};
const SAMPLES: Record<string, unknown> = {
  listsResponse: {
    categories: [{ id: A, name: "Tea", productCount: 1 }],
    units: [{ id: A, name: "pcs", allowsDecimals: false, productCount: 0 }],
    reasons: [{ id: A, name: "Damaged", isLoss: true, isUse: false }],
    assetCategories: [{ id: A, name: "Tools", assetCount: 2 }],
  },
  settingsResponse: { usesOptions: true, usesExpiry: true, usesPacks: true, pricesIncludeGst: true, lowStockLevel: "5", expiringSoonDays: 7,
    sellWithoutStock: true, showTiles: true, roundBills: true, receiptFooter: "Thank you", staffSeeOwn: true, ...RETURN_RULES, returnDays: 30,
  },
  productRow: SAMPLE_ROW,
  productListResponse: { total: 1, items: [SAMPLE_ROW] },
  productDetail: {
    name: "Tea", categoryId: A, unitId: A, hsn: "1006", gstRate: "5.00", tracksExpiry: true, ...SELLING_FLAGS, returnable: false, lowStockLevel: "5",
    packSize: "100", pieceUnitId: B, optionNames: ["Size"], details: [{ label: "Brand", value: "X" }],
    id: B, version: 4, photoVersion: "2", categoryName: "Staples", unitName: "pcs", pieceUnitName: "pcs",
    variants: [{ ...SAMPLE_VARIANT_ROW, costPrice: "80.00" }],
    otherBranches: [{ branchName: "Two", variantId: B, packs: "1", loose: "0" }],
  },
  summaryResponse: { products: 1, stockValue: "100.00", lowOrOut: 0, expiring: 0, short: 0 },
  detailLabelsResponse: { items: ["Brand", "Material"] },
  batchRow: { id: A, variantId: B, packs: "2", loose: "0", expiryDate: "2027-04-01", version: 1, cameOn: "2026-12-25" },
  movementRow: {
    id: A, variantLabel: "Tea", type: "out", qty: "1", inPieces: false, unitName: "pcs", reason: "Damaged", isLoss: true,
    lossValue: "50.00", left: "1", source: "Supplier", notes: "Broken", actorName: "Asha", billNumber: "MN/N2627/0004", createdAt: "2027-04-01T10:00:00Z",
  },
  stockChangeResponse: { variantId: A, stock: { packs: "2", loose: "40" }, status: "low" },
  batchesResponse: {
    items: [{ id: A, variantId: B, packs: "2", loose: "40", expiryDate: "2027-04-01", version: 3, cameOn: "2026-12-25" }],
  },
  historyResponse: {
    items: [{
      id: A, variantLabel: "Tea (M)", type: "out", qty: "1", inPieces: false, unitName: "pcs", reason: "Damaged", isLoss: true,
      lossValue: "50.00", left: "1", source: "", notes: "Broken", actorName: "Asha", billNumber: "MN/N2627/0004", createdAt: "2027-04-01T10:00:00.000Z",
    }],
    next: B,
  },
  importPreview: {
    products: 1, variants: 1, newCategories: ["Snacks"], detailLabels: ["Brand"],
    errors: [{ row: 2, message: "Unit not found." }], moreErrors: 0, openingRows: 1,
  },
};
// Lists every null, undefined or empty array in a sample, so a sample cannot quietly skip a transform.
function holes(value: unknown, path = "sample"): string[] {
  if (value === null || value === undefined) return [path];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${path} (empty array)`];
    return value.flatMap((v, i) => holes(v, `${path}[${i}]`));
  }
  if (typeof value === "object") return Object.entries(value).flatMap(([k, v]) => holes(v, `${path}.${k}`));
  return [];
}
const RESPONSE_NAME = /(Response|Row|Detail|Preview)$/;

describe("response schemas", () => {
  const exported = Object.entries(schemas).filter(([name, value]) => RESPONSE_NAME.test(name) && value instanceof z.ZodType);
  it("finds the response schemas", () => {
    expect(exported.length).toBeGreaterThanOrEqual(8);
  });
  it.each(exported.map(([name]) => name))("%s has a sample that is valid and encodes", (name) => {
    expect(SAMPLES, `add a sample for ${name}`).toHaveProperty([name]);
    const schema = (schemas as Record<string, z.ZodType>)[name]!;
    const sample = SAMPLES[name];
    expect(holes(sample), `${name} sample has a null, undefined or empty array`).toEqual([]);
    expect(schema.safeParse(sample).success, `${name} sample parses`).toBe(true);
    expect(z.safeEncode(schema, sample as never).success, `${name} encodes`).toBe(true);
  });
});

describe("dates and barcodes and labels", () => {
  const base = { requestKey: KEY, variantId: A, qty: "1", inPieces: false, source: "", notes: "" };
  it("refuses year 0000, which PostgreSQL has no record of", () => {
    expect(stockInBody.safeParse({ ...base, expiryDate: "0000-01-01" }).success).toBe(false);
    expect(stockInBody.safeParse({ ...base, expiryDate: "0001-01-01" }).success).toBe(true);
  });
  it("refuses the same non-empty barcode on two variants, naming the second", () => {
    const r = productFields.safeParse(product({ optionNames: ["Size"], variants: [{ ...sized(["S"]), barcode: "123" }, { ...sized(["M"]), barcode: "123" }] }));
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join("."))).toContain("variants.1.barcode");
    expect(r.error?.issues.find((i) => i.path.join(".") === "variants.1.barcode")?.message).toMatch(/barcode/i);
  });
  it("allows several variants with no barcode", () => {
    expect(productFields.safeParse(product({ optionNames: ["Size"], variants: [sized(["S"]), sized(["M"])] })).success).toBe(true);
  });
  it("refuses the same variant id twice in one body, naming the second", () => {
    const r = productFields.safeParse(product({ optionNames: ["Size"], variants: [{ ...sized(["S"]), id: A }, { ...sized(["M"]), id: A }] }));
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join("."))).toContain("variants.1.id");
  });
  it("refuses detail labels that differ only by case, naming the second", () => {
    const r = productFields.safeParse(product({ details: [{ label: "Brand", value: "a" }, { label: "brand", value: "b" }] }));
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path.join("."))).toContain("details.1.label");
  });
});

describe("request ids", () => {
  it("are lowercased, so a lookup by database id matches an uppercase id from the client", () => {
    // Letters matter here: the digit-only fixtures above are the same in upper and lower case.
    const upper = "ABCDEF01-2345-4678-89AB-CDEF01234567";
    const lower = "abcdef01-2345-4678-89ab-cdef01234567";
    const body = stockOutBody.parse({
      requestKey: upper, variantId: upper, reasonId: upper,
      qty: "1", inPieces: false, isLoss: true, notes: "",
    });
    expect(body).toMatchObject({ requestKey: lower, variantId: lower, reasonId: lower });
    expect(orderBody.parse({ ids: [upper] }).ids).toEqual([lower]);
  });
});

describe("stock route schemas", () => {
  it("batch expiry and write-off bodies take a version and refuse extra keys", () => {
    expect(schemas.batchExpiryBody.parse({ version: 1, expiryDate: null })).toEqual({ version: 1, expiryDate: null });
    expect(schemas.batchExpiryBody.parse({ version: 1, expiryDate: "2027-04-01" }).expiryDate).toBe("2027-04-01");
    expect(schemas.batchExpiryBody.safeParse({ version: 1, expiryDate: "2027-02-30" }).success).toBe(false);
    expect(schemas.batchExpiryBody.safeParse({ version: 1, expiryDate: null, qty: "1" }).success).toBe(false);
    expect(schemas.writeOffBody.parse({ version: 0 })).toEqual({ version: 0 });
    expect(schemas.writeOffBody.safeParse({}).success).toBe(false);
  });

  it("history takes an optional before id, lowercased, and refuses anything else", () => {
    expect(schemas.historyQuery.parse({})).toEqual({});
    expect(schemas.historyQuery.parse({ before: A.toUpperCase() }).before).toBe(A);
    expect(schemas.historyQuery.safeParse({ before: "not-an-id" }).success).toBe(false);
    expect(schemas.historyQuery.safeParse({ page: "2" }).success).toBe(false);
  });

  it("stock change, batch list and history responses parse their samples and keep next null on the last page", () => {
    const stock = { variantId: A, stock: { packs: "2", loose: "0" }, status: "ok" };
    expect(schemas.stockChangeResponse.parse(stock)).toEqual(stock);
    expect(schemas.stockChangeResponse.safeParse({ ...stock, status: "full" }).success).toBe(false);
    const batch = { id: A, variantId: B, packs: "2", loose: "0", expiryDate: null, version: 1, cameOn: "2026-12-25" };
    expect(schemas.batchesResponse.parse({ items: [batch] }).items).toHaveLength(1);
    const row = {
      id: A, variantLabel: "Tea (M)", type: "in", qty: "2", inPieces: false, unitName: null, reason: null, isLoss: false,
      left: null, source: "", notes: "", actorName: "Asha", billNumber: null, createdAt: "2027-04-01T10:00:00.000Z",
    };
    expect(schemas.historyResponse.parse({ items: [row], next: null }).next).toBeNull();
    expect(schemas.historyResponse.parse({ items: [row], next: B }).next).toBe(B);
    expect(schemas.historyResponse.safeParse({ items: [row], next: "x" }).success).toBe(false);
  });
});
