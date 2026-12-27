import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client, type Reply } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let shop: Awaited<ReturnType<typeof seedShop>>;
let owner: Client;
beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
});
afterEach(() => vi.useRealTimers());

function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply, status: number, code: string) => {
  expect([r.statusCode, JSON.parse(r.body).error?.code], r.body).toEqual([status, code]);
  return JSON.parse(r.body).error as { message: string; details?: any };
};
const login = async (userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) => {
  const id = await seedStaff(shop.shopId, { userId, perms, branchIds });
  return { id, c: await loginAs(app, 'acme', userId) };
};

const monthly = { kind: 'monthly', amount: '12000', daysOff: '4', holidaysPaid: true };
const daily = { kind: 'daily', amount: '600', daysOff: '0', holidaysPaid: false };
async function add(o: { firstDay?: string; rate?: object; advance?: string; name?: string } = {}) {
  const { firstDay = '2025-11-01', rate = monthly, advance, name = 'Ravi Kumar' } = o;
  const opening = advance ? { opening: { due: '0', advance, onDate: firstDay } } : {};
  const r = await owner.post('/people', { requestKey: randomUUID(), name, branchId: shop.branchId, firstDay, rate, ...opening });
  return body(r, 201).id as string;
}
const day = (month: string, n: number) => `${month}-${String(n).padStart(2, '0')}`;
async function mark(id: string, month: string, from: number, to: number, what: string) {
  for (let n = from; n <= to; n++) {
    await asSuperuser(
      'insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) values ($1, $2, $3, $4, $5, \'x\') on conflict (shop_id, person_id, day) do update set mark = $5',
      [shop.shopId, id, day(month, n), shop.branchId, what],
    );
  }
}

const next = async (id: string, query = '', c = owner) => body(await c.get(`/pay/people/${id}/next${query}`), 200);
type Extra = { lines?: object[]; takeBack?: string; early?: boolean; correctionOnly?: boolean; to?: string; pay?: object; requestKey?: string };
const confirmBody = (seen: any, extra: Extra = {}) => ({ requestKey: randomUUID(), seen, lines: [], takeBack: '0', ...extra });
const confirm = async (id: string, extra: Extra = {}, c = owner) => {
  const n = await next(id, extra.to ? `?to=${extra.to}` : '');
  return c.post(`/pay/people/${id}/payslips`, confirmBody(n.seen, extra));
};
const made = async (id: string, extra: Extra = {}) => body(await confirm(id, extra), 201);
const figures = async (id: string) =>
  (await asSuperuser('select coalesce(sum(due), 0)::numeric(12,2)::text as due, coalesce(sum(advance), 0)::numeric(12,2)::text as advance from person_entry where person_id = $1', [id]))[0];
const count = async (table: string) => Number((await asSuperuser(`select count(*) as n from ${table}`))[0]!.n);
const undo = (slipId: string, c = owner) => c.post(`/pay/payslips/${slipId}/undo`, { requestKey: randomUUID(), reason: 'wrong' });
const settle = (slipId: string, as: string, amount: string, reason = 'agreed', c = owner) =>
  c.post(`/pay/payslips/${slipId}/difference`, { requestKey: randomUUID(), as, amount, reason });
const undoSettled = (id: string) => owner.post(`/pay/settled/${id}/undo`, { requestKey: randomUUID(), reason: 'wrong' });
const open = async (id: string) => (await next(id)).corrections.map((c: any) => c.amount);
const pay = (id: string, amount: string) =>
  asSuperuser("insert into person_entry (shop_id, person_id, branch_id, kind, due, advance, on_date, actor_name) values ($1, $2, $3, 'pay', $4, 0, '2026-01-05', 'x')", [shop.shopId, id, shop.branchId, amount]);

// November 2025 confirmed with four days off, then the 30th changed to a day off: 400 too much was counted.
async function novemberThenMark(advance?: string) {
  const id = await add({ advance });
  await mark(id, '2025-11', 1, 4, 'off');
  await mark(id, '2025-11', 5, 30, 'present');
  const nov = await made(id);
  await mark(id, '2025-11', 30, 30, 'off');
  return { id, nov };
}
const correction = (slipId: string, amount: string) => ({ kind: 'correction', forPayslipId: slipId, reason: '', amount });

