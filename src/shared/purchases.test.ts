import { describe, expect, it } from "vitest";
import { dueState, payBills, purchaseTotals, returnValue, settleSupplier, type SupplierEntryIn } from "./purchases.ts";

const opts = (o: Partial<Parameters<typeof purchaseTotals>[1]> = {}) => ({
  pricesWithGst: false,
  costWithGst: false,
  discount: 0n,
  charges: 0n,
  typedTotal: null,
  ...o,
});

describe("purchaseTotals", () => {
  // Rice 10 bag at 120 GST 5%, wood screw 2 box at 90 GST 18%, charges 500, their bill typed 1,972.00.
  const form = [
    { price: 12000n, qty: 10000n, gstRate: 500n },
    { price: 9000n, qty: 2000n, gstRate: 1800n },
  ];

  it("gives the spec's form: 1,972.40 typed as 1,972.00 is owed, rounding -0.40", () => {
    const t = purchaseTotals(form, opts({ charges: 50000n, typedTotal: 197200n }));
    expect(t.lines.map((l) => [l.net, l.gst, l.total])).toEqual([
      [120000n, 6000n, 126000n],
      [18000n, 3240n, 21240n],
    ]);
    expect(t).toMatchObject({ sum: 197240n, rounding: -40n, owed: 197200n, final: true });
  });

  it("values the lines without GST, or with it when the branch costs with GST", () => {
    expect(purchaseTotals(form, opts()).lines.map((l) => l.value)).toEqual([120000n, 18000n]);
    expect(purchaseTotals(form, opts({ costWithGst: true })).lines.map((l) => l.value)).toEqual([126000n, 21240n]);
  });

  it("spreads a 100 rupee discount over three uneven lines to the paisa", () => {
    const t = purchaseTotals(
      [
        { price: 12345n, qty: 1000n, gstRate: 0n },
        { price: 6789n, qty: 2000n, gstRate: 0n },
        { price: 9999n, qty: 333n, gstRate: 0n },
      ],
      opts({ discount: 10000n }),
    );
    expect(t.lines.map((l) => l.net)).toEqual([8125n, 8936n, 2192n]);
    expect(t.sum).toBe(19253n);
  });

  it("takes GST out of prices that include it, so the total is price x quantity", () => {
    expect(purchaseTotals([{ price: 10500n, qty: 1000n, gstRate: 500n }], opts({ pricesWithGst: true }))).toMatchObject({
      lines: [{ net: 10000n, gst: 500n, total: 10500n }],
      sum: 10500n,
    });
    // 100 rupees a piece with 18% GST, bought 0.333: the total is 33.30 exactly.
    expect(purchaseTotals([{ price: 10000n, qty: 333n, gstRate: 1800n }], opts({ pricesWithGst: true })).lines[0]).toMatchObject({
      net: 2822n, gst: 508n, total: 3330n,
    });
    // Without GST in the price, 0.333 at 100 rupees is 33.30 plus 18%.
    expect(purchaseTotals([{ price: 10000n, qty: 333n, gstRate: 1800n }], opts()).lines[0]).toMatchObject({
      net: 3330n, gst: 599n, total: 3929n,
    });
  });

  it("limits a discount larger than the goods to the goods", () => {
    expect(purchaseTotals([{ price: 10000n, qty: 1000n, gstRate: 0n }], opts({ discount: 50000n }))).toMatchObject({
      lines: [{ net: 0n, total: 0n }],
      sum: 0n,
    });
  });

  it("with a price missing, the value is null and the total is not final; the typed total is what is owed", () => {
    const lines = [
      { price: null, qty: 1000n, gstRate: 500n },
      { price: 10000n, qty: 1000n, gstRate: 0n },
    ];
    expect(purchaseTotals(lines, opts())).toMatchObject({
      lines: [{ value: null, total: 0n }, { value: 10000n }],
      sum: 10000n,
      owed: 10000n,
      rounding: 0n,
      final: false,
    });
    expect(purchaseTotals(lines, opts({ typedTotal: 12000n }))).toMatchObject({ sum: 10000n, owed: 12000n, rounding: 0n, final: false });
  });
});

