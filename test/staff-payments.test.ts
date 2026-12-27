// Paying staff, advances, money paid back and let go: the money, the two figures, and who may see whose.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { billShop, ok, q, refused, type Body, type Kit } from './bill-kit.ts';
import { countDrawer } from './cash-kit.ts';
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
let ravi: string; // monthly 12000, here since November 2025
let bank: string;
beforeEach(async () => {
  k = await billShop(app);
  ravi = await add('Ravi Kumar');
  bank = (await q('select upi_account_id as id from branch where id = $1', [k.shop.branchId]))[0]!.id;
});

const main = () => k.shop.branchId;
const monthly = { kind: 'monthly', amount: '12000', daysOff: '4', holidaysPaid: true };
const daily = { kind: 'daily', amount: '600', daysOff: '0', holidaysPaid: false };
async function add(name: string, o: Body = {}): Promise<string> {
  const b = { requestKey: randomUUID(), name, branchId: main(), firstDay: '2025-11-01', rate: monthly, ...o };
  return ok(await k.owner.post('/people', b), 201).id;
}
const owes = async (id: string, due: string, advance = '0') =>
  ok(await k.owner.put(`/people/${id}/opening`, { due, advance, onDate: '2025-11-01' }), 204);
const day = async (back = 0) =>
  (await q("select ((now() at time zone 'Asia/Kolkata')::date - $1::int)::text as d", [back]))[0]!.d as string;
const cash = (amount: string) => ({ way: 'cash', accountId: null, amount });
const upi = (amount: string) => ({ way: 'upi', accountId: null, amount });

const payBody = async (kind: string, amount: string, o: Body = {}): Promise<Body> => ({
  requestKey: randomUUID(), kind, amount, date: await day(), parts: [cash(amount)], ...o,
});
const send = async (kind: string, amount: string, o: Body = {}, who: Client = k.owner, id = ravi, branch = main()) =>
  who.post(`/pay/people/${id}/payments`, await payBody(kind, amount, o), k.at(branch));
const done = async (kind: string, amount: string, o: Body = {}, who: Client = k.owner, id = ravi) =>
  ok(await send(kind, amount, o, who, id), 201);
const undo = (p: Body, o: Body = {}, who: Client = k.owner, branch = main()) =>
  who.post(`/pay/payments/${p.id}/undo`, { requestKey: randomUUID(), reason: 'Wrong amount', ...o }, k.at(branch));
const letGo = (amount: string, who: Client = k.owner, id = ravi, requestKey = randomUUID()) =>
  who.post(`/pay/people/${id}/let-go`, { requestKey, amount, reason: 'Left the town' });
const undoEntry = (id: string, who: Client = k.owner) => who.post(`/pay/entries/${id}/undo`, { requestKey: randomUUID(), reason: 'Came back' });

const next = async (id: string) => ok(await k.owner.get(`/pay/people/${id}/next`));
const confirmBody = async (id: string, o: Body = {}): Promise<Body> => ({ requestKey: randomUUID(), seen: (await next(id)).seen, lines: [], takeBack: '0', ...o });
const confirm = async (id: string, o: Body = {}, who: Client = k.owner) => who.post(`/pay/people/${id}/payslips`, await confirmBody(id, o), k.at());
const confirmed = async (id: string, o: Body = {}) => ok(await confirm(id, o), 201);
const withIt = async (amount: string, o: Body = {}) => ({ amount, date: await day(), parts: [cash(amount)], ...o });

const view = async (id = ravi, who: Client = k.owner, query = '') => ok(await who.get(`/people/${id}${query}`));
const figures = async (id = ravi) => {
  const p = await view(id);
  return [p.due, p.advance];
};
const entries = async (id = ravi) =>
  (await q("select kind, due::text as due, advance::text as advance from person_entry where person_id = $1 and kind <> 'opening' order by seq", [id])).map(
    (e) => [e.kind, e.due, e.advance],
  );
const linesOf = async (p: Body) =>
  (await q('select kind, amount::text as amount, account_id from cash_line where staff_payment_id = $1 order by seq', [p.id])).map(
    (l) => [l.kind, l.amount, l.account_id === null ? 'drawer' : l.account_id === bank ? 'bank' : 'other'],
  );
const count = async (table: string) => (await q(`select count(*)::int as n from ${table} where shop_id = $1`, [k.shop.shopId]))[0]!.n as number;
const book = async (who: Client) => ok(await who.post('/cashbook/lines/search', { kinds: ['staff_pay', 'staff_advance', 'staff_back'] }, k.at())).lines as Body[];

