// Taking a return: money, rules, stock and two counters at once. Every figure here is worked out by hand.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { returnFigures, settle } from '../src/shared/returns.ts';
import { financialYearStart, todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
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

type Back = [lineNo: number, qty: string, sellable?: boolean];

const state = async (billId: string, c = k.owner, branch = k.shop.branchId) => ok(await c.get(`/bills/${billId}/return`, k.at(branch)));

// The figures the form would show, from the state it was given and the shared arithmetic.
function seenOf(s: Body, back: Back[]) {
  const m = parseMoney;
  const lines = s.lines.map((l: Body) => ({
    qty: parseQty(l.sold),
    back: parseQty(l.back),
    out: Object.fromEntries(Object.entries(l.figures).map(([key, v]) => [key, m(v as string)])),
  }));
  const sold = { lines, total: m(s.total), short: m(s.short), rounded: s.rounded, goodsBack: m(s.goodsBack), valueBack: m(s.valueBack) };
  const { value } = returnFigures(sold as never, back.map(([no, qty]) => ({ index: no - 1, qty: parseQty(qty) })));
  const at = s.standing;
  const got = settle(value, { open: m(at.open), accountPaid: m(at.accountPaid), counterPaid: m(at.counterPaid), otherOpen: m(at.otherOpen) }, 0n);
  return { value: formatMoney(value), lowered: formatMoney(got.lowered), give: formatMoney(got.give), returns: s.returns.length };
}

const bodyFor = (seen: Body, back: Back[], o: Body = {}): Body => ({
  requestKey: randomUUID(),
  lines: back.map(([lineNo, qty, sellable = true]) => ({ lineNo, qty, sellable })),
  reason: '',
  give: parseMoney(seen.give) > 0n ? 'money' : null,
  method: 'cash',
  outsideRules: false,
  seen,
  ...o,
});
const send = (billId: string, body: Body, c: Client = k.owner, branch = k.shop.branchId) => c.post(`/bills/${billId}/returns`, body, k.at(branch));
// As the form does it: look, then send what was shown.
const prepare = async (billId: string, back: Back[], o: Body = {}, c = k.owner, branch = k.shop.branchId) =>
  bodyFor(seenOf(await state(billId, c, branch), back), back, o);
const attempt = async (billId: string, back: Back[], o: Body = {}, c = k.owner) => send(billId, await prepare(billId, back, o, c), c);
const take = async (billId: string, back: Back[], o: Body = {}, c = k.owner) => ok(await attempt(billId, back, o, c), 201);

const items = async (...prices: string[]) => {
  const out: Item[] = [];
  for (const price of prices) out.push(await k.item(`P${price}-${randomUUID().slice(0, 6)}`, { price }));
  return out;
};
// A bill of one of each price. `pay` as in the kit.
const billOf = async (prices: string[], o: Body = {}) => k.make((await items(...prices)).map((i) => k.line(i)), o);
const onUdhaar = (amount: string) => ({ pay: { udhaar: amount }, customer: k.person() });
const customerIdOf = async (phone: string) => (await q('select id from customer where phone = $1', [phone]))[0]?.id as string | undefined;
const entries = async (customerId: string) =>
  (await q('select type, amount::text as amount, method, bill_id, return_id from customer_entry where customer_id = $1 order by created_at, id', [customerId])) as Body[];
const sum = async (customerId: string) => (await entries(customerId)).reduce((s, e) => s + Number(e.amount), 0);
const settings = (set: string) => q(`update shop_settings set ${set} where shop_id = $1`, [k.shop.shopId]);
const returns = () => q('select * from bill_return order by created_at, id');
const counters = () => q("select series, next_no from bill_counter where series like 'return%' order by series");
const daysAgo = (n: number, zone = 'Asia/Kolkata') => new Date(Date.parse(todayIn(zone)) - n * 86_400_000).toISOString().slice(0, 10);
const dated = (billId: string, date: string) => q('update bill set bill_date = $2 where id = $1', [billId, date]);
const person = { phone: '9123456780', name: 'Ravi' };

describe("money: what an item is worth", () => {
  it('gives 3 for 100.00 back one at a time as 33.33, 33.34, 33.33', async () => {
    await settings('round_bills = false');
    const a = await k.item('Alpha', { price: '40' });
    const bill = await k.make([k.line(a, { qty: '3', discount: { kind: 'amount', value: '20' } })], {
      pay: { cash: '100' }, seenTotal: '100', seen: { pricesIncludeGst: true, roundBills: false },
    });
    const got = [];
    for (let i = 0; i < 3; i++) got.push((await take(bill.id, [[1, '1']])).value);
    expect(got).toEqual(['33.33', '33.34', '33.33']);
    expect((await state(bill.id)).lines[0]).toMatchObject({ sold: '3', back: '3', left: '0' });
  });

  it('gives 270 for the 300 item of a bill with 10% off', async () => {
    const bill = await billOf(['500', '300'], { discount: { kind: 'percent', value: '10' }, pay: { cash: '720' }, seenTotal: '720' });
    expect((await take(bill.id, [[2, '1']])).value).toBe('270.00');
  });

  it('gives 50 then 45 where 5 was let go', async () => {
    const bill = await billOf(['50', '50'], { pay: { cash: '95' }, letGo: { note: '' } });
    expect((await take(bill.id, [[1, '1']])).value).toBe('50.00');
    const last = await take(bill.id, [[2, '1']]);
    expect([last.value, last.given, last.lost, last.everything]).toEqual(['45.00', '45.00', '0.00', true]);
  });
});

describe('money: where the value goes', () => {
  const written = async (billId: string) => {
    const id = billId;
    return (await q('select lowered::text, given::text, given_method, kept::text, covered::text, lost::text from bill_return where bill_id = $1', [id]))[0];
  };

  it('gives a cash bill back as money, without an account', async () => {
    const bill = await billOf(['200', '300']);
    const slip = await take(bill.id, [[1, '1']], { method: 'upi' });
    expect(slip).toMatchObject({ value: '200.00', lowered: '0.00', given: '200.00', givenMethod: 'upi', kept: '0.00', customer: null, balanceAfter: null });
  });

  it('only lowers udhaar that was never paid', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    const slip = await take(bill.id, [[1, '1']], { give: 'money' });
    expect(slip).toMatchObject({ lowered: '200.00', given: '0.00', givenMethod: null, balanceAfter: '300.00' });
    expect(await k.balanceOf(bill.customer.id)).toBe('300.00');
    expect((await entries(bill.customer.id)).map((e) => [e.type, e.amount, e.bill_id, e.return_id])).toEqual([
      ['bill', '500.00', bill.id, null],
      ['return', '-200.00', bill.id, slip.id],
    ]);
  });

  it('lowers what is open, then gives what had been paid', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    await k.pay(bill.customer.id, '400');
    const slip = await take(bill.id, [[1, '1']]);
    expect(slip).toMatchObject({ lowered: '100.00', given: '100.00', givenMethod: 'cash', balanceAfter: '0.00' });
    expect((await entries(bill.customer.id)).slice(2).map((e) => [e.type, e.amount, e.method])).toEqual([
      ['return', '-200.00', null],
      ['refund', '100.00', 'cash'],
    ]);
  });

  const writtenOffBill = async () => {
    const bill = await billOf(['100', '400'], onUdhaar('500'));
    await k.pay(bill.customer.id, '400');
    ok(await k.account(bill.customer.id, 'write-offs', { amount: '100', reason: 'Old' }));
    return bill;
  };

  it('gives 100 for a 100 item of a bill partly written off', async () => {
    const bill = await writtenOffBill();
    expect(await take(bill.id, [[1, '1']])).toMatchObject({ value: '100.00', given: '100.00', lost: '0.00' });
    expect(await k.balanceOf(bill.customer.id)).toBe('0.00');
  });

  it('gives only the 400 that was paid when all of it comes back', async () => {
    const bill = await writtenOffBill();
    expect(await take(bill.id, [[1, '1'], [2, '1']])).toMatchObject({ value: '500.00', given: '400.00', lost: '100.00', lowered: '0.00' });
    expect(await k.balanceOf(bill.customer.id)).toBe('0.00');
    expect(await written(bill.id)).toMatchObject({ lost: '100.00' });
  });

  it('pays the other open bills first, and hands out what is left', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    await k.pay(bill.customer.id, '500');
    await billOf(['150'], onUdhaar('150'));
    const slip = await take(bill.id, [[1, '1']]);
    expect(slip).toMatchObject({ covered: '150.00', given: '50.00', balanceAfter: '0.00' });
  });

  it('keeps as credit what a live customer does not take, and it lowers what they owe', async () => {
    const bill = await billOf(['200', '300'], { customer: k.person() });
    const slip = await take(bill.id, [[1, '1']], { give: 'credit' });
    expect(slip).toMatchObject({ given: '0.00', givenMethod: null, kept: '200.00', balanceAfter: '-200.00' });
    expect(await k.balanceOf(bill.customer.id)).toBe('-200.00');
  });

  it("keeps a walk-in's money under a number typed on the spot, and leaves the bill as it was", async () => {
    const bill = await billOf(['200', '300']);
    const slip = await take(bill.id, [[1, '1']], { give: 'credit', customer: person });
    const id = (await customerIdOf(person.phone))!;
    expect(slip).toMatchObject({ kept: '200.00', balanceAfter: '-200.00', customer: null, keptBy: { name: 'Ravi', phone: person.phone } });
    expect(await k.balanceOf(id)).toBe('-200.00');
    expect((await entries(id)).map((e) => [e.type, e.amount, e.bill_id])).toEqual([['credit_kept', '-200.00', bill.id]]);
    expect(ok(await k.owner.get(`/bills/${bill.id}`, k.at())).customer).toBeNull();
    // The second return of the same bill: the first one's money is not there to give again.
    expect(await take(bill.id, [[2, '1']])).toMatchObject({ value: '300.00', given: '300.00' });
  });

  it('asks for a number before keeping credit for a walk-in', async () => {
    const bill = await billOf(['200']);
    expect(refused(await attempt(bill.id, [[1, '1']], { give: 'credit' }), 'VALIDATION').message).toContain('phone number');
    expect(await returns()).toEqual([]);
  });

  it('asks how the money is given, and in which way of payment', async () => {
    const bill = await billOf(['200'], { customer: k.person() });
    refused(await attempt(bill.id, [[1, '1']], { give: null }), 'VALIDATION');
    refused(await attempt(bill.id, [[1, '1']], { give: 'money', method: undefined }), 'VALIDATION');
  });

  it('does not give the money paid at the counter a second time', async () => {
    const bill = await billOf(['200', '300'], { pay: { cash: '100', udhaar: '400' }, customer: k.person() });
    ok(await k.account(bill.customer.id, 'write-offs', { amount: '400', reason: 'Old' }));
    expect(await take(bill.id, [[1, '1']])).toMatchObject({ given: '100.00', lost: '100.00' });
    expect(await take(bill.id, [[2, '1']])).toMatchObject({ given: '0.00', lost: '300.00' });
  });

  const deleted = async (o: Body, paid?: string) => {
    const bill = await billOf(['200', '300'], { customer: k.person(), ...o });
    if (paid) await k.pay(bill.customer.id, paid);
    expect((await k.owner.del(`/customers/${bill.customer.id}`)).statusCode).toBe(204);
    return bill;
  };

  it('gives a deleted customer their money, and keeps credit only under a number typed now', async () => {
    const bill = await deleted({});
    expect((await state(bill.id)).account).toBe('deleted');
    refused(await attempt(bill.id, [[1, '1']], { give: 'credit' }), 'VALIDATION');
    expect(await take(bill.id, [[1, '1']], { give: 'credit', customer: person })).toMatchObject({ kept: '200.00', balanceAfter: '-200.00' });
    expect(await k.balanceOf((await customerIdOf(person.phone))!)).toBe('-200.00');
    expect(await sum(bill.customer.id)).toBe(0);
    expect(await take(bill.id, [[2, '1']])).toMatchObject({ given: '300.00', balanceAfter: null });
  });

  it("gives back what a deleted customer had paid on udhaar, and leaves the old account even", async () => {
    const bill = await deleted({ pay: { udhaar: '500' } }, '500');
    expect(await take(bill.id, [[1, '1']])).toMatchObject({ given: '200.00', balanceAfter: null });
    expect(await sum(bill.customer.id)).toBe(0);
  });

  it("moves a deleted customer's money to the number typed: once, and neither account left wrong", async () => {
    const bill = await deleted({ pay: { cash: '300', udhaar: '200' } }, '200');
    const slip = await take(bill.id, [[1, '1'], [2, '1']], { give: 'credit', customer: person });
    expect(slip).toMatchObject({ value: '500.00', kept: '500.00' });
    const id = (await customerIdOf(person.phone))!;
    expect(await k.balanceOf(id)).toBe('-500.00');
    expect(await sum(bill.customer.id)).toBe(0);
    expect((await entries(bill.customer.id)).slice(2).map((e) => [e.type, e.amount, e.method])).toEqual([
      ['return', '-200.00', null],
      ['refund', '200.00', null],
    ]);
  });

  it('takes back goods worth nothing, and gives nothing', async () => {
    const bill = await billOf(['100'], { discount: { kind: 'percent', value: '100' }, pay: {}, seenTotal: '0' });
    const slip = await take(bill.id, [[1, '1']], { method: undefined });
    expect(slip).toMatchObject({ value: '0.00', given: '0.00', givenMethod: null, everything: true });
  });

  it('lets a payment be taken back after a return, and the goods kept are owed again', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    const paid = await k.pay(bill.customer.id, '400');
    await take(bill.id, [[1, '1']]);
    ok(await k.account(bill.customer.id, `entries/${paid.id}/reverse`, { reason: 'Bounced' }));
    expect(await k.balanceOf(bill.customer.id)).toBe('400.00');
  });

  it('refuses to take back a payment whose money became credit that was spent', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    const paid = await k.pay(bill.customer.id, '500');
    await take(bill.id, [[1, '1']], { give: 'credit' });
    await billOf(['200'], { pay: { credit: '200' }, customer: k.person() });
    refused(await k.account(bill.customer.id, `entries/${paid.id}/reverse`, { reason: 'Bounced' }), 'VALIDATION');
  });
});

