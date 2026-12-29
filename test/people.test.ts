import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { addPersonEntry, factsOf, figuresOf, lockPerson } from '../src/people.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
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
const today = () => todayIn('Asia/Kolkata');
const plus = (days: number) => new Date(Date.parse(today()) + days * 86_400_000).toISOString().slice(0, 10);
const login = async (userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) => {
  const id = await seedStaff(shop.shopId, { userId, perms, branchIds });
  return { id, c: await loginAs(app, 'acme', userId) };
};
const person = (extra: Record<string, unknown> = {}) => ({ requestKey: randomUUID(), name: 'Asha', phone: '', branchId: shop.branchId, note: '', firstDay: '2026-01-01', ...extra });
const add = async (extra: Record<string, unknown> = {}, c = owner) => body(await c.post('/people', person(extra)), 201).id as string;
const monthly = { kind: 'monthly', amount: '12000', daysOff: '2.5', holidaysPaid: true };
const daily = { kind: 'daily', amount: '500', daysOff: '0', holidaysPaid: false };
const get = async (id: string, c = owner) => body(await c.get(`/people/${id}`), 200);
const branch2 = async () =>
  (await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SD') returning id", [shop.shopId]))[0]!.id as string;
const mark = (id: string, day: string) =>
  asSuperuser("insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) values ($1, $2, $3, $4, 'present', 'x')", [shop.shopId, id, day, shop.branchId]);
async function payslip(id: string, from: string, to: string, kind = 'monthly', stretches = [{ from }]) {
  await asSuperuser(
    "insert into payslip (shop_id, branch_id, person_id, number, kind, from_day, to_day, earned, rounding, total, taken_back, basis, actor_name) values ($1, $2, $3, 'MN/PS/1', $4, $5, $6, 1, 0, 1, 0, $7, 'x')",
    [shop.shopId, shop.branchId, id, kind, from, to, JSON.stringify({ stretches })],
  );
}
const logs = async () => (await asSuperuser("select notes from activity_log where shop_id = $1 and type in ('staff', 'pay') order by created_at", [shop.shopId])).map((r) => r.notes as string);

const seedPerson = async (name = 'Asha') =>
  (await asSuperuser('insert into person (shop_id, branch_id, name) values ($1, $2, $3) returning id', [shop.shopId, shop.branchId, name]))[0]!.id as string;

describe('the shared pieces', () => {
  it('factsOf gives every rate and stretch, the marks in the period, days off in halves', async () => {
    const id = await seedPerson();
    const other = await seedPerson('Ravi');
    await asSuperuser("insert into person_stint (shop_id, person_id, from_day, to_day) values ($1, $2, '2025-01-01', '2025-03-31'), ($1, $2, '2026-01-01', null)", [shop.shopId, id]);
    await asSuperuser(
      "insert into pay_rate (shop_id, person_id, from_day, kind, amount, days_off, holidays_paid, actor_name) values ($1, $2, '2025-01-01', 'monthly', 12000.50, 2.5, true, 'x'), ($1, $2, '2026-01-01', 'daily', 500, 0, false, 'x')",
      [shop.shopId, id],
    );
    await asSuperuser("insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) values ($1, $2, '2025-02-01', $3, 'off', 'x'), ($1, $2, '2026-02-01', $3, 'half', 'x')", [shop.shopId, id, shop.branchId]);

    const facts = await withShop(shop.shopId, (tx) => factsOf(tx, shop.shopId, [id, other], '2026-01-01', '2026-12-31'));
    expect(facts.get(id)).toEqual({
      rates: [
        { from: '2025-01-01', kind: 'monthly', amount: 1200050n, daysOff: 5n, holidaysPaid: true },
        { from: '2026-01-01', kind: 'daily', amount: 50000n, daysOff: 0n, holidaysPaid: false },
      ],
      stretches: [{ from: '2025-01-01', to: '2025-03-31' }, { from: '2026-01-01', to: null }],
      marks: new Map([['2026-02-01', 'half']]),
    });
    expect(facts.get(other)).toEqual({ rates: [], stretches: [], marks: new Map() });
  });

  it('lockPerson answers NOT_FOUND for an unknown id and for a branch out of reach', async () => {
    const id = await seedPerson();
    const staff = { role: 'Staff', branchIds: [], archivedBranchIds: [] } as never;
    await withShop(shop.shopId, async (tx) => {
      expect((await lockPerson(tx, shop.shopId, id)).name).toBe('Asha');
      await expect(lockPerson(tx, shop.shopId, randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(lockPerson(tx, shop.shopId, id, staff)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  it('addPersonEntry never lets either figure go below zero', async () => {
    const id = await seedPerson();
    const entry = (due: bigint, advance: bigint) =>
      withShop(shop.shopId, async (tx) => {
        await lockPerson(tx, shop.shopId, id);
        return addPersonEntry(tx, { shopId: shop.shopId, personId: id, branchId: shop.branchId, kind: 'opening', due, advance, actor: { id: shop.ownerId, name: 'Owner' }, onDate: '2026-01-05' });
      });
    await entry(1000n, 500n);
    await expect(entry(-1001n, 0n)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(entry(0n, -501n)).rejects.toMatchObject({ code: 'VALIDATION' });
    await entry(-1000n, -500n);
    expect((await withShop(shop.shopId, (tx) => figuresOf(tx, shop.shopId, [id]))).get(id)).toEqual({ due: 0n, advance: 0n });
  });
});

describe('adding and changing people', () => {
  it('staff.manage alone adds and changes a person but sees and sets no pay', async () => {
    const m = await login('mgr', ['staff.manage']);
    const id = await add({ name: 'Ravi', phone: '98765 43210' }, m.c);
    error(await m.c.post('/people', person({ rate: monthly })), 403, 'FORBIDDEN');
    error(await m.c.post('/people', person({ opening: { due: '1', advance: '0', onDate: today() } })), 403, 'FORBIDDEN');
    error(await m.c.put(`/people/${id}/rates`, { from: '2026-01-01', ...monthly }), 403, 'FORBIDDEN');
    body(await m.c.patch(`/people/${id}`, { version: 1, note: 'evenings' }), 200);
    error(await m.c.patch(`/people/${id}`, { version: 1, note: 'x' }), 409, 'STAFF_CHANGED');
    await owner.put(`/people/${id}/rates`, { from: '2026-01-01', ...monthly });
    const seen = await get(id, m.c);
    expect(seen).toMatchObject({ name: 'Ravi', phone: '9876543210', note: 'evenings', firstDay: '2026-01-01', lastDay: null, mayTouchPay: true, version: 2 });
    for (const key of ['rate', 'rates', 'due', 'advance', 'opening']) expect(seen).not.toHaveProperty(key);
    const [row] = body(await m.c.get('/people'), 200).people;
    for (const key of ['rate', 'due', 'advance']) expect(row).not.toHaveProperty(key);
    error(await (await login('none', ['attendance.view'])).c.get('/people'), 403, 'FORBIDDEN');
  });

  it('salary.view and salary.edit see and set pay; advance.view sees only advances', async () => {
    const pay = await login('pay', ['staff.manage', 'salary.view', 'salary.edit']);
    const id = await add({ rate: monthly, opening: { due: '1500', advance: '200', onDate: today() } }, pay.c);
    expect(await get(id, pay.c)).toMatchObject({
      rate: { from: '2026-01-01', kind: 'monthly', amount: '12000.00', daysOff: '2.5', holidaysPaid: true },
      due: '1500.00',
      advance: '200.00',
      opening: { due: '1500.00', advance: '200.00', onDate: today() },
    });
    const adv = await login('adv', ['advance.view']);
    const [row] = body(await adv.c.get('/people'), 200).people;
    expect(row.advance).toBe('200.00');
    expect(row).not.toHaveProperty('due');
    expect(row).not.toHaveProperty('rate');
    error(await (await login('view', ['salary.view'])).c.put(`/people/${id}/rates`, { from: '2026-01-01', ...monthly }), 403, 'FORBIDDEN');
    error(await (await login('edit', ['salary.edit'])).c.put(`/people/${id}/rates`, { from: '2026-01-01', ...monthly }), 403, 'FORBIDDEN');
  });

  it('nobody but the Owner sets their own pay, also not by unlinking or deleting themselves', async () => {
    const me = await login('self', ['staff.manage', 'salary.view', 'salary.edit']);
    const id = await add({ appUserId: me.id });
    expect((await get(id, me.c)).mayTouchPay).toBe(false);
    expect(error(await me.c.put(`/people/${id}/rates`, { from: '2026-01-01', ...monthly }), 403, 'FORBIDDEN')).toMatch(/your own pay/i);
    error(await me.c.put(`/people/${id}/opening`, { due: '1', advance: '0', onDate: today(), seen: null }), 403, 'FORBIDDEN');
    error(await me.c.del(`/people/${id}/rates/2026-01-01`), 403, 'FORBIDDEN');
    error(await me.c.patch(`/people/${id}`, { version: 1, appUserId: null }), 403, 'FORBIDDEN');
    error(await me.c.del(`/people/${id}`), 403, 'FORBIDDEN');
    const free = await add({ name: 'Free' });
    error(await me.c.patch(`/people/${free}`, { version: 1, appUserId: me.id }), 403, 'FORBIDDEN');
    body(await owner.put(`/people/${id}/rates`, { from: '2026-01-01', ...monthly }), 204);
  });

  it("refuses the Owner's login, a login already linked and one the user may not manage", async () => {
    const m = await login('mgr', ['staff.manage']);
    const cash = await login('cash', ['bill.create']);
    const boss = await login('boss', ['salary.pay']);
    error(await m.c.post('/people', person({ appUserId: shop.ownerId })), 403, 'OWNER_PROTECTED');
    error(await owner.post('/people', person({ appUserId: shop.ownerId })), 403, 'OWNER_PROTECTED');
    error(await m.c.post('/people', person({ appUserId: boss.id })), 403, 'STAFF_HAS_MORE_ACCESS');
    error(await m.c.post('/people', person({ appUserId: randomUUID() })), 404, 'NOT_FOUND');
    expect(body(await m.c.get('/people/logins'), 200).logins.map((l: any) => l.userId)).toEqual(['cash']);
    await add({ appUserId: cash.id }, m.c);
    expect(error(await m.c.post('/people', person({ name: 'B', appUserId: cash.id })), 400, 'VALIDATION')).toMatch(/another person/);
    expect(body(await m.c.get('/people/logins'), 200).logins).toEqual([]);
  });

  it('keeps people of other branches out of sight and reach', async () => {
    const other = await branch2();
    const far = await add({ name: 'Far', branchId: other });
    const near = await add({ name: 'Near' });
    const m = await login('mgr', ['staff.manage']);
    expect(body(await m.c.get('/people'), 200).people.map((p: any) => p.name)).toEqual(['Near']);
    expect(body(await owner.get('/people'), 200).people).toHaveLength(2);
    for (const r of [await m.c.get(`/people/${far}`), await m.c.patch(`/people/${far}`, { version: 1, note: 'x' }), await m.c.del(`/people/${far}`)])
      error(r, 404, 'NOT_FOUND');
    error(await m.c.post('/people', person({ branchId: other })), 403, 'BRANCH_NOT_ALLOWED');
    error(await m.c.patch(`/people/${near}`, { version: 1, branchId: other }), 403, 'BRANCH_NOT_ALLOWED');
  });

  it('warns of the same name in a branch without refusing, and saves once for one request', async () => {
    const b = person();
    const first = body(await owner.post('/people', b), 201);
    expect(first.warning).toBeUndefined();
    expect(body(await owner.post('/people', b), 201).id).toBe(first.id);
    const second = body(await owner.post('/people', person({ name: ' asha ' })), 201);
    expect(second.warning).toMatch(/also called/);
    expect(body(await owner.patch(`/people/${second.id}`, { version: 1, note: 'x' }), 200).warning).toMatch(/also called/);
    expect(body(await owner.get('/people'), 200).people).toHaveLength(2);
    error(await owner.post('/people', person({ firstDay: plus(32) })), 400, 'VALIDATION');
    await add({ firstDay: plus(31) });
  });
});

describe('leaving and coming back', () => {
  it('refuses a last day before a mark, a back day before the last day, and corrects', async () => {
    const id = await add();
    await mark(id, '2026-03-10');
    expect(error(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-09' }), 400, 'VALIDATION')).toMatch(/10 Mar 2026/);
    error(await owner.post(`/people/${id}/left`, { lastDay: plus(1) }), 400, 'VALIDATION');
    error(await owner.post(`/people/${id}/left`, { lastDay: '2025-12-31' }), 400, 'VALIDATION');
    expect(error(await owner.patch(`/people/${id}`, { version: 1, firstDay: '2026-03-11' }), 400, 'VALIDATION')).toMatch(/10 Mar 2026/);
    error(await owner.post(`/people/${id}/back`, { firstDay: '2026-04-01' }), 400, 'VALIDATION');

    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-31' }), 204);
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-15' }), 204);
    expect(body(await owner.get('/people'), 200).people).toEqual([]);
    expect(body(await owner.get('/people?left=true'), 200).people).toMatchObject([{ id, lastDay: '2026-03-15' }]);
    error(await owner.post(`/people/${id}/back`, { firstDay: '2026-03-15' }), 400, 'VALIDATION');
    body(await owner.post(`/people/${id}/back`, { firstDay: '2026-05-01' }), 204);
    error(await owner.patch(`/people/${id}`, { version: 4, firstDay: '2026-03-15' }), 400, 'VALIDATION');
    body(await owner.patch(`/people/${id}`, { version: 4, firstDay: '2026-04-01' }), 200);
    expect((await get(id)).stretches).toEqual([{ from: '2026-01-01', to: '2026-03-15' }, { from: '2026-04-01', to: null }]);
  });
});

describe('a corrected first day, a return recorded by mistake and the own record', () => {
  const stretches = async (id: string) => (await get(id)).stretches;
  const rates = async (id: string) => (await get(id)).rates.map((r: any) => r.from);

  it('the first pay moves with the first day of the first stay; without the rights it stays and a warning says so', async () => {
    const id = await add({ firstDay: '2026-02-10', rate: daily });
    expect(body(await owner.patch(`/people/${id}`, { version: 1, firstDay: '2026-02-01' }), 200).warning).toBeUndefined();
    expect(await rates(id)).toEqual(['2026-02-01']);

    const m = await login('mgr', ['staff.manage', 'salary.view']);
    const warned = body(await m.c.patch(`/people/${id}`, { version: 2, firstDay: '2026-01-20' }), 200).warning;
    expect(warned).toBe('The start date of their pay was not changed with the first day.');
    expect([(await stretches(id))[0].from, await rates(id)]).toEqual(['2026-01-20', ['2026-02-01']]);

    // Moving over days of a payslip follows the rules of changing pay.
    const other = await add({ name: 'Ravi', firstDay: '2026-02-01', rate: daily });
    await payslip(other, '2026-01-01', '2026-01-31');
    expect(error(await owner.patch(`/people/${other}`, { version: 1, firstDay: '2026-01-01' }), 400, 'VALIDATION')).toMatch(/MN\/PS\/1/);
    expect((await stretches(other))[0].from).toBe('2026-02-01');
  });

  it('only the Owner corrects the first day, marks as left or takes back their own record', async () => {
    const me = await login('self', ['staff.manage']);
    const id = await add({ appUserId: me.id });
    const own = async (r: Promise<Reply>) => expect(error(await r, 403, 'FORBIDDEN')).toMatch(/your own pay/i);
    await own(me.c.patch(`/people/${id}`, { version: 1, firstDay: '2025-12-01' }));
    await own(me.c.post(`/people/${id}/left`, { lastDay: '2026-03-31' }));
    body(await me.c.patch(`/people/${id}`, { version: 1, firstDay: '2026-01-01', note: 'x' }), 200);
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-31' }), 204);
    await own(me.c.post(`/people/${id}/back`, { firstDay: '2026-05-01' }));
  });

  it('a last day in the stay before drops a return without marks or payslip days', async () => {
    const id = await add();
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-31' }), 204);
    body(await owner.post(`/people/${id}/back`, { firstDay: '2026-05-01' }), 204);
    await mark(id, '2026-05-02');
    expect(error(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-31' }), 400, 'VALIDATION')).toMatch(/2 May 2026/);
    await asSuperuser('delete from attendance');
    await payslip(id, '2026-05-01', '2026-05-31');
    expect(error(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-31' }), 400, 'VALIDATION')).toMatch(/MN\/PS\/1/);
    await asSuperuser('update payslip set undone_at = now()');
    error(await owner.post(`/people/${id}/left`, { lastDay: '2026-04-15' }), 400, 'VALIDATION');
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-03-20' }), 204);
    expect(await stretches(id)).toEqual([{ from: '2026-01-01', to: '2026-03-20' }]);
  });

  it('drops a mistaken return though a payslip made before it spans those days', async () => {
    const id = await add();
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-04-10' }), 204);
    await payslip(id, '2026-04-01', '2026-04-30', 'monthly', [{ from: '2026-01-01' }]);
    body(await owner.post(`/people/${id}/back`, { firstDay: '2026-04-20' }), 204);
    body(await owner.post(`/people/${id}/left`, { lastDay: '2026-04-10' }), 204);
    expect(await stretches(id)).toEqual([{ from: '2026-01-01', to: '2026-04-10' }]);
  });
});

describe('pay', () => {
  it('a kind changes only on the first of a month, and not over days on a payslip', async () => {
    const id = await add({ rate: monthly });
    expect(error(await owner.put(`/people/${id}/rates`, { from: '2026-03-15', ...daily }), 400, 'VALIDATION')).toMatch(/first of a month/);
    body(await owner.put(`/people/${id}/rates`, { from: '2026-03-15', ...monthly, amount: '13000' }), 204);
    await payslip(id, '2026-04-01', '2026-04-30');
    expect(error(await owner.put(`/people/${id}/rates`, { from: '2026-04-01', ...daily }), 400, 'VALIDATION')).toMatch(/MN\/PS\/1/);
    body(await owner.put(`/people/${id}/rates`, { from: '2026-04-01', ...monthly, amount: '14000' }), 204);
    body(await owner.put(`/people/${id}/rates`, { from: '2026-05-01', ...daily }), 204);
    expect((await get(id)).rates.map((r: any) => [r.from, r.kind, r.amount])).toEqual([
      ['2026-01-01', 'monthly', '12000.00'], ['2026-03-15', 'monthly', '13000.00'], ['2026-04-01', 'monthly', '14000.00'], ['2026-05-01', 'daily', '500.00'],
    ]);
    // Removing the rate that made May daily is fine; removing one that would leave a change mid-month is not.
    body(await owner.del(`/people/${id}/rates/2026-05-01`), 204);
    error(await owner.del(`/people/${id}/rates/2026-05-01`), 404, 'NOT_FOUND');
  });

  it('deleting a rate may not change the kind of covered days, nor take the only one from under a payslip', async () => {
    const id = await add({ rate: daily });
    body(await owner.put(`/people/${id}/rates`, { from: '2026-02-01', ...monthly }), 204);
    await payslip(id, '2026-02-01', '2026-02-28');
    expect(error(await owner.del(`/people/${id}/rates/2026-02-01`), 400, 'VALIDATION')).toMatch(/MN\/PS\/1/);
    body(await owner.del(`/people/${id}/rates/2026-01-01`), 204);
    expect(error(await owner.del(`/people/${id}/rates/2026-02-01`), 400, 'VALIDATION')).toMatch(/payslip/);
  });

  it('opening figures are set once and corrected by a further entry; a stale `seen` is refused', async () => {
    const id = await add();
    const put = (due: string, seen: unknown, c = owner) => c.put(`/people/${id}/opening`, { due, advance: '0', onDate: '2026-01-05', seen });
    error(await put('0', null), 400, 'VALIDATION');
    body(await put('900', null), 204);
    error(await put('800', null), 409, 'STAFF_CHANGED');
    body(await put('800', { due: '900', advance: '0' }), 204);
    expect((await get(id)).opening).toEqual({ due: '800.00', advance: '0.00', onDate: '2026-01-05' });
    expect((await asSuperuser("select due::text from person_entry where person_id = $1 order by seq", [id])).map((r) => r.due)).toEqual(['900.00', '-100.00']);
  });

  it('logs changes of pay without the amount', async () => {
    const id = await add({ rate: monthly });
    await owner.put(`/people/${id}/rates`, { from: '2026-02-01', ...monthly, amount: '7777' });
    await owner.del(`/people/${id}/rates/2026-02-01`);
    await owner.put(`/people/${id}/opening`, { due: '4321', advance: '0', onDate: today(), seen: null });
    const notes = await logs();
    expect(notes).toEqual([
      'Added Asha to the staff, with pay.',
      'Set the pay of Asha from 1 Feb 2026.',
      'Removed the pay of Asha from 1 Feb 2026.',
      'Typed what was open before Vyom for Asha.',
    ]);
    expect(notes.join()).not.toMatch(/7777|4321|12000/);
  });
});

describe('deleting', () => {
  it('refuses a person with marks, payslips or entries, and deletes one without', async () => {
    const marked = await add({ name: 'Marked' });
    await mark(marked, '2026-02-02');
    const slipped = await add({ name: 'Slipped' });
    await payslip(slipped, '2026-02-01', '2026-02-28');
    const owed = await add({ name: 'Owed', opening: { due: '1', advance: '0', onDate: today() } });
    for (const id of [marked, slipped, owed]) expect(error(await owner.del(`/people/${id}`), 400, 'VALIDATION')).toMatch(/Mark them as left/);
    const plain = await add({ name: 'Plain', rate: monthly });
    body(await owner.del(`/people/${plain}`), 204);
    error(await owner.get(`/people/${plain}`), 404, 'NOT_FOUND');
  });

  it('advises marking as left only for someone who is on the staff and has started', async () => {
    const gone = await add({ name: 'Gone' });
    await mark(gone, '2026-02-02');
    body(await owner.post(`/people/${gone}/left`, { lastDay: '2026-02-28' }), 204);
    const soon = await add({ name: 'Soon', firstDay: plus(5), opening: { due: '1', advance: '0', onDate: today() } });
    for (const [id, name] of [[gone, 'Gone'], [soon, 'Soon']]) {
      expect(error(await owner.del(`/people/${id}`), 400, 'VALIDATION')).toBe(`${name} has records of attendance, pay, supplies or assets, so they can't be deleted.`);
    }
  });

  it('deleting a login keeps the person', async () => {
    const l = await login('temp', []);
    const id = await add({ appUserId: l.id });
    body(await owner.post(`/staff/${l.id}/archive`, { archived: true }), 200);
    body(await owner.del(`/staff/${l.id}`), 204);
    expect(await get(id)).toMatchObject({ name: 'Asha', login: null });
  });
});
