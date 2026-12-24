import { describe, expect, it } from "vitest";
import { billTotals, type LineIn } from "./bill-math.ts";
import { occasionDays, offerDue, pointsEarned, pointsFor, pointsValue, returnPoints, type Dates, type LoyaltySettings } from "./loyalty.ts";
import { returnFigures, type SoldBill } from "./returns.ts";

// Bakers Theory's starting values, in paise and hundredths of a percent.
const S: LoyaltySettings = { enabled: true, earnPoints: 1, earnPer: 10000n, pointsPerRupee: 10, minPoints: 100, offerPercent: 1000n, offerCap: 20000n };
const OFF: LoyaltySettings = { ...S, enabled: false };

const line = (price: bigint, qty = 1000n): LineIn => ({ price, qty, gstRate: 0n, discount: null });
const options = { kind: "normal" as const, pricesIncludeGst: true, interstate: false, discount: null, roundOff: false };
const dates = (o: Partial<Dates>): Dates => ({
  birthday: null, anniversary: null, birthdaySetOn: "2020-01-01", anniversarySetOn: "2020-01-01", birthdayGivenOn: null, anniversaryGivenOn: null, ...o,
});

describe("points", () => {
  it("one for every full 100, and by the shop's own rate", () => {
    expect(pointsEarned(85000n, S)).toBe(8);
    expect(pointsEarned(19999n, S)).toBe(1);
    expect(pointsEarned(9900n, S)).toBe(0);
    expect(pointsEarned(85000n, { ...S, earnPoints: 5 })).toBe(40);
    expect(pointsEarned(85000n, OFF)).toBe(0);
  });
  it("are worth money at the shop's rate, from the fewest that can be used", () => {
    expect(pointsValue(500, S)).toBe(5000n);
    expect(pointsValue(505, S)).toBe(5050n);
    expect(pointsValue(100, S)).toBe(1000n);
    expect(pointsValue(99, S)).toBe(0n);
    expect(pointsValue(500, OFF)).toBe(0n);
    expect(pointsFor(5000n, S)).toBe(500);
    expect(pointsFor(1n, S)).toBe(1); // rounded up
  });
  it("never burns more points than were asked for", () => {
    for (const rate of [1, 3, 7, 10, 999, 1000]) {
      for (let points = 1; points < 2500; points++) {
        expect(pointsFor(pointsValue(points, { ...S, minPoints: 0, pointsPerRupee: rate }), { ...S, pointsPerRupee: rate })).toBeLessThanOrEqual(points);
      }
    }
  });
});

describe("offerDue", () => {
  const today = "2026-08-12";
  it("is due on the day, a birthday before an anniversary", () => {
    expect(offerDue(dates({ birthday: "08-12" }), today)).toBe("birthday");
    expect(offerDue(dates({ anniversary: "08-12" }), today)).toBe("anniversary");
    expect(offerDue(dates({ birthday: "08-12", anniversary: "08-12" }), today)).toBe("birthday");
    expect(offerDue(dates({ birthday: "08-13" }), today)).toBeNull();
    expect(offerDue(dates({}), today)).toBeNull();
  });
  it("29 February counts on the 28th in other years only", () => {
    expect(offerDue(dates({ birthday: "02-29" }), "2027-02-28")).toBe("birthday");
    expect(offerDue(dates({ birthday: "02-29" }), "2028-02-28")).toBeNull();
    expect(offerDue(dates({ birthday: "02-29" }), "2028-02-29")).toBe("birthday");
    expect(offerDue(dates({ birthday: "02-29" }), "2100-02-28")).toBe("birthday");
  });
  it("counts from the day after the date was typed or changed", () => {
    expect(offerDue(dates({ birthday: "08-12", birthdaySetOn: today }), today)).toBeNull();
    expect(offerDue(dates({ birthday: "08-12", birthdaySetOn: "2026-08-11" }), today)).toBe("birthday");
    expect(offerDue(dates({ anniversary: "08-12", anniversarySetOn: today }), today)).toBeNull();
  });
  it("not again until 11 months have passed, each of the two by itself", () => {
    const b = (birthdayGivenOn: string) => offerDue(dates({ birthday: "08-12", birthdayGivenOn }), today);
    expect(b("2025-09-13")).toBeNull();
    expect(b("2025-09-12")).toBe("birthday");
    expect(b(today)).toBeNull();
    // The end of a shorter month.
    expect(offerDue(dates({ birthday: "02-28", birthdayGivenOn: "2026-03-31" }), "2027-02-28")).toBe("birthday");
    expect(offerDue(dates({ birthday: "08-12", anniversary: "08-12", birthdayGivenOn: today }), today)).toBe("anniversary");
  });
  it("lists the days of a week, across a year's end and with 29 February", () => {
    expect(occasionDays("2026-12-29", 7)).toEqual(["12-29", "12-30", "12-31", "01-01", "01-02", "01-03", "01-04"]);
    expect(occasionDays("2027-02-27", 3)).toEqual(["02-27", "02-28", "02-29", "03-01"]);
    expect(occasionDays("2028-02-28", 1)).toEqual(["02-28"]);
  });
});

