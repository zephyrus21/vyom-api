// Everything that moves money or stock, through the routes, eight at a time. Afterwards, whatever order they landed in:
// movements = batches - shortage; every balance = the sum of its entries; numbers without gaps; on every bill payments +
// short = total; and nobody has been handed more than they paid in.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { entriesOf } from '../src/customers.ts';
import { formatMoney, parseMoney } from '../src/shared/decimal.ts';
import { accountOf } from '../src/shared/udhaar.ts';
import { billShop, q, type Body, type Item } from './bill-kit.ts';
import type { Reply } from './helpers.ts';

const SEED = 20261224;
const ROUNDS = 60;

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const money = (paise: bigint) => formatMoney(paise);

describe('random billing, udhaar, stock in, corrections and cancelling, eight at a time', () => {
  it(`keeps stock, balances, numbers and bills right (seed ${SEED})`, async () => {
    const k = await billShop(app);
    const se = await k.secondBranch();
    const branches = [k.shop.branchId, se];
    const items: Item[] = [
      await k.item('Rope', { price: '10', stock: '6' }),
      await k.item('Tape', { price: '25', stock: '' }),
      await k.item('Screw', { price: '100', unitId: k.box, packSize: '10', pieceUnitId: k.pcs, stock: '2' }),
      await k.item('Glue', { price: '40', tracksExpiry: true, stock: '3' }),
    ];
    const customers = [await k.customerRow('9000000001', 'One'), await k.customerRow('9000000002', 'Two'), await k.customerRow('9000000003', 'Three')];
    const phones = ['9000000001', '9000000002', '9000000003'];

    const rng = mulberry32(SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const ran: Record<string, number> = {};
    const count = (what: string) => (ran[what] = (ran[what] ?? 0) + 1);
    const bills: { id: string; branch: string }[] = [];
    const METHODS = ['cash', 'upi', 'card'] as const;

    // A refusal is allowed only with one of these codes; anything else fails the run.
    const allow = (r: Reply, what: string, codes: string[]): Body | null => {
      if (r.statusCode < 300) {
        count(what);
        return r.body ? (JSON.parse(r.body) as Body) : {};
      }
      expect(codes, `seed ${SEED}, ${what}: ${r.body}`).toContain(JSON.parse(r.body).error.code);
      count(`${what} refused`);
      return null;
    };

    // Every random choice is made before anything of the round runs.
    const operation = (): (() => Promise<unknown>) => {
      const branch = pick(branches);
      const who = int(0, customers.length - 1);
      const customerId = customers[who]!;
      const r = rng();

      if (r < 0.4) {
        const item = pick(items);
        const inPieces = item.body.packSize !== null && rng() < 0.5;
        const price = inPieces ? '10' : item.price;
        const lines = [k.line(item, { qty: String(inPieces ? int(1, 15) : int(1, 3)), inPieces, seen: { price, gstRate: '0' } })];
        if (rng() < 0.3) lines.push(k.line(pick(items)));
        const total = lines.reduce((s, l) => s + parseMoney(l.seen.price) * BigInt(l.qty), 0n);
        const linked = rng() < 0.8;
        // Every mix: each way takes a part of what is left, and one takes the rest.
        const ways = linked ? (['cash', 'upi', 'card', 'udhaar', 'udhaar', 'credit'] as const) : METHODS;
        const picked = [...new Set([pick([...ways]), pick([...ways])])];
        const useCredit = rng();
        const shares = picked.map((way) => ({ way, share: rng() }));
        return async () => {
          let left = total;
          const pay: Record<string, string> = {};
          // Credit is what the account holds now; another request may spend it first.
          if (linked && (picked.includes('credit' as never) || useCredit < 0.5)) {
            const balance = parseMoney((await k.balanceOf(customerId)).replace('-', ''));
            const holds = (await k.balanceOf(customerId)).startsWith('-') ? balance : 0n;
            const use = holds < left ? holds : left;
            if (use > 0n) {
              pay.credit = money(use);
              left -= use;
              count('credit used');
            }
          }
          const others = shares.filter((s) => s.way !== 'credit');
          if (others.length === 0) others.push({ way: 'cash', share: 1 });
          others.forEach((s, i) => {
            const part = i === others.length - 1 ? left : (left * BigInt(Math.floor(s.share * 100))) / 100n;
            if (part > 0n) pay[s.way] = money((parseMoney(pay[s.way] ?? '0') + part));
            left -= part;
          });
          const body = k.billBody(lines, { pay, customer: linked ? k.person(phones[who]!, 'x') : null });
          const made = allow(await k.owner.post('/bills', body, k.at(branch)), 'bill', ['NOT_ENOUGH_CREDIT']);
          if (made) {
            bills.push({ id: made.id, branch });
            if (pay.udhaar) count('udhaar bill');
          }
        };
      }
      if (r < 0.62 && bills.length > 0) {
        const chosen = pick(bills);
        const choice = rng() < 0.5 ? 'keep' : 'give_back';
        const method = pick([...METHODS]);
        return async () => {
          const seen = allow(await k.owner.get(`/bills/${chosen.id}/cancel`, k.at(chosen.branch)), 'preview', ['ALREADY_CANCELLED']);
          if (!seen) return;
          const kept = choice === 'keep' && seen.account === 'live';
          const body = { requestKey: randomUUID(), reason: 'x', money: kept ? 'keep' : 'give_back', method, seenGiveBack: seen.giveBack };
          const done = allow(await k.owner.post(`/bills/${chosen.id}/cancel`, body, k.at(chosen.branch)), 'cancel', ['ALREADY_CANCELLED', 'CANCEL_CHANGED']);
          if (done && kept) count('kept as credit');
          if (done && seen.reversedWriteOff !== '0.00') count('write-off taken back');
          if (done && seen.overpaid !== '0.00') count('overpaid returned');
        };
      }
      if (r < 0.72) {
        const share = int(1, 100);
        const method = pick([...METHODS]);
        return async () => {
          const balance = await k.balanceOf(customerId);
          const amount = balance.startsWith('-') ? 0n : (parseMoney(balance) * BigInt(share)) / 100n;
          if (amount > 0n) allow(await k.account(customerId, 'payments', { amount: money(amount), method }, branch), 'payment', ['VALIDATION']);
        };
      }
      if (r < 0.79) {
        const share = int(1, 100);
        return async () => {
          const balance = await k.balanceOf(customerId);
          const amount = balance.startsWith('-') ? 0n : (parseMoney(balance) * BigInt(share)) / 100n;
          if (amount > 0n) allow(await k.account(customerId, 'write-offs', { amount: money(amount), reason: 'x' }, branch), 'write-off', ['VALIDATION']);
        };
      }
      if (r < 0.87) {
        const which = int(0, 99);
        return async () => {
          const rows = await q(
            "select id from customer_entry e where customer_id = $1 and type in ('payment', 'write_off') and not exists (select 1 from customer_entry r where r.reverses = e.id) order by created_at",
            [customerId],
          );
          if (rows.length === 0) return;
          allow(await k.account(customerId, `entries/${rows[which % rows.length]!.id}/reverse`, { reason: 'x' }, branch), 'reversal', ['VALIDATION']);
        };
      }
      if (r < 0.9) {
        const method = pick([...METHODS]);
        return async () => {
          const balance = await k.balanceOf(customerId);
          if (balance.startsWith('-')) allow(await k.account(customerId, 'refunds', { amount: balance.slice(1), method }, branch), 'refund', ['VALIDATION']);
        };
      }
      if (r < 0.945) {
        const item = pick(items);
        // The count is corrected from the shortage as it was just read; a sale may change it before the correction lands.
        return async () => {
          const read = await k.owner.get(`/products/${item.product}`, k.at(branch));
          const { short } = JSON.parse(read.body).variants[0];
          if (short.packs === '0' && short.loose === '0') return;
          const body = { requestKey: randomUUID(), variantId: item.variant, notes: '', seen: short };
          allow(await k.owner.post('/stock/shortage/clear', body, k.at(branch)), 'correction', ['STOCK_CHANGED']);
        };
      }
      const item = pick(items);
      const qty = String(int(1, 4));
      return async () => {
        const body = { requestKey: randomUUID(), variantId: item.variant, qty, inPieces: false, expiryDate: null, source: '', notes: '' };
        allow(await k.owner.post('/stock/in', body, k.at(branch)), 'stock in', []);
      };
    };

    // What the random operations reach depends on the order they land in. So that every kind happens whatever that order
    // is, a fourth customer, whom nothing else touches, goes through each of them once while the rest runs.
    const fourth = await k.customerRow('9000000004', 'Four');
    const must = async (reply: Promise<Reply>, what: string) => allow(await reply, what, [])!;
    const sale = (qty: string, pay: Record<string, string>) =>
      must(k.owner.post('/bills', k.billBody([k.line(items[0]!, { qty })], { pay, customer: k.person('9000000004', 'x') }), k.at()), 'bill');
    const undo = async (billId: string, choice: 'keep' | 'give_back') => {
      const seen = await must(k.owner.get(`/bills/${billId}/cancel`, k.at()), 'preview');
      const body = { requestKey: randomUUID(), reason: 'x', money: choice, method: 'cash', seenGiveBack: seen.giveBack };
      await must(k.owner.post(`/bills/${billId}/cancel`, body, k.at()), 'cancel');
      if (choice === 'keep') count('kept as credit');
      if (seen.reversedWriteOff !== '0.00') count('write-off taken back');
      if (seen.overpaid !== '0.00') count('overpaid returned');
    };
    const script = async () => {
      const a = await sale('10', { udhaar: '100' });
      count('udhaar bill');
      await must(k.account(fourth, 'payments', { amount: '40', method: 'cash' }), 'payment');
      const off = await must(k.account(fourth, 'write-offs', { amount: '10', reason: 'x' }), 'write-off');
      await must(k.account(fourth, `entries/${off.id}/reverse`, { reason: 'x' }), 'reversal');
      await must(k.account(fourth, 'write-offs', { amount: '10', reason: 'x' }), 'write-off');
      await undo(a.id, 'give_back');
      await undo((await sale('10', { cash: '100' })).id, 'keep');
      await sale('4', { credit: '40' });
      count('credit used');
      await must(k.account(fourth, 'refunds', { amount: '20', method: 'upi' }), 'refund');
    };

    // Likewise a correction: a product of its own is sold without stock, and its count corrected.
    const spare = await k.item('Spare', { price: '5', stock: '' });
    const correct = async () => {
      await must(k.owner.post('/bills', k.billBody([k.line(spare, { qty: '2' })]), k.at()), 'bill');
      const body = { requestKey: randomUUID(), variantId: spare.variant, notes: '', seen: { packs: '2', loose: '0' } };
      await must(k.owner.post('/stock/shortage/clear', body, k.at()), 'correction');
    };

    const scripted = Promise.all([script(), correct()]);
    for (let round = 0; round < ROUNDS; round++) {
      const operations = Array.from({ length: 8 }, operation);
      await Promise.all(operations.map((op) => op()));
    }
    await scripted;

    // The run must have reached every case.
    for (const what of [
      'bill', 'udhaar bill', 'credit used', 'cancel', 'kept as credit', 'write-off taken back', 'overpaid returned', 'payment',
      'write-off', 'reversal', 'refund', 'stock in', 'correction',
    ]) {
      expect(ran[what] ?? 0, `seed ${SEED}: ${what} never ran`).toBeGreaterThan(0);
    }

    // Movements (in pieces) = batches - what was sold without stock.
    const held = await q(`
      select v.id, b.id as branch,
        (select coalesce(sum(case when m.in_pieces then m.qty else m.qty * coalesce(p.pack_size, 1) end
                     * case when m.type in ('out', 'write_off', 'sale') then -1 else 1 end), 0)
           from stock_movement m where m.variant_id = v.id and m.branch_id = b.id)::numeric(20,3)::text as moved,
        ((select coalesce(sum(s.qty * coalesce(p.pack_size, 1) + s.loose_qty), 0) from stock_batch s where s.variant_id = v.id and s.branch_id = b.id)
         - (select coalesce(sum(t.short_qty * coalesce(p.pack_size, 1) + t.short_loose), 0) from stock t where t.variant_id = v.id and t.branch_id = b.id))::numeric(20,3)::text as held
      from variant v join product p on p.id = v.product_id cross join branch b order by 1, 2`);
    expect(held).toHaveLength((items.length + 1) * branches.length); // the spare product too
    expect(held.map((r) => r.moved), `seed ${SEED}: stock`).toEqual(held.map((r) => r.held));

    // Every balance is the sum of its entries, and its open debts and credit account for all of it.
    for (const id of [...customers, fourth]) {
      const entries = await withShop(k.shop.shopId, (tx) => entriesOf(tx, k.shop.shopId, id));
      const sum = entries.reduce((s, e) => s + e.amount, 0n);
      const shown = await k.balanceOf(id);
      expect(shown.startsWith('-') ? -parseMoney(shown.slice(1)) : parseMoney(shown), `seed ${SEED}: balance`).toBe(sum);
      const account = accountOf(entries);
      expect(account.unbacked, `seed ${SEED}: unbacked`).toBe(0n);
      const open = account.open.reduce((s, d) => s + d.left, 0n);
      expect(open, `seed ${SEED}: open debts`).toBe(sum > 0n ? sum : 0n);
    }

    // Numbers without gaps, in every series of every branch.
    const numbers = await q(`
      select branch_id, regexp_replace(number, '[0-9]+$', '') as series, array_agg(regexp_replace(number, '^.*/N?R?', '')::int order by 1) as n
      from (select branch_id, number from bill union all select branch_id, receipt_no from customer_entry where receipt_no is not null) x
      group by 1, 2`);
    expect(numbers.length).toBeGreaterThanOrEqual(3);
    for (const series of numbers) {
      const sorted = [...series.n].sort((a, b) => a - b);
      expect(sorted, `seed ${SEED}: ${series.series}`).toEqual(sorted.map((_, i) => i + 1));
    }

    // Payments + short = total, on every bill.
    const wrong = await q(`
      select b.number from bill b where b.total <> b.short + coalesce((select sum(p.amount) from bill_payment p where p.bill_id = b.id), 0)`);
    expect(wrong, `seed ${SEED}: bills`).toEqual([]);

    // Money handed out never passes money paid in, per customer and for those without an account.
    const paid = await q(`
      select c.id,
        coalesce((select sum(p.amount) from bill b join bill_payment p on p.bill_id = b.id where b.customer_id is not distinct from c.id and p.method in ('cash', 'upi', 'card')), 0)
          + coalesce((select -sum(e.amount) from customer_entry e where e.customer_id = c.id and e.type = 'payment'), 0)
          - coalesce((select sum(r.amount) from customer_entry r join customer_entry x on x.id = r.reverses and x.type = 'payment' where r.customer_id = c.id), 0) as paid_in,
        coalesce((select sum(b.returned_amount) from bill b where b.customer_id is not distinct from c.id), 0)
          + coalesce((select sum(e.amount) from customer_entry e where e.customer_id = c.id and e.type = 'refund' and e.bill_id is null), 0) as handed_out
      from (select id from customer union all select null) c`);
    for (const row of paid) expect(Number(row.handed_out), `seed ${SEED}: handed out ${row.id}`).toBeLessThanOrEqual(Number(row.paid_in));
  }, 40_000);
});
