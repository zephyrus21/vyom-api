// The dashboard's cards through the routes. Today is pinned to 28 December 2026.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, readShop } from '../src/db/client.ts';
import { CARDS } from '../src/shared/dashboard-schemas.ts';
import { ALL_PERMISSIONS, type PermissionKey } from '../src/shared/permissions.ts';
import { billShop, ok, q, refused, type Body, type Kit } from './bill-kit.ts';
import { exchangeForm } from './exchange-kit.ts';
import type { Client } from './helpers.ts';

let app: App;
let k: Kit;
const at = (day: string) => vi.setSystemTime(new Date(`${day}T06:00:00Z`));
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2026-12-28');
  app = await buildApp();
});
beforeEach(async () => {
  at('2026-12-28');
  k = await billShop(app);
});
afterAll(async () => {
  vi.useRealTimers();
  await app?.close();
  await closeDb();
});

const TODAY = '?from=2026-12-28&to=2026-12-28';
const DECEMBER = '?from=2026-12-01&to=2026-12-28';
const card = async (name: string, query = DECEMBER, c: Client = k.owner) => ok(await c.get(`/dashboard/${name}${query}`));
const post = async (url: string, body: Body, status = 201) => ok(await k.owner.post(url, { requestKey: randomUUID(), ...body }, k.at()), status);
const without = (...keys: PermissionKey[]) => ALL_PERMISSIONS.filter((p) => !keys.includes(p));

describe('rights and limits', () => {
  it('refuses every card without its right, and everything without dashboard.view', async () => {
    const none = await k.staff('none', without('dashboard.view'));
    for (const name of CARDS) refused(await none.get(`/dashboard/${name}${TODAY}`), 'FORBIDDEN');
    refused(await none.put('/me/dashboard', { hidden: [], order: [] }), 'FORBIDDEN');

    const bare = await k.staff('bare', ['dashboard.view']);
    for (const name of ['earned', 'bills', 'money', 'udhaar', 'dues', 'attendance']) refused(await bare.get(`/dashboard/${name}${TODAY}`), 'FORBIDDEN');
    for (const name of ['figures', 'attention', 'days', 'paid', 'best', 'categories']) await card(name, TODAY, bare);
    for (const [i, right] of (['dashboard.profit', 'salary.view', 'expense.view'] as const).entries()) {
      const c = await k.staff(`earn${i}`, without(right));
      refused(await c.get(`/dashboard/earned${TODAY}`), 'FORBIDDEN');
    }
  });

  it('leaves out profit and banks without their rights', async () => {
    const i = await k.item('Tea', { variant: { costPrice: '60' } });
    await k.make([k.line(i)]);
    const c = await k.staff('plain', without('dashboard.profit', 'cashbook.bank'));
    const figures = await card('figures', TODAY, c);
    expect(figures.profit).toBeUndefined();
    for (const name of ['best', 'categories']) {
      const [row] = (await card(name, TODAY, c)).items;
      expect(Object.keys(row)).not.toContain('profit');
      expect(Object.keys(row)).not.toContain('unknownSales');
    }
    expect((await card('money', TODAY, c)).banks).toBeUndefined();
    expect((await card('money', TODAY)).banks).toEqual(expect.any(Array));
  });

  it('takes only branches of the person, at most 366 days, and cards that exist', async () => {
    const other = await k.secondBranch();
    const c = await k.staff('one', ALL_PERMISSIONS);
    refused(await c.get(`/dashboard/figures${TODAY}&branch=${other}`), 'NOT_FOUND');
    refused(await c.get(`/dashboard/figures${TODAY}&branch=${randomUUID()}`), 'NOT_FOUND');
    await card('figures', `${TODAY}&branch=${other}`);
    await card('days', '?from=2025-12-28&to=2026-12-28');
    for (const query of ['?from=2025-12-27&to=2026-12-28', '?from=2026-12-28&to=2026-12-27', '?from=2026-02-30&to=2026-03-01', '']) {
      refused(await k.owner.get(`/dashboard/figures${query}`), 'VALIDATION');
    }
    refused(await k.owner.get(`/dashboard/nothing${TODAY}`), 'NOT_FOUND');
    refused(await k.owner.get(`/dashboard/toString${TODAY}`), 'NOT_FOUND');
  });
});