describe('paying', () => {
  it('pays by cash and bank out of the branch one works in, once, and is undone by opposite entries and lines', async () => {
    await owes(ravi, '100');
    const b = await payBody('pay', '80', { parts: [cash('50'), upi('30')], note: 'by hand', date: await day(1) });
    const post = () => k.owner.post(`/pay/people/${ravi}/payments`, b, k.at());
    const p = ok(await post(), 201);
    expect(ok(await post(), 201).id).toBe(p.id);
    expect(p.number).toMatch(/^MN\/SP[0-9]{4}\/0001$/);
    expect(p).toMatchObject({
      personId: ravi, personName: 'Ravi Kumar', kind: 'pay', amount: '80.00', toAdvance: '0.00', note: 'by hand', paidOn: await day(1),
      actorName: 'Owner', undone: null, belowZero: true, parts: [cash('50.00'), { way: 'upi', accountId: bank, amount: '30.00' }],
    });
    expect(await linesOf(p)).toEqual([['staff_pay', '-50.00', 'drawer'], ['staff_pay', '-30.00', 'bank']]);
    expect(await figures()).toEqual(['20.00', '0.00']);
    expect(ok(await k.owner.get(`/pay/payments/${p.id}`)).number).toBe(p.number);
    const [line] = await book(k.owner);
    expect([line!.ref, line!.note, line!.staffPaymentId, line!.personId, line!.canUndo]).toEqual([p.number, 'Ravi Kumar', p.id, ravi, false]);
    const why = refused(await k.owner.post(`/cashbook/lines/${line!.id}/undo`, { requestKey: randomUUID(), reason: 'x' }, k.at()), 'VALIDATION');
    expect(why.message).toContain('Undo the payment');

    // The drawer is counted: undoing must say whether the cash came back.
    await countDrawer(k.shop.shopId, k.shop.ownerId, main(), 0n);
    refused(await undo(p), 'CASH_QUESTION');
    const u = ok(await undo(p, { cashBack: 'now' }));
    expect(u.undone).toMatchObject({ reason: 'Wrong amount', by: 'Owner' });
    refused(await undo(p, { cashBack: 'now' }), 'VALIDATION');
    expect(await figures()).toEqual(['100.00', '0.00']);
    expect((await linesOf(p)).slice(2)).toEqual([['staff_pay_undone', '50.00', 'drawer'], ['staff_pay_undone', '30.00', 'bank']]);
    const log = (await q("select notes from activity_log where type = 'staff' and notes like 'Undid%'"))[0]!.notes as string;
    expect(log).toContain('Ravi Kumar');
    expect(log).not.toMatch(/80|50|30|SP/);
  });

  it('warns below zero and records cash from before a count, as for suppliers', async () => {
    await owes(ravi, '100');
    await countDrawer(k.shop.shopId, k.shop.ownerId, main(), 0n);
    const p = await done('pay', '40', { cash: 'before' });
    expect(await linesOf(p)).toEqual([['staff_pay', '-40.00', 'drawer'], ['already_counted', '40.00', 'drawer']]);
    expect((await done('pay', '10')).belowZero).toBe(true);
  });

  it('asks before paying more than is due, needs the right to give advances, and undoes both together', async () => {
    await owes(ravi, '100');
    const payer = await k.staff('payer', ['salary.view', 'salary.pay']);
    expect((await send('pay', '130', { anyway: true }, payer)).statusCode).toBe(403);
    const e = refused(await send('pay', '130'), 'MORE_THAN_DUE');
    expect(e.details).toEqual({ due: '100.00', advance: '30.00' });
    const p = await done('pay', '130', { anyway: true });
    expect(p.toAdvance).toBe('30.00');
    expect(await figures()).toEqual(['0.00', '30.00']);
    expect((await undo(p, {}, payer)).statusCode).toBe(403);
    ok(await undo(p));
    expect(await entries()).toEqual([['pay', '-100.00', '30.00'], ['pay_undone', '100.00', '-30.00']]);
    expect(await figures()).toEqual(['100.00', '0.00']);
    // Nothing due is no payment at all: it is an advance.
    await done('pay', '100');
    expect(refused(await send('pay', '5', { anyway: true }), 'VALIDATION').message).toContain('advance');
  });

  it('pays someone who has left, and not from an archived branch', async () => {
    await owes(ravi, '100');
    ok(await k.owner.post(`/people/${ravi}/left`, { lastDay: await day(2) }), 204);
    await done('pay', '100');
    await done('advance', '5');
    await done('back', '5');
    const second = await k.secondBranch();
    await q('update branch set archived_at = now() where id = $1', [second]);
    refused(await send('advance', '5', {}, k.owner, ravi, second), 'BRANCH_NOT_ALLOWED');
  });

  it('keeps a payment to someone who had left in the month it was made', async () => {
    const unpriced = await add('Kiran', { rate: undefined });
    for (const id of [ravi, unpriced]) {
      await owes(id, '100');
      ok(await k.owner.post(`/people/${id}/left`, { lastDay: '2025-11-30' }), 204);
      await done('pay', '100', {}, k.owner, id);
    }
    const month = ok(await k.owner.get(`/pay?month=${(await day()).slice(0, 7)}`));
    expect(month.people.map((p: Body) => [p.name, p.kind, p.paid])).toEqual([['Kiran', 'monthly', '100.00'], ['Ravi Kumar', 'monthly', '100.00']]);
    expect(month.totals.paid).toBe('200.00');
  });

  it('undoes a payment only from its own branch, unless that one is archived', async () => {
    await owes(ravi, '100');
    const second = await k.secondBranch();
    const p = ok(await send('pay', '10', {}, k.owner, ravi, second), 201);
    expect((await undo(p)).statusCode).toBe(404);
    await q('update branch set archived_at = now() where id = $1', [second]);
    ok(await undo(p));
  });
});

