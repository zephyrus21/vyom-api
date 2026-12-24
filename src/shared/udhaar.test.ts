import { describe, expect, it } from "vitest";
import { accountOf, cancelEffect, type Entry, type EntryType } from "./udhaar.ts";

let n = 0;
const entry = (type: EntryType, amount: bigint, more: Partial<Entry> = {}): Entry => {
  n += 1;
  const stamp = String(n).padStart(8, "0");
  return { id: `e${n}`, type, amount, billId: null, reverses: null, on: "2026-12-24", at: stamp, ...more };
};
const bill = (billId: string, amount: bigint) => entry("bill", amount, { billId });
const pay = (amount: bigint) => entry("payment", -amount);
const writeOff = (amount: bigint) => entry("write_off", -amount);
const write = (type: EntryType, amount: bigint, reverses: string | null = null) => ({ type, amount, reverses });
const lefts = (entries: Entry[]) => accountOf(entries).open.map((d) => [d.billId, d.left]);
const sum = <T>(items: T[], f: (item: T) => bigint) => items.reduce((s, i) => s + f(i), 0n);

describe("accountOf", () => {
  it("clears the oldest debt by date, then time", () => {
    const later = bill("A", 100n);
    const opening = entry("opening", 100n, { on: "2026-01-01" });
    const next = bill("B", 100n);
    const account = accountOf([next, opening, later, pay(150n)]);
    expect(account.balance).toBe(150n);
    expect(account.open).toEqual([
      { entryId: later.id, billId: "A", left: 50n, since: "2026-12-24" },
      { entryId: next.id, billId: "B", left: 100n, since: "2026-12-24" },
    ]);
  });
  it("reverses the named part of a payment, a write-off and an opening balance", () => {
    const a = bill("A", 100n);
    const b = bill("B", 100n);
    const paid = pay(150n);
    expect(lefts([a, b, paid, entry("reversal", 100n, { reverses: paid.id })])).toEqual([["A", 50n], ["B", 100n]]);
    const forgiven = writeOff(150n);
    const account = accountOf([a, b, forgiven, entry("reversal", 80n, { reverses: forgiven.id })]);
    expect(account.open.map((d) => d.left)).toEqual([30n, 100n]);
    expect(account.writtenOff).toEqual(new Map([[a.id, 70n]]));
    const opening = entry("opening", 100n, { on: "2026-01-01" });
    const c = bill("C", 100n);
    expect(lefts([opening, c, pay(100n), entry("reversal", -100n, { reverses: opening.id })])).toEqual([]);
  });
  it("keeps the shop's credit for the next debt", () => {
    const opening = entry("opening", 100n);
    const history = [opening, pay(100n), entry("reversal", -100n, { reverses: opening.id })];
    expect(accountOf(history)).toMatchObject({ balance: -100n, open: [] });
    expect(lefts([...history, bill("A", 150n)])).toEqual([["A", 50n]]);
  });
  it("is empty without entries", () => {
    expect(accountOf([])).toEqual({ balance: 0n, open: [], writtenOff: new Map(), unbacked: 0n });
  });
});