describe('the ways the shop allows', () => {
  const no = async (billId: string, o: Body) => refused(await attempt(billId, [[1, '1']], o), 'RETURN_NOT_ALLOWED');

  it('gives no money where money back is off', async () => {
    await settings('return_money = false');
    const bill = await billOf(['200'], { customer: k.person() });
    await no(bill.id, { give: 'money' });
    expect(await take(bill.id, [[1, '1']], { give: 'credit' })).toMatchObject({ kept: '200.00' });
  });

  it('keeps no credit where credit is off', async () => {
    await settings('return_credit = false');
    const bill = await billOf(['200'], { customer: k.person() });
    await no(bill.id, { give: 'credit' });
    expect(await take(bill.id, [[1, '1']])).toMatchObject({ given: '200.00' });
  });

  it('is not touched by exchange being off', async () => {
    await settings('return_exchange = false');
    expect(await take((await billOf(['200'])).id, [[1, '1']])).toMatchObject({ given: '200.00' });
  });

  it('takes nothing back without an exchange where only exchange is on, unpaid goods neither', async () => {
    await settings('return_money = false, return_credit = false');
    const cash = await billOf(['200']);
    const owed = await billOf(['200'], onUdhaar('200'));
    expect((await no(cash.id, { give: 'money' })).message).toContain('exchange');
    await no(owed.id, {});
    expect((await state(cash.id)).ways).toEqual({ money: false, exchange: true, credit: false });
  });

  it('takes nothing back where all three are off', async () => {
    await settings('return_money = false, return_credit = false, return_exchange = false');
    await no((await billOf(['200'], onUdhaar('200'))).id, {});
  });

  it('still lowers udhaar where money back is off', async () => {
    await settings('return_money = false');
    expect(await take((await billOf(['200'], onUdhaar('200'))).id, [[1, '1']])).toMatchObject({ lowered: '200.00' });
  });
});

