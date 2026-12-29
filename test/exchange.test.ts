// An exchange: a return and a new bill in one. Every figure expected here is worked out by hand; `form` does what the
// screen does to fill the body.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { exchangeForm, type Back, type Opt, type Out } from './exchange-kit.ts';
import { holdTransaction, untilBlocked, type Client } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let k: Kit;
beforeEach(async () => {
  k = await billShop(app);
});

const stateOf = async (billId: string, c = k.owner) => ok(await c.get(`/bills/${billId}/return`, k.at()));
const form = (billId: string, back: Back[], out: Out[], o: Opt = {}, c = k.owner) => exchangeForm(k, billId, back, out, o, c);

const send = (billId: string, body: Body, c: Client = k.owner) => c.post(`/bills/${billId}/exchange`, body, k.at());
const attempt = async (billId: string, back: Back[], out: Out[], o: Opt = {}, c = k.owner) => send(billId, await form(billId, back, out, o, c), c);
const swapped = async (billId: string, back: Back[], out: Out[], o: Opt = {}, c = k.owner) => ok(await attempt(billId, back, out, o, c), 201);

const item = (price: string, o: Body = {}) => k.item(`P${price}-${randomUUID().slice(0, 6)}`, { price, ...o });
// One product in sizes; each is an item of its own for billing.
async function sizes(prices: string[], o: Body = {}): Promise<Item[]> {
  const body = {
    requestKey: randomUUID(), name: `Shoe-${randomUUID().slice(0, 6)}`, categoryId: null, unitId: k.pcs, hsn: '', gstRate: '0',
    tracksExpiry: false, lowStockLevel: null, packSize: null, pieceUnitId: null, optionNames: ['Size'], details: [],
    variants: prices.map((price, i) => ({ optionValues: [String(8 + i)], price, piecePrice: null, barcode: '', openingQty: '5' })),
    ...o,
  };
  const id = ok(await k.owner.post('/products', body, k.at()), 201).id as string;
  const rows = await q("select id, option_values[1] as size from variant where product_id = $1", [id]);
  rows.sort((a, b) => Number(a.size) - Number(b.size));
  return rows.map((r, i) => ({ product: id, variant: r.id as string, price: prices[i]!, body }));
}
const reprice = (product: string, price: string) => q('update variant set price = $2 where product_id = $1', [product, price]);
const settings = (set: string) => q(`update shop_settings set ${set} where shop_id = $1`, [k.shop.shopId]);
const count = async (table: string) => (await q(`select count(*)::int as n from ${table}`))[0]!.n as number;
const onHand = async (variant: string) => (await q('select coalesce(sum(qty), 0)::float as n from stock_batch where variant_id = $1', [variant]))[0]!.n;
const payments = (bill: Body) => bill.payments.map((p: Body) => [p.method, p.amount]);
const counters = () => q('select series, next_no from bill_counter order by series');
const withUdhaar = (amount: string) => ({ pay: { udhaar: amount }, customer: k.person() });
const person = { ...{ phone: '9123456780', name: 'Ravi' }, gstin: '', placeOfSupply: '', address: '' };
const cashier = (id = 'till', perms: Parameters<Kit['staff']>[1] = ['bill.create', 'bill.return']) => k.staff(id, perms);
const owes = async (bill: Body) => k.balanceOf(bill.customer.id);
const gstShop = () =>
  q("update branch set gstin = '27ABCDE1234F1Z5', gst_state_code = '27', gst_scheme = 'regular', address = 'Road 1' where id = $1", [k.shop.branchId]);

describe('dearer and cheaper', () => {
  it('takes the difference where the new goods are worth more, and answers with both papers', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)]);
    const got = await swapped(bill.id, [[1, '1']], [{ item: b }]);
    expect(payments(got.bill)).toEqual([['cash', '300.00'], ['exchange', '200.00']]);
    expect(got.bill).toMatchObject({ total: '500.00', short: '0.00', exchangeOf: { returnId: got.return.id, number: got.return.number } });
    expect(got.return).toMatchObject({ value: '200.00', exchanged: '200.00', given: '0.00', exchangeBill: { id: got.bill.id, number: got.bill.number } });
    expect(got.bill.lines[0].swap).toBe(false);
    expect([await onHand(a.variant), await onHand(b.variant)]).toEqual([10, 9]);
  });

  it('gives the rest back as money, or keeps it as credit of the new bill', async () => {
    const [a, b] = [await item('500'), await item('200')];
    const cash = await swapped((await k.make([k.line(a)])).id, [[1, '1']], [{ item: b }]);
    expect(cash.return).toMatchObject({ exchanged: '200.00', given: '300.00', givenMethod: 'cash' });
    expect(payments(cash.bill)).toEqual([['exchange', '200.00']]);

    const credit = await swapped((await k.make([k.line(a)])).id, [[1, '1']], [{ item: b }], { give: 'credit', customer: person });
    expect(credit.return).toMatchObject({ given: '0.00', kept: '300.00', balanceAfter: '-300.00', keptBy: { name: 'Ravi', phone: person.phone }, customer: null });
    expect(credit.bill.customer.phone).toBe(person.phone);
    expect(await owes(credit.bill)).toBe('-300.00');
    refused(await attempt((await k.make([k.line(a)])).id, [[1, '1']], [{ item: b }], { give: 'credit' }), 'VALIDATION');
  });

  it('asks for goods worth at least as much where the shop gives nothing back', async () => {
    const [a, b] = [await item('500'), await item('200')];
    const bill = await k.make([k.line(a)]);
    await settings('return_money = false, return_credit = false');
    const no = refused(await attempt(bill.id, [[1, '1']], [{ item: b }]), 'RETURN_NOT_ALLOWED');
    expect(no.message).toContain('300.00 more');
    expect(await count('bill_return')).toBe(0);
    await swapped(bill.id, [[1, '1']], [{ item: b, qty: '3' }]);
    await settings('return_exchange = false, return_money = true');
    const other = await k.make([k.line(await item('200'))]);
    refused(await attempt(other.id, [[1, '1']], [{ item: b }]), 'RETURN_NOT_ALLOWED');
  });
});