describe('confirming a payslip', () => {
  it('writes the form of the design as written, with its entries', async () => {
    const { id, nov } = await novemberThenMark('5000');
    await mark(id, '2025-12', 1, 5, 'off');
    await mark(id, '2025-12', 6, 6, 'half');
    await mark(id, '2025-12', 7, 28, 'present');

    const n = await next(id);
    expect(n).toMatchObject({
      period: { kind: 'monthly', month: '2025-12', from: '2025-12-01', to: '2025-12-31', early: false },
      facts: { unmarked: 3, paidOff: '4', beyond: '1.5', salary: '12000.00', deduction: '580.65', earned: '11419.35' },
      corrections: [{ payslipId: nov.id, number: nov.number, amount: '-400.00', why: [{ day: '2025-11-30', was: 'present', now: 'off' }] }],
      due: '12000.00',
      advance: '5000.00',
    });
    const before = await figures(id);
    const slip = await made(id, { lines: [correction(nov.id, '-400'), { kind: 'extra', reason: 'Festival bonus', amount: '1000' }], takeBack: '2000' });
    expect(slip).toMatchObject({
      number: expect.stringMatching(/\/PS2526\/0002$|\/PS\d{4}\/0002$/),
      name: 'Ravi Kumar',
      rounding: '-0.35',
      total: '12019.00',
      takenBack: '2000.00',
      toPay: '10019.00',
      advanceLeft: '3000.00',
      lines: [
        { kind: 'correction', forPayslipId: nov.id, number: nov.number, amount: '-400.00' },
        { kind: 'extra', reason: 'Festival bonus', amount: '1000.00' },
      ],
    });
    const [entry] = await asSuperuser("select due::text, advance::text from person_entry where payslip_id = $1", [slip.id]);
    expect(entry).toEqual({ due: '10019.00', advance: '-2000.00' });
    expect(await figures(id)).toEqual({ due: (Number(before!.due) + 10019).toFixed(2), advance: '3000.00' });
    expect(await open(id)).toEqual([]);
    // The older payslip says which later one put it right.
    expect(body(await owner.get(`/pay/payslips/${nov.id}`), 200).later).toEqual([{ payslipId: slip.id, number: slip.number, amount: '-400.00' }]);

    const read = async () => (await owner.get(`/pay/payslips/${slip.id}`)).body;
    const first = await read();
    await mark(id, '2025-12', 7, 10, 'off');
    body(await owner.put(`/people/${id}/rates`, { from: '2025-12-01', ...monthly, amount: '20000' }), 204);
    body(await owner.patch(`/people/${id}`, { version: 1, name: 'Ravi K' }), 200);
    expect(await read()).toBe(first);

    const notes = (await asSuperuser("select notes from activity_log where type = 'staff' and notes like '%payslip%'")).map((r) => r.notes);
    expect(notes).toContain(`Confirmed payslip ${slip.number} of Ravi Kumar for December 2025.`);
    expect(notes.join(' ')).not.toMatch(/\d\.\d\d|10019|12019/);
  });

  it('takes months in order, asks before a month is over and then pays it in full, once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-10T06:00:00Z'));
    owner = await loginAs(app, 'acme', 'owner');
    const id = await add({ firstDay: '2025-12-01' });
    expect((await next(id)).period.month).toBe('2025-12');
    await made(id);

    const n = await next(id);
    expect(n.period).toMatchObject({ month: '2026-01', early: true });
    error(await owner.post(`/pay/people/${id}/payslips`, confirmBody(n.seen)), 409, 'MONTH_NOT_OVER');
    const sent = confirmBody(n.seen, { early: true });
    const slip = body(await owner.post(`/pay/people/${id}/payslips`, sent), 201);
    expect(slip.toPay).toBe('12000.00');
    expect(body(await owner.post(`/pay/people/${id}/payslips`, sent), 201).id).toBe(slip.id);
    expect(await count('payslip')).toBe(2);
    expect((await next(id)).period).toBeNull();
    // Someone who still has the figures of the month just confirmed is shown the new ones.
    const e = error(await owner.post(`/pay/people/${id}/payslips`, confirmBody(n.seen, { early: true })), 409, 'PAY_CHANGED');
    expect(e.details.next.period).toBeNull();
    const none = await confirm(id);
    expect(error(none, 400, 'VALIDATION').message).toMatch(/nothing to make a payslip for/);
  });

  it('refuses figures that have changed, giving the new ones', async () => {
    const id = await add({ firstDay: '2025-12-01' });
    const n = await next(id);
    await mark(id, '2025-12', 1, 5, 'off');
    const e = error(await owner.post(`/pay/people/${id}/payslips`, confirmBody(n.seen)), 409, 'PAY_CHANGED');
    expect(e.details.next.facts.earned).toBe('11612.90');
    expect(await count('payslip')).toBe(0);
  });

  it('refuses lines, deductions and take backs beyond their limits', async () => {
    const { id, nov } = await novemberThenMark('500');
    const refused = async (extra: Extra, say: RegExp) => expect(error(await confirm(id, extra), 400, 'VALIDATION').message).toMatch(say);
    await refused({ takeBack: '501' }, /500\.00/);
    await refused({ takeBack: '101', lines: [{ kind: 'deduction', reason: 'Breakage', amount: '-11900' }] }, /100\.00/);
    await refused({ lines: [{ kind: 'deduction', reason: 'Breakage', amount: '-12001' }] }, /below zero/);
    await refused({ lines: Array.from({ length: 11 }, () => ({ kind: 'extra', reason: 'x', amount: '1' })) }, /up to 10/);
    await refused({ lines: [{ kind: 'extra', reason: ' ', amount: '1' }] }, /reason/);
    await refused({ lines: [{ kind: 'extra', reason: 'x', amount: '-1' }] }, /above zero/);
    await refused({ lines: [correction(nov.id, '-400.01')] }, /-400\.00/);
    await refused({ lines: [correction(nov.id, '400')] }, /-400\.00/);
    await refused({ lines: [correction(nov.id, '-1'), correction(nov.id, '-1')] }, /once/);
    expect(await count('payslip')).toBe(1);
  });

  it('runs a daily period to any day, then from the day after', async () => {
    const id = await add({ firstDay: '2025-12-01', rate: daily });
    await mark(id, '2025-12', 1, 5, 'present');
    await mark(id, '2025-12', 6, 6, 'half');
    await mark(id, '2025-12', 7, 7, 'off');
    const n = await next(id, '?to=2025-12-07');
    expect(n).toMatchObject({ period: { kind: 'daily', from: '2025-12-01', to: '2025-12-07' }, facts: { earned: '3300.00', unmarked: 0 } });
    const slip = await made(id, { to: '2025-12-07' });
    expect(slip).toMatchObject({ kind: 'daily', from: '2025-12-01', to: '2025-12-07', toPay: '3300.00' });
    expect((await next(id)).period.from).toBe('2025-12-08');
    error(await owner.get(`/pay/people/${id}/next?to=2025-12-07`), 400, 'VALIDATION');
    error(await owner.get(`/pay/people/${id}/next?to=2999-01-01`), 400, 'VALIDATION');
  });

  it('tells a second person confirming the same daily days that they changed', async () => {
    const id = await add({ firstDay: '2025-12-01', rate: daily });
    await mark(id, '2025-12', 1, 5, 'present');
    const { seen } = await next(id, '?to=2025-12-05');
    const post = () => owner.post(`/pay/people/${id}/payslips`, confirmBody(seen, { to: '2025-12-05' }));
    body(await post(), 201);
    expect(error(await post(), 409, 'PAY_CHANGED').details.next.period.from).toBe('2025-12-06');
  });
});

