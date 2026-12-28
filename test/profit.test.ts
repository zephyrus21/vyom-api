// Profit on goods, through bills made by the routes. Past dates are set by hand; what a return wrote is found by its time.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { usesOf } from '../src/deliveries.ts';
import { goodsProfit, type Goods } from '../src/profit.ts';
import { costOf } from '../src/shared/deliveries.ts';
import { parseMoney, parseQty } from '../src/shared/decimal.ts';
import type { Period } from '../src/shared/profit.ts';
import { billShop, ok, q, type Body, type Item, type Kit } from './bill-kit.ts';
import { exchangeForm, type Back } from './exchange-kit.ts';

let app: App;
let k: Kit;
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const ALL: Period = { from: '2000-01-01', to: '2099-12-31' };
const NOV: Period = { from: '2026-11-01', to: '2026-11-30' };
const DEC: Period = { from: '2026-12-01', to: '2026-12-31' };

type By = Parameters<typeof goodsProfit>[4];
const profit = (p: Period = ALL, by: By = 'all', branches = [k.shop.branchId]) =>
  withShop(k.shop.shopId, (tx) => goodsProfit(tx, k.shop.shopId, branches, p, by));
const NOTHING: Goods = { sales: 0n, knownSales: 0n, cost: 0n, unknownSales: 0n, notFinal: 0n, qty: '0' };
const all = async (p: Period = ALL) => (await profit(p)).get('all') ?? NOTHING;
const goods = (sales: number, cost: number, qty: string, o: Partial<Goods> = {}): Goods => ({
  sales: BigInt(sales) * 100n,
  knownSales: BigInt(sales) * 100n,
  cost: BigInt(cost) * 100n,
  unknownSales: 0n,
  notFinal: 0n,
  qty,
  ...o,
});

const stockIn = async (i: Item, qty: string) =>
  ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, expiryDate: null, source: '', notes: '' }, k.at()));
const newest = async () => (await q('select id from delivery order by seq desc limit 1'))[0]!.id as string;
/** Sold at 150, cost price 100, 10 in stock from one delivery. */
const bags = async (o: Body = {}) => {
  const i = await k.item(`Cement ${randomUUID().slice(0, 6)}`, { price: '150', stock: null, variant: { costPrice: '100' }, ...o });
  if (o.countsStock !== false) await stockIn(i, '10');
  return i;
};
const sell = (i: Item, qty: string, o: Body = {}) => k.make([k.line(i, { qty, ...o })]);
const billedOn = (id: string, day: string) => q('update bill set bill_date = $2 where id = $1', [id, day]);
/** Takes goods back as the form does, and says on which day. */
async function giveBack(billId: string, back: Back[], day?: string): Promise<void> {
  const form = await exchangeForm(k, billId, back, []);
  const s = ok(await k.owner.get(`/bills/${billId}/return`, k.at()));
  const give = String((Number(form.seen.value) - Number(form.seen.lowered)).toFixed(2));
  const body = { requestKey: randomUUID(), lines: form.back.lines, reason: '', outsideRules: false, give: s.account !== null || Number(give) > 0 ? 'money' : null, method: 'cash', seen: { value: form.seen.value, lowered: form.seen.lowered, give, returns: form.seen.returns } };
  const made = ok(await k.owner.post(`/bills/${billId}/returns`, body, k.at()), 201);
  if (day) await q('update bill_return set return_date = $2 where id = $1', [made.id, day]);
}

/** What `costOf` says one bill line's goods cost as they are now, the way the app values them. */
async function costByLine(billId: string, lineNo: number) {
  const uses = await withShop(k.shop.shopId, (tx) => usesOf(tx, k.shop.shopId, { billId, lineNo }));
  const [l] = await q('select qty::text as qty, cost::text as cost, cost_saved, counted, in_pieces, pack_size::text as ps from bill_line where bill_id = $1 and line_no = $2', [billId, lineNo]);
  const per = l!.in_pieces || l!.ps === null ? 1000n : parseQty(l!.ps);
  const figure = l!.cost === null ? null : parseMoney(l!.cost);
  if (l!.cost_saved || !l!.counted) return costOf([{ qty: (parseQty(l!.qty) * per) / 1000n, size: per, value: null, final: true }], { figure, per });
  const parts = uses.map((u) => ({ qty: u.qty, size: u.delivery?.size ?? 0n, value: u.delivery?.value ?? null, final: u.place === 'closed' || u.delivery?.value != null }));
  return costOf(parts, { figure, per });
}