describe('an even swap costs nothing', () => {
  const nothingChanges = (got: Body) => {
    expect(got.return.given).toBe('0.00');
    expect(got.return.kept).toBe('0.00');
    expect(got.bill.payments.filter((p: Body) => p.method !== 'exchange' && p.method !== 'udhaar')).toEqual([]);
  };

  it('on a discounted GST invoice whose product has become dearer, the figures copied', async () => {
    await gstShop();
    const [eight, nine] = await sizes(['1000', '1000'], { hsn: '6403', gstRate: '18' });
    const socks = await item('100', { hsn: '6115', gstRate: '5' });
    const line = (i: Item, rate: string, o: Body = {}) => k.line(i, { seen: { price: i.price, gstRate: rate }, ...o });
    const bill = await k.make([line(eight!, '18', { discount: { kind: 'amount', value: '50' } }), line(socks, '5')], {
      kind: 'gst', discount: { kind: 'percent', value: '10' }, pay: { cash: '945' }, seenTotal: '945',
    });
    await reprice(eight!.product, '1200');
    const got = await swapped(bill.id, [[1, '1']], [{ item: nine!, price: '1200', rate: '18', swapOf: 1 }]);
    nothingChanges(got);
    expect(got.bill).toMatchObject({ kind: 'gst', total: '855.00', short: '0.00' });
    const old = bill.lines[0];
    const { name, returned, swap, ...copied } = got.bill.lines[0];
    expect(swap).toBe(true);
    expect(name).toContain('(9)');
    for (const key of ['price', 'gstRate', 'hsn', 'amount', 'lineDiscount', 'billDiscount', 'taxable', 'cgst', 'sgst', 'total']) {
      expect(copied[key], key).toBe(old[key]);
    }
    expect(copied.discount).toEqual({ kind: 'amount', value: '50.00' });
    expect([got.return.taxable, got.return.cgst]).toEqual([got.bill.taxable, got.bill.cgst]);
  });

  it('though the product has lost its HSN code since', async () => {
    await gstShop();
    const a = await item('100', { hsn: '6403' });
    const bill = await k.make([k.line(a)], { kind: 'gst' });
    await q("update product set hsn = '' where id = $1", [a.product]);
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    expect(got.bill.lines[0].hsn).toBe('6403');
  });

  it('on a rounded bill, on the same option again, and for pieces', async () => {
    const a = await item('99.60');
    const bill = await k.make([k.line(a)]);
    expect(bill.total).toBe('100.00');
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    nothingChanges(got);
    expect(got.bill).toMatchObject({ total: '100.00', roundOff: '0.40' });
    // And once more, from the exchange's own bill.
    nothingChanges(await swapped(got.bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]));

    const strip = await k.item('Strip', { unitId: k.box, pieceUnitId: k.pcs, packSize: '10', stock: '2', price: '100', piecePrice: '10' });
    const loose = await k.make([k.line(strip, { qty: '3', inPieces: true, seen: { price: '10', gstRate: '0' } })], { pay: { cash: '30' }, seenTotal: '30' });
    const pieces = await swapped(loose.id, [[1, '2']], [{ item: strip, qty: '2', price: '10', inPieces: true, swapOf: 1 }]);
    nothingChanges(pieces);
    expect(pieces.bill.total).toBe('20.00');
  });

  it('where money was let go or written off', async () => {
    const a = await item('500');
    const short = await k.make([k.line(a)], { pay: { cash: '495' }, letGo: { note: '' } });
    // Carried over by itself: no right to let money go is needed.
    const till = await cashier();
    const one = await swapped(short.id, [[1, '1']], [{ item: a, swapOf: 1 }], {}, till);
    nothingChanges(one);
    expect(one.bill).toMatchObject({ total: '500.00', short: '5.00', shortNote: '' });

    const owed = await k.make([k.line(a)], withUdhaar('500'));
    await k.pay(owed.customer.id, '400');
    ok(await k.account(owed.customer.id, 'write-offs', { amount: '100', reason: 'Old' }));
    const two = await swapped(owed.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    nothingChanges(two);
    expect(two.bill).toMatchObject({ total: '500.00', short: '100.00', balanceAfter: '0.00' });
    expect(await owes(owed)).toBe('0.00');
  });

  it('all on udhaar, by a cashier who may not give udhaar, past the limit', async () => {
    const a = await item('500');
    const bill = await k.make([k.line(a)], withUdhaar('500'));
    await q('update customer set credit_limit = 100 where id = $1', [bill.customer.id]);
    const till = await cashier();
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }], { pay: { udhaar: '500' } }, till);
    nothingChanges(got);
    expect(got.return.lowered).toBe('500.00');
    expect(got.bill).toMatchObject({ udhaar: '500.00', balanceAfter: '500.00', customer: { id: bill.customer.id } });
    expect(await owes(bill)).toBe('500.00');
  });

  it('with another bill still open', async () => {
    const a = await item('500');
    const bill = await k.make([k.line(a)], withUdhaar('500'));
    await k.pay(bill.customer.id, '500');
    await k.make([k.line(await item('150'))], withUdhaar('150'));
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    nothingChanges(got);
    expect(got.return).toMatchObject({ exchanged: '500.00', covered: '0.00' });
    expect(await owes(bill)).toBe('150.00');
  });

  it("of a walk-in's invoice that names a business: the new one names it too", async () => {
    await gstShop();
    const a = await item('60000', { hsn: '6403' });
    const who = { name: 'ABC Traders', gstin: '27ABCDE1234F1Z5', address: 'Lane 9', placeOfSupply: '' };
    const bill = await k.make([k.line(a)], { kind: 'gst', customer: who });
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    nothingChanges(got);
    expect(got.bill.customer).toMatchObject({ name: 'ABC Traders', gstin: who.gstin, address: 'Lane 9', phone: '' });
    expect(got.bill.placeOfSupply).toBe('27');
  });
});