describe('rules', () => {
  const log = () => q("select notes, type, branch_id from activity_log where notes like 'Return %'");

  it("takes back up to the last day, and not the day after, by the shop's timezone", async () => {
    await settings('return_days = 7');
    const bill = await billOf(['200', '300']);
    await q("update shop set timezone = 'Pacific/Pago_Pago' where id = $1", [k.shop.shopId]);
    await dated(bill.id, daysAgo(7, 'Pacific/Pago_Pago'));
    expect(await state(bill.id)).toMatchObject({ late: false, lastDay: daysAgo(0, 'Pacific/Pago_Pago') });
    await take(bill.id, [[1, '1']]);
    // The same bill in a timezone that is already a day further on.
    await q("update shop set timezone = 'Pacific/Kiritimati' where id = $1", [k.shop.shopId]);
    expect((await state(bill.id)).late).toBe(true);
    refused(await attempt(bill.id, [[2, '1']]), 'RETURN_NOT_ALLOWED');
  });

  it('has no last day without a limit', async () => {
    const bill = await billOf(['200']);
    await dated(bill.id, '2020-01-01');
    expect(await state(bill.id)).toMatchObject({ late: false, lastDay: null });
    await take(bill.id, [[1, '1']]);
  });

  const late = async () => {
    await settings('return_days = 7');
    const bill = await billOf(['200']);
    await dated(bill.id, daysAgo(8));
    return bill;
  };
  const outside = { outsideRules: true, reason: 'Kept too long' };

  it("needs the right, the confirmation and a reason to go past the limit, and writes it to the activity log", async () => {
    const bill = await late();
    const clerk = await k.staff('clerk', ['bill.return']);
    expect(refused(await send(bill.id, await prepare(bill.id, [[1, '1']], outside), clerk), 'RETURN_NOT_ALLOWED').message).toContain('owner');
    const manager = await k.staff('manager', ['bill.return', 'bill.return_any']);
    expect(refused(await send(bill.id, await prepare(bill.id, [[1, '1']], { reason: 'x' }), manager), 'RETURN_NOT_ALLOWED').details.late).toBe(true);
    refused(await send(bill.id, await prepare(bill.id, [[1, '1']], { outsideRules: true }), manager), 'VALIDATION');
    expect(await log()).toEqual([]);
    const slip = ok(await send(bill.id, await prepare(bill.id, [[1, '1']], outside), manager), 201);
    expect(slip).toMatchObject({ outsideRules: true, reason: 'Kept too long' });
    expect(await log()).toEqual([{ notes: `Return ${slip.number} of bill ${bill.number} was taken outside the rules: 200.00.`, type: 'bill', branch_id: k.shop.branchId }]);
  });

  it("takes back a product marked \"Can't be returned\" only outside the rules, by today's mark", async () => {
    const [a, b] = await items('200', '300');
    const bill = await k.make([k.line(a!), k.line(b!)]);
    await q('update product set returnable = false where id = $1', [b!.product]);
    expect((await state(bill.id)).lines.map((l: Body) => l.returnable)).toEqual([true, false]);
    refused(await attempt(bill.id, [[2, '1']]), 'RETURN_NOT_ALLOWED');
    // The other line is inside the rules: nothing outside them is recorded, whatever was confirmed.
    expect(await take(bill.id, [[1, '1']], outside)).toMatchObject({ outsideRules: false });
    expect(await take(bill.id, [[2, '1']], outside)).toMatchObject({ outsideRules: true });
    expect(await log()).toHaveLength(1);
  });

  it('needs one confirmation and one reason for both bars at once', async () => {
    const bill = await late();
    await q('update product set returnable = false');
    expect(await take(bill.id, [[1, '1']], outside)).toMatchObject({ outsideRules: true });
  });

  it('refuses people without the right', async () => {
    const bill = await billOf(['200']);
    const slip = await take(bill.id, [[1, '1']]);
    const nobody = await k.staff('nobody', ['bill.create']);
    refused(await nobody.get(`/bills/${bill.id}/return`, k.at()), 'FORBIDDEN');
    refused(await send(bill.id, bodyFor({ value: '0', lowered: '0', give: '0', returns: 0 }, [[1, '1']]), nobody), 'FORBIDDEN');
    refused(await nobody.get(`/returns/${slip.id}`, k.at()), 'FORBIDDEN');
    refused(await nobody.get(`/bills/by-number?number=${bill.number}`, k.at()), 'FORBIDDEN');
    refused(await nobody.post('/returns/search', {}, k.at()), 'FORBIDDEN');
    const clerk = await k.staff('clerk', ['bill.return']);
    refused(await clerk.post('/returns/search', {}, k.at()), 'FORBIDDEN');
  });

  it('shows someone who only takes returns the return form and the slips of this branch, and no list of bills', async () => {
    const bill = await billOf(['200', '300']);
    const clerk = await k.staff('clerk', ['bill.return'], [k.shop.branchId]);
    expect(ok(await clerk.get(`/bills/by-number?number=${bill.number}`, k.at()))).toEqual({ id: bill.id });
    const slip = await take(bill.id, [[1, '1']], {}, clerk);
    expect(ok(await clerk.get(`/returns/${slip.id}`, k.at())).number).toBe(slip.number);
    expect((await state(bill.id, clerk)).returns).toEqual([{ id: slip.id, number: slip.number, date: slip.date, value: '200.00' }]);
    refused(await clerk.post('/bills/search', {}, k.at()), 'FORBIDDEN');
    const second = await k.secondBranch();
    const both = await k.staff('both', ['bill.return'], [k.shop.branchId, second]);
    refused(await both.get(`/returns/${slip.id}`, k.at(second)), 'NOT_FOUND');
    const past = await k.staff('past', ['bill.history'], [k.shop.branchId, second]);
    ok(await past.get(`/returns/${slip.id}`, k.at(second)));
    const far = await k.staff('far', ['bill.history'], [second]);
    refused(await far.get(`/returns/${slip.id}`, k.at(second)), 'NOT_FOUND');
  });

  it("works only in the bill's own branch", async () => {
    const bill = await billOf(['200']);
    const body = await prepare(bill.id, [[1, '1']]);
    const second = await k.secondBranch();
    expect(refused(await send(bill.id, body, k.owner, second), 'NOT_FOUND').message).toContain('Switch to that branch');
    refused(await k.owner.get(`/bills/${bill.id}/return`, k.at(second)), 'NOT_FOUND');
    const far = await k.staff('far', ['bill.return'], [second]);
    expect(refused(await send(bill.id, body, far, second), 'NOT_FOUND').message).not.toContain('branch');
  });

  it('takes returns in a closed branch from the owner only', async () => {
    const bill = await billOf(['200']);
    const body = await prepare(bill.id, [[1, '1']]);
    const clerk = await k.staff('clerk', ['bill.return']);
    await q('update branch set is_open = false');
    expect(refused(await send(bill.id, body, clerk), 'BRANCH_CLOSED').message).toContain('owner');
    refused(await clerk.get(`/bills/${bill.id}/return`, k.at()), 'BRANCH_CLOSED');
    ok(await send(bill.id, body), 201);
  });

  it('takes nothing back from a cancelled bill', async () => {
    const bill = await billOf(['200']);
    const body = await prepare(bill.id, [[1, '1']]);
    ok(await k.owner.post(`/bills/${bill.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '200' }, k.at()));
    refused(await send(bill.id, body), 'ALREADY_CANCELLED');
    refused(await k.owner.get(`/bills/${bill.id}/return`, k.at()), 'ALREADY_CANCELLED');
  });

  it('refuses a line that is not on the bill, a split unit, and more than is left', async () => {
    const bill = await billOf(['200', '300']);
    const body = await prepare(bill.id, [[1, '1']]);
    refused(await send(bill.id, { ...body, lines: [{ lineNo: 3, qty: '1', sellable: true }] }), 'VALIDATION');
    refused(await send(bill.id, { ...body, requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '0.5', sellable: true }] }), 'VALIDATION');
    refused(await send(bill.id, { ...body, requestKey: randomUUID(), lines: [] }), 'VALIDATION');
    refused(await send(bill.id, { ...body, requestKey: randomUUID(), lines: [...body.lines, ...body.lines] }), 'VALIDATION');
    const error = refused(await send(bill.id, { ...body, requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '2', sellable: true }] }), 'RETURN_CHANGED');
    expect(error.details.lines[0]).toMatchObject({ left: '1' });
    // Refused also where the figures sent are those of the quantity asked for.
    refused(await attempt(bill.id, [[1, '2']]), 'RETURN_CHANGED');
    expect(await returns()).toEqual([]);
  });

  it('refuses figures that changed, and shows the new ones', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    const body = await prepare(bill.id, [[1, '1']]);
    await k.pay(bill.customer.id, '500');
    const error = refused(await send(bill.id, body), 'RETURN_CHANGED');
    expect(error.details.standing).toMatchObject({ open: '0.00', accountPaid: '500.00' });
    for (const seen of [{ value: '199' }, { lowered: '1' }, { give: '1' }]) {
      const fresh = await prepare(bill.id, [[1, '1']]);
      refused(await send(bill.id, { ...fresh, seen: { ...fresh.seen, ...seen } }), 'RETURN_CHANGED');
    }
    expect(await counters()).toEqual([]);
    expect(await entries(bill.customer.id)).toHaveLength(2);
  });

  it('stops a bill with a return being cancelled', async () => {
    const bill = await billOf(['200', '300']);
    await take(bill.id, [[1, '1']]);
    refused(await k.owner.get(`/bills/${bill.id}/cancel`, k.at()), 'HAS_RETURN');
    refused(await k.owner.post(`/bills/${bill.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '500' }, k.at()), 'HAS_RETURN');
  });

  it('keeps a write-off that forgave a returned bill, also where the return wrote no entry', async () => {
    const bill = await billOf(['200'], onUdhaar('200'));
    const writeOff = ok(await k.account(bill.customer.id, 'write-offs', { amount: '200', reason: 'Old' }));
    const slip = await take(bill.id, [[1, '1']]);
    expect(slip).toMatchObject({ lost: '200.00', given: '0.00' });
    expect(await entries(bill.customer.id)).toHaveLength(2);
    const error = refused(await k.account(bill.customer.id, `entries/${writeOff.id}/reverse`, { reason: 'x' }), 'VALIDATION');
    expect(error.message).toContain('returned');
    // A write-off of another bill can still be reversed.
    await billOf(['50'], onUdhaar('50'));
    const other = ok(await k.account(bill.customer.id, 'write-offs', { amount: '50', reason: 'Old' }));
    ok(await k.account(bill.customer.id, `entries/${other.id}/reverse`, { reason: 'x' }));
  });
});

