import { describe, expect, it } from "vitest";
import { billTotals, type Discount, type LineIn, type LineOut } from "./bill-math.ts";
import { carriedShort, counterPaidOf, returnFigures, settle, swapFigures, type BackLine, type SoldBill, type SoldLine } from "./returns.ts";
import { returnEffect, standingOf, type Entry } from "./udhaar.ts";

const line = (price: bigint, qty = 1000n, gstRate = 0n, discount: Discount = null): LineIn => ({ price, qty, gstRate, discount });
type Options = Parameters<typeof billTotals>[1];
const options = (o: Partial<Options> = {}): Options =>
  ({ kind: "normal", pricesIncludeGst: false, interstate: false, discount: null, roundOff: true, ...o });
const sum = <T>(items: T[], f: (item: T) => bigint) => items.reduce((s, i) => s + f(i), 0n);
const FIGURES = ["taxable", "cgst", "sgst", "igst", "total"] as const;
const ALL = ["amount", "lineDiscount", "billDiscount", ...FIGURES] as const;

/** A bill as the API keeps it, returned part after part. */
function sell(lines: LineIn[], o: Partial<Options> = {}, short = 0n) {
  const made = billTotals(lines, options(o));
  const bill: SoldBill = {
    lines: made.lines.map((out, i) => ({ qty: lines[i]!.qty, back: 0n, out })),
    total: made.total, short, rounded: o.roundOff ?? true, goodsBack: 0n, valueBack: 0n,
  };
  const give = (back: BackLine[]) => {
    const r = returnFigures(bill, back);
    for (const b of back) bill.lines[b.index]!.back += b.qty;
    bill.goodsBack += r.goods;
    bill.valueBack += r.value;
    return r;
  };
  return { bill, give, made };
}
const oneByOne = (prices: bigint[], o: { short?: bigint } = {}) => {
  const { give } = sell(prices.map((p) => line(p)), {}, o.short);
  return prices.map((_, index) => give([{ index, qty: 1000n }]));
};

