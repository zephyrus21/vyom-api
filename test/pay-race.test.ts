// Two things about one person's pay at the same moment. The test holds a lock, sends both, waits until both queue, then
// lets go: the one sent first goes first. One wins cleanly, and neither deadlocks.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billShop, ok, q, refused, type Body, type Kit } from './bill-kit.ts';
import { countDrawer, inDrawer } from './cash-kit.ts';
import { holdTransaction, untilBlocked, type Reply } from './helpers.ts';

let app: App;
let k: Kit;
let ravi: string; // 12000 a month since November 2025, in Main
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
  const rate = { kind: 'monthly', amount: '12000', daysOff: '0', holidaysPaid: true };
  ravi = ok(await k.owner.post('/people', { requestKey: randomUUID(), name: 'Ravi', branchId: k.shop.branchId, firstDay: '2025-11-01', rate }), 201).id;
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

type Lock = [string, unknown[]];
const thePerson = (): Lock => ['select 1 from person where id = $1 for no key update', [ravi]];
const theDrawer = (branchId: string): Lock => ["select pg_advisory_xact_lock(hashtextextended('drawer:' || $1, 0))", [branchId]];

/** Sends both while `lock` is held, `first` ahead in the queue. */
async function inOrder(lock: Lock, first: () => Promise<Reply>, second: () => Promise<Reply>): Promise<[Reply, Reply]> {
  const held = await holdTransaction([lock]);
  const a = first();
  await untilBlocked(1);
  const b = second();
  await untilBlocked(2);
  await held.commit();
  return Promise.all([a, b]);
}

const today = async () => (await q("select (now() at time zone 'Asia/Kolkata')::date::text as d"))[0]!.d as string;
const seen = async () => ok(await k.owner.get(`/pay/people/${ravi}/next`)).seen as Body;
const cash = (amount: string) => [{ way: 'cash', accountId: null, amount }];

/** Each is ready to send, with what its screen showed. */
async function confirm(o: Body = {}, branch = k.shop.branchId) {
  const body = { requestKey: randomUUID(), seen: await seen(), lines: [], takeBack: '0', ...o };
  return () => k.owner.post(`/pay/people/${ravi}/payslips`, body, k.at(branch));
}
async function pay(kind: 'pay' | 'advance', amount: string, o: Body = {}, branch = k.shop.branchId) {
  const body = { requestKey: randomUUID(), kind, amount, date: await today(), parts: cash(amount), ...o };
  return () => k.owner.post(`/pay/people/${ravi}/payments`, body, k.at(branch));
}
async function mark() {
  const body = { date: '2025-11-03', marks: [{ personId: ravi, mark: 'off', was: null }] };
  return () => k.owner.put('/attendance/day', body, k.at());
}
const figures = async () => {
  const p = ok(await k.owner.get(`/people/${ravi}`));
  return [p.due, p.advance];
};
const slips = async () => q('select earned::text as earned, undone_at is not null as undone from payslip order by number');

describe('a mark and the confirming of its month', () => {
  it('marked first: the confirming is refused with the new figures', async () => {
    const [marked, made] = await inOrder(thePerson(), await mark(), await confirm());
    ok(marked);
    expect(refused(made, 'PAY_CHANGED').details.next.facts.earned).toBe('11600.00');
    expect(await slips()).toEqual([]);
  });

  it('confirmed first: the payslip has the old figure and the difference is offered', async () => {
    const [made, marked] = await inOrder(thePerson(), await confirm(), await mark());
    ok(made, 201);
    ok(marked);
    expect(await slips()).toEqual([{ earned: '12000.00', undone: false }]);
    expect(ok(await k.owner.get(`/pay/people/${ravi}/next`)).corrections.map((c: Body) => c.amount)).toEqual(['-400.00']);
  });
});

