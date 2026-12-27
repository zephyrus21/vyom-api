// What a person has earned in a period, and what is still to put right. Money is paise and days are halves, both bigint.
// A month's salary and deduction are each one sum of integers, divided once and rounded half up: nothing is rounded per day.
import { divideRound } from "./decimal.ts";

export type Mark = "present" | "half" | "off" | "holiday";
export type Rate = { from: string; kind: "monthly" | "daily"; amount: bigint; daysOff: bigint /* halves */; holidaysPaid: boolean };
export type Stretch = { from: string; to: string | null };
export type Facts = { rates: Rate[]; stretches: Stretch[]; marks: ReadonlyMap<string, Mark> };
export type Earned = {
  days: number; present: number; half: number; off: number; holiday: number; unmarked: number;
  paidOff: bigint /* halves */; beyond: bigint /* halves */; salary: bigint; deduction: bigint; earned: bigint;
};

const DAY_MS = 86_400_000;
const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
const sign = (x: bigint) => (x > 0n ? 1 : x < 0n ? -1 : 0);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b; // a >= 0, b > 0
// Stepping through years of days is most of the pay screen's work: within a month only the day of the month changes.
const addDays = (day: string, n: number) => {
  const d = Number(day.slice(8)) + n;
  if (d >= 1 && d <= 28) return day.slice(0, 8) + (d < 10 ? `0${d}` : d);
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
};
const monthOf = (day: string) => day.slice(0, 7);
const daysInMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};

/** The rate that holds on `day`: the one that started latest, on or before it. */
export function rateOn(rates: Rate[], day: string): Rate | null {
  let best: Rate | null = null;
  for (const r of rates) if (r.from <= day && (best === null || r.from > best.from)) best = r;
  return best;
}

const stretchOf = (f: Facts, day: string) => f.stretches.find((s) => s.from <= day && (s.to === null || day <= s.to)) ?? null;

type Day = { date: string; rate: Rate; mark: Mark | null };

/** The days in [from, to] that count: inside a stay, and on or after the first rate. */
function countedDays(f: Facts, from: string, to: string): Day[] {
  const out: Day[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const rate = rateOn(f.rates, day);
    if (rate && stretchOf(f, day)) out.push({ date: day, rate, mark: f.marks.get(day) ?? null });
  }
  return out;
}

function tally(days: Day[]) {
  const n = (m: Mark | null) => days.filter((d) => d.mark === m).length;
  return { days: days.length, present: n("present"), half: n("half"), off: n("off"), holiday: n("holiday"), unmarked: n(null) };
}

export function monthEarns(f: Facts, month: string): Earned {
  const D = BigInt(daysInMonth(month));
  const days = countedDays(f, `${month}-01`, `${month}-${String(daysInMonth(month)).padStart(2, "0")}`);
  const c = tally(days);
  // The rate of the last counted day gives the paid days off, prorated to the days counted. A month marked only off or on holiday has none.
  const last = days.at(-1);
  const paidOff = !last || (c.unmarked === 0 && c.present === 0 && c.half === 0) ? 0n : ceilDiv(last.rate.daysOff * BigInt(days.length), D);

  // Days off in date order: the first halves are paid, the rest is worth its own day's rate.
  let pool = paidOff;
  let beyond = 0n;
  let deductionSum = 0n;
  for (const d of days) {
    const halves = d.mark === "off" ? 2n : d.mark === "half" ? 1n : 0n;
    const used = halves < pool ? halves : pool;
    pool -= used;
    beyond += halves - used;
    deductionSum += d.rate.amount * (halves - used);
  }
  const salary = divideRound(sum(days.map((d) => d.rate.amount)), D);
  const deduction = divideRound(deductionSum, 2n * D);
  return { ...c, paidOff, beyond, salary, deduction, earned: salary - deduction };
}

/** Daily pay over a period of daily rates: present the rate, a half day half of it, nothing for a day off or unmarked. */
export function daysEarn(f: Facts, from: string, to: string): Earned {
  const days = countedDays(f, from, to);
  if (days.some((d) => d.rate.kind === "monthly")) throw new RangeError("daysEarn: a monthly rate has no daily pay");
  let twice = 0n; // twice the pay, so the halves are summed before the one division
  for (const d of days) {
    if (d.mark === "present") twice += 2n * d.rate.amount;
    else if (d.mark === "half") twice += d.rate.amount;
    else if (d.mark === "holiday" && d.rate.holidaysPaid) twice += 2n * d.rate.amount;
  }
  const earned = divideRound(twice, 2n);
  return { ...tally(days), paidOff: 0n, beyond: 0n, salary: earned, deduction: 0n, earned };
}

/** What is still to be put right: never offers what was let go, up to that amount in that direction. */
export function openDifference(now: bigint, earned: bigint, settled: bigint[], letGo: bigint[]): bigint {
  const raw = now - earned - sum(settled);
  const s = sign(raw);
  const rest = raw - sum(letGo.filter((x) => sign(x) === s));
  return s > 0 ? (rest > 0n ? rest : 0n) : rest < 0n ? rest : 0n;
}

/** The total to pay, rounded half up to the rupee. `total` is before any advance is taken back; it may be below zero. */
export function payslipTotal(earned: bigint, lines: bigint[]): { rounding: bigint; total: bigint } {
  const sumOf = earned + sum(lines);
  const x = sumOf + 50n;
  const total = x - (((x % 100n) + 100n) % 100n);
  return { rounding: total - sumOf, total };
}

/** The next payslip to make: a month, or a daily period, from the earliest counted day that no live payslip covers. */
export function nextPeriod(
  f: Facts,
  live: { kind: "monthly" | "daily"; from: string; to: string }[],
  today: string,
): { kind: "monthly"; month: string } | { kind: "daily"; from: string; lastTo: string } | null {
  const first = f.stretches.map((s) => s.from).sort()[0];
  if (first === undefined) return null;
  // Days are asked in order: the period that covered the last one usually covers this one.
  let last: (typeof live)[number] | undefined;
  const holds = (p: (typeof live)[number], day: string) => p.from <= day && day <= p.to;
  const coveredBy = (day: string) => (last && holds(last, day)) || (last = live.find((p) => holds(p, day))) !== undefined;
  const monthlyDone = (month: string) => live.some((p) => p.kind === "monthly" && monthOf(p.from) === month);
  const open = countedDays(f, first, today).find(
    (d) => !coveredBy(d.date) && !(d.rate.kind === "monthly" && monthlyDone(monthOf(d.date))),
  );
  if (!open) return null;
  if (open.rate.kind === "monthly") return { kind: "monthly", month: monthOf(open.date) };

  // A daily period stops at today, the day before a change to monthly, the end of the stay, and the next live payslip.
  const change = f.rates.filter((r) => r.kind === "monthly" && r.from > open.date).map((r) => addDays(r.from, -1)).sort()[0];
  const stayEnd = stretchOf(f, open.date)?.to ?? today;
  const nextLive = live.filter((p) => p.from > open.date).map((p) => addDays(p.from, -1)).sort()[0];
  const ends = [today, stayEnd, change, nextLive].filter((x): x is string => x !== undefined);
  return { kind: "daily", from: open.date, lastTo: ends.sort()[0] as string };
}
