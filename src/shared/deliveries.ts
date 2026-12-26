// What goods cost, from the deliveries they came from. Quantities are base thousandths (pieces for a product with packs),
// money is paise.
import { divideRound } from "./decimal.ts";

export type Part = { qty: bigint; size: bigint; value: bigint | null }; // value null: waiting, closed or unknown price

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

/** Rounded once. `each` = the figure saved on the line per what was sold; `final` false while a part waits or has no price. */
export function costOf(parts: (Part & { final: boolean })[], each: { figure: bigint | null; per: bigint }): { cost: bigint | null; final: boolean } {
  // The sum as one fraction.
  let num = 0n;
  let den = 1n;
  let final = true;
  for (const p of parts) {
    if (p.qty === 0n) continue;
    if (!p.final) final = false;
    let a: bigint;
    let b: bigint;
    if (p.value !== null) [a, b] = [p.value * p.qty, p.size];
    else if (each.figure !== null) [a, b] = [each.figure * p.qty, each.per];
    else return { cost: null, final: false };
    num = num * b + a * den;
    den *= b;
    const g = gcd(num < 0n ? -num : num, den);
    num /= g;
    den /= g;
  }
  return { cost: divideRound(num, den), final };
}
