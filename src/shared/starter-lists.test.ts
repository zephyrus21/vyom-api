import { describe, expect, it } from "vitest";
import { ASSET_CATEGORIES, EXPENSE_CATEGORIES, STARTER_KEYS, STARTER_LISTS, STARTER_REASONS } from "./starter-lists.ts";

// The design's full table, written out again here so a change to starter-lists.ts shows up.
const u = (name: string, d = false) => ({ name, allowsDecimals: d });
const TABLE: Record<string, { label: string; categories: string[]; units: { name: string; allowsDecimals: boolean }[]; switches: [boolean, boolean, boolean]; days: number }> = {
  any: { label: "Any shop", categories: [], units: [u("pcs"), u("box"), u("pack"), u("set"), u("kg", true), u("g"), u("l", true), u("ml"), u("m", true)], switches: [true, true, true], days: 7 },
  grocery: { label: "Grocery", categories: ["Staples", "Snacks", "Beverages", "Dairy", "Household", "Personal care"], units: [u("pcs"), u("pack"), u("kg", true), u("g"), u("l", true), u("ml"), u("dozen")], switches: [false, true, true], days: 7 },
  bakery: { label: "Bakery and food", categories: ["Breads", "Cakes", "Pastries", "Cookies", "Beverages", "Ingredients"], units: [u("pcs"), u("kg", true), u("g"), u("l", true), u("ml"), u("dozen"), u("box"), u("pack")], switches: [false, true, true], days: 3 },
  clothing: { label: "Clothing and footwear", categories: ["Men", "Women", "Kids", "Accessories"], units: [u("pcs"), u("pair"), u("set")], switches: [true, false, false], days: 7 },
  hardware: { label: "Hardware and electrical", categories: ["Tools", "Fasteners", "Plumbing", "Electrical", "Paint", "Building materials"], units: [u("pcs"), u("box"), u("m", true), u("ft", true), u("kg", true), u("l", true), u("bag"), u("roll"), u("set")], switches: [true, false, true], days: 7 },
  electronics: { label: "Electronics", categories: ["Mobiles", "Accessories", "Appliances", "Spares"], units: [u("pcs"), u("box"), u("set")], switches: [true, false, false], days: 7 },
  stationery: { label: "Stationery and gifts", categories: ["Paper", "Writing", "Office", "Gifts", "Toys"], units: [u("pcs"), u("pack"), u("box"), u("set"), u("dozen")], switches: [true, false, true], days: 7 },
};

describe("starter lists", () => {
  it("has exactly the seven lists of the design, in order", () => {
    expect([...STARTER_KEYS]).toEqual(Object.keys(TABLE));
  });
  it.each(Object.keys(TABLE))("%s matches the design table", (key) => {
    const t = TABLE[key]!;
    const l = STARTER_LISTS[key as keyof typeof STARTER_LISTS];
    expect({
      label: l.label,
      categories: l.categories,
      units: l.units,
      switches: [l.usesOptions, l.usesExpiry, l.usesPacks],
      days: l.expiringSoonDays,
    }).toEqual({ label: t.label, categories: t.categories, units: t.units, switches: t.switches, days: t.days });
  });

  it("starts every shop with the design's expense categories, in order", () => {
    expect(EXPENSE_CATEGORIES).toEqual([
      "Rent", "Electricity and water", "Phone and internet", "Transport and fuel", "Packaging", "Repairs", "Cleaning", "Stationery",
      "Advertising", "Staff food and welfare", "Salaries and wages", "Goods bought", "Bank charges", "Taxes and fees", "Other",
    ]);
  });

  it("starts every shop with the design's asset categories, in order", () => {
    expect(ASSET_CATEGORIES).toEqual(["Machines", "Furniture", "Devices", "Vehicles", "Tools", "Other"]);
  });

  it("lists the stock-out reasons, with the three losses first", () => {
    expect(STARTER_REASONS).toEqual([
      { name: "Damaged", isLoss: true },
      { name: "Expired", isLoss: true },
      { name: "Lost or stolen", isLoss: true },
      { name: "Used in the shop", isLoss: false, isUse: true },
      { name: "Given away", isLoss: false },
      { name: "Correction", isLoss: false },
    ]);
  });
});