describe('the slip, the bill and the lists', () => {
  const gstShop = async () => {
    await q("update branch set gst_scheme = 'regular', gstin = '27AAPFU0939F1ZV', gst_state_code = '27' where id = $1", [k.shop.branchId]);
    const a = await k.item('Taxed', { price: '105', gstRate: '5', hsn: '6403' });
    return k.make([k.line(a, { qty: '2', seen: { price: '105', gstRate: '5' } })], { kind: 'gst', pay: { cash: '210' }, seenTotal: '210', customer: k.person() });
  };

  it('is a credit note for a GST invoice, numbered in its own series, with the tax lowered', async () => {
    const bill = await gstShop();
    const slip = await take(bill.id, [[1, '1']]);
    expect(slip).toMatchObject({
      kind: 'gst', billNumber: bill.number, billDate: bill.date, placeOfSupply: '27', interstate: false,
      taxable: '100.00', cgst: '2.50', sgst: '2.50', igst: '0.00', value: '105.00', lateForGst: false,
      seller: { gstin: '27AAPFU0939F1ZV' }, customer: { name: 'Asha', phone: '9876543210' },
      lines: [{ lineNo: 1, hsn: '6403', gstRate: '5.00', qty: '1', taxable: '100.00', total: '105.00', sellable: true, stockProblem: null }],
    });
    expect(slip.number).toMatch(/^MN\/C\d{4}\/0001$/);
    expect(JSON.stringify([slip, await state(bill.id)])).not.toMatch(/cost/i);
    expect(ok(await k.owner.get(`/returns/${slip.id}`, k.at()))).toEqual(slip);
  });

  it('warns once 30 November after the year of the invoice has passed', async () => {
    const bill = await gstShop();
    await dated(bill.id, '2024-04-01');
    expect((await state(bill.id)).lateForGst).toBe(true);
    expect((await take(bill.id, [[1, '1']])).lateForGst).toBe(true);
    // The last day of the financial year before this one: late only after 30 November of this one.
    const start = financialYearStart(todayIn('Asia/Kolkata'));
    await dated(bill.id, new Date(Date.parse(start) - 86_400_000).toISOString().slice(0, 10));
    expect((await state(bill.id)).lateForGst).toBe(todayIn('Asia/Kolkata') > `${start.slice(0, 4)}-11-30`);
    await dated(bill.id, start);
    expect((await state(bill.id)).lateForGst).toBe(false);
    const plain = await billOf(['100']);
    await dated(plain.id, '2024-04-01');
    expect((await state(plain.id)).lateForGst).toBe(false);
  });

  it('shows on the bill what came back, and finds bills with a return', async () => {
    const bill = await billOf(['200', '300']);
    const other = await billOf(['100']);
    expect(bill).toMatchObject({ returns: [], exchangeOf: null, lines: [{ returned: '0' }, { returned: '0' }] });
    const slip = await take(bill.id, [[2, '1']]);
    expect(slip.number).toMatch(/^MN\/NC\d{4}\/0001$/);
    const now = ok(await k.owner.get(`/bills/${bill.id}`, k.at()));
    expect(now.lines.map((l: Body) => l.returned)).toEqual(['0', '1']);
    expect(now.returns).toEqual([{ id: slip.id, number: slip.number, date: slip.date, value: '300.00' }]);
    const search = async (returned: boolean) => ok(await k.owner.post('/bills/search', { returned }, k.at())).items.map((b: Body) => b.id);
    expect(await search(true)).toEqual([bill.id]);
    expect(await search(false)).toEqual([other.id]);
  });

  it('lists the returns of the branch by date, number, name or phone, 50 at a time', async () => {
    const bill = await billOf(['200'], { customer: k.person() });
    const walkIn = await billOf(['300']);
    const first = await take(bill.id, [[1, '1']]);
    const second = await take(walkIn.id, [[1, '1']], { give: 'credit', customer: person });
    const find = async (body: Body) => ok(await k.owner.post('/returns/search', body, k.at())).items.map((r: Body) => r.id);
    expect(await find({})).toEqual([second.id, first.id]);
    expect(await find({ search: first.number.toLowerCase() })).toEqual([first.id]);
    expect(await find({ search: bill.number })).toEqual([first.id]);
    expect(await find({ search: 'Asha' })).toEqual([first.id]);
    expect(await find({ search: '91234 56780' })).toEqual([second.id]);
    expect(await find({ from: daysAgo(-1) })).toEqual([]);
    expect(await find({ to: daysAgo(1) })).toEqual([]);
    expect(await find({ from: daysAgo(0), to: daysAgo(0) })).toHaveLength(2);
    expect(await find({ before: second.id })).toEqual([first.id]);
    expect(ok(await k.owner.post('/returns/search', {}, k.at())).items[0]).toMatchObject({
      number: second.number, billNumber: walkIn.number, customerName: '', customerPhone: '', value: '300.00', given: '0.00', staffName: 'Owner',
    });
    const other = await k.secondBranch();
    expect(ok(await k.owner.post('/returns/search', {}, k.at(other))).items).toEqual([]);
    refused(await k.owner.post('/returns/search', { before: second.id }, k.at(other)), 'VALIDATION');
  });

  it('finds a bill by its number, typed or scanned', async () => {
    const bill = await billOf(['200']);
    const find = (number: string, c = k.owner, branch = k.shop.branchId) => c.get(`/bills/by-number?number=${encodeURIComponent(number)}`, k.at(branch));
    for (const typed of [bill.number, ` ${bill.number.toLowerCase()} `, bill.number.replace(/\/(?=\d+$)/, '')]) {
      expect(ok(await find(typed)), typed).toEqual({ id: bill.id });
    }
    refused(await find('MN/N2627/9999'), 'NOT_FOUND');
    refused(await find('MN'), 'NOT_FOUND');
    const second = await k.secondBranch();
    expect(refused(await find(bill.number, k.owner, second), 'NOT_FOUND').message).toContain('Main');
    const far = await k.staff('far', ['bill.history'], [second]);
    expect(refused(await find(bill.number, far, second), 'NOT_FOUND').message).not.toContain('Main');
  });
});

