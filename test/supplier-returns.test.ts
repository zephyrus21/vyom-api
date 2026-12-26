// Returning goods to a supplier (spec, "Returning goods to a supplier"), through the routes.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { loginAs, seedStaff } from './helpers.ts';

let app: App;
let k: Kit;
let supplierId = '';
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
  supplierId = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: 'Sharma Traders' }, k.at()), 201).id;
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const today = () => todayIn('Asia/Kolkata');
const day = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const rice = (o: Body = {}) => k.item('Rice', { price: '150', stock: null, variant: { costPrice: '50' }, ...o });
const line = (i: Item, qty: string, price: string | null, o: Body = {}): Body => ({ variantId: i.variant, qty, price, ...o });
const buy = async (lines: Body[], o: Body = {}) =>
  ok(await k.owner.post('/purchases', { requestKey: randomUUID(), kind: 'purchase', supplierId, billState: 'later', billDate: today(), lines, ...o }, k.at()), 201);
const get = async (id: string) => ok(await k.owner.get(`/purchases/${id}`));

const body = (lines: Body[], o: Body = {}): Body => ({ requestKey: randomUUID(), lines, reason: 'Damaged', settle: 'less', ...o });
const send = (p: Body, b: Body, c = k.owner) => c.post(`/purchases/${p.id}/returns`, b, k.at());
const giveBack = async (p: Body, qty: string, o: Body = {}) => ok(await send(p, body([{ lineNo: 1, qty }], o)), 201);
const act = (r: Body, what: 'arrived' | 'given-up' | 'undo', b: Body, c = k.owner) => c.post(`/supplier-returns/${r.id}/${what}`, { requestKey: randomUUID(), ...b }, k.at());
const back = (amount: string, o: Body = {}) => ({ date: today(), parts: [{ way: 'cash', accountId: null, amount }], ...o });

const owed = async () => (await q('select coalesce(sum(amount), 0)::text as n from supplier_entry'))[0]!.n as string;
const entries = async () => (await q('select kind, amount::text as amount from supplier_entry order by seq')).map((e) => [e.kind, e.amount]);
const cash = async () => (await q("select kind, amount::text as amount from cash_line where supplier_return_id is not null order by seq")).map((e) => [e.kind, e.amount]);
const onHand = async (i: Item) => (await q('select coalesce(sum(qty), 0)::float as n from stock_batch where variant_id = $1', [i.variant]))[0]!.n as number;

