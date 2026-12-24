import { describe, expect, it } from "vitest";
import { amountInWords, billTotals, hsnSummary, type BillKind, type Discount, type LineIn } from "./bill-math.ts";

const line = (price: bigint, qty = 1000n, gstRate = 0n, discount: Discount = null): LineIn => ({ price, qty, gstRate, discount });
type Options = Parameters<typeof billTotals>[1];
const totals = (lines: LineIn[], o: Partial<Options> = {}) =>
  billTotals(lines, { kind: "normal", pricesIncludeGst: false, interstate: false, discount: null, roundOff: true, ...o });
const sum = <T>(items: T[], f: (item: T) => bigint) => items.reduce((s, i) => s + f(i), 0n);
const abs = (x: bigint) => (x < 0n ? -x : x);

describe("billTotals", () => {
  it("backs the tax out of a price that includes GST", () => {
    expect(totals([line(11800n, 1000n, 1800n)], { kind: "gst", pricesIncludeGst: true })).toMatchObject({
      subtotal: 11800n, taxable: 10000n, cgst: 900n, sgst: 900n, igst: 0n, roundOff: 0n, total: 11800n,
    });
  });
  it("adds tax to a price without GST, gives the odd paisa to CGST and rounds up", () => {
    expect(totals([line(10050n, 1000n, 500n)], { kind: "gst" })).toMatchObject({
      taxable: 10050n, cgst: 252n, sgst: 251n, roundOff: 47n, total: 10600n,
    });
  });
  it("interstate puts all tax in igst", () => {
    expect(totals([line(10050n, 1000n, 500n)], { kind: "gst", interstate: true })).toMatchObject({ cgst: 0n, sgst: 0n, igst: 503n, total: 10600n });
  });
  it.each<BillKind>(["normal", "supply"])("charges no tax on a %s bill", (kind) => {
    expect(totals([line(10050n, 1000n, 1800n)], { kind, pricesIncludeGst: true, interstate: true, roundOff: false })).toMatchObject({
      taxable: 10050n, cgst: 0n, sgst: 0n, igst: 0n, roundOff: 0n, total: 10050n,
    });
  });
  it("rounds 50 paise up and 49 down", () => {
    expect(totals([line(150n)])).toMatchObject({ roundOff: 50n, total: 200n });
    expect(totals([line(149n)])).toMatchObject({ roundOff: -49n, total: 100n });
  });
  it("takes line discounts first, then the bill discount from what is left", () => {
    const bill = totals([line(1000n, 2000n, 0n, { kind: "percent", value: 5000n }), line(3000n)], { discount: { kind: "percent", value: 1000n } });
    expect(bill.lines.map((l) => [l.amount, l.lineDiscount, l.billDiscount, l.total])).toEqual([[2000n, 1000n, 100n, 900n], [3000n, 0n, 300n, 2700n]]);
    expect(bill).toMatchObject({ subtotal: 5000n, discount: 1400n, total: 3600n });
  });
  it("percent above 100 and an amount above the line are capped", () => {
    for (const d of [{ kind: "percent", value: 25000n }, { kind: "amount", value: 999999n }] as const) {
      expect(totals([line(500n, 1000n, 0n, d)])).toMatchObject({ discount: 500n, total: 0n });
      expect(totals([line(500n)], { discount: d })).toMatchObject({ discount: 500n, total: 0n });
    }
  });
  it("splits on running totals, halves going to the earlier line", () => {
    const bill = totals([line(1n), line(1n)], { discount: { kind: "amount", value: 1n }, roundOff: false });
    expect(bill.lines.map((l) => l.billDiscount)).toEqual([1n, 0n]);
  });
  it("never adds money through a discount below zero", () => {
    for (const kind of ["percent", "amount"] as const) {
      expect(totals([line(500n)], { discount: { kind, value: -100n }, roundOff: false })).toMatchObject({ discount: 0n, total: 500n });
    }
  });
  it("copes with no value at all", () => {
    expect(totals([line(0n)], { discount: { kind: "amount", value: 100n } })).toMatchObject({ discount: 0n, total: 0n });
  });
  it("200 lines of 1 paisa with a 50% discount: no line below zero, shares add up", () => {
    const bill = totals(Array.from({ length: 200 }, () => line(1n)), { discount: { kind: "percent", value: 5000n }, roundOff: false });
    expect(bill.discount).toBe(100n);
    expect(sum(bill.lines, (l) => l.billDiscount)).toBe(100n);
    for (const l of bill.lines) expect(l.billDiscount === 0n || l.billDiscount === 1n).toBe(true);
  });
  it("5,000 random bills: line figures add up to the bill; taxable + tax + roundOff = total; nothing negative but roundOff", () => {
    let seed = 20261224n;
    const rnd = (n: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
      return (seed >> 32n) % n;
    };
    const discountUpTo = (base: bigint): Discount => {
      const pick = rnd(6n);
      if (pick === 0n) return { kind: "percent", value: rnd(12000n) };
      if (pick === 1n) return { kind: "amount", value: rnd(base * 2n + 2n) };
      if (pick === 2n) return { kind: "amount", value: base };
      return null;
    };
    for (let run = 0; run < 5000; run++) {
      const lines = Array.from({ length: Number(rnd(8n)) + 1 }, () => {
        const price = rnd(5n) === 0n ? rnd(3n) : rnd(500000n);
        return line(price, rnd(5000n) + 1n, [0n, 25n, 500n, 1800n, 4000n][Number(rnd(5n))]!, discountUpTo(price));
      });
      const kind = (["gst", "normal", "supply"] as const)[Number(rnd(3n))]!;
      const inclusive = rnd(2n) === 0n;
      const interstate = rnd(2n) === 0n;
      const roundOff = rnd(2n) === 0n;
      const before = totals(lines, { kind, pricesIncludeGst: inclusive, interstate, roundOff }).subtotal;
      const discount = discountUpTo(before);
      const bill = totals(lines, { kind, pricesIncludeGst: inclusive, interstate, roundOff, discount });

      const nets = bill.lines.map((l) => l.amount - l.lineDiscount);
      const net = sum(nets, (n) => n);
      const split = sum(bill.lines, (l) => l.billDiscount);
      if (discount === null) expect(split).toBe(0n);
      else if (discount.kind === "amount") expect(split).toBe(discount.value < net ? discount.value : net);
      else expect(abs(split * 10000n - net * (discount.value > 10000n ? 10000n : discount.value)) <= 5000n).toBe(true);

      bill.lines.forEach((l, i) => {
        const tax = l.cgst + l.sgst + l.igst;
        const left = nets[i]! - l.billDiscount;
        for (const v of [l.amount, l.lineDiscount, l.billDiscount, l.taxable, l.cgst, l.sgst, l.igst, l.total]) expect(v >= 0n).toBe(true);
        expect(left >= 0n).toBe(true);
        // within one paisa of its share by value
        if (net > 0n) expect(abs(l.billDiscount * net - nets[i]! * split) < net).toBe(true);
        expect(l.total).toBe(l.taxable + tax);
        expect(kind === "gst" && inclusive ? l.taxable + tax : l.taxable).toBe(left);
        const rate = lines[i]!.gstRate;
        if (kind !== "gst") expect(tax).toBe(0n);
        else if (inclusive) expect(2n * abs(l.taxable * (10000n + rate) - left * 10000n) <= 10000n + rate).toBe(true);
        else expect(abs(tax * 10000n - left * rate) <= 5000n).toBe(true);
        if (interstate) expect(l.cgst + l.sgst).toBe(0n);
        else expect([0n, 1n].includes(l.cgst - l.sgst) && l.igst === 0n).toBe(true);
      });
      for (const key of ["taxable", "cgst", "sgst", "igst"] as const) expect(bill[key]).toBe(sum(bill.lines, (l) => l[key]));
      expect(bill.subtotal).toBe(sum(bill.lines, (l) => l.amount));
      expect(bill.discount).toBe(sum(bill.lines, (l) => l.lineDiscount + l.billDiscount));
      expect(bill.total).toBe(bill.taxable + bill.cgst + bill.sgst + bill.igst + bill.roundOff);
      expect(bill.total >= 0n).toBe(true);
      if (roundOff) expect(bill.total % 100n === 0n && bill.roundOff >= -49n && bill.roundOff <= 50n).toBe(true);
      else expect(bill.roundOff).toBe(0n);
    }
  });
});

