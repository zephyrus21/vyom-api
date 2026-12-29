// A staff member's own page: only the person linked to their own login, read only, and only while the shop allows it.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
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

function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply, status: number, code: string) => {
  expect([r.statusCode, JSON.parse(r.body).error?.code], r.body).toEqual([status, code]);
  return JSON.parse(r.body).error.message as string;
};

const monthly = { kind: 'monthly', amount: '12000', daysOff: '4', holidaysPaid: true };
const daily = { kind: 'daily', amount: '600', daysOff: '0', holidaysPaid: false };
const at = () => ({ 'x-branch-id': shop.branchId });
const day = async (back = 0) =>
  (await asSuperuser("select ((now() at time zone 'Asia/Kolkata')::date - $1::int)::text as d", [back]))[0]!.d as string;

// A login with no right at all.
async function login(userId: string) {
  const id = await seedStaff(shop.shopId, { userId, perms: [], branchIds: [shop.branchId] });
  return { id, c: await loginAs(app, 'acme', userId) };
}
async function add(name: string, o: object = {}): Promise<string> {
  const b = { requestKey: randomUUID(), name, branchId: shop.branchId, firstDay: '2025-11-01', rate: monthly, ...o };
  return body(await owner.post('/people', b), 201).id;
}
const mark = (id: string, on: string, what: string, note = '') =>
  asSuperuser(
    `insert into attendance (shop_id, person_id, day, branch_id, mark, note, actor_name) values ($1, $2, $3, $4, $5, $6, 'Marker Person')
     on conflict (shop_id, person_id, day) do update set mark = $5`,
    [shop.shopId, id, on, shop.branchId, what, note],
  );
async function confirm(id: string, o: { to?: string; lines?: object[]; takeBack?: string } = {}) {
  const next = body(await owner.get(`/pay/people/${id}/next${o.to ? `?to=${o.to}` : ''}`), 200);
  return body(await owner.post(`/pay/people/${id}/payslips`, { requestKey: randomUUID(), seen: next.seen, lines: [], takeBack: '0', ...o }), 201);
}
const payCash = async (id: string, amount: string, note: string) =>
  body(
    await owner.post(`/pay/people/${id}/payments`, { requestKey: randomUUID(), kind: 'pay', amount, note, date: await day(), parts: [{ way: 'cash', accountId: null, amount }] }, at()),
    201,
  );
const mine = async (c: Client, month: string) => body(await c.get(`/me/pay?month=${month}`), 200);
const ownPay = async (c: Client) => body(await c.get('/me'), 200).ownPay as boolean;
const linked = async (c: Client) => body(await c.get('/me'), 200).linked as boolean;