describe('the cost of a line', () => {
  it('is costOf of its uses to the paisa, for 300 mixed lines', async () => {
    const box = { packSize: '12', pieceUnitId: k.pcs, unitId: k.box };
    const item = (name: string, costPrice: string, o: Body = {}) => k.item(name, { price: '150', stock: null, variant: { costPrice }, ...o });
    const loose = await item('Loose', '99.99');
    const packs = await item('Packs', '100', box);
    const two = await item('Two', '33.33');
    const unpriced = await item('Unpriced', '7.77', box);
    const waiting = await item('Waiting', '13.37');
    const unknown = await k.item('Unknown', { price: '150', stock: null });
    const free = await item('Service', '41.25', { countsStock: false });
    const kg = (await q("select id from unit where shop_id = $1 and name = 'kg'", [k.shop.shopId]))[0]!.id;
    const rice = await item('Rice', '33.35', { unitId: kg });
    // Deliveries of sizes that don't divide, so that lines are split across two prices.
    for (const [i, qty, value] of [[loose, '7', '100'], [loose, '400', '33333.33'], [packs, '3', '1000'], [packs, '90', '8999.99'], [two, '11', '1'], [two, '300', '10000.01'], [rice, '7.007', '100.01'], [rice, '200', '6666.67']] as const) {
      await stockIn(i, qty);
      await q('update delivery set value = $2 where id = $1', [await newest(), value]);
    }
    await stockIn(unpriced, '6');
    await q('update delivery set value = null where id = $1', [await newest()]);
    await stockIn(unpriced, '30');
    await stockIn(unknown, '40');

    const piece = { inPieces: true, seen: { price: '12.50', gstRate: '0' } };
    const kinds: [Item, string, Body][] = [
      [loose, '3', {}], [packs, '5', piece], [packs, '2', {}], [two, '1', {}], [unpriced, '7', piece],
      [unpriced, '1', {}], [waiting, '2', {}], [unknown, '1', {}], [free, '3', {}], [rice, '1.333', {}],
    ];
    const bills: string[] = [];
    for (let n = 0; n < 300; n++) {
      const [i, qty, o] = kinds[n % kinds.length]!;
      bills.push((await sell(i, qty, o)).id as string);
    }
    // Every seventh of a saved cost, as from before deliveries; a few partly back, so that stock comes and goes.
    for (let n = 0; n < 300; n += 7) await q('update bill_line set cost_saved = true where bill_id = $1', [bills[n]]);
    for (const n of [1, 4, 6, 9, 19, 41]) await giveBack(bills[n]!, [[1, '1']]);
    for (let n = 0; n < 300; n++) await billedOn(bills[n]!, new Date(Date.UTC(2001, 0, 1 + n)).toISOString().slice(0, 10));

    // Each bill has its own day, and the returns are on today's: take their part back off the bill's day.
    const returned = new Set([1, 4, 6, 9, 19, 41]);
    const byDay = await profit(ALL, 'day');
    let expected = 0n;
    for (let n = 0; n < 300; n++) {
      const now = await costByLine(bills[n]!, 1);
      expected += now.cost ?? 0n;
      if (returned.has(n)) continue;
      const day = byDay.get(new Date(Date.UTC(2001, 0, 1 + n)).toISOString().slice(0, 10))!;
      expect([n, day.cost, day.unknownSales > 0n, day.notFinal]).toEqual([n, now.cost ?? 0n, now.cost === null, now.final || now.cost === null ? 0n : now.cost]);
    }
    expect((await all()).cost).toBe(expected);
  }, 180_000);
});

