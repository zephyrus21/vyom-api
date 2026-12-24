// A customer's account. A positive amount adds to what is owed, a negative one takes from it.
// The balance is the sum of the entries; below zero the shop holds the customer's money.
export type EntryType =
  | "opening" // + owed from before Vyom
  | "bill" // + the udhaar part of a bill (billId)
  | "payment" // - money received against the balance
  | "write_off" // - forgiven, open refunds first, then the oldest debts
  | "bill_cancel" // - the whole udhaar part of a cancelled bill (billId)
  | "reversal" // opposite sign to the entry it reverses (a payment, write-off or opening), part or all of it.
  // billId: the cancelled bill when a cancel writes it (only write-offs), otherwise null.
  | "credit_used" // + held credit spent on a bill (billId). Not a debt: it is taken from the credit at once
  | "credit_kept" // - money paid at the counter for a cancelled bill (billId), put on the account
  | "refund" // + credit handed back in money
  | "return" // - the open and the paid part of a bill's udhaar that came back (billId, returnId)
  | "return_used"; // + what of that paid part went into the new bill of an exchange (billId = new bill, returnId)

export type Entry = {
  id: string;
  type: EntryType;
  amount: bigint;
  billId: string | null;
  reverses: string | null;
  returnId?: string | null; // the return that wrote it
  on: string; // shop date, YYYY-MM-DD
  at: string; // time of writing; one format for all, so that text order is time order
};

type Debt = { entry: Entry; left: bigint; paid: bigint };
type Forgiven = { debt: Debt; writeOffId: string; amount: bigint };

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const abs = (a: bigint) => (a < 0n ? -a : a);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
// A refund is money already handed out, so it is covered before anything else is.
const refundFirst = (d: Debt) => (d.entry.type === "refund" ? 0 : 1);
const byAge = (a: Debt, b: Debt) =>
  refundFirst(a) - refundFirst(b) || compare(a.entry.on, b.entry.on) || compare(a.entry.at, b.entry.at) || compare(a.entry.id, b.entry.id);

// Order of replay, whatever order the entries come in: by `at`; at equal `at`, by rank, then id:
//   credit_used, return_used: the money is spent before the same sale's udhaar, or other bills, can take it;
//   bill_cancel: what a cancel frees is there before anything is handed out of it;
//   refund: the debt exists before the credit_kept written with it arrives, so that this pays the refund
//     and not an older bill;
//   then the rest.
// The first and third also hold when the two were stamped apart: the entry that must come first moves
// back to the time of its partner on the same bill, or of the same return.
function inOrder(entries: Entry[]) {
  const keyOf = (e: Entry) => e.returnId ?? e.billId; // a bill can have several returns
  const timesOf = (type: EntryType) => new Map(entries.filter((e) => e.type === type).map((e) => [keyOf(e), e.at]));
  const partner: Partial<Record<EntryType, Map<string | null, string>>> = {
    credit_used: timesOf("bill"),
    refund: timesOf("credit_kept"),
    return_used: timesOf("return"),
  };
  const at = (e: Entry) => {
    const other = partner[e.type]?.get(keyOf(e));
    return other !== undefined && other < e.at ? other : e.at;
  };
  const ranks: Partial<Record<EntryType, number>> = { credit_used: 0, return_used: 0, bill_cancel: 1, refund: 2 };
  const rank = (e: Entry) => ranks[e.type] ?? 3;
  return [...entries].sort((a, b) => compare(at(a), at(b)) || rank(a) - rank(b) || compare(a.id, b.id));
}