describe('a staff member reads their own page', () => {
  it('shows marks, days off, the payslip and the payments, without notes, reasons of settling or who marked', async () => {
    const ravi = await login('ravi');
    const id = await add('Ravi Kumar', { appUserId: ravi.id, opening: { due: '0', advance: '1000', onDate: '2025-11-01' } });
    for (let n = 1; n <= 30; n++) await mark(id, `2025-11-${String(n).padStart(2, '0')}`, n <= 4 ? 'off' : 'present', 'Secret fever');
    const slip = await confirm(id, { lines: [{ kind: 'extra', reason: 'Diwali', amount: '500' }], takeBack: '1000' });
    const paid = await payCash(id, '5000', 'Secret note');
    // The 30th changed to a day off afterwards: 400 too much, let go. And 100 of an advance given and let go.
    await mark(id, '2025-11-30', 'off');
    body(await owner.post(`/pay/payslips/${slip.id}/difference`, { requestKey: randomUUID(), as: 'let_go', amount: '-400', reason: 'Secret mercy' }), 201);
    await asSuperuser("insert into person_entry (shop_id, person_id, branch_id, kind, due, advance, on_date, actor_name) values ($1, $2, $3, 'opening', 0, 100, '2025-11-01', 'x')", [shop.shopId, id, shop.branchId]);
    body(await owner.post(`/pay/people/${id}/let-go`, { requestKey: randomUUID(), amount: '100', reason: 'Secret gift' }), 201);

    expect([await ownPay(ravi.c), await linked(ravi.c)]).toEqual([true, true]);
    const november = await mine(ravi.c, '2025-11');
    expect(Object.keys(november.marks)).toHaveLength(30);
    expect([november.marks['2025-11-01'], november.marks['2025-11-05']]).toEqual(['off', 'present']);
    // Five days off now, four of them paid.
    expect(november.daysOff).toEqual({ used: '5', paid: '4' });
    // 12000 + 500 = 12500, less 1000 of advance = 11500, less 5000 paid = 6500 still to pay.
    expect(november.payslips).toMatchObject([{ id: slip.id, number: slip.number, from: '2025-11-01', to: '2025-11-30', toPay: '11500.00', takenBack: '1000.00', undone: false }]);
    expect([november.due, november.advance, november.payments]).toEqual(['6500.00', '0.00', []]);
    expect(november).not.toHaveProperty('earnedSoFar');
    const now = await mine(ravi.c, (await day()).slice(0, 7));
    expect(now.payments).toMatchObject([{ id: paid.id, number: paid.number, kind: 'pay', amount: '5000.00', ways: ['cash'], undone: false }]);

    const own = body(await ravi.c.get(`/me/payslips/${slip.id}`), 200);
    expect(own.lines).toMatchObject([{ kind: 'extra', reason: 'Diwali', amount: '500.00' }]);
    expect([own.toPay, own.paid, own.name]).toEqual(['11500.00', '5000.00', 'Ravi Kumar']);
    expect(own).not.toHaveProperty('later');
    expect(own).not.toHaveProperty('settled');
    // The branch as it is today, for the paper's head; the name shown stays the one on the payslip.
    await asSuperuser("update branch set name = 'Market', address = '12 MG Road', phone = '9876543210' where id = $1", [shop.branchId]);
    const branch = { name: 'Market', address: '12 MG Road', phone: '9876543210' };
    for (const r of [await ravi.c.get(`/me/payslips/${slip.id}`), await owner.get(`/pay/payslips/${slip.id}`)]) {
      expect(body(r, 200)).toMatchObject({ branch, branchName: own.branchName });
    }
    expect(november.stretches).toEqual([{ from: '2025-11-01', to: null }]);
    for (const r of [november, now, own]) expect(JSON.stringify(r)).not.toMatch(/Secret|Marker|"note"/);
  });

  it('reaches no one else: another payslip is not found, and an undone one of their own says so', async () => {
    const ravi = await login('ravi');
    const id = await add('Ravi Kumar', { appUserId: ravi.id });
    const other = await add('Meena Das');
    const theirs = await confirm(other);
    const slip = await confirm(id);
    body(await owner.post(`/pay/payslips/${slip.id}/undo`, { requestKey: randomUUID(), reason: 'Wrong month' }), 200);

    for (const unknown of [theirs.id, randomUUID(), 'abc']) error(await ravi.c.get(`/me/payslips/${unknown}`), 404, 'NOT_FOUND');
    const november = await mine(ravi.c, '2025-11');
    expect(november.payslips).toMatchObject([{ id: slip.id, undone: true }]);
    expect(JSON.stringify(november)).not.toContain(theirs.id);
    expect(body(await ravi.c.get(`/me/payslips/${slip.id}`), 200).undone).toMatchObject({ reason: 'Wrong month' });
  });

  it('tells a daily worker what is earned and not yet on a payslip, also after they left', async () => {
    const sita = await login('sita');
    const [three, two, one] = [await day(3), await day(2), await day(1)];
    const id = await add('Sita', { appUserId: sita.id, firstDay: three, rate: daily });
    await mark(id, three, 'present');
    await mark(id, two, 'half');
    await mark(id, one, 'present');
    const month = (await day()).slice(0, 7);
    // 600 + 300 + 600
    expect((await mine(sita.c, month)).earnedSoFar).toBe('1500.00');
    await confirm(id, { to: three });
    expect((await mine(sita.c, month)).earnedSoFar).toBe('900.00');

    body(await owner.post(`/people/${id}/left`, { lastDay: one }), 204);
    expect(await ownPay(sita.c)).toBe(true);
    const after = await mine(sita.c, month);
    expect([after.earnedSoFar, after.due, after.daysOff]).toEqual(['900.00', '600.00', undefined]);
    expect(after.stretches).toEqual([{ from: three, to: one }]);
  });

  it('keeps telling what daily pay earned and nothing confirmed, after the pay became monthly', async () => {
    const sita = await login('sita');
    const id = await add('Sita', { appUserId: sita.id, firstDay: '2025-11-28', rate: daily });
    for (const d of ['2025-11-28', '2025-11-29', '2025-11-30']) await mark(id, d, 'present');
    body(await owner.put(`/people/${id}/rates`, { from: '2025-12-01', ...monthly }), 204);
    expect((await mine(sita.c, '2025-11')).earnedSoFar).toBe('1800.00');
  });

  it('answers a month before the first day or in the future with nothing in it', async () => {
    const ravi = await login('ravi');
    await add('Ravi Kumar', { appUserId: ravi.id });
    for (const month of ['2024-01', '2099-01']) {
      const answer = await mine(ravi.c, month);
      expect([answer.marks, answer.payslips, answer.payments]).toEqual([{}, [], []]);
    }
    error(await ravi.c.get('/me/pay?month=2025-13'), 400, 'VALIDATION');
  });
});

describe('when there is no page of their own', () => {
  it('is refused for the Owner, a login linked to nobody, and everyone once the shop switches it off', async () => {
    const ravi = await login('ravi');
    const id = await add('Ravi Kumar', { appUserId: ravi.id });
    const slip = await confirm(id);
    const loose = await login('loose');
    const refused = async (c: Client) => {
      expect(await ownPay(c)).toBe(false);
      const message = error(await c.get('/me/pay?month=2025-11'), 403, 'FORBIDDEN');
      expect(error(await c.get(`/me/payslips/${slip.id}`), 403, 'FORBIDDEN')).toBe(message);
      return message;
    };
    expect([await linked(owner), await linked(loose.c), await linked(ravi.c)]).toEqual([false, false, true]);
    expect(await refused(owner)).toBe("The owner has no attendance or pay of their own here.");
    expect(await refused(loose.c)).toBe("Your login isn't linked to a person on the staff.");

    body(await owner.patch('/shop/settings', { staffSeeOwn: false }), 200);
    expect(await refused(ravi.c)).toBe("This shop doesn't show staff their own attendance and pay.");
    // Still someone on the staff: what they hold stays theirs to see.
    expect(await linked(ravi.c)).toBe(true);
  });
});