describe("billTotals with an offer and points", () => {
  const all = (manual: bigint, points: bigint, lines = [line(25000n)]) =>
    billTotals(lines, { ...options, discount: manual === 0n ? null : { kind: "amount", value: manual }, offer: { percent: 4000n, cap: 10000n }, points });

  it("takes all three from what is left after the line discounts, and splits them together", () => {
    const b = billTotals([{ ...line(50000n), discount: { kind: "amount", value: 7500n } }, line(42500n)], {
      ...options, discount: { kind: "percent", value: 500n }, offer: { percent: 1000n, cap: 20000n }, points: 5000n,
    });
    expect(b).toMatchObject({ offer: 8500n, points: 5000n, total: 85000n - 4250n - 8500n - 5000n });
    expect(b.lines.reduce((s, l) => s + l.billDiscount, 0n)).toBe(4250n + 8500n + 5000n);
  });
  it("caps the offer", () => {
    expect(billTotals([line(500000n)], { ...options, offer: { percent: 1000n, cap: 20000n } }).offer).toBe(20000n);
  });
  it("cuts points first, then the offer, then the bill discount", () => {
    expect(all(10000n, 10000n)).toMatchObject({ offer: 10000n, points: 5000n, total: 0n });
    expect(all(20000n, 10000n)).toMatchObject({ offer: 5000n, points: 0n, total: 0n });
    expect(all(99999n, 10000n)).toMatchObject({ offer: 0n, points: 0n, total: 0n });
  });
  it("leaves swap lines out", () => {
    const fixed = { amount: 10000n, lineDiscount: 0n, billDiscount: 1000n, taxable: 9000n, cgst: 0n, sgst: 0n, igst: 0n, total: 9000n };
    const swap = { ...line(10000n), fixed };
    const b = billTotals([swap, line(2000n)], { ...options, offer: { percent: 1000n, cap: 20000n }, points: 5000n });
    expect(b).toMatchObject({ offer: 200n, points: 1800n });
    expect(b.lines[0]).toEqual(fixed);
  });
  it("gives the same figures as before when there is neither", () => {
    const o = { ...options, discount: { kind: "percent", value: 1000n } as const };
    expect(billTotals([line(333n)], { ...o, offer: undefined, points: 0n })).toEqual(billTotals([line(333n)], o));
  });
});

