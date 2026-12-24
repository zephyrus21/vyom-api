// Shared stock rules. Quantities are thousandths (bigint), dates are 'YYYY-MM-DD' in the shop's timezone.

import { formatQty, parseQty } from "./decimal.ts";

export type StockStatus = "out" | "low" | "ok";
export type ExpiryStatus = "none" | "fresh" | "expiring" | "expired";
export type BatchQty = { packs: bigint; loose: bigint; expiryDate: string | null };

const DAY_MS = 86_400_000;

/** The calendar date in `timezone` as 'YYYY-MM-DD', built from the parts so no locale's layout matters. */
export function todayIn(timezone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Good through its own date, expired from the day after. Untracked or undated stock is `none`. */
export function expiryStatus(date: string | null, tracks: boolean, today: string, soonDays: number): ExpiryStatus {
  if (!tracks || date === null) return "none";
  const days = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS;
  if (days < 0) return "expired";
  return days <= soonDays ? "expiring" : "fresh";
}

/** Stock that may be sold today: every batch that is not expired. */
export function sellable(batches: BatchQty[], tracks: boolean, today: string): { packs: bigint; loose: bigint } {
  let packs = 0n;
  let loose = 0n;
  for (const b of batches) {
    // 'YYYY-MM-DD' strings compare in date order, and a batch is expired from the day after its date.
    if (tracks && b.expiryDate !== null && b.expiryDate < today) continue;
    packs += b.packs;
    loose += b.loose;
  }
  return { packs, loose };
}

/**
 * Out when nothing is left. Low when sellable stock, in packs, is at or below the level.
 * Loose pieces count as part of a pack. Everything is thousandths, so the comparison
 * multiplies both sides by packSize instead of dividing: packs + loose / packSize <= level.
 */
export function stockStatus(s: { packs: bigint; loose: bigint }, packSize: bigint | null, level: bigint): StockStatus {
  if (s.packs + s.loose === 0n) return "out";
  const size = packSize ?? 1_000n; // no packs: one unit is 1000 thousandths
  return s.packs * size + s.loose * 1_000n <= level * size ? "low" : "ok";
}

/** '2 box + 40 pcs'. Compares quantities, so '0.000' counts as zero, and prints them normalised. */
export function stockText(s: { packs: string; loose: string }, unit: string, pieceUnit: string | null): string {
  const packs = parseQty(s.packs);
  const loose = parseQty(s.loose);
  const parts: string[] = [];
  if (packs !== 0n || loose === 0n) parts.push(`${formatQty(packs)} ${unit}`);
  if (pieceUnit !== null && loose !== 0n) parts.push(`${formatQty(loose)} ${pieceUnit}`);
  return parts.join(" + ");
}

/** True when the quantity is a whole number of units. */
export function wholeUnits(qty: bigint): boolean {
  return qty % 1_000n === 0n;
}

/** 1 April that began the financial year of this shop date (YYYY-MM-DD). Bill numbers start again on it. */
export const financialYearStart = (date: string): string =>
  `${Number(date.slice(0, 4)) - (date.slice(5, 7) < "04" ? 1 : 0)}-04-01`;

/** The financial year of this shop date as bill numbers write it: '2627' for 1 April 2026 to 31 March 2027. */
export const financialYear = (date: string): string => {
  const year = Number(financialYearStart(date).slice(0, 4));
  return [year, year + 1].map((y) => String(y % 100).padStart(2, "0")).join("");
};
