// The only place bill figures are worked out. Money is paise, quantities are thousandths,
// rates and percentages are hundredths of a percent (18% = 1800n). All bigint, never floating point.
import { divideRound, lineValue } from "./decimal.ts";

export type Discount = { kind: "percent"; value: bigint } | { kind: "amount"; value: bigint } | null;
export type LineIn = { price: bigint; qty: bigint; gstRate: bigint; discount: Discount };
export type LineOut = {
  amount: bigint;
  lineDiscount: bigint;
  billDiscount: bigint;
  taxable: bigint;
  cgst: bigint;
  sgst: bigint;
  igst: bigint;
  total: bigint;
};
export type BillKind = "gst" | "normal" | "supply"; // supply = composition scheme

const HUNDRED_PERCENT = 10_000n;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const sum = <T>(items: T[], f: (item: T) => bigint) => items.reduce((s, item) => s + f(item), 0n);

// Never more than `base`, never below zero.
function discountOn(base: bigint, d: Discount): bigint {
  if (d === null || d.value <= 0n) return 0n;
  return d.kind === "amount" ? min(d.value, base) : divideRound(base * min(d.value, HUNDRED_PERCENT), HUNDRED_PERCENT);
}

// subtotal: quantity x price of every line, before any discount. discount: line and bill discounts together.
// taxable: the value tax is charged on. total: what is to be paid, after roundOff.
//   gst, prices include GST:    subtotal - discount = taxable + tax;  total = subtotal - discount + roundOff
//   gst, prices without GST:    subtotal - discount = taxable;        total = taxable + tax + roundOff
//   normal and supply (no tax): subtotal - discount = taxable;        total = taxable + roundOff
// With prices that include GST, subtotal and discount are therefore figures with tax in them.
export function billTotals(
  lines: LineIn[],
  o: { kind: BillKind; pricesIncludeGst: boolean; interstate: boolean; discount: Discount; roundOff: boolean },
) {
  const priced = lines.map((l) => {
    const amount = lineValue(l.price, l.qty);
    const lineDiscount = discountOn(amount, l.discount);
    return { amount, lineDiscount, net: amount - lineDiscount, gstRate: l.gstRate };
  });
  const netTotal = sum(priced, (l) => l.net);
  const billDiscount = discountOn(netTotal, o.discount);

  // Split on running totals: the shares add up exactly, and none exceeds its line or falls below zero.
  let running = 0n;
  let given = 0n;
  const out: LineOut[] = priced.map(({ amount, lineDiscount, net, gstRate }) => {
    running += net;
    const upTo = netTotal === 0n ? 0n : divideRound(running * billDiscount, netTotal);
    const share = upTo - given;
    given = upTo;

    const left = net - share;
    let taxable = left;
    let tax = 0n;
    if (o.kind === "gst") {
      if (o.pricesIncludeGst) {
        taxable = divideRound(left * HUNDRED_PERCENT, HUNDRED_PERCENT + gstRate);
        tax = left - taxable;
      } else {
        tax = divideRound(left * gstRate, HUNDRED_PERCENT);
      }
    }
    const igst = o.interstate ? tax : 0n;
    const sgst = (tax - igst) / 2n;
    const cgst = tax - igst - sgst; // the odd paisa
    return { amount, lineDiscount, billDiscount: share, taxable, cgst, sgst, igst, total: taxable + tax };
  });

  const before = sum(out, (l) => l.total);
  const roundOff = o.roundOff ? divideRound(before, 100n) * 100n - before : 0n;
  return {
    lines: out,
    subtotal: sum(out, (l) => l.amount),
    discount: sum(out, (l) => l.lineDiscount + l.billDiscount),
    taxable: sum(out, (l) => l.taxable),
    cgst: sum(out, (l) => l.cgst),
    sgst: sum(out, (l) => l.sgst),
    igst: sum(out, (l) => l.igst),
    roundOff,
    total: before + roundOff,
  };
}

/** The tax summary of an invoice: one row per HSN and rate. */
export function hsnSummary(lines: (LineOut & { hsn: string; gstRate: bigint })[]) {
  const rows = new Map<string, { hsn: string; gstRate: bigint; taxable: bigint; cgst: bigint; sgst: bigint; igst: bigint }>();
  for (const { hsn, gstRate, taxable, cgst, sgst, igst } of lines) {
    const key = `${hsn}|${gstRate}`;
    const row = rows.get(key) ?? { hsn, gstRate, taxable: 0n, cgst: 0n, sgst: 0n, igst: 0n };
    row.taxable += taxable;
    row.cgst += cgst;
    row.sgst += sgst;
    row.igst += igst;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => a.hsn.localeCompare(b.hsn) || Number(a.gstRate - b.gstRate));
}

const ONES = [
  "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve",
  "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen",
];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

// Indian grouping: crore, lakh, thousand, hundred. Above 999 crore the crores are worded the same way.
function words(n: bigint): string {
  for (const [size, name] of [[10_000_000n, "Crore"], [100_000n, "Lakh"], [1_000n, "Thousand"], [100n, "Hundred"]] as const) {
    if (n >= size) return [words(n / size), name, words(n % size)].filter(Boolean).join(" ");
  }
  const i = Number(n);
  return i < 20 ? ONES[i]! : [TENS[Math.floor(i / 10)], ONES[i % 10]].filter(Boolean).join(" ");
}

/** For an invoice's "Amount in words" line. `paise` is not below zero. */
export function amountInWords(paise: bigint): string {
  const rupees = paise / 100n;
  const rest = paise % 100n;
  const tail = rest === 0n ? "" : ` and ${words(rest)} ${rest === 1n ? "Paisa" : "Paise"}`;
  return `${words(rupees) || "Zero"} ${rupees === 1n ? "Rupee" : "Rupees"}${tail} Only`;
}
