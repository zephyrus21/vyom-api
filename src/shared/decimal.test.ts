import { describe, expect, it } from "vitest";
import { divideRound, formatMoney, formatSignedMoney, formatQty, lineValue, parseMoney, parseQty, piecePrice } from "./decimal.ts";

describe("quantities", () => {
  it("reads thousandths and drops extra zeros", () => {
    expect(formatQty(parseQty("0002.500"))).toBe("2.5");
    expect(parseQty("2.5")).toBe(2_500n);
    expect(formatQty(4_000n)).toBe("4");
    expect(formatQty(1n)).toBe("0.001");
    expect(formatQty(0n)).toBe("0");
  });
  it.each(["", "-1", "1e3", "1.2345", " 1", "1,000", "\u0663", ".5", "5.", "1 "])(
    "refuses %j",
    (bad) => {
      expect(() => parseQty(bad)).toThrow(RangeError);
    },
  );
});

describe("money", () => {
  it("reads rupees as paise and always shows two decimals", () => {
    expect(parseMoney("1999")).toBe(199_900n);
    expect(parseMoney("0.5")).toBe(50n);
    expect(formatMoney(199_900n)).toBe("1999.00");
    expect(formatMoney(5n)).toBe("0.05");
  });
  it.each(["", "-1", "1e3", "1.001", "abc", "1,000"])("refuses %j", (bad) => {
    expect(() => parseMoney(bad)).toThrow(RangeError);
  });
});

describe("rounding and prices", () => {
  it("rounds halves away from zero", () => {
    expect(divideRound(5n, 2n)).toBe(3n);
    expect(divideRound(-5n, 2n)).toBe(-3n);
    expect(divideRound(4n, 3n)).toBe(1n);
  });
  it("prices a piece from the pack, unless the piece has its own price", () => {
    expect(piecePrice(10_000n, 3_000n, null)).toBe(3_333n);
    expect(piecePrice(18_000n, 100_000n, 250n)).toBe(250n);
  });
  it("values a line in paise, quantity in thousandths", () => {
    expect(lineValue(4_200n, 118_500n)).toBe(497_700n);
  });
});

describe("signed money", () => {
  it("puts the minus before the rupees", () => {
    expect(formatSignedMoney(-50n)).toBe("-0.50");
    expect(formatSignedMoney(-20_005n)).toBe("-200.05");
    expect(formatSignedMoney(0n)).toBe("0.00");
    expect(formatSignedMoney(5n)).toBe("0.05");
  });
});