describe('differences', () => {
  it('takes a part and offers the rest; nothing let go is offered, also when the mark is put back', async () => {
    const { id, nov } = await novemberThenMark();
    await made(id, { lines: [correction(nov.id, '-200')] });
    expect(await open(id)).toEqual(['-200.00']);
    // Put back, the 200 taken for that day is theirs again.
    await mark(id, '2025-11', 30, 30, 'present');
    expect(await open(id)).toEqual(['200.00']);
    await mark(id, '2025-11', 30, 30, 'off');
    error(await settle(nov.id, 'let_go', '-200', ''), 400, 'VALIDATION');
    error(await settle(nov.id, 'let_go', '-200.01'), 400, 'VALIDATION');
    const { settledId } = body(await settle(nov.id, 'let_go', '-200'), 201);
    expect(await open(id)).toEqual([]);
    await mark(id, '2025-11', 30, 30, 'present');
    expect(await open(id)).toEqual(['200.00']);
    // Without a part taken in, letting go and putting back leaves nothing to offer.
    const other = await add({ name: 'Asha' });
    await mark(other, '2025-11', 1, 4, 'off');
    const slip = await made(other);
    await mark(other, '2025-11', 30, 30, 'off');
    body(await settle(slip.id, 'let_go', '-400'), 201);
    await mark(other, '2025-11', 30, 30, 'present');
    expect(await open(other)).toEqual([]);
    expect(body(await owner.get(`/pay/payslips/${nov.id}`), 200).settled).toMatchObject([{ id: settledId, kind: 'let_go', amount: '-200.00', undone: false }]);
  });

  it('gets back what was paid too much after leaving, and offers the rest to someone who comes back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-10T06:00:00Z'));
    owner = await loginAs(app, 'acme', 'owner');
    const id = await add({ firstDay: '2026-01-01' });
    const slip = await made(id, { early: true });
    vi.setSystemTime(new Date('2026-01-20T06:00:00Z'));
    owner = await loginAs(app, 'acme', 'owner');
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-01-15' }), 204);
    expect(await open(id)).toEqual(['-6193.55']);

    const { settledId } = body(await settle(slip.id, 'advance', '-6193.55'), 201);
    expect(await figures(id)).toEqual({ due: '12000.00', advance: '6193.55' });
    expect(await open(id)).toEqual([]);
    expect(error(await undo(slip.id), 400, 'VALIDATION').message).toMatch(/Undo that first/);

    body(await owner.post(`/people/${id}/back`, { firstDay: '2026-01-20' }), 204);
    expect(await open(id)).toEqual(['4645.16']);
    const n = await next(id);
    expect(n.period).toBeNull();
    // A payslip of its own for the correction, with the advance taken back from it.
    error(await owner.post(`/pay/people/${id}/payslips`, confirmBody(n.seen)), 400, 'VALIDATION');
    error(await owner.post(`/pay/people/${id}/payslips`, confirmBody(n.seen, { correctionOnly: true })), 400, 'VALIDATION');
    const own = await made(id, { correctionOnly: true, lines: [correction(slip.id, '4645.16')], takeBack: '4000' });
    expect(own).toMatchObject({ kind: 'correction', from: null, to: null, facts: { earned: '0.00' }, total: '4645.00', toPay: '645.00' });

    const e = error(await undoSettled(settledId), 400, 'VALIDATION');
    expect(e.message).toContain(own.number);
    body(await undo(own.id), 200);
    expect(await open(id)).toEqual(['4645.16']);
    body(await undoSettled(settledId), 200);
    expect(await figures(id)).toEqual({ due: '12000.00', advance: '0.00' });
    expect(await open(id)).toEqual(['-1548.39']);
    error(await undoSettled(settledId), 400, 'VALIDATION');
  });
});

