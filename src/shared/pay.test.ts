import { describe, expect, it } from "vitest";
import {
  daysEarn,
  monthEarns,
  nextPeriod,
  openDifference,
  payslipTotal,
  rateOn,
  type Facts,
  type Mark,
  type Rate,
  type Stretch,
} from "./pay.ts";

const monthly = (over: Partial<Rate> = {}): Rate => ({
  from: "2026-01-01",
  kind: "monthly",
  amount: 1_200_000n,
  daysOff: 8n,
  holidaysPaid: false,
  ...over,
});
const daily = (over: Partial<Rate> = {}): Rate => monthly({ kind: "daily", amount: 60_000n, ...over });
const facts = (o: { rates?: Rate[]; stretches?: Stretch[]; marks?: Map<string, Mark> } = {}): Facts => ({
  rates: o.rates ?? [monthly()],
  stretches: o.stretches ?? [{ from: "2026-01-01", to: null }],
  marks: o.marks ?? new Map(),
});
const lastOf = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const all = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const dayOf = (month: string, n: number) => `${month}-${String(n).padStart(2, "0")}`;

// Marks for a month: the days listed per mark, the rest `rest` (null: unmarked).
function marksIn(month: string, on: Partial<Record<Mark, number[]>>, rest: Mark | null = "present"): Map<string, Mark> {
  const marks = new Map<string, Mark>();
  for (let n = 1; n <= lastOf(month); n++) {
    const mark = (Object.keys(on) as Mark[]).find((k) => on[k]?.includes(n));
    if (mark) marks.set(dayOf(month, n), mark);
    else if (rest) marks.set(dayOf(month, n), rest);
  }
  return marks;
}

describe("a month's pay", () => {
  const NOV = "2026-11";

  it("the spec table: 5 days off and 1 half day, 4 paid days off in a 30-day month: 11,400.00", () => {
    const e = monthEarns(facts({ marks: marksIn(NOV, { off: [2, 3, 4, 5, 6], half: [7] }) }), NOV);
    expect(e).toMatchObject({ days: 30, present: 24, off: 5, half: 1, paidOff: 8n, beyond: 3n });
    expect(e.salary).toBe(1_200_000n);
    expect(e.deduction).toBe(60_000n);
    expect(e.earned).toBe(1_140_000n);
  });

  it("starting on the 21st with 2 days off: 10 days, 3 paid halves, 3,800.00", () => {
    const f = facts({ stretches: [{ from: "2026-11-21", to: null }], marks: marksIn(NOV, { off: [22, 23] }) });
    const e = monthEarns(f, NOV);
    expect(e).toMatchObject({ days: 10, paidOff: 3n, beyond: 1n });
    expect(e.earned).toBe(380_000n);
  });

  it("a raise on the 16th with the fifth day off on the 20th: 13,000.00", () => {
    const f = facts({
      rates: [monthly(), monthly({ from: "2026-11-16", amount: 1_500_000n })],
      marks: marksIn(NOV, { off: [2, 3, 4, 5, 20] }),
    });
    const e = monthEarns(f, NOV);
    expect(e.salary).toBe(1_350_000n);
    expect(e.deduction).toBe(50_000n);
    expect(e.earned).toBe(1_300_000n);
  });

  it("2 days off and 28 unmarked: 12,000.00", () => {
    const e = monthEarns(facts({ marks: marksIn(NOV, { off: [2, 3] }, null) }), NOV);
    expect(e).toMatchObject({ unmarked: 28, off: 2 });
    expect(e.earned).toBe(1_200_000n);
  });

  it("an unmarked day keeps the paid days off: 29 days off and 1 unmarked leaves 2,000.00", () => {
    const e = monthEarns(facts({ marks: marksIn(NOV, { off: all(29) }, null) }), NOV);
    expect(e).toMatchObject({ paidOff: 8n, beyond: 50n });
    expect(e.earned).toBe(200_000n);
  });

  it("all 30 days marked Day off: no paid days off, 0.00", () => {
    const e = monthEarns(facts({ marks: marksIn(NOV, { off: all(30) }, null) }), NOV);
    expect(e).toMatchObject({ paidOff: 0n, beyond: 60n });
    expect(e.earned).toBe(0n);
  });

  it("28 Day off and 2 Holiday: 800.00", () => {
    const e = monthEarns(facts({ marks: marksIn(NOV, { off: all(28), holiday: [29, 30] }, null) }), NOV);
    expect(e).toMatchObject({ holiday: 2, paidOff: 0n, beyond: 56n });
    expect(e.earned).toBe(80_000n);
  });

  it("left on 10 December and back on the 20th: 8,516.13 with 3 paid days off", () => {
    const dec = "2026-12";
    const f = facts({
      stretches: [
        { from: "2026-12-01", to: "2026-12-10" },
        { from: "2026-12-20", to: null },
      ],
      marks: marksIn(dec, {}),
    });
    const e = monthEarns(f, dec);
    expect(e).toMatchObject({ days: 22, paidOff: 6n });
    expect(e.earned).toBe(851_613n);
  });

  it("a day before the first rate does not count: 15 days of 30, 6,000.00", () => {
    const f = facts({ rates: [monthly({ from: "2026-11-16" })], stretches: [{ from: "2026-11-01", to: null }] });
    const e = monthEarns(f, NOV);
    expect(e).toMatchObject({ days: 15, paidOff: 4n });
    expect(e.earned).toBe(600_000n);
  });

  it.each([
    ["2026-12", 1_161_290n],
    ["2027-02", 1_157_143n],
    ["2028-02", 1_158_621n],
  ])("5 days off in %s: 2 halves beyond the paid 4 days, each day worth the month's own days", (month, earned) => {
    const e = monthEarns(facts({ stretches: [{ from: `${month}-01`, to: null }], marks: marksIn(month, { off: [2, 3, 4, 5, 6] }) }), month);
    expect(e.earned).toBe(earned);
  });

  it("a 2½-day allowance is used exactly by three half days and one whole day off", () => {
    const e = monthEarns(
      facts({ rates: [monthly({ daysOff: 5n })], marks: marksIn(NOV, { half: [2, 3, 4], off: [5] }) }),
      NOV,
    );
    expect(e).toMatchObject({ paidOff: 5n, beyond: 0n });
    expect(e.earned).toBe(1_200_000n);
  });

  it("a whole day off can be half paid: 1½ days allowed, the second half of day 3 is beyond", () => {
    const e = monthEarns(facts({ rates: [monthly({ daysOff: 3n })], marks: marksIn(NOV, { off: [2, 3] }) }), NOV);
    expect(e).toMatchObject({ paidOff: 3n, beyond: 1n });
    expect(e.earned).toBe(1_180_000n);
  });
});

