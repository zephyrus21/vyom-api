// The money side of assets: buying (also on credit), repairs with their cost, and selling.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { reallyEarned } from '../src/profit.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client, type Reply } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

type Json = Record<string, any>;
let shop: Awaited<ReturnType<typeof seedShop>>;
let owner: Client;
let supplierId = '';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const at = (branchId = shop.branchId) => ({ 'x-branch-id': branchId });
function body(r: Reply, status = 200): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply, status: number, code: string) => {
  expect([r.statusCode, JSON.parse(r.body).error?.code], r.body).toEqual([status, code]);
  return JSON.parse(r.body).error.message as string;
};
const today = () => todayIn('Asia/Kolkata');
const day = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const login = async (userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) => {
  await seedStaff(shop.shopId, { userId, perms, branchIds });
  return loginAs(app, 'acme', userId);
};
const count = async (table: string) => (await asSuperuser(`select count(*)::int as n from ${table}`))[0]!.n as number;

beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  supplierId = body(await owner.post('/suppliers', { requestKey: randomUUID(), name: 'Sharma Traders' }, at()), 201).id;
});

// ─── Helpers ───
const fridge = (over: Json = {}) => ({ name: 'Fridge', price: '36000', gstRate: '18', ...over });
const buyBody = (assets: Json[], over: Json = {}) => ({ requestKey: randomUUID(), supplierId, billNo: '', billState: 'later', billDate: today(), assets, ...over });
const buy = async (assets: Json[] = [fridge()], over: Json = {}, c = owner) => body(await c.post('/assets/buy', buyBody(assets, over), at()), 201);
const cash = (amount: string, over: Json = {}) => ({ date: today(), parts: [{ way: 'cash', accountId: null, amount }], ...over });
const door = (amount: string) => ({ ...cash(amount), amount }); // paid to a supplier
const asset = async (id: string, c = owner) => body(await c.get(`/assets/${id}`));
const purchase = async (id: string, c = owner) => body(await c.get(`/purchases/${id}`));
const versionOf = async (table: string, id: string) => (await asSuperuser(`select version from ${table} where id = $1`, [id]))[0]!.version as number;
const money = async (id = supplierId) => body(await owner.get(`/suppliers/${id}`)).money;
const countDrawer = async (counted: string) =>
  body(await owner.post('/cashbook/counts', { requestKey: randomUUID(), counted, openedAt: new Date().toISOString() }, at()), 201);
const drawer = async () => body(await owner.get('/cashbook/drawer', at())).balance as string;
const lastCountAt = async () => body(await owner.get('/cashbook/here', at())).lastCountAt as string | null;
const change = async (id: string, lines: Json[], over: Json = {}) => ({
  requestKey: randomUUID(), version: await versionOf('purchase', id), billNo: '', billState: 'later', billDate: today(), lines, ...over,
});
const cancel = async (id: string, c = owner) =>
  c.post(`/assets/purchases/${id}/cancel`, { requestKey: randomUUID(), version: await versionOf('purchase', id), reason: 'Wrong bill' }, at());
const category = async () => body(await owner.get('/expense-categories')).items[0].id as string;
const expenseBody = async (amount: string, over: Json = {}) => ({
  requestKey: randomUUID(), categoryId: await category(), costDate: today(), amount, pay: cash(amount), ...over,
});
const job = (assetId: string, over: Json = {}, c = owner) =>
  c.post(`/assets/${assetId}/jobs`, { requestKey: randomUUID(), kind: 'repair', sentOn: today(), problem: 'Not cooling', ...over }, at());
const back = (jobId: string, over: Json = {}, c = owner) => c.patch(`/assets/jobs/${jobId}`, { requestKey: randomUUID(), backOn: today(), done: 'Gas filled', ...over }, at());
const sellBody = async (assetId: string, over: Json = {}) => ({
  requestKey: randomUUID(), version: await versionOf('asset', assetId), onDay: today(), amount: '5000', way: 'cash', lastCountAt: await lastCountAt(), ...over,
});
const sell = async (assetId: string, over: Json = {}, c = owner) => c.post(`/assets/${assetId}/sell`, await sellBody(assetId, over), at());
const undo = (saleId: string, over: Json = {}, c = owner) => c.post(`/assets/sales/${saleId}/undo`, { requestKey: randomUUID(), reason: 'Came back', ...over }, at());
const step = async (assetId: string, to: string, over: Json = {}) =>
  owner.post(`/assets/${assetId}/step`, { requestKey: randomUUID(), version: await versionOf('asset', assetId), to, onDay: today(), ...over });