describe('undoing a payslip', () => {
  it('undoes only the latest, not while more was paid than would be due; the next covers the same days', async () => {
    const id = await add({ advance: '1000' });
    const nov = await made(id);
    const dec = await made(id, { takeBack: '1000' });
    expect(error(await undo(nov.id), 400, 'VALIDATION').message).toContain(dec.number);
    await pay(id, '-12500');
    expect(error(await undo(dec.id), 400, 'VALIDATION').message).toMatch(/payment/);
    await pay(id, '1500'); // as if 1,500 of that payment were undone
    const undone = body(await undo(dec.id), 200);
    expect(undone.undone).toMatchObject({ reason: 'wrong', by: expect.any(String) });
    expect(await figures(id)).toEqual({ due: '1000.00', advance: '1000.00' });
    expect((await next(id)).period.month).toBe('2025-12');
    error(await undo(dec.id), 400, 'VALIDATION');
    await made(id);
  });
});

describe('the month', () => {
  it('lists each person with their figures, and totals over those shown', async () => {
    const { id } = await novemberThenMark('5000');
    await add({ name: 'Asha', firstDay: '2025-12-01', rate: daily });
    const nov = body(await owner.get('/pay?month=2025-11'), 200);
    expect(nov.people).toMatchObject([{ id, name: 'Ravi Kumar', kind: 'monthly', earned: '12000.00', difference: '-400.00', unmarked: 0, due: '12000.00', advance: '5000.00' }]);
    const dec = body(await owner.get('/pay?month=2025-12'), 200);
    expect(dec.people.map((p: any) => [p.name, p.earned, p.next.kind, p.payslips.length])).toEqual([
      ['Asha', '0.00', 'daily', 0],
      ['Ravi Kumar', '12000.00', 'monthly', 0],
    ]);
    expect(dec.totals).toEqual({ earned: '12000.00', takenBack: '0.00', paid: '0.00', due: '12000.00', advance: '5000.00', difference: '-400.00' });
    error(await owner.get('/pay?month=2999-01'), 400, 'VALIDATION');
  });

  it('tells two people of one name apart by branch and phone', async () => {
    const id = await add();
    await asSuperuser("update person set phone = '9876543210' where id = $1", [id]);
    const [{ name }] = await asSuperuser('select name from branch where id = $1', [shop.branchId]);
    expect(body(await owner.get('/pay?month=2025-11'), 200).people).toMatchObject([{ id, branchName: name, phone: '9876543210' }]);
  });

  it('keeps someone with a payslip in a month without a counted day in it', async () => {
    const id = await add();
    await mark(id, '2025-11', 1, 5, 'off');
    const nov = await made(id);
    await mark(id, '2025-11', 5, 5, 'present');
    await asSuperuser("update person_stint set to_day = '2025-11-30' where person_id = $1", [id]);
    const slip = await made(id, { correctionOnly: true, lines: [correction(nov.id, '400')] });
    const month = (await asSuperuser("select to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM') as m"))[0]!.m;
    expect(body(await owner.get(`/pay?month=${month}`), 200).people).toMatchObject([{ id, kind: 'monthly', earned: '0.00', payslips: [{ id: slip.id }] }]);
  });
});

