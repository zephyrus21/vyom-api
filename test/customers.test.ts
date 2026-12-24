import { Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { findOrCreateCustomer } from '../src/customers.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, holdTransaction, loginAs, resetDb, seedShop, seedStaff, untilBlocked, type Client, type Reply } from './helpers.ts';

let app: App;
const logged: string[] = [];
beforeAll(async () => {
  app = await buildApp({ logStream: new Writable({ write: (chunk, _e, done) => (logged.push(String(chunk)), done()) }) });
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

const at = () => ({ 'x-branch-id': shop.branchId });
function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const code = (r: Reply) => JSON.parse(r.body).error.code as string;
const add = async (phone: string, name = '', extra: Record<string, unknown> = {}) =>
  body(await owner.post('/customers', { phone, name, ...extra }), 201).id as string;
const lookup = async (phone: string, c = owner) => body(await c.post('/customers/lookup', { phone }), 200).customer;
const search = async (query: Record<string, unknown> = {}) =>
  body(await owner.post('/customers/search', { sort: 'name', offset: 0, ...query }), 200);
const names = (r: { items: { name: string }[] }) => r.items.map((i) => i.name);
const opening = async (id: string, amount: string) =>
  body(await owner.post(`/customers/${id}/opening`, { requestKey: randomUUID(), amount, date: '2026-01-05' }, at()), 200);
const pay = async (id: string, amount: string) =>
  body(await owner.post(`/customers/${id}/payments`, { requestKey: randomUUID(), amount, method: 'cash' }, at()), 200);

let billNo = 0;
async function bill(customerId: string, total: string, daysAgo: number, cancelled = false) {
  const day = new Date(Date.parse(`${todayIn('Asia/Kolkata')}T00:00:00Z`) - daysAgo * 86_400_000).toISOString().slice(0, 10);
  await asSuperuser(
    `insert into bill (shop_id, branch_id, number, invoice_type, bill_date, customer_id, seller, prices_include_gst,
       subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name, cancelled_at)
     values ($1, $2, $3, 'normal', $4, $5, '{}', true, $6, 0, $6, 0, 0, 0, 0, $6, 0, 'Owner', $7)`,
    [shop.shopId, shop.branchId, `MN/N/${++billNo}`, day, customerId, total, cancelled ? new Date() : null],
  );
  return day;
}

describe('customers', () => {
  it('finds one customer however the phone number is written', async () => {
    const id = await add('98765 43210', 'Asha');
    for (const phone of ['9876543210', '98765 43210', '98765-43210', '+91 98765 43210', '09876543210']) {
      expect((await lookup(phone)).id, phone).toBe(id);
      const again = await owner.post('/customers', { phone, name: 'Again' });
      expect(code(again), phone).toBe('CUSTOMER_PHONE_TAKEN');
    }
    for (const phone of ['98765', '919876543210', '98765 4321a', '']) {
      expect((await owner.post('/customers', { phone })).statusCode, phone).toBe(400);
    }
    expect(await lookup('9000000000')).toBeNull();
  });

  it('makes one customer when the same new number arrives twice at once', async () => {
    const other = await holdTransaction([["insert into customer (shop_id, phone, name) values ($1, '9876543210', '')", [shop.shopId]]]);
    const made = withShop(shop.shopId, (tx) => findOrCreateCustomer(tx, shop.shopId, '9876543210', 'Asha'));
    await untilBlocked(1);
    await other.commit();
    const c = await made;
    // The empty name is filled.
    expect(c.name).toBe('Asha');
    const rows = await asSuperuser('select id, name from customer where shop_id = $1', [shop.shopId]);
    expect(rows).toEqual([{ id: c.id, name: 'Asha' }]);
  });

  it('never overwrites a stored name, and does not count an archived customer', async () => {
    const id = await add('9876543210', 'Asha');
    const found = await withShop(shop.shopId, (tx) => findOrCreateCustomer(tx, shop.shopId, '9876543210', 'Ravi'));
    expect([found.id, found.name]).toEqual([id, 'Asha']);
    body(await owner.del(`/customers/${id}`), 204);
    const next = await withShop(shop.shopId, (tx) => findOrCreateCustomer(tx, shop.shopId, '9876543210', 'Ravi'));
    expect(next.id).not.toBe(id);
    expect(next.name).toBe('Ravi');
  });

  it('shows and changes the details, refusing an old version and a taken number', async () => {
    const id = await add('9876543210', 'Asha', { gstin: '27abcde1234f1z5', stateCode: '27', address: 'Road 1', note: 'Pays late' });
    await add('9000000001', 'Ravi');
    const c = body(await owner.get(`/customers/${id}`), 200);
    expect(c).toMatchObject({ phone: '9876543210', name: 'Asha', gstin: '27ABCDE1234F1Z5', stateCode: '27', address: 'Road 1', note: 'Pays late', creditLimit: null, balance: '0.00', spend: '0.00', visits: 0, lastVisit: null });
    body(await owner.patch(`/customers/${id}`, { version: c.version, name: 'Asha K', phone: '+91 90000 00002' }), 204);
    expect(body(await owner.get(`/customers/${id}`), 200)).toMatchObject({ name: 'Asha K', phone: '9000000002', address: 'Road 1' });
    expect(code(await owner.patch(`/customers/${id}`, { version: c.version, name: 'Old' }))).toBe('CUSTOMER_CHANGED');
    expect(code(await owner.patch(`/customers/${id}`, { version: c.version + 1, phone: '9000000001' }))).toBe('CUSTOMER_PHONE_TAKEN');
    // The GSTIN and the state must agree, on the merged row.
    expect(code(await owner.patch(`/customers/${id}`, { version: c.version + 1, stateCode: '29' }))).toBe('VALIDATION');
    expect((await owner.post('/customers', { phone: '9000000003', gstin: '27ABCDE1234F1Z5', stateCode: '29' })).statusCode).toBe(400);
  });

  it('refuses to delete a customer with a balance either way, then blanks the personal details and frees the number', async () => {
    const id = await add('9876543210', 'Asha', { gstin: '27ABCDE1234F1Z5', stateCode: '27', address: 'Road 1', note: 'Pays late' });
    const { id: entry } = await opening(id, '100');
    expect(code(await owner.del(`/customers/${id}`))).toBe('HAS_BALANCE');
    await pay(id, '100');
    body(await owner.post(`/customers/${id}/entries/${entry}/reverse`, { requestKey: randomUUID(), reason: 'wrong' }, at()), 200);
    // The shop now holds 100.00.
    expect(code(await owner.del(`/customers/${id}`))).toBe('HAS_BALANCE');
    body(await owner.post(`/customers/${id}/refunds`, { requestKey: randomUUID(), amount: '100', method: 'cash' }, at()), 200);
    await bill(id, '50', 1);
    body(await owner.del(`/customers/${id}`), 204);

    const [row] = await asSuperuser('select phone, name, gstin, state_code, address, note, archived_at is not null as archived from customer where id = $1', [id]);
    expect(row).toEqual({ phone: '', name: '', gstin: '', state_code: '', address: '', note: '', archived: true });
    expect((await asSuperuser('select count(*)::int as n from bill where customer_id = $1', [id]))[0].n).toBe(1);
    for (const r of [await owner.get(`/customers/${id}`), await owner.del(`/customers/${id}`), await owner.get(`/customers/${id}/entries`)]) {
      expect(r.statusCode).toBe(404);
    }
    for (const [path, b] of [['payments', { amount: '1', method: 'cash' }], ['opening', { amount: '1', date: '2026-01-05' }]] as const) {
      expect((await owner.post(`/customers/${id}/${path}`, { requestKey: randomUUID(), ...b }, at())).statusCode, path).toBe(404);
    }
    expect((await search()).total).toBe(0);
    expect(await lookup('9876543210')).toBeNull();
    const notes = (await asSuperuser('select notes from activity_log where shop_id = $1', [shop.shopId])).map((r) => r.notes).join('\n');
    expect(notes).toContain(`Deleted customer ${id}.`);
    expect(notes).not.toMatch(/Asha|9876543210/);
    // Nothing kept for a lost answer holds the name or number either.
    const stored = JSON.stringify(await asSuperuser('select response from request_key where shop_id = $1', [shop.shopId]));
    expect(stored).not.toMatch(/Asha|9876543210/);
    expect(await add('9876543210', 'New')).not.toBe(id);
  });

  it('searches by name or phone, filters, sorts and pages, counting only bills not cancelled', async () => {
    const asha = await add('9000000001', 'Asha');
    const bina = await add('9000000002', 'Bina');
    const chen = await add('9111111113', 'Chen');
    await add('9222222224', 'Dev');
    const ashaLast = await bill(asha, '100', 100);
    await bill(asha, '50', 100);
    await bill(asha, '9999', 0, true); // cancelled
    await bill(bina, '500', 40);
    for (const days of [61, 62, 70]) await bill(chen, '10', days);
    await opening(chen, '25');

    const all = await search();
    expect(names(all)).toEqual(['Asha', 'Bina', 'Chen', 'Dev']);
    expect(all.items[0]).toEqual({ id: asha, name: 'Asha', phone: '9000000001', balance: '0.00', spend: '150.00', visits: 2, lastVisit: ashaLast });
    expect(all.items[3]).toMatchObject({ spend: '0.00', visits: 0, lastVisit: null });

    expect(names(await search({ search: 'in' }))).toEqual(['Bina']);
    expect(names(await search({ search: '911111' }))).toEqual(['Chen']);
    expect(names(await search({ search: '+91 91111 11113' }))).toEqual(['Chen']);
    expect(names(await search({ search: '%' }))).toEqual([]);

    expect(names(await search({ lapsed: 30 }))).toEqual(['Asha', 'Bina', 'Chen']);
    expect(names(await search({ lapsed: 60 }))).toEqual(['Asha', 'Chen']);
    expect(names(await search({ lapsed: 90 }))).toEqual(['Asha']);
    expect(names(await search({ owing: true }))).toEqual(['Chen']);

    expect(names(await search({ sort: 'spend' }))).toEqual(['Bina', 'Asha', 'Chen', 'Dev']);
    expect(names(await search({ sort: 'visits' }))).toEqual(['Chen', 'Asha', 'Bina', 'Dev']);
    expect(names(await search({ sort: 'lastVisit' }))).toEqual(['Bina', 'Chen', 'Asha', 'Dev']);

    for (let i = 0; i < 50; i++) await asSuperuser('insert into customer (shop_id, phone, name) values ($1, $2, $3)', [shop.shopId, `80000000${String(i).padStart(2, '0')}`, `E${i}`]);
    const second = await search({ offset: 50 });
    expect([second.total, second.items.length]).toEqual([54, 4]);
    const past = await search({ offset: 100 });
    expect([past.total, past.items.length]).toEqual([54, 0]);
  });

  it('gives each route only to those with its right; a phone number alone tells a cashier name, balance and limit left', async () => {
    const id = await add('9876543210', 'Asha');
    await opening(id, '300');
    body(await owner.put(`/customers/${id}/limit`, { limit: '500' }), 204);
    const as = async (perms: PermissionKey[]) => {
      const userId = `p${randomUUID().slice(0, 8)}`;
      await seedStaff(shop.shopId, { userId, perms, branchIds: [shop.branchId] });
      return loginAs(app, 'acme', userId);
    };
    for (const perms of [['bill.create'], ['customers.view'], ['credit.receive']] as PermissionKey[][]) {
      expect(await lookup('9876543210', await as(perms))).toEqual({ id, name: 'Asha', balance: '300.00', limitLeft: '200.00' });
    }
    const none = await as(['stock.view']);
    expect((await none.post('/customers/lookup', { phone: '9876543210' })).statusCode).toBe(403);

    const calls: [PermissionKey, (c: Client) => Promise<Reply>][] = [
      ['customers.view', (c) => c.post('/customers/search', { sort: 'name', offset: 0 })],
      ['customers.view', (c) => c.get('/customers/owing?sort=amount&offset=0')],
      ['customers.view', (c) => c.get(`/customers/${id}`)],
      ['customers.view', (c) => c.get(`/customers/${id}/entries`)],
      ['customers.edit', (c) => c.post('/customers', { phone: '9000000009' })],
      ['customers.edit', (c) => c.patch(`/customers/${id}`, { version: 1 })],
      ['customers.edit', (c) => c.del(`/customers/${id}`)],
      ['credit.receive', (c) => c.post(`/customers/${id}/payments`, { requestKey: randomUUID(), amount: '1', method: 'cash' }, at())],
      ['credit.manage', (c) => c.post(`/customers/${id}/opening`, { requestKey: randomUUID(), amount: '1', date: '2026-01-05' }, at())],
      ['credit.manage', (c) => c.post(`/customers/${id}/write-offs`, { requestKey: randomUUID(), amount: '1', reason: 'x' }, at())],
      ['credit.manage', (c) => c.post(`/customers/${id}/refunds`, { requestKey: randomUUID(), amount: '1', method: 'cash' }, at())],
      ['credit.manage', (c) => c.put(`/customers/${id}/limit`, { limit: null })],
      ['credit.manage', (c) => c.post(`/customers/${id}/entries/${randomUUID()}/reverse`, { requestKey: randomUUID(), reason: 'x' }, at())],
    ];
    const all: PermissionKey[] = ['bill.create', 'customers.view', 'customers.edit', 'credit.receive', 'credit.manage'];
    for (const [needs, send] of calls) {
      const reply = await send(await as(all.filter((p) => p !== needs)));
      expect(reply.statusCode, `${needs}: ${reply.body}`).toBe(403);
    }
  });

  it('keeps phone numbers and names out of the request log', async () => {
    logged.length = 0;
    await add('9876543210', 'Asha');
    await lookup('9876543210');
    await search({ search: '9876543210' });
    await owner.post('/customers', { phone: '9876543210', name: 'Asha' });
    expect(logged.join('')).toContain('/customers/search');
    expect(logged.join('')).not.toMatch(/9876543210|Asha/);
  });
});