describe('rounding', () => {
  it('rounds an exact half of a paisa up, as costOf does', async () => {
    const i = await k.item('Pin', { price: '150', stock: null, variant: { costPrice: '100' } });
    await stockIn(i, '6');
    await q('update delivery set value = 0.01 where id = $1', [await newest()]);
    const first = await sell(i, '5');
    await stockIn(i, '3');
    await q('update delivery set value = 0.01 where id = $1', [await newest()]);
    const bill = await sell(i, '2'); // a sixth of a paisa and a third: a half
    await billedOn(first.id, '2026-11-10');
    await billedOn(bill.id, '2026-12-05');
    expect((await costByLine(bill.id, 1)).cost).toBe(1n);
    expect((await all(DEC)).cost).toBe(1n);
  });
});

describe('returns, cancels and corrections', () => {
  it('a return comes off its own month and leaves the month of the bill', async () => {
    const i = await bags();
    const bill = await sell(i, '4');
    await billedOn(bill.id, '2026-11-10');
    await k.staff('seller', ['bill.create']);
    const seller = (await q("select id from app_user where user_id = 'seller'"))[0]!.id as string;
    await q('update bill set actor = $1', [seller]);
    await giveBack(bill.id, [[1, '1']], '2026-12-05');
    expect(await all(NOV)).toEqual(goods(600, 400, '4'));
    expect(await all(DEC)).toEqual(goods(-150, -100, '-1'));
    // By staff: the sale to who made the bill, the return to who took it.
    expect(await profit(ALL, 'staff')).toEqual(new Map([[seller, goods(600, 400, '4')], [k.shop.ownerId, goods(-150, -100, '-1')]]));
  });

  it('gives each of two returns its own part, at the price of the delivery it went back to', async () => {
    const i = await k.item('Cement', { price: '150', stock: null, variant: { costPrice: '100' } });
    await stockIn(i, '1');
    await stockIn(i, '5');
    await q('update delivery set value = 1000 where id = $1', [await newest()]); // 1 at 100, then 5 at 200
    const bill = await sell(i, '3');
    await billedOn(bill.id, '2026-10-01');
    await giveBack(bill.id, [[1, '1']], '2026-11-02'); // the first delivery's, at 100
    await giveBack(bill.id, [[1, '1']], '2026-12-02'); // at 200
    expect((await all({ from: '2026-10-01', to: '2026-10-31' })).cost).toBe(50000n);
    expect((await all(NOV)).cost).toBe(-10000n);
    expect((await all(DEC)).cost).toBe(-20000n);
  });

  it('keeps what waits and settles during a return in the right parts', async () => {
    const i = await k.item('Cement', { price: '150', stock: null, variant: { costPrice: '100' } });
    await stockIn(i, '1');
    await q('update delivery set value = 70 where id = $1', [await newest()]);
    // Line 1 takes the one in stock, line 2 waits; line 1 coming back settles line 2.
    const bill = await k.make([k.line(i), k.line(i, { qty: '2' })]);
    await billedOn(bill.id, '2026-11-10');
    await giveBack(bill.id, [[1, '1']], '2026-12-05');
    expect((await all(NOV)).cost + (await all(DEC)).cost).toBe((await costByLine(bill.id, 1)).cost! + (await costByLine(bill.id, 2)).cost!);
    expect(await all(DEC)).toEqual(goods(-150, -70, '-1'));
    expect(await all(NOV)).toEqual(goods(450, 240, '3', { notFinal: 17000n })); // the whole of line 2, a part of which still waits
  });

  it('takes goods that cannot be sold again off the cost, but not where stock is not counted', async () => {
    const i = await bags();
    const service = await bags({ countsStock: false });
    const a = await sell(i, '2');
    const b = await sell(service, '2');
    for (const x of [a, b]) await billedOn(x.id, '2026-11-10');
    await giveBack(a.id, [[1, '1', false]], '2026-12-05');
    expect(await all(DEC)).toEqual(goods(-150, -100, '-1'));
    await giveBack(b.id, [[1, '1', false]], '2026-12-05');
    expect(await all(DEC)).toEqual(goods(-300, -100, '-2'));
    expect(await all(NOV)).toEqual(goods(600, 400, '4'));
  });

  it('of a sale with a saved cost takes its share by quantity', async () => {
    const i = await bags();
    const bill = await sell(i, '3');
    await q('update bill_line set cost_saved = true, cost = 33.33 where bill_id = $1', [bill.id]);
    await billedOn(bill.id, '2026-11-10');
    await giveBack(bill.id, [[1, '1']], '2026-12-05');
    expect((await all(NOV)).cost).toBe(9999n);
    expect((await all(DEC)).cost).toBe(-3333n);
  });

  it('leaves a cancelled bill out of the month it was made in', async () => {
    const i = await bags();
    const bill = await sell(i, '2');
    await billedOn(bill.id, '2026-11-10');
    ok(await k.owner.post(`/bills/${bill.id}/cancel`, { requestKey: randomUUID(), reason: 'Wrong item', money: 'give_back', method: 'cash', seenGiveBack: '300' }, k.at()));
    expect(await profit()).toEqual(new Map());
  });

  it('follows a corrected purchase price into the past month', async () => {
    const i = await bags();
    const bill = await sell(i, '2');
    await billedOn(bill.id, '2026-11-10');
    await q('update delivery set value = 1200 where id = $1', [await newest()]);
    expect(await all(NOV)).toEqual(goods(300, 240, '2'));
  });

  it('counts an exchange as a return and a new bill, swapped lines too', async () => {
    const a = await bags();
    const b = await bags();
    const bill = await sell(a, '2');
    await billedOn(bill.id, '2026-11-10');
    const form = await exchangeForm(k, bill.id, [[1, '2']], [{ item: a, swapOf: 1 }, { item: b }]);
    const made = ok(await k.owner.post(`/bills/${bill.id}/exchange`, form, k.at()), 201);
    await q('update bill_return set return_date = $1', ['2026-12-05']);
    await billedOn(made.bill.id, '2026-12-05');
    expect(await all(NOV)).toEqual(goods(300, 200, '2'));
    expect(await all(DEC)).toEqual(goods(0, 0, '0'));
  });
});