describe("returnFigures", () => {
  const flat = (paise: bigint): LineOut =>
    ({ amount: paise, lineDiscount: 0n, billDiscount: 0n, taxable: paise, cgst: 0n, sgst: 0n, igst: 0n, total: paise });
  const soldBill = (lines: [bigint, bigint][], total: bigint, rounded = false): SoldBill =>
    ({ lines: lines.map(([qty, paise]) => ({ qty, back: 0n, out: flat(paise) })), total, short: 0n, rounded, goodsBack: 0n, valueBack: 0n });
  const take = (bill: SoldBill, index: number, qty = 1000n) => {
    const r = returnFigures(bill, [{ index, qty }]);
    bill.lines[index]!.back += qty;
    bill.goodsBack += r.goods;
    bill.valueBack += r.value;
    return r;
  };
  it("3 for 100.00, not rounded, one at a time", () => {
    const bill = soldBill([[3000n, 100_00n]], 100_00n);
    expect([1, 2, 3].map(() => take(bill, 0).value)).toEqual([33_33n, 33_34n, 33_33n]);
  });
  it("500 and 300 with 10% off the bill: the 300 item is worth 270", () => {
    const { give, made } = sell([line(500_00n), line(300_00n)], { discount: { kind: "percent", value: 1000n } });
    expect(made.total).toBe(720_00n);
    expect(give([{ index: 1, qty: 1000n }])).toMatchObject({ value: 270_00n, goods: 270_00n, roundOff: 0n, everything: false });
  });
  it("two items of 50, 5 let go: 50 then 45", () => {
    const got = oneByOne([50_00n, 50_00n], { short: 5_00n });
    expect(got.map((r) => r.value)).toEqual([50_00n, 45_00n]);
    expect(got.map((r) => r.goods)).toEqual([50_00n, 50_00n]);
    expect(got.map((r) => r.everything)).toEqual([false, true]);
  });
  it("rounds what is given back on running totals", () => {
    const got = oneByOne([10_50n, 10_50n]);
    expect(got.map((r) => [r.goods, r.roundOff])).toEqual([[11_00n, 50n], [10_00n, -50n]]);
    expect(got[0]!.lines).toEqual([{ index: 0, qty: 1000n, taxable: 10_50n, cgst: 0n, sgst: 0n, igst: 0n, total: 10_50n }]);
  });
  it("never goes below zero on an exchange's new bill, whose total is not its lines rounded", () => {
    // two swapped lines of 10.50 that together cost 10.00
    const bill = soldBill([[1000n, 10_50n], [1000n, 10_50n]], 10_00n, true);
    expect(take(bill, 0)).toMatchObject({ goods: 10_00n, value: 10_00n });
    expect(take(bill, 1)).toMatchObject({ goods: 0n, value: 0n, everything: true });
  });
  it("ends at the bill's total when that is above its lines", () => {
    const bill = soldBill([[1000n, 10_50n]], 11_20n, false);
    expect(take(bill, 0)).toMatchObject({ goods: 11_20n, value: 11_20n, roundOff: 70n });
  });
  it("5,000 random bills returned in random parts add up to what was paid", () => {
    let seed = 20261224n;
    const rnd = (n: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
      return (seed >> 32n) % n;
    };
    const discountUpTo = (base: bigint): Discount => {
      const pick = rnd(5n);
      if (pick === 0n) return { kind: "percent", value: rnd(12000n) };
      if (pick === 1n) return { kind: "amount", value: rnd(base + 2n) };
      return null;
    };
    for (let run = 0; run < 5000; run++) {
      const lines = Array.from({ length: Number(rnd(5n)) + 1 }, () => {
        const price = rnd(5n) === 0n ? rnd(150n) : rnd(500000n);
        return line(price, (rnd(6n) + 1n) * (rnd(2n) === 0n ? 1000n : 250n), [0n, 500n, 1800n][Number(rnd(3n))]!, discountUpTo(price));
      });
      const o = {
        kind: (["gst", "normal", "supply"] as const)[Number(rnd(3n))]!,
        pricesIncludeGst: rnd(2n) === 0n, interstate: rnd(2n) === 0n, roundOff: rnd(2n) === 0n,
        discount: discountUpTo(100000n),
      };
      const total = billTotals(lines, options(o)).total;
      const short = rnd(3n) === 0n ? rnd((total < 1000n ? total : 1000n) + 1n) : 0n;
      const { bill, give, made } = sell(lines, o, short);
      const got: ReturnType<typeof returnFigures>[] = [];
      while (bill.lines.some((l) => l.back < l.qty)) {
        const back: BackLine[] = [];
        bill.lines.forEach((l, index) => {
          const left = l.qty - l.back;
          if (left > 0n && rnd(2n) === 0n) back.push({ index, qty: rnd(3n) === 0n ? left : rnd(left) + 1n });
        });
        if (back.length === 0) continue;
        const r = give(back);
        got.push(r);
        for (const l of r.lines) for (const f of FIGURES) expect(l[f] >= 0n).toBe(true);
        expect(r.goods >= 0n && r.value >= 0n && r.value <= r.goods).toBe(true);
        expect(r.roundOff).toBe(r.goods - sum(r.lines, (l) => l.total));
        expect(bill.valueBack <= total - short).toBe(true);
        expect(r.everything).toBe(bill.lines.every((l) => l.back === l.qty));
      }
      for (const f of FIGURES) expect(sum(got.flatMap((r) => r.lines), (l) => l[f])).toBe(sum(made.lines, (l) => l[f]));
      expect(bill.goodsBack).toBe(total);
      expect(bill.valueBack).toBe(total - short);
    }
  });
});

