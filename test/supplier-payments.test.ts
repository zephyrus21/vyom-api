// Paying suppliers: what a payment and its undoing do to the money and to what is owed, and who may see either.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { countDrawer, inDrawer } from './cash-kit.ts';
import type { Client } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let k: Kit;
let rice: Item;
let sharma: string; // a supplier
let bank: string;
let payer: Client; // may pay, sees nothing of what is owed
beforeEach(async () => {
  k = await billShop(app);
  rice = await k.item('Rice');
  sharma = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: 'Sharma Traders' }, k.at()), 201).id;
  bank = (await q('select upi_account_id as id from branch where id = $1', [k.shop.branchId]))[0]!.id;
  payer = await k.staff('payer', ['purchases.pay', 'purchases.create', 'suppliers.view', 'items.cost']);
});

const main = () => k.shop.branchId;
const day = async (back = 0) =>
  (await q("select ((now() at time zone 'Asia/Kolkata')::date - $1::int)::text as d", [back]))[0]!.d as string;
const counted = (amount: bigint) => countDrawer(k.shop.shopId, k.shop.ownerId, main(), amount);
const cash = (amount: string) => ({ way: 'cash', accountId: null, amount });
const upi = (amount: string) => ({ way: 'upi', accountId: null, amount });

const purchaseBody = async (price: string | null, o: Body = {}): Promise<Body> => ({
  requestKey: randomUUID(), kind: 'purchase', supplierId: sharma, billState: 'later', billDate: await day(),
  lines: [{ variantId: rice.variant, qty: '1', price }], ...o,
});
const buy = async (price: string | null, o: Body = {}) => ok(await k.owner.post('/purchases', await purchaseBody(price, o), k.at()), 201);
const door = async (amount: string, o: Body = {}) => ({ amount, date: await day(), parts: [cash(amount)], ...o });
const body = async (amount: string, o: Body = {}): Promise<Body> => ({ requestKey: randomUUID(), ...(await door(amount)), ...o });
const pay = async (amount: string, o: Body = {}, who = k.owner, branch = main()) =>
  who.post(`/suppliers/${sharma}/payments`, await body(amount, o), k.at(branch));
const paid = async (amount: string, o: Body = {}, who = k.owner) => ok(await pay(amount, o, who), 201);
const undo = (p: Body, o: Body = {}, who = k.owner, branch = main()) =>
  who.post(`/supplier-payments/${p.id}/undo`, { requestKey: randomUUID(), reason: 'Wrong amount', ...o }, k.at(branch));

const linesOf = async (p: Body) =>
  (await q('select kind, amount::text as amount, way, account_id from cash_line where supplier_payment_id = $1 order by seq', [p.id])).map(
    (l) => [l.kind, l.amount, l.way, l.account_id === null ? 'drawer' : l.account_id === bank ? 'bank' : 'other'],
  );
const entries = async () =>
  (await q('select kind, amount::text as amount from supplier_entry where supplier_id = $1 order by seq', [sharma])).map((e) => [e.kind, e.amount]);
const owing = async () => ok(await k.owner.get(`/suppliers/${sharma}`)).money;
const count = async (table: string) => (await q(`select count(*)::int as n from ${table} where shop_id = $1`, [k.shop.shopId]))[0]!.n as number;