describe("a walk-in's details", () => {
  it('go with the number typed at the exchange, for a bill that had none', async () => {
    const a = await item('200');
    const bill = await k.make([k.line(a)], { customer: { name: 'Passer', gstin: '', address: 'Lane 1', placeOfSupply: '' } });
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }], { customer: { ...person, name: '' } });
    expect(got.bill.customer).toMatchObject({ name: 'Passer', phone: person.phone, address: 'Lane 1' });
    const second = await k.make([k.line(a)], { customer: { name: 'Passer', gstin: '', address: 'Lane 1', placeOfSupply: '' } });
    const same = await swapped(second.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    expect(same.bill.customer).toMatchObject({ name: 'Passer', address: 'Lane 1' });
  });

  // A bill keeps the copies of a deleted customer: a number typed then is someone else's.
  it('are not given, with their state, to a different number', async () => {
    await gstShop();
    const [a, b] = [await item('200', { hsn: '6403' }), await item('200', { hsn: '6403' })];
    const who = { ...k.person(), name: 'Passer', address: 'Lane 1', placeOfSupply: '29' };
    const bill = await k.make([k.line(a)], { kind: 'gst', customer: who });
    ok(await k.owner.del(`/customers/${bill.customer.id}`), 204);
    const got = await swapped(bill.id, [[1, '1']], [{ item: b }], { customer: { ...person, name: '' }, kind: 'gst' });
    expect(got.bill.customer).toMatchObject({ name: '', phone: person.phone, address: '' });
    expect(got.bill.placeOfSupply).toBe('27');
  });
});

