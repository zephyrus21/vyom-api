// Cancelling a bill gives back stock and money, so every figure here is worked out by hand.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Kit } from './bill-kit.ts';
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

const preview = async (billId: string, c = k.owner, branch = k.shop.branchId) => ok(await c.get(`/bills/${billId}/cancel`, k.at(branch)));
const send = (billId: string, body: Body, c: Client = k.owner, branch = k.shop.branchId) =>
  c.post(`/bills/${billId}/cancel`, { requestKey: randomUUID(), reason: 'Wrong item', money: 'give_back', method: 'cash', ...body }, k.at(branch));
// As the form does it: look, then cancel with the figure that was shown.
const cancel = async (billId: string, body: Body = {}) => ok(await send(billId, { seenGiveBack: (await preview(billId)).giveBack, ...body }));
const entries = async (customerId: string) =>
  (await q('select type, amount::float as amount, bill_id, method from customer_entry where customer_id = $1 order by created_at', [customerId])) as Body[];
const sum = async (customerId: string) => (await entries(customerId)).reduce((s, e) => s + e.amount, 0);
const udhaarBill = async (amount: string, o: Body = {}) => k.make([k.line(await k.item(`U${amount}-${randomUUID().slice(0, 6)}`, { price: amount }), o)], { pay: { udhaar: amount }, customer: k.person() });
const cashBill = async (amount: string) => k.make([k.line(await k.item(`C${amount}-${randomUUID().slice(0, 6)}`, { price: amount }))], { customer: k.person() });
const custId = (bill: Body) => bill.customer.id as string;

describe('stock history names the bill', () => {
  it("gives a sale and its cancel the bill's number in the product's history, and none to the opening stock", async () => {
    const a = await k.item('Alpha', { price: '100' });
    const bill = await k.make([k.line(a)], { customer: k.person() });
    await cancel(bill.id);
    const log = ok(await k.owner.get(`/products/${a.product}/history`, k.at(k.shop.branchId))).items;
    expect(log.map((m: Body) => [m.type, m.billNumber])).toEqual([
      ['sale_cancel', bill.number],
      ['sale', bill.number],
      ['opening', null],
    ]);
  });
});