// Goes through the account in the order it happened, so that a write-off stays on the debts it forgave then.
function replay(entries: Entry[]) {
  const types = new Map(entries.map((e) => [e.id, e.type]));
  let debts: Debt[] = []; // in the order they are cleared: refunds, then the oldest
  let forgiven: Forgiven[] = [];
  let pool = 0n; // the customer's money not yet covering a debt; below zero: spent but no longer there

  const settle = () => {
    for (const d of debts) {
      if (pool <= 0n) break;
      const use = min(pool, d.left);
      d.left -= use;
      d.paid += use;
      pool -= use;
    }
  };

  for (const e of inOrder(entries)) {
    const amount = abs(e.amount);
    if (e.type === "credit_used" || e.type === "return_used") {
      pool -= amount;
    } else if (e.type === "opening" || e.type === "bill" || e.type === "refund") {
      debts.push({ entry: e, left: amount, paid: 0n });
      debts.sort(byAge);
    } else if (e.type === "payment" || e.type === "credit_kept") {
      pool += amount;
    } else if (e.type === "write_off") {
      let rest = amount;
      for (const debt of debts) {
        const take = min(rest, debt.left);
        if (take === 0n) continue;
        debt.left -= take;
        rest -= take;
        forgiven.push({ debt, writeOffId: e.id, amount: take });
      }
      pool += rest;
    } else if (e.type === "bill_cancel") {
      // The debt goes. What had been paid towards it is free for the other debts; what had been
      // written off is not, and the reversals written with the cancel say how much that was.
      const gone = debts.filter((d) => d.entry.type === "bill" && d.entry.billId === e.billId);
      const reversals = entries.filter((r) => r.type === "reversal" && r.billId === e.billId);
      pool += amount - gone.reduce((s, d) => s + d.left, 0n) - reversals.reduce((s, r) => s + abs(r.amount), 0n);
      debts = debts.filter((d) => !gone.includes(d));
      forgiven = forgiven.filter((f) => !gone.includes(f.debt));
    } else if (e.type === "return") {
      // The open part of the bill's debt goes first; what had been paid towards it is free for the other debts.
      const debt = debts.find((d) => d.entry.type === "bill" && d.entry.billId === e.billId)!;
      const open = min(amount, debt.left);
      debt.left -= open;
      debt.paid -= min(amount - open, debt.paid);
      pool += amount - open;
    } else if (e.billId === null) {
      // a reversal with a billId belongs to a cancel and is dealt with at its bill_cancel
      let rest = amount;
      const target = types.get(e.reverses!);
      if (target === "write_off") {
        const own = forgiven.filter((f) => f.writeOffId === e.reverses).reverse(); // newest debt first
        for (const f of own) {
          const take = min(rest, f.amount);
          f.amount -= take;
          f.debt.left += take;
          rest -= take;
        }
        pool -= rest;
      } else if (target === "opening") {
        const debt = debts.find((d) => d.entry.id === e.reverses)!;
        const open = min(rest, debt.left);
        debt.left -= open;
        const paid = min(rest - open, debt.paid);
        debt.paid -= paid;
        pool += rest - open; // what had covered the reversed part
      } else {
        // a payment: take back the unused money first, then reopen the newest debts it had cleared
        const unused = pool > 0n ? min(rest, pool) : 0n;
        pool -= unused;
        rest -= unused;
        for (const d of [...debts].reverse()) {
          const take = min(rest, d.paid);
          d.paid -= take;
          d.left += take;
          rest -= take;
        }
        pool -= rest; // spent as credit on a bill
      }
    }
    settle();
  }
  return { debts, forgiven: forgiven.filter((f) => f.amount > 0n), unbacked: pool < 0n ? -pool : 0n };
}

/**
 * What is owed, which debts are still open (in the order they are cleared: refunds first, then oldest first) and how much of each debt was written off.
 * `unbacked` is credit spent on bills that is no longer there, because a payment behind it was reversed. It is
 * in the balance but in no open debt. It is 0 normally: a reversal that would raise it must be refused.
 */
export function accountOf(entries: Entry[]) {
  const { debts, forgiven, unbacked } = replay(entries);
  const writtenOff = new Map<string, bigint>(); // by debt entry id
  for (const f of forgiven) writtenOff.set(f.debt.entry.id, (writtenOff.get(f.debt.entry.id) ?? 0n) + f.amount);
  return {
    balance: entries.reduce((s, e) => s + e.amount, 0n),
    open: debts
      .filter((d) => d.left > 0n)
      .map((d) => ({ entryId: d.entry.id, billId: d.entry.billId, left: d.left, since: d.entry.on })),
    writtenOff,
    unbacked,
  };
}

/**
 * The bills whose udhaar this write-off still forgives. Reversing a write-off that forgave a bill with a return must be
 * refused, or goods that came back could be owed for again.
 */
export function billsForgivenBy(entries: Entry[], writeOffId: string): string[] {
  const { forgiven } = replay(entries);
  return forgiven.filter((f) => f.writeOffId === writeOffId && f.debt.entry.type === "bill").map((f) => f.debt.entry.billId!);
}

/**
 * A bill's udhaar as the account has it now, earlier returns taken off: what is open, what was paid since, what was
 * written off. `returned` is all that returns took off it (lowered + fromAccount). `otherOpen` is what is owed
 * elsewhere. Only a walk-in's bill has no entries: a deleted customer's are still passed (only keeping credit is
 * refused for them).
 */