describe('stock', () => {
  const history = async (i: Item) => ok(await k.owner.get(`/products/${i.product}/history`, k.at())).items as Body[];
  const batches = async (i: Item) =>
    (await q('select expiry_date::text as date, qty::float as qty, loose_qty::float as loose from stock_batch where variant_id = $1 order by expiry_date nulls last', [i.variant]))
      .map((b) => [b.date, b.qty, b.loose]);
  const short = async (i: Item) => {
    const [s] = await q('select short_qty::float as packs, short_loose::float as loose from stock where variant_id = $1', [i.variant]);
    return [s!.packs, s!.loose];
  };
  // Movements add up to the batches less what was sold without stock.
  const inStep = async (i: Item) => {
    const [row] = await q(
      `select (select coalesce(sum(case when type in ('opening', 'in', 'sale_cancel', 'sale_return', 'count') then qty else -qty end), 0) from stock_movement where variant_id = $1)::float as moved,
         (select coalesce(sum(qty), 0) from stock_batch where variant_id = $1)::float - (select coalesce(sum(short_qty), 0) from stock where variant_id = $1)::float as held`,
      [i.variant],
    );
    expect(row!.moved).toBe(row!.held);
  };
  const stockIn = async (i: Item, qty: string, expiryDate: string) =>
    ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, expiryDate, source: '', notes: '' }, k.at()), 200);

  it('puts goods back to the earliest date first', async () => {
    const a = await k.item('Dated', { stock: null, tracksExpiry: true });
    const [soon, later] = [daysAgo(-10), daysAgo(-20)];
    await stockIn(a, '2', soon);
    await stockIn(a, '5', later);
    const bill = await k.make([k.line(a, { qty: '4' })]);
    expect(await batches(a)).toEqual([[later, 3, 0]]);
    await take(bill.id, [[1, '1']]);
    expect(await batches(a)).toEqual([[soon, 1, 0], [later, 3, 0]]);
    await take(bill.id, [[1, '2']]);
    expect(await batches(a)).toEqual([[soon, 2, 0], [later, 4, 0]]);
    await take(bill.id, [[1, '1']]);
    expect(await batches(a)).toEqual([[soon, 2, 0], [later, 5, 0]]);
    await inStep(a);
    const named = (await history(a)).filter((m) => m.type === 'sale_return').map((m) => [m.qty, m.billNumber]);
    const numbers = (await returns()).map((r) => r.number);
    expect(named).toEqual([['1', numbers[2]], ['2', numbers[1]], ['1', numbers[0]]]);
  });

  it('says when the date the goods come from has passed', async () => {
    const a = await k.item('Dated', { stock: null, tracksExpiry: true });
    await stockIn(a, '2', daysAgo(-10));
    const bill = await k.make([k.line(a, { qty: '2' })]);
    expect((await state(bill.id)).lines[0].passedDate).toBeNull();
    await asBefore(bill.id);
    await q('update bill_line set taken = $1 where bill_id = $2', [JSON.stringify([{ expiryDate: '2026-01-01', qty: '1' }, { expiryDate: daysAgo(-10), qty: '1' }]), bill.id]);
    expect((await state(bill.id)).lines[0].passedDate).toBe('2026-01-01');
    await take(bill.id, [[1, '1', false]]);
    // What could not be sold went nowhere, so the older goods are still the next to come back.
    expect((await state(bill.id)).lines[0].passedDate).toBe('2026-01-01');
    await take(bill.id, [[1, '1']]);
    expect(await batches(a)).toEqual([['2026-01-01', 1, 0]]);
  });

  it('lowers what was sold without stock first', async () => {
    const a = await k.item('Alpha', { stock: '1' });
    const bill = await k.make([k.line(a, { qty: '3' })]);
    expect(await short(a)).toEqual([2, 0]);
    await take(bill.id, [[1, '1']]);
    expect([await short(a), await batches(a)]).toEqual([[1, 0], []]);
    await take(bill.id, [[1, '2']]);
    expect([await short(a), await batches(a)]).toEqual([[0, 0], [[null, 1, 0]]]);
    await inStep(a);
  });

  it('puts back to stock without a date what is no longer short', async () => {
    const a = await k.item('Alpha', { stock: null });
    const bill = await k.make([k.line(a, { qty: '2' })]);
    ok(await k.owner.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: a.variant, notes: '', seen: { packs: '2', loose: '0' } }, k.at()), 200);
    await take(bill.id, [[1, '2']]);
    expect([await short(a), await batches(a)]).toEqual([[0, 0], [[null, 2, 0]]]);
    await inStep(a);
  });

  it("writes what can't be sold again as a loss at the line's cost, and leaves the stock as it is", async () => {
    const a = await k.item('Alpha', { stock: '1', variant: { costPrice: '60' } });
    const bill = await k.make([k.line(a, { qty: '3' })]);
    await q('update variant set cost_price = 90 where id = $1', [a.variant]);
    const slip = await take(bill.id, [[1, '2', false]]);
    expect([await short(a), await batches(a)]).toEqual([[2, 0], []]);
    const moved = await q("select type, qty::float as qty, reason, is_loss, loss_each::text as each, bill_number from stock_movement where bill_number = $1 order by type", [slip.number]);
    expect(moved).toEqual([
      { type: 'sale_return', qty: 2, reason: null, is_loss: false, each: null, bill_number: slip.number },
      { type: 'write_off', qty: 2, reason: 'Returned, not sellable', is_loss: true, each: '60.00', bill_number: slip.number },
    ]);
    expect((await history(a)).find((m) => m.type === 'write_off')!.lossValue).toBe('120.00');
    expect(slip.lines[0]).toMatchObject({ sellable: false, stockProblem: null });
    await inStep(a);
  });

  it('takes back loose pieces as loose pieces', async () => {
    const a = await k.item('Strip', { unitId: k.box, pieceUnitId: k.pcs, packSize: '10', stock: '2', price: '100', piecePrice: '10' });
    const bill = await k.make([k.line(a, { qty: '3', inPieces: true, seen: { price: '10', gstRate: '0' } })], { pay: { cash: '30' }, seenTotal: '30' });
    expect(await batches(a)).toEqual([[null, 1, 7]]);
    await take(bill.id, [[1, '2']]);
    expect(await batches(a)).toEqual([[null, 1, 9]]);
    expect((await history(a))[0]).toMatchObject({ type: 'sale_return', inPieces: true });
  });

  it('moves no stock for an uncounted product', async () => {
    const a = await k.item('Repair', { countsStock: false });
    const bill = await k.make([k.line(a)]);
    expect((await state(bill.id)).lines[0]).toMatchObject({ counted: false, problem: null });
    await take(bill.id, [[1, '1', false]]);
    expect(await q('select 1 from stock_movement')).toEqual([]);
  });

  it('names a line whose product was deleted or changed, and puts nothing back', async () => {
    const gone = await k.item('Gone', { stock: '1' });
    const changed = await k.item('Strip', { unitId: k.box, pieceUnitId: k.pcs, packSize: '10', stock: '2' });
    const bill = await k.make([k.line(gone), k.line(changed)]);
    expect((await k.owner.del(`/products/${gone.product}`, k.at())).statusCode).toBe(204);
    await q('update product set pack_size = 12 where id = $1', [changed.product]);
    const before = await q('select count(*)::int as n from stock_movement');
    expect((await state(bill.id)).lines.map((l: Body) => l.problem)).toEqual(['This product or option was deleted.', 'Its pack size was changed.']);
    const slip = await take(bill.id, [[1, '1'], [2, '1', false]]);
    expect(slip.lines.map((l: Body) => l.stockProblem)).toEqual(['This product or option was deleted.', 'Its pack size was changed.']);
    expect(await q('select count(*)::int as n from stock_movement')).toEqual(before);
    expect(await batches(changed)).toEqual([[null, 1, 0]]);
  });
});