describe('paying a supplier', () => {
  it('pays by cash and bank out of the branch one works in, once, the picked bill first', async () => {
    const first = await buy('100', { billDate: await day(2) });
    const second = await buy('60');
    const b = await body('80', { parts: [cash('50'), upi('30')], picks: [second.id], note: 'by hand' });
    const send = () => k.owner.post(`/suppliers/${sharma}/payments`, b, k.at());
    const p = ok(await send(), 201);
    expect(ok(await send(), 201).id).toBe(p.id);
    expect(p.number).toMatch(/^MN\/PP[0-9]{4}\/0001$/);
    expect(p).toMatchObject({
      supplierName: 'Sharma Traders', amount: '80.00', note: 'by hand', paidOn: await day(), actorName: 'Owner', undone: null,
      parts: [cash('50.00'), { way: 'upi', accountId: bank, amount: '30.00' }],
      bills: [{ purchaseId: second.id, number: second.number }],
    });
    expect(await linesOf(p)).toEqual([['supplier', '-50.00', 'cash', 'drawer'], ['supplier', '-30.00', 'upi', 'bank']]);
    expect((await entries()).at(-1)).toEqual(['payment', '-80.00']);

    const money = await owing();
    expect(money.balance).toBe('80.00');
    expect(money.bills.map((x: Body) => [x.purchaseId, x.left])).toEqual([[second.id, '0.00'], [first.id, '80.00']]);
    const row = { id: p.id, number: p.number, paidOn: await day(), amount: '80.00', branchName: p.branchName, opens: true, undone: false };
    expect(money.payments).toEqual([row]);
    expect(ok(await k.owner.get(`/purchases/${second.id}`)).payments).toEqual([row]);
    expect(ok(await k.owner.get(`/purchases/${first.id}`)).payments).toEqual([]);
    expect(ok(await k.owner.get(`/supplier-payments/${p.id}`)).number).toBe(p.number);

    const book = ok(await k.owner.post('/cashbook/lines/search', { kinds: ['supplier'] }, k.at()));
    expect(book.lines.map((l: Body) => [l.note, l.ref, l.supplierPaymentId])).toEqual([
      ['Sharma Traders', p.number, p.id],
      ['Sharma Traders', p.number, p.id],
    ]);
    expect([book.totalOut, book.expenses]).toEqual(['-80.00', '0.00']);
    refused(await k.owner.post(`/cashbook/lines/${book.lines[0].id}/undo`, { requestKey: randomUUID(), reason: 'x' }, k.at()), 'VALIDATION');
  });

  it('asks only a person who sees what is owed before an advance is made, and tells nobody else', async () => {
    await buy('100');
    const e = refused(await pay('130'), 'MORE_THAN_OWED');
    expect(e.details).toEqual({ owed: '100.00', advance: '30.00' });
    expect(await count('supplier_payment')).toBe(0);
    await paid('130', { anyway: true });
    expect(refused(await pay('5'), 'MORE_THAN_OWED').details).toEqual({ owed: '0.00', advance: '5.00' });

    const p = await paid('500', {}, payer);
    expect(Object.keys(p).sort()).toEqual(
      ['actorName', 'amount', 'at', 'belowZero', 'bills', 'branchId', 'branchName', 'id', 'note', 'number', 'paidOn', 'parts', 'supplierId', 'supplierName', 'undone'],
    );
    expect(p.bills).toEqual([]);
    expect((await payer.get(`/supplier-payments/${p.id}`)).statusCode).toBe(403);
    expect(ok(await payer.get(`/suppliers/${sharma}`)).money).toBeUndefined();
  });

  it('refuses what is not theirs to do', async () => {
    const theirs = await buy('10');
    expect((await pay('5', { picks: [theirs.id] }, payer)).statusCode).toBe(403);
    const clerk = await k.staff('clerk', ['suppliers.view', 'suppliers.financial']);
    expect((await pay('5', {}, clerk)).statusCode).toBe(403);
    const other = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: 'Other' }, k.at()), 201).id;
    const notTheirs = await buy('10', { supplierId: other });
    refused(await pay('5', { picks: [notTheirs.id] }), 'VALIDATION');
    await q("update purchase set state = 'cancelled' where id = $1", [theirs.id]);
    refused(await pay('5', { picks: [theirs.id] }), 'VALIDATION');
    refused(await pay('5', { date: await day(31) }), 'VALIDATION');
    refused(await pay('5', { parts: [cash('4')] }), 'VALIDATION');
    await q('update supplier set archived_at = now() where id = $1', [sharma]);
    refused(await pay('5', { anyway: true }), 'VALIDATION');
    expect(await count('supplier_payment')).toBe(0);
  });

  it('asks about an earlier count and warns below zero, when paying and when undoing', async () => {
    await buy('100');
    await counted(2000n);
    const e = refused(await pay('50', { lastCountAt: null }), 'CASH_QUESTION');
    const p = await paid('50', { lastCountAt: e.details.lastCountAt });
    expect(p.belowZero).toBe(true);
    const before = await paid('30', { cash: 'before' });
    expect(await linesOf(before)).toEqual([['supplier', '-30.00', 'cash', 'drawer'], ['already_counted', '30.00', 'cash', 'drawer']]);
    expect(await inDrawer(main())).toBe('-30.00');

    await counted(1000n);
    refused(await undo(p), 'CASH_QUESTION');
    ok(await undo(p, { cashBack: 'wrong' }));
    expect((await linesOf(p)).slice(1).map((l) => l[0])).toEqual(['supplier_undone', 'already_counted']);
    expect(await inDrawer(main())).toBe('10.00');
  });

  it('is undone once, with a reason, by opposite entries, also for a supplier since put away', async () => {
    await buy('80');
    const p = await paid('80', { parts: [cash('50'), upi('30')] });
    await q('update supplier set archived_at = now() where id = $1', [sharma]);
    expect((await undo(p, { reason: '' })).statusCode).toBe(400);
    const b = { requestKey: randomUUID(), reason: 'Never paid' };
    const send = () => payer.post(`/supplier-payments/${p.id}/undo`, b, k.at());
    const done = ok(await send());
    expect(ok(await send()).id).toBe(p.id);
    expect(done.undone).toMatchObject({ reason: 'Never paid', by: 'payer' });
    refused(await undo(p), 'VALIDATION');
    expect(await linesOf(p)).toEqual([
      ['supplier', '-50.00', 'cash', 'drawer'], ['supplier', '-30.00', 'upi', 'bank'],
      ['supplier_undone', '50.00', 'cash', 'drawer'], ['supplier_undone', '30.00', 'upi', 'bank'],
    ]);
    expect((await entries()).slice(1)).toEqual([['payment', '-80.00'], ['payment_undone', '80.00']]);
    const money = await owing();
    expect([money.balance, money.payments[0].undone, money.bills[0].left]).toEqual(['80.00', true, '80.00']);
    const [log] = await q("select notes from activity_log where shop_id = $1 and notes like 'Undid%'", [k.shop.shopId]);
    expect(log!.notes).toBe(`Undid supplier payment ${p.number} to Sharma Traders.`);
  });

  it('keeps another branch out, and a closed branch for the owner', async () => {
    await buy('100');
    const p = await paid('10');
    const second = await k.secondBranch();
    const there = await k.staff('there', ['purchases.pay', 'suppliers.view', 'suppliers.financial'], [second]);
    expect((await there.get(`/supplier-payments/${p.id}`)).statusCode).toBe(404);
    expect((await undo(p, {}, there, second)).statusCode).toBe(404);
    expect((await undo(p, {}, k.owner, second)).statusCode).toBe(404);
    expect(ok(await there.get(`/suppliers/${sharma}`)).money.payments).toMatchObject([{ id: p.id, opens: false }]);
    await q('update branch set is_open = false where id = $1', [main()]);
    refused(await pay('5', {}, payer), 'BRANCH_CLOSED');
    refused(await undo(p, {}, payer), 'BRANCH_CLOSED');
    await paid('5');
    ok(await undo(p));
  });
});