const report = async (key: string, query: string, c = owner) => body(await c.get(`/reports/${key}?${query}`));
const earned = async () => {
  const month = today().slice(0, 7);
  const e = (await withShop(shop.shopId, (tx) => reallyEarned(tx, shop.shopId, [shop.branchId], { from: month, to: month }))).get(`${month}|${shop.branchId}`)!;
  return e.earned;
};

const second = async () =>
  (
    await asSuperuser(
      "insert into branch (shop_id, name, code, upi_account_id, card_account_id) select shop_id, 'Second', 'SD', upi_account_id, card_account_id from branch where id = $1 returning id",
      [shop.branchId],
    )
  )[0]!.id as string;

describe('buying', () => {
  it('a fridge on credit: 10,000 at once and 26,000 later leave balance, dues, drawer and statement right', async () => {
    await countDrawer('50000');
    const b = buyBody([fridge({ serial: 'FR-1', serviceMonths: 6 })], { billNo: '77', billState: 'has', pay: door('10000') });
    const made = body(await owner.post('/assets/buy', b, at()), 201);
    expect(body(await owner.post('/assets/buy', b, at()), 201)).toEqual(made);
    expect([await count('purchase'), await count('asset'), await count('supplier_entry')]).toEqual([1, 1, 2]);
    expect(made.number).toMatch(/^MN\/P[0-9]{4}\/0001$/);
    expect(await money()).toMatchObject({ balance: '26000.00', bills: [{ number: made.number, amount: '36000.00', left: '26000.00' }] });
    expect(await drawer()).toBe('40000.00');
    body(await owner.post(`/suppliers/${supplierId}/payments`, { requestKey: randomUUID(), picks: [made.purchaseId], ...door('26000') }, at()), 201);
    expect((await money()).balance).toBe('0.00');
    expect(await drawer()).toBe('14000.00');
    const entries = body(await owner.get(`/suppliers/${supplierId}/entries`)).items;
    expect(entries.map((e: Json) => [e.kind, e.amount, e.balance])).toEqual([['payment', '-26000.00', '0.00'], ['payment', '-10000.00', '26000.00'], ['purchase', '36000.00', '36000.00']]);
    const got = await asset(made.assets[0].id);
    expect(got).toMatchObject({ name: 'Fridge', price: '36000.00', boughtOn: today(), purchaseId: made.purchaseId, serial: 'FR-1', state: 'shop' });
    // Profit doesn't know of it.
    expect(await earned()).toBe(0n);
  });

  it('a new supplier by name, two rates on one bill, how many alike; shown and reported as assets', async () => {
    await asSuperuser("update branch set gstin = '19ABCDE1234F1Z5', gst_state_code = '19' where id = $1", [shop.branchId]);
    const made = await buy([fridge({ price: '11800' }), { name: 'Chair', price: '525', gstRate: '5', howMany: 2 }], { supplierId: undefined, newSupplier: { name: 'Cool House' } });
    expect(made.assets.map((a: Json) => a.no)).toEqual([1, 2, 3]);
    const p = await purchase(made.purchaseId);
    expect(p).toMatchObject({ kind: 'assets', supplierName: 'Cool House', pricesWithGst: true, costWithGst: false, pricesMissing: false, billMissing: true, lines: [] });
    expect(p.amounts).toMatchObject({ net: '11000.00', gst: '1850.00', total: '12850.00' });
    expect(p.assetLines).toMatchObject([
      { lineNo: 1, name: 'Fridge', howMany: 1, price: '11800.00', gstRate: '18.00', total: '11800.00', assets: [{ no: 1 }] },
      { lineNo: 2, name: 'Chair', howMany: 2, price: '525.00', total: '1050.00', assets: [{ no: 2 }, { no: 3 }] },
    ]);
    // The list: filtered by what was bought; found by the asset's name; no names without assets.view.
    const search = async (q: Json, c = owner) => body(await c.post('/purchases/search', q, at())).rows.map((r: Json) => r.number);
    expect(await search({ show: 'assets' })).toEqual([made.number]);
    expect(await search({ show: 'goods' })).toEqual([]);
    expect(await search({ search: 'chair' })).toEqual([made.number]);
    const blind = await login('blind', ['suppliers.view', 'items.cost']);
    expect(await search({ search: 'chair' }, blind)).toEqual([]);
    expect((await purchase(made.purchaseId, blind)).assetLines.map((l: Json) => [l.name, l.assets])).toEqual([['Assets', []], ['Assets', []]]);
    expect(JSON.stringify(await purchase(made.purchaseId, blind))).not.toMatch(/Fridge|Chair/);
    // Neither goods nor what a list of goods counts.
    expect(body(await owner.get('/purchases/unpriced', at())).count).toBe(0);
    expect(body(await owner.get(`/suppliers/${p.supplierId}`)).products).toEqual([]);

    const range = `from=${today()}&to=${today()}`;
    expect((await report('suppliers-purchases', range)).tables[0].rows.map((r: unknown[]) => r.at(-1))).toEqual(['12850.00']);
    expect((await report('suppliers-products', range)).tables[0].rows).toEqual([]);
    const bought = async (show: string) => {
      const t = (await report('suppliers-purchases', `${range}&show=${show}`)).tables[0];
      const at = t.columns.findIndex((c: Json) => c.key === 'asset');
      return t.rows.map((r: unknown[]) => [r[at], r.at(-1)]);
    };
    expect([await bought('assets'), await bought('all'), await bought('goods')]).toEqual([[['Asset', '12850.00']], [['Asset', '12850.00']], []]);
    expect(body(await owner.get('/reports')).reports.find((r: Json) => r.key === 'suppliers-purchases').choices).toContain('show');

    body(await sell(made.assets[1].id, { amount: '300', buyer: 'Raju' }), 201);
    const gst = await report('gst', `month=${today().slice(0, 7)}&gstin=19ABCDE1234F1Z5`);
    const rows = (name: string) => {
      const t = gst.tables.find((x: Json) => x.name === name);
      return t.rows.map((r: unknown[]) => Object.fromEntries(t.columns.map((c: Json, i: number) => [c.key, r[i]])));
    };
    expect(rows('Purchases').map((r: Json) => [r.asset, r.rate, r.taxable, r.gst])).toEqual([['Asset', '5.00', '1000.00', '50.00'], ['Asset', '18.00', '10000.00', '1800.00']]);
    expect(rows('Assets sold')).toEqual([{ date: today(), number: 'A-0002', name: 'Chair', buyer: 'Raju', amount: '300.00' }]);
  });

  it('keeps the rights apart', async () => {
    const perms: PermissionKey[] = ['assets.create', 'purchases.create', 'suppliers.view', 'items.cost'];
    const c = await login('buyer', perms);
    const send = (over: Json) => c.post('/assets/buy', buyBody([fridge()], over), at());
    error(await send({ pay: door('10') }), 403, 'FORBIDDEN');
    error(await send({ supplierId: undefined, newSupplier: { name: 'Cool House' } }), 403, 'FORBIDDEN');
    for (const without of perms) {
      const less = await login(`no-${without}`, perms.filter((p) => p !== without));
      error(await less.post('/assets/buy', buyBody([fridge()]), at()), 403, 'FORBIDDEN');
    }
    expect(await count('purchase')).toBe(0);
    body(await send({}), 201);
  });

  it('a bill number is compared among assets alone', async () => {
    const [{ id: productId }] = await asSuperuser(
      "with u as (insert into unit (shop_id, name, allows_decimals, sort_order) values ($1, 'crate', false, 99) returning id) insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select $1, 'Rice', id, 0, false from u returning id",
      [shop.shopId],
    );
    const [{ id: variantId }] = await asSuperuser('insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 10, 1) returning id', [shop.shopId, productId]);
    const goods = () => owner.post('/purchases', { requestKey: randomUUID(), kind: 'purchase', supplierId, billState: 'has', billNo: '9', billDate: today(), lines: [{ variantId, qty: '1', price: '5' }] }, at());
    const numbered = { billNo: '9', billState: 'has' };
    body(await goods(), 201);
    await buy([fridge()], numbered);
    error(await owner.post('/assets/buy', buyBody([fridge()], numbered), at()), 409, 'PURCHASE_SAME_BILL');
    await buy([fridge()], { ...numbered, sameBillAnyway: true });
    error(await goods(), 409, 'PURCHASE_SAME_BILL');
  });

  it('corrects the price after all is paid: an advance; the goods routes refuse it', async () => {
    const made = await buy([fridge()], { pay: door('36000') });
    const id = made.purchaseId;
    for (const r of [
      await owner.put(`/purchases/${id}`, { requestKey: randomUUID(), version: 1, kind: 'purchase', supplierId, billState: 'later', billDate: today(), lines: [{ variantId: randomUUID(), qty: '1' }] }, at()),
      await owner.post(`/purchases/${id}/cancel`, { requestKey: randomUUID(), version: 1, reason: 'x' }, at()),
      await owner.post(`/purchases/${id}/returns`, { requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1' }], reason: 'x', settle: 'less' }, at()),
    ]) expect(error(r, 400, 'VALIDATION')).toBe('Open it from Assets.');

    const b = await change(id, [{ lineNo: 1, price: '35000', gstRate: '18' }], { billNo: '12', billState: 'has', billDate: day(-1) });
    const p = body(await owner.put(`/assets/purchases/${id}`, b, at()));
    expect(p).toMatchObject({ billNo: '12', billDate: day(-1), amounts: { total: '35000.00' }, money: { owed: '35000.00', left: '0.00' } });
    expect(p.history.at(-1).what).toContainEqual({ line: 1, name: 'Fridge', field: 'price', old: '36000.00', new: '35000.00' });
    expect(await money()).toMatchObject({ balance: '-1000.00', advance: '1000.00' });
    expect(await asset(made.assets[0].id)).toMatchObject({ price: '35000.00', boughtOn: day(-1) });
    error(await owner.put(`/assets/purchases/${id}`, { ...b, requestKey: randomUUID() }, at()), 409, 'PURCHASE_CHANGED');
    // A form that changes nothing writes nothing.
    body(await owner.put(`/assets/purchases/${id}`, await change(id, [{ lineNo: 1, price: '35000', gstRate: '18' }], { billNo: '12', billState: 'has', billDate: day(-1) }), at()));
    expect(await versionOf('purchase', id)).toBe(2);
  });

  it('cancels: untouched assets go, those with history are kept as gone, none while with a person or sold', async () => {
    const [{ id: person }] = await asSuperuser("insert into person (shop_id, branch_id, name) values ($1, $2, 'Ravi') returning id", [shop.shopId, shop.branchId]);
    await asSuperuser("insert into person_stint (shop_id, person_id, from_day) values ($1, $2, '2026-01-01')", [shop.shopId, person]);
    const made = await buy([fridge(), { name: 'Chair', price: '500', gstRate: '0' }, { name: 'Scale', price: '900', gstRate: '0' }]);
    const [repaired, chair, scale] = made.assets.map((a: Json) => a.id as string);
    const j = body(await job(repaired, { backOn: today(), expense: await expenseBody('800') }), 201);
    body(await step(chair, 'person', { personId: person }), 204);
    expect(error(await cancel(made.purchaseId), 400, 'VALIDATION')).toMatch(/with a person/);
    body(await step(chair, 'shop'), 204);
    body(await step(chair, 'repair'), 204);
    expect(error(await cancel(made.purchaseId), 400, 'VALIDATION')).toMatch(/repair/);
    body(await step(chair, 'shop'), 204);
    const sale = body(await sell(scale), 201);
    expect(error(await cancel(made.purchaseId), 400, 'VALIDATION')).toMatch(/sold/);
    body(await undo(sale.saleId));
    const spare = await buy([{ name: 'Fan', price: '100', gstRate: '0' }]);
    body(await cancel(spare.purchaseId));
    error(await owner.get(`/assets/${spare.assets[0].id}`), 404, 'NOT_FOUND');

    const p = body(await cancel(made.purchaseId));
    expect(p).toMatchObject({ cancelled: true, reason: 'Wrong bill', amounts: { total: '37400.00' } });
    expect((await money()).balance).toBe('0.00');
    for (const id of [repaired, chair, scale]) expect((await asset(id)).state).toBe('gone');
    expect((await asset(repaired)).steps[0]).toMatchObject({ to: 'gone', why: 'cancelled' });
    expect((await asset(repaired)).jobs).toMatchObject([{ id: j.jobId, expense: { state: 'paid', amount: '800.00' } }]);
    expect(body(await owner.get(`/expenses/${j.expenseId}`)).state).toBe('paid');
    expect(error(await step(repaired, 'shop'), 400, 'VALIDATION')).toMatch(/cancelled/);
  });

  it("can't bring back an asset that was scrapped before its purchase was cancelled", async () => {
    const made = await buy();
    body(await step(made.assets[0].id, 'gone', { why: 'scrapped' }), 204);
    body(await cancel(made.purchaseId));
    expect(error(await step(made.assets[0].id, 'shop'), 400, 'VALIDATION')).toMatch(/cancelled/);
  });
});

describe('repairs and service', () => {
  it('a repair with a cost that waits for approval, is paid, is cancelled', async () => {
    const made = await buy();
    const id = made.assets[0].id as string;
    const tech = await login('tech', ['assets.view', 'assets.maintain', 'expense.create']);
    const before = await earned();
    const b = { requestKey: randomUUID(), kind: 'repair', sentOn: today(), doneBy: 'Cool Care', expense: await expenseBody('1500', { pay: null }) };
    const sent = body(await tech.post(`/assets/${id}/jobs`, b, at()), 201);
    expect(body(await tech.post(`/assets/${id}/jobs`, b, at()), 201)).toEqual(sent);
    expect([await count('asset_job'), await count('expense')]).toEqual([1, 1]);
    let got = await asset(id);
    expect(got).toMatchObject({ state: 'repair', awaySince: today(), repairCost: '0.00', totalCost: '36000.00', jobs: [{ kind: 'repair', doneBy: 'Cool Care', backOn: null, expense: { state: 'waiting', amount: '1500.00' } }] });
    expect(body(await owner.get(`/expenses/${sent.expenseId}`)).asset).toEqual({ id, no: 1, name: 'Fridge' });
    // Another expense's reader without assets.view doesn't get the name.
    const clerk = await login('clerk', ['expense.view']);
    expect(body(await clerk.get(`/expenses/${sent.expenseId}`)).asset).toEqual({ id, no: 1 });
    expect(body(await clerk.post('/expenses/search', {}, at())).items[0].asset).toEqual({ id, no: 1 });
    error(await job(id), 400, 'VALIDATION');

    body(await owner.post(`/expenses/${sent.expenseId}/pay`, { requestKey: randomUUID(), version: 1, pay: cash('1500') }, at()));
    got = await asset(id);
    expect([got.repairCost, got.totalCost]).toEqual(['1500.00', '37500.00']);
    expect(await earned()).toBe(before - 150000n);
    // Prices need items.cost, repair costs also expense.view.
    const viewer = await asset(id, await login('viewer', ['assets.view', 'items.cost']));
    expect([viewer.price, viewer.repairCost, viewer.totalCost, viewer.jobs[0].expense.amount]).toEqual(['36000.00', undefined, undefined, undefined]);
    const noPrice = await asset(id, await login('noprice', ['assets.view', 'expense.view']));
    expect([noPrice.price, noPrice.repairCost, noPrice.totalCost, noPrice.jobs[0].expense.amount]).toEqual([undefined, undefined, undefined, undefined]);

    body(await back(sent.jobId, { nextService: day(90), condition: 'good' }), 204);
    expect(await asset(id)).toMatchObject({ state: 'shop', condition: 'good', nextService: day(90), jobs: [{ backOn: today(), done: 'Gas filled' }] });
    body(await owner.post(`/expenses/${sent.expenseId}/cancel`, { requestKey: randomUUID(), version: 2, reason: 'Twice' }, at()));
    expect((await asset(id)).repairCost).toBe('0.00');
    expect(await earned()).toBe(before);
  });

  it('a job without a cost gets one later, once', async () => {
    const id = (await buy()).assets[0].id as string;
    const sent = body(await job(id, { backOn: today() }, await login('mender', ['assets.view', 'assets.maintain'])), 201);
    expect((await asset(id)).state).toBe('shop');
    expect((await asset(id)).steps.map((s: Json) => s.to)).toEqual(['shop', 'repair']);
    const add = async (c: Client) => c.post(`/assets/jobs/${sent.jobId}/expense`, await expenseBody('200'), at());
    error(await add(await login('mender2', ['assets.view', 'assets.maintain'])), 403, 'FORBIDDEN');
    const made = body(await add(owner), 201);
    expect(error(await add(owner), 400, 'VALIDATION')).toMatch(/already/);
    // A cancelled cost leaves room for the right one.
    body(await owner.post(`/expenses/${made.expenseId}/cancel`, { requestKey: randomUUID(), version: 1, reason: 'Wrong' }, at()));
    body(await add(owner), 201);
    error(await owner.del(`/assets/${id}`), 400, 'VALIDATION');
  });

  it('leaving the repair by any step closes the job, so the two agree', async () => {
    const id = (await buy()).assets[0].id as string;
    const sent = body(await job(id), 201);
    body(await step(id, 'broken'), 204);
    expect((await asset(id)).jobs).toMatchObject([{ id: sent.jobId, backOn: today() }]);
    // Sent by a step, without a job: the job can still be recorded, and no second step is taken.
    body(await step(id, 'repair'), 204);
    body(await job(id), 201);
    expect((await asset(id)).steps).toHaveLength(3);
  });

  it('a service or contract leaves the state; the next service follows the interval', async () => {
    const id = body(await owner.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Lift', serviceMonths: 1 }), 201).assets[0].id;
    // 31 January and one month is 28 February.
    body(await job(id, { kind: 'service', sentOn: '2026-01-31', backOn: '2026-01-31' }), 201);
    expect(await asset(id)).toMatchObject({ state: 'shop', nextService: '2026-02-28', steps: [] });
    const open = body(await job(id, { kind: 'service', sentOn: '2026-03-31' }), 201);
    expect((await asset(id)).nextService).toBe('2026-02-28');
    body(await back(open.jobId, { backOn: '2026-03-31' }), 204);
    expect((await asset(id)).nextService).toBe('2026-04-30');
    const contract = body(await job(id, { kind: 'contract', expense: await expenseBody('1200', { months: 12 }) }), 201);
    expect(body(await owner.get(`/expenses/${contract.expenseId}`)).months).toBe(12);
    expect((await asset(id)).state).toBe('shop');
    expect(await earned()).toBe(-10000n);
    error(await job(id, { kind: 'service', backOn: day(1) }), 400, 'VALIDATION');
    error(await job(id, { kind: 'service', sentOn: today(), backOn: day(-1) }), 400, 'VALIDATION');
  });
});

describe('selling', () => {
  it('for cash and to a bank, undone before and after a count; profit unchanged', async () => {
    const before = await earned();
    const made = await buy([fridge(), { name: 'Chair', price: '500', gstRate: '0' }]);
    const [a, b] = made.assets.map((x: Json) => x.id as string);
    await countDrawer('1000');
    const sold = body(await sell(a, { buyer: 'Raju' }), 201);
    expect(await drawer()).toBe('6000.00');
    expect(await asset(a)).toMatchObject({ state: 'gone', sale: { id: sold.saleId, onDay: today(), amount: '5000.00', way: 'cash', buyer: 'Raju' }, steps: [{ to: 'gone', why: 'sold' }] });
    expect(error(await step(a, 'shop'), 400, 'VALIDATION')).toMatch(/Undo the sale/);
    body(await sell(b, { way: 'upi', amount: '200' }), 201);
    expect(body(await owner.get('/cashbook/banks')).accounts.map((x: Json) => x.balance)).toContain('200.00');
    expect(await earned()).toBe(before);

    body(await undo(sold.saleId));
    expect(await drawer()).toBe('1000.00');
    expect(await asset(a)).toMatchObject({ state: 'shop', sale: null });
    error(await undo(sold.saleId), 400, 'VALIDATION');

    // Counted since the sale: the drawer asks, as for an expense.
    const again = body(await sell(a), 201);
    await countDrawer('6000');
    error(await undo(again.saleId), 409, 'CASH_QUESTION');
    body(await undo(again.saleId, { cashBack: 'now' }));
    expect(await drawer()).toBe('1000.00');
    const third = body(await sell(a), 201);
    await countDrawer('1000');
    body(await undo(third.saleId, { cashBack: 'wrong' }));
    expect(await drawer()).toBe('1000.00');

    const lines = body(await owner.post('/cashbook/lines/search', { kinds: ['asset_sold', 'asset_sold_undone'] }, at())).lines;
    expect(lines.map((l: Json) => [l.kind, l.ref, l.note])).toContainEqual(['asset_sold', 'A-0001', 'Fridge']);
    const blind = await login('cash', ['cashbook.view']);
    expect(body(await blind.post('/cashbook/lines/search', { kinds: ['asset_sold'] }, at())).lines.every((l: Json) => l.note === '' && l.ref.startsWith('A-'))).toBe(true);
    const range = `from=${today()}&to=${today()}`;
    expect((await report('money-day', range)).tables[1].rows.filter((r: unknown[]) => r[3] === 'Asset sold').length).toBeGreaterThan(0);
  });

  it('entered as cash from before the last count, asks which count, and keeps the balance', async () => {
    const id = (await buy()).assets[0].id as string;
    await countDrawer('1000');
    await countDrawer('6000'); // the sale's money is in it: a surplus until the sale is written
    error(await sell(id, { lastCountAt: null }), 409, 'CASH_QUESTION');
    body(await sell(id, { cash: 'before' }), 201);
    expect(await drawer()).toBe('6000.00');
    expect(await earned()).toBe(0n);
  });

  it('needs both rights, refuses a day ahead, sells a lost one', async () => {
    const id = (await buy()).assets[0].id as string;
    for (const perm of ['assets.delete', 'cashbook.entry'] as const) {
      error(await sell(id, {}, await login(perm, ['assets.view', perm])), 403, 'FORBIDDEN');
    }
    error(await sell(id, { onDay: day(1) }), 400, 'VALIDATION');
    const seller = await login('seller', ['assets.delete', 'cashbook.entry']);
    const sold = body(await sell(id, { lastCountAt: null }, seller), 201);
    for (const perm of ['assets.delete', 'cashbook.entry'] as const) error(await undo(sold.saleId, {}, await login(`u-${perm}`, ['assets.view', perm])), 403, 'FORBIDDEN');
    body(await undo(sold.saleId, {}, seller));
    await asSuperuser("update asset set state = 'lost' where id = $1", [id]);
    body(await sell(id), 201);
  });
});

describe('what the review found', () => {
  it('a refusal names an asset to who may see the register, and reach comes first', async () => {
    const made = await buy([fridge()]);
    const id = made.assets[0].id as string;
    body(await job(id), 201);
    const blind = await login('blind', ['purchases.create', 'suppliers.view']);
    expect(error(await cancel(made.purchaseId, blind), 400, 'VALIDATION')).toBe('A-0001 is away for repair. Bring it back first.');
    expect(error(await cancel(made.purchaseId), 400, 'VALIDATION')).toBe('A-0001 Fridge is away for repair. Bring it back first.');
    await asSuperuser('update asset set branch_id = $2 where id = $1', [id, await second()]);
    expect(error(await cancel(made.purchaseId, blind), 400, 'VALIDATION')).toBe("One of its assets is now in a branch you don't work in. Ask the owner.");
  });

  it('a cancelled purchase leaves no price behind: bought, repaired, cancelled and entered again counts once', async () => {
    const made = await buy();
    const id = made.assets[0].id as string;
    body(await job(id, { backOn: today(), expense: await expenseBody('800') }), 201);
    body(await cancel(made.purchaseId));
    await buy();
    expect((await asset(id)).price).toBeNull();
    expect((await asset(id)).totalCost).toBe('800.00');
    expect(body(await owner.get('/assets?state=gone')).assets.map((a: Json) => a.price)).toEqual([null]);
    const register = await report('assets-register', '');
    expect(register.summary.find((x: Json) => x.label === 'Price').value).toBe('36000.00');
  });

  it("sells and records jobs in the asset's own branch only; a sale is undone by its own", async () => {
    const id = (await buy()).assets[0].id as string;
    const jobId = body(await job(id, { kind: 'service' }), 201).jobId;
    const other = at(await second());
    const tell = 'It is in Main. Switch to that branch to do this.';
    expect(error(await owner.post(`/assets/${id}/sell`, await sellBody(id), other), 400, 'VALIDATION')).toBe(tell);
    expect(error(await owner.post(`/assets/${id}/jobs`, { requestKey: randomUUID(), kind: 'service', sentOn: today() }, other), 400, 'VALIDATION')).toBe(tell);
    expect(error(await owner.post(`/assets/jobs/${jobId}/expense`, await expenseBody('5'), other), 400, 'VALIDATION')).toBe(tell);
    expect([await count('asset_sale'), await count('expense')]).toEqual([0, 0]);
    await asSuperuser("update branch set archived_at = now() where id = $1", [shop.branchId]);
    expect(error(await owner.post(`/assets/${id}/sell`, { requestKey: randomUUID(), version: 1, onDay: today(), amount: '1', way: 'cash' }, other), 400, 'VALIDATION')).toBe('It is in Main, which is archived.');
  });

  it('a service recorded late does not bring the next one forward; a date typed counts', async () => {
    const id = body(await owner.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Lift', serviceMonths: 6 }), 201).assets[0].id;
    body(await job(id, { kind: 'service', sentOn: '2026-12-01', backOn: '2026-12-01' }), 201);
    body(await job(id, { kind: 'service', sentOn: '2026-03-01', backOn: '2026-03-01' }), 201);
    expect((await asset(id)).nextService).toBe('2027-06-01');
    body(await job(id, { kind: 'service', sentOn: '2026-03-02', backOn: '2026-03-02', nextService: '2026-09-02' }), 201);
    expect((await asset(id)).nextService).toBe('2026-09-02');
  });

  it('tells another asset with the same serial number by name only with assets.view', async () => {
    body(await owner.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Scooter', serial: 'SN-1' }), 201);
    const adder = await login('adder', ['assets.create']);
    const made = body(await adder.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Other', serial: 'sn-1' }), 201);
    expect(made.serialUsedBy).toEqual({ no: 1 });
  });

  it('cash of a sale from before the first count ever, and of its undo, never moves profit; other money as before', async () => {
    const [a, b] = (await buy([fridge(), fridge()])).assets.map((x: Json) => x.id as string);
    await countDrawer('6000'); // the first: the 5000 of a sale not yet written is in it
    const sold = body(await sell(a, { cash: 'before' }), 201);
    expect(await earned()).toBe(0n);
    await countDrawer('6000');
    body(await undo(sold.saleId, { cashBack: 'wrong' }));
    expect(await earned()).toBe(0n);
    // The owner's money keeps the rule it had.
    body(await owner.post('/cashbook/money', { requestKey: randomUUID(), kind: 'owner_in', amount: '100', accountId: null, date: today(), cash: 'before', lastCountAt: await lastCountAt() }, at()), 201);
    expect(await earned()).toBe(-10000n);
    expect(b).toBeTruthy();
  });

  it('a sale written before the first count and entered wrong does not move profit either', async () => {
    const id = (await buy()).assets[0].id as string;
    const sold = body(await sell(id), 201);
    await countDrawer('10');
    body(await undo(sold.saleId, { cashBack: 'wrong' }));
    expect(await earned()).toBe(0n);
  });

  it('after a real count, the shortage a wrong sale left and the cover of its undo cancel out', async () => {
    const id = (await buy()).assets[0].id as string;
    await countDrawer('1000');
    const sold = body(await sell(id), 201);
    await countDrawer('1000'); // the 5000 are not there
    expect(await earned()).toBe(-500000n);
    body(await undo(sold.saleId, { cashBack: 'wrong' }));
    expect(await earned()).toBe(0n);
  });
});

describe('photos and papers', () => {
  it('seeing, replacing and removing one needs items.cost, adding a new one not', async () => {
    const id = body(await owner.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Oven' }), 201).assets[0].id as string;
    const c = await login('clerk', ['assets.view', 'assets.edit']);
    const put = (who: Client, no: number, bytes: Buffer) => who.put(`/assets/${id}/files/${no}`, bytes, { 'content-type': 'image/png' });
    body(await put(c, 1, PNG), 204);
    body(await put(c, 1, PNG), 204);
    error(await c.get(`/assets/${id}/files/1`), 403, 'FORBIDDEN');
    error(await put(c, 1, Buffer.concat([PNG, Buffer.from('x')])), 403, 'FORBIDDEN');
    error(await c.del(`/assets/${id}/files/1`), 403, 'FORBIDDEN');
    expect((await asset(id, c)).files).toMatchObject([{ no: 1, name: 'Photo 1' }]);
    expect((await owner.get(`/assets/${id}/files/1`)).statusCode).toBe(200);
    body(await owner.del(`/assets/${id}/files/1`), 204);
  });
});