describe("settle", () => {
  const s = (open: bigint, accountPaid: bigint, counterPaid = 0n, otherOpen = 0n) => ({ open, accountPaid, counterPaid, otherOpen });
  const whole = (value: bigint, got: ReturnType<typeof settle>) =>
    expect(got.lowered + got.used + got.covered + got.give + got.lost).toBe(value);
  it.each([
    ["500 cash, 200 item", 200_00n, s(0n, 0n, 500_00n), 0n, { give: 200_00n, fromCounter: 200_00n, lowered: 0n, lost: 0n }],
    ["all on udhaar, nothing paid", 200_00n, s(500_00n, 0n), 0n, { lowered: 200_00n, give: 0n, lost: 0n }],
    ["400 of 500 paid", 200_00n, s(100_00n, 400_00n), 0n, { lowered: 100_00n, fromAccount: 100_00n, give: 100_00n, lost: 0n }],
    ["400 paid, 100 written off, 100 item", 100_00n, s(0n, 400_00n), 0n, { give: 100_00n, lost: 0n }],
    ["the same, everything", 500_00n, s(0n, 400_00n), 0n, { give: 400_00n, lost: 100_00n }],
    ["other bills first", 500_00n, s(0n, 500_00n, 0n, 300_00n), 0n, { covered: 300_00n, give: 200_00n }],
    ["an exchange uses all", 500_00n, s(0n, 500_00n, 0n, 300_00n), 500_00n, { used: 500_00n, usedFromAccount: 500_00n, covered: 0n, give: 0n }],
    ["the counter's money first", 500_00n, s(0n, 300_00n, 200_00n, 300_00n), 250_00n, { used: 250_00n, usedFromAccount: 50_00n, covered: 250_00n, give: 0n }],
    ["counter money never covers other bills", 200_00n, s(0n, 0n, 200_00n, 300_00n), 50_00n, { used: 50_00n, usedFromAccount: 0n, covered: 0n, give: 150_00n }],
  ])("%s", (_, value, standing, use, want) => {
    const got = settle(value, standing, use);
    expect(got).toMatchObject(want);
    whole(value, got);
  });
});