describe("payBills", () => {
  const bills = [
    { id: "b1", date: "2026-12-01", seq: 1, amount: 500000n },
    { id: "b2", date: "2026-12-10", seq: 2, amount: 300000n },
  ];

  it.each([
    ["the oldest bill is paid first", [], [{ seq: 3, amount: 600000n, picks: [] }], { b1: 0n, b2: 200000n }, 0n],
    ["a pick is paid first", [], [{ seq: 3, amount: 600000n, picks: ["b2"] }], { b1: 200000n, b2: 0n }, 0n],
    [
      "a pick is paid, then 2,500 more clears the oldest and leaves an advance",
      [],
      [
        { seq: 3, amount: 600000n, picks: ["b2"] },
        { seq: 4, amount: 250000n, picks: [] },
      ],
      { b1: 0n, b2: 0n },
      50000n,
    ],
  ])("%s", (_, returns, payments, left, advance) => {
    const r = payBills(bills, returns, payments);
    expect(Object.fromEntries(r.left)).toEqual(left);
    expect(r.advance).toBe(advance);
  });

  it("frees what a picked bill no longer owes once a return lowers it", () => {
    // Bill 2 is 3,000 and the 3,000 payment is for it; a 1,000 return lowers it to 2,000, so 1,000 is free for bill 1.
    const r = payBills(bills, [{ billId: "b2", amount: 100000n }], [{ seq: 3, amount: 300000n, picks: ["b2"] }]);
    expect(Object.fromEntries(r.left)).toEqual({ b1: 400000n, b2: 0n });
    expect(r.advance).toBe(0n);
  });

  it("keeps the sum of bills less returns less payments equal to what is left less the advance, in 2,000 random cases", () => {
    let s = 20261226;
    const next = (n: number) => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s % n;
    };
    for (let c = 0; c < 2000; c++) {
      const bs = Array.from({ length: 1 + next(5) }, (_, i) => ({
        id: `b${i}`,
        date: `2026-12-${String(1 + next(28)).padStart(2, "0")}`,
        seq: i + 1,
        amount: BigInt(next(90000)),
      }));
      const rs = Array.from({ length: next(4) }, () => ({ billId: bs[next(bs.length)]!.id, amount: BigInt(next(60000)) }));
      const ps = Array.from({ length: next(4) }, (_, i) => ({
        seq: i + 1,
        amount: BigInt(next(120000)),
        picks: bs.filter(() => next(2) === 0).map((b) => b.id),
      }));
      const { left, advance } = payBills(bs, rs, ps);
      const total = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
      const owing = total([...left.values()]);
      expect(total(bs.map((b) => b.amount)) - total(rs.map((r) => r.amount)) - total(ps.map((p) => p.amount))).toBe(owing - advance);
      expect(advance >= 0n && [...left.values()].every((x) => x >= 0n)).toBe(true);
    }
  });
});

describe("dueState", () => {
  it("is paid at zero or below, overdue after its due day, otherwise unpaid", () => {
    expect(dueState(0n, "2026-12-01", "2026-12-26")).toBe("paid");
    expect(dueState(-500n, null, "2026-12-26")).toBe("paid");
    expect(dueState(100n, "2026-12-25", "2026-12-26")).toBe("overdue");
    expect(dueState(100n, "2026-12-26", "2026-12-26")).toBe("unpaid");
    expect(dueState(100n, null, "2026-12-26")).toBe("unpaid");
  });
});

it("a discount as large as the goods leaves nothing, never a paisa below zero", () => {
  for (let price = 1n; price < 400n; price++) {
    const { lines } = purchaseTotals([{ price, qty: 1_000n, gstRate: 1_800n }], { pricesWithGst: true, costWithGst: true, discount: 99_999n, charges: 0n, typedTotal: null });
    expect(lines[0]).toEqual({ net: 0n, gst: 0n, total: 0n, value: 0n });
  }
});

