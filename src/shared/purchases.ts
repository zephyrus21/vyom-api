// What a purchase's lines cost and what is owed, and which supplier bill a payment settles.
// Money is paise and quantities thousandths, both bigint. Rates are hundredths of a percent (18% = 1800n).
import { divideRound, lineValue } from "./decimal.ts";

const HUNDRED_PERCENT = 10_000n;
const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);

export type PurchaseLineIn = { price: bigint | null; qty: bigint; gstRate: bigint }; // qty in what the price is for
export type PurchaseLineOut = { net: bigint; gst: bigint; total: bigint; value: bigint | null };

export function purchaseTotals(
  lines: PurchaseLineIn[],
  o: { pricesWithGst: boolean; costWithGst: boolean; discount: bigint; charges: bigint; typedTotal: bigint | null },
): { lines: PurchaseLineOut[]; sum: bigint; rounding: bigint; owed: bigint; final: boolean } {
  // Before the discount, each priced line as goods without GST and the GST on them.
  const before = lines.map((l) => {
    if (l.price === null) return null;
    const amount = lineValue(l.price, l.qty);
    if (!o.pricesWithGst) return { net: amount, gst: divideRound(amount * l.gstRate, HUNDRED_PERCENT) };
    const net = divideRound(amount * HUNDRED_PERCENT, HUNDRED_PERCENT + l.gstRate);
    return { net, gst: amount - net };
  });

  // The discount is before GST: one amount, spread over the priced lines by their goods value.
  // Running totals make the shares add up to it exactly, and none exceeds its line.
  const goods = sum(before.flatMap((b) => (b ? [b.net] : [])));
  const discount = o.discount < 0n ? 0n : o.discount > goods ? goods : o.discount;
  const share = lines.map(() => 0n);
  let running = 0n;
  let given = 0n;
  before.forEach((b, i) => {
    if (!b) return;
    running += b.net;
    const upTo = goods === 0n ? 0n : divideRound(running * discount, goods);
    share[i] = upTo - given;
    given = upTo;
  });

  const out: PurchaseLineOut[] = lines.map((l, i) => {
    const b = before[i];
    if (!b) return { net: 0n, gst: 0n, total: 0n, value: null };
    const net = b.net - share[i]!;
    // GST on what is left. Without a discount, what was printed: price x quantity stays exact.
    const gst = share[i] === 0n ? b.gst : divideRound(net * l.gstRate, HUNDRED_PERCENT);
    const total = net + gst;
    return { net, gst, total, value: o.costWithGst ? total : net };
  });

  const total = sum(out.map((l) => l.total)) + o.charges;
  const final = out.every((l) => l.value !== null);
  const owed = o.typedTotal ?? total;
  return { lines: out, sum: total, rounding: final ? owed - total : 0n, owed, final };
}

export type BillEntry = { id: string; date: string; seq: number; amount: bigint };
export type ReturnEntry = { billId: string; amount: bigint };
export type PaymentEntry = { seq: number; amount: bigint; picks: string[] };

// Own returns lower a bill first, then picks; then everything left pays the oldest bill by date, then by seq.
// What is left is the advance. Dates are YYYY-MM-DD, so they compare as text.
export function payBills(
  bills: BillEntry[],
  returns: ReturnEntry[],
  payments: PaymentEntry[],
): { left: Map<string, bigint>; advance: bigint } {
  const byAge = (a: BillEntry, b: BillEntry) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq);
  const owed = new Map(bills.map((b) => [b.id, b.amount]));
  const byId = new Map(bills.map((b) => [b.id, b]));
  const take = (id: string, want: bigint) => {
    const now = owed.get(id);
    if (now === undefined) return 0n;
    const paid = want < now ? want : now;
    owed.set(id, now - paid);
    return paid;
  };

  let free = 0n;
  for (const r of returns) free += r.amount - take(r.billId, r.amount);

  for (const p of [...payments].sort((a, b) => a.seq - b.seq)) {
    let rest = p.amount;
    for (const b of p.picks.map((id) => byId.get(id)).filter((b) => b !== undefined).sort(byAge)) rest -= take(b.id, rest);
    free += rest;
  }

  for (const b of [...bills].sort(byAge)) free -= take(b.id, free);
  return { left: owed, advance: free };
}

export const dueState = (left: bigint, due: string | null, today: string): "paid" | "unpaid" | "overdue" =>
  left <= 0n ? "paid" : due !== null && due < today ? "overdue" : "unpaid";

export type SupplierEntryKind =
  | "opening" | "purchase" | "payment" | "payment_undone" | "return" | "money_back" | "return_undone" | "money_back_undone";
export type SupplierEntryIn = {
  kind: SupplierEntryKind;
  amount: bigint; // signed: + is owed
  seq: number;
  onDate: string;
  purchaseId: string | null;
  paymentId: string | null;
};

// Which bills one supplier's entries leave owed. A purchase's bill is the sum of its 'purchase' entries, its own returns
// the sum of the return and money-back entries of that purchase, a payment what is left of it after its undoing, and the
// opening amount the bill "opening". `dates` holds each purchase's bill date, `picks` the bills of each payment.
// The balance is the sum of the entries, and always equals what is left less the advance: a bill below zero is money in
// hand that pays other bills, and returns below zero (money back worth more than the goods after a corrected price) are
// owed on their own purchase again.
export function settleSupplier(entries: SupplierEntryIn[], dates: Map<string, string>, picks: Map<string, string[]>) {
  const bills = new Map<string, BillEntry>();
  const lowered = new Map<string, bigint>();
  const paid = new Map<string, PaymentEntry>();
  const billOf = (id: string, date: string, seq: number) => {
    let b = bills.get(id);
    if (!b) bills.set(id, (b = { id, date, seq, amount: 0n }));
    return b;
  };
  let balance = 0n;
  for (const e of [...entries].sort((a, b) => a.seq - b.seq)) {
    balance += e.amount;
    if (e.kind === "opening") billOf("opening", e.onDate, e.seq).amount += e.amount;
    else if (e.kind === "payment" || e.kind === "payment_undone") {
      const p = paid.get(e.paymentId!) ?? { seq: e.seq, amount: 0n, picks: picks.get(e.paymentId!) ?? [] };
      p.amount -= e.amount;
      paid.set(e.paymentId!, p);
    } else {
      const b = billOf(e.purchaseId!, dates.get(e.purchaseId!)!, e.seq);
      if (e.kind === "purchase") b.amount += e.amount;
      else lowered.set(b.id, (lowered.get(b.id) ?? 0n) - e.amount);
    }
  }

  const returns: ReturnEntry[] = [];
  for (const b of bills.values()) {
    const r = lowered.get(b.id) ?? 0n;
    if (r > 0n) returns.push({ billId: b.id, amount: r });
    else b.amount -= r;
    if (b.amount < 0n) {
      returns.push({ billId: "", amount: -b.amount }); // no bill's own: free for any
      b.amount = 0n;
    }
  }
  const list = [...bills.values()];
  return { bills: list, balance, ...payBills(list, returns, [...paid.values()]) };
}

// What `qty` of a purchase line is worth when it goes back: its share of the line's total, which has discount and GST in.
// `before`: what already went back of the line, and what that was worth, so that the last piece takes the rest.
export const returnValue = (total: bigint, size: bigint, before: { qty: bigint; value: bigint }, qty: bigint): bigint => {
  const value = divideRound(total * (before.qty + qty), size) - before.value;
  return value > 0n ? value : 0n;
};