export function standingOf(entries: Entry[], billId: string) {
  const { debts, forgiven } = replay(entries);
  const own = (d: Debt) => d.entry.type === "bill" && d.entry.billId === billId;
  const total = <T>(items: T[], f: (item: T) => bigint) => items.reduce((s, item) => s + f(item), 0n);
  return {
    open: total(debts.filter(own), (d) => d.left),
    accountPaid: total(debts.filter(own), (d) => d.paid),
    writtenOff: total(forgiven.filter((f) => own(f.debt)), (f) => f.amount),
    returned: -total(entries.filter((e) => e.type === "return" && e.billId === billId), (e) => e.amount),
    otherOpen: total(debts.filter((d) => !own(d)), (d) => d.left),
  };
}

/** An entry a cancel adds, signed. The caller adds the bill's id (also to reversals) and the rest. */
type NewEntry = { type: EntryType; amount: bigint; reverses: string | null };

/**
 * What cancelling a bill does to the account. `paidAtCounter` is all that was paid on the bill, credit used included.
 * `give` and `keep` are the entries to write, in order, for giving the money back (hand over `giveBack`) or keeping
 * it as credit. Refusing a bill that is already cancelled, or has a return, is the caller's job. Assumes
 * `accountOf(entries).unbacked` is 0, as the API keeps it. An exchange's new bill is cancelled like any other: what
 * the exchange took from the account (return_used) counts as used credit.
 */
export function cancelEffect(entries: Entry[], billId: string, paidAtCounter: bigint) {
  const { debts, forgiven } = replay(entries);
  const own = debts.filter((d) => d.entry.type === "bill" && d.entry.billId === billId);
  const udhaar = own.reduce((s, d) => s + d.entry.amount, 0n);
  const reversals = forgiven.filter((f) => own.includes(f.debt));
  const reversedWriteOff = reversals.reduce((s, f) => s + f.amount, 0n);
  const isUsed = (e: Entry) => (e.type === "credit_used" || e.type === "return_used") && e.billId === billId;
  const used = entries.reduce((s, e) => (isUsed(e) ? s + e.amount : s), 0n);

  const balance = entries.reduce((s, e) => s + e.amount, 0n);
  const after = balance - udhaar + reversedWriteOff;
  const credit = (b: bigint) => (b < 0n ? -b : 0n);
  const overpaid = credit(after) - credit(balance); // only the credit this cancel creates

  const write = (type: EntryType, amount: bigint, reverses: string | null = null): NewEntry => ({ type, amount, reverses });
  const undo = [...reversals.map((f) => write("reversal", f.amount, f.writeOffId)), write("bill_cancel", -udhaar)];
  const written = (list: NewEntry[]) => list.filter((e) => e.amount !== 0n);

  return {
    reversedWriteOff,
    overpaid,
    giveBack: overpaid + paidAtCounter,
    balanceIfGiven: after + overpaid,
    balanceIfKept: after - paidAtCounter,
    // used credit goes back on the account first, so that handing it over is a refund like any other
    give: written([...undo, write("credit_kept", -used), write("refund", overpaid + used)]),
    keep: written([...undo, write("credit_kept", -paidAtCounter)]),
  };
}

/**
 * The entries a return writes, in order: `give` when `m.give` is handed out in money (or nothing is left), `keep` when
 * it is kept as credit. The caller adds `returnId` to each, and as `billId` the returned bill, except on return_used,
 * which takes the exchange's new bill. `m` comes from `settle` on the bill's `standingOf` under the same lock.
 *   return       -(lowered + fromAccount)
 *   return_used  +usedFromAccount
 *   refund       the account's money handed out: fromAccount - usedFromAccount - covered
 *   credit_kept  the counter's money kept as credit
 * The counter's money given out or used in the exchange needs no entry; lost and covered need none either.
 */
export function returnEffect(m: {
  lowered: bigint;
  fromAccount: bigint;
  usedFromAccount: bigint;
  covered: bigint;
  give: bigint;
}) {
  const write = (type: EntryType, amount: bigint): NewEntry => ({ type, amount, reverses: null });
  const free = m.fromAccount - m.usedFromAccount - m.covered; // of the account's money, what is nobody's debt
  const both = [write("return", -(m.lowered + m.fromAccount)), write("return_used", m.usedFromAccount)];
  const written = (list: NewEntry[]) => list.filter((e) => e.amount !== 0n);
  return {
    give: written([...both, write("refund", free)]),
    keep: written([...both, write("credit_kept", -(m.give - free))]),
  };
}