describe('what is not a swap', () => {
  const not = async (billId: string, out: Out, o: Opt = {}) => {
    const no = refused(await attempt(billId, [[1, '1']], [out], o), 'PRICE_CHANGED');
    expect(no.details.notSwap, no.message).toEqual([0]);
    expect(await count('bill_return')).toBe(0);
    return no;
  };

  it('an option whose present price differs goes at today’s price', async () => {
    const [eight, nine] = await sizes(['200', '250']);
    const bill = await k.make([k.line(eight!)]);
    expect((await stateOf(bill.id)).lines[0]).toMatchObject({ productId: eight!.product, variantId: eight!.variant, swapPrice: '200.00' });
    expect((await not(bill.id, { item: nine!, swapOf: 1 })).details.total).toBe('250.00');
    const got = await swapped(bill.id, [[1, '1']], [{ item: nine! }]);
    expect([got.bill.total, got.bill.lines[0].swap]).toEqual(['250.00', false]);
  });

  it('another product, a line that did not come back, more than came back, or a typed price', async () => {
    const [a, other] = [await item('200'), await item('200')];
    const typed = await item('200', { asksPrice: true, countsStock: false });
    const bill = await k.make([k.line(a, { qty: '3' }), k.line(other)]);
    await not(bill.id, { item: other, swapOf: 1 });
    await not(bill.id, { item: a, swapOf: 2 });
    await not(bill.id, { item: a, qty: '2', swapOf: 1 });
    // Two lines from the same old line share what came back.
    const two = refused(await attempt(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }, { item: a, swapOf: 1 }]), 'PRICE_CHANGED');
    expect(two.details.notSwap).toEqual([1]);
    const asked = await k.make([k.line(typed, { typedPrice: '200' })]);
    expect((await stateOf(asked.id)).lines[0].swapPrice).toBeNull();
    await not(asked.id, { item: typed, typedPrice: '200', swapOf: 1 });
  });

  it('after the pack size changed, or in pieces for a pack', async () => {
    const strip = await k.item('Strip', { unitId: k.box, pieceUnitId: k.pcs, packSize: '10', stock: '2', price: '100', piecePrice: '10' });
    const bill = await k.make([k.line(strip)]);
    await not(bill.id, { item: strip, qty: '10', price: '10', inPieces: true, swapOf: 1 });
    await q('update product set pack_size = 12 where id = $1', [strip.product]);
    expect((await stateOf(bill.id)).lines[0].swapPrice).toBeNull();
    await not(bill.id, { item: strip, swapOf: 1 });
  });

  it('in pieces for a whole pack, even at the same price', async () => {
    const strip = await k.item('Strip', { unitId: k.box, pieceUnitId: k.pcs, packSize: '10', stock: '2', price: '100', piecePrice: '100' });
    const bill = await k.make([k.line(strip)]);
    await not(bill.id, { item: strip, inPieces: true, swapOf: 1 });
  });

  it('after the GST settings of the shop or the branch changed', async () => {
    await gstShop();
    const a = await item('100', { hsn: '6403' });
    const bill = await k.make([k.line(a)], { kind: 'gst' });
    for (const [change, back] of [
      [() => settings('prices_include_gst = false'), () => settings('prices_include_gst = true')],
      [() => q("update branch set gstin = '27ZZZZE1234F1Z5'"), () => q("update branch set gstin = '27ABCDE1234F1Z5'")],
    ]) {
      await change!();
      expect((await stateOf(bill.id)).lines[0].swapPrice).toBeNull();
      await not(bill.id, { item: a, swapOf: 1 });
      await back!();
    }
    await q("update branch set gst_scheme = 'composition'");
    expect((await stateOf(bill.id)).lines[0].swapPrice).toBeNull();
    await not(bill.id, { item: a, swapOf: 1 }, { kind: 'supply' });
  });

  it('for another state than the invoice names, or as another kind of bill', async () => {
    await gstShop();
    const a = await item('100', { hsn: '6403' });
    const bill = await k.make([k.line(a)], { kind: 'gst' });
    await not(bill.id, { item: a, swapOf: 1 }, { customer: { name: '', gstin: '', address: '', placeOfSupply: '29' } });
    await not(bill.id, { item: a, swapOf: 1 }, { kind: 'normal' });
  });
});

