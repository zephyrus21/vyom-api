// Putting a purchase right and cancelling it (spec, "Putting a purchase right"), through the routes.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';

let app: App;
let k: Kit;
let supplierId = '';
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
  supplierId = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: 'Sharma Traders', daysToPay: 10 }, k.at()), 201).id;
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const day = (n: number) => new Date(Date.parse(`${todayIn('Asia/Kolkata')}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const rice = (o: Body = {}) => k.item('Rice', { price: '150', stock: null, variant: { costPrice: '50' }, ...o });
const line = (i: Item, qty: string, price: string | null, o: Body = {}): Body => ({ variantId: i.variant, qty, price, ...o });
const bought = (lines: Body[], o: Body = {}): Body => ({ requestKey: randomUUID(), kind: 'purchase', supplierId, billState: 'later', billDate: day(0), lines, ...o });
const buy = async (lines: Body[], o: Body = {}) => ok(await k.owner.post('/purchases', bought(lines, o), k.at()), 201);
const get = async (id: string, c = k.owner) => ok(await c.get(`/purchases/${id}`));

/** The form as the screen sends it: the purchase as it is, with what is changed. A line is kept by its lineNo. */
function form(p: Body, o: Body = {}, lines?: Body[]): Body {
  const money = p.amounts !== undefined;
  return {
    requestKey: randomUUID(),
    version: p.version,
    kind: p.kind,
    ...(p.kind === 'purchase' && { supplierId: p.supplierId, billState: p.billState, billNo: p.billNo }),
    billDate: p.billDate,
    pricesWithGst: p.pricesWithGst,
    ...(money && p.kind === 'purchase' && { discount: p.amounts.discount, charges: p.amounts.charges, typedTotal: p.amounts.typedTotal }),
    note: p.note,
    lines: lines ?? p.lines.map((l: Body) => kept(l)),
    ...o,
  };
}
const kept = (l: Body, o: Body = {}): Body => ({
  lineNo: l.lineNo,
  variantId: l.variantId,
  qty: l.qty,
  inPieces: l.inPieces,
  ...(l.price !== undefined && { price: l.price }),
  gstRate: l.gstRate,
  expiryDate: l.expiryDate,
  ...o,
});
const put = (p: Body, body: Body, c = k.owner) => c.put(`/purchases/${p.id}`, body, k.at());
const change = async (p: Body, o: Body = {}, lines?: Body[]) => ok(await put(p, form(p, o, lines)));
const cancelBody = (p: Body) => ({ requestKey: randomUUID(), reason: 'Wrong entry', version: p.version });
const cancel = async (p: Body, c = k.owner) => ok(await c.post(`/purchases/${p.id}/cancel`, cancelBody(p), k.at()));

const sell = async (i: Item, qty: string) => k.make([k.line(i, { qty })]);
const costPrice = async (i: Item) => ok(await k.owner.get(`/products/${i.product}`, k.at())).variants[0].costPrice as string | null;
const typeCost = async (i: Item, costPrice: string) => {
  const p = ok(await k.owner.get(`/products/${i.product}`, k.at()));
  const body = { ...i.body, version: p.version, variants: [{ id: i.variant, optionValues: [], price: i.price, piecePrice: null, barcode: '', costPrice }] };
  ok(await k.owner.put(`/products/${i.product}`, body, k.at()), 204);
};
const onHand = async (i: Item) =>
  (await q('select coalesce(sum(qty), 0)::float as n from stock_batch where variant_id = $1', [i.variant]))[0]!.n as number;
const short = async (i: Item) => (await q('select short_qty::float as n from stock where variant_id = $1', [i.variant]))[0]!.n as number;
const entries = async () =>
  (await q('select s.name, e.kind, e.amount::text as amount, e.on_date::text as "on" from supplier_entry e join supplier s on s.id = e.supplier_id order by e.seq')).map(
    (e) => [e.name, e.kind, e.amount, e.on],
  );
const owedOf = async (p: Body) => (await q('select coalesce(sum(amount), 0)::text as n from supplier_entry where purchase_id = $1', [p.id]))[0]!.n;
const bills = async (id = supplierId) => ok(await k.owner.get(`/suppliers/${id}`)).money;
const pay = async (amount: string, picks: string[] = []) =>
  ok(
    await k.owner.post(
      `/suppliers/${supplierId}/payments`,
      { requestKey: randomUUID(), amount, date: day(0), parts: [{ way: 'upi', accountId: null, amount }], picks, anyway: true },
      k.at(),
    ),
    201,
  );

describe('less than before', () => {
  it("can't go below what is gone, and keeps who changed what", async () => {
    const a = await rice();
    const soap = await k.item('Soap', { stock: null });
    const p = await buy([line(a, '10', '100'), line(soap, '2', '20')]);
    await sell(a, '9');
    const no = refused(await put(p, form(p, {}, [kept(p.lines[0], { qty: '8' }), kept(p.lines[1])])), 'VALIDATION');
    expect(no.message).toBe('Rice: 9 pcs already gone. Enter 9 or more.');
    expect(refused(await put(p, form(p, {}, [kept(p.lines[1])])), 'VALIDATION').message).toBe("Rice: 9 pcs already gone, so the line can't be removed.");
    expect(await get(p.id)).toMatchObject({ version: 1, history: [] });

    // The soap line goes, rice is 9, and a new line comes.
    const out = await change(p, {}, [kept(p.lines[0], { qty: '9' }), line(soap, '3', '10')]);
    expect(out.purchase).toMatchObject({ version: 2, amounts: { total: '930.00' }, money: { owed: '930.00', left: '930.00' } });
    expect(out.purchase.lines.map((l: Body) => [l.lineNo, l.qty, l.onHand, l.gone, l.value])).toEqual([[1, '9', '0', '9', '900.00'], [3, '3', '3', '0', '30.00']]);
    expect([await onHand(soap), await owedOf(p)]).toEqual([3, '930.00']);
    expect(await entries()).toEqual([
      ['Sharma Traders', 'purchase', '1040.00', day(0)],
      ['Sharma Traders', 'purchase', '-110.00', day(0)],
    ]);
    expect(out.purchase.history).toMatchObject([
      {
        actorName: expect.any(String),
        what: expect.arrayContaining([
          { line: 1, name: 'Rice', field: 'qty', old: '10', new: '9' },
          { line: 2, name: 'Soap', field: 'line', old: 'Soap', new: null },
          { line: 3, name: 'Soap', field: 'line', old: null, new: 'Soap' },
          { line: 3, name: 'Soap', field: 'price', old: null, new: '10.00' },
        ]),
      },
    ]);
    const [log] = await q("select notes from activity_log where type = 'purchase' order by created_at desc limit 1");
    expect(log!.notes).toBe(`Changed purchase ${p.number}.`);
  });

  it('lets sales that had waited wait again, newest first, at their saved cost', async () => {
    const a = await rice();
    const first = await sell(a, '3');
    const second = await sell(a, '2');
    const p = await buy([line(a, '10', '100')]);
    expect(p.lines[0]).toMatchObject({ settled: '5', onHand: '5', gone: '0' });
    const out = await change(p, {}, [kept(p.lines[0], { qty: '4' })]);
    expect(out.waitingAgain).toEqual({ count: 1, lines: [{ lineNo: 1, name: 'Rice', qty: '1', unitName: 'pcs' }] });
    expect(out.purchase.lines[0]).toMatchObject({ settled: '4', onHand: '0', gone: '0', value: '400.00' });
    expect(await short(a)).toBe(1);
    const waiting = await q("select bill_id, sum(qty)::float as n from delivery_use where place = 'waiting' group by bill_id having sum(qty) <> 0");
    expect(waiting).toEqual([{ bill_id: second.id, n: 1 }]);
    expect((await q('select cost::text as cost from bill_line where bill_id in ($1, $2) order by cost', [first.id, second.id])).map((r) => r.cost)).toEqual(['50.00', '50.00']);
  });
});

describe('prices', () => {
  it('are corrected in the sales already made, the cost price and the debt', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    await sell(a, '4');
    const out = await change(p, {}, [kept(p.lines[0], { price: '120' })]);
    expect(out.updatedSales).toEqual({ count: 1, lines: [{ lineNo: 1, name: 'Rice', qty: '4', unitName: 'pcs' }] });
    expect(out.waitingAgain).toEqual({ count: 0, lines: [] });
    expect(out.purchase.lines[0]).toMatchObject({ value: '1200.00' });
    expect(await costPrice(a)).toBe('120.00');
    expect(await owedOf(p)).toBe('1200.00');
    // Saving it unchanged writes nothing.
    const same = await change(out.purchase);
    expect(same).toMatchObject({ updatedSales: { count: 0 }, purchase: { version: out.purchase.version } });
    expect(same.purchase.history).toHaveLength(1);
    expect(await entries()).toHaveLength(2);
  });

  it('asks for their total again after a change', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')], { typedTotal: '1000' });
    const fewer = form(p, {}, [kept(p.lines[0], { qty: '9' })]);
    expect(refused(await put(p, fewer), 'TOTAL_DIFFERS').details).toEqual({ typed: '1000.00', sum: '900.00' });
    expect(await owedOf(p)).toBe('1000.00');
    const out = ok(await put(p, { ...fewer, typedTotal: '900.50' }));
    expect(out.purchase.amounts).toMatchObject({ total: '900.50', rounding: '0.50' });
    const cleared = await change(out.purchase, { typedTotal: null, charges: '10' });
    expect([cleared.purchase.amounts.total, await owedOf(p)]).toEqual(['910.00', '910.00']);
  });

  it('keep their total only while the lines add up to what they did', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')], { typedTotal: '900', typedAnyway: true });
    const cheaper = form(p, {}, [kept(p.lines[0], { price: '99.95' })]);
    expect(refused(await put(p, cheaper), 'TOTAL_DIFFERS').details).toEqual({ typed: '900.00', sum: '999.50' });
  });

  it("entered after the unit changed don't become the cost price", async () => {
    const a = await rice();
    const p = await buy([line(a, '2', null)]);
    await q("update product set unit_id = (select id from unit where shop_id = $1 and name = 'box') where id = $2", [k.shop.shopId, a.product]);
    await change(p, {}, [kept(p.lines[0], { price: '100' })]);
    expect(await costPrice(a)).toBe('50.00');
  });

  it('entered later reach the sale and set the cost price', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', null)]);
    await sell(a, '2');
    const out = await change(p, {}, [kept(p.lines[0], { price: '70' })]);
    expect(out.updatedSales).toMatchObject({ lines: [{ qty: '2' }] });
    expect(out.purchase).toMatchObject({ pricesMissing: false, amounts: { total: '700.00', final: true } });
    expect(await costPrice(a)).toBe('70.00');
  });

  it('give the cost price back to the latest priced purchase, unless typed since', async () => {
    const a = await rice();
    await buy([line(a, '1', '60')], { billDate: day(-3) });
    await buy([line(a, '1', '0')], { billDate: day(-2) });
    const p = await buy([line(a, '1', '80')]);
    expect(await costPrice(a)).toBe('80.00');
    const zero = await change(p, {}, [kept(p.lines[0], { price: '0' })]);
    expect(await costPrice(a)).toBe('60.00');
    const again = await change(zero.purchase, {}, [kept(zero.purchase.lines[0], { price: '90' })]);
    expect(await costPrice(a)).toBe('90.00');
    await typeCost(a, '95');
    const corrected = await change(again.purchase, {}, [kept(again.purchase.lines[0], { price: '91' })]);
    expect(await costPrice(a)).toBe('95.00');
    await cancel(corrected.purchase);
    expect(await costPrice(a)).toBe('95.00');
  });

  it('falls back when the purchase that set it is cancelled', async () => {
    const a = await rice();
    await buy([line(a, '1', '60')]);
    const p = await buy([line(a, '1', '80')]);
    await cancel(p);
    expect(await costPrice(a)).toBe('60.00');
  });
});

describe('what was right when it was entered', () => {
  it('a passed date and a put away product stay; a new date moves only the pile that has the old one', async () => {
    const a = await rice({ tracksExpiry: true });
    const p = await buy([line(a, '10', '100', { expiryDate: day(30) })]);
    // Half of the delivery was given another date on the Stock page.
    await q(
      `insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty)
       select shop_id, branch_id, variant_id, delivery_id, $1::date, 4 from stock_batch`,
      [day(60)],
    );
    await q('update stock_batch set qty = 6 where expiry_date = $1', [day(30)]);
    const out = await change(p, {}, [kept(p.lines[0], { expiryDate: day(40) })]);
    expect(out.purchase.lines[0].expiryDate).toBe(day(40));
    expect((await q('select expiry_date::text as d, qty::float as n from stock_batch order by expiry_date')).map((r) => [r.d, r.n])).toEqual([[day(40), 6], [day(60), 4]]);

    // The bill was of five days ago; the date printed was three days ago.
    const back = await change(out.purchase, { billDate: day(-5) }, [kept(out.purchase.lines[0], { expiryDate: day(-3) })]);
    expect(back.purchase.lines[0].expiryDate).toBe(day(-3));
    expect(refused(await put(back.purchase, form(back.purchase, {}, [kept(back.purchase.lines[0], { expiryDate: day(-9) })])), 'VALIDATION').message).toContain('before the purchase');
    expect(refused(await put(back.purchase, form(back.purchase, {}, [kept(back.purchase.lines[0]), line(a, '1', '1', { expiryDate: day(-1) })])), 'VALIDATION').message).toContain(
      'that date has passed',
    );
    // The passed date is no obstacle to another correction.
    const more = await change(back.purchase, {}, [kept(back.purchase.lines[0], { qty: '12' })]);
    expect(more.purchase.lines[0]).toMatchObject({ qty: '12', expiryDate: day(-3) });

    // Put away after the goods are gone: price and quantity can still be put right.
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: a.variant, qty: '12', inPieces: false, reasonId: (await q('select id from stock_reason limit 1'))[0]!.id, isLoss: false, notes: '' }, k.at()));
    ok(await k.owner.del(`/products/${a.product}`, k.at()), 204);
    const raised = await put(more.purchase, form(more.purchase, {}, [kept(more.purchase.lines[0], { qty: '13' })]));
    expect(refused(raised, 'VALIDATION').message).toBe("Rice is put away, so its quantity can't be raised. The price can still be corrected.");
    const gone = await change(more.purchase, {}, [kept(more.purchase.lines[0], { price: '90' })]);
    expect(gone.purchase.lines[0]).toMatchObject({ price: '90.00', qty: '12', onHand: '0' });
    expect(refused(await put(gone.purchase, form(gone.purchase, {}, [kept(gone.purchase.lines[0]), line(a, '1', '1')])), 'VALIDATION').message).toContain('put away');
  });

  it('a changed pack size lets the price be corrected, not the quantity', async () => {
    const a = await k.item('Screws', { stock: null, packSize: '12', pieceUnitId: k.pcs, unitId: k.box, variant: { costPrice: '100' } });
    const p = await buy([line(a, '2', '100')]);
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: a.variant, qty: '2', inPieces: false, reasonId: (await q('select id from stock_reason limit 1'))[0]!.id, isLoss: false, notes: '' }, k.at()));
    const now = ok(await k.owner.get(`/products/${a.product}`, k.at()));
    ok(await k.owner.put(`/products/${a.product}`, { ...a.body, version: now.version, packSize: '24', variants: [{ id: a.variant, optionValues: [], price: a.price, piecePrice: null, barcode: '' }] }, k.at()), 204);
    for (const lines of [[kept(p.lines[0], { qty: '3' })], [kept(p.lines[0], { qty: '1' })]]) {
      expect(refused(await put(p, form(p, {}, lines)), 'VALIDATION').message).toContain('counted differently');
    }
    expect(refused(await k.owner.post(`/purchases/${p.id}/cancel`, cancelBody(p), k.at()), 'VALIDATION').message).toContain('counted differently');
    const out = await change(p, {}, [kept(p.lines[0], { price: '110' })]);
    expect(out.purchase.lines[0]).toMatchObject({ price: '110.00', value: '220.00', packSize: '12' });
  });
});

describe('the supplier and the bill', () => {
  it('moves the debt to another supplier only while nothing was paid for it', async () => {
    const other = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: 'Verma' }, k.at()), 201).id as string;
    const a = await rice();
    const p = await buy([line(a, '1', '100')]);
    const payment = await pay('40', [p.id]);
    expect(refused(await put(p, form(p, { supplierId: other })), 'VALIDATION').message).toContain('payment');
    ok(await k.owner.post(`/supplier-payments/${payment.id}/undo`, { requestKey: randomUUID(), reason: 'Wrong' }, k.at()));
    const out = await change(p, { supplierId: other });
    expect(out.purchase).toMatchObject({ supplierName: 'Verma', money: { owed: '100.00' } });
    expect(out.purchase.history[0].what).toEqual(expect.arrayContaining([{ field: 'supplier', old: 'Sharma Traders', new: 'Verma' }]));
    expect((await bills()).balance).toBe('0.00');
    expect((await bills(other)).balance).toBe('100.00');
  });

  it('has its due date follow the bill date, unless it was set by hand', async () => {
    const a = await rice();
    const p = await buy([line(a, '1', '100')]);
    const due = async (id: string) => (await q('select due_date::text as d, bill_date::text as b from purchase where id = $1', [id]))[0]!;
    const moved = await change(p, { billDate: day(-3), billState: 'has', billNo: '77' });
    expect(await due(p.id)).toEqual({ d: day(7), b: day(-3) });
    expect((await entries()).length).toBe(1);
    const set = await change(moved.purchase, { dueDate: day(20) });
    await change(set.purchase, { billDate: day(-1), dueDate: day(20) });
    expect(await due(p.id)).toEqual({ d: day(20), b: day(-1) });
    expect(set.purchase.history.at(-1).what).toEqual([{ field: 'dueDate', old: day(7), new: day(20) }]);
    // Sent back as it is, a date that was not set by hand follows too; null takes it away.
    await change(await get(p.id), { dueDate: null });
    expect(await due(p.id)).toEqual({ d: null, b: day(-1) });
  });

  it('warns of the same bill number when it is changed to one entered', async () => {
    const a = await rice();
    const first = await buy([line(a, '1', '1')], { billState: 'has', billNo: 'A1' });
    const p = await buy([line(a, '1', '1')]);
    const b = form(p, { billState: 'has', billNo: 'a1' });
    expect(refused(await put(p, b), 'PURCHASE_SAME_BILL').details.purchaseId).toBe(first.id);
    const out = ok(await put(p, { ...b, sameBillAnyway: true }));
    ok(await put(out.purchase, form(out.purchase, { note: 'kept' })));
  });
});

describe('two people and a poor connection', () => {
  it('changes once, and tells the second of the new state', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const b = form(p, {}, [kept(p.lines[0], { qty: '12' })]);
    ok(await put(p, b));
    expect(ok(await put(p, b)).purchase.lines[0]).toMatchObject({ qty: '12' });
    expect(await onHand(a)).toBe(12);
    refused(await put(p, form(p, { note: 'late' })), 'PURCHASE_CHANGED');
    refused(await k.owner.post(`/purchases/${p.id}/cancel`, cancelBody(p), k.at()), 'PURCHASE_CHANGED');
    expect(refused(await put(p, { ...form(p), version: 2, kind: 'made', supplierId: undefined, billState: undefined, discount: null, charges: null }), 'VALIDATION').message).toBeTruthy();
    expect(refused(await put(p, form(p, { version: 2 }, [kept(p.lines[0], { variantId: (await k.item('Soap', { stock: null })).variant })])), 'VALIDATION').message).toContain('new line');
  });
});

describe('without the price right', () => {
  it('changes quantities only while no price is there, and sees no amount in the history', async () => {
    const a = await rice();
    const keeper = await k.staff('keeper', ['suppliers.view', 'purchases.create']);
    const open = await buy([line(a, '5', null)]);
    const seen = await get(open.id, keeper);
    const out = ok(await put(seen, form(seen, { note: 'counted', billState: 'has', billNo: '9' }, [kept(seen.lines[0], { qty: '6' }), { variantId: a.variant, qty: '1' }]), keeper));
    expect(out.purchase.lines.map((l: Body) => l.qty)).toEqual(['6', '1']);
    expect(await onHand(a)).toBe(7);
    for (const o of [{ charges: '1' }, { typedTotal: '1' }, { discount: '0' }]) {
      expect((await put(out.purchase, form(out.purchase, o), keeper)).statusCode).toBe(403);
    }
    expect((await put(out.purchase, form(out.purchase, {}, [kept(out.purchase.lines[0], { price: '1' })]), keeper)).statusCode).toBe(403);

    const priced = await change(await get(open.id), {}, [kept(out.purchase.lines[0], { price: '33.30' })]);
    const theirs = await get(open.id, keeper);
    const no = await put(theirs, form(theirs, {}, [kept(theirs.lines[0], { qty: '7' })]), keeper);
    expect(no.statusCode).toBe(403);
    expect(no.body).toContain('Prices are entered');
    const history = JSON.stringify(theirs.history);
    expect(history).toContain('counted');
    expect(history).not.toMatch(/"33\.3|price/);
    expect(JSON.stringify(priced.purchase.history)).toContain('33.30');
    const gone = await cancel(theirs, keeper);
    expect(JSON.stringify(gone)).not.toMatch(/"33\.30"|"199\.80"|"(price|value|total|amounts|money|owed)"/);
  });
});

describe('cancel', () => {
  it("is refused while something is gone; else stock and debt go and payments pay the oldest bills", async () => {
    const a = await rice();
    const old = await buy([line(a, '1', '30')], { billDate: day(-5) });
    const p = await buy([line(a, '10', '100')]);
    await pay('1000', [p.id]);
    const bill = await sell(a, '2');
    // The two sold came from the older delivery and then this one.
    expect(refused(await k.owner.post(`/purchases/${p.id}/cancel`, cancelBody(p), k.at()), 'VALIDATION').message).toBe(
      "Rice: 1 pcs already gone, so this purchase can't be cancelled.",
    );
    ok(await k.owner.post(`/bills/${bill.id}/returns`, {
      requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '2', sellable: true }], reason: '', outsideRules: false, give: 'money', method: 'cash',
      seen: { returns: 0, value: '300', lowered: '0', give: '300' },
    }, k.at()), 201);

    const out = await cancel(p);
    expect(out.purchase).toMatchObject({ cancelled: true, reason: 'Wrong entry', version: 2 });
    expect(out.purchase.payments).toMatchObject([{ amount: '1000.00', undone: false }]);
    expect(out.purchase.lines[0]).toMatchObject({ onHand: '0', gone: '0', value: '0.00' });
    expect([await onHand(a), await owedOf(p)]).toEqual([1, '0.00']);
    const money = await bills();
    expect(money).toMatchObject({ balance: '-970.00', advance: '970.00' });
    expect(money.bills).toMatchObject([{ purchaseId: old.id, left: '0.00', state: 'paid' }]);
    expect((await q('select count(*)::int as n from supplier_payment where undone_at is null'))[0]!.n).toBe(1);
    expect(refused(await k.owner.post(`/purchases/${p.id}/cancel`, cancelBody(out.purchase), k.at()), 'VALIDATION').message).toContain('cancelled');
    const [log] = await q("select notes from activity_log where type = 'purchase' order by created_at desc limit 1");
    expect(log!.notes).toBe(`Cancelled purchase ${p.number}.`);
  });

  it('lets sales that had waited wait again, also for goods made here', async () => {
    const a = await rice();
    await sell(a, '3');
    const made = ok(await k.owner.post('/purchases', { requestKey: randomUUID(), kind: 'made', billDate: day(0), lines: [line(a, '5', '10')] }, k.at()), 201);
    const out = await cancel(made);
    expect(out.waitingAgain).toMatchObject({ count: 1, lines: [{ qty: '3' }] });
    expect([await onHand(a), await short(a)]).toEqual([0, 3]);
  });

  it('is refused while goods of it were returned to the supplier', async () => {
    const a = await rice();
    const p = await buy([line(a, '1', '1')]);
    await q(
      `insert into supplier_return (shop_id, branch_id, purchase_id, number, on_date, settle, actor_name)
       values ($1, $2, $3, 'PR1', $4, 'less', 'x')`,
      [k.shop.shopId, k.shop.branchId, p.id, day(0)],
    );
    expect(refused(await k.owner.post(`/purchases/${p.id}/cancel`, cancelBody(p), k.at()), 'VALIDATION').message).toContain('returned');
  });
});

describe('a renamed unit', () => {
  it('is still the same unit: the quantity changes and the purchase cancels', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    await q("update unit set name = 'piece' where shop_id = $1 and name = 'pcs'", [k.shop.shopId]);
    const out = await change(p, {}, [kept(p.lines[0], { qty: '8' })]);
    expect(out.purchase.lines[0]).toMatchObject({ qty: '8', onHand: '8' });
    await cancel(out.purchase);
  });

  it('moves the day the goods came with a corrected bill date, and a cancelled one keeps what it was worth in the list', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const out = await change(p, { billDate: day(-2) });
    expect((await q('select came_on::text as d from delivery where purchase_id = $1', [p.id]))[0]!.d).toBe(day(-2));
    await cancel(out.purchase);
    const found = ok(await k.owner.post('/purchases/search', {}, k.at()));
    expect(found.rows).toMatchObject([{ cancelled: true, total: '1000.00' }]);
    expect(found.total).toBe('0.00');
  });
});

const moves = async () =>
  (await q('select type, qty::float as qty, in_pieces as pieces, unit_name as unit, notes, source, is_loss from stock_movement order by created_at, notes, qty')).map(
    (m) => [m.type, m.qty, m.pieces ? 'pieces' : 'packs', m.unit, m.notes, m.source, m.is_loss],
  );
const made = async (lines: Body[]) => ok(await k.owner.post('/purchases', { requestKey: randomUUID(), kind: 'made', billDate: day(0), lines }, k.at()), 201);

describe('stock history', () => {
  it('has a line for each arrival, change and cancel, with the whole quantity and no name or price', async () => {
    const a = await rice();
    const screws = await k.item('Screws', { unitId: k.box, packSize: '12', pieceUnitId: k.pcs, stock: null });
    await sell(a, '3'); // without stock: 3 wait
    const before = (await moves()).length;
    const p = await buy([line(a, '10', '100'), line(screws, '2', '90')]);
    const n = `Purchase ${p.number}`;
    const row = (type: string, qty: number, notes: string, pieces = false, unit = 'pcs') => [type, qty, pieces ? 'pieces' : 'packs', unit, notes, '', false];
    expect((await moves()).slice(before)).toEqual([row('in', 2, n, false, 'box'), row('in', 10, n)]);

    // A price alone writes nothing.
    const priced = await change(p, {}, [kept(p.lines[0], { price: '101' }), kept(p.lines[1])]);
    expect(await moves()).toHaveLength(before + 2);
    // Rice down, screws up in pieces, a new line.
    const soap = await k.item('Soap', { stock: null });
    const out = await change(priced.purchase, {}, [kept(p.lines[0], { qty: '8', price: '101' }), kept(p.lines[1], { qty: '29', inPieces: true, price: '8' }), line(soap, '4', '20')]);
    const c = `${n} changed`;
    expect((await moves()).slice(before + 2).sort()).toEqual([row('in', 4, c), row('in', 5, c, true), row('out', 2, c)].sort());
    // A line removed, then everything.
    const less = await change(out.purchase, {}, [kept(out.purchase.lines[0]), kept(out.purchase.lines[1])]);
    expect((await moves()).slice(before + 5)).toEqual([row('out', 4, c)]);
    await cancel(less.purchase);
    const x = `${n} cancelled`;
    expect((await moves()).slice(before + 6)).toEqual([row('out', 8, x), row('out', 29, x, true)]);

    const g = await made([line(a, '5', '10')]);
    expect((await moves()).at(-1)).toEqual(row('in', 5, `Made here ${g.number}`));
  });
});

describe('what the history of a purchase shows', () => {
  it('names the product, keeps due dates to who sees money, and leaves out what would be empty', async () => {
    const a = await rice();
    const p = await buy([line(a, '5', null)]);
    const keeper = await k.staff('keeper', ['suppliers.view', 'purchases.create']);
    const clerk = await k.staff('clerk', ['suppliers.view', 'items.cost']);
    const dated = await change(p, { dueDate: day(20) });
    expect((await get(p.id, keeper)).history).toEqual([]);
    expect((await get(p.id, clerk)).history).toEqual([]);
    expect(dated.purchase.history[0].what).toEqual([{ field: 'dueDate', old: day(10), new: day(20) }]);
    await change(dated.purchase, {}, [kept(dated.purchase.lines[0], { qty: '6' })]);
    expect((await get(p.id, keeper)).history).toMatchObject([{ what: [{ line: 1, name: 'Rice', field: 'qty', old: '5', new: '6' }] }]);
  });
});

describe('what a change says it did', () => {
  it('lists as updated only sales whose cost per unit changed', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '10')]);
    await sell(a, '2');
    const out = await change(p, {}, [kept(p.lines[0], { qty: '5' })]);
    expect(out.updatedSales).toEqual({ count: 0, lines: [] });
    expect((await change(out.purchase, {}, [kept(out.purchase.lines[0], { qty: '6', price: '11' })])).updatedSales.count).toBe(1);
  });

  it("dates a change's and a cancel's entry today, not the bill date", async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '10')], { billDate: day(-5) });
    const out = await change(p, {}, [kept(p.lines[0], { qty: '8' })]);
    await cancel(out.purchase);
    expect((await q('select amount::text as amount, on_date::text as on from supplier_entry order by seq')).map((e) => [e.amount, e.on])).toEqual([
      ['100.00', day(0)],
      ['-20.00', day(0)],
      ['-80.00', day(0)],
    ]);
    expect((await get(p.id)).billDate).toBe(day(-5));
  });
});

describe('typing the cost price a purchase set', () => {
  it('prices old stock whose cost nobody knew, and the price still follows the purchase', async () => {
    const a = await k.item('Rice', { price: '150' });
    const p = await buy([line(a, '1', '100')]);
    const value = async () => (await q("select value::text as value from delivery where kind = 'opening'"))[0]!.value;
    expect(await value()).toBeNull();
    await typeCost(a, '100.00');
    expect(await value()).toBe('1000.00');
    await change(p, {}, [kept(p.lines[0], { price: '120' })]);
    expect(await costPrice(a)).toBe('120.00');
  });
});

describe('recording without the right to view suppliers', () => {
  it('is refused and says which right is missing', async () => {
    const a = await rice();
    const p = await buy([line(a, '1', null)]);
    const who = await k.staff('typist', ['purchases.create']);
    const no = 'Recording purchases also needs the right to view suppliers. Ask the owner.';
    for (const r of [
      await who.post('/purchases', bought([line(a, '1', null)]), k.at()),
      await who.put(`/purchases/${p.id}`, form(p, { note: 'x' }), k.at()),
      await who.post(`/purchases/${p.id}/cancel`, cancelBody(p), k.at()),
      await who.get(`/purchases/form?supplierId=${supplierId}`),
    ]) {
      expect(r.statusCode).toBe(403);
      expect(refused(r, 'FORBIDDEN').message).toBe(no);
    }
  });
});