describe("swaps", () => {
  // returns `back`, swaps `qty` of its line and makes the new bill with `more` beside it
  const swap = (sold: ReturnType<typeof sell>, o: Options, back: BackLine, qty = back.qty, more: LineIn[] = []) => {
    const fixed = swapFigures(structuredClone(sold.bill.lines[back.index]!), back, qty);
    const r = sold.give([back]);
    const against = { lines: sum(r.lines, (l) => l.total), goods: r.goods };
    const bill = billTotals([{ ...line(999_00n), fixed }, ...more], { ...o, against });
    return { r, fixed, bill };
  };
  it("costs what the one that came back cost, on a rounded bill", () => {
    const sold = sell([line(10_50n), line(10_50n)]);
    expect(sold.made.total).toBe(21_00n);
    sold.give([{ index: 0, qty: 1000n }]);
    const { r, bill } = swap(sold, options(), { index: 1, qty: 1000n });
    expect(r.goods).toBe(10_00n);
    expect(bill).toMatchObject({ total: 10_00n, roundOff: -50n });
  });
  it.each([true, false])("keeps every figure beside an ordinary line, 10%% off the bill, GST inside the price: %s", (inclusive) => {
    const o = options({ kind: "gst", pricesIncludeGst: inclusive, discount: { kind: "percent", value: 1000n } });
    const sold = sell([line(999_99n, 3000n, 1800n), line(10_50n, 1000n, 500n)], o);
    sold.give([{ index: 0, qty: 1000n }]);
    const other = line(200_00n, 1000n, 1800n, { kind: "percent", value: 2500n });
    const { r, fixed, bill } = swap(sold, o, { index: 0, qty: 1000n }, 1000n, [other]);
    expect(bill.lines[0]).toEqual(fixed);
    for (const f of FIGURES) expect(fixed[f]).toBe(r.lines[0]![f]);
    // the invoice's own identity holds on the copied line
    expect(fixed.amount - fixed.lineDiscount - fixed.billDiscount).toBe(inclusive ? fixed.total : fixed.taxable);
    // the other line takes the whole bill discount, as if it were alone
    expect(bill.lines[1]).toEqual(billTotals([other], o).lines[0]);
    expect(bill.total).toBe(r.goods + billTotals([other], o).total);
    expect(bill.roundOff).toBe(bill.total - sum(bill.lines, (l) => l.total));
    for (const f of ["taxable", "cgst", "sgst", "igst"] as const) expect(bill[f]).toBe(sum(bill.lines, (l) => l[f]));
    expect(bill.subtotal).toBe(sum(bill.lines, (l) => l.amount));
  });
  it("leaves the whole of a flat bill discount to the other lines", () => {
    const o = options({ discount: { kind: "amount", value: 50_00n } });
    const sold = sell([line(100_00n)]);
    const { r, bill } = swap(sold, o, { index: 0, qty: 1000n }, 1000n, [line(200_00n)]);
    expect(bill.lines.map((l) => l.billDiscount)).toEqual([0n, 50_00n]);
    expect(bill.total).toBe(r.goods + 150_00n);
  });
  it("part of what came back: the first of it", () => {
    const sold = sell([line(100_00n, 3000n, 1800n, { kind: "amount", value: 100n })], { kind: "gst", roundOff: false });
    const state = structuredClone(sold.bill.lines[0]!);
    const parts = [0n, 1000n, 2000n].map((back) => swapFigures({ ...state, back }, { index: 0, qty: 1000n }, 1000n));
    for (const f of ALL) expect(sum(parts, (p) => p[f])).toBe(sold.made.lines[0]![f]);
    expect(swapFigures(state, { index: 0, qty: 3000n }, 3000n)).toEqual(sold.made.lines[0]);
    expect(swapFigures(state, { index: 0, qty: 3000n }, 1000n)).toEqual(parts[0]);
    expect(() => swapFigures(state, { index: 0, qty: 1000n }, 2000n)).toThrow(RangeError);
  });
  it("is never below zero when less goes out than came back", () => {
    const fixed: LineOut = { amount: 10n, lineDiscount: 0n, billDiscount: 0n, taxable: 10n, cgst: 0n, sgst: 0n, igst: 0n, total: 10n };
    const bill = billTotals([{ ...line(0n), fixed }], options({ against: { lines: 1_000_00n, goods: 1_00n } }));
    expect(bill.total).toBe(0n);
    expect(bill.roundOff).toBe(-10n);
  });
  it("a shop that does not round keeps what the old bill rounded", () => {
    const fixed: LineOut = { amount: 10_50n, lineDiscount: 0n, billDiscount: 0n, taxable: 10_50n, cgst: 0n, sgst: 0n, igst: 0n, total: 10_50n };
    const o = options({ roundOff: false, against: { lines: 10_50n, goods: 11_00n } });
    expect(billTotals([{ ...line(0n), fixed }, line(20n)], o).total).toBe(11_20n);
    expect(billTotals([{ ...line(0n), fixed }, line(20n)], { ...o, roundOff: true }).total).toBe(11_00n);
  });
});