describe("hsnSummary", () => {
  it("adds up by HSN and rate, sorted", () => {
    const of = (hsn: string, gstRate: bigint, price: bigint) => ({
      ...totals([line(price, 1000n, gstRate)], { kind: "gst" }).lines[0]!, hsn, gstRate,
    });
    expect(hsnSummary([of("8302", 1800n, 1000n), of("7318", 1800n, 500n), of("8302", 500n, 200n), of("8302", 1800n, 3000n)])).toEqual([
      { hsn: "7318", gstRate: 1800n, taxable: 500n, cgst: 45n, sgst: 45n, igst: 0n },
      { hsn: "8302", gstRate: 500n, taxable: 200n, cgst: 5n, sgst: 5n, igst: 0n },
      { hsn: "8302", gstRate: 1800n, taxable: 4000n, cgst: 360n, sgst: 360n, igst: 0n },
    ]);
    expect(hsnSummary([])).toEqual([]);
  });
});

describe("amountInWords", () => {
  it.each([
    [0n, "Zero Rupees Only"],
    [101n, "One Rupee and One Paisa Only"],
    [11805n, "One Hundred Eighteen Rupees and Five Paise Only"],
    [12_34_567_00n, "Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven Rupees Only"],
    [1_00_00_000_00n, "One Crore Rupees Only"],
    [9_999_999_999_99n, "Nine Hundred Ninety Nine Crore Ninety Nine Lakh Ninety Nine Thousand Nine Hundred Ninety Nine Rupees and Ninety Nine Paise Only"],
    [1234_00_00_000_00n, "One Thousand Two Hundred Thirty Four Crore Rupees Only"],
  ])("%s", (paise, words) => {
    expect(amountInWords(paise)).toBe(words);
  });
});