describe('udhaar on the new bill', () => {
  it('beyond what the return took off needs the right, and room under the limit for that much only', async () => {
    const [a, b] = [await item('500'), await item('700')];
    const bill = await k.make([k.line(a)], withUdhaar('500'));
    await q('update customer set credit_limit = 600 where id = $1', [bill.customer.id]);
    const till = await cashier();
    refused(await attempt(bill.id, [[1, '1']], [{ item: b }], { pay: { udhaar: '700' } }, till), 'FORBIDDEN');
    const full = refused(await attempt(bill.id, [[1, '1']], [{ item: b }], { pay: { udhaar: '700' } }), 'CREDIT_LIMIT');
    expect(full.details.left).toBe('600.00');
    expect(await count('bill_return')).toBe(0);
    const got = await swapped(bill.id, [[1, '1']], [{ item: b }], { pay: { udhaar: '600', cash: '100' } });
    expect(got.bill.balanceAfter).toBe('600.00');
  });

  it("does not pass a deleted customer's udhaar on to someone else", async () => {
    const a = await item('500');
    const bill = await k.make([k.line(a)], withUdhaar('500'));
    await k.pay(bill.customer.id, '500');
    const owed = await k.make([k.line(a)], withUdhaar('500'));
    // A deleted customer with udhaar: only the data can make one.
    await q('update customer set archived_at = now() where id = $1', [bill.customer.id]);
    const till = await cashier();
    refused(await attempt(owed.id, [[1, '1']], [{ item: a, swapOf: 1 }], { pay: { udhaar: '500' }, customer: person }, till), 'FORBIDDEN');
  });

  it('uses the credit held by the customer', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)], { customer: k.person() });
    const credit = await k.make([k.line(b)], { customer: k.person() });
    ok(await k.owner.post(`/bills/${credit.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'keep', seenGiveBack: '500' }, k.at()));
    const got = await swapped(bill.id, [[1, '1']], [{ item: b }], { pay: { credit: '300' } });
    expect(payments(got.bill)).toEqual([['credit', '300.00'], ['exchange', '200.00']]);
    expect(got.bill.balanceAfter).toBe('-200.00');
    expect(await owes(bill)).toBe('-200.00');
  });
});

describe('the payments', () => {
  it('puts what is still owed for back on udhaar before the money pays', async () => {
    const [a, b] = [await item('500'), await item('400')];
    const bill = await k.make([k.line(a)], { pay: { cash: '200', udhaar: '300' }, customer: k.person() });
    const got = await swapped(bill.id, [[1, '1']], [{ item: b }], { pay: { udhaar: '300' } });
    expect(payments(got.bill)).toEqual([['udhaar', '300.00'], ['exchange', '100.00']]);
    expect(got.return).toMatchObject({ lowered: '300.00', exchanged: '100.00', given: '100.00' });
  });

  it('lets staff let go only with the right, and never takes more than is left', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)]);
    const till = await cashier();
    const less = { pay: { cash: '290' }, letGo: '' };
    refused(await attempt(bill.id, [[1, '1']], [{ item: b }], less, till), 'FORBIDDEN');
    expect(refused(await attempt(bill.id, [[1, '1']], [{ item: b }], { pay: { cash: '400' } }), 'VALIDATION').message).toContain('300.00');
    refused(await attempt(bill.id, [[1, '1']], [{ item: b }], { pay: { cash: '290' } }), 'VALIDATION');
    const got = await swapped(bill.id, [[1, '1']], [{ item: b }], less);
    expect(got.bill).toMatchObject({ total: '500.00', short: '10.00' });
  });

  it('may not be named "exchange" by the request', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)]);
    refused(await attempt(bill.id, [[1, '1']], [{ item: b }], { pay: { exchange: '500' } }), 'VALIDATION');
  });
});

describe('together or not at all', () => {
  const untouched = async () => ({
    returns: await count('bill_return'),
    bills: await count('bill'),
    movements: await count('stock_movement'),
    entries: await count('customer_entry'),
    numbers: await counters(),
  });

  it('leaves nothing when the new bill is refused', async () => {
    await gstShop();
    const a = await item('200', { hsn: '6403' });
    const none = await item('100', { hsn: '6403', stock: '' });
    const bare = await item('100');
    const bill = await k.make([k.line(a)], { kind: 'gst', customer: k.person() });
    await settings('sell_without_stock = false');
    const before = await untouched();
    expect(refused(await attempt(bill.id, [[1, '1']], [{ item: none }]), 'NOT_ENOUGH_STOCK').details.lines[0].line).toBe(0);
    refused(await attempt(bill.id, [[1, '1']], [{ item: bare }]), 'HSN_MISSING');
    refused(await attempt(bill.id, [[1, '1']], [{ item: a, price: '150' }]), 'PRICE_CHANGED');
    expect(await untouched()).toEqual(before);
  });

  it('refuses figures of the return that changed, with the form again', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)]);
    const body = await form(bill.id, [[1, '1']], [{ item: b }]);
    for (const [key, value] of [['value', '199'], ['lowered', '1'], ['used', '199'], ['give', '1']]) {
      const no = refused(await send(bill.id, { ...body, requestKey: randomUUID(), seen: { ...body.seen, [key!]: value } }), 'RETURN_CHANGED');
      expect(no.details.lines[0].lineNo, key).toBe(1);
    }
    expect(await count('bill_return')).toBe(0);
  });

  it('refuses a second exchange of identical units that had not seen the first', async () => {
    const [a, b] = [await item('200'), await item('200')];
    const bill = await k.make([k.line(a, { qty: '2' })]);
    const body = await form(bill.id, [[1, '1']], [{ item: b }]);
    ok(await send(bill.id, body), 201);
    refused(await send(bill.id, { ...body, requestKey: randomUUID() }), 'RETURN_CHANGED');
    expect(await count('bill_return')).toBe(1);
  });

  it('sells the last piece again that the same exchange brought back', async () => {
    const a = await item('200', { stock: '1' });
    const bill = await k.make([k.line(a)]);
    await settings('sell_without_stock = false');
    await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    expect(await onHand(a.variant)).toBe(0);
    expect((await q('select short_qty::float as n from stock where variant_id = $1', [a.variant]))[0]!.n).toBe(0);
  });

  it('runs two that swap the same two options crosswise, at once', async () => {
    const [eight, nine] = await sizes(['200', '200']);
    for (let i = 0; i < 3; i++) {
      const first = await k.make([k.line(eight!)]);
      const second = await k.make([k.line(nine!)]);
      const one = await form(first.id, [[1, '1']], [{ item: nine!, swapOf: 1 }]);
      const two = await form(second.id, [[1, '1']], [{ item: eight!, swapOf: 1 }]);
      const both = await Promise.all([send(first.id, one), send(second.id, two)]);
      expect(both.map((r) => r.statusCode), both[0]!.body + both[1]!.body).toEqual([201, 201]);
    }
  });

  it("locks the new bill's customer before it takes a number", async () => {
    const a = await item('200');
    const bill = await k.make([k.line(a)]);
    const other = await k.make([k.line(await item('200'))]);
    const id = await k.customerRow(person.phone, person.name);
    const body = await form(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }], { customer: person });
    const held = await holdTransaction([['select 1 from customer where id = $1 for update', [id]]]);
    const sent = send(bill.id, body);
    await untilBlocked(1);
    // A return of other goods takes the next return number: the waiting exchange must not hold it.
    const plain = k.owner.post(`/bills/${other.id}/returns`, {
      requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1', sellable: true }], give: 'money', method: 'cash', outsideRules: false,
      seen: { value: '200', lowered: '0', give: '200', returns: 0 },
    }, k.at());
    const first = await Promise.race([plain.then((r) => r.statusCode), untilBlocked(2).then(() => 'blocked')]);
    await held.commit();
    expect(first).toBe(201);
    ok(await sent, 201);
    await plain;
  });

  it('makes one exchange of the same request sent twice, and at once', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)]);
    const body = await form(bill.id, [[1, '1']], [{ item: b }]);
    const got = (await Promise.all([send(bill.id, body), send(bill.id, body), send(bill.id, body)])).map((r) => ok(r, 201));
    got.push(ok(await send(bill.id, body), 201));
    expect(new Set(got.map((x) => `${x.return.id} ${x.bill.id}`)).size).toBe(1);
    expect([await count('bill_return'), await count('bill')]).toEqual([1, 2]);
    refused(await send((await k.make([k.line(a)])).id, body), 'VALIDATION');
  });

  it("waits for the customer's row, and works with their account as it then is", async () => {
    const a = await item('200');
    const bill = await k.make([k.line(a)], withUdhaar('200'));
    const body = await form(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }], { pay: { udhaar: '200' } });
    const payment = await holdTransaction([
      ['select 1 from customer where id = $1 for update', [bill.customer.id]],
      [
        "insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, method, actor_name) values ($1, $2, $3, 'payment', -200, $4, 'cash', 'Owner')",
        [k.shop.shopId, bill.customer.id, k.shop.branchId, todayIn('Asia/Kolkata')],
      ],
    ]);
    const sent = send(bill.id, body);
    await untilBlocked(1);
    await payment.commit();
    refused(await sent, 'RETURN_CHANGED');
  });
});

describe('who may', () => {
  it('needs both rights, and the right of the outside rules', async () => {
    const a = await item('200');
    const bill = await k.make([k.line(a)]);
    const body = await form(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    refused(await send(bill.id, body, await cashier('nocreate', ['bill.return'])), 'FORBIDDEN');
    refused(await send(bill.id, body, await cashier('noreturn', ['bill.create'])), 'FORBIDDEN');
    await q("update product set returnable = false where id = $1", [a.product]);
    refused(await send(bill.id, body, await cashier()), 'RETURN_NOT_ALLOWED');
    const over = { ...body, back: { ...body.back, outsideRules: true, reason: 'Torn' } };
    ok(await send(bill.id, over), 201);
    expect((await q("select notes from activity_log where notes like '%outside the rules%'")).length).toBe(1);
  });
});

describe("cancelling an exchange's new bill", () => {
  const preview = async (billId: string) => ok(await k.owner.get(`/bills/${billId}/cancel`, k.at()));
  const cancel = async (billId: string, o: Body = {}) => {
    const seen = await preview(billId);
    return k.owner.post(`/bills/${billId}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: seen.giveBack, seenMustKeep: seen.mustKeep, ...o }, k.at());
  };
  // 200 came back, 500 went out: 200 by exchange, 300 in cash.
  const exchanged = async (o: Opt = {}) => {
    const [a, b] = [await item('200'), await item('500')];
    const bill = await k.make([k.line(a)], o.customer ? { customer: o.customer } : {});
    return swapped(bill.id, [[1, '1']], [{ item: b }], o);
  };

  it('gives all back where the shop gives money back', async () => {
    const { bill, return: slip } = await exchanged();
    expect(await preview(bill.id)).toMatchObject({ giveBack: '500.00', mustKeep: '0.00', keepAllowed: true });
    expect(ok(await cancel(bill.id)).cancelled).toMatchObject({ returnedAmount: '500.00', returnedMethod: 'cash' });
    expect((await q('select value::text from bill_return where id = $1', [slip.id]))[0]!.value).toBe('200.00');
  });

  it('keeps the exchange part as credit where it gives no money back', async () => {
    const { bill } = await exchanged({ customer: k.person() });
    await settings('return_money = false, return_credit = false');
    expect(await preview(bill.id)).toMatchObject({ giveBack: '500.00', mustKeep: '200.00', keepAllowed: true, balanceIfGiven: '-200.00' });
    expect(ok(await cancel(bill.id)).cancelled).toMatchObject({ returnedAmount: '300.00' });
    expect(await owes(bill)).toBe('-200.00');
  });

  it('writes no money as handed back on the account where all of it is kept', async () => {
    const [a, b] = [await item('200'), await item('500')];
    const old = await k.make([k.line(a)], withUdhaar('200'));
    await k.pay(old.customer.id, '200');
    const got = await swapped(old.id, [[1, '1']], [{ item: b }]);
    await settings('return_money = false');
    ok(await cancel(got.bill.id));
    expect((await q("select 1 from customer_entry where type = 'refund' and bill_id = $1", [got.bill.id])).length).toBe(0);
    expect(await owes(old)).toBe('-200.00');
    expect((await q("select 1 from activity_log where notes like '% Kept 200.00 as credit.%'")).length).toBe(1);
  });

  it('asks a walk-in for a number to keep it under', async () => {
    const { bill } = await exchanged();
    await settings('return_money = false');
    expect(await preview(bill.id)).toMatchObject({ account: null, mustKeep: '200.00' });
    expect(refused(await cancel(bill.id), 'VALIDATION').details).toEqual({ mustKeep: '200.00' });
    expect(ok(await cancel(bill.id, { customer: { phone: person.phone, name: 'Ravi' } })).cancelled.returnedAmount).toBe('300.00');
    const [c] = await q('select id from customer where phone = $1', [person.phone]);
    expect(await k.balanceOf(c!.id)).toBe('-200.00');
  });

  it('hands nothing out, and asks no way of payment, where all of it was the exchange', async () => {
    const a = await item('200');
    const bill = await k.make([k.line(a)]);
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }]);
    await settings('return_money = false');
    const done = ok(await cancel(got.bill.id, { method: undefined, customer: { phone: person.phone, name: 'Ravi' } }));
    expect(done.cancelled).toMatchObject({ returnedAmount: '0.00', returnedMethod: null });
  });

  it('keeps nothing as credit where the shop keeps none and gives money back', async () => {
    const { bill } = await exchanged({ customer: k.person() });
    await settings('return_credit = false');
    expect(await preview(bill.id)).toMatchObject({ mustKeep: '0.00', keepAllowed: false });
    refused(await cancel(bill.id, { money: 'keep' }), 'VALIDATION');
  });

  it('refuses where what must be kept changed since the preview', async () => {
    const { bill } = await exchanged({ customer: k.person() });
    const seen = await preview(bill.id);
    await settings('return_money = false');
    refused(await cancel(bill.id, { seenMustKeep: seen.mustKeep }), 'CANCEL_CHANGED');
  });

  it("gives a deleted customer's cash part back, and keeps the exchange part under the number typed", async () => {
    const { bill } = await exchanged({ customer: k.person() });
    expect((await k.owner.del(`/customers/${bill.customer.id}`)).statusCode).toBe(204);
    await settings('return_money = false');
    ok(await cancel(bill.id, { customer: { phone: person.phone, name: 'Ravi' } }));
    const [c] = await q('select id from customer where phone = $1', [person.phone]);
    expect(await k.balanceOf(c!.id)).toBe('-200.00');
    const [old] = await q('select coalesce(sum(amount), 0)::float as n from customer_entry where customer_id = $1', [bill.customer.id]);
    expect(old!.n).toBe(0);
  });
});