describe('what is still open', () => {
  const thisMonth = async () => (await asSuperuser("select to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM') as m"))[0]!.m as string;
  const rows = async (month: string) => body(await owner.get(`/pay?month=${month}`), 200).people;

  it('keeps someone who left while pay is to confirm, or something is due or an advance open', async () => {
    const id = await add({ advance: '1000' });
    body(await owner.post(`/people/${id}/left`, { lastDay: '2025-11-28' }), 204);
    const month = await thisMonth();
    expect(await rows(month)).toMatchObject([{ id, left: true, next: { kind: 'monthly', month: '2025-11' } }]);
    expect(await rows('2025-10')).toEqual([]);
    await made(id, { takeBack: '1000' });
    expect(await rows(month)).toMatchObject([{ id, next: null, due: '10200.00' }]);
    await pay(id, '-10200');
    expect(await rows(month)).toEqual([]);
    await asSuperuser("insert into person_entry (shop_id, person_id, branch_id, kind, due, advance, on_date, actor_name) values ($1, $2, $3, 'opening', 0, 500, '2025-11-01', 'x')", [shop.shopId, id, shop.branchId]);
    expect(await rows(month)).toMatchObject([{ id, advance: '500.00' }]);
  });

  it('counts the open differences, also when they add up to zero', async () => {
    const id = await add({ rate: daily });
    await mark(id, '2025-11', 1, 1, 'present');
    await mark(id, '2025-11', 2, 2, 'off');
    await made(id, { to: '2025-11-01' });
    await made(id, { to: '2025-11-02' });
    await mark(id, '2025-11', 1, 1, 'off');
    await mark(id, '2025-11', 2, 2, 'present');
    expect(await rows(await thisMonth())).toMatchObject([{ id, difference: '0.00', differences: 2 }]);
  });
});

describe('rights', () => {
  it('reads with salary.view, writes with salary.edit too, never one\'s own, only one\'s branches', async () => {
    const id = await add({ firstDay: '2025-12-01' });
    const none = await login('none', ['attendance.view', 'advance.view']);
    const viewer = await login('viewer', ['salary.view']);
    const editor = await login('editor', ['salary.edit']);
    const both = await login('both', ['salary.view', 'salary.edit']);
    error(await none.c.get('/pay?month=2025-12'), 403, 'FORBIDDEN');
    error(await none.c.get(`/pay/people/${id}/next`), 403, 'FORBIDDEN');
    const n = await next(id, '', viewer.c);
    error(await viewer.c.post(`/pay/people/${id}/payslips`, confirmBody(n.seen)), 403, 'FORBIDDEN');
    error(await editor.c.post(`/pay/people/${id}/payslips`, confirmBody(n.seen)), 403, 'FORBIDDEN');

    await asSuperuser('update person set app_user_id = $1 where id = $2', [both.id, id]);
    error(await both.c.post(`/pay/people/${id}/payslips`, confirmBody(n.seen)), 403, 'FORBIDDEN');
    const slip = await made(id);
    error(await undo(slip.id, both.c), 403, 'FORBIDDEN');
    error(await settle(slip.id, 'let_go', '1', 'x', both.c), 403, 'FORBIDDEN');

    const [{ id: far }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Far', 'FR') returning id", [shop.shopId]);
    const away = await login('away', ['salary.view', 'salary.edit'], [far]);
    error(await away.c.get(`/pay/people/${id}/next`), 404, 'NOT_FOUND');
    error(await away.c.get(`/pay/payslips/${slip.id}`), 404, 'NOT_FOUND');
    error(await undo(slip.id, away.c), 404, 'NOT_FOUND');
    expect(body(await away.c.get('/pay?month=2025-12'), 200).people).toEqual([]);
  });
});