describe("a daily period's pay", () => {
  const nov = (on: Partial<Record<Mark, number[]>>, rest: Mark | null = null) => marksIn("2026-11", on, rest);

  it("600 a day: 5 present, 1 half, 1 day off: 3,300.00", () => {
    const f = facts({ rates: [daily()], stretches: [{ from: "2026-11-01", to: null }], marks: nov({ present: [1, 2, 3, 4, 5], half: [6], off: [7] }) });
    const e = daysEarn(f, "2026-11-01", "2026-11-07");
    expect(e).toMatchObject({ days: 7, present: 5, half: 1, off: 1 });
    expect(e.earned).toBe(330_000n);
    expect(e.deduction).toBe(0n);
  });

  it.each([
    [true, 390_000n],
    [false, 330_000n],
  ])("a shop holiday pays only if set for the person (paid: %s)", (holidaysPaid, earned) => {
    const f = facts({
      rates: [daily({ holidaysPaid })],
      stretches: [{ from: "2026-11-01", to: null }],
      marks: nov({ present: [1, 2, 3, 4, 5], half: [6], off: [7], holiday: [8] }),
    });
    expect(daysEarn(f, "2026-11-01", "2026-11-08").earned).toBe(earned);
  });

  it("a rate raised within the period: 3 days at 600 and 2 at 900 is 3,600.00", () => {
    const f = facts({
      rates: [daily(), daily({ from: "2026-11-04", amount: 90_000n })],
      stretches: [{ from: "2026-11-01", to: null }],
      marks: nov({ present: [1, 2, 3, 4, 5] }),
    });
    expect(daysEarn(f, "2026-11-01", "2026-11-05").earned).toBe(360_000n);
  });

  it("a half day is half the rate, rounded once, halves up: 600.01 half is 300.01", () => {
    const f = facts({ rates: [daily({ amount: 60_001n })], stretches: [{ from: "2026-11-01", to: null }], marks: nov({ half: [1] }) });
    expect(daysEarn(f, "2026-11-01", "2026-11-01").earned).toBe(30_001n);
  });
});