describe('money: the four examples of the design', () => {
  it('gives back a cash bill and leaves the udhaar of the other owed', async () => {
    const a = await udhaarBill('300');
    const b = await cashBill('500');
    expect(await preview(b.id)).toMatchObject({
      paid: '500.00', udhaar: '0.00', overpaid: '0.00', giveBack: '500.00', reversedWriteOff: '0.00',
      account: 'live', balance: '300.00', balanceIfGiven: '300.00', balanceIfKept: '-200.00',
    });
    const done = await cancel(b.id);
    expect(done.cancelled).toMatchObject({ byName: 'Owner', reason: 'Wrong item', returnedMethod: 'cash', returnedAmount: '500.00' });
    expect(await k.balanceOf(custId(a))).toBe('300.00');
    expect((await entries(custId(a))).map((e) => [e.type, e.amount])).toEqual([['bill', 300]]);
  });

  it('keeps it as credit, which lowers what is owed and more', async () => {
    const a = await udhaarBill('300');
    const b = await cashBill('500');
    const done = await cancel(b.id, { money: 'keep', method: undefined });
    expect(done.cancelled).toMatchObject({ returnedMethod: null, returnedAmount: '0.00' });
    expect(await k.balanceOf(custId(a))).toBe('-200.00');
    expect((await entries(custId(a))).map((e) => [e.type, e.amount, e.bill_id])).toEqual([['bill', 300, a.id], ['credit_kept', -500, b.id]]);
  });

  it.each([
    ['give_back', '200.00', '0.00', [['bill_cancel', -600], ['refund', 200]]],
    ['keep', '0.00', '-200.00', [['bill_cancel', -600]]],
  ] as const)('covers the other bill with what was paid, and the rest: %s', async (money, returned, balance, added) => {
    const a = await udhaarBill('600');
    await k.pay(custId(a), '500');
    const b = await udhaarBill('300');
    expect(await preview(a.id)).toMatchObject({ udhaar: '600.00', paid: '0.00', overpaid: '200.00', giveBack: '200.00', balanceIfGiven: '0.00', balanceIfKept: '-200.00' });
    const done = await cancel(a.id, { money, ...(money === 'keep' ? { method: undefined } : { method: 'upi' }) });
    expect(done.cancelled.returnedAmount).toBe(returned);
    expect(done.cancelled.returnedMethod).toBe(money === 'keep' ? null : 'upi');
    expect(await k.balanceOf(custId(a))).toBe(balance);
    const written = (await entries(custId(a))).slice(3);
    expect(written.map((e) => [e.type, e.amount])).toEqual(added);
    expect(written.every((e) => e.bill_id === a.id)).toBe(true);
    expect(written.find((e) => e.type === 'refund')?.method).toBe(money === 'give_back' ? 'upi' : undefined);
    expect(b.id).not.toBe(a.id);
  });

  it.each([
    ['give_back', '300.00', '0.00'],
    ['keep', '0.00', '-300.00'],
  ] as const)('gives back or keeps all of a bill on udhaar that was paid in full: %s', async (money, returned, balance) => {
    const a = await udhaarBill('300');
    await k.pay(custId(a), '300');
    expect(await preview(a.id)).toMatchObject({ udhaar: '300.00', paid: '0.00', overpaid: '300.00', giveBack: '300.00', balance: '0.00' });
    const done = await cancel(a.id, { money, ...(money === 'keep' ? { method: undefined } : {}) });
    expect(done.cancelled.returnedAmount).toBe(returned);
    expect(await k.balanceOf(custId(a))).toBe(balance);
  });

  it('takes a write-off back with its bill, so that it does not forgive the other', async () => {
    const a = await udhaarBill('100');
    await udhaarBill('100');
    ok(await k.account(custId(a), 'write-offs', { amount: '100', reason: 'Old' }));
    expect(await preview(a.id)).toMatchObject({ reversedWriteOff: '100.00', giveBack: '0.00', balance: '100.00', balanceIfGiven: '100.00', balanceIfKept: '100.00' });
    // Nothing is handed over, so no method is asked for, and one that is sent is not stored.
    expect((await cancel(a.id, { method: 'upi' })).cancelled).toMatchObject({ returnedMethod: null, returnedAmount: '0.00' });
    expect(await k.balanceOf(custId(a))).toBe('100.00');
    const written = (await entries(custId(a))).slice(3);
    expect(written.map((e) => [e.type, e.amount, e.bill_id])).toEqual([['reversal', 100, a.id], ['bill_cancel', -100, a.id]]);
  });

  it('hands used credit and cash back together, never more than was paid', async () => {
    const first = await cashBill('200');
    await cancel(first.id, { money: 'keep', method: undefined });
    const b = await k.make([k.line(await k.item('Mixed', { price: '500' }))], {
      pay: { cash: '100', upi: '50', card: '30', credit: '200', udhaar: '120' }, customer: k.person(),
    });
    // 100 + 50 + 30 + 200 credit paid at the counter; 120 was udhaar.
    expect(await preview(b.id)).toMatchObject({ paid: '380.00', udhaar: '120.00', overpaid: '0.00', giveBack: '380.00', balance: '120.00', balanceIfGiven: '0.00', balanceIfKept: '-380.00' });
    const done = await cancel(b.id);
    expect(done.cancelled.returnedAmount).toBe('380.00');
    expect(await k.balanceOf(custId(b))).toBe('0.00');
    expect((await entries(custId(b))).slice(-3).map((e) => [e.type, e.amount])).toEqual([['bill_cancel', -120], ['credit_kept', -200], ['refund', 200]]);
  });

  it('gives back only what was paid on a bill that was let go a little', async () => {
    const i = await k.item('Rope', { price: '100' });
    const b = await k.make([k.line(i)], { pay: { cash: '98' }, letGo: { note: '' } });
    expect(await preview(b.id)).toMatchObject({ total: '100.00', paid: '98.00', giveBack: '98.00', account: null, balance: null, balanceIfGiven: null, balanceIfKept: null });
    expect((await cancel(b.id)).cancelled.returnedAmount).toBe('98.00');
  });
});

