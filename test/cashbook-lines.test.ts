// The cash book's lines as the selling routes write them. Every figure here is worked out by hand.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { EXPENSE_CATEGORIES } from '../src/shared/starter-lists.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { allLines, countDrawer, inDrawer } from './cash-kit.ts';
import { exchangeForm } from './exchange-kit.ts';
import { loginPlatformAs, seedPlatformAdmin } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let k: Kit;
let ring: Item; // 500.00
let bank: string;
beforeEach(async () => {
  k = await billShop(app);
  ring = await k.item('Ring', { price: '500', stock: '100' });
  bank = (await q('select upi_account_id as id from branch where id = $1', [k.shop.branchId]))[0]!.id;
});

const main = () => k.shop.branchId;
const today = async () => (await q("select (now() at time zone 'Asia/Kolkata')::date::text as d"))[0]!.d as string;
const newLines = async (from: number) =>
  (await allLines()).slice(from).map((l) => [l.kind, l.amount, l.way, l.account_id === null ? 'drawer' : l.account_id === bank ? 'bank' : 'other']);
const count = async () => (await allLines()).length;
const lastNote = async () => (await q('select notes from activity_log order by created_at desc, id limit 1'))[0]!.notes as string;
const WRONG = "Entered wrong: the drawer's balance is unchanged.";
const NO_CASH = 'Entered wrong: no cash was given back.';
/** What one request adds to the book. */
async function written(run: () => Promise<unknown>) {
  const from = await count();
  await run();
  return newLines(from);
}
const counted = (amount: bigint, branch = main()) => countDrawer(k.shop.shopId, k.shop.ownerId, branch, amount);
const bill = (pay?: Body, o: Body = {}, branch = main()) =>
  k.make([k.line(ring)], { ...(pay ? { pay } : {}), customer: k.person(), ...o }, k.owner, branch);