describe("what is still to put right", () => {
  it("let go, then put back: 0", () => {
    expect(openDifference(100_000n, 100_000n, [], [-40_000n])).toBe(0n);
  });
  it("−400 let go, now −800: −400", () => {
    expect(openDifference(20_000n, 100_000n, [], [-40_000n])).toBe(-40_000n);
  });
  it("−400 let go, now +100: +100", () => {
    expect(openDifference(110_000n, 100_000n, [], [-40_000n])).toBe(10_000n);
  });
  it("−6,193.55 with 2,000.00 taken back: −4,193.55", () => {
    expect(openDifference(380_645n, 1_000_000n, [-200_000n], [])).toBe(-419_355n);
  });
});

describe("a payslip's total", () => {
  it("the spec's form: 12,019 before the advance, rounding −0.35; 10,019 after 2,000 is taken back", () => {
    const t = payslipTotal(1_141_935n, [-40_000n, 100_000n]);
    expect(t).toEqual({ total: 1_201_900n, rounding: -35n });
    expect(t.total - 200_000n).toBe(1_001_900n);
  });
  it("halves round up", () => {
    expect(payslipTotal(1_201_950n, [])).toEqual({ total: 1_202_000n, rounding: 50n });
  });
});

describe("the next period to pay", () => {
  const TODAY = "2026-12-26";
  const m = (kind: "monthly" | "daily", from: string, to: string) => ({ kind, from, to });

  it("months in order, and nothing while the next month has not begun", () => {
    const f = facts({ rates: [monthly({ from: "2026-10-01" })], stretches: [{ from: "2026-10-01", to: null }] });
    expect(nextPeriod(f, [], TODAY)).toEqual({ kind: "monthly", month: "2026-10" });
    const oct = m("monthly", "2026-10-01", "2026-10-31");
    const nov = m("monthly", "2026-11-01", "2026-11-30");
    const dec = m("monthly", "2026-12-01", "2026-12-31");
    expect(nextPeriod(f, [oct], TODAY)).toEqual({ kind: "monthly", month: "2026-11" });
    expect(nextPeriod(f, [nov, oct], TODAY)).toEqual({ kind: "monthly", month: "2026-12" });
    expect(nextPeriod(f, [dec, nov, oct], TODAY)).toBeNull();
  });

  it("nothing after the last day of a stay", () => {
    const f = facts({ rates: [monthly({ from: "2026-10-01" })], stretches: [{ from: "2026-10-01", to: "2026-11-15" }] });
    expect(nextPeriod(f, [m("monthly", "2026-10-01", "2026-10-31"), m("monthly", "2026-11-01", "2026-11-30")], TODAY)).toBeNull();
  });

  it("a daily period ends the day before a change to monthly", () => {
    const f = facts({
      rates: [daily({ from: "2026-11-01" }), monthly({ from: "2026-12-01" })],
      stretches: [{ from: "2026-11-01", to: null }],
    });
    expect(nextPeriod(f, [], TODAY)).toEqual({ kind: "daily", from: "2026-11-01", lastTo: "2026-11-30" });
    expect(nextPeriod(f, [m("daily", "2026-11-01", "2026-11-10")], TODAY)).toEqual({
      kind: "daily",
      from: "2026-11-11",
      lastTo: "2026-11-30",
    });
  });

  it("skips the days between two stays", () => {
    const f = facts({
      rates: [daily({ from: "2026-10-01" })],
      stretches: [
        { from: "2026-10-01", to: "2026-10-10" },
        { from: "2026-10-20", to: null },
      ],
    });
    expect(nextPeriod(f, [m("daily", "2026-10-01", "2026-10-10")], "2026-10-25")).toEqual({
      kind: "daily",
      from: "2026-10-20",
      lastTo: "2026-10-25",
    });
  });

  it("someone back in a month that has a monthly payslip gets nothing for that month", () => {
    const f = facts({
      rates: [monthly({ from: "2026-10-01" })],
      stretches: [
        { from: "2026-11-01", to: "2026-11-10" },
        { from: "2026-11-20", to: null },
      ],
    });
    expect(nextPeriod(f, [m("monthly", "2026-11-01", "2026-11-10")], TODAY)).toEqual({ kind: "monthly", month: "2026-12" });
  });

  it("with no stay at all: null", () => {
    expect(nextPeriod(facts({ stretches: [] }), [], TODAY)).toBeNull();
  });
});

describe("rateOn", () => {
  it("is the rate from the latest start on or before the day", () => {
    const rates = [monthly({ from: "2026-11-01" }), monthly({ from: "2026-11-16", amount: 2n })];
    expect(rateOn(rates, "2026-10-31")).toBeNull();
    expect(rateOn(rates, "2026-11-15")?.amount).toBe(1_200_000n);
    expect(rateOn(rates, "2026-11-16")?.amount).toBe(2n);
  });
});
