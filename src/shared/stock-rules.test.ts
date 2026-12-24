import { describe, expect, it } from "vitest";
import {
  expiryStatus,
  sellable,
  stockStatus,
  stockText,
  todayIn,
  wholeUnits,
  financialYearStart,
} from "./stock-rules.ts";

describe("today", () => {
  it("is the date in the shop's timezone, not UTC", () => {
    expect(todayIn("Asia/Kolkata", new Date("2027-03-31T19:00:00Z"))).toBe("2027-04-01");
    expect(todayIn("UTC", new Date("2027-03-31T19:00:00Z"))).toBe("2027-03-31");
    // Just after midnight UTC it is still the day before in New York.
    expect(todayIn("America/New_York", new Date("2027-04-01T00:30:00Z"))).toBe("2027-03-31");
    expect(todayIn("Pacific/Auckland", new Date("2027-04-01T00:30:00Z"))).toBe("2027-04-01");
  });
});

describe("expiry", () => {
  it("is good through its own date, expired from the day after", () => {
    expect(expiryStatus("2027-04-01", true, "2027-04-01", 3)).toBe("expiring");
    expect(expiryStatus("2027-03-31", true, "2027-04-01", 3)).toBe("expired");
  });
  it("is fresh until the warning window opens", () => {
    expect(expiryStatus("2027-04-04", true, "2027-04-01", 3)).toBe("expiring");
    expect(expiryStatus("2027-04-05", true, "2027-04-01", 3)).toBe("fresh");
  });
  it("is none when tracking is off or no date is set", () => {
    expect(expiryStatus("2027-03-31", false, "2027-04-01", 3)).toBe("none");
    expect(expiryStatus(null, true, "2027-04-01", 3)).toBe("none");
  });
});

describe("sellable", () => {
  it("leaves out expired batches, and counts everything when tracking is off", () => {
    const batches = [
      { packs: 2_000n, loose: 5_000n, expiryDate: "2027-03-31" },
      { packs: 1_000n, loose: 0n, expiryDate: "2027-05-01" },
      { packs: 3_000n, loose: 0n, expiryDate: null },
    ];
    expect(sellable(batches, true, "2027-04-01")).toEqual({ packs: 4_000n, loose: 0n });
    expect(sellable(batches, false, "2027-04-01")).toEqual({ packs: 6_000n, loose: 5_000n });
  });
});

describe("stock status", () => {
  const pack = 100_000n; // 100 pcs
  it("is out only when nothing sellable is left, loose pieces included", () => {
    expect(stockStatus({ packs: 0n, loose: 0n }, null, 0n)).toBe("out");
    expect(stockStatus({ packs: 0n, loose: 1n }, pack, 0n)).toBe("ok");
  });
  it("counts loose pieces as part of a pack", () => {
    expect(stockStatus({ packs: 0n, loose: 40_000n }, pack, 5_000n)).toBe("low");
  });
  it("is low at the level and ok just above it, with loose pieces", () => {
    expect(stockStatus({ packs: 4_000n, loose: 99_000n }, pack, 5_000n)).toBe("low");
    expect(stockStatus({ packs: 4_000n, loose: 100_000n }, pack, 5_000n)).toBe("low");
    expect(stockStatus({ packs: 5_000n, loose: 1_000n }, pack, 5_000n)).toBe("ok");
    // 4 packs and 100.001 pieces of 100 is just over 5 packs: without the 1000 scale this would wrongly read low.
    expect(stockStatus({ packs: 4_000n, loose: 100_001n }, pack, 5_000n)).toBe("ok");
    expect(stockStatus({ packs: 4_000n, loose: 99_999n }, pack, 5_000n)).toBe("low");
  });
  it("counts plain units when the product has no packs", () => {
    expect(stockStatus({ packs: 5_000n, loose: 0n }, null, 5_000n)).toBe("low");
    expect(stockStatus({ packs: 5_001n, loose: 0n }, null, 5_000n)).toBe("ok");
  });
});

describe("stock text", () => {
  it("joins packs and loose pieces", () => {
    expect(stockText({ packs: "2", loose: "40" }, "box", "pcs")).toBe("2 box + 40 pcs");
  });
  it("shows only the part that is there, or zero packs", () => {
    expect(stockText({ packs: "0", loose: "40" }, "box", "pcs")).toBe("40 pcs");
    expect(stockText({ packs: "3", loose: "0" }, "box", "pcs")).toBe("3 box");
    expect(stockText({ packs: "0", loose: "0" }, "box", "pcs")).toBe("0 box");
    expect(stockText({ packs: "2.5", loose: "0" }, "kg", null)).toBe("2.5 kg");
  });
  it("compares quantities, not text, and prints them normalised", () => {
    expect(stockText({ packs: "0.000", loose: "40.000" }, "box", "pcs")).toBe("40 pcs");
    expect(stockText({ packs: "2.500", loose: "0.000" }, "box", "pcs")).toBe("2.5 box");
    expect(stockText({ packs: "0.000", loose: "0.000" }, "box", "pcs")).toBe("0 box");
  });
});

describe("whole units", () => {
  it("accepts whole numbers only", () => {
    expect(wholeUnits(2_000n)).toBe(true);
    expect(wholeUnits(2_500n)).toBe(false);
  });
});

describe("financialYearStart", () => {
  it("is 1 April, of the year before for January to March", () => {
    expect(financialYearStart("2027-03-31")).toBe("2026-04-01");
    expect(financialYearStart("2027-04-01")).toBe("2027-04-01");
    expect(financialYearStart("2027-01-01")).toBe("2026-04-01");
    expect(financialYearStart("2026-12-24")).toBe("2026-04-01");
  });
});