describe('two confirmations of one month', () => {
  it('makes one payslip, and tells the other that the figures changed', async () => {
    const [a, b] = await inOrder(thePerson(), await confirm(), await confirm());
    ok(a, 201);
    refused(b, 'PAY_CHANGED');
    expect(await slips()).toHaveLength(1);
    expect(await figures()).toEqual(['12000.00', '0.00']);
  });

  it('pressed twice with "pay": one payslip, one payment, one line', async () => {
    const press = await confirm({ pay: { amount: '12000', date: await today(), parts: cash('12000') } });
    const [a, b] = await inOrder(thePerson(), press, press);
    expect(ok(b, 201).id).toBe(ok(a, 201).id);
    expect(await slips()).toHaveLength(1);
    expect((await q('select (select count(*) from staff_payment)::int as paid, (select count(*) from cash_line where staff_payment_id is not null)::int as lines'))[0]).toEqual({ paid: 1, lines: 1 });
    expect(await figures()).toEqual(['0.00', '0.00']);
  });
});

describe('paying while the payslip is undone', () => {
  async function ready() {
    const id = ok(await (await confirm())(), 201).id as string;
    const undo = () => k.owner.post(`/pay/payslips/${id}/undo`, { requestKey: randomUUID(), reason: 'wrong' });
    return { undo, paying: await pay('pay', '12000') };
  }

  it('paid first: the payslip stays', async () => {
    const { undo, paying } = await ready();
    const [paid, undone] = await inOrder(thePerson(), paying, undo);
    ok(paid, 201);
    expect(refused(undone, 'VALIDATION').message).toContain('Undo a payment first');
    expect(await slips()).toEqual([{ earned: '12000.00', undone: false }]);
    expect(await figures()).toEqual(['0.00', '0.00']);
  });

  it('undone first: there is nothing to pay', async () => {
    const { undo, paying } = await ready();
    const [undone, paid] = await inOrder(thePerson(), undo, paying);
    ok(undone);
    expect(refused(paid, 'VALIDATION').message).toContain('Nothing is due');
    expect(await figures()).toEqual(['0.00', '0.00']);
    expect(await q('select id from staff_payment')).toEqual([]);
  });
});

describe('a payment and a count of the drawer', () => {
  async function ready() {
    await countDrawer(k.shop.shopId, k.shop.ownerId, k.shop.branchId, 100_000n);
    const [count] = await q(`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from cash_count`);
    const body = { requestKey: randomUUID(), counted: '500', note: '', openedAt: new Date().toISOString() };
    return {
      count: () => k.owner.post('/cashbook/counts', body, k.at()),
      paying: await pay('advance', '500', { lastCountAt: count!.at }),
    };
  }

  it('paid first: the count expects what is left', async () => {
    const { count, paying } = await ready();
    const [paid, counted] = await inOrder(theDrawer(k.shop.branchId), paying, count);
    ok(paid, 201);
    expect(ok(counted, 201).difference).toBe('0.00');
    expect(await inDrawer(k.shop.branchId)).toBe('500.00');
  });

  it('counted first: the payment asks when its cash left, and nothing is written', async () => {
    const { count, paying } = await ready();
    const [counted, paid] = await inOrder(theDrawer(k.shop.branchId), count, paying);
    ok(counted, 201);
    refused(paid, 'CASH_QUESTION');
    expect(await figures()).toEqual(['0.00', '0.00']);
    expect(await q('select id from staff_payment')).toEqual([]);
  });
});

// The branch acted in is not the person's: confirm-and-pay locks both branches, the person, then that branch's drawer.
describe('confirm and pay from another branch beside another payment to the same person', () => {
  async function ready() {
    const second = await k.secondBranch();
    const confirming = await confirm({ pay: { amount: '12000', date: await today(), parts: cash('12000') } }, second);
    return { second, confirming };
  }
  const both = async (second: string) => {
    expect(await figures()).toEqual(['0.00', '100.00']);
    expect(await q('select count(*)::int as n from staff_payment')).toEqual([{ n: 2 }]);
    expect(await inDrawer(second)).toBe('-12000.00');
    expect(await inDrawer(k.shop.branchId)).toBe('-100.00');
  };

  it('confirmed first: both are saved', async () => {
    const { second, confirming } = await ready();
    const [made, paid] = await inOrder(theDrawer(second), confirming, await pay('advance', '100'));
    ok(made, 201);
    ok(paid, 201);
    await both(second);
  });

  it('paid first: both are saved', async () => {
    const { second, confirming } = await ready();
    const [paid, made] = await inOrder(theDrawer(k.shop.branchId), await pay('advance', '100'), confirming);
    ok(paid, 201);
    ok(made, 201);
    await both(second);
  });
});