describe('returning goods', () => {
  it('takes at most what is on hand of the delivery, and says when some was written off', async () => {
    const a = await rice();
    await buy([line(a, '5', '10')]);
    const p = await buy([line(a, '10', '100')]);
    const [pile] = await q('select b.id, b.version from stock_batch b join delivery d on d.id = b.delivery_id where d.purchase_id = $1', [p.id]);
    await k.make([k.line(a, { qty: '7' })]); // 5 of the older delivery, 2 of this one
    expect(refused(await send(p, body([{ lineNo: 1, qty: '9' }])), 'VALIDATION').message).toBe('Rice: only 8 pcs of this purchase are left.');
    const [now] = await q('select version from stock_batch where id = $1', [pile!.id]);
    ok(await k.owner.post(`/stock/batches/${pile!.id}/write-off`, { version: now!.version }, k.at()), 204);
    expect(refused(await send(p, body([{ lineNo: 1, qty: '1' }])), 'VALIDATION').message).toBe(
      "Rice: only 0 pcs of this purchase are left. 8 pcs were written off, and written-off goods can't be returned.",
    );
    expect(await q('select 1 from supplier_return')).toEqual([]);
  });

  it("is worth the goods' share of the line, to the paisa over several returns, less what isn't given", async () => {
    const a = await rice();
    // 3 at 33.33 without GST, discount 0.99, GST 5%: the line is 103.95.
    const p = await buy([line(a, '3', '33.33', { gstRate: '5' })], { discount: '0.99' });
    expect(p.lines[0]).toMatchObject({ total: '103.95' });
    const first = await giveBack(p, '1', { valueOff: '4.65', note: 'By the Monday van' });
    expect(first.return).toMatchObject({ value: '34.65', valueOff: '4.65', less: '30.00', settle: 'less', reason: 'Damaged', purchaseNumber: p.number, supplierName: 'Sharma Traders' });
    expect(first.return.number).toMatch(/\/PR\d{4}\/0001$/);
    expect(first.purchase.lines[0]).toMatchObject({ onHand: '2', gone: '1' });
    expect(first.purchase.money).toMatchObject({ owed: '103.95', left: '73.95' });
    expect((await giveBack(p, '1')).return.value).toBe('34.65');
    expect(refused(await send(p, body([{ lineNo: 1, qty: '1' }], { valueOff: '40' })), 'VALIDATION').message).toBe("What they don't give can't be more than the goods are worth, ₹34.65.");
    expect((await giveBack(p, '1')).return.value).toBe('34.65');
    expect(await owed()).toBe('4.65');
    expect(await onHand(a)).toBe(0);
    const moved = await q("select type, qty::float as qty, is_loss, reason from stock_movement where type = 'out'");
    expect(moved).toHaveLength(3);
    expect(moved[0]).toEqual({ type: 'out', qty: 1, is_loss: false, reason: 'Returned to supplier' });
    const read = ok(await k.owner.get(`/supplier-returns/${first.return.id}`));
    expect(read).toEqual({ ...first.return });
    const [log] = await q("select notes from activity_log where notes like 'Returned%' order by created_at limit 1");
    expect(log!.notes).toBe(`Returned goods of purchase ${p.number} to Sharma Traders, return ${first.return.number}.`);
  });

  it('brings money back into the drawer: two entries and a cash line, and undo reverses all of it', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const early = await send(p, body([{ lineNo: 1, qty: '4' }], { settle: 'money' }));
    expect(refused(early, 'VALIDATION').message).toBe('Say how the money came back.');
    refused(await send(p, body([{ lineNo: 1, qty: '4' }], { settle: 'money', money: back('300') })), 'VALIDATION');
    const out = await giveBack(p, '4', { settle: 'money', valueOff: '20', money: back('380') });
    expect(out.return).toMatchObject({ value: '400.00', less: '380.00', moneyBack: [{ date: today(), way: 'cash', accountName: null, amount: '380.00' }] });
    expect(await entries()).toEqual([['purchase', '1000.00'], ['return', '-380.00'], ['money_back', '380.00']]);
    expect(await cash()).toEqual([['supplier_back', '380.00']]);
    const lines = ok(await k.owner.post('/cashbook/lines/search', { kinds: ['supplier_back'] }, k.at())).lines;
    expect(lines[0]).toMatchObject({ note: 'Sharma Traders', ref: out.return.number, amount: '380.00' });

    const undone = ok(await act(out.return, 'undo', { reason: 'Entered twice' }));
    expect(undone.return).toMatchObject({ undone: true, undoneReason: 'Entered twice' });
    expect(undone.purchase.lines[0]).toMatchObject({ onHand: '10', gone: '0' });
    expect(undone.purchase.returns).toMatchObject([{ id: out.return.id, undone: true, value: '400.00', lines: [{ lineNo: 1, qty: '4', inPieces: false, arrived: '0', givenUp: '0' }] }]);
    expect((await entries()).slice(3)).toEqual([['return_undone', '380.00'], ['money_back_undone', '-380.00']]);
    expect((await cash()).slice(1)).toEqual([['supplier_back_undone', '-380.00']]);
    expect(await onHand(a)).toBe(10);
    expect(refused(await act(out.return, 'undo', { reason: 'Again' }), 'VALIDATION').message).toBe('This return was already undone. Reload the page to see it.');
  });

  it('asks about the drawer as other money does', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    ok(await k.owner.post('/cashbook/counts', { requestKey: randomUUID(), openedAt: new Date().toISOString(), counted: '0', note: '' }, k.at()), 201);
    const b = body([{ lineNo: 1, qty: '1' }], { settle: 'money', money: back('100', { lastCountAt: null }) });
    refused(await send(p, b), 'CASH_QUESTION');
    expect(await q('select 1 from supplier_return')).toEqual([]);
  });

  it('keeps a replacement still to come; it arrives in parts at the same price, and the rest becomes money back', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const out = await giveBack(p, '6', { settle: 'replacement' });
    expect(out.return.lines).toMatchObject([{ toCome: '6', arrived: '0', givenUp: '0', value: '600.00' }]);
    expect(out.purchase).toMatchObject({ stillToCome: true, money: { owed: '1000.00', left: '1000.00' } });
    expect(out.purchase.lines[0]).toMatchObject({ onHand: '4', toCome: '6' });
    expect(ok(await k.owner.get(`/suppliers/${supplierId}`)).toCome).toEqual([
      { purchaseId: p.id, number: p.number, returnId: out.return.id, lineNo: 1, name: 'Rice', qty: '6', unitName: 'pcs', opens: true },
    ]);
    expect(ok(await k.owner.post('/purchases/search', { state: 'still_to_come' }, k.at())).rows.map((r: Body) => r.id)).toEqual([p.id]);

    expect(refused(await act(out.return, 'arrived', { lines: [{ lineNo: 1, qty: '7' }] }), 'VALIDATION').message).toBe('Rice: only 6 pcs still to come.');
    const part = ok(await act(out.return, 'arrived', { lines: [{ lineNo: 1, qty: '2' }] }));
    expect(part.return.lines).toMatchObject([{ toCome: '4', arrived: '2' }]);
    expect(part.purchase.lines[0]).toMatchObject({ onHand: '4', replacementOnHand: '2', toCome: '4' });
    expect(await q("select kind, size::float as size, value::text as value, line_no from delivery where kind = 'replacement'")).toEqual([{ kind: 'replacement', size: 2, value: '200.00', line_no: 1 }]);
    expect(refused(await act(out.return, 'undo', { reason: 'x' }), 'VALIDATION').message).toBe("Some of the replacement has arrived, so this return can't be undone.");
    const now = await get(p.id);
    const cancel = await k.owner.post(`/purchases/${p.id}/cancel`, { requestKey: randomUUID(), reason: 'x', version: now.version }, k.at());
    expect(refused(cancel, 'VALIDATION').message).toBe("Goods of this purchase were returned to the supplier and a replacement arrived, so it can't be cancelled.");

    const rest = ok(await act(out.return, 'given-up', { settle: 'money', valueOff: '50', money: back('350') }));
    expect(rest.return.lines).toMatchObject([{ toCome: '0', arrived: '2', givenUp: '4' }]);
    expect(rest.return).toMatchObject({ less: '350.00', valueOff: '50.00' });
    expect(rest.purchase.stillToCome).toBe(false);
    expect((await entries()).slice(1)).toEqual([['return', '-350.00'], ['money_back', '350.00']]);
    expect(await cash()).toEqual([['supplier_back', '350.00']]);
    expect(ok(await k.owner.get(`/suppliers/${supplierId}`)).toCome).toBeUndefined();
    expect(refused(await act(out.return, 'given-up', { settle: 'less' }), 'VALIDATION').message).toBe('Nothing is still to come.');
    // What came as replacement can go back too.
    const again = await giveBack(p, '6');
    expect(again.purchase.lines[0]).toMatchObject({ onHand: '0' });
    expect(again.purchase.lines[0].replacementOnHand).toBeUndefined();
  });

  it("sends a replacement's goods back too, the original's first, at the same value per piece", async () => {
    const a = await rice({ tracksExpiry: true });
    const p = await buy([line(a, '10', '100', { expiryDate: day(9) })]);
    const swap = await giveBack(p, '4', { settle: 'replacement' });
    // The replacement is dated sooner, so it would leave first at the counter.
    ok(await act(swap.return, 'arrived', { lines: [{ lineNo: 1, qty: '4', expiryDate: day(2) }] }));
    const one = await giveBack(p, '1');
    expect(one.purchase.lines[0]).toMatchObject({ onHand: '5', replacementOnHand: '4' });
    expect(refused(await send(p, body([{ lineNo: 1, qty: '10' }])), 'VALIDATION').message).toBe('Rice: only 9 pcs of this purchase are left.');
    const rest = await giveBack(p, '7');
    expect(rest.return.lines).toMatchObject([{ qty: '7', value: '700.00' }]);
    expect(rest.purchase.lines[0]).toMatchObject({ onHand: '0', replacementOnHand: '2' });
    const undone = ok(await act(rest.return, 'undo', { reason: 'x' }));
    expect(undone.purchase.lines[0]).toMatchObject({ onHand: '5', replacementOnHand: '4' });
  });

  it('leaves the values of returns alone while their line stays as it was', async () => {
    const a = await rice();
    // 3 for 10.00: the returns are worth 3.33, 3.34 and 3.33.
    const p = await buy([line(a, '3', '4', { gstRate: '0' })], { discount: '2' });
    const first = await giveBack(p, '1');
    const second = await giveBack(p, '1');
    expect([first.return.value, second.return.value]).toEqual(['3.33', '3.34']);
    ok(await act(first.return, 'undo', { reason: 'x' }));
    const now = await get(p.id);
    const form = {
      requestKey: randomUUID(), version: now.version, kind: 'purchase', supplierId, billState: 'later', billDate: now.billDate, pricesWithGst: now.pricesWithGst,
      note: 'Checked', discount: '2', lines: [{ lineNo: 1, variantId: a.variant, qty: '3', price: now.lines[0].price, gstRate: now.lines[0].gstRate }],
    };
    ok(await k.owner.put(`/purchases/${p.id}`, form, k.at()));
    expect(ok(await k.owner.get(`/supplier-returns/${second.return.id}`)).value).toBe('3.34');
  });

  it('counts packs, and loose pieces from opened packs', async () => {
    const boxes = await k.item('Screws', { unitId: (await q("select id from unit where name = 'box'"))[0]!.id, packSize: '12', pieceUnitId: k.pcs, stock: null });
    const p = await buy([line(boxes, '3', '120')]);
    const out = await giveBack(p, '1');
    expect(out.purchase.lines[0]).toMatchObject({ onHand: '24', gone: '12' });
    const loose = ok(await send(p, body([{ lineNo: 1, qty: '5', inPieces: true }], { settle: 'replacement' })), 201);
    expect(loose.return.lines).toMatchObject([{ qty: '5', unitName: 'pcs', toCome: '5', value: '50.00' }]);
    expect(await owed()).toBe('240.00');
    const undone = ok(await act(loose.return, 'undo', { reason: 'x' }));
    expect(undone.purchase.lines[0]).toMatchObject({ onHand: '24' });
    expect(refused(await send(p, body([{ lineNo: 1, qty: '3' }])), 'VALIDATION').message).toBe('Screws: only 1 box of this purchase are left.');
  });

  it('can only be a replacement while a price is missing, and a corrected price reaches what was returned', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', null)]);
    const no = 'Enter the prices of this purchase first. Until then the goods can only be replaced.';
    expect(refused(await send(p, body([{ lineNo: 1, qty: '1' }])), 'VALIDATION').message).toBe(no);
    const swap = await giveBack(p, '2', { settle: 'replacement' });
    expect(swap.return.value).toBeUndefined();
    ok(await act(swap.return, 'arrived', { lines: [{ lineNo: 1, qty: '1' }] }));
    expect(refused(await act(swap.return, 'given-up', { settle: 'less' }), 'VALIDATION').message).toBe('Enter the prices of this purchase first.');

    const put = async (price: string) => {
      const now = await get(p.id);
      const form = {
        requestKey: randomUUID(), version: now.version, kind: 'purchase', supplierId, billState: 'later', billDate: now.billDate,
        pricesWithGst: now.pricesWithGst, lines: [{ lineNo: 1, variantId: a.variant, qty: '10', price, gstRate: now.lines[0].gstRate }],
      };
      return ok(await k.owner.put(`/purchases/${p.id}`, form, k.at()));
    };
    await put('100');
    const replacement = async () => (await q("select value::text as value from delivery where kind = 'replacement'"))[0]!.value;
    expect(await replacement()).toBe('100.00');
    const money = await giveBack(p, '4', { settle: 'money', money: back('400') });
    const less = await giveBack(p, '2');
    expect(await owed()).toBe('800.00');
    await put('80');
    expect(await replacement()).toBe('80.00');
    // Bought for 800; 2 went back off the debt at 80, 4 at 80 against 400 already received.
    expect(await owed()).toBe('720.00');
    expect(ok(await k.owner.get(`/supplier-returns/${money.return.id}`))).toMatchObject({ value: '320.00', less: '320.00', moneyBack: [{ amount: '400.00' }] });
    expect(ok(await k.owner.get(`/supplier-returns/${less.return.id}`))).toMatchObject({ value: '160.00', less: '160.00' });
    expect(await cash()).toEqual([['supplier_back', '400.00']]);
    const now = await get(p.id);
    expect(now.returns.map((r: Body) => r.value)).toEqual(['160.00', '320.00', '160.00']);
    const cancelled = await k.owner.post(`/purchases/${p.id}/cancel`, { requestKey: randomUUID(), reason: 'x', version: now.version }, k.at());
    expect(refused(cancelled, 'VALIDATION').message).toContain('were returned');
  });

  it('needs both rights, and values only for who sees prices', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const staff = async (userId: string, perms: string[]) => {
      await seedStaff(k.shop.shopId, { userId, branchIds: [k.shop.branchId], perms: perms as never });
      return loginAs(app, 'acme', userId);
    };
    const noCost = await staff('nocost', ['suppliers.view', 'purchases.return']);
    const noReturn = await staff('noreturn', ['suppliers.view', 'items.cost']);
    for (const c of [noCost, noReturn]) refused(await send(p, body([{ lineNo: 1, qty: '1' }]), c), 'FORBIDDEN');
    const made = await giveBack(p, '1');
    for (const what of ['arrived', 'given-up', 'undo'] as const) {
      const b = what === 'arrived' ? { lines: [{ lineNo: 1, qty: '1' }] } : what === 'undo' ? { reason: 'x' } : { settle: 'less' };
      refused(await act(made.return, what, b, noCost), 'FORBIDDEN');
    }
    const seen = ok(await noCost.get(`/supplier-returns/${made.return.id}`));
    expect(seen.lines).toMatchObject([{ qty: '1', name: 'Rice' }]);
    expect(JSON.stringify(seen)).not.toMatch(/100\.00|"value|"less":|valueOff|moneyBack/);
  });

  it('is only a replacement while any product of the purchase has no price', async () => {
    const a = await rice();
    const b = await k.item('Soap', { stock: null });
    // The whole discount of 100 would sit on the rice while the soap has no price: 900 instead of 950.
    const p = await buy([line(a, '10', '100'), line(b, '10', null)], { discount: '100' });
    const no = 'Enter the prices of this purchase first. Until then the goods can only be replaced.';
    for (const o of [{}, { settle: 'money', money: back('900') }]) {
      expect(refused(await send(p, body([{ lineNo: 1, qty: '10' }], o)), 'VALIDATION').message).toBe(no);
    }
    const swap = await giveBack(p, '2', { settle: 'replacement' });
    expect(refused(await act(swap.return, 'given-up', { settle: 'less' }), 'VALIDATION').message).toBe('Enter the prices of this purchase first.');
  });

  it('keeps every product priced once goods went back for money off', async () => {
    const a = await rice();
    const b = await k.item('Soap', { stock: null });
    const p = await buy([line(a, '10', '100')]);
    await giveBack(p, '1');
    const now = await get(p.id);
    const form = {
      requestKey: randomUUID(), version: now.version, kind: 'purchase', supplierId, billState: 'later', billDate: now.billDate, pricesWithGst: now.pricesWithGst,
      lines: [{ lineNo: 1, variantId: a.variant, qty: '10', price: '100', gstRate: now.lines[0].gstRate }, line(b, '1', null)],
    };
    expect(refused(await k.owner.put(`/purchases/${p.id}`, form, k.at()), 'VALIDATION').message).toBe(
      'Soap: goods of this purchase were returned for money off, so every product on it needs a price.',
    );
  });

  it("takes nothing back into a product that is put away, but it can still be given up", async () => {
    const a = await rice();
    const p = await buy([line(a, '2', '100')]);
    const out = await giveBack(p, '2', { settle: 'replacement' });
    ok(await k.owner.del(`/products/${a.product}`, k.at()), 204);
    expect(refused(await act(out.return, 'arrived', { lines: [{ lineNo: 1, qty: '2' }] }), 'VALIDATION').message).toBe("Rice is put away, so the replacement can't be taken in.");
    expect(refused(await act(out.return, 'undo', { reason: 'x' }), 'VALIDATION').message).toBe("Rice is put away, so this return can't be undone.");
    expect(await onHand(a)).toBe(0);
    ok(await act(out.return, 'given-up', { settle: 'less' }));
    expect(await owed()).toBe('0.00');
  });

  it("takes nothing back into a product whose stock isn't counted any more", async () => {
    const a = await rice();
    const p = await buy([line(a, '2', '100')]);
    const out = await giveBack(p, '2', { settle: 'replacement' });
    await q('update product set counts_stock = false where id = $1', [a.product]);
    expect(refused(await act(out.return, 'undo', { reason: 'x' }), 'VALIDATION').message).toBe("Stock isn't counted for Rice any more, so this return can't be undone.");
  });

  it("takes back only “It won't come” once a part of the replacement arrived", async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const out = await giveBack(p, '4', { settle: 'replacement' });
    expect(out.return.undoes).toBe('return');
    const part = ok(await act(out.return, 'arrived', { lines: [{ lineNo: 1, qty: '1' }] }));
    expect(part.return.undoes).toBeUndefined();
    // 3 will not come: 300, of which they keep 20.
    const given = ok(await act(out.return, 'given-up', { settle: 'money', valueOff: '20', money: back('280') }));
    expect(given.return.undoes).toBe('wontCome');
    const undone = ok(await act(out.return, 'undo', { reason: 'It came by UPI' }));
    expect(undone.return).toMatchObject({ undone: false, undoneReason: '', valueOff: '0.00', less: '0.00', moneyBack: [], lines: [{ arrived: '1', givenUp: '0', toCome: '3' }] });
    expect((await entries()).slice(1)).toEqual([['return', '-280.00'], ['money_back', '280.00'], ['return_undone', '280.00'], ['money_back_undone', '-280.00']]);
    expect(await cash()).toEqual([['supplier_back', '280.00'], ['supplier_back_undone', '-280.00']]);
    expect(await q("select distinct note from supplier_entry where kind in ('return_undone', 'money_back_undone')")).toEqual([{ note: 'It came by UPI' }]);

    ok(await act(out.return, 'given-up', { settle: 'money', money: back('300') }));
    const again = ok(await act(out.return, 'undo', { reason: 'Again' }));
    expect(again.return.moneyBack).toEqual([]);
    // Only the money not yet taken back went out again.
    expect((await cash()).slice(2)).toEqual([['supplier_back', '300.00'], ['supplier_back_undone', '-300.00']]);
    expect(await owed()).toBe('1000.00');
    expect(refused(await act(out.return, 'undo', { reason: 'x' }), 'VALIDATION').message).toBe("Some of the replacement has arrived, so this return can't be undone.");
  });

  it('lists what is still to come of other branches only to who sees what is owed', async () => {
    const a = await rice();
    const p = await buy([line(a, '2', '100')]);
    await giveBack(p, '1', { settle: 'replacement' });
    const [far] = await q("insert into branch (shop_id, name, code) values ($1, 'Far', 'FR') returning id", [k.shop.shopId]);
    const seen = async (userId: string, perms: string[], branchIds: string[]) => {
      await seedStaff(k.shop.shopId, { userId, branchIds, perms: perms as never });
      return ok(await (await loginAs(app, 'acme', userId)).get(`/suppliers/${supplierId}`)).toCome;
    };
    expect(await seen('far', ['suppliers.view'], [far!.id as string])).toBeUndefined();
    expect(await seen('near', ['suppliers.view'], [k.shop.branchId])).toMatchObject([{ opens: true }]);
    expect(await seen('books', ['suppliers.view', 'suppliers.financial'], [far!.id as string])).toMatchObject([{ opens: false }]);
  });

  it('warns when undoing the money that came back leaves the drawer below zero', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    ok(await k.owner.post('/cashbook/counts', { requestKey: randomUUID(), openedAt: new Date().toISOString(), counted: '0', note: '' }, k.at()), 201);
    const money = back('100', { lastCountAt: ok(await k.owner.get('/cashbook/here', k.at())).lastCountAt });
    const out = await giveBack(p, '1', { settle: 'money', money });
    // The 100 is paid out again, so the drawer is empty.
    ok(await k.owner.post(`/suppliers/${supplierId}/payments`, { requestKey: randomUUID(), amount: '100', ...money }, k.at()), 201);
    expect(ok(await act(out.return, 'undo', { reason: 'x' })).belowZero).toBe(true);
  });
});