describe('advances', () => {
  it('asks above a month of pay, for daily pay thirty days, and not without a rate', async () => {
    await done('advance', '12000');
    const e = refused(await send('advance', '1'), 'BIG_ADVANCE');
    expect(e.details).toEqual({ advance: '12001.00', month: '12000.00' });
    await done('advance', '1', { bigAdvance: true });
    expect(await figures()).toEqual(['0.00', '12001.00']);

    const sita = await add('Sita', { rate: daily });
    await done('advance', '18000', {}, k.owner, sita);
    expect(refused(await send('advance', '1', {}, k.owner, sita), 'BIG_ADVANCE').details.month).toBe('18000.00');
    const unpriced = await add('Kiran', { rate: undefined });
    await done('advance', '99999', {}, k.owner, unpriced);

    const giver = await k.staff('giver', ['advance.view', 'advance.approve']);
    // A question would let amounts tried out tell the pay, so they are not asked.
    await done('advance', '1', {}, giver);
  });

  it('asks the same of the advance part of paying too much', async () => {
    await owes(ravi, '100');
    refused(await send('pay', '12101', { anyway: true }), 'BIG_ADVANCE');
    expect((await done('pay', '12101', { anyway: true, bigAdvance: true })).toAdvance).toBe('12001.00');
  });

  it('takes back money and lets an advance go, never more than is open, and keeps undos possible', async () => {
    expect(refused(await send('back', '1'), 'VALIDATION').message).toContain('no advance');
    const a = await done('advance', '500');
    refused(await send('back', '501'), 'VALIDATION');
    refused(await letGo('501'), 'VALIDATION');
    const back = await done('back', '200', { parts: [upi('200')] });
    expect(await linesOf(back)).toEqual([['staff_back', '200.00', 'bank']]);
    expect((await linesOf(a))[0]).toEqual(['staff_advance', '-500.00', 'drawer']);
    const key = randomUUID();
    const gone = ok(await letGo('300', k.owner, ravi, key), 201);
    expect(ok(await letGo('300', k.owner, ravi, key), 201).id).toBe(gone.id);
    expect(await figures()).toEqual(['0.00', '0.00']);
    expect(refused(await undo(a), 'VALIDATION').message).toContain('paid back or let go');

    const [entry] = await q("select id from person_entry where person_id = $1 and kind = 'advance'", [ravi]);
    expect((await undoEntry(entry!.id)).statusCode).toBe(404);
    ok(await undoEntry(gone.id), 204);
    refused(await undoEntry(gone.id), 'VALIDATION');
    ok(await undo(back));
    ok(await undo(a));
    expect(await figures()).toEqual(['0.00', '0.00']);
    expect((await entries()).map((e) => e[0])).toEqual(['advance', 'back', 'let_go', 'let_go_undone', 'back_undone', 'advance_undone']);
    const notes = (await q("select notes from activity_log where type = 'staff' and notes not like 'Added%'")).map((r) => r.notes).join(' ');
    expect(notes).toContain('Ravi Kumar');
    expect(notes).not.toMatch(/500|300|200/);
  });

  it('refuses to undo an advance that a payslip took back since, and names it', async () => {
    const a = await done('advance', '500');
    const slip = await confirmed(ravi, { takeBack: '500' });
    expect(refused(await undo(a), 'VALIDATION').message).toContain(slip.number);
  });
});