describe('sales and what is not known', () => {
  it('takes discounts, the offer and points off, and tax out of a GST bill, not of others', async () => {
    const i = await k.item('Ring', { price: '1000', stock: '10', variant: { costPrice: '100' } });
    await q('update shop_settings set loyalty_enabled = true where shop_id = $1', [k.shop.shopId]);
    await q('update shop_settings set sell_without_stock = true where shop_id = $1', [k.shop.shopId]);
    // 1000 less 10% of the line and 50 of the bill.
    const off = await k.make([k.line(i, { discount: { kind: 'percent', value: '10' } })], { discount: { kind: 'amount', value: '50' }, seenTotal: '850', pay: { cash: '850' } });
    expect(off.total).toBe('850.00');
    expect((await all()).sales).toBe(85000n);

    // The birthday offer (10%), then the points that bill earned.
    await q('update shop_settings set min_points = 1 where shop_id = $1', [k.shop.shopId]);
    const id = await k.customerRow();
    const [row] = await q('select version, (now() at time zone \'Asia/Kolkata\')::date::text as today from customer where id = $1', [id]);
    ok(await k.owner.patch(`/customers/${id}`, { version: row!.version, birthday: (row!.today as string).slice(5) }), 204);
    await q('update customer set birthday_set_on = birthday_set_on - 30 where id = $1', [id]);
    const seen = { pricesIncludeGst: true, roundBills: true };
    await k.make([k.line(i)], { customer: k.person(), seen: { ...seen, offer: 'birthday' }, seenTotal: '900', pay: { cash: '900' } });
    const pointed = await k.make([k.line(i)], { customer: k.person(), points: 9, seen, seenTotal: '999', pay: { cash: '999' } });
    expect(pointed.total).toBe('999.00');
    expect((await all()).sales).toBe(274900n); // 850 + 900 + 999

    await q("update branch set gst_scheme = 'regular', gstin = '27AAPFU0939F1ZV', gst_state_code = '27' where id = $1", [k.shop.branchId]);
    const g = await k.item('Taxed', { price: '105', gstRate: '5', hsn: '1006', variant: { costPrice: '50' } });
    await k.make([k.line(g, { seen: { price: '105', gstRate: '5' } })], { kind: 'gst', pay: { cash: '105' }, seenTotal: '105', customer: k.person() });
    expect((await all()).sales).toBe(284900n); // and 100

    await q("update branch set gst_scheme = 'composition' where id = $1", [k.shop.branchId]);
    await k.make([k.line(g, { seen: { price: '105', gstRate: '5' } })], { kind: 'supply', pay: { cash: '105' }, seenTotal: '105' });
    expect((await all()).sales).toBe(295400n); // a bill of supply in full
  });

  it('leaves a sale of unknown cost out of profit, with its sales, and a return of it too', async () => {
    const known = await bags();
    const i = await k.item('Mystery', { price: '150', stock: '10' });
    const bill = await k.make([k.line(known), k.line(i, { qty: '2' })]);
    await billedOn(bill.id, '2026-11-10');
    await giveBack(bill.id, [[2, '1']], '2026-12-05');
    expect(await all(NOV)).toEqual(goods(450, 100, '3', { knownSales: 15000n, unknownSales: 30000n }));
    expect(await all(DEC)).toEqual(goods(-150, 0, '-1', { knownSales: 0n, unknownSales: -15000n }));
  });

  it('names what waits for its delivery as not final', async () => {
    const i = await k.item('Cement', { price: '150', stock: null, variant: { costPrice: '100' } });
    await sell(i, '2');
    expect(await all()).toEqual(goods(300, 200, '2', { notFinal: 20000n }));
  });
});