describe('a return in the purchase, and in the logs', () => {
  it('shows what was given and why it was undone; a replacement is in the stock history; a typed reason is not in the activity log', async () => {
    const a = await rice();
    const p = await buy([line(a, '10', '100')]);
    const off = await giveBack(p, '2', { valueOff: '30' });
    expect(off.purchase.returns[0]).toMatchObject({ value: '200.00', less: '170.00', undoneReason: '' });
    const undone = ok(await act(off.return, 'undo', { reason: 'Twice' }));
    expect(undone.purchase.returns[0]).toMatchObject({ undone: true, undoneReason: 'Twice' });
    const clerk = await k.staff('clerk', ['suppliers.view']);
    const theirs = ok(await clerk.get(`/purchases/${p.id}`)).returns[0];
    expect(theirs.undoneReason).toBe('Twice');
    expect(theirs.less).toBeUndefined();

    const swap = await giveBack(p, '4', { settle: 'replacement' });
    ok(await act(swap.return, 'arrived', { lines: [{ lineNo: 1, qty: '1' }] }));
    const [last] = await q('select type, qty::float as qty, notes from stock_movement order by created_at desc limit 1');
    expect(last).toEqual({ type: 'in', qty: 1, notes: `Replacement ${swap.return.number}` });
    ok(await act(swap.return, 'given-up', { settle: 'less' }));
    ok(await act(swap.return, 'undo', { reason: 'Paid 500 by mistake' }));
    expect(await q("select 1 from activity_log where notes like '%by mistake%'")).toEqual([]);
  });
});