describe('confirm and pay', () => {
  it('writes the payslip and the payment together, and once', async () => {
    const b = await confirmBody(ravi, { pay: await withIt('5000') });
    const post = () => k.owner.post(`/pay/people/${ravi}/payslips`, b, k.at());
    const made = ok(await post(), 201);
    const again = ok(await post(), 201);
    expect([again.id, again.payment.id]).toEqual([made.id, made.payment.id]);
    expect(made).toMatchObject({ toPay: '12000.00', paid: '5000.00', payment: { number: expect.stringContaining('/SP'), belowZero: false } });
    expect([await count('payslip'), await count('staff_payment'), await count('cash_line')]).toEqual([1, 1, 1]);
    expect((await entries()).map((e) => e[0])).toEqual(['payslip', 'pay']);
  });

  it('leaves no payslip when the payment is refused, and uses no number', async () => {
    refused(await confirm(ravi, { pay: await withIt('12001') }), 'MORE_THAN_DUE');
    refused(await confirm(ravi, { pay: await withIt('100', { parts: [cash('99')] }) }), 'VALIDATION');
    expect([await count('payslip'), await count('person_entry'), await count('staff_payment')]).toEqual([0, 0, 0]);
    expect((await confirmed(ravi)).number).toMatch(/0001$/);
  });

  it('pays more than due with it, and the advance can be undone though that payslip took money back', async () => {
    await owes(ravi, '0', '100');
    const made = await confirmed(ravi, { takeBack: '100', pay: await withIt('12000', { anyway: true }) });
    expect(await figures()).toEqual(['0.00', '100.00']);
    ok(await undo(made.payment));
    expect(await figures()).toEqual(['11900.00', '0.00']);
  });

  it('needs the right to pay, the branch, and an undone payment before the payslip', async () => {
    const boss = await k.staff('boss', ['salary.view', 'salary.edit']);
    expect((await confirm(ravi, { pay: await withIt('1') }, boss)).statusCode).toBe(403);
    refused(await k.owner.post(`/pay/people/${ravi}/payslips`, await confirmBody(ravi, { pay: await withIt('1') })), 'BRANCH_NOT_ALLOWED');
    const made = await confirmed(ravi, { pay: await withIt('12000') });
    const slipUndo = () => k.owner.post(`/pay/payslips/${made.id}/undo`, { requestKey: randomUUID(), reason: 'wrong' });
    expect(refused(await slipUndo(), 'VALIDATION').message).toContain('Undo a payment first');
    ok(await undo(made.payment));
    ok(await slipUndo());
  });

  it('counts the oldest payslips as paid first', async () => {
    await owes(ravi, '50');
    const nov = await confirmed(ravi);
    const dec = await confirmed(ravi);
    const paid = async () => Promise.all([nov, dec].map(async (s) => ok(await k.owner.get(`/pay/payslips/${s.id}`)).paid));
    expect(await paid()).toEqual(['0.00', '0.00']);
    await done('pay', '12050');
    expect(await paid()).toEqual(['12000.00', '0.00']);
    await done('pay', '7000');
    expect(await paid()).toEqual(['12000.00', '7000.00']);
  });
});