describe('paying at the door', () => {
  const buyAndPay = async (price: string | null, amount: string, who = k.owner, o: Body = {}) =>
    who.post('/purchases', await purchaseBody(price, { pay: await door(amount, o) }), k.at());

  it('records purchase and payment as one, picked for it, asking against the balance after it', async () => {
    await buy('40', { billDate: await day(3) });
    const e = refused(await buyAndPay('100', '150'), 'MORE_THAN_OWED');
    expect(e.details).toEqual({ owed: '140.00', advance: '10.00' });
    refused(await buyAndPay('100', '50', k.owner, { date: await day(31) }), 'VALIDATION');
    expect([await count('purchase'), await count('supplier_payment'), await count('delivery')]).toEqual([1, 0, 2]);

    const b = await purchaseBody('100', { pay: await door('100') });
    const send = () => k.owner.post('/purchases', b, k.at());
    const p = ok(await send(), 201);
    expect(ok(await send(), 201).id).toBe(p.id);
    expect(p.money).toMatchObject({ owed: '100.00', left: '0.00', state: 'paid' });
    expect(p.payments).toMatchObject([{ amount: '100.00', undone: false }]);
    expect(p.belowZero).toBe(false);
    expect((await entries()).slice(1)).toEqual([['purchase', '100.00'], ['payment', '-100.00']]);
    expect(await linesOf(p.payments[0])).toEqual([['supplier', '-100.00', 'cash', 'drawer']]);
    expect(await count('supplier_payment')).toBe(1);
  });

  it('needs the right to pay, shows the payer only their own payment, and none for goods made here', async () => {
    const keeper = await k.staff('keeper', ['purchases.create', 'suppliers.view', 'items.cost']);
    expect((await buyAndPay('10', '5', keeper)).statusCode).toBe(403);
    const b = await purchaseBody('10', { pay: await door('25') });
    const made = { requestKey: randomUUID(), kind: 'made', billDate: await day(), lines: b.lines, pay: b.pay };
    expect((await k.owner.post('/purchases', made, k.at())).statusCode).toBe(400);
    const p = ok(await payer.post('/purchases', b, k.at()), 201);
    expect(p.payments).toMatchObject([{ amount: '25.00' }]);
    expect(p.money).toBeUndefined();
    expect(ok(await payer.get(`/purchases/${p.id}`)).payments).toEqual([]);
    ok(await buyAndPay(null, '5', k.owner, { anyway: true }), 201);
  });
});
