// Loyalty arithmetic: points earned, what they are worth, the birthday and anniversary offer, and what a return does to
// a bill's points. Money is paise (bigint), percentages hundredths of a percent, dates text as the shop reads them.
import type { z } from "zod";
import type { occasion } from "./customer-schemas.ts";
import { divideRound } from "./decimal.ts";
import { taxOf, type BackLine, type SoldBill } from "./returns.ts";

export type Occasion = z.infer<typeof occasion>;
export type LoyaltySettings = {
  enabled: boolean;
  earnPoints: number;
  earnPer: bigint;
  pointsPerRupee: number;
  minPoints: number;
  offerPercent: bigint;
  offerCap: bigint;
};

const earnedAt = (paid: bigint, earnPoints: number, earnPer: bigint): number =>
  paid <= 0n || earnPer <= 0n ? 0 : Number(paid / earnPer) * earnPoints;

/** `paid`: the bill's total less what was let go. */
export function pointsEarned(paid: bigint, s: LoyaltySettings): number {
  return s.enabled ? earnedAt(paid, s.earnPoints, s.earnPer) : 0;
}

/** What `points` take off a bill: nothing below the fewest that can be used. Rounded down to the paisa. */
export function pointsValue(points: number, s: LoyaltySettings): bigint {
  if (!s.enabled || points <= 0 || points < s.minPoints) return 0n;
  return (BigInt(points) * 100n) / BigInt(s.pointsPerRupee);
}

/** The points that `value` takes, rounded up: what is burned. Never more than pointsValue was given. */
export function pointsFor(value: bigint, s: LoyaltySettings): number {
  return Number((value * BigInt(s.pointsPerRupee) + 99n) / 100n);
}

const day = (date: string, plus: number) => new Date(Date.parse(date) + plus * 86_400_000).toISOString().slice(0, 10);

/** The "MM-DD" that fall in the `days` days that start at `today`. 29 February falls on the 28th in other years. */
export function occasionDays(today: string, days: number): string[] {
  return Array.from({ length: days }, (_, i) => day(today, i)).flatMap((date) => {
    const md = date.slice(5);
    return md === "02-28" && day(date, 1).slice(5) === "03-01" ? [md, "02-29"] : [md];
  });
}

// The same day of the month `months` later, or that month's last day.
function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0));
  if (d < last.getUTCDate()) last.setUTCDate(d);
  return last.toISOString().slice(0, 10);
}

/** A customer's dates as "MM-DD", the day each was typed or changed, and the day each last gave the offer. */
export type Dates = {
  birthday: string | null;
  anniversary: string | null;
  birthdaySetOn: string | null;
  anniversarySetOn: string | null;
  birthdayGivenOn: string | null;
  anniversaryGivenOn: string | null;
};

/**
 * The offer due today, a birthday before an anniversary. A date counts from the day after it was typed or changed, and
 * each of the two is not given again until 11 months have passed.
 */
export function offerDue(c: Dates, today: string): Occasion | null {
  const todays = occasionDays(today, 1);
  const due = (md: string | null, setOn: string | null, givenOn: string | null) =>
    md !== null && todays.includes(md) && setOn !== null && setOn < today && (givenOn === null || today >= addMonths(givenOn, 11));
  if (due(c.birthday, c.birthdaySetOn, c.birthdayGivenOn)) return "birthday";
  return due(c.anniversary, c.anniversarySetOn, c.anniversaryGivenOn) ? "anniversary" : null;
}

/** What a swap line brought with it: the old line's share of that bill's points. */
export type CarriedPoints = { used: number; earned: number };

/**
 * The points of a bill. `used` and `earned`: in all. `carried`: by bill line, what a swap line brought, null for any
 * other line. The rest of `used` and `earned` belongs to those other lines, `earned` at the shop's rate of the bill's
 * day on `paid`, what was paid for them alone (the total less what was let go, where no line is a swap).
 */
export type BillPoints = { used: number; earned: number; earnPoints: number; earnPer: bigint; paid: bigint; carried: (CarriedPoints | null)[] };

/**
 * What a return of `back` does to a bill's points: `back` used points to give back, `taken` earned points to take back.
 * A swap line moves its own carried points, by quantity and at no rate. For the other lines, used points follow the
 * goods by their worth before the bill's discounts, and earned points are worked out again on what is left to have been
 * paid. All on running totals: when everything is back, all are.
 */
export function returnPoints(b: SoldBill, p: BillPoints, back: BackLine[]): { back: number; taken: number } {
  if (back.length === 0) return { back: 0, taken: 0 };
  const now = new Map(back.map((x) => [x.index, x.qty]));
  const used = p.carried.reduce((n, c) => n - (c?.used ?? 0), p.used);
  const earned = p.carried.reduce((n, c) => n - (c?.earned ?? 0), p.earned);
  const state = (after: boolean) => {
    let given = 0;
    let kept = 0;
    let worth = 0n;
    let all = 0n;
    let goods = 0n;
    let anyBack = false;
    let anyLeft = false;
    b.lines.forEach((l, i) => {
      const qty = l.back + (after ? (now.get(i) ?? 0n) : 0n);
      const c = p.carried[i];
      if (c) {
        const part = (points: number) => Number(divideRound(BigInt(points) * qty, l.qty));
        given += part(c.used);
        kept += c.earned - part(c.earned);
        return;
      }
      const net = l.out.amount - l.out.lineDiscount;
      worth += divideRound(net * qty, l.qty);
      all += net;
      goods += taxOf({ ...l, back: 0n }, qty).total;
      if (qty > 0n) anyBack = true;
      if (qty < l.qty) anyLeft = true;
    });
    if (!anyLeft) return { given: given + used, kept };
    if (b.rounded) goods = divideRound(goods, 100n) * 100n;
    return {
      given: given + (all === 0n ? 0 : Number(divideRound(BigInt(used) * worth, all))),
      // Never more than the bill carries.
      kept: kept + (anyBack ? Math.min(earned, earnedAt(p.paid - goods, p.earnPoints, p.earnPer)) : earned),
    };
  };
  const before = state(false);
  const after = state(true);
  return { back: after.given - before.given, taken: before.kept - after.kept };
}