async function cancel(billId: string, o: Body = {}, branch = main()) {
  const seen = ok(await k.owner.get(`/bills/${billId}/cancel`, k.at(branch)));
  return k.owner.post(`/bills/${billId}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: seen.giveBack, ...o }, k.at(branch));
}
async function takeBack(billId: string, o: Body = {}) {
  const form = await exchangeForm(k, billId, [[1, '1']], []);
  const { value, lowered, returns } = form.seen as Body;
  return k.owner.post(`/bills/${billId}/returns`, {
    requestKey: form.requestKey, ...(form.back as Body), give: 'money', method: 'cash', seen: { value, lowered, give: '500.00', returns }, ...o,
  }, k.at());
}
const customerId = async () => (await q("select id from customer where phone = '9876543210'"))[0]!.id as string;
const pay = async (amount: string, o: Body = {}, branch = main()) =>
  k.account(await customerId(), 'payments', { amount, method: 'cash', ...o }, branch);
const reverse = async (entry: string, o: Body = {}, branch = main()) =>
  k.account(await customerId(), `entries/${entry}/reverse`, { reason: 'x', ...o }, branch);
const lastPayment = async () => (await q("select id from customer_entry where type = 'payment' order by created_at desc limit 1"))[0]!.id as string;
const secondAccount = async (name: string) =>
  (await q('insert into money_account (shop_id, name) values ($1, $2) returning id', [k.shop.shopId, name]))[0]!.id as string;

describe('the lines selling writes by itself', () => {
  it('writes the cash, UPI and card parts of a bill, on its date, and nothing for udhaar, credit or money let go', async () => {
    expect(await written(() => bill({ cash: '300.00', upi: '150.00', udhaar: '50.00' }))).toEqual([
      ['bill', '300.00', 'cash', 'drawer'],
      ['bill', '150.00', 'upi', 'bank'],
    ]);
    const [first] = await allLines();
    expect([first!.on_date, first!.period, first!.branch_id]).toEqual([await today(), 0, main()]);
    expect(await written(() => bill({ card: '500.00' }))).toEqual([['bill', '500.00', 'card', 'bank']]);
    expect(await written(() => bill({ udhaar: '500.00' }))).toEqual([]);
    expect(await written(() => bill({ cash: '499.00' }, { letGo: { note: '' } }))).toEqual([['bill', '499.00', 'cash', 'drawer']]);
    // Credit the shop holds pays for a bill without a line.
    const other = { customer: k.person('9000000009', 'Other') };
    const paid = await bill({ cash: '500.00' }, other);
    ok(await cancel(paid.id, { money: 'keep' }));
    expect(await written(() => bill({ credit: '500.00' }, other))).toEqual([]);
  });

  it('writes what is handed back on a cancel and a return, and both sides of an exchange', async () => {
    const a = await bill();
    expect(await written(async () => ok(await cancel(a.id, { method: 'upi' })))).toEqual([['cancel', '-500.00', 'upi', 'bank']]);
    const b = await bill();
    expect(await written(async () => ok(await cancel(b.id, { money: 'keep' })))).toEqual([]);

    const c = await bill(undefined, { customer: null });
    expect(await written(async () => ok(await takeBack(c.id), 201))).toEqual([['return', '-500.00', 'cash', 'drawer']]);
    const [line] = (await allLines()).slice(-1);
    expect([line!.return_id !== null, line!.bill_id]).toEqual([true, null]);

    // Dearer goods: the difference comes in on the new bill. Cheaper ones: it goes out on the return.
    const dear = await k.item('Gold', { price: '800' });
    const cheap = await k.item('Bun', { price: '100' });
    const d = await bill(undefined, { customer: null });
    const up = await exchangeForm(k, d.id, [[1, '1']], [{ item: dear }]);
    expect(await written(async () => ok(await k.owner.post(`/bills/${d.id}/exchange`, up, k.at()), 201))).toEqual([['bill', '300.00', 'cash', 'drawer']]);
    const e = await bill(undefined, { customer: null });
    const down = await exchangeForm(k, e.id, [[1, '1']], [{ item: cheap }]);
    expect(await written(async () => ok(await k.owner.post(`/bills/${e.id}/exchange`, down, k.at()), 201))).toEqual([['return', '-400.00', 'cash', 'drawer']]);
  });

  it('writes an udhaar payment, its reversal out of the branch that took it, and credit handed back', async () => {
    const se = await k.secondBranch();
    await bill({ udhaar: '500.00' });
    expect(await written(async () => ok(await pay('200.00', {}, se)))).toEqual([['payment', '200.00', 'cash', 'drawer']]);
    const entry = await lastPayment();
    expect(await written(async () => ok(await reverse(entry)))).toEqual([['reversal', '-200.00', 'cash', 'drawer']]);
    expect((await allLines()).at(-1)!.branch_id).toBe(se);
    expect(await inDrawer(se)).toBe('0.00');
    expect(await written(async () => ok(await pay('500.00', { method: 'upi' })))).toEqual([['payment', '500.00', 'upi', 'bank']]);

    // A cash bill kept as credit, then handed back.
    const paid = await bill();
    ok(await cancel(paid.id, { money: 'keep' }));
    const id = await customerId();
    expect(await written(async () => ok(await k.account(id, 'refunds', { amount: '500.00', method: 'card' })))).toEqual([['refund', '-500.00', 'card', 'bank']]);
    // An opening balance and a write-off move no money.
    expect(
      await written(async () => {
        const made = ok(await k.account(id, 'opening', { amount: '50', date: await today() }));
        ok(await reverse(made.id));
        ok(await k.account(id, 'opening', { amount: '50', date: await today() }));
        ok(await k.account(id, 'write-offs', { amount: '50', reason: 'x' }));
      }),
    ).toEqual([]);
  });

  it('gives bank money back out of the account it went into, else the branch’s account now', async () => {
    const byUpi = await bill({ upi: '500.00' });
    const byCard = await bill({ card: '500.00' });
    const returned = await bill({ upi: '500.00' });
    const owing = await bill({ udhaar: '500.00' });
    ok(await pay('500.00', { method: 'upi' }));
    const entry = await lastPayment();
    const paytm = await secondAccount('Paytm');
    await q('update branch set upi_account_id = $1, card_account_id = $1', [paytm]);
    await q('update money_account set archived_at = now() where id = $1', [bank]);

    // The same way: the account the source's money went into, put away or not.
    expect(await written(async () => ok(await cancel(byUpi.id, { method: 'upi' })))).toEqual([['cancel', '-500.00', 'upi', 'bank']]);
    expect(await written(async () => ok(await takeBack(returned.id, { method: 'upi' }), 201))).toEqual([['return', '-500.00', 'upi', 'bank']]);
    expect(await written(async () => ok(await reverse(entry)))).toEqual([['reversal', '-500.00', 'upi', 'bank']]);
    // Another way: the branch's account now.
    expect(await written(async () => ok(await cancel(byCard.id, { method: 'upi' })))).toEqual([['cancel', '-500.00', 'upi', 'other']]);
    expect(owing.total).toBe('500.00');
  });

  it('leaves no line for a refused bill or a rolled-back exchange, and one set for a repeated one', async () => {
    const key = randomUUID();
    const lines = [k.line(ring)];
    const body = k.billBody(lines, { requestKey: key });
    expect(await written(async () => { ok(await k.owner.post('/bills', body, k.at()), 201); ok(await k.owner.post('/bills', body, k.at()), 201); })).toEqual([['bill', '500.00', 'cash', 'drawer']]);
    expect(await written(async () => refused(await k.owner.post('/bills', k.billBody(lines, { pay: { cash: '600.00' } }), k.at()), 'VALIDATION'))).toEqual([]);
    // The return is written first: a new bill that is then refused takes its line back with it.
    const made = await bill(undefined, { customer: null });
    const form = await exchangeForm(k, made.id, [[1, '1']], [{ item: await k.item('Bun', { price: '100' }) }]);
    (form.bill as Body).payments = { cash: '999.00' };
    expect(await written(async () => refused(await k.owner.post(`/bills/${made.id}/exchange`, form, k.at()), 'VALIDATION'))).toEqual([]);
  });
});

describe('cash that a count already covered', () => {
  it('asks nothing while the cash still sits in the open period, or where the drawer was never counted', async () => {
    const before = await bill();
    ok(await cancel(before.id));
    await counted(0n);
    const after = await bill();
    expect(await written(async () => ok(await cancel(after.id)))).toEqual([['cancel', '-500.00', 'cash', 'drawer']]);
    // No cash of this one, and it was made since the count: the cash handed over is new.
    const upi = await bill({ upi: '500.00' });
    expect(await written(async () => ok(await cancel(upi.id)))).toEqual([['cancel', '-500.00', 'cash', 'drawer']]);
  });

  it('asks once a count covered it: "now" moves the drawer, "entered wrong" does not (a bill of 500 taken as cash that was UPI)', async () => {
    const wrong = await bill();
    const right = await bill();
    await counted(100000n);
    await counted(50000n); // 500 missing: the bill that was not cash
    const from = await count();
    const error = refused(await cancel(wrong.id), 'CASH_QUESTION');
    expect(Date.parse(error.details.lastCountAt)).toBeGreaterThan(0);
    expect(await count()).toBe(from);
    expect(await q('select count(*)::int as n from bill where cancelled_at is not null')).toEqual([{ n: 0 }]);

    expect(await written(async () => ok(await cancel(wrong.id, { cashBack: 'wrong' })))).toEqual([
      ['cancel', '-500.00', 'cash', 'drawer'],
      ['already_counted', '500.00', 'cash', 'drawer'],
    ]);
    expect(await lastNote()).toContain(NO_CASH);
    expect(await lastNote()).not.toContain('Gave back');
    const [line, cover] = (await allLines()).slice(-2);
    expect([cover!.covers, cover!.period, cover!.bill_id]).toEqual([line!.id, 2, wrong.id]);
    await bill({ upi: '500.00' });
    expect(await inDrawer(main())).toBe('500.00');

    expect(await written(async () => ok(await cancel(right.id, { cashBack: 'now' })))).toEqual([['cancel', '-500.00', 'cash', 'drawer']]);
    expect(await inDrawer(main())).toBe('0.00');
    expect(await lastNote()).not.toContain('unchanged');
  });

  it('tells a bill, the day, the drawer and the account that a cancel entered wrong gave no cash', async () => {
    const paid = await bill();
    const owed = await bill({ udhaar: '500.00' });
    ok(await pay('500.00'));
    const upi = await bill({ upi: '500.00' });
    await counted(50000n);
    await counted(50000n);
    ok(await cancel(paid.id, { cashBack: 'wrong' }));
    ok(await cancel(owed.id, { cashBack: 'wrong' }));
    ok(await cancel(upi.id, { method: 'upi' }));

    const cancelled = async (id: string) => ok(await k.owner.get(`/bills/${id}`, k.at())).cancelled;
    expect(await cancelled(paid.id)).toMatchObject({ returnedAmount: '500.00', noCash: true });
    expect(await cancelled(upi.id)).toMatchObject({ returnedAmount: '500.00', noCash: false });
    const day = ok(await k.owner.get(`/bills/summary?date=${await today()}`, k.at()));
    // 500 by the cash bill and 500 received on udhaar, both taken out again as entered wrong; the UPI is given back.
    expect([day.cancelReturns.cash, day.cancelReturns.upi, day.cancelWrong, day.net.cash]).toEqual(['0.00', '500.00', '1000.00', '0.00']);
    expect(ok(await k.owner.get('/cashbook/drawer', k.at())).sums).toEqual([]);
    const items = ok(await k.owner.get(`/customers/${await customerId()}/entries`)).items as Body[];
    expect(items.filter((e) => e.noCash).map((e) => [e.type, e.billId])).toEqual([['refund', owed.id]]);
  });

  it('records a payment taken before the count without moving the drawer, and asks when that one is put right', async () => {
    await bill({ udhaar: '500.00' });
    await counted(70000n);
    expect(await written(async () => ok(await pay('50.00', { cash: 'before' })))).toEqual([
      ['payment', '50.00', 'cash', 'drawer'],
      ['already_counted', '-50.00', 'cash', 'drawer'],
    ]);
    const entry = await lastPayment();
    expect(await lastNote()).toBe(`Recorded a payment of 50.00 for customer ${await customerId()} as cash from before the last count: the drawer's balance is unchanged.`);
    expect(await inDrawer(main())).toBe('700.00');
    // In the open period, but it moved nothing.
    refused(await reverse(entry), 'CASH_QUESTION');
    expect(await written(async () => ok(await reverse(entry, { cashBack: 'wrong' })))).toEqual([
      ['reversal', '-50.00', 'cash', 'drawer'],
      ['already_counted', '50.00', 'cash', 'drawer'],
    ]);
    expect(await lastNote()).toContain(`Reversed a payment of 50.00 for customer ${await customerId()}. ${WRONG}`);
    expect(await inDrawer(main())).toBe('700.00');
    // UPI has no drawer and no count.
    expect(await written(async () => ok(await pay('50.00', { method: 'upi', cash: 'before' })))).toEqual([['payment', '50.00', 'upi', 'bank']]);
  });

  it('asks for a payment of another branch, part of it reversed already, and for money from before the cash book', async () => {
    const se = await k.secondBranch();
    const old = await bill();
    await bill({ udhaar: '500.00' });
    ok(await pay('300.00', {}, se));
    const entry = await lastPayment();
    ok(await pay('100.00'));
    const oldEntry = await lastPayment();
    // As if both were from before the update: no lines.
    await q('delete from cash_line where bill_id = $1 or entry_id = $2', [old.id, oldEntry]);
    await q(`insert into customer_entry (shop_id, customer_id, branch_id, type, amount, reverses, on_date, actor_name)
      select shop_id, customer_id, branch_id, 'reversal', 100, id, on_date, 'x' from customer_entry where id = $1`, [entry]);
    await counted(30000n, se);
    await counted(30000n, se);
    await counted(0n);

    // The drawer the money left is named: it is not the one this person is at.
    expect(refused(await reverse(entry), 'CASH_QUESTION').details).toMatchObject({ branchId: se, branchName: 'Second' });
    expect(await written(async () => ok(await reverse(entry, { cashBack: 'wrong' })))).toEqual([
      ['reversal', '-200.00', 'cash', 'drawer'],
      ['already_counted', '200.00', 'cash', 'drawer'],
    ]);
    expect((await allLines()).at(-1)!.branch_id).toBe(se);
    expect(await inDrawer(se)).toBe('300.00');
    refused(await reverse(oldEntry), 'CASH_QUESTION');
    expect(await written(async () => ok(await reverse(oldEntry, { cashBack: 'now' })))).toEqual([['reversal', '-100.00', 'cash', 'drawer']]);
    refused(await cancel(old.id), 'CASH_QUESTION');
    ok(await cancel(old.id, { cashBack: 'now' }));
  });

  it('keeps an archived drawer empty, and archives one only at zero with no expense waiting', async () => {
    const se = await k.secondBranch();
    await bill({ udhaar: '500.00' });
    ok(await pay('300.00', {}, se));
    const entry = await lastPayment();
    const archive = () => k.owner.post(`/branches/${se}/archive`, { archived: true });
    // Never counted: money in the drawer does not stop it. Once counted it does.
    ok(await archive());
    ok(await k.owner.post(`/branches/${se}/archive`, { archived: false }));
    await counted(30000n, se);
    const error = refused(await archive(), 'DRAWER_NOT_EMPTY');
    expect(error.details).toEqual({ amount: '300.00' });
    await counted(0n, se);
    await q(`insert into expense (shop_id, branch_id, number, category_id, cost_date, amount, state, actor_name)
      select $1, $2, 'SE/E2627/0001', id, current_date, 10, 'waiting', 'x' from expense_category where shop_id = $1 limit 1`, [k.shop.shopId, se]);
    expect(refused(await archive(), 'VALIDATION').message).toMatch(/waiting/);
    await q("update expense set state = 'refused'");
    ok(await archive());

    // No question there, whatever is answered: the cash of an archived drawer is always covered.
    expect(await written(async () => ok(await reverse(entry)))).toEqual([
      ['reversal', '-300.00', 'cash', 'drawer'],
      ['already_counted', '300.00', 'cash', 'drawer'],
    ]);
    expect(await inDrawer(se)).toBe('0.00');
    expect(await lastNote()).toContain("The branch is archived: the drawer's balance is unchanged.");
  });
});