describe('at once', () => {
  const count = async (table: string) => (await q(`select count(*)::int as n from ${table}`))[0]!.n as number;

  it('lets one of two returns of the last item win', async () => {
    const bill = await billOf(['200']);
    const body = await prepare(bill.id, [[1, '1']]);
    const both = await Promise.all([send(bill.id, body), send(bill.id, { ...body, requestKey: randomUUID() })]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await count('bill_return')).toBe(1);
    expect(await counters()).toEqual([{ series: 'return', next_no: 2 }]);
  });

  it('makes one return of the same request sent five times', async () => {
    const bill = await billOf(['200', '300'], onUdhaar('500'));
    const body = await prepare(bill.id, [[1, '1']]);
    const got = (await Promise.all(Array.from({ length: 5 }, () => send(bill.id, body)))).map((r) => ok(r, 201).id);
    expect(new Set(got).size).toBe(1);
    expect(await count('bill_return')).toBe(1);
    expect(await k.balanceOf(bill.customer.id)).toBe('300.00');
    // The key belongs to that bill.
    refused(await send((await billOf(['200'])).id, body), 'VALIDATION');
  });

  it('lets a return or a cancel win, never both', async () => {
    const bill = await billOf(['200'], { customer: k.person() });
    const body = await prepare(bill.id, [[1, '1']]);
    const cancel = { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '200' };
    const both = await Promise.all([send(bill.id, body), k.owner.post(`/bills/${bill.id}/cancel`, cancel, k.at())]);
    expect(both.filter((r) => r.statusCode < 300)).toHaveLength(1);
    const [b] = await q('select cancelled_at from bill where id = $1', [bill.id]);
    expect((b!.cancelled_at === null) === ((await count('bill_return')) === 1)).toBe(true);
  });

  // Another counter's return, held open: it has the bill's row and is not yet committed.
  const heldReturn = async (bill: Body) =>
    holdTransaction([
      ['select 1 from bill where id = $1 for update', [bill.id]],
      [
        `insert into bill_return (shop_id, branch_id, bill_id, number, kind, return_date, goods, round_off, value, taxable, cgst, sgst, igst,
           lowered, exchanged, given, kept, covered, lost, everything, actor_name)
         values ($1, $2, $3, 'X/1', 'normal', $4, 200, 0, 200, 200, 0, 0, 0, 0, 0, 0, 0, 0, 200, true, 'Owner')`,
        [k.shop.shopId, k.shop.branchId, bill.id, todayIn('Asia/Kolkata')],
      ],
      ["insert into bill_return_line (shop_id, return_id, bill_id, line_no, qty, sellable, taxable, cgst, sgst, igst, total) select shop_id, id, bill_id, 1, 1, true, 200, 0, 0, 0, 200 from bill_return where number = 'X/1'"],
    ]);

  it("waits for the bill's row, and then sees what another counter took back", async () => {
    const bill = await billOf(['200']);
    const body = await prepare(bill.id, [[1, '1']]);
    const other = await heldReturn(bill);
    const sent = send(bill.id, body);
    await untilBlocked(1);
    await other.commit();
    refused(await sent, 'RETURN_CHANGED');
  });

  it("makes a cancel wait for the bill's row, and then refuse it", async () => {
    const bill = await billOf(['200']);
    const other = await heldReturn(bill);
    const sent = k.owner.post(`/bills/${bill.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '200' }, k.at());
    await untilBlocked(1);
    await other.commit();
    refused(await sent, 'HAS_RETURN');
  });

  it("waits for the customer's row, and works with their account as it then is", async () => {
    const bill = await billOf(['200'], onUdhaar('200'));
    const body = await prepare(bill.id, [[1, '1']]);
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

// As the update leaves a line sold before it: no rows, and the figures stored on it tell what it took.
async function asBefore(billId: string): Promise<void> {
  await q('delete from delivery_use where bill_id = $1', [billId]);
  await q('update bill_line set cost_saved = true where bill_id = $1', [billId]);
}

describe('what the slip, the refusals and the dates say', () => {
  it('tells of a passed date also for goods of a new line', async () => {
    const a = await k.item('Dated', { stock: null, tracksExpiry: true });
    ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: a.variant, qty: '2', inPieces: false, expiryDate: '2027-06-01', source: '', notes: '' }, k.at()));
    const bill = await k.make([k.line(a, { qty: '2' })]);
    expect((await state(bill.id)).lines[0].passedDate).toBeNull();
    await q("update delivery_use set expiry_date = '2026-01-01' where bill_id = $1", [bill.id]); // days passed
    expect((await state(bill.id)).lines[0].passedDate).toBe('2026-01-01');
  });

  it("keeps the invoice's buyer on the slip, and names who keeps the credit apart", async () => {
    const bill = await billOf(['200'], { customer: { name: 'ABC Traders', gstin: '', address: 'Lane 9', placeOfSupply: '' } });
    const slip = await take(bill.id, [[1, '1']], { give: 'credit', customer: { phone: person.phone, name: '' } });
    expect(slip.customer).toEqual({ id: null, name: 'ABC Traders', phone: '', gstin: '', address: 'Lane 9' });
    expect(slip.keptBy).toEqual({ name: '', phone: person.phone });
    // Copies: a later change of the keeper changes nothing on the slip.
    await q("update customer set name = 'Other', phone = '9000000000'");
    expect(ok(await k.owner.get(`/returns/${slip.id}`, k.at())).keptBy).toEqual({ name: '', phone: person.phone });
    const found = async (search: string) => ok(await k.owner.post('/returns/search', { search }, k.at())).items.map((r: Body) => [r.id, r.customerName]);
    for (const search of ['ABC', person.phone]) expect(await found(search), search).toEqual([[slip.id, 'ABC Traders']]);
  });

  it("finds a return by the keeper's name, and has no keeper where the bill's customer keeps it", async () => {
    const walkIn = await take((await billOf(['200'])).id, [[1, '1']], { give: 'credit', customer: person });
    expect(walkIn.keptBy).toEqual({ name: 'Ravi', phone: person.phone });
    expect(ok(await k.owner.post('/returns/search', { search: 'Ravi' }, k.at())).items).toHaveLength(1);
    const own = await take((await billOf(['200'], { customer: k.person() })).id, [[1, '1']], { give: 'credit' });
    expect(own.keptBy).toBeNull();
  });

  it('offers only ways that are switched on', async () => {
    const bill = await billOf(['200']);
    const say = async (set: string, give: string | null) => {
      await settings(set);
      return JSON.parse((await attempt(bill.id, [[1, '1']], { give })).body).error.message as string;
    };
    const credit = await say('return_money = false, return_credit = true, return_exchange = false', 'money');
    expect([credit.includes('credit'), credit.includes('exchange')]).toEqual([true, false]);
    expect(await say('return_exchange = false', null)).not.toContain('give it back');
    const money = await say('return_money = true, return_credit = false', 'credit');
    expect([money.includes('money'), money.includes('exchange')]).toEqual([true, false]);
    expect(await say('return_credit = false', null)).not.toContain('keep it');
    expect(await say('return_exchange = true', 'credit')).toContain('exchange');
  });

  it('names no passed date while what comes back next was sold without stock', async () => {
    const a = await k.item('Dated', { stock: null, tracksExpiry: true });
    const bill = await k.make([k.line(a, { qty: '2' })]);
    await asBefore(bill.id);
    await q('update bill_line set taken = $1, short_qty = 1 where bill_id = $2', [JSON.stringify([{ expiryDate: '2026-01-01', qty: '1' }]), bill.id]);
    expect((await state(bill.id)).lines[0].passedDate).toBeNull();
    await take(bill.id, [[1, '1']]);
    expect((await state(bill.id)).lines[0].passedDate).toBe('2026-01-01');
  });
});

describe('a payment whose credit paid a bill with a return', () => {
  const setup = async () => {
    const a = await billOf(['100'], onUdhaar('100'));
    const payment = await k.pay(a.customer.id, '100');
    ok(await k.owner.post(`/bills/${a.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'keep', seenGiveBack: '100' }, k.at()));
    const spend = async (amount: string) => billOf([amount], { pay: { credit: amount }, customer: k.person() });
    const reverse = () => k.account(a.customer.id, `entries/${payment.id}/reverse`, { reason: 'x' });
    return { spend, reverse };
  };

  it("says it can't be reversed any more, and does not send anyone to cancel that bill", async () => {
    const { spend, reverse } = await setup();
    await take((await spend('100')).id, [[1, '1']]);
    const { message } = refused(await reverse(), 'VALIDATION');
    expect(message).toContain('has a return');
    expect(message).not.toContain('Cancel that bill');
  });

  it('asks to cancel only a bill with nothing returned where there are both kinds', async () => {
    const { spend, reverse } = await setup();
    await take((await spend('40')).id, [[1, '1']]);
    await spend('60');
    expect(refused(await reverse(), 'VALIDATION').message).toContain('if nothing on it was returned');
  });
});

