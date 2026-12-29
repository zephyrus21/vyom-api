// The activity log: who sees which entry, what a text says, and paging.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { AVAILABLE_PERMISSIONS, type PermissionKey } from '../src/shared/permissions.ts';
import { countDrawer } from './cash-kit.ts';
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

function body(r: Reply, status = 200): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const list = async (c: Client, query = '') => body(await c.get(`/activity?${query}`));
const texts = async (c: Client, query = '') => (await list(c, query)).items.map((i: any) => i.text).sort();

async function staff(userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) {
  const id = await seedStaff(shop.shopId, { userId, perms, branchIds });
  return { id, c: await loginAs(app, 'acme', userId) };
}
const branch = async (name: string, code: string) =>
  (await asSuperuser('insert into branch (shop_id, name, code) values ($1, $2, $3) returning id', [shop.shopId, name, code]))[0]!.id as string;
const log = async (type: string, notes: string, o: { branchId?: string | null; actor?: string; at?: string } = {}) =>
  (
    await asSuperuser('insert into activity_log (shop_id, branch_id, actor, type, notes, created_at) values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) returning id', [
      shop.shopId, o.branchId ?? null, o.actor ?? shop.ownerId, type, notes, o.at ?? null,
    ])
  )[0]!.id as string;

describe('GET /activity', () => {
  it('needs activity.view', async () => {
    const { c } = await staff('asha', []);
    expect((await c.get('/activity')).statusCode).toBe(403);
  });

  it('shows entries of own branches and of the whole shop, and filters by branch, kind and person', async () => {
    const other = await branch('Second', 'SC');
    const asha = await staff('asha', ['activity.view']);
    await log('bill', 'Mine.', { branchId: shop.branchId, actor: asha.id });
    await log('shop', 'Whole shop.');
    await log('product', 'Elsewhere.', { branchId: other });

    const seen = await list(asha.c);
    expect(seen.items).toHaveLength(2);
    expect(seen.items.find((i: any) => i.text === 'Mine.')).toMatchObject({ who: 'asha', branch: 'Main', kind: 'bills' });
    expect(seen.items.find((i: any) => i.text === 'Whole shop.')).toMatchObject({ who: 'Owner', branch: null, kind: 'settings' });
    expect(new Date(seen.items[0].at).getTime()).toBeGreaterThan(Date.now() - 60_000);
    // Only those with an entry this person can see.
    expect(seen.people).toEqual([{ id: asha.id, name: 'asha' }, { id: shop.ownerId, name: 'Owner' }]);
    expect(await texts(owner)).toEqual(['Elsewhere.', 'Mine.', 'Whole shop.']);
    expect(await texts(asha.c, `branch=${shop.branchId}`)).toEqual(['Mine.']);
    expect(await texts(asha.c, 'kind=bills')).toEqual(['Mine.']);
    expect(await texts(asha.c, `person=${asha.id}`)).toEqual(['Mine.']);
    const refused = await asha.c.get(`/activity?branch=${other}`);
    expect([refused.statusCode, JSON.parse(refused.body).error.code]).toEqual([403, 'BRANCH_NOT_ALLOWED']);
  });

  it('reads from and to as days of the shop', async () => {
    // Midnight in Asia/Kolkata is 18:30 UTC the day before.
    await log('bill', 'Before.', { at: '2026-03-01T18:29:59Z' });
    await log('bill', 'Start.', { at: '2026-03-01T18:30:00Z' });
    await log('bill', 'End.', { at: '2026-03-02T18:29:59Z' });
    await log('bill', 'After.', { at: '2026-03-02T18:30:00Z' });
    expect(await texts(owner, 'from=2026-03-02&to=2026-03-02')).toEqual(['End.', 'Start.']);
  });

  it('gives 50 at a time and loses no entry of the same moment', async () => {
    await asSuperuser("insert into activity_log (shop_id, actor, type, notes, created_at) select $1, $2, 'bill', 'No ' || n, '2026-03-01' from generate_series(1, 120) n", [shop.shopId, shop.ownerId]);
    const seen: string[] = [];
    let next: string | null = null;
    const sizes: number[] = [];
    do {
      const page: any = await list(owner, next ? `before=${next}` : '');
      expect('people' in page).toBe(next === null);
      sizes.push(page.items.length);
      seen.push(...page.items.map((i: any) => i.id));
      next = page.next;
    } while (next);
    expect([sizes, new Set(seen).size]).toEqual([[50, 50, 20], 120]);
    expect((await owner.get(`/activity?before=${randomUUID()}`)).statusCode).toBe(400);
  });

  it('shows entries about pay only with salary.view, also when filtered', async () => {
    const asha = await staff('asha', ['activity.view']);
    const meena = await staff('meena', ['activity.view', 'salary.view']);
    await log('pay', 'Set the pay of Ravi from 1 Jan 2026.');
    await log('staff', 'Changed Ravi: phone.');
    for (const q of ['', 'kind=staff', `person=${shop.ownerId}`]) {
      expect(await texts(asha.c, q), q).toEqual(['Changed Ravi: phone.']);
      expect(await texts(meena.c, q), q).toEqual(['Changed Ravi: phone.', 'Set the pay of Ravi from 1 Jan 2026.']);
    }
  });

  it('does not list a person whose only entries are hidden', async () => {
    const meena = await staff('meena', []);
    const asha = await staff('asha', ['activity.view']);
    await log('pay', 'Let go an advance of Ravi.', { actor: meena.id });
    expect((await list(asha.c)).people).toEqual([]);
  });

  it('keeps assets as their own kind, only for assets.view', async () => {
    const asha = await staff('asha', ['activity.view']);
    const seer = await staff('seer', ['activity.view', 'assets.view']);
    await log('asset', 'Added A-0001 Fridge to the assets.');
    await log('product', 'Added Soap.');
    expect(await texts(owner, 'kind=assets')).toEqual(['Added A-0001 Fridge to the assets.']);
    expect(await texts(owner, 'kind=stock')).toEqual(['Added Soap.']);
    expect((await list(owner, 'kind=assets')).items[0].kind).toBe('assets');
    expect(await texts(seer.c)).toEqual(['Added A-0001 Fridge to the assets.', 'Added Soap.']);
    expect(await texts(asha.c)).toEqual(['Added Soap.']);
    expect(await texts(asha.c, 'kind=assets')).toEqual([]);
  });

  it('names a customer only for customers.view, and leaves raw ids out', async () => {
    const [{ id }] = await asSuperuser("insert into customer (shop_id, name, phone) values ($1, 'Kiran $& Rao', '9876500001') returning id", [shop.shopId]);
    const [{ id: gone }] = await asSuperuser("insert into customer (shop_id, name, phone, archived_at) values ($1, '', '', now()) returning id", [shop.shopId]);
    const asha = await staff('asha', ['activity.view']);
    const meena = await staff('meena', ['activity.view', 'customers.view']);
    await log('udhaar', `Wrote off 5.00 for customer ${id}.`);
    await log('udhaar', `Handed back 5.00 to customer ${gone}.`);
    await log('customer', `Deleted customer ${gone}. 3 points were lost.`);
    await log('staff', `Deleted Ravi (${randomUUID()}).`);
    const rest = ['Deleted Ravi.', 'Deleted a customer. 3 points were lost.', 'Handed back 5.00 to a deleted customer.'];
    expect(await texts(meena.c)).toEqual([...rest, 'Wrote off 5.00 for Kiran $& Rao.'].sort());
    expect(await texts(asha.c)).toEqual([...rest, 'Wrote off 5.00 for a customer.'].sort());
  });

  it('holds no pay amount or payslip number for someone with every right except pay and advances', async () => {
    const day = async (back = 0) => (await asSuperuser("select ((now() at time zone 'Asia/Kolkata')::date - $1::int)::text as d", [back]))[0]!.d as string;
    const at = { 'x-branch-id': shop.branchId };
    const person = body(
      await owner.post('/people', { requestKey: randomUUID(), name: 'Ravi', branchId: shop.branchId, firstDay: '2025-11-01', rate: { kind: 'monthly', amount: '13579', daysOff: '4', holidaysPaid: true }, opening: { due: '0', advance: '2468', onDate: '2025-11-01' } }),
      201,
    ).id;
    const next = body(await owner.get(`/pay/people/${person}/next`));
    const slip = body(await owner.post(`/pay/people/${person}/payslips`, { requestKey: randomUUID(), seen: next.seen, lines: [], takeBack: '0' }), 201);
    await countDrawer(shop.shopId, shop.ownerId, shop.branchId, 10_000_000n);
    const pay = { requestKey: randomUUID(), kind: 'pay', amount: '8642', date: await day(), parts: [{ way: 'cash', accountId: null, amount: '8642' }], cash: 'before' };
    const paid = body(await owner.post(`/pay/people/${person}/payments`, pay, at), 201);
    body(await owner.post(`/pay/payments/${paid.id}/undo`, { requestKey: randomUUID(), reason: 'Twice', cashBack: 'now' }, at));
    body(await owner.post(`/pay/people/${person}/let-go`, { requestKey: randomUUID(), amount: '1357', reason: 'Gift' }), 201);

    await log('cashbook', 'Recorded a bank difference.');
    const planted = ['13579', '2468', '8642', '1357', slip.number as string];
    const found = (items: any[]) => planted.filter((p) => items.some((i) => i.text.includes(p)));
    const all = (await list(owner)).items;
    expect(found(all)).toContain(slip.number);
    // Payslip, both cash-before-the-count payment and its undoing, and letting go were all logged.
    expect(all.filter((i: any) => /payslip|staff payment|Undid a payment|Let go/.test(i.text))).toHaveLength(4);
    const rights = AVAILABLE_PERMISSIONS.filter((k) => k !== 'salary.view' && !k.startsWith('advance.'));
    const asha = await staff('asha', rights);
    const seen = (await list(asha.c)).items;
    expect(seen.map((i: any) => i.text)).toContain('Recorded a bank difference.');
    expect(found(seen)).toEqual([]);
    expect(seen.filter((i: any) => /pay|advance/i.test(i.text))).toEqual([]);
  });
});