describe('sales', () => {
  it('equals the Bills page day by day, with a cancelled bill out', async () => {
    const tea = await k.item('Tea', { variant: { costPrice: '60' } });
    at('2026-12-26');
    const first = await k.make([k.line(tea, { qty: '2' })]);
    const wrong = await k.make([k.line(tea)]);
    ok(await k.owner.post(`/bills/${wrong.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '100.00' }, k.at()));
    at('2026-12-28');
    await k.make([k.line(tea, { qty: '3' })]);

    const days = await card('days', '?from=2026-12-26&to=2026-12-28');
    expect(days.unit).toBe('day');
    const bills = [] as number[];
    for (const d of days.items as { from: string; sales: string }[]) {
      const list = ok(await k.owner.post('/bills/search', { from: d.from, to: d.from, cancelled: false }, k.at())).items as { total: string }[];
      expect(Number(d.sales)).toBe(list.reduce((n, x) => n + Number(x.total), 0));
      bills.push(Number((await card('figures', `?from=${d.from}&to=${d.from}`)).bills));
    }
    expect(days.items.map((d: Body) => d.sales)).toEqual(['200.00', '0.00', '300.00']);
    expect(bills).toEqual([1, 0, 1]);
    expect(first.id).toBeTruthy();

    const figures = await card('figures', '?from=2026-12-26&to=2026-12-28');
    expect(figures).toMatchObject({ sales: '500.00', bills: 2, items: '5' });
    expect(figures.profit).toMatchObject({ profit: '200.00', knownSales: '500.00', cost: '300.00', unknownSales: '0.00' });
  });

  it('splits the bills by how they were paid, as the report does, with a cancelled bill and other days out', async () => {
    const tea = await k.item('Tea');
    at('2026-12-26');
    await k.make([k.line(tea)]);
    at('2026-12-28');
    await k.make([k.line(tea, { qty: '3' })], { customer: k.person(), pay: { udhaar: '100', upi: '150', cash: '50' } });
    await k.make([k.line(tea)]);
    const wrong = await k.make([k.line(tea)]);
    ok(await k.owner.post(`/bills/${wrong.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '100.00' }, k.at()));

    const paid = await card('paid', TODAY);
    expect(paid).toEqual({ bills: 2, ways: [{ method: 'cash', amount: '150.00' }, { method: 'upi', amount: '150.00' }, { method: 'udhaar', amount: '100.00' }] });
    const report = ok(await k.owner.get(`/reports/sales-payment${TODAY}`)).tables[0].rows as [string, number, string][];
    expect(report.map((r) => r[2])).toEqual(paid.ways.map((w: Body) => w.amount));
    const other = await k.secondBranch();
    expect(await card('paid', `${TODAY}&branch=${other}`)).toEqual({ bills: 0, ways: [] });
  });

  it('leaves the GST charged out of the sales', async () => {
    await q("update branch set gstin = '27ABCDE1234F1Z5', gst_state_code = '27'");
    const pot = await k.item('Pot', { price: '118', hsn: '1234', gstRate: '18', variant: { costPrice: '60' } });
    await k.make([k.line(pot, { seen: { price: '118', gstRate: '18' } })], { kind: 'gst', customer: { ...k.person(), address: 'Pune' } });
    expect((await card('figures', TODAY)).sales).toBe('100.00');
    expect((await card('bills', TODAY)).items[0].total).toBe('118.00');
  });

  it('takes a return off on the day of the return', async () => {
    const tea = await k.item('Tea', { variant: { costPrice: '60' } });
    at('2026-12-26');
    const bill = await k.make([k.line(tea, { qty: '2' })]);
    at('2026-12-28');
    const form = await exchangeForm(k, bill.id, [[1, '1']], []);
    await post(`/bills/${bill.id}/returns`, { lines: form.back.lines, reason: '', outsideRules: false, give: 'money', method: 'cash', seen: { value: '100.00', lowered: '0.00', give: '100.00', returns: 0 } });
    const days = await card('days', '?from=2026-12-26&to=2026-12-28');
    expect(days.items.map((d: Body) => d.sales)).toEqual(['200.00', '0.00', '-100.00']);
  });

  it('compares with the days just before, or the same days of the month before, or says there is none', async () => {
    const tea = await k.item('Tea', { variant: { costPrice: '60' } });
    await k.make([k.line(tea)]);
    expect((await card('figures', TODAY)).before).toBeNull();
    at('2026-12-27');
    await k.make([k.line(tea, { qty: '2' })]);
    at('2026-11-28');
    await k.make([k.line(tea, { qty: '4' })]);
    at('2026-12-28');
    expect((await card('figures', TODAY)).before).toEqual({ sales: '200.00', bills: 1, items: '2', profit: '80.00' });
    expect((await card('figures', `${DECEMBER}&compare=month`)).before).toMatchObject({ sales: '400.00', bills: 1 });
    expect((await card('figures', DECEMBER)).before).toMatchObject({ sales: '400.00' }); // the 28 days before
    expect((await card('figures', '?from=2026-12-22&to=2026-12-28')).before).toBeNull();
  });

  it('puts the days before beside each day, and none where the month before is shorter', async () => {
    const tea = await k.item('Tea', { stock: '100', variant: { costPrice: '60' } });
    for (const [day, qty] of [['2026-05-05', '6'], ['2026-10-27', '2'], ['2026-11-10', '5'], ['2026-11-28', '4'], ['2026-12-25', '1'], ['2026-12-28', '3']] as const) {
      at(day);
      await k.make([k.line(tea, { qty })]);
    }
    const before = (d: Body) => d.items.map((i: Body) => i.before);
    expect(before(await card('days', '?from=2026-12-26&to=2026-12-28'))).toEqual(['0.00', '0.00', '100.00']); // 23 to 25 December
    const month = before(await card('days', `${DECEMBER}&compare=month`));
    expect(month).toHaveLength(28);
    expect(month.at(-1)).toBe('400.00');
    expect(before(await card('days', '?from=2026-03-01&to=2026-03-31&compare=month')).slice(-4)).toEqual(['0.00', null, null, null]);
    const weeks = await card('days', '?from=2026-11-27&to=2026-12-28'); // 32 days, so by week, against 26 October to 26 November
    expect(before(weeks)).toEqual(['200.00', '0.00', '500.00', '0.00', '0.00']);
    const months = await card('days', '?from=2026-09-01&to=2026-12-28'); // against 5 May to 31 August
    expect(before(months)).toEqual(['600.00', '0.00', '0.00', '0.00']);
  });

  it("gives a customer's spending for the last 12 months, less what came back, adding up to their spending", async () => {
    const tea = await k.item('Tea', { variant: { costPrice: '60' } });
    const sell = (day: string, qty: string) => (at(day), k.make([k.line(tea, { qty })], { customer: k.person() }));
    await sell('2026-01-31', '1');
    const bill = await sell('2026-10-05', '3');
    const wrong = await sell('2026-11-05', '5');
    ok(await k.owner.post(`/bills/${wrong.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '500.00' }, k.at()));
    at('2026-12-28');
    const form = await exchangeForm(k, bill.id, [[1, '1']], []);
    await post(`/bills/${bill.id}/returns`, { lines: form.back.lines, reason: '', outsideRules: false, give: 'money', method: 'cash', seen: { value: '100.00', lowered: '0.00', give: '100.00', returns: 0 } });
    await k.make([k.line(tea)], { customer: k.person('9876543211', 'Ravi') });
    const [{ id }] = (await q("select id from customer where phone = '9876543210'")) as [{ id: string }];
    const c = ok(await k.owner.get(`/customers/${id}`));
    expect(c.months).toHaveLength(12);
    expect(c.months[0]).toEqual({ month: '2026-01', spent: '100.00' });
    expect(c.months.slice(-3)).toEqual([{ month: '2026-10', spent: '200.00' }, { month: '2026-11', spent: '0.00' }, { month: '2026-12', spent: '0.00' }]);
    expect(c.spend).toBe('300.00');
  });

  it('groups by week over 31 days and by month over 92', async () => {
    const d = (from: string) => card('days', `?from=${from}&to=2026-12-28`);
    expect(await d('2026-11-28')).toMatchObject({ unit: 'day' });
    const weeks = await d('2026-11-27');
    expect(weeks.unit).toBe('week');
    expect(weeks.items[0]).toMatchObject({ from: '2026-11-27', to: '2026-12-03' });
    expect(weeks.items.at(-1).to).toBe('2026-12-28');
    expect((await d('2026-09-28')).unit).toBe('week');
    const months = await d('2026-09-27');
    expect(months.unit).toBe('month');
    expect(months.items.map((m: Body) => [m.from, m.to])).toEqual([
      ['2026-09-27', '2026-09-30'], ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-28'],
    ]);
  });

  it('lists best sellers and categories, without calling an unknown cost profit', async () => {
    const tea = await k.item('Tea', { variant: { costPrice: '60' } });
    const loose = await k.item('Loose', { price: '500' });
    await k.make([k.line(tea, { qty: '2' }), k.line(loose)]);
    expect((await card('best', TODAY)).items).toEqual([
      { productId: loose.product, name: 'Loose', unit: 'pcs', qty: '1', sales: '500.00', profit: null, unknownSales: '500.00' },
      { productId: tea.product, name: 'Tea', unit: 'pcs', qty: '2', sales: '200.00', profit: '80.00', unknownSales: '0.00' },
    ]);
    expect((await card('categories', TODAY)).items).toEqual([{ categoryId: null, name: 'No category', sales: '700.00', profit: '80.00', unknownSales: '500.00' }]);
    expect((await card('bills', TODAY)).items).toMatchObject([{ total: '700.00' }]);
    // Archived since: it was sold all the same.
    const before = (await card('best', TODAY)).items;
    const [left] = await q('select sum(qty)::int::text as n from stock_batch where variant_id = $1', [tea.variant]);
    const [reason] = await q('select id from stock_reason where shop_id = $1 limit 1', [k.shop.shopId]);
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: tea.variant, qty: left!.n, inPieces: false, reasonId: reason!.id, isLoss: false, notes: '' }, k.at()));
    ok(await k.owner.del(`/products/${tea.product}`, k.at()), 204);
    expect((await q('select archived_at is not null as gone from product where id = $1', [tea.product]))[0]).toEqual({ gone: true });
    expect((await card('best', TODAY)).items.map((i: Body) => [i.name, i.sales])).toEqual(before.map((i: Body) => [i.name, i.sales]));
  });
});

describe('an empty shop', () => {
  it('answers every card with something true and nothing to do', async () => {
    const got = Object.fromEntries(await Promise.all(CARDS.map(async (name) => [name, await card(name, TODAY)] as const)));
    expect(got.figures).toMatchObject({ sales: '0.00', bills: 0, items: '0', before: null });
    expect(got.figures.profit).toEqual({ profit: '0.00', knownSales: '0.00', cost: '0.00', unknownSales: '0.00', notFinal: '0.00' });
    expect(got.earned).toMatchObject({ month: '2026-12', earned: '0.00', open: { monthOver: false, unpaidPeople: 0 } });
    expect(got.attention).toEqual({ lines: [], owing: null });
    expect(got.days.items).toEqual([{ from: '2026-12-28', to: '2026-12-28', sales: '0.00', before: '0.00' }]);
    expect([got.best.items, got.categories.items, got.bills.items]).toEqual([[], [], []]);
    expect(got.paid).toEqual({ bills: 0, ways: [] });
    expect(got.money).toEqual({ drawers: [{ branchId: k.shop.branchId, branchName: 'Main', balance: null }], banks: expect.any(Array) });
    expect(got.udhaar).toEqual({ customers: 0, owed: '0.00' });
    expect(got.dues).toEqual({ suppliers: 0, owed: '0.00', overdue: '0.00', final: true });
    expect(got.attendance).toEqual({ date: '2026-12-28', present: 0, half: 0, off: 0, holiday: 0, notMarked: 0 });
  });
});

describe('what is now', () => {
  it('shows each attention line for exactly one thing, only to who has its right', async () => {
    await k.item('Low', { stock: '1', lowStockLevel: '5' });
    await k.item('Old', { stock: '50', tracksExpiry: true, variant: { openingExpiry: '2026-12-30' } });
    const [{ id: categoryId }] = (await q('select id from expense_category where shop_id = $1 limit 1', [k.shop.shopId])) as [{ id: string }];
    await post('/expenses', { categoryId, costDate: '2026-12-01', amount: '10', gst: null, payee: '', payeeBillNo: '', note: '', months: null, pay: null });
    const beans = await k.item('Beans', { stock: '50' });
    const supplier = (await post('/suppliers', { name: 'S', contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: 0, note: '' })).id;
    const purchase = (price: string | null) =>
      post('/purchases', { kind: 'purchase', supplierId: supplier, billNo: '', billState: 'none', billDate: '2026-12-05', pricesWithGst: false, typedAnyway: true, lines: [{ variantId: beans.variant, qty: '1', inPieces: false, price }], note: '' });
    await purchase(null);
    await purchase('40');
    await post('/people', { name: 'Ravi', branchId: k.shop.branchId, firstDay: '2026-12-01', rate: { kind: 'monthly', amount: '12000', daysOff: '0', holidaysPaid: true } });
    await post('/cashbook/counts', { counted: '100', note: '', openedAt: new Date().toISOString() });
    await q("update cash_count set created_at = now() - interval '2 days'");

    const { lines } = await card('attention', TODAY);
    const mine = { count: 1, branchId: k.shop.branchId, branchName: 'Main' };
    expect(lines).toEqual([
      { kind: 'low_stock', ...mine, names: ['Low'] },
      { kind: 'expiry', ...mine },
      { kind: 'expenses_waiting', ...mine },
      { kind: 'purchases_unpriced', ...mine },
      { kind: 'attendance', ...mine },
      { kind: 'drawer', ...mine, amount: '100.00' },
      { kind: 'supplier_overdue', count: 1, branchId: null, branchName: null, amount: '40.00' },
    ]);
    const bare = await k.staff('bare', ['dashboard.view']);
    expect(await card('attention', TODAY, bare)).toEqual({ lines: [] });
    const stock = await k.staff('stock', ['dashboard.view', 'stock.view']);
    expect((await card('attention', TODAY, stock)).lines.map((l: Body) => l.kind)).toEqual(['low_stock', 'expiry']);

    const dues = await card('dues', TODAY);
    expect(dues).toEqual({ suppliers: 1, owed: '40.00', overdue: '40.00', final: false });
    expect(await card('attendance', TODAY)).toMatchObject({ notMarked: 1, present: 0 });
    const money = await card('money', TODAY);
    expect(money.drawers[0].balance).toBe(ok(await k.owner.get('/cashbook/drawer', k.at())).balance);
  });

  it('counts udhaar as the udhaar list does', async () => {
    const tea = await k.item('Tea');
    await k.make([k.line(tea)], { customer: k.person(), pay: { udhaar: '100' } });
    const list = ok(await k.owner.get('/customers/owing?sort=amount&offset=0'));
    expect(await card('udhaar', TODAY)).toEqual({ customers: list.total, owed: list.owed });
    expect(list.owed).toBe('100.00');
  });
});

describe('my cards', () => {
  it('keeps each person their own, drops unknown names and puts new cards at the end', async () => {
    const c = await k.staff('sita', ['dashboard.view']);
    expect(ok(await c.get('/me')).dashboard).toBeNull();
    const saved = ok(await c.put('/me/dashboard', { hidden: ['days', 'gone'], order: ['money', 'gone', 'figures', 'money'] }));
    const rest = CARDS.filter((n) => n !== 'money' && n !== 'figures');
    expect(saved).toEqual({ hidden: ['days'], order: ['money', 'figures', ...rest] });
    expect(ok(await c.get('/me')).dashboard).toEqual(saved);
    expect(ok(await k.owner.get('/me')).dashboard).toBeNull();
    ok(await k.owner.put('/me/dashboard', { hidden: ['money'], order: [] }));
    expect(ok(await c.get('/me')).dashboard).toEqual(saved);
    const rows = await q('select user_id, dashboard from app_user where dashboard is not null order by user_id');
    expect(rows.map((r) => [r.user_id, r.dashboard.hidden])).toEqual([['owner', ['money']], ['sita', ['days']]]);

    await q(`update app_user set dashboard = '{"hidden":["old"],"order":["old","dues"]}' where user_id = 'sita'`);
    expect(ok(await c.get('/me')).dashboard).toEqual({ hidden: [], order: ['dues', ...CARDS.filter((n) => n !== 'dues')] });
    refused(await c.put('/me/dashboard', { hidden: [] }), 'VALIDATION');
  });
});

describe('reading beside selling', () => {
  it('runs two at a time for a shop, so that a bill always finds a place', async () => {
    let end!: () => void;
    const held = new Promise<void>((resolve) => (end = resolve));
    let running = 0;
    const reads = Array.from({ length: 11 }, () => readShop(k.shop.shopId, async () => { running++; await held; }));
    const tea = await k.item('Tea');
    await k.make([k.line(tea)]);
    expect(running).toBe(2);
    end();
    await Promise.all(reads);
    expect(running).toBe(11);
  });
});

describe('consumables', () => {
  it('counts the uses with no known cost beside the worth, but not one put back whole', async () => {
    const tape = await k.item('Tape', { price: '0', stock: null, ownUse: true });
    await post('/stock/in', { variantId: tape.variant, qty: '9', inPieces: false, expiryDate: null, source: '', notes: '' }, 200);
    for (const qty of ['1', '2', '3']) await post('/consumables/use', { variantId: tape.variant, qty, inPieces: false, notes: '' }, 200);
    const [three] = await q("select id from stock_movement where type = 'used' and qty = 3");
    await post(`/stock/uses/${three!.id}/put-back`, { requestKey: randomUUID(), qty: '3', notes: '' }, 200);
    await q("update stock_movement set created_at = '2026-12-15T06:00:00Z'");

    expect(await card('consumables', TODAY)).toMatchObject({ used: '0.00', usedWithoutCost: 2 });
    const costless = await k.staff('costless', without('items.cost'));
    expect(await card('consumables', TODAY, costless)).not.toHaveProperty('usedWithoutCost');
  });

  it('counts low, out, expiring and what was used this month, apart from goods for sale', async () => {
    const own = (name: string, o: Body = {}) => k.item(name, { price: '0', stock: null, ownUse: true, lowStockLevel: '5', variant: { costPrice: '20' }, ...o });
    const roll = await own('Till roll');
    await own('Ink'); // out
    await k.item('Glue', { price: '0', stock: '50', ownUse: true, tracksExpiry: true, variant: { openingExpiry: '2026-12-30', costPrice: '1' } });
    await k.item('Low soap', { stock: '1', lowStockLevel: '5' });
    await post('/stock/in', { variantId: roll.variant, qty: '7', inPieces: false, expiryDate: null, source: '', notes: '' }, 200);
    await post('/consumables/use', { variantId: roll.variant, qty: '3', inPieces: false, notes: '' }, 200);
    await q("update stock_movement set created_at = '2026-12-15T06:00:00Z'");

    expect(await card('consumables', TODAY)).toEqual({ low: 1, out: 1, soon: 1, used: '60.00', usedWithoutCost: 0 });
    const costless = await k.staff('costless', without('items.cost'));
    expect(await card('consumables', TODAY, costless)).toEqual({ low: 1, out: 1, soon: 1 });
    const none = await k.staff('none', without('consumables.view'));
    refused(await none.get(`/dashboard/consumables${TODAY}`), 'FORBIDDEN');
    // Needs attention is about goods for sale only: the card counts the rest.
    expect((await card('attention', TODAY)).lines.filter((l: Body) => ['low_stock', 'expiry'].includes(l.kind))).toEqual([
      { kind: 'low_stock', count: 1, branchId: k.shop.branchId, branchName: 'Main', names: ['Low soap'] },
    ]);
    // Consumables have lines of their own, which whoever sees only them gets.
    const only = await k.staff('only', ['dashboard.view', 'consumables.view']);
    expect((await card('attention', TODAY, only)).lines.map((l: Body) => [l.kind, l.count])).toEqual([['consumablesLow', 1], ['consumablesOut', 1]]);
  });
});

const day = (n: number) => new Date(Date.parse('2026-12-28T00:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
const here = () => ({ branchId: k.shop.branchId, branchName: 'Main' });
const linesOf = async (kinds: string[], c: Client = k.owner) => (await card('attention', TODAY, c)).lines.filter((l: Body) => kinds.includes(l.kind));

describe('consumables that need attention', () => {
  const list = async (status: string) => ok(await k.owner.get(`/products?use=own&sort=name&offset=0&status=${status}`, k.at())).items.map((p: Body) => p.name);
  const own = (name: string, stock: string | null) => k.item(name, { price: '0', stock, ownUse: true, lowStockLevel: '5', variant: { costPrice: '20' } });

  it('has a line for low and one for out, and each opens a list of as many rows', async () => {
    const kinds = ['consumablesLow', 'consumablesOut'];
    await own('Plenty', '50');
    expect(await linesOf(kinds)).toEqual([]);
    expect([await list('low'), await list('out')]).toEqual([[], []]);

    await own('Till roll', '1');
    expect(await linesOf(kinds)).toEqual([{ kind: 'consumablesLow', count: 1, ...here() }]);
    expect([await list('low'), await list('out')]).toEqual([['Till roll'], []]);

    await own('Ink', null);
    expect(await linesOf(kinds)).toEqual([{ kind: 'consumablesLow', count: 1, ...here() }, { kind: 'consumablesOut', count: 1, ...here() }]);
    expect([await list('low'), await list('out')]).toEqual([['Till roll'], ['Ink']]);
    expect(await card('consumables', TODAY)).toMatchObject({ low: 1, out: 1 });
    expect(ok(await k.owner.get('/products/summary?use=own', k.at()))).toMatchObject({ lowOrOut: 2, out: 1 });

    // Goods for sale keep "low or out" as their one filter, and have no line here.
    const without_ = await k.staff('nocons', without('consumables.view'));
    expect(await linesOf(kinds, without_)).toEqual([]);
  });
});

describe('assets that need attention', () => {
  const KINDS = ['serviceDue', 'warrantyEnds', 'awayLong'];
  const add = async (name: string, o: Body = {}) => (await post('/assets', { branchId: k.shop.branchId, name, ...o })).assets[0].id as string;
  const step = async (id: string, to: string, onDay: string, o: Body = {}) =>
    post(`/assets/${id}/step`, { version: (await q('select version from asset where id = $1', [id]))[0]!.version, to, onDay, ...o }, 204);
  const list = async (query: string) => (ok(await k.owner.get(`/assets?${query}`)).assets as Body[]).map((a) => a.name).sort();
  const line = (kind: string, count: number) => ({ kind, count, ...here() });

  it('counts each on its first and last day, one thing and none, and what is gone in no count', async () => {
    // Just outside each limit.
    await add('Service later', { nextService: day(15) });
    await add('Warranty later', { warrantyUntil: day(31) });
    await add('Warranty over', { warrantyUntil: day(-1) });
    await step(await add('Away 14 days'), 'repair', day(-14));
    expect(await linesOf(KINDS)).toEqual([]);
    for (const due of ['service', 'warranty', 'away']) expect(await list(`due=${due}`)).toEqual([]);

    await add('Service first', { nextService: day(14) });
    await add('Warranty first', { warrantyUntil: day(30) });
    await step(await add('Away 15 days'), 'repair', day(-15));
    expect(await linesOf(KINDS)).toEqual([line('serviceDue', 1), line('warrantyEnds', 1), line('awayLong', 1)]);

    await add('Service overdue', { nextService: day(-40) });
    await add('Warranty last', { warrantyUntil: day(0) });
    const gone = await add('Scrapped', { nextService: day(0), warrantyUntil: day(5) });
    await step(gone, 'gone', day(0), { why: 'scrapped' });
    expect(await linesOf(KINDS)).toEqual([line('serviceDue', 2), line('warrantyEnds', 2), line('awayLong', 1)]);
    expect(await list('due=service')).toEqual(['Service first', 'Service overdue']);
    expect(await list('due=warranty')).toEqual(['Warranty first', 'Warranty last']);
    expect(await list('due=away')).toEqual(['Away 15 days']);
    expect(await list('due=service&state=gone')).toEqual([]);

    const ravi = (await post('/people', { name: 'Ravi', branchId: k.shop.branchId, firstDay: '2026-12-01', rate: { kind: 'daily', amount: '500', daysOff: '0', holidaysPaid: false } })).id;
    await step(await add('Phone'), 'person', day(0), { personId: ravi });
    expect(await card('assets', TODAY)).toEqual({ withPeople: 1, away: 2, serviceDue: 2 });
    expect([(await list('state=person')).length, (await list('state=repair')).length]).toEqual([1, 2]);
    expect(ok(await k.owner.get('/assets/tiles'))).toMatchObject({ person: 1, repair: 2, serviceDue: 2, warrantyEnds: 2 });

    const none = await k.staff('noassets', without('assets.view'));
    expect(await linesOf(KINDS, none)).toEqual([]);
    refused(await none.get(`/dashboard/assets${TODAY}`), 'FORBIDDEN');
  });
});

// A bill or return as if made on this day at this time, where the shop is.
const made = (table: 'bill' | 'bill_return', id: string, onDay: string, time: string, zone = 'Asia/Kolkata') =>
  q(`update ${table} set ${table === 'bill' ? 'bill_date' : 'return_date'} = $2::date, created_at = ($2::text || ' ' || $3::text)::timestamp at time zone $4 where id = $1`, [id, onDay, time, zone]);
const WEEK_AGO = '2026-12-21';

describe('today', () => {
  const tea = () => k.item('Tea', { stock: '100', variant: { costPrice: '60' } });
  const sell = async (item: Awaited<ReturnType<typeof tea>>, qty: string, onDay: string, time: string, zone?: string) => {
    const bill = await k.make([k.line(item, { qty })]);
    await made('bill', bill.id, onDay, time, zone);
    return bill;
  };

  it("equals the day's sales figure, with a return, a cancelled bill, a round-off and GST", async () => {
    await q("update branch set gstin = '27ABCDE1234F1Z5', gst_state_code = '27'");
    const pot = await k.item('Pot', { price: '99.40', hsn: '1234', gstRate: '18', variant: { costPrice: '60' } });
    const gst = { kind: 'gst', customer: { ...k.person(), address: 'Pune' } };
    const line = (qty: string) => k.line(pot, { qty, seen: { price: '99.40', gstRate: '18' } });
    const bill = await k.make([line('3')], gst);
    await made('bill', bill.id, '2026-12-28', '10:15');
    const wrong = await k.make([line('1')], gst);
    await made('bill', wrong.id, '2026-12-28', '11:00');
    ok(await k.owner.post(`/bills/${wrong.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: wrong.total }, k.at()));
    const form = await exchangeForm(k, bill.id, [[1, '1']], []);
    const { used: _, ...seen } = form.seen;
    await post(`/bills/${bill.id}/returns`, { lines: form.back.lines, reason: '', outsideRules: false, give: 'money', method: 'cash', seen });
    const [back] = await q('select id from bill_return');
    await made('bill_return', back!.id, '2026-12-28', '15:40');
    expect((await q('select count(*)::int as n from bill where round_off <> 0'))[0]!.n).toBeGreaterThan(0);

    const figures = await card('figures', TODAY);
    const today = await card('today', TODAY);
    expect(today.sales).toBe(figures.sales);
    expect(today.hours.map((h: Body) => h.hour)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(today.hours.reduce((n: number, h: Body) => n + Number(h.sales), 0)).toBeCloseTo(Number(figures.sales), 2);
    expect(Number(today.hours.at(-1).sales)).toBeLessThan(0);
  });

  it("puts each hour beside last week's, in the shop's time zone", async () => {
    const item = await tea();
    await sell(item, '1', '2026-12-28', '00:30');
    await sell(item, '2', '2026-12-28', '23:30');
    await sell(item, '3', WEEK_AGO, '00:45');
    await sell(item, '4', '2026-12-27', '09:00'); // neither day
    const today = await card('today', TODAY);
    expect(today.sales).toBe('300.00');
    expect(today.before).toBe('300.00'); // the day is over: all of last week's
    expect(today.hours).toHaveLength(24);
    expect(today.hours[0]).toEqual({ hour: 0, sales: '100.00', before: '300.00' });
    expect(today.hours[1]).toEqual({ hour: 1, sales: '0.00', before: '0.00' });
    expect(today.hours[23]).toEqual({ hour: 23, sales: '200.00', before: '0.00' });
  });

  it("cuts last week's day at this time of day, but not its hours", async () => {
    // A zone where it is about noon now.
    const ahead = 12 - new Date((await q('select now() as now'))[0]!.now).getUTCHours();
    const zone = `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`;
    await q('update shop set timezone = $1', [zone]);
    const [{ d, w }] = (await q('select (now() at time zone $1)::date::text as d, ((now() at time zone $1)::date - 7)::text as w', [zone])) as [{ d: string; w: string }];
    const item = await tea();
    await sell(item, '1', w, '00:30', zone);
    await sell(item, '2', w, '23:30', zone);
    const today = await card('today', `?from=${d}&to=${d}`);
    expect(today).toMatchObject({ sales: '0.00', before: '100.00' });
    expect(today.hours.at(-1)).toEqual({ hour: 23, sales: '0.00', before: '200.00' });
  });

  it('claims no comparison and no hours where nothing was sold', async () => {
    expect(await card('today', TODAY)).toEqual({ sales: '0.00', before: null, hours: [] });
    await sell(await tea(), '1', '2026-12-28', '10:00');
    expect(await card('today', TODAY)).toEqual({ sales: '100.00', before: null, hours: [{ hour: 10, sales: '100.00', before: '0.00' }] });
  });

  it("is of the person's branches only, needs dashboard.view, is of one day, and is no card to hide", async () => {
    await sell(await tea(), '1', '2026-12-28', '10:00');
    const other = await k.secondBranch();
    const away = await k.staff('away', ['dashboard.view'], [other]);
    expect(await card('today', TODAY, away)).toEqual({ sales: '0.00', before: null, hours: [] });
    expect(await card('today', `${TODAY}&branch=${other}`)).toMatchObject({ sales: '0.00' });
    refused(await away.get(`/dashboard/today${TODAY}&branch=${k.shop.branchId}`), 'NOT_FOUND');
    const none = await k.staff('none', without('dashboard.view'));
    refused(await none.get(`/dashboard/today${TODAY}`), 'FORBIDDEN');
    refused(await k.owner.get(`/dashboard/today${DECEMBER}`), 'VALIDATION');
    const saved = ok(await k.owner.put('/me/dashboard', { hidden: ['today'], order: ['today', 'money'] }));
    expect(saved).toEqual({ hidden: [], order: ['money', ...CARDS.filter((n) => n !== 'money')] });
  });
});

describe('what needs doing, by name', () => {
  it('names up to three products low in stock, those out first', async () => {
    for (const name of ['C low', 'B low', 'A low']) await k.item(name, { stock: '1', lowStockLevel: '5' });
    await k.item('Z out', { stock: null, lowStockLevel: '5' });
    expect(await linesOf(['low_stock'])).toEqual([{ kind: 'low_stock', count: 4, ...here(), names: ['Z out', 'A low', 'B low'] }]);
  });

  it('says what the drawer should hold only with cashbook.view, and only once it was counted', async () => {
    const tea = await k.item('Tea');
    await k.make([k.line(tea)]);
    await q("update cash_line set created_at = now() - interval '2 days'");
    expect(await linesOf(['drawer'])).toEqual([{ kind: 'drawer', count: 1, ...here() }]);
    await post('/cashbook/counts', { counted: '100', note: '', openedAt: new Date().toISOString() });
    await q("update cash_count set created_at = now() - interval '2 days'");
    await k.make([k.line(tea)]);
    expect(await linesOf(['drawer'])).toEqual([{ kind: 'drawer', count: 1, ...here(), amount: '200.00' }]);
    const closer = await k.staff('closer', ['dashboard.view', 'cashbook.close']);
    expect(await linesOf(['drawer'], closer)).toEqual([{ kind: 'drawer', count: 1, ...here() }]);
  });

  it('gives who owes most among debts 30 days old, as the owing list counts them, only with customers.view', async () => {
    const tea = await k.item('Tea', { stock: '100' });
    const lend = async (onDay: string, qty: string, phone: string, name: string) => {
      at(onDay);
      await k.make([k.line(tea, { qty })], { customer: k.person(phone, name), pay: { udhaar: `${Number(qty) * 100}` } });
      at('2026-12-28');
    };
    const owing = async (c: Client = k.owner) => (await card('attention', TODAY, c)).owing;
    await lend('2026-11-29', '9', '9876500001', 'Twenty nine days');
    expect(await owing()).toBeNull();
    await lend('2026-11-28', '1', '9876500002', 'Small');
    await lend('2026-11-10', '3', '9876500003', 'Ramesh');
    await lend('2026-12-27', '2', '9876500003', 'Ramesh'); // newer, on an old account
    const list = ok(await k.owner.get('/customers/owing?sort=amount&offset=0')).items as Body[];
    const ramesh = list.find((c) => c.name === 'Ramesh')!;
    expect(await owing()).toEqual({ customerId: ramesh.id, name: 'Ramesh', amount: ramesh.balance, days: ramesh.days });
    expect(ramesh).toMatchObject({ balance: '500.00', days: 48 });
    // Without a name the phone number says who it is.
    await q("update customer set name = '' where id = $1", [ramesh.id]);
    expect((await owing()).name).toBe('9876500003');
    const blind = await k.staff('blind', without('customers.view'));
    expect(await card('attention', TODAY, blind)).not.toHaveProperty('owing');
  });
});