describe('new shops and branches', () => {
  it('start with one account, Bank, and the expense categories', async () => {
    await seedPlatformAdmin('admin@example.test');
    const admin = await loginPlatformAs(app, 'admin@example.test');
    const made = ok(await admin.post('/platform/shops', { name: 'New', slug: 'newshop', branch: { name: 'Main', code: 'NW' }, owner: { userId: 'owner', name: 'O', password: 'password-1' }, starter: 'any' }), 201);
    ok(await k.owner.post('/branches', { name: 'Third', code: 'TH', address: '', phone: '', gstin: '', gstStateCode: '' }), 201);
    for (const shopId of [made.id, k.shop.shopId]) {
      const accounts = await q('select id, name from money_account where shop_id = $1', [shopId]);
      expect(accounts.map((a) => a.name)).toEqual(['Bank']);
      const branches = await q('select upi_account_id, card_account_id from branch where shop_id = $1', [shopId]);
      expect(branches.length).toBeGreaterThan(0);
      for (const b of branches) expect([b.upi_account_id, b.card_account_id]).toEqual([accounts[0]!.id, accounts[0]!.id]);
      expect((await q('select name from expense_category where shop_id = $1 order by sort_order', [shopId])).map((c) => c.name)).toEqual(EXPENSE_CATEGORIES);
    }
  });
});