describe("cancelEffect", () => {
  it("cancels a paid bill while another is owed, giving back or keeping", () => {
    const effect = cancelEffect([bill("A", 300_00n)], "B", 500_00n);
    expect(effect).toMatchObject({ giveBack: 500_00n, balanceIfGiven: 300_00n, balanceIfKept: -200_00n });
    expect(effect.give).toEqual([]);
    expect(effect.keep).toEqual([write("credit_kept", -500_00n)]);
  });
  it("moves what was paid to the other bill", () => {
    expect(cancelEffect([bill("A", 600_00n), pay(500_00n), bill("B", 300_00n)], "A", 0n)).toMatchObject({
      overpaid: 200_00n, giveBack: 200_00n, balanceIfGiven: 0n, balanceIfKept: -200_00n,
      give: [write("bill_cancel", -600_00n), write("refund", 200_00n)],
      keep: [write("bill_cancel", -600_00n)],
    });
  });
  it("reverses the write-off of the cancelled debt", () => {
    const history = [bill("A", 100_00n), bill("B", 100_00n)];
    const forgiven = writeOff(100_00n);
    expect(cancelEffect([...history, forgiven], "A", 0n)).toMatchObject({
      reversedWriteOff: 100_00n, giveBack: 0n, balanceIfGiven: 100_00n,
      give: [write("reversal", 100_00n, forgiven.id), write("bill_cancel", -100_00n)],
      keep: [write("reversal", 100_00n, forgiven.id), write("bill_cancel", -100_00n)],
    });
  });
  it("leaves a write-off on the debt it forgave when a payment moves", () => {
    const history = [bill("A", 100n), bill("B", 100n), pay(100n), writeOff(100n)];
    expect(cancelEffect(history, "A", 0n)).toMatchObject({ reversedWriteOff: 0n, overpaid: 100n, balanceIfGiven: 0n });
    // B stays forgiven after A is cancelled, so cancelling B gives back nothing that was not paid
    const after = [...history, entry("bill_cancel", -100n, { billId: "A" }), entry("refund", 100n, { billId: "A" })];
    expect(cancelEffect(after, "B", 0n)).toMatchObject({ reversedWriteOff: 100n, overpaid: 0n, balanceIfGiven: 0n });
  });
  it("splits the reversal over the write-offs, keeping what forgave other bills", () => {
    const history = [bill("A", 100n), bill("B", 100n)];
    const first = writeOff(60n);
    const second = writeOff(90n);
    const effect = cancelEffect([...history, first, second], "A", 0n);
    expect(effect.keep).toEqual([write("reversal", 60n, first.id), write("reversal", 40n, second.id), write("bill_cancel", -100n)]);
    const at = "99999999";
    const done = accountOf([
      ...history, first, second,
      entry("bill_cancel", -100n, { billId: "A", at }),
      entry("reversal", 60n, { billId: "A", reverses: first.id, at }),
      entry("reversal", 40n, { billId: "A", reverses: second.id, at }),
    ]);
    expect(done.balance).toBe(50n);
    expect(done.open.map((d) => [d.billId, d.left])).toEqual([["B", 50n]]);
    expect([...done.writtenOff.values()]).toEqual([50n]);
  });
  it("does not hand out credit that was there before the cancel", () => {
    const opening = entry("opening", 100n);
    const history = [opening, pay(100n), entry("reversal", -100n, { reverses: opening.id })];
    expect(cancelEffect(history, "B", 500n)).toMatchObject({ overpaid: 0n, giveBack: 500n, balanceIfGiven: -100n, balanceIfKept: -600n });
  });
  // A paid for and cancelled, the money kept as credit (balance -100)
  const keptCredit = () => {
    const a = bill("A", 100n);
    const paid = pay(100n);
    return { paid, history: [a, paid, entry("bill_cancel", -100n, { billId: "A" })] };
  };
  it.each(["bill first", "credit first", "bill stamped earlier"])("spends held credit before the bill's own udhaar (%s)", (order) => {
    const { history } = keptCredit();
    const udhaar = entry("bill", 50n, { billId: "C", at: "90000000" });
    const used = entry("credit_used", 100n, { billId: "C", at: order === "bill stamped earlier" ? "90000001" : "90000000" });
    const sale = order === "credit first" ? [used, udhaar] : [udhaar, used];
    expect(lefts([...history, ...sale])).toEqual([["C", 50n]]);
    const forgiven = entry("write_off", -50n, { at: "90000002" });
    const after = [...history, ...sale, forgiven];
    expect(accountOf(after).writtenOff).toEqual(new Map([[udhaar.id, 50n]]));
    expect(cancelEffect(after, "C", 100n)).toMatchObject({
      reversedWriteOff: 50n, overpaid: 0n, giveBack: 100n, balanceIfGiven: 0n, balanceIfKept: -100n,
    });
  });
  it("reports spent credit that lost its backing", () => {
    const { paid, history } = keptCredit();
    const spent = [...history, entry("credit_used", 100n, { billId: "C" })];
    expect(accountOf(spent)).toMatchObject({ balance: 0n, open: [], unbacked: 0n });
    expect(accountOf([...spent, entry("reversal", 100n, { reverses: paid.id })])).toMatchObject({ balance: 100n, open: [], unbacked: 100n });
  });
  it("returns used credit to the account before paying it out", () => {
    const { paid, history } = keptCredit();
    const sold = [...history, entry("credit_used", 100n, { billId: "C" })];
    const effect = cancelEffect(sold, "C", 100n);
    expect(effect).toMatchObject({ overpaid: 0n, giveBack: 100n, balanceIfGiven: 0n, balanceIfKept: -100n });
    expect(effect.give).toEqual([write("credit_kept", -100n), write("refund", 100n)]);
    expect(effect.keep).toEqual([write("credit_kept", -100n)]);
    const given = [...sold, ...effect.give.map((e) => entry(e.type, e.amount, { billId: "C", reverses: e.reverses, at: "90000000" }))];
    const bounced = accountOf([...given, entry("reversal", 100n, { reverses: paid.id, at: "90000001" })]);
    expect(bounced).toMatchObject({ balance: 100n, unbacked: 0n });
    expect(bounced.open.map((d) => [d.entryId, d.left])).toEqual([[given.at(-1)!.id, 100n]]);
    expect(given.at(-1)!.type).toBe("refund");
  });
  it.each([
    ["as returned, one time", false, false],
    ["refund passed first, one time", true, false],
    ["as returned, one time each", false, true],
  ])("leaves the other bill open after a give-back of used credit (%s)", (_, swapped, apart) => {
    const { history } = keptCredit();
    const sold = [...history, entry("credit_used", 100n, { billId: "C" }), bill("D", 100n)];
    const { give } = cancelEffect(sold, "C", 100n);
    expect(give).toEqual([write("credit_kept", -100n), write("refund", 100n)]);
    const written = give.map((e, i) => entry(e.type, e.amount, { billId: "C", at: apart ? `9000000${i}` : "90000000" }));
    const after = [...sold, ...(swapped ? written.reverse() : written)];
    expect(lefts(after)).toEqual([["D", 100n]]);
    expect(cancelEffect(after, "D", 0n)).toMatchObject({ overpaid: 0n, giveBack: 0n, balanceIfGiven: 0n });
    const forgiven = entry("write_off", -100n, { at: "90000009" });
    expect(lefts([...after, forgiven])).toEqual([]);
    expect(cancelEffect([...after, forgiven], "D", 0n)).toMatchObject({ reversedWriteOff: 100n, overpaid: 0n, giveBack: 0n, balanceIfGiven: 0n });
  });
  it("does not care in which order one cancel's entries were timed", () => {
    const history = [bill("A", 100n), bill("B", 100n)];
    const forgiven = writeOff(100n);
    const cancel = entry("bill_cancel", -100n, { billId: "A" });
    const reversal = entry("reversal", 100n, { billId: "A", reverses: forgiven.id });
    const account = accountOf([...history, forgiven, cancel, reversal]);
    expect(account.balance).toBe(100n);
    expect(account.open.map((d) => [d.billId, d.left])).toEqual([["B", 100n]]);
    expect(account.writtenOff.size).toBe(0);
  });
  it("3,000 random histories: balance = sum of entries; open debts add up to max(balance, 0); nobody is given back more than they paid", () => {
    let seed = 7n;
    const rnd = (k: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
      return (seed >> 32n) % k;
    };
    for (let run = 0; run < 3000; run++) {
      const entries: Entry[] = [];
      const bills: { id: string; counter: bigint }[] = [];
      let paidIn = 0n; // money the shop has from this customer
      let paidOut = 0n;
      let everPaidIn = 0n; // also payments that were reversed later
      let tick = 0;
      // entries of one action share their time, as in one database transaction
      const add = (type: EntryType, amount: bigint, more: Partial<Entry> = {}) =>
        entries.push(entry(type, amount, { at: String(tick).padStart(4, "0"), ...more }));
      const reversed = (id: string) => sum(entries.filter((e) => e.reverses === id), (e) => (e.amount < 0n ? -e.amount : e.amount));

      for (let step = 0; step < 20; step++) {
        tick += 1;
        const { balance } = accountOf(entries);
        // sales and cancels come up more often than the rest, so that used credit meets other open bills
        const action = [0n, 1n, 1n, 1n, 2n, 2n, 3n, 4n, 5n, 5n, 5n, 6n][Number(rnd(12n))]!;
        if (action === 0n) {
          add("opening", rnd(500n) + 1n, { on: `2026-0${rnd(9n) + 1n}-01` });
        } else if (action === 1n) {
          const id = `b${step}`;
          const credit = balance >= 0n ? 0n : rnd(2n) === 0n ? -balance : rnd(-balance + 1n);
          const counter = rnd(3n) === 0n ? rnd(500n) : 0n;
          const udhaar = rnd(4n) === 0n ? 0n : rnd(500n) + 1n;
          // one sale's two entries, in either order, sometimes with the udhaar stamped a moment earlier
          const sale = [
            () => udhaar > 0n && add("bill", udhaar, { billId: id }),
            () => credit > 0n && add("credit_used", credit, { billId: id, at: `${String(tick).padStart(4, "0")}${rnd(2n) === 0n ? "" : "+"}` }),
          ];
          if (rnd(2n) === 0n) sale.reverse();
          sale.forEach((write) => write());
          paidIn += counter;
          everPaidIn += counter;
          bills.push({ id, counter: counter + credit });
        } else if (action === 2n && balance > 0n) {
          const amount = rnd(balance) + 1n;
          add("payment", -amount);
          paidIn += amount;
          everPaidIn += amount;
        } else if (action === 3n && balance > 0n) {
          add("write_off", -(rnd(balance) + 1n));
        } else if (action === 4n && entries.length > 0) {
          const target = entries[Number(rnd(BigInt(entries.length)))]!;
          if (!["opening", "payment", "write_off"].includes(target.type) || reversed(target.id) > 0n) continue;
          // an opening balance that was forgiven cannot be taken back: that would make credit from nothing
          if (target.type === "opening" && accountOf(entries).writtenOff.has(target.id)) continue;
          add("reversal", -target.amount, { reverses: target.id });
          if (accountOf(entries).unbacked > 0n) {
            entries.pop(); // the API refuses such a reversal
            continue;
          }
          if (target.type === "payment") paidIn += target.amount;
        } else if (action === 5n && bills.length > 0) {
          const [cancelled] = bills.splice(Number(rnd(BigInt(bills.length))), 1);
          const { id, counter } = cancelled!;
          const effect = cancelEffect(entries, id, counter);
          const udhaar = sum(entries.filter((e) => e.type === "bill" && e.billId === id), (e) => e.amount);
          expect(effect.overpaid >= 0n && effect.reversedWriteOff >= 0n && effect.reversedWriteOff <= udhaar).toBe(true);
          expect(effect.giveBack).toBe(effect.overpaid + counter);
          for (const list of [effect.give, effect.keep]) {
            expect(sum(list.filter((e) => e.type === "reversal"), (e) => e.amount)).toBe(effect.reversedWriteOff);
          }
          const give = rnd(2n) === 0n;
          const apart = rnd(2n) === 0n; // one time for all of a cancel, or one each in the order returned
          (give ? effect.give : effect.keep).forEach((e, i) => {
            expect(e.amount).not.toBe(0n);
            add(e.type, e.amount, { billId: id, reverses: e.reverses, at: `${String(tick).padStart(4, "0")}${apart ? i : ""}` });
          });
          if (give) paidOut += effect.giveBack;
          expect(accountOf(entries).balance).toBe(give ? effect.balanceIfGiven : effect.balanceIfKept);
        } else if (action === 6n && balance < 0n) {
          const amount = rnd(-balance) + 1n;
          add("refund", amount);
          paidOut += amount;
        }

        const account = accountOf(entries);
        expect(account.balance).toBe(sum(entries, (e) => e.amount));
        expect(sum(account.open, (d) => d.left)).toBe(account.balance > 0n ? account.balance : 0n);
        expect(account.open.every((d) => d.left > 0n)).toBe(true);
        for (const [id, amount] of account.writtenOff) {
          const debt = entries.find((e) => e.id === id)!;
          expect(amount > 0n && amount <= debt.amount).toBe(true);
        }
        expect(account.unbacked).toBe(0n);
        // Money out never exceeds money in. The one way past it: a payment is reversed after its money
        // was refunded, and then the refund is owed again (or was forgiven since).
        const refundsOwed = sum(entries.filter((e) => e.type === "refund"), (e) =>
          (account.writtenOff.get(e.id) ?? 0n) + sum(account.open.filter((d) => d.entryId === e.id), (d) => d.left));
        expect(paidOut <= paidIn + refundsOwed).toBe(true);
        // and no forgiveness or refund that is owed again ever lets out more than ever came in
        expect(paidOut <= everPaidIn).toBe(true);
        // credit held never exceeds the money that is still with the shop, with the same allowance
        if (account.balance < 0n) expect(-account.balance <= paidIn + refundsOwed - paidOut).toBe(true);
      }
    }
  });
});