describe("settleSupplier", () => {
  let seq = 0;
  const entry = (kind: SupplierEntryIn["kind"], amount: bigint, o: Partial<SupplierEntryIn> = {}): SupplierEntryIn =>
    ({ kind, amount, seq: ++seq, onDate: "2026-01-01", purchaseId: null, paymentId: null, ...o });

  it("lets a return and its money back cancel each other without disturbing which bill is paid", () => {
    const got = settleSupplier(
      [
        entry("purchase", 500n, { purchaseId: "a" }),
        entry("purchase", 300n, { purchaseId: "b" }),
        entry("payment", -300n, { paymentId: "p" }),
        entry("return", -100n, { purchaseId: "b" }),
        entry("money_back", 100n, { purchaseId: "b" }),
      ],
      new Map([["a", "2026-01-01"], ["b", "2026-01-02"]]),
      new Map(),
    );
    expect([got.left.get("a"), got.left.get("b"), got.balance, got.advance]).toEqual([200n, 300n, 500n, 0n]);
  });

  it("keeps the balance equal to what the bills owe less the advance, in 2,000 random cases", () => {
    let state = 7;
    const rnd = (n: number) => (state = (state * 48271) % 2147483647) % n;
    for (let run = 0; run < 2000; run++) {
      const bills = ["opening", "a", "b", "c"];
      const entries = Array.from({ length: 1 + rnd(12) }, () => {
        const purchaseId = bills[1 + rnd(3)]!;
        const paymentId = `p${rnd(3)}`;
        const amount = BigInt(1 + rnd(1000));
        return [
          () => entry("opening", amount),
          // A change of a purchase can be either way, also below zero in all.
          () => entry("purchase", rnd(4) === 0 ? -amount : amount, { purchaseId }),
          () => entry("payment", -amount, { paymentId }),
          () => entry("return", rnd(5) === 0 ? amount : -amount, { purchaseId }),
          () => entry("money_back", amount, { purchaseId }),
          () => entry("return_undone", amount, { purchaseId }),
          () => entry("money_back_undone", -amount, { purchaseId }),
        ][rnd(7)]!();
      });
      // An undone payment cancels its own, whole.
      for (const e of entries.filter((e) => e.kind === "payment" && rnd(4) === 0)) entries.push(entry("payment_undone", -e.amount, { paymentId: e.paymentId }));
      const dates = new Map(bills.map((b) => [b, `2026-01-0${1 + rnd(9)}`]));
      const picks = new Map([["p0", [bills[1 + rnd(3)]!]], ["p1", [bills[1 + rnd(3)]!, bills[1 + rnd(3)]!]]]);
      const got = settleSupplier(entries, dates, picks);
      const owed = [...got.left.values()].reduce((s, x) => s + x, 0n);
      expect(owed - got.advance, `run ${run}`).toBe(entries.reduce((s, e) => s + e.amount, 0n));
      expect(got.balance).toBe(owed - got.advance);
      expect([...got.left.values(), got.advance].every((x) => x >= 0n), `run ${run}`).toBe(true);
    }
  });
});

describe("returnValue", () => {
  it("shares a line's total over several returns to the paisa, the last taking the rest", () => {
    let before = { qty: 0n, value: 0n };
    const got = [1000n, 1000n, 1000n].map((qty) => {
      const value = returnValue(10_000n, 3000n, before, qty);
      before = { qty: before.qty + qty, value: before.value + value };
      return value;
    });
    expect(got).toEqual([3333n, 3334n, 3333n]);
    // After one of them was undone, what was given stays given and the rest still adds up.
    expect(returnValue(10_000n, 3000n, { qty: 2000n, value: 6667n }, 1000n)).toBe(3333n);
  });
});
