// Bills, cancels, returns, exchanges, payments, reversals, refunds, expenses, money by hand, moves, undos and counts in two branches, eight at a time. Afterwards,
// from the tables: every source and its lines agree in amount, way and branch; the lines of each period add up to what its
// count found; and the money by way is what the Bills page says for the day, "already counted" lines aside.
// Other seeds: CASH_SEED=7 pnpm vitest run test/cashbook-random.test.ts
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { formatMoney, parseMoney } from '../src/shared/decimal.ts';
import { paise } from '../src/customers.ts';
import { billShop, ok, q, type Body } from './bill-kit.ts';
import { countDrawer } from './cash-kit.ts';
import { exchangeForm } from './exchange-kit.ts';
import type { Reply } from './helpers.ts';

const SEED = Number(process.env.CASH_SEED ?? 20261224);
const ROUNDS = 260; // eight operations a round: about two thousand
// Lines of money by hand have no other source: they are checked apart.
const NO_SOURCE = `('start', 'count', 'already_counted', 'move', 'owner_in', 'owner_out', 'undo')`;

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

describe('random money in two branches, eight at a time', () => {
  it(`keeps the cash book with its sources, counts and day totals (seed ${SEED})`, async () => {
    const k = await billShop(app);
    const branches = [k.shop.branchId, await k.secondBranch()];
    const item = await k.item('Rope', { price: '100', stock: '10000' });
    const dear = await k.item('Lamp', { price: '175', stock: '10000' });
    const cheap = await k.item('Bun', { price: '40', stock: '10000' });
    const who = [await k.customerRow('9000000001', 'One'), await k.customerRow('9000000002', 'Two')];
    const phones = ['9000000001', '9000000002'];

    const rng = mulberry32(SEED);
    const [{ id: category }] = (await q("select id from expense_category where name = 'Rent'")) as [Body];
    const [{ id: bank }] = (await q('select upi_account_id as id from branch where id = $1', [branches[0]])) as [Body];
    // Records expenses already paid from the drawer, and sees only its own.
    const cashier = await k.staff('cashier', ['expense.create'], branches);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const ran: Record<string, number> = {};
    const count = (what: string) => (ran[what] = (ran[what] ?? 0) + 1);
    const WAYS = ['cash', 'upi', 'card'] as const;
    const bills: { id: string; branch: string }[] = [];

    const allow = (r: Reply, what: string, codes: string[] = []): Body | null => {
      if (r.statusCode < 300) {
        count(what);
        return r.body ? (JSON.parse(r.body) as Body) : {};
      }
      const { code } = JSON.parse(r.body).error;
      expect(codes, `seed ${SEED}, ${what}: ${r.body}`).toContain(code);
      count(code === 'CASH_QUESTION' ? 'asked' : `${what} refused`);
      return null;
    };
    const money = (paiseValue: bigint) => formatMoney(paiseValue);
    const balance = async (id: string) => paise(await k.balanceOf(id));

    const sell = async (branch: string, c: number, qty: number, split: number, way: (typeof WAYS)[number]) => {
      const total = BigInt(qty) * 10000n;
      const udhaar = split < 2 ? total / 2n : split === 2 ? total : 0n;
      const rest = total - udhaar;
      const cash = way === 'cash' || split === 3 ? rest / (split === 3 && way !== 'cash' ? 2n : 1n) : 0n;
      const pay = Object.fromEntries(Object.entries({ cash, ...(way === 'cash' ? {} : { [way]: rest - cash }), udhaar }).filter(([, v]) => v > 0n).map(([w, v]) => [w, money(v)]));
      const made = allow(await k.owner.post('/bills', k.billBody([k.line(item, { qty: String(qty) })], { pay, customer: k.person(phones[c]!, 'x') }), k.at(branch)), 'bill', ['CREDIT_LIMIT']);
      if (made) bills.push({ id: made.id, branch });
    };

    const operation = (): (() => Promise<unknown>) => {
      const branch = pick(branches);
      const c = int(0, 1);
      const way = pick([...WAYS]);
      const r = rng();
      const [split, qty, share, counted] = [int(0, 5), int(1, 3), int(1, 100), int(0, 2000)];
      const answer = pick([undefined, undefined, 'now', 'wrong'] as const);
      const chosen = bills.length === 0 ? undefined : rng() < 0.6 ? bills[Math.max(0, bills.length - 1 - int(0, 10))]! : pick(bills);
      const other = pick([dear, cheap]);
      const before = rng() < 0.4;

      if (r < 0.3 || !chosen) return () => sell(branch, c, qty, split, way);
      if (r < 0.45) {
        return async () => {
          const seen = allow(await k.owner.get(`/bills/${chosen.id}/cancel`, k.at(chosen.branch)), 'preview', ['ALREADY_CANCELLED', 'HAS_RETURN']);
          if (!seen) return;
          const keep = split === 0 && seen.account === 'live' && seen.keepAllowed;
          allow(await k.owner.post(`/bills/${chosen.id}/cancel`, {
            requestKey: randomUUID(), reason: 'x', money: keep ? 'keep' : 'give_back', method: way,
            seenGiveBack: seen.giveBack, seenMustKeep: seen.mustKeep, ...(answer ? { cashBack: answer } : {}),
          }, k.at(chosen.branch)), 'cancel', ['ALREADY_CANCELLED', 'CANCEL_CHANGED', 'HAS_RETURN', 'CASH_QUESTION']);
        };
      }
      if (r < 0.58) {
        return async () => {
          let form: Body;
          try {
            form = await exchangeForm(k, chosen.id, [[1, '1']], split < 3 ? [] : [{ item: other }], {}, k.owner, chosen.branch);
          } catch (error) {
            // Cancelled, or nothing left of it.
            if (!/ALREADY_CANCELLED|VALIDATION|RETURN_CHANGED/.test(String(error)) && !(error instanceof RangeError)) throw error;
            return;
          }
          const give = parseMoney(form.seen.give) > 0n ? 'money' : null;
          const codes = ['ALREADY_CANCELLED', 'RETURN_CHANGED', 'PRICE_CHANGED', 'VALIDATION'];
          if (split < 3) {
            const { value, lowered, returns } = form.seen as Body;
            allow(await k.owner.post(`/bills/${chosen.id}/returns`, {
              requestKey: form.requestKey, ...(form.back as Body), give, method: way, seen: { value, lowered, give: form.seen.give, returns },
            }, k.at(chosen.branch)), 'return', codes);
          } else {
            const made = allow(await k.owner.post(`/bills/${chosen.id}/exchange`, { ...form, rest: { give, method: way } }, k.at(chosen.branch)), 'exchange', codes);
            if (made) bills.push({ id: made.bill.id, branch: chosen.branch });
          }
        };
      }
      if (r < 0.68) {
        return async () => {
          const owed = await balance(who[c]!);
          const amount = owed > 0n ? (owed * BigInt(share)) / 100n : 0n;
          if (amount > 0n) allow(await k.account(who[c]!, 'payments', { amount: money(amount), method: way, ...(before ? { cash: 'before' } : {}) }, branch), 'payment', ['VALIDATION']);
        };
      }
      if (r < 0.78) {
        return async () => {
          const rows = await q(
            "select id from customer_entry e where customer_id = $1 and type = 'payment' and not exists (select 1 from customer_entry r where r.reverses = e.id) order by created_at",
            [who[c]!],
          );
          if (rows.length === 0) return;
          allow(await k.account(who[c]!, `entries/${rows[share % rows.length]!.id}/reverse`, { reason: 'x', ...(answer ? { cashBack: answer } : {}) }, branch), 'reversal', ['VALIDATION', 'CASH_QUESTION']);
        };
      }
      if (r < 0.84) {
        return async () => {
          const owed = await balance(who[c]!);
          if (owed < 0n) allow(await k.account(who[c]!, 'refunds', { amount: money(-owed), method: way }, branch), 'refund', ['VALIDATION']);
        };
      }
      if (r < 0.91) return () => expenseStep(branch, c, way, split, qty, share, answer, before);
      if (r < 0.95) return () => handStep(branch, split, qty, share, answer, before);
      return async () => {
        await countDrawer(k.shop.shopId, k.shop.ownerId, branch, BigInt(counted) * 100n);
        count('count');
      };
    };

    // Money by hand, moves between the two drawers and the bank, and undoing either.
    const handStep = async (branch: string, split: number, qty: number, share: number, answer: 'now' | 'wrong' | undefined, before: boolean) => {
      const date = (await q("select (now() at time zone 'Asia/Kolkata')::date::text as d"))[0]!.d as string;
      const cash = before ? 'before' : 'now';
      const amount = String(qty * 10);
      const send = async (url: string, body: Body, what: string, at = branch) =>
        void allow(await k.owner.post(url, { requestKey: randomUUID(), ...body }, k.at(at)), what, ['VALIDATION', 'CASH_QUESTION']);
      if (split === 0) return send('/cashbook/money', { kind: share % 2 ? 'owner_in' : 'owner_out', amount, accountId: share % 3 ? null : bank, date, ...(share % 3 ? { cash } : {}) }, 'money');
      if (split < 3) {
        const ends: Body[] = [{ branchId: branch }, share % 2 ? { accountId: bank } : { branchId: branches.find((b) => b !== branch) }];
        if (share % 4 < 2) ends.reverse();
        return send('/cashbook/moves', { from: ends[0], to: ends[1], amount, date, ...(ends[0]!.branchId ? { cashFrom: cash } : {}), ...(ends[1]!.branchId ? { cashTo: cash } : {}) }, 'move');
      }
      const rows = await q("select id, branch_id from cash_line where kind in ('move', 'owner_in', 'owner_out') order by seq desc limit 5");
      if (rows.length === 0) return;
      const line = rows[share % rows.length]!;
      await send(`/cashbook/lines/${line.id}/undo`, { reason: 'x', ...(answer ? { cashBack: answer } : {}) }, 'undo', (line.branch_id as string | null) ?? branch);
    };

    // Record (paid, taken or waiting), then approve, refuse or cancel some earlier one.
    const expenseStep = async (branch: string, c: number, way: (typeof WAYS)[number], split: number, qty: number, share: number, answer: 'now' | 'wrong' | undefined, before: boolean) => {
      const today = (await q("select (now() at time zone 'Asia/Kolkata')::date::text as d"))[0]!.d as string;
      const amount = String(qty * 10);
      const cash = { way: 'cash', accountId: null, amount };
      const pay = { date: today, cash: before ? 'before' : 'now', parts: [cash] as Body[] };
      const rows = await q('select id, version, state, taken from expense where branch_id = $1 order by number', [branch]);
      if (split < 3 || rows.length === 0) {
        const taken = split === 0;
        if (!taken && way !== 'cash') pay.parts = [{ ...cash, amount: String(qty * 4) }, { way: c ? way : 'cheque', accountId: null, amount: String(qty * 6) }];
        const body = { requestKey: randomUUID(), categoryId: category, costDate: today, amount, pay: split === 1 && c ? null : pay };
        allow(await (taken ? cashier : k.owner).post('/expenses', body, k.at(branch)), 'expense');
        return;
      }
      const e = rows[share % rows.length]!;
      const what = e.state === 'paid' ? 'cancel' : split < 4 ? 'pay' : 'refuse';
      const body = what === 'pay' ? { pay: e.taken ? null : { ...pay, parts: [{ way: 'cash', accountId: null, amount: (await q('select amount::text as a from expense where id = $1', [e.id]))[0]!.a }] } } : { reason: 'x', ...(answer ? { cashBack: answer } : {}) };
      allow(await k.owner.post(`/expenses/${e.id}/${what}`, { requestKey: randomUUID(), version: e.version, ...body }, k.at(branch)), `expense ${what}`, ['VALIDATION', 'EXPENSE_CHANGED', 'CASH_QUESTION']);
    };

    for (let round = 0; round < ROUNDS; round++) await Promise.all(Array.from({ length: 8 }, operation).map((op) => op()));

    const what = `seed ${SEED} ${JSON.stringify(ran)}`;
    for (const kind of ['bill', 'cancel', 'return', 'exchange', 'payment', 'reversal', 'count', 'asked', 'expense', 'expense pay', 'expense refuse', 'expense cancel', 'money', 'move', 'undo']) expect(ran[kind] ?? 0, `${kind} never ran, ${what}`).toBeGreaterThan(0);

    // Every source and its lines, both ways round.
    const sources = `
      select p.bill_id as source, 'bill' as kind, b.branch_id, p.method as way, p.amount from bill_payment p join bill b on b.id = p.bill_id where p.method in ('cash', 'upi', 'card')
      union all select id, 'cancel', branch_id, returned_method, -returned_amount from bill where returned_method is not null
      union all select id, 'return', branch_id, given_method, -given from bill_return where given_method is not null
      union all select id, 'payment', branch_id, method, -amount from customer_entry where type = 'payment'
      union all select e.id, 'reversal', x.branch_id, x.method, -e.amount from customer_entry e join customer_entry x on x.id = e.reverses and x.type = 'payment' where e.type = 'reversal'
      union all select id, 'refund', branch_id, method, -amount from customer_entry where type = 'refund' and bill_id is null
      union all select e.id, 'expense', e.branch_id, p.way, -p.amount from expense_payment p join expense e on e.id = p.expense_id
      union all select e.id, 'expense_undone', e.branch_id, p.way, p.amount from expense_payment p join expense e on e.id = p.expense_id where e.state in ('refused', 'cancelled')`;
    const lines = `select coalesce(bill_id, return_id, entry_id, expense_id) as source, kind, branch_id, way, amount from cash_line where kind not in ${NO_SOURCE}`;
    const grouped = (from: string) => `select source, kind, branch_id, way, sum(amount) as amount from (${from}) x group by 1, 2, 3, 4`;
    expect(await q(`(${grouped(sources)} except ${grouped(lines)}) union all (${grouped(lines)} except ${grouped(sources)})`), what).toEqual([]);
    // A move comes to nothing, and an undo takes back exactly its line.
    expect(await q("select move_id from cash_line where kind = 'move' group by move_id having sum(amount) <> 0 or count(*) <> 2"), what).toEqual([]);
    expect(await q(`select u.id from cash_line u join cash_line l on l.id = u.undoes
      where u.amount <> -l.amount or u.way is distinct from l.way or u.account_id is distinct from l.account_id`), what).toEqual([]);
    // Every balance equals its lines.
    for (const branch of branches) {
      const [{ n }] = (await q('select coalesce(sum(amount), 0)::text as n from cash_line where branch_id = $1 and account_id is null', [branch])) as [Body];
      expect(paise(ok(await k.owner.get('/cashbook/drawer', k.at(branch))).balance), what).toBe(paise(n));
    }
    const [{ n: banked }] = (await q('select coalesce(sum(amount), 0)::text as n from cash_line where account_id = $1', [bank])) as [Body];
    expect(paise(ok(await k.owner.get('/cashbook/banks', k.at())).accounts.find((a: Body) => a.id === bank).balance), what).toBe(paise(banked));
    // An "already counted" line takes its line back out of the same drawer and period.
    expect(await q(`select c.id from cash_line c join cash_line l on l.id = c.covers
      where c.amount <> -l.amount or c.branch_id <> l.branch_id or c.period is distinct from l.period or c.account_id is not null`), what).toEqual([]);
    expect(await q("select 1 as x from cash_line where kind = 'already_counted'"), what).not.toHaveLength(0);
    // Every expense that moved money is paid, taken, or undone; its accounts are those of its lines.
    expect(await q(`select p.expense_id from expense_payment p join expense e on e.id = p.expense_id
      where (e.state = 'waiting' and not e.taken) or (p.account_id is not null and not exists
        (select 1 from cash_line l where l.expense_id = p.expense_id and l.account_id = p.account_id and l.amount = -p.amount))`), what).toEqual([]);
    // Each period's lines add up to what its count found.
    expect(await q(`
      select c.branch_id, c.no from cash_count c left join cash_count p on p.branch_id = c.branch_id and p.no = c.no - 1
      where coalesce(p.counted, 0) + coalesce((select sum(amount) from cash_line l where l.branch_id = c.branch_id and l.account_id is null and l.period = c.no - 1), 0) <> c.counted`), what).toEqual([]);
    expect(await q(`select id from cash_line l where account_id is null and period > (select count(*) from cash_count c where c.branch_id = l.branch_id)`), what).toEqual([]);

    const [{ d: date }] = (await q("select (now() at time zone 'Asia/Kolkata')::date::text as d")) as [Body];
    for (const branch of branches) {
      const summary = ok(await k.owner.get(`/bills/summary?date=${date}`, k.at(branch)));
      for (const way of WAYS) {
        const [{ n }] = (await q(`select coalesce(sum(amount), 0)::text as n from cash_line where branch_id = $1 and way = $2
          and kind not in ${NO_SOURCE} and kind not in ('expense', 'expense_undone')`, [branch, way])) as [Body];
        expect(paise(n), `${way} of ${branch}, ${what}`).toBe(paise(summary.net[way]));
      }
    }
  }, ROUNDS * 4_500);
});
