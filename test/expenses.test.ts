// Expenses: what each state does to the money, who may do it, and how it is read back.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billShop, ok, q, refused, type Body, type Kit } from './bill-kit.ts';
import { allLines, countDrawer, inDrawer } from './cash-kit.ts';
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
let tea: string; // a category
let bank: string;
let cashier: Client; // records, sees only their own
let clerk: Client; // records, sees all
beforeEach(async () => {
  k = await billShop(app);
  tea = (await q("select id from expense_category where name = 'Rent'"))[0]!.id;
  bank = (await q('select upi_account_id as id from branch where id = $1', [k.shop.branchId]))[0]!.id;
  cashier = await k.staff('cashier', ['expense.create']);
  clerk = await k.staff('clerk', ['expense.create', 'expense.view']);
});

const main = () => k.shop.branchId;
const day = async (back = 0) =>
  (await q("select ((now() at time zone 'Asia/Kolkata')::date - $1::int)::text as d", [back]))[0]!.d as string;
const counted = (amount: bigint) => countDrawer(k.shop.shopId, k.shop.ownerId, main(), amount);
const cash = (amount: string) => ({ way: 'cash', accountId: null, amount });
const paid = async (amount: string, o: Body = {}) => ({ date: await day(), parts: [cash(amount)], ...o });

async function form(amount = '50', o: Body = {}): Promise<Body> {
  return { requestKey: randomUUID(), categoryId: tea, costDate: await day(), amount, gst: null, pay: null, ...o };
}
const record = async (o: Body = {}, who = k.owner, amount = '50') => ok(await who.post('/expenses', await form(amount, o), k.at()), 201);
const send = (e: Body, what: 'pay' | 'refuse' | 'cancel', o: Body = {}, who = k.owner) =>
  who.post(`/expenses/${e.id}/${what}`, { requestKey: randomUUID(), version: e.version, ...(what === 'pay' ? { pay: null } : { reason: 'x' }), ...o }, k.at());
const patch = (e: Body, o: Body, who = k.owner) => who.patch(`/expenses/${e.id}`, { version: e.version, ...o }, k.at());
/** The lines of one expense: kind, amount, way, where. */
const linesOf = async (e: Body) =>
  (await q('select kind, amount::text as amount, way, account_id, on_date::text as d from cash_line where expense_id = $1 order by seq', [e.id])).map(
    (l) => [l.kind, l.amount, l.way, l.account_id === null ? 'drawer' : l.account_id === bank ? 'bank' : 'other'],
  );