describe('who may, and who sees whose', () => {
  it('asks for the right of each kind, and nobody but the owner touches their own', async () => {
    await owes(ravi, '100', '100');
    const none = await k.staff('none', ['salary.view', 'salary.edit']);
    expect((await send('pay', '1', {}, none)).statusCode).toBe(403);
    const payer = await k.staff('payer', ['salary.view', 'salary.pay']);
    expect((await send('advance', '1', {}, payer)).statusCode).toBe(403);
    expect((await send('back', '1', {}, payer)).statusCode).toBe(403);
    expect((await letGo('1', payer)).statusCode).toBe(403);
    const blind = await k.staff('blind', ['advance.approve']);
    expect((await send('advance', '1', {}, blind)).statusCode).toBe(403);
    const giver = await k.staff('giver', ['advance.view', 'advance.approve']);
    const a = await done('advance', '1', {}, giver);
    expect(ok(await giver.get(`/pay/payments/${a.id}`)).kind).toBe('advance');
    expect((await send('pay', '1', {}, giver)).statusCode).toBe(403);
    const p = await done('pay', '1', {}, payer);
    expect((await giver.get(`/pay/payments/${p.id}`)).statusCode).toBe(403);
    expect((await undo(p, {}, giver)).statusCode).toBe(403);
    expect((await undo(a, {}, payer)).statusCode).toBe(403);

    const all: PermissionKey[] = ['salary.view', 'salary.edit', 'salary.pay', 'advance.view', 'advance.approve'];
    const meena = await k.staff('meena', all);
    const [{ id: login }] = await q("select id from app_user where user_id = 'meena'");
    const own = await add('Meena', { appUserId: login });
    await owes(own, '100', '100');
    const theirs = await done('advance', '1', {}, k.owner, own);
    const gone = ok(await letGo('1', k.owner, own), 201);
    for (const r of [
      await send('pay', '1', {}, meena, own),
      await send('advance', '1', {}, meena, own),
      await send('back', '1', {}, meena, own),
      await undo(theirs, {}, meena),
      await letGo('1', meena, own),
      await undoEntry(gone.id, meena),
    ]) {
      expect(r.statusCode, r.body).toBe(403);
    }
  });

  it('shows names in the cash book only by right, and lets the others see amounts', async () => {
    await owes(ravi, '100');
    const p = await done('pay', '10');
    const a = await done('advance', '20');
    const seen = async (perms: PermissionKey[], userId: string) => {
      const who = await k.staff(userId, ['cashbook.view', ...perms]);
      return Object.fromEntries((await book(who)).map((l) => [l.ref, [l.note, l.personId]]));
    };
    const hidden = ['', null];
    const shown = ['Ravi Kumar', ravi];
    expect(await seen([], 'manager')).toEqual({ [p.number]: hidden, [a.number]: hidden });
    expect(await seen(['advance.view'], 'adv')).toEqual({ [p.number]: hidden, [a.number]: shown });
    expect(await seen(['salary.view'], 'sal')).toEqual({ [p.number]: shown, [a.number]: shown });
  });

  it("lists a person's payslips, payments and advances let go, by right", async () => {
    await owes(ravi, '0', '50');
    const slip = await confirmed(ravi);
    const p = await done('pay', '10', { parts: [cash('6'), upi('4')], note: 'part' });
    const a = await done('advance', '20');
    const gone = ok(await letGo('5'), 201);
    ok(await undoEntry(gone.id), 204);
    const all = await view();
    expect(all.payslips).toEqual([
      { id: slip.id, number: slip.number, kind: 'monthly', from: '2025-11-01', to: '2025-11-30', madeAt: slip.madeAt, toPay: '12000.00', takenBack: '0.00', undone: false },
    ]);
    expect(all.payments.map((x: Body) => x.id)).toEqual([a.id, p.id]);
    expect(all.payments[1]).toEqual({ id: p.id, number: p.number, kind: 'pay', paidOn: await day(), amount: '10.00', toAdvance: '0.00', ways: ['cash', 'upi'], note: 'part', undone: false });
    expect(all.advancesLetGo).toEqual([{ id: gone.id, amount: '5.00', onDate: await day(), note: 'Left the town', undone: true }]);
    expect(all.older).toBeUndefined();

    const some = await view(ravi, await k.staff('adv', ['advance.view']));
    expect([some.payslips, some.payments.map((x: Body) => x.id), some.advancesLetGo.length]).toEqual([undefined, [a.id], 1]);
    const manager = await view(ravi, await k.staff('mgr', ['staff.manage']));
    expect([manager.payslips, manager.payments, manager.advancesLetGo]).toEqual([undefined, undefined, undefined]);

    await q(
      `insert into staff_payment (shop_id, branch_id, person_id, number, kind, paid_on, amount, actor_name, created_at)
       select shop_id, branch_id, person_id, 'X' || n, 'advance', '2025-11-05', 1, 'x', now() from staff_payment, generate_series(1, 59) n where id = $1`,
      [a.id],
    );
    const long = await view();
    expect([long.payments.length, long.older]).toEqual([60, true]);
    const whole = await view(ravi, k.owner, '?all=true');
    expect([whole.payments.length, whole.older]).toEqual([61, undefined]);
  });
});