describe('who the money can go to', () => {
  it('only gives back on a bill without an account, and asks how', async () => {
    const i = await k.item('Rope');
    for (const customer of [null, { name: 'Ravi' }]) {
      const b = await k.make([k.line(i)], { customer });
      expect((await preview(b.id)).account).toBeNull();
      expect(refused(await send(b.id, { money: 'keep', seenGiveBack: '100' }), 'VALIDATION').message).toContain('no customer account');
      expect(refused(await send(b.id, { method: undefined, seenGiveBack: '100' }), 'VALIDATION').message).toContain('cash, UPI or card');
      expect((await cancel(b.id, { method: 'card' })).cancelled).toMatchObject({ returnedMethod: 'card', returnedAmount: '100.00' });
    }
    expect(await q('select 1 from customer_entry')).toHaveLength(0);
  });

  it('only gives back for a deleted customer, and keeps their history adding up to zero', async () => {
    const a = await udhaarBill('300');
    const id = custId(a);
    await k.pay(id, '300');
    const b = await k.make([k.line(await k.item('Paid', { price: '80' }))], { customer: k.person() });
    ok(await k.owner.del(`/customers/${id}`), 204);
    for (const bill of [b, a]) {
      expect(await preview(bill.id)).toMatchObject({ account: 'deleted', balance: null, balanceIfGiven: null, balanceIfKept: null });
      expect(refused(await send(bill.id, { money: 'keep', seenGiveBack: (await preview(bill.id)).giveBack }), 'VALIDATION').message).toContain('deleted');
    }
    expect((await cancel(b.id)).cancelled.returnedAmount).toBe('80.00');
    expect((await cancel(a.id)).cancelled.returnedAmount).toBe('300.00');
    expect((await entries(id)).slice(2).map((e) => [e.type, e.amount, e.bill_id])).toEqual([['bill_cancel', -300, a.id], ['refund', 300, a.id]]);
    expect(await sum(id)).toBe(0);
    expect((await q('select archived_at is not null as gone, name, phone from customer where id = $1', [id]))[0]).toEqual({ gone: true, name: '', phone: '' });
  });
});

describe('what the form saw', () => {
  it('refuses with the new figures when a payment arrived in between', async () => {
    const a = await udhaarBill('600');
    const seen = (await preview(a.id)).giveBack;
    expect(seen).toBe('0.00');
    await k.pay(custId(a), '250');
    const error = refused(await send(a.id, { seenGiveBack: seen }), 'CANCEL_CHANGED');
    expect(error.details).toMatchObject({ giveBack: '250.00', balanceIfGiven: '0.00', balanceIfKept: '-250.00' });
    expect((await q('select cancelled_at from bill'))[0]!.cancelled_at).toBeNull();
    expect(await q("select 1 from stock_movement where type = 'sale_cancel'")).toHaveLength(0);
    expect((await entries(custId(a))).map((e) => e.type)).toEqual(['bill', 'payment']);
    expect((await cancel(a.id)).cancelled.returnedAmount).toBe('250.00');
  });

  it('waits for the customer and reads the account only then', async () => {
    const a = await udhaarBill('600');
    const held = await holdTransaction([
      ['select 1 from customer where id = $1 for update', [custId(a)]],
      ["insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, method, receipt_no, actor_name) values ($1, $2, $3, 'payment', -250, current_date, 'cash', 'X', 'Owner')", [k.shop.shopId, custId(a), k.shop.branchId]],
    ]);
    const reply = send(a.id, { seenGiveBack: '0' });
    await untilBlocked(1);
    await held.commit();
    expect(refused(await reply, 'CANCEL_CHANGED').details.giveBack).toBe('250.00');
  });
});