describe('what the form had seen', () => {
  it('refuses a second return of identical units that had not seen the first', async () => {
    const [a] = await items('100');
    const two = await k.make([k.line(a!, { qty: '2' })]);
    const body = await prepare(two.id, [[1, '1']]);
    ok(await send(two.id, body), 201);
    // The answer was lost and the form loaded again: value, udhaar and money are what they were.
    const again = await prepare(two.id, [[1, '1']]);
    const stale = { ...again, requestKey: randomUUID(), seen: body.seen };
    expect(again.seen).toEqual({ ...body.seen, returns: 1 });
    const no = refused(await send(two.id, stale), 'RETURN_CHANGED');
    expect(no.details.returns).toHaveLength(1);
    expect(await returns()).toHaveLength(1);
    ok(await send(two.id, again), 201);
  });

  it("shows a live customer's name and number as they are now, and the slip keeps the bill's", async () => {
    const bill = await billOf(['200', '300'], { customer: k.person() });
    await q("update customer set name = 'Asha Rao', phone = '9000000009' where id = $1", [bill.customer.id]);
    expect(await state(bill.id)).toMatchObject({ customerName: 'Asha Rao', customerPhone: '9000000009' });
    const slip = await take(bill.id, [[1, '1']]);
    expect(slip.customer).toMatchObject({ name: 'Asha', phone: '9876543210' });
    await q('update customer set archived_at = now() where id = $1', [bill.customer.id]);
    expect(await state(bill.id)).toMatchObject({ customerName: 'Asha', customerPhone: '9876543210' });
  });
});