describe('afterwards', () => {
  it('takes back an item of the new bill, swapped or not, at what was paid for it', async () => {
    const a = await item('99.60');
    const b = await item('50');
    const bill = await k.make([k.line(a)]);
    const got = await swapped(bill.id, [[1, '1']], [{ item: a, swapOf: 1 }, { item: b }]);
    expect(got.bill.total).toBe('150.00');
    const state = await stateOf(got.bill.id);
    expect(state.standing.counterPaid).toBe('150.00');
    const body = {
      requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1', sellable: true }, { lineNo: 2, qty: '1', sellable: true }], reason: '',
      give: 'money', method: 'cash', outsideRules: false, seen: { value: '150', lowered: '0', give: '150', returns: 0 },
    };
    expect(ok(await k.owner.post(`/bills/${got.bill.id}/returns`, body, k.at()), 201).given).toBe('150.00');
  });

  it('counts the money of the day once, and the exchange as no money', async () => {
    const [a, b] = [await item('500'), await item('200')];
    const cheap = await k.make([k.line(a)], withUdhaar('500'));
    await k.pay(cheap.customer.id, '500');
    await swapped(cheap.id, [[1, '1']], [{ item: b }]); // 300 handed out in cash, a refund entry on the account
    const dear = await k.make([k.line(b)]);
    await swapped(dear.id, [[1, '1']], [{ item: a }], { pay: { upi: '300' } });
    const day = ok(await k.owner.get(`/bills/summary?date=${todayIn('Asia/Kolkata')}`, k.at()));
    expect(day.returnsGiven).toEqual({ cash: '300.00', upi: '0.00', card: '0.00' });
    expect(day.billPayments).toEqual({ cash: '200.00', upi: '300.00', card: '0.00', udhaar: '500.00', credit: '0.00' });
    expect(day.creditHandedBack.cash).toBe('0.00');
    expect(day.net).toEqual({ cash: '400.00', upi: '300.00', card: '0.00' });
  });

  it('counts as udhaar given only what an exchange bill adds to what its return took off', async () => {
    const [a, b, c] = [await item('1499'), await item('2499'), await item('500')];
    const given = async () => ok(await k.owner.get(`/bills/summary?date=${todayIn('Asia/Kolkata')}`, k.at())).billPayments.udhaar;
    const first = await k.make([k.line(a)], withUdhaar('1499'));
    await swapped(first.id, [[1, '1']], [{ item: b }], { pay: { cash: '1000', udhaar: '1499' } });
    expect(await given()).toBe('1499.00');
    // Dearer, and the difference on udhaar too: 500 sold, 999 more at the exchange.
    const second = await k.make([k.line(c)], withUdhaar('500'));
    const more = await swapped(second.id, [[1, '1']], [{ item: a }], { pay: { udhaar: '1499' } });
    expect(await given()).toBe('2998.00');
    // A cancelled exchange bill counts as any cancelled bill does: still, on its own day, and by the same rule.
    const seen = ok(await k.owner.get(`/bills/${more.bill.id}/cancel`, k.at()));
    ok(await k.owner.post(`/bills/${more.bill.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: seen.giveBack }, k.at()));
    expect(await given()).toBe('2998.00');
    // Sold on an earlier day, exchanged today: nothing new was given today.
    await q('update bill set bill_date = bill_date - 1 where id in ($1, $2)', [first.id, second.id]);
    expect(await given()).toBe('999.00');
  });

  // The udhaar paid before is what the goods given back are worth: it pays the new bill, and not its udhaar.
  it('ages what is still owed on an exchange bill, in the udhaar list and on the dashboard', async () => {
    const [a, b] = [await item('200'), await item('300')];
    const bill = await k.make([k.line(a)], withUdhaar('200'));
    await k.pay(bill.customer.id, '200');
    await swapped(bill.id, [[1, '1']], [{ item: b }], { pay: { udhaar: '100' } });
    await q('update customer_entry set on_date = on_date - 40 where customer_id = $1', [bill.customer.id]);
    const [row] = ok(await k.owner.get('/customers/owing?sort=amount&offset=0')).items;
    expect(row).toMatchObject({ balance: '100.00', days: 40 });
    const day = todayIn('Asia/Kolkata');
    expect(ok(await k.owner.get(`/dashboard/attention?from=${day}&to=${day}`)).owing).toMatchObject({ amount: '100.00', days: 40 });
  });

  it("counts a customer's spend as their bills less what came back", async () => {
    const [a, b] = [await item('500'), await item('200')];
    const bill = await k.make([k.line(a), k.line(b)], { customer: k.person() });
    await swapped(bill.id, [[1, '1']], [{ item: b }]);
    const [row] = ok(await k.owner.post('/customers/search', { sort: 'spend', offset: 0 })).items;
    expect(row).toMatchObject({ spend: '400.00', visits: 2 });
  });

  it('opens a bill of the active branch for someone who only takes returns, and nothing else of the history', async () => {
    const bill = await k.make([k.line(await item('200'))]);
    const second = await k.secondBranch();
    const only = await k.staff('only', ['bill.return'], [k.shop.branchId, second]);
    expect(ok(await only.get(`/bills/${bill.id}`, k.at())).number).toBe(bill.number);
    refused(await only.get(`/bills/${bill.id}`, k.at(second)), 'NOT_FOUND');
    refused(await only.post('/bills/search', {}, k.at()), 'FORBIDDEN');
    refused(await only.get(`/bills/summary?date=${todayIn('Asia/Kolkata')}`, k.at()), 'FORBIDDEN');
    refused(await (await k.staff('none', ['store.lists'])).get(`/bills/${bill.id}`, k.at()), 'FORBIDDEN');
  });
});
