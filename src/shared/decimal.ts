// Quantities are thousandths and money is paise, both bigint. Text is plain digits only:
// no sign, no exponent, no separators, and no more places than the column keeps.

const PLAIN = /^[0-9]+(\.[0-9]+)?$/;

function parseFixed(text: string, places: number): bigint {
  if (!PLAIN.test(text)) throw new RangeError(`Not a plain decimal: ${text}`);
  const [whole, frac = ""] = text.split(".");
  if (frac.length > places) throw new RangeError(`Too many decimal places: ${text}`);
  return BigInt(whole!) * 10n ** BigInt(places) + BigInt((frac + "0".repeat(places)).slice(0, places));
}

function formatFixed(value: bigint, places: number): string {
  const scale = 10n ** BigInt(places);
  const whole = (value / scale).toString();
  const frac = (value % scale).toString().padStart(places, "0").replace(/0+$/, "");
  return frac === "" ? whole : `${whole}.${frac}`;
}

/** '2.5' -> 2500n. Throws RangeError for anything that is not a plain decimal of up to 3 places. */
export function parseQty(text: string): bigint {
  return parseFixed(text, 3);
}

/** 2500n -> '2.5', 4000n -> '4'. */
export function formatQty(q: bigint): string {
  return formatFixed(q, 3);
}

/** '1999' -> 199900n. Throws RangeError for anything that is not a plain decimal of up to 2 places. */
export function parseMoney(text: string): bigint {
  return parseFixed(text, 2);
}

/** 199900n -> '1999.00'. */
export function formatMoney(m: bigint): string {
  return `${m / 100n}.${(m % 100n).toString().padStart(2, "0")}`;
}

/** a / b rounded to the nearest whole number, halves away from zero. */
export function divideRound(a: bigint, b: bigint): bigint {
  const sign = (a < 0n) !== (b < 0n) ? -1n : 1n;
  const x = a < 0n ? -a : a;
  const y = b < 0n ? -b : b;
  return sign * ((2n * x + y) / (2n * y));
}

/** Paise for `qty` thousandths at `price` paise each. */
export function lineValue(price: bigint, qty: bigint): bigint {
  return divideRound(price * qty, 1_000n);
}

/** The pack's price spread over its pieces, unless the piece has its own price. */
export function piecePrice(packPrice: bigint, packSize: bigint, own: bigint | null): bigint {
  return own ?? divideRound(packPrice * 1_000n, packSize);
}

/** -50n -> '-0.50'. For balances, round off and other figures that may be below zero. */
export function formatSignedMoney(m: bigint): string {
  return m < 0n ? `-${formatMoney(-m)}` : formatMoney(m);
}