describe('groups', () => {
  it('days add up to the month, branches to the shop, products and the round-off to the total', async () => {
    const [{ id: category }] = (await q("insert into category (shop_id, name, sort_order) values ($1, 'Building', 99) returning id", [k.shop.shopId])) as [Body];
    const a = await bags({ categoryId: category });
    const b = await k.item('Nail', { price: '10.40', stock: '100', variant: { costPrice: '3' } });
    const se = await k.secondBranch();
    const one = await k.make([k.line(a), k.line(b)]); // 160.40, rounded to 160
    const two = await k.make([k.line(b, { qty: '3' })]); // 31.20, rounded to 31
    ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: b.variant, qty: '5', inPieces: false, expiryDate: null, source: '', notes: '' }, k.at(se)));
    await k.make([k.line(b)], {}, k.owner, se);
    await billedOn(one.id, '2026-12-01');
    await billedOn(two.id, '2026-12-02');
    await q("update bill set bill_date = '2026-12-02' where branch_id = $1", [se]);
    const both = [k.shop.branchId, se];
    const total = (await profit(DEC, 'all', both)).get('all')!;
    expect(total.sales).toBe(20100n);
    for (const by of ['day', 'month', 'branch', 'product', 'category', 'staff'] as const) {
      const sum = [...(await profit(DEC, by, both)).values()].reduce((s, g) => [s[0]! + g.sales, s[1]! + g.cost, s[2]! + g.knownSales, s[3]! + parseQty(g.qty)], [0n, 0n, 0n, 0n]);
      expect([by, ...sum]).toEqual([by, total.sales, total.cost, total.knownSales, parseQty(total.qty)]);
    }
    expect([...(await profit(DEC, 'day', both)).keys()].sort()).toEqual(['2026-12-01', '2026-12-02']);
    expect([...(await profit(DEC, 'month', both)).keys()]).toEqual(['2026-12']);
    expect([...(await profit(DEC, 'branch', both)).keys()].sort()).toEqual([...both].sort());
    expect([...(await profit(DEC, 'staff', both)).keys()]).toEqual([k.shop.ownerId]);
    const byProduct = await profit(DEC, 'product', both);
    expect(byProduct.get(a.product)).toEqual(goods(150, 100, '1'));
    expect(byProduct.get('Round-off')!.sales).toBe(-100n); // -0.40 - 0.20 - 0.40
    expect((await profit(DEC, 'category', both)).get(category)).toEqual(goods(150, 100, '1'));
    // Only the branches asked for, and only this shop's.
    expect((await profit(DEC)).get('all')!.sales).toBe(19100n);
  });
});