describe('recording and deciding', () => {
  it('records and pays in one step, numbered per branch and year, on the day paid', async () => {
    const d = await day(30);
    const e = await record({ pay: await paid('50', { date: d }) });
    expect([e.state, e.taken, e.paidDate, e.decidedBy, e.version]).toEqual(['paid', false, d, 'Owner', 1]);
    expect(e.number).toMatch(/^MN\/E[0-9]{4}\/0001$/);
    expect(e.parts).toEqual([{ way: 'cash', accountId: null, accountName: null, amount: '50.00' }]);
    expect(await linesOf(e)).toEqual([['expense', '-50.00', 'cash', 'drawer']]);
    expect((await allLines())[0]!.on_date).toBe(d);
    expect((await record()).number).toMatch(/0002$/);
  });

  it('leaves a waiting one without money, and pays it when approved', async () => {
    const e = await record({}, cashier);
    expect([e.state, e.paidDate, e.parts, e.mine]).toEqual(['waiting', null, [], true]);
    expect(await linesOf(e)).toEqual([]);
    refused(await send(e, 'pay'), 'VALIDATION'); // how?
    const done = ok(await send(e, 'pay', { pay: await paid('50') }));
    expect([done.state, done.decidedBy, done.version]).toEqual(['paid', 'Owner', 2]);
    expect(await linesOf(e)).toEqual([['expense', '-50.00', 'cash', 'drawer']]);
    refused(await send(done, 'pay', { pay: await paid('50') }), 'VALIDATION');
  });

  it('writes the line of cash already taken at once, and no second one when approved', async () => {
    const e = await record({ pay: await paid('50') }, cashier);
    expect([e.state, e.taken, e.paidDate]).toEqual(['waiting', true, await day()]);
    expect(await linesOf(e)).toEqual([['expense', '-50.00', 'cash', 'drawer']]);
    refused(await patch(e, { amount: '60' }, cashier), 'VALIDATION');
    refused(await send(e, 'pay', { pay: await paid('50') }), 'VALIDATION');
    const done = ok(await send(e, 'pay'));
    expect([done.state, done.taken]).toEqual(['paid', true]);
    expect(await linesOf(e)).toHaveLength(1);
  });

  it('asks nothing for a waiting one refused, and writes nothing', async () => {
    const e = await record();
    const no = ok(await send(e, 'refuse', { reason: 'Not ours' }));
    expect([no.state, no.reason, no.decidedBy]).toEqual(['refused', 'Not ours', 'Owner']);
    expect(await linesOf(e)).toEqual([]);
    refused(await send(no, 'pay', { pay: await paid('50') }), 'VALIDATION');
    refused(await send(no, 'cancel'), 'VALIDATION');
  });

  it.each([
    ['now', '1000.00', [['expense', '-50.00'], ['already_counted', '50.00'], ['expense_undone', '50.00']], '1050.00'],
    ['wrong', '1000.00', [['expense', '-50.00'], ['already_counted', '50.00'], ['expense_undone', '50.00'], ['already_counted', '-50.00']], '1000.00'],
  ])('refuses cash already taken, after a count, answered "%s"', async (cashBack, _start, lines, drawer) => {
    await counted(100000n);
    const e = await record({ pay: await paid('50', { cash: 'before' }) }, cashier);
    expect(await inDrawer(main())).toBe('1000.00');
    const asked = refused(await send(e, 'refuse'), 'CASH_QUESTION');
    expect(asked.details.lastCountAt).toBeTruthy();
    ok(await send(e, 'refuse', { cashBack }));
    expect((await linesOf(e)).map((l) => [l[0], l[1]])).toEqual(lines);
    expect(await inDrawer(main())).toBe(drawer);
  });

  it('lets the recorder withdraw, puts untallied cash back without a question, and keeps others out', async () => {
    const e = await record({ pay: await paid('50') }, cashier);
    refused(await send(e, 'refuse', {}, await k.staff('other', ['expense.create'])), 'NOT_FOUND');
    refused(await send(e, 'refuse', {}, clerk), 'FORBIDDEN');
    refused(await send(e, 'pay', {}, cashier), 'FORBIDDEN');
    const gone = ok(await send(e, 'refuse', {}, cashier));
    expect([gone.state, gone.decidedBy]).toEqual(['refused', 'cashier']);
    expect(await linesOf(e)).toEqual([['expense', '-50.00', 'cash', 'drawer'], ['expense_undone', '50.00', 'cash', 'drawer']]);
  });

  it('puts every part of a cancelled one back where it came from, asking about counted cash', async () => {
    const e = await record({ pay: { date: await day(), parts: [cash('400'), { way: 'transfer', accountId: null, amount: '600' }] } }, k.owner, '1000');
    expect(await linesOf(e)).toEqual([['expense', '-400.00', 'cash', 'drawer'], ['expense', '-600.00', 'transfer', 'bank']]);
    expect(e.parts.map((p: Body) => [p.way, p.accountName, p.amount])).toEqual([['cash', null, '400.00'], ['transfer', 'Bank', '600.00']]);
    await counted(50000n);
    // The branch uses another account now: the money still goes back to the one it left.
    const [other] = await q("insert into money_account (shop_id, name) values ($1, 'New') returning id", [k.shop.shopId]);
    await q('update branch set upi_account_id = $1 where id = $2', [other!.id, main()]);
    refused(await send(e, 'cancel', {}, clerk), 'FORBIDDEN');
    refused(await send(e, 'cancel'), 'CASH_QUESTION');
    const off = ok(await send(e, 'cancel', { cashBack: 'now', reason: 'Twice' }));
    expect([off.state, off.reason]).toEqual(['cancelled', 'Twice']);
    expect((await linesOf(e)).slice(2)).toEqual([['expense_undone', '400.00', 'cash', 'drawer'], ['expense_undone', '600.00', 'transfer', 'bank']]);
    expect(await inDrawer(main())).toBe('900.00');
    refused(await send(off, 'cancel'), 'VALIDATION');
    const [log] = await q("select notes from activity_log where type = 'expense' order by created_at desc limit 1");
    expect(log!.notes).toContain(e.number);
  });

  it('refuses parts, GST and days that are wrong, and ways a person may not use', async () => {
    const bad = async (o: Body, amount = '1000', who = k.owner, code = 'VALIDATION') => refused(await who.post('/expenses', await form(amount, o), k.at()), code);
    const upi = { way: 'upi', accountId: null, amount: '600' };
    await bad({ pay: { date: await day(), parts: [cash('300'), upi] } });
    await bad({ pay: { date: await day(), parts: [upi, { ...upi, amount: '400' }] } });
    await bad({ pay: { date: await day(), parts: [{ ...upi, accountId: randomUUID(), amount: '1000' }] } });
    await bad({ pay: await paid('1000', { date: await day(31) }) });
    await bad({ pay: await paid('1000', { date: await day(-1) }) });
    await bad({ costDate: await day(-1) });
    await bad({ gst: '1000' });
    await bad({ categoryId: randomUUID() });
    await bad({ pay: { date: await day(), parts: [{ ...upi, amount: '1000' }] } }, '1000', cashier, 'FORBIDDEN');
    await bad({ pay: { date: await day(), parts: [cash('400'), upi] } }, '1000', cashier, 'FORBIDDEN');
    await bad({ pay: await paid('900') }, '1000', cashier, 'FORBIDDEN');
    await bad({}, '1000', await k.staff('viewer', ['expense.view']), 'FORBIDDEN');
    expect(await q('select 1 from expense')).toEqual([]);
    expect(await q('select 1 from cash_line')).toEqual([]);
  });

  it('answers a repeat once, and lets only one of two people pay', async () => {
    const body = await form('50', { pay: await paid('50') });
    const [a, b] = [ok(await k.owner.post('/expenses', body, k.at()), 201), ok(await k.owner.post('/expenses', body, k.at()), 201)];
    expect(b.id).toBe(a.id);
    const e = await record({}, cashier);
    const second = await k.staff('boss', ['expense.pay']);
    const pay = await paid('50');
    const both = await Promise.all([send(e, 'pay', { pay }), send(e, 'pay', { pay }, second)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await linesOf(e)).toHaveLength(1);
  });

  it('changes a waiting one by its recorder, and on a paid one only the words, logged old and new', async () => {
    const e = await record({}, cashier);
    refused(await patch(e, { amount: '60' }, clerk), 'FORBIDDEN');
    const changed = ok(await patch(e, { amount: '60', costDate: await day(2), payee: 'Ravi' }, cashier));
    expect([changed.amount, changed.costDate, changed.payee, changed.version]).toEqual(['60.00', await day(2), 'Ravi', 2]);
    refused(await patch(e, { note: 'late' }, cashier), 'EXPENSE_CHANGED');
    const done = ok(await send(changed, 'pay', { pay: await paid('60') }));
    refused(await patch(done, { note: 'n' }, cashier), 'FORBIDDEN');
    refused(await patch(done, { amount: '61' }), 'VALIDATION');
    refused(await patch(done, { costDate: await day() }), 'VALIDATION');
    refused(await patch(done, { gst: '60' }), 'VALIDATION');
    const fixed = ok(await patch(done, { amount: '60', payee: 'Ravi Kumar', gst: '5' }));
    expect([fixed.payee, fixed.gst, fixed.amount]).toEqual(['Ravi Kumar', '5.00', '60.00']);
    const [log] = await q("select notes from activity_log where type = 'expense' order by created_at desc limit 1");
    expect(log!.notes).toContain('"Ravi" to "Ravi Kumar"');
    expect(await linesOf(e)).toHaveLength(1);
  });

  it('warns of a bill number used before for the same person, and saves', async () => {
    const first = await record({ payee: 'Ravi', payeeBillNo: 'A-7' });
    expect(first.sameBill).toBeNull();
    const again = await record({ payee: 'RAVI', payeeBillNo: 'a-7' });
    expect(again.sameBill).toEqual({ id: first.id, number: first.number });
    expect((await record({ payee: 'Other', payeeBillNo: 'A-7' })).sameBill).toBeNull();
  });
});

describe('reading', () => {
  it('searches, filters and adds up, refused and cancelled left out, and shows only one\'s own without the right', async () => {
    const [power] = await q("select id from expense_category where name = 'Cleaning'");
    const a = await record({ payee: 'Ravi', payeeBillNo: 'B-1', note: 'broom' }, k.owner, '100');
    const b = await record({ categoryId: power!.id, pay: await paid('40') }, cashier, '40');
    ok(await send(await record({}, k.owner, '999'), 'refuse'));
    const search = async (o: Body = {}, who = k.owner) => ok(await who.post('/expenses/search', o, k.at()));
    const ids = (r: Body) => r.items.map((x: Body) => x.id).sort();
    const all = await search();
    expect([all.items.length, all.total]).toEqual([3, '140.00']);
    expect(all.categories.map((c: Body) => [c.name, c.total])).toEqual([['Cleaning', '40.00'], ['Rent', '100.00']]);
    for (const text of [a.number, 'ravi', 'b-1', 'broom']) expect(ids(await search({ search: text }))).toContain(a.id);
    expect(ids(await search({ state: 'waiting', payee: 'ravi' }))).toEqual([a.id]);
    expect(ids(await search({ way: 'cash' }))).toEqual([b.id]);
    expect(ids(await search({ categoryId: power!.id, from: await day(), to: await day() }))).toEqual([b.id]);
    expect((await search({ to: await day(1) })).items).toEqual([]);
    const own = await search({}, cashier);
    expect([ids(own), own.total]).toEqual([[b.id], '40.00']);
    refused(await cashier.get(`/expenses/${a.id}`), 'NOT_FOUND');
    ok(await cashier.get(`/expenses/${b.id}`));
    ok(await clerk.get(`/expenses/${a.id}`));
    refused(await (await k.staff('nobody', [])).post('/expenses/search', {}, k.at()), 'FORBIDDEN');
  });

  it("suggests payees of the branch only, and only one's own without the right", async () => {
    const second = await k.secondBranch();
    await record({ payee: 'Here' });
    await record({ payee: 'Mine' }, cashier);
    ok(await k.owner.post('/expenses', await form('5', { payee: 'There' }), k.at(second)), 201);
    expect(ok(await clerk.get('/expenses/payees', k.at())).payees.sort()).toEqual(['Here', 'Mine']);
    expect(ok(await cashier.get('/expenses/payees', k.at())).payees).toEqual(['Mine']);
  });

  it('keeps 3 photos at most, as product photos, unseen without the right or from another branch', async () => {
    const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
    const e = await record({}, cashier);
    const put = (no: number, bytes: Buffer, who = cashier, branch = main()) =>
      who.put(`/expenses/${e.id}/photos/${no}`, bytes, { 'content-type': 'image/png', ...k.at(branch) });
    for (const no of [1, 2, 3]) expect((await put(no, png(`p${no}`))).statusCode).toBe(204);
    refused(await put(4, png('p4')), 'NOT_FOUND');
    refused(await put(1, Buffer.from('not a picture')), 'PHOTO_INVALID');
    refused(await put(1, png('x'.repeat(102_400))), 'PHOTO_INVALID');
    refused(await put(1, png('z'), clerk), 'FORBIDDEN');
    refused(await put(1, png('z'), k.owner, await k.secondBranch()), 'NOT_FOUND');
    const shown = ok(await cashier.get(`/expenses/${e.id}`));
    expect(shown.photos.map((p: Body) => p.no)).toEqual([1, 2, 3]);
    const got = await cashier.get(`/expenses/${e.id}/photos/2?v=${shown.photos[1].version}`);
    expect([got.statusCode, got.rawPayload.equals(png('p2')), got.headers['cache-control']]).toEqual([200, true, 'private, max-age=31536000, immutable']);
    refused(await (await k.staff('other', ['expense.create'])).get(`/expenses/${e.id}/photos/2`), 'NOT_FOUND');
    expect((await cashier.del(`/expenses/${e.id}/photos/2`, k.at())).statusCode).toBe(204);
    refused(await cashier.get(`/expenses/${e.id}/photos/2`), 'NOT_FOUND');
    ok(await send(e, 'pay', { pay: await paid('50') }));
    refused(await put(2, png('p2')), 'FORBIDDEN'); // paid: expense.pay
    expect((await put(2, png('p2'), k.owner)).statusCode).toBe(204);
    const [log] = await q("select notes from activity_log where type = 'expense' order by created_at desc limit 1");
    expect(log!.notes).toContain('photo');
  });
});

describe('categories', () => {
  it('lets a recorder add one, and only store.lists rename or put one away', async () => {
    const id = ok(await cashier.post('/expense-categories', { name: 'Flowers' }), 201).id;
    refused(await cashier.post('/expense-categories', { name: 'flowers' }), 'LIST_NAME_TAKEN');
    refused(await cashier.patch(`/expense-categories/${id}`, { name: 'F' }), 'FORBIDDEN');
    refused(await k.owner.patch(`/expense-categories/${id}`, { name: 'rent' }), 'LIST_NAME_TAKEN');
    expect((await k.owner.patch(`/expense-categories/${id}`, { name: 'Blooms', archived: true })).statusCode).toBe(204);
    const list = ok(await cashier.get('/expense-categories')).items;
    expect(list.at(-1)).toEqual({ id, name: 'Blooms', archived: true });
    refused(await k.owner.post('/expenses', await form('5', { categoryId: id }), k.at()), 'VALIDATION');
  });
});
