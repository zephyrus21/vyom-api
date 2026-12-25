// The Bills page: the list, one bill, the day's totals and a payment receipt printed again.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { formatSignedMoney } from '../src/shared/decimal.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Kit } from './bill-kit.ts';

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

const today = () => todayIn('Asia/Kolkata');
const daysAgo = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const search = async (body: Body = {}, c = k.owner, branch = k.shop.branchId) => ok(await c.post('/bills/search', body, k.at(branch)));
const numbers = async (body: Body = {}, c = k.owner, branch = k.shop.branchId) => (await search(body, c, branch)).items.map((i: Body) => i.number);
const backdate = (billId: string, n: number) => q('update bill set bill_date = $2, created_at = created_at - make_interval(days => $3) where id = $1', [billId, daysAgo(n), n]);
const cancel = async (billId: string, o: Body = {}) => {
  const seen = ok(await k.owner.get(`/bills/${billId}/cancel`, k.at())).giveBack;
  return ok(await k.owner.post(`/bills/${billId}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: seen, ...o }, k.at()));
};

describe('the list', () => {
  it('finds bills by number, name and phone, and filters them', async () => {
    const rope = await k.item('Rope', { stock: '50' });
    const clerk = await k.staff('clerk', ['bill.create', 'bill.history']);
    const walkIn = await k.make([k.line(rope)]);
    const asha = await k.make([k.line(rope)], { customer: k.person(), pay: { udhaar: '100' } });
    const ravi = await k.make([k.line(rope)], { customer: { name: 'Ravi_1' } }, clerk);
    await backdate(walkIn.id, 3);
    await cancel(ravi.id);

    const all = await search();
    expect(all.items.map((i: Body) => i.number)).toEqual([ravi.number, asha.number, walkIn.number]);
    expect(all.next).toBeNull();
    expect(all.items[1]).toEqual({
      id: asha.id, number: asha.number, kind: 'normal', date: today(), at: asha.at, branchId: k.shop.branchId, branchName: 'Main',
      customerName: 'Asha', customerPhone: '9876543210', total: '100.00', udhaar: '100.00', cancelled: false, staffName: 'Owner', paidBy: ['udhaar'],
    });
    expect(all.items[0]).toMatchObject({ cancelled: true, staffName: 'clerk', udhaar: '0.00' });
    expect(all.staff.map((s: Body) => s.name)).toEqual(['clerk', 'Owner']);

    expect(await numbers({ search: walkIn.number.toLowerCase() })).toEqual([walkIn.number]);
    expect(await numbers({ search: 'ash' })).toEqual([asha.number]);
    expect(await numbers({ search: 'i_1' })).toEqual([ravi.number]);
    expect(await numbers({ search: '_' })).toEqual([ravi.number]);
    expect(await numbers({ search: '+91 98765-43210' })).toEqual([asha.number]);
    expect(await numbers({ search: '%' })).toEqual([]);

    expect(await numbers({ from: today() })).toEqual([ravi.number, asha.number]);
    expect(await numbers({ to: daysAgo(3) })).toEqual([walkIn.number]);
    expect(await numbers({ from: daysAgo(3), to: daysAgo(3) })).toEqual([walkIn.number]);
    expect(await numbers({ cancelled: true })).toEqual([ravi.number]);
    expect(await numbers({ cancelled: false })).toEqual([asha.number, walkIn.number]);
    expect(await numbers({ udhaar: true })).toEqual([asha.number]);
    expect(await numbers({ udhaar: false })).toEqual([ravi.number, walkIn.number]);
    expect(await numbers({ kind: 'gst' })).toEqual([]);
    expect(await numbers({ kind: 'normal' })).toHaveLength(3);
    const clerkId = all.staff.find((s: Body) => s.name === 'clerk').id;
    expect(await numbers({ staffId: clerkId })).toEqual([ravi.number]);
    expect(await numbers({ staffId: clerkId, cancelled: false })).toEqual([]);
  });

  it('names the ways each bill was paid, in one fixed order', async () => {
    const rope = await k.item('Rope', { stock: '50' });
    const asha = await k.customerRow();
    await q("insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name) values ($1, $2, $3, 'credit_kept', -50, current_date, 'Owner')", [k.shop.shopId, asha, k.shop.branchId]);
    await k.make([k.line(rope)], { customer: k.person(), pay: { credit: '50', udhaar: '20', card: '10', upi: '10', cash: '10' } });
    await k.make([k.line(rope)], { pay: { upi: '40', cash: '60' } });
    await k.make([k.line(rope)], { customer: k.person(), pay: { udhaar: '100' } });
    expect((await search()).items.map((i: Body) => i.paidBy)).toEqual([['udhaar'], ['cash', 'upi'], ['cash', 'upi', 'card', 'udhaar', 'credit']]);
  });

  it("shows the active branch, and on a customer's page every branch of the person", async () => {
    const rope = await k.item('Rope', { stock: '50' });
    const se = await k.secondBranch();
    const here = await k.make([k.line(rope)], { customer: k.person() });
    const there = await k.make([k.line(rope)], { customer: k.person() }, k.owner, se);
    const other = await k.make([k.line(rope)], {}, k.owner, se);
    const mine = await k.staff('mine', ['bill.history']);
    const both = await k.staff('both', ['bill.history'], [k.shop.branchId, se]);
    expect(await numbers({}, both)).toEqual([here.number]);
    expect(await numbers({}, both, se)).toEqual([other.number, there.number]);
    const customerId = here.customer.id;
    expect(await numbers({ customerId }, both)).toEqual([there.number, here.number]);
    expect(await numbers({ customerId }, mine)).toEqual([here.number]);
    // Nor does another branch's bill serve as a cursor.
    refused(await mine.post('/bills/search', { before: there.id }, k.at()), 'VALIDATION');
  });

  it('pages 50 at a time, newest first, from a cursor', async () => {
    const rope = await k.item('Rope', { stock: '100' });
    const made = [];
    for (let i = 0; i < 52; i++) made.push((await k.make([k.line(rope)])).number as string);
    made.reverse();
    const first = await search();
    expect(first.items.map((i: Body) => i.number)).toEqual(made.slice(0, 50));
    const second = await search({ before: first.next });
    expect(second.items.map((i: Body) => i.number)).toEqual(made.slice(50));
    expect(second.next).toBeNull();
    refused(await k.owner.post('/bills/search', { before: randomUUID() }, k.at()), 'VALIDATION');
  });

  it('needs bill.history, and refuses dates that are none', async () => {
    const clerk = await k.staff('clerk', ['bill.create', 'bill.cancel']);
    refused(await clerk.post('/bills/search', {}, k.at()), 'FORBIDDEN');
    refused(await clerk.get(`/bills/summary?date=${today()}`, k.at()), 'FORBIDDEN');
    refused(await k.owner.post('/bills/search', { from: '2026-02-30' }, k.at()), 'VALIDATION');
    refused(await k.owner.get('/bills/summary?date=today', k.at()), 'VALIDATION');
  });
});

describe('one bill', () => {
  it('opens a bill of any assigned branch with bill.history', async () => {
    const rope = await k.item('Rope');
    const se = await k.secondBranch();
    const made = await k.make([k.line(rope)]);
    const both = await k.staff('both', ['bill.history'], [se, k.shop.branchId]);
    const there = await k.staff('there', ['bill.history'], [se]);
    expect(ok(await both.get(`/bills/${made.id}`, k.at(se)))).toEqual(made);
    refused(await there.get(`/bills/${made.id}`, k.at(se)), 'NOT_FOUND');
    refused(await k.owner.get(`/bills/${randomUUID()}`, k.at()), 'NOT_FOUND');
    refused(await k.owner.get('/bills/nonsense', k.at()), 'NOT_FOUND');
  });

  it("opens only one's own bill of today in the active branch with bill.create alone", async () => {
    const rope = await k.item('Rope', { stock: '50' });
    const se = await k.secondBranch();
    const clerk = await k.staff('clerk', ['bill.create'], [k.shop.branchId, se]);
    const mine = await k.make([k.line(rope)], {}, clerk);
    const owners = await k.make([k.line(rope)]);
    expect(ok(await clerk.get(`/bills/${mine.id}`, k.at()))).toEqual(mine);
    refused(await clerk.get(`/bills/${owners.id}`, k.at()), 'NOT_FOUND');
    refused(await clerk.get(`/bills/${mine.id}`, k.at(se)), 'NOT_FOUND');
    await backdate(mine.id, 1);
    refused(await clerk.get(`/bills/${mine.id}`, k.at()), 'NOT_FOUND');
    const none = await k.staff('none', ['bill.cancel']);
    refused(await none.get(`/bills/${owners.id}`, k.at()), 'FORBIDDEN');
  });
});

describe("the day's totals", () => {
  const summary = async (date: string, branch = k.shop.branchId) => ok(await k.owner.get(`/bills/summary?date=${date}`, k.at(branch)));
  const none = { cash: '0.00', upi: '0.00', card: '0.00' };

  it('adds up a day with every case, and counts a later cancellation on its own day', async () => {
    const rope = await k.item('Rope', { price: '100', stock: '500' });
    const se = await k.secondBranch();
    const bill = (qty: string, o: Body = {}) => k.make([k.line(rope, { qty })], o);
    const ravi = () => k.person('9000000001', 'Ravi');

    // Yesterday: a cash bill of 700, and Ravi takes 900 on udhaar and pays 300 of it in cash.
    const y1 = await bill('7');
    const y2 = await bill('9', { customer: ravi(), pay: { udhaar: '900' } });
    await backdate(y1.id, 1);
    await backdate(y2.id, 1);
    const raviId = y2.customer.id;
    const early = await k.pay(raviId, '300', 'cash');
    await q('update customer_entry set on_date = $2 where id = $1', [early.id, daysAgo(1)]);

    // Today's bills. A: cash 500. B: Asha, upi 200 + card 100 + udhaar 300. C: cash 98, 2 let go.
    await bill('5');
    await bill('6', { customer: k.person(), pay: { upi: '200', card: '100', udhaar: '300' } });
    await bill('1', { pay: { cash: '98' }, letGo: { note: '' } });
    // D: cash 400, cancelled today and given back by UPI: counted as taken and as given back.
    const d = await bill('4');
    await cancel(d.id, { method: 'upi' });
    // E: Meena, 250 kept as credit from a cancel, then spent: not money, either time.
    const meena = k.person('9000000002', 'Meena');
    const e1 = await bill('2', { customer: meena });  // cash 200
    await cancel(e1.id, { money: 'keep', method: undefined });
    const e2 = await bill('3', { customer: meena, pay: { credit: '200', cash: '100' } });
    // e2 is cancelled and given back in full: the used credit is handed out as money, written on the account as a refund of
    // that bill, and counted once.
    await cancel(e2.id);
    // Yesterday's cash bill is cancelled today: 700 back in cash.
    await cancel(y1.id);
    // Udhaar: Asha pays 120 by UPI and 50 in cash; the cash one was a mistake and is reversed. Yesterday's 300 of Ravi is
    // reversed today too.
    const ashaId = (await q("select id from customer where name = 'Asha'"))[0]!.id as string;
    await k.pay(ashaId, '120', 'upi');
    const wrong = await k.pay(ashaId, '50', 'cash');
    ok(await k.account(ashaId, `entries/${wrong.id}/reverse`, { reason: 'Not received' }, se));
    ok(await k.account(raviId, `entries/${early.id}/reverse`, { reason: 'Bounced' }));
    // A write-off and its reversal are not money.
    const off = ok(await k.account(raviId, 'write-offs', { amount: '10', reason: 'Old' }));
    ok(await k.account(raviId, `entries/${off.id}/reverse`, { reason: 'No' }));
    // Meena is left with 100 of credit from another kept cancel; 30 of it is handed back outside a bill.
    const e3 = await bill('1', { customer: meena });
    await cancel(e3.id, { money: 'keep', method: undefined });
    ok(await k.account(e2.customer.id, 'refunds', { amount: '30', method: 'card' }));
    // Another branch's bill is not this branch's.
    await k.make([k.line(rope)], {}, k.owner, se);

    // bills: A, B, C, D, e1, e2, e3 = 7. cancellations: d, e1, e2, y1, e3 = 5.
    // billPayments: cash 500 + 98 + 400 + 200 + 100 + 100 = 1398; upi 200; card 100; udhaar 300; credit 200.
    // udhaarReceived: cash 50, upi 120. udhaarReversed: cash 50 (Asha's) + 300 (Ravi's of yesterday) = 350.
    // cancelReturns: upi 400 (d), cash 300 (e2) + 700 (y1). creditHandedBack: card 30.
    // net: cash 1398 + 50 - 350 - 1000 = 98; upi 200 + 120 - 400 = -80; card 100 - 30 = 70.
    expect(await summary(today())).toEqual({
      date: today(),
      bills: 7,
      cancellations: 5,
      billPayments: { cash: '1398.00', upi: '200.00', card: '100.00', udhaar: '300.00', credit: '200.00' },
      short: '2.00',
      udhaarReceived: { cash: '50.00', upi: '120.00', card: '0.00' },
      udhaarReversed: { cash: '350.00', upi: '0.00', card: '0.00' },
      cancelReturns: { cash: '1000.00', upi: '400.00', card: '0.00' },
      cancelWrong: '0.00',
      creditHandedBack: { cash: '0.00', upi: '0.00', card: '30.00' },
      returnsGiven: { cash: '0.00', upi: '0.00', card: '0.00' },
      net: { cash: '98.00', upi: '-80.00', card: '70.00' },
      taken: '88.00',
    });
    // Yesterday is as it was: the cancel and the reversal of today are not in it.
    expect(await summary(daysAgo(1))).toEqual({
      date: daysAgo(1),
      bills: 2,
      cancellations: 0,
      billPayments: { cash: '700.00', upi: '0.00', card: '0.00', udhaar: '900.00', credit: '0.00' },
      short: '0.00',
      udhaarReceived: { cash: '300.00', upi: '0.00', card: '0.00' },
      udhaarReversed: none,
      cancelReturns: none,
      cancelWrong: '0.00',
      creditHandedBack: none,
      returnsGiven: none,
      net: { cash: '1000.00', upi: '0.00', card: '0.00' },
      taken: '1000.00',
    });
  });

  it("takes a cancellation's day in the shop's timezone", async () => {
    const b = await k.make([k.line(await k.item('Rope'))]);
    await cancel(b.id);
    // 19:00 UTC on the 1st is 00:30 on the 2nd in India, and still the 1st in London.
    await q("update bill set cancelled_at = '2026-05-01T19:00:00Z', bill_date = '2026-04-20'");
    expect((await summary('2026-05-02')).cancellations).toBe(1);
    expect((await summary('2026-05-02')).cancelReturns.cash).toBe('100.00');
    expect((await summary('2026-05-01')).cancellations).toBe(0);
    await q("update shop set timezone = 'Europe/London'");
    expect((await summary('2026-05-01')).cancellations).toBe(1);
    expect((await summary('2026-05-02')).cancellations).toBe(0);
  });
});

describe('a payment receipt again', () => {
  it('is the same receipt, marked as a copy, and says when the payment was reversed since', async () => {
    const rope = await k.item('Rope');
    const b = await k.make([k.line(rope, { qty: '5' })], { customer: k.person(), pay: { udhaar: '500' } });
    const id = b.customer.id;
    const paid = await k.pay(id, '200', 'upi');
    await k.pay(id, '100');
    const url = `/customers/${id}/entries/${paid.id}/receipt`;
    const se = await k.secondBranch();
    for (const perms of [['credit.receive'], ['bill.print']] as const) {
      const c = await k.staff(perms[0].replace('.', '-'), [...perms], [se]);
      expect(ok(await c.get(url))).toEqual({ ...paid, copy: true, reversed: false });
    }
    const nobody = await k.staff('nobody', ['customers.view', 'credit.manage', 'bill.history']);
    refused(await nobody.get(url), 'FORBIDDEN');

    ok(await k.account(id, `entries/${paid.id}/reverse`, { reason: 'Bounced' }));
    expect(ok(await k.owner.get(url))).toEqual({ ...paid, copy: true, reversed: true });

    // Only a payment has a receipt, and only under its own customer.
    const [udhaar] = await q("select id from customer_entry where type = 'bill'");
    refused(await k.owner.get(`/customers/${id}/entries/${udhaar!.id}/receipt`), 'NOT_FOUND');
    refused(await k.owner.get(`/customers/${await k.customerRow('9000000009', 'B')}/entries/${paid.id}/receipt`), 'NOT_FOUND');
    refused(await k.owner.get(`/customers/${id}/entries/nonsense/receipt`), 'NOT_FOUND');
  });

  it('is gone with a deleted customer', async () => {
    const b = await k.make([k.line(await k.item('Rope'))], { customer: k.person(), pay: { udhaar: '100' } });
    const paid = await k.pay(b.customer.id, '100');
    ok(await k.owner.del(`/customers/${b.customer.id}`), 204);
    refused(await k.owner.get(`/customers/${b.customer.id}/entries/${paid.id}/receipt`), 'NOT_FOUND');
  });
});

describe('the seven days to a date', () => {
  const week = async (date = today(), c = k.owner, branch = k.shop.branchId) => ok(await c.get(`/bills/week?date=${date}`, k.at(branch)));
  const takenOf = async (date: string, branch = k.shop.branchId) => {
    const net = ok(await k.owner.get(`/bills/summary?date=${date}`, k.at(branch))).net;
    return formatSignedMoney(BigInt(Math.round((Number(net.cash) + Number(net.upi) + Number(net.card)) * 100)));
  };

  it('gives each day what the day summary takes, oldest first, zero for a day without money', async () => {
    const rope = await k.item('Rope', { price: '100', stock: '500' });
    const se = await k.secondBranch();
    const ravi = k.person('9000000001', 'Ravi');
    // Yesterday: a cash sale of 500. Another branch sells too, which must not count.
    const sale = await k.make([k.line(rope, { qty: '5' })]);
    await backdate(sale.id, 1);
    await k.make([k.line(rope, { qty: '9' })], {}, k.owner, se);
    // Two days back: Ravi takes 300 on udhaar; three days back he pays 100 in cash.
    const udhaar = await k.make([k.line(rope, { qty: '3' })], { customer: ravi, pay: { udhaar: '300' } });
    await backdate(udhaar.id, 2);
    const paid = await k.pay(udhaar.customer.id, '100', 'cash');
    await q('update customer_entry set on_date = $2 where id = $1', [paid.id, daysAgo(3)]);
    // Four days back: a cash sale of 400, of which one is returned for 100 in cash on that day.
    const returned = await k.make([k.line(rope, { qty: '4' })]);
    await backdate(returned.id, 4);
    const state = ok(await k.owner.get(`/bills/${returned.id}/return`, k.at()));
    ok(await k.owner.post(`/bills/${returned.id}/returns`, {
      requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1', sellable: true }], reason: '', give: 'money', method: 'cash', outsideRules: false,
      seen: { value: '100.00', lowered: '0.00', give: '100.00', returns: state.returns.length },
    }, k.at()), 201);
    await q('update bill_return set return_date = $2 where bill_id = $1', [returned.id, daysAgo(4)]);
    // Today: a cash bill of 200, cancelled and given back in cash: the sale and its cancellation cancel out.
    const cancelled = await k.make([k.line(rope, { qty: '2' })]);
    await cancel(cancelled.id);

    const { days } = await week();
    expect(days.map((d: Body) => d.date)).toEqual([6, 5, 4, 3, 2, 1, 0].map(daysAgo));
    expect(days.map((d: Body) => d.taken)).toEqual(['0.00', '0.00', '300.00', '100.00', '0.00', '500.00', '0.00']);
    for (const d of days) expect(d.taken).toBe(await takenOf(d.date));
    // The other branch's 900 sold today is its own: it is in its week and not in this one.
    expect((await week(today(), k.owner, se)).days[6].taken).toBe('900.00');
  });

  it("gives the day summary the same figure as the day's bar, whatever moved that day", async () => {
    const rope = await k.item('Rope', { price: '100', stock: '500' });
    // Yesterday: a cash bill of 200 and one of 400.
    const old = await k.make([k.line(rope, { qty: '2' })]);
    const returned = await k.make([k.line(rope, { qty: '4' })]);
    await backdate(old.id, 1);
    await backdate(returned.id, 1);
    // Today: 500 sold, 300 on udhaar of which 50 is paid, 100 returned from the one and the other cancelled.
    await k.make([k.line(rope, { qty: '5' })]);
    const udhaar = await k.make([k.line(rope, { qty: '3' })], { customer: k.person(), pay: { udhaar: '300' } });
    await k.pay(udhaar.customer.id, '50', 'cash');
    const state = ok(await k.owner.get(`/bills/${returned.id}/return`, k.at()));
    ok(await k.owner.post(`/bills/${returned.id}/returns`, {
      requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1', sellable: true }], reason: '', give: 'money', method: 'cash', outsideRules: false,
      seen: { value: '100.00', lowered: '0.00', give: '100.00', returns: state.returns.length },
    }, k.at()), 201);
    await cancel(old.id);

    const summary = ok(await k.owner.get(`/bills/summary?date=${today()}`, k.at()));
    expect(summary.taken).toBe('250.00');
    const { days } = await week();
    expect(days.slice(5).map((d: Body) => d.taken)).toEqual(['600.00', summary.taken]);
  });

  it('needs bill.history', async () => {
    const clerk = await k.staff('clerk', ['bill.create', 'bill.cancel']);
    refused(await clerk.get(`/bills/week?date=${today()}`, k.at()), 'FORBIDDEN');
    refused(await k.owner.get('/bills/week?date=today', k.at()), 'VALIDATION');
  });
});