describe("returnPoints", () => {
  const sold = (qtys: bigint[], nets: bigint[], total: bigint): SoldBill => ({
    lines: nets.map((net, i) => ({
      qty: qtys[i]!, back: 0n,
      out: { amount: net, lineDiscount: 0n, billDiscount: 0n, taxable: net, cgst: 0n, sgst: 0n, igst: 0n, total: net },
    })),
    total, short: 0n, rounded: false, goodsBack: 0n, valueBack: 0n,
  });

  it("gives used points back by the goods' worth before points, and works the earned ones out again", () => {
    // 500 and 300, 300 points used on 800: total 770, 7 earned.
    const b = sold([1000n, 1000n], [50000n, 30000n], 77000n);
    b.lines[0]!.out.total = 48125n;
    b.lines[1]!.out.total = 28875n;
    const p = { used: 300, earned: 7, earnPoints: 1, earnPer: 10000n, paid: 77000n, carried: [] };
    expect(returnPoints(b, p, [{ index: 1, qty: 1000n }])).toEqual({ back: 113, taken: 3 }); // 481.25 is left
    expect(returnPoints(b, p, [{ index: 0, qty: 1000n }, { index: 1, qty: 1000n }])).toEqual({ back: 300, taken: 7 });
    expect(returnPoints(b, p, [])).toEqual({ back: 0, taken: 0 });
  });
  it("works for a bill paid wholly with points", () => {
    const b = sold([2000n], [10000n], 0n);
    b.lines[0]!.out.total = 0n;
    expect(returnPoints(b, { used: 1000, earned: 0, earnPoints: 1, earnPer: 10000n, paid: 0n, carried: [] }, [{ index: 0, qty: 1000n }])).toEqual({ back: 500, taken: 0 });
  });
  it("moves a swap line's carried points by quantity and at no rate, apart from the other lines", () => {
    // An exchange's new bill: line 0 swapped, with 100 used and 9 earned; line 1 new, 1,000 paid at 1 per 100.
    const b = sold([2000n, 1000n], [198000n, 100000n], 298000n);
    const p = { used: 100, earned: 19, earnPoints: 1, earnPer: 10000n, paid: 100000n, carried: [{ used: 100, earned: 9 }, null] };
    expect(returnPoints(b, p, [{ index: 1, qty: 1000n }])).toEqual({ back: 0, taken: 10 });
    expect(returnPoints(b, p, [{ index: 0, qty: 1000n }])).toEqual({ back: 50, taken: 5 }); // 4.5 of 9, up
    expect(returnPoints(b, p, [{ index: 0, qty: 2000n }, { index: 1, qty: 1000n }])).toEqual({ back: 100, taken: 19 });
  });

  it("5,000 random bills with offer and points: every rule of returns holds, and the points come back exactly", () => {
    let seed = 20261224n;
    const rnd = (n: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
      return (seed >> 16n) % n;
    };
    for (let run = 0; run < 5000; run++) {
      const lines = Array.from({ length: Number(rnd(5n)) + 1 }, (): LineIn => {
        const price = rnd(5n) === 0n ? rnd(150n) : rnd(500000n);
        const discount = rnd(3n) === 0n ? { kind: "percent" as const, value: rnd(10001n) } : null;
        return { price, qty: (rnd(4n) + 1n) * 1000n, gstRate: [0n, 500n, 1800n][Number(rnd(3n))]!, discount };
      });
      const o = {
        kind: rnd(2n) === 0n ? ("gst" as const) : ("normal" as const),
        pricesIncludeGst: rnd(2n) === 0n,
        interstate: rnd(2n) === 0n,
        discount: rnd(3n) === 0n ? { kind: "percent" as const, value: rnd(3000n) } : null,
        roundOff: rnd(2n) === 0n,
      };
      const asked = rnd(4n) === 0n ? 10000000 : Number(rnd(3000n));
      const bill = billTotals(lines, { ...o, offer: rnd(2n) === 0n ? { percent: 1000n, cap: 20000n } : undefined, points: pointsValue(asked, S) });
      expect(bill.total >= 0n).toBe(true);
      expect(bill.discount <= bill.subtotal).toBe(true);
      const short = rnd(4n) === 0n ? rnd(bill.total + 1n) : 0n;
      const used = pointsFor(bill.points, S);
      expect(used).toBeLessThanOrEqual(asked);
      const points = { used, earned: pointsEarned(bill.total - short, S), earnPoints: S.earnPoints, earnPer: S.earnPer, paid: bill.total - short, carried: [] };

      const b: SoldBill = {
        lines: bill.lines.map((out, i) => ({ qty: lines[i]!.qty, back: 0n, out })),
        total: bill.total, short, rounded: o.roundOff, goodsBack: 0n, valueBack: 0n,
      };
      let back = 0;
      let taken = 0;
      let taxable = 0n;
      let tax = 0n;
      while (b.lines.some((l) => l.back < l.qty)) {
        const now = b.lines.flatMap((l, index) => {
          const left = (l.qty - l.back) / 1000n;
          const qty = left === 0n ? 0n : rnd(left + 1n) * 1000n;
          return qty === 0n ? [] : [{ index, qty }];
        });
        if (now.length === 0) continue;
        const r = returnFigures(b, now);
        const p = returnPoints(b, points, now);
        expect(r.value >= 0n && p.back >= 0 && p.taken >= 0).toBe(true);
        for (const x of now) b.lines[x.index]!.back += x.qty;
        b.goodsBack += r.goods;
        b.valueBack += r.value;
        back += p.back;
        taken += p.taken;
        taxable += r.lines.reduce((s, l) => s + l.taxable, 0n);
        tax += r.lines.reduce((s, l) => s + l.cgst + l.sgst + l.igst, 0n);
        expect(b.valueBack <= b.total - short && back <= used && taken <= points.earned).toBe(true);
      }
      expect([b.goodsBack, b.valueBack, taxable, tax]).toEqual([bill.total, bill.total - short, bill.taxable, bill.cgst + bill.sgst + bill.igst]);
      expect([back, taken]).toEqual([used, points.earned]);
    }
  });
});
