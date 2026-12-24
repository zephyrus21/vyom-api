// What returned goods are worth, and where that value goes. Money is paise, quantities thousandths, all bigint.
import type { LineOut } from "./bill-math.ts";
import { divideRound } from "./decimal.ts";

export type SoldLine = { qty: bigint; back: bigint; out: LineOut }; // back: what came back before
/** `goodsBack` and `valueBack`: the `goods` and `value` of the earlier returns, added up. */
export type SoldBill = { lines: SoldLine[]; total: bigint; short: bigint; rounded: boolean; goodsBack: bigint; valueBack: bigint };
export type BackLine = { index: number; qty: bigint };

const min = (a: bigint, b: bigint) => (a < b ? a : b);

// A figure's share of what comes back, on running totals: part after part adds up to exactly the figure.
const share = (line: SoldLine, figure: bigint, qty: bigint) =>
  divideRound(figure * (line.back + qty), line.qty) - divideRound(figure * line.back, line.qty);

/** The tax figures of the next `qty` of a line that come back. */
export function taxOf(line: SoldLine, qty: bigint) {
  const taxable = share(line, line.out.taxable, qty);
  const cgst = share(line, line.out.cgst, qty);
  const sgst = share(line, line.out.sgst, qty);
  const igst = share(line, line.out.igst, qty);
  return { taxable, cgst, sgst, igst, total: taxable + cgst + sgst + igst };
}

/** `back` names each line once, with no more than is left of it: the caller has checked that. */
export function returnFigures(b: SoldBill, back: BackLine[]) {
  const lines = back.map(({ index, qty }) => ({ index, qty, ...taxOf(b.lines[index]!, qty) }));
  const now = new Map(back.map((x) => [x.index, x.qty]));
  let soFar = 0n; // line totals of all that has come back, this return included
  let everything = true;
  b.lines.forEach((l, i) => {
    const qty = l.back + (now.get(i) ?? 0n);
    soFar += taxOf({ ...l, back: 0n }, qty).total;
    if (qty < l.qty) everything = false;
  });
  // Never above the bill's total, and exactly it at the end. The two differ from the rounded lines only on an
  // exchange's new bill, where the swapped lines were not rounded again.
  const goodsSoFar = everything ? b.total : min(b.rounded ? divideRound(soFar, 100n) * 100n : soFar, b.total);
  const goods = goodsSoFar - b.goodsBack;
  return {
    lines,
    goods,
    roundOff: goods - lines.reduce((s, l) => s + l.total, 0n),
    value: min(goodsSoFar, b.total - b.short) - b.valueBack,
    everything,
  };
}

/** The bill's udhaar and money as they stand, less what earlier returns took. */
export type Standing = { open: bigint; accountPaid: bigint; counterPaid: bigint; otherOpen: bigint };

/**
 * `Standing.counterPaid`. `paidAtCounter`: all that was paid on the bill in any way but udhaar. `earlier`: the value and
 * lost of each earlier return. `returned`: from `standingOf`, what they took off the udhaar.
 */
export function counterPaidOf(paidAtCounter: bigint, earlier: { value: bigint; lost: bigint }[], returned: bigint): bigint {
  return paidAtCounter - (earlier.reduce((s, r) => s + r.value - r.lost, 0n) - returned);
}

/**
 * Where a return's value goes: this bill's open udhaar, then what was paid; the rest was written off or let go.
 * `use` is what an exchange wants of the paid money. lowered + used + covered + give + lost = value.
 */
export function settle(value: bigint, s: Standing, use: bigint) {
  const lowered = min(value, s.open);
  const fromAccount = min(value - lowered, s.accountPaid);
  const fromCounter = min(value - lowered - fromAccount, s.counterPaid);
  const usedFromCounter = min(use, fromCounter);
  const usedFromAccount = min(use - usedFromCounter, fromAccount);
  const used = usedFromCounter + usedFromAccount;
  const covered = min(s.otherOpen, fromAccount - usedFromAccount);
  return {
    lowered,
    fromAccount,
    fromCounter,
    used,
    usedFromAccount,
    covered,
    give: fromCounter + fromAccount - used - covered,
    lost: value - lowered - fromAccount - fromCounter,
  };
}
export type Settlement = ReturnType<typeof settle>;

/**
 * What an exchange's new bill lets go (its `short`), so that nobody pays again for what was let go or written off on the
 * old one, and gets no more than that. `swapWorth`: the total of billTotals for the swap lines alone, with `against` and
 * no bill discount. `value` and `lost`: the whole return's, however much of it is swapped.
 */
export function carriedShort(swapWorth: bigint, value: bigint, { lost }: { lost: bigint }): bigint {
  const short = swapWorth - (value - lost);
  return short > 0n ? short : 0n;
}

/**
 * The figures of an exchange line that takes the first `qty` of what comes back: what was paid for it, copied. For a
 * second line swapped from the same old line, add the first one's quantity to `sold.back`.
 */
export function swapFigures(sold: SoldLine, back: BackLine, qty: bigint): LineOut {
  if (qty > back.qty) throw new RangeError("A swap takes no more than came back.");
  const { amount, lineDiscount, billDiscount, taxable, total } = sold.out;
  const tax = taxOf(sold, qty);
  // What is left after the discounts is the total where prices include tax, else the taxable value.
  const net = amount - lineDiscount - billDiscount === total ? tax.total : tax.taxable;
  const off = { lineDiscount: share(sold, lineDiscount, qty), billDiscount: share(sold, billDiscount, qty) };
  return { amount: net + off.lineDiscount + off.billDiscount, ...off, ...tax };
}