describe('stock', () => {
  const stockOf = async (variant: string) => ({
    batches: (await q('select expiry_date::text as date, qty::float as packs, loose_qty::float as loose from stock_batch where variant_id = $1 order by expiry_date nulls last', [variant])) as Body[],
    short: (await q('select short_qty::float as packs, short_loose::float as loose from stock where variant_id = $1', [variant]))[0],
  });

  it('goes back to the dates it came from, and what was sold short lowers the shortage first', async () => {
    const day = (n: number) => new Date(Date.parse(`${todayIn('Asia/Kolkata')}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const i = await k.item('Curd', { price: '10', tracksExpiry: true, stock: '2', variant: { openingExpiry: day(3) } });
    ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: i.variant, qty: '3', inPieces: false, expiryDate: day(9), source: '', notes: '' }, k.at()));
    const b = await k.make([k.line(i, { qty: '7' })]);
    expect(await stockOf(i.variant)).toEqual({ batches: [], short: { packs: 2, loose: 0 } });
    await cancel(b.id);
    expect(await stockOf(i.variant)).toEqual({
      batches: [{ date: day(3), packs: 2, loose: 0 }, { date: day(9), packs: 3, loose: 0 }],
      short: { packs: 0, loose: 0 },
    });
    const [moved] = await q("select qty::float as qty, bill_number, branch_id from stock_movement where type = 'sale_cancel'");
    expect(moved).toEqual({ qty: 7, bill_number: b.number, branch_id: k.shop.branchId });
  });

  it('puts the part whose shortage was settled meanwhile into stock without a date', async () => {
    const i = await k.item('Glue', { price: '10', stock: '' });
    const b = await k.make([k.line(i, { qty: '5' })]);
    ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: i.variant, qty: '3', inPieces: false, expiryDate: null, source: '', notes: '' }, k.at()));
    expect((await stockOf(i.variant)).short).toEqual({ packs: 2, loose: 0 });
    await cancel(b.id);
    expect(await stockOf(i.variant)).toEqual({ batches: [{ date: null, packs: 3, loose: 0 }], short: { packs: 0, loose: 0 } });
  });

  it('gives pieces back as loose pieces, and two lines of one product both', async () => {
    const i = await k.item('Screw', { price: '100', unitId: k.box, packSize: '10', pieceUnitId: k.pcs, stock: '2' });
    const b = await k.make([k.line(i, { qty: '10', inPieces: true, seen: { price: '10', gstRate: '0' } }), k.line(i)]);
    expect((await preview(b.id)).lines).toEqual([
      { name: 'Screw', unitName: 'pcs', inPieces: true, qty: '10', counted: true, problem: null },
      { name: 'Screw', unitName: 'box', inPieces: false, qty: '1', counted: true, problem: null },
    ]);
    expect((await cancel(b.id)).notReturned).toEqual([]);
    expect((await stockOf(i.variant)).batches).toEqual([{ date: null, packs: 1, loose: 10 }]);
  });

  it('puts nothing back for a product deleted or changed since, and names each', async () => {
    const tin = await q("insert into unit (shop_id, name, allows_decimals, sort_order) values ($1, 'tin', false, 90) returning id", [k.shop.shopId]);
    const pieces = { unitId: k.box, packSize: '10', pieceUnitId: k.pcs };
    const names = ['Gone', 'Unit', 'Piece', 'Pack', 'Uncounted', 'Service', 'Kept'];
    const items = [];
    for (const name of names) {
      items.push(await k.item(name, name === 'Piece' || name === 'Pack' ? pieces : name === 'Service' ? { countsStock: false } : {}));
    }
    const b = await k.make(items.map((i) => k.line(i)));
    const [gone, unit, piece, pack, uncounted] = items;
    await q('update variant set archived_at = now() where id = $1', [gone!.variant]);
    await q('update product set unit_id = $2 where id = $1', [unit!.product, tin[0]!.id]);
    await q('update product set piece_unit_id = $2 where id = $1', [piece!.product, tin[0]!.id]);
    await q('update product set pack_size = 12 where id = $1', [pack!.product]);
    await q('update product set counts_stock = false where id = $1', [uncounted!.product]);
    const before = await q('select variant_id, qty from stock_batch order by variant_id');

    const lines = (await preview(b.id)).lines as Body[];
    expect(lines.map((l) => [l.name, l.counted, l.problem])).toEqual([
      ['Gone', true, 'This product or option was deleted.'],
      ['Unit', true, 'Its unit was changed.'],
      ['Piece', true, 'The unit of its pieces was changed.'],
      ['Pack', true, 'Its pack size was changed.'],
      ['Uncounted', true, 'Its stock is no longer counted.'],
      ['Service', false, null],
      ['Kept', true, null],
    ]);
    const key = randomUUID();
    const done = await cancel(b.id, { requestKey: key });
    const named = [
      [0, 'Gone'], [1, 'Unit'], [2, 'Piece'], [3, 'Pack'], [4, 'Uncounted'],
    ].map(([line, name]) => ({ line, name, problem: lines[line as number]!.problem }));
    expect(done.notReturned).toEqual(named);
    const after = await q('select variant_id, qty from stock_batch order by variant_id');
    const changed = after.filter((a) => !before.some((x) => x.variant_id === a.variant_id && x.qty === a.qty));
    expect(changed.map((c) => c.variant_id)).toEqual([items[6]!.variant]);
    expect(await q("select variant_id from stock_movement where type = 'sale_cancel'")).toEqual([{ variant_id: items[6]!.variant }]);
    // A repeated request names the same lines, even if the product has been put back since.
    await q('update product set pack_size = 10 where id = $1', [pack!.product]);
    expect((await cancel_again(b.id, key)).notReturned).toEqual(named);
  });
  const cancel_again = async (billId: string, requestKey: string) => ok(await send(billId, { requestKey, seenGiveBack: '0' }));
});

describe('once, and only by those who may', () => {
  it('cancels once when two arrive at once', async () => {
    const i = await k.item('Rope');
    const b = await k.make([k.line(i)]);
    const held = await holdTransaction([['select 1 from stock where variant_id = $1 for update', [i.variant]]]);
    const replies = [send(b.id, { seenGiveBack: '100' }), send(b.id, { seenGiveBack: '100' })];
    await untilBlocked(2);
    await held.commit();
    const done = await Promise.all(replies);
    expect(done.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(refused(done.find((r) => r.statusCode === 409)!, 'ALREADY_CANCELLED').message).toContain('Reload');
    expect((await q('select sum(qty)::float as n from stock_batch'))[0]!.n).toBe(10);
    refused(await k.owner.get(`/bills/${b.id}/cancel`, k.at()), 'ALREADY_CANCELLED');
  });

  it('answers a repeated key with the same bill and changes nothing again', async () => {
    const a = await udhaarBill('300');
    await k.pay(custId(a), '100');
    const body = { requestKey: randomUUID(), seenGiveBack: '100' };
    const first = ok(await send(a.id, body));
    expect(ok(await send(a.id, body))).toEqual(first);
    expect(await q("select 1 from customer_entry where type = 'bill_cancel'")).toHaveLength(1);
    expect(await q("select 1 from stock_movement where type = 'sale_cancel'")).toHaveLength(1);
    expect(await q("select 1 from activity_log where type = 'bill'")).toHaveLength(1);
    // The key belongs to that bill.
    const other = await udhaarBill('50');
    refused(await send(other.id, { ...body, seenGiveBack: '0' }), 'VALIDATION');
    const stored = JSON.stringify(await q('select response from request_key'));
    expect(stored).not.toMatch(/Asha|9876543210/);
  });

  it('writes the cancel to the activity log without a name or phone number', async () => {
    const b = await cashBill('500');
    await cancel(b.id, { reason: 'Asha changed her mind' });
    const [log] = await q("select branch_id, actor, notes from activity_log where type = 'bill'");
    expect(log).toMatchObject({ branch_id: k.shop.branchId, actor: k.shop.ownerId });
    expect(log!.notes).toBe(`Cancelled bill ${b.number} of 500.00. Gave back 500.00 in cash.`);
    const c = await cashBill('70');
    await cancel(c.id, { money: 'keep', method: undefined });
    expect((await q("select notes from activity_log where type = 'bill' order by created_at"))[1]!.notes).toBe(`Cancelled bill ${c.number} of 70.00.`);
  });

  it('needs bill.cancel and a reason', async () => {
    const b = await k.make([k.line(await k.item('Rope'))]);
    const clerk = await k.staff('clerk', ['bill.create', 'bill.history']);
    refused(await clerk.get(`/bills/${b.id}/cancel`, k.at()), 'FORBIDDEN');
    refused(await send(b.id, { seenGiveBack: '100' }, clerk), 'FORBIDDEN');
    for (const reason of ['', '  ', 'x'.repeat(201)]) refused(await send(b.id, { reason, seenGiveBack: '100' }), 'VALIDATION');
    const boss = await k.staff('boss', ['bill.cancel']);
    expect((await preview(b.id, boss)).giveBack).toBe('100.00');
    expect(ok(await send(b.id, { seenGiveBack: '100' }, boss)).cancelled.byName).toBe('boss');
  });

  it("cancels only in the bill's own branch", async () => {
    const b = await k.make([k.line(await k.item('Rope'))]);
    const se = await k.secondBranch();
    const other = await k.staff('other', ['bill.cancel'], [se]);
    for (const r of [await other.get(`/bills/${b.id}/cancel`, k.at(se)), await send(b.id, { seenGiveBack: '100' }, other, se)]) {
      expect(refused(r, 'NOT_FOUND').message).toBe("We couldn't find that. It may have been removed.");
    }
    // Someone of both branches is told what to do.
    for (const r of [await k.owner.get(`/bills/${b.id}/cancel`, k.at(se)), await send(b.id, { seenGiveBack: '100' }, k.owner, se)]) {
      expect(refused(r, 'NOT_FOUND').message).toContain('Switch to that branch');
    }
    refused(await send(randomUUID(), { seenGiveBack: '100' }), 'NOT_FOUND');
    refused(await send('nonsense', { seenGiveBack: '100' }), 'NOT_FOUND');
    expect((await q('select cancelled_at from bill'))[0]!.cancelled_at).toBeNull();
  });

  it('leaves a closed branch to the owner', async () => {
    const b = await k.make([k.line(await k.item('Rope'))]);
    const boss = await k.staff('boss', ['bill.cancel']);
    await q('update branch set is_open = false where id = $1', [k.shop.branchId]);
    for (const r of [await boss.get(`/bills/${b.id}/cancel`, k.at()), await send(b.id, { seenGiveBack: '100' }, boss)]) {
      expect(refused(r, 'BRANCH_CLOSED').message).toBe('This branch is closed. Ask the owner to cancel the bill, or to open the branch.');
    }
    expect((await cancel(b.id)).cancelled).not.toBeNull();
  });

  it("says when the bill is from an earlier month, by the shop's date", async () => {
    const b = await k.make([k.line(await k.item('Rope'))]);
    expect((await preview(b.id)).earlierMonth).toBe(false);
    const first = `${todayIn('Asia/Kolkata').slice(0, 7)}-01`;
    await q('update bill set bill_date = $1', [first]);
    expect((await preview(b.id)).earlierMonth).toBe(false);
    await q("update bill set bill_date = $1::date - 1", [first]);
    expect((await preview(b.id)).earlierMonth).toBe(true);
    await q("update bill set bill_date = $1::date - 800", [first]);
    expect((await cancel(b.id)).cancelled).not.toBeNull();
  });
});