describe("carriedShort", () => {
  // A 100 and B 500 are both returned; `swapped` of them go out again, with `more` beside them
  const exchange = (standing: [bigint, bigint, bigint], short: bigint, swapped: number[], more: LineIn[] = []) => {
    const sold = sell([line(100_00n), line(500_00n)], {}, short);
    const lines = structuredClone(sold.bill.lines);
    const r = sold.give([{ index: 0, qty: 1000n }, { index: 1, qty: 1000n }]);
    const [open, accountPaid, counterPaid] = standing;
    const s = { open, accountPaid, counterPaid, otherOpen: 0n };
    const swaps = swapped.map((index) => ({ ...line(0n), fixed: swapFigures(lines[index]!, { index, qty: 1000n }, 1000n) }));
    const o = options({ against: { lines: sum(r.lines, (l) => l.total), goods: r.goods } });
    const worth = billTotals(swaps, o).total;
    const carried = carriedShort(worth, r.value, settle(r.value, s, 0n));
    const total = billTotals([...swaps, ...more], o).total;
    const m = settle(r.value, s, total - carried);
    return { worth, carried, total, used: m.used, pay: total - carried - m.used - m.lowered, back: m.give };
  };
  it("200 paid, 400 written off: swap A and buy C at 400", () => {
    expect(exchange([0n, 200_00n, 0n], 0n, [0], [line(400_00n)])).toEqual(
      { worth: 100_00n, carried: 0n, total: 500_00n, used: 200_00n, pay: 300_00n, back: 0n });
  });
  it("the same without C: the rest of what was paid is given back", () => {
    expect(exchange([0n, 200_00n, 0n], 0n, [0])).toEqual(
      { worth: 100_00n, carried: 0n, total: 100_00n, used: 100_00n, pay: 0n, back: 100_00n });
  });
  it("200 paid, 400 let go", () => {
    expect(exchange([0n, 0n, 200_00n], 400_00n, [0])).toMatchObject({ carried: 0n, used: 100_00n, pay: 0n, back: 100_00n });
    expect(exchange([0n, 0n, 200_00n], 400_00n, [0], [line(400_00n)])).toMatchObject({ carried: 0n, used: 200_00n, pay: 300_00n });
    // B alone is worth more than was paid: only the difference is carried
    expect(exchange([0n, 0n, 200_00n], 400_00n, [1])).toMatchObject({ carried: 300_00n, used: 200_00n, pay: 0n, back: 0n });
  });
  it.each([
    ["all paid", [0n, 0n, 600_00n], 0n, 0n],
    ["all on udhaar", [600_00n, 0n, 0n], 0n, 0n],
    ["written off", [0n, 200_00n, 0n], 0n, 400_00n],
    ["let go", [0n, 0n, 200_00n], 400_00n, 400_00n],
    ["let go and written off", [50_00n, 100_00n, 0n], 400_00n, 450_00n],
  ] as const)("an even swap costs nothing (%s)", (_, standing, short, carried) => {
    expect(exchange([...standing], short, [0, 1])).toMatchObject({ carried, pay: 0n, back: 0n });
  });
});

describe("counterPaidOf", () => {
  it("is what was paid at the counter, less what earlier returns took of it", () => {
    expect(counterPaidOf(500_00n, [], 0n)).toBe(500_00n);
    expect(counterPaidOf(500_00n, [{ value: 200_00n, lost: 0n }, { value: 100_00n, lost: 40_00n }], 0n)).toBe(240_00n);
  });
  it("500 on udhaar paid later, 200 returned, customer deleted: 100 more gives 100", () => {
    const entry = (id: string, type: Entry["type"], amount: bigint, more: Partial<Entry> = {}): Entry =>
      ({ id, type, amount, billId: null, reverses: null, on: "2026-12-24", at: id, ...more });
    const entries = [entry("1", "bill", 500_00n, { billId: "A" }), entry("2", "payment", -500_00n)];
    const nothing = { counterPaid: 0n };
    const first = settle(200_00n, { ...standingOf(entries, "A"), ...nothing }, 0n);
    returnEffect(first).give.forEach((e, i) => entries.push(entry(`3${i}`, e.type, e.amount, { billId: "A", returnId: "r1" })));
    // deleting the customer keeps the entries, and they are still passed
    const s = standingOf(entries, "A");
    const counterPaid = counterPaidOf(0n, [{ value: 200_00n, lost: first.lost }], s.returned);
    expect(counterPaid).toBe(0n);
    expect(settle(100_00n, { ...s, counterPaid }, 0n)).toMatchObject({ give: 100_00n, lost: 0n });
  });
});
