import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { addSupplierEntry, lockSupplier, standingOfSupplier } from '../src/suppliers.ts';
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
let variant = '';
let purchaseNo = 0;
beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  const [{ id: product }] = await asSuperuser(
    "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select $1, 'Rice', id, 0, false from unit where shop_id = $1 and name = 'pcs' returning id",
    [shop.shopId],
  );
  [{ id: variant }] = (await asSuperuser('insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 10, 1) returning id', [shop.shopId, product])) as { id: string }[];
});

const at = () => ({ 'x-branch-id': shop.branchId });
function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply) => JSON.parse(r.body).error;
const today = () => todayIn('Asia/Kolkata');
const add = async (name: string, extra: Record<string, unknown> = {}, c = owner) => body(await c.post('/suppliers', { requestKey: randomUUID(), name, ...extra }, at()), 201).id as string;
const staff = async (userId: string, perms: PermissionKey[]) => {
  await seedStaff(shop.shopId, { userId, perms, branchIds: [shop.branchId] });
  return loginAs(app, 'acme', userId);
};
const standing = (id: string) => withShop(shop.shopId, (tx) => standingOfSupplier(tx, shop.shopId, id));

const actor = () => ({ id: shop.ownerId, name: 'Owner' });
const entry = (supplierId: string, e: Record<string, unknown>, branchId = shop.branchId) =>
  withShop(shop.shopId, async (tx) => {
    await lockSupplier(tx, shop.shopId, supplierId);
    return addSupplierEntry(tx, { shopId: shop.shopId, supplierId, branchId, actor: actor(), onDate: today(), ...e } as never);
  });

// A purchase with its one line and its entry, as the purchase routes will write them. `price` null: missing.
async function purchase(supplierId: string, billDate: string, amount: bigint, o: { due?: string; price?: string | null; branchId?: string } = {}) {
  const number = `MN/P/${++purchaseNo}`;
  const branchId = o.branchId ?? shop.branchId;
  const [{ id }] = await asSuperuser(
    `insert into purchase (shop_id, branch_id, number, kind, supplier_id, bill_no, bill_state, bill_date, due_date, prices_with_gst, cost_with_gst, actor_name)
     values ($1, $2, $3, 'purchase', $4, $5, 'has', $6, $7, true, true, 'Owner') returning id`,
    [shop.shopId, branchId, number, supplierId, `B${purchaseNo}`, billDate, o.due ?? null],
  );
  await asSuperuser('insert into purchase_line (shop_id, purchase_id, line_no, variant_id, qty, price, gst_rate) values ($1, $2, 1, $3, 1, $4, 0)', [
    shop.shopId, id, variant, o.price === undefined ? '1' : o.price,
  ]);
  if (amount !== 0n) await entry(supplierId, { kind: 'purchase', purchaseId: id, amount }, branchId);
  return id as string;
}

async function pay(supplierId: string, amount: bigint, picks: string[] = []) {
  const [{ id }] = await asSuperuser(
    `insert into supplier_payment (shop_id, branch_id, supplier_id, number, paid_on, amount, actor_name)
     values ($1, $2, $3, $4, $5, $6, 'Owner') returning id`,
    [shop.shopId, shop.branchId, supplierId, `MN/PP/${++purchaseNo}`, today(), Number(amount) / 100],
  );
  for (const p of picks) await asSuperuser('insert into supplier_payment_pick (shop_id, payment_id, purchase_id) values ($1, $2, $3)', [shop.shopId, id, p]);
  await entry(supplierId, { kind: 'payment', paymentId: id, amount: -amount });
  return id as string;
}

const lefts = async (id: string, ...bills: string[]) => {
  const s = await standing(id);
  return [...bills.map((b) => s.bills.find((x) => x.purchaseId === b)!.left), s.advance];
};

describe('what is owed to a supplier', () => {
  it("pays the oldest bill, or the picked one, and keeps the rest as an advance (the spec's table)", async () => {
    const id = await add('Sharma');
    const one = await purchase(id, '2026-12-01', 500000n);
    const two = await purchase(id, '2026-12-10', 300000n);
    await pay(id, 600000n);
    expect(await lefts(id, one, two)).toEqual([0n, 200000n, 0n]);

    const other = await add('Verma');
    const three = await purchase(other, '2026-12-01', 500000n);
    const four = await purchase(other, '2026-12-10', 300000n);
    await pay(other, 600000n, [four]);
    expect(await lefts(other, three, four)).toEqual([200000n, 0n, 0n]);
    await pay(other, 250000n);
    expect(await lefts(other, three, four)).toEqual([0n, 0n, 50000n]);
    expect((await standing(other)).balance).toBe(-50000n);
  });

  it('frees what a picked bill lowered below its payment no longer needs, and forgets an undone payment', async () => {
    const id = await add('Sharma');
    const old = await purchase(id, '2026-12-01', 500000n);
    const picked = await purchase(id, '2026-12-10', 300000n);
    const paid = await pay(id, 300000n, [picked]);
    await entry(id, { kind: 'purchase', purchaseId: picked, amount: -200000n });
    expect(await lefts(id, old, picked)).toEqual([300000n, 0n, 0n]);
    await entry(id, { kind: 'payment_undone', paymentId: paid, amount: 300000n });
    expect(await lefts(id, old, picked)).toEqual([500000n, 100000n, 0n]);
  });

  it('gives each bill its number, days, amount and state, the opening amount first, and says what is not final', async () => {
    const id = await add('Sharma', { opening: { amount: '100', date: '2026-01-05' } });
    const late = await purchase(id, '2026-12-01', 50000n, { due: '2026-12-02' });
    const unpriced = await purchase(id, '2026-12-10', 0n, { price: null });
    await pay(id, 12000n);
    const s = await standing(id);
    expect(s).toMatchObject({ balance: 48000n, overdue: 48000n, advance: 0n, final: false });
    expect(s.bills).toMatchObject([
      { purchaseId: 'opening', number: '', billDate: '2026-01-05', dueDate: null, amount: 10000n, left: 0n, state: 'paid', final: true },
      { purchaseId: late, billDate: '2026-12-01', dueDate: '2026-12-02', amount: 50000n, left: 48000n, state: 'overdue', final: true },
      { purchaseId: unpriced, amount: 0n, left: 0n, state: 'unpaid', final: false },
    ]);
  });

  it('shows the bills of a branch the reader is not assigned to, but not as openable', async () => {
    const id = await add('Sharma');
    const [{ id: far }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Far', 'FR') returning id", [shop.shopId]);
    const mine = await purchase(id, '2026-12-01', 100n);
    const theirs = await purchase(id, '2026-12-02', 200n, { branchId: far as string });
    const clerk = await staff('clerk', ['suppliers.view', 'suppliers.financial']);
    const { money } = body(await clerk.get(`/suppliers/${id}`), 200);
    expect(money.bills).toMatchObject([
      { purchaseId: theirs, branchName: 'Far', amount: '2.00', opens: false },
      { purchaseId: mine, branchName: 'Main', amount: '1.00', opens: true },
    ]);
    expect(money).toMatchObject({ balance: '3.00', overdue: '0.00', advance: '0.00', final: true });
    const entries = body(await clerk.get(`/suppliers/${id}/entries`), 200);
    expect(entries.items.map((e: any) => [e.kind, e.amount, e.balance, e.opens])).toEqual([
      ['purchase', '2.00', '3.00', false],
      ['purchase', '1.00', '1.00', true],
    ]);
    expect(entries.next).toBeNull();
    const before = body(await clerk.get(`/suppliers/${id}/entries?before=${entries.items[0].id}`), 200);
    expect(before.items.map((e: any) => e.balance)).toEqual(['1.00']);
  });
});

describe('suppliers', () => {
  it('warns of the same name, phone or GSTIN, names the other, and accepts it with anyway', async () => {
    const id = await add('Sharma Traders', { phone: '98765 43210', gstin: '27abcde1234f1z5', stateCode: '27' });
    for (const [extra, same] of [
      [{ name: '  sharma traders ' }, ['name']],
      [{ name: 'B', phone: '+91 9876543210' }, ['phone']],
      [{ name: 'B', gstin: '27ABCDE1234F1Z5', stateCode: '27' }, ['gstin']],
    ] as const) {
      const r = await owner.post('/suppliers', { requestKey: randomUUID(), ...extra }, at());
      expect(r.statusCode).toBe(409);
      expect(error(r)).toMatchObject({ code: 'SUPPLIER_LOOKS_SAME', details: { supplierId: id, name: 'Sharma Traders', same } });
      expect(error(r).message).toContain('Sharma Traders');
    }
    const second = await add('Sharma Traders', { anyway: true });
    const c = body(await owner.get(`/suppliers/${second}`), 200);
    // Only what the change sets is compared, so a known double can still be edited.
    body(await owner.patch(`/suppliers/${second}`, { version: c.version, note: 'x', daysToPay: 30 }), 204);
    const warned = await owner.patch(`/suppliers/${second}`, { version: c.version + 1, phone: '9876543210' });
    expect(error(warned).code).toBe('SUPPLIER_LOOKS_SAME');
    body(await owner.patch(`/suppliers/${second}`, { version: c.version + 1, phone: '9876543210', anyway: true }), 204);
    expect(body(await owner.get(`/suppliers/${second}`), 200)).toMatchObject({ phone: '9876543210', note: 'x', daysToPay: 30, version: c.version + 2 });
    expect(error(await owner.patch(`/suppliers/${second}`, { version: 1, note: 'y' })).code).toBe('SUPPLIER_CHANGED');
    expect(error(await owner.post('/suppliers', { requestKey: randomUUID(), name: 'C', gstin: '27ABCDE1234F1Z5', stateCode: '29' }, at())).code).toBe('VALIDATION');
  });

  it('answers the supplier that was made when the same request comes again, not the warning', async () => {
    const sent = { requestKey: randomUUID(), name: 'Sharma Traders', phone: '9876543210' };
    const first = body(await owner.post('/suppliers', sent, at()), 201);
    expect(body(await owner.post('/suppliers', sent, at()), 201)).toEqual(first);
    expect(body(await owner.get('/suppliers'), 200).total).toBe(1);
  });

  it('deletes only an unused supplier, and puts away only one that owes and is owed nothing', async () => {
    const unused = await add('Unused');
    body(await owner.del(`/suppliers/${unused}`), 204);
    expect((await owner.get(`/suppliers/${unused}`)).statusCode).toBe(404);

    const id = await add('Sharma');
    const bill = await purchase(id, '2026-12-01', 543210n);
    expect(error(await owner.del(`/suppliers/${id}`)).code).toBe('SUPPLIER_IN_USE');
    const clerk = await staff('clerk', ['suppliers.view', 'suppliers.status']);
    for (const c of [owner, clerk]) {
      const r = await c.post(`/suppliers/${id}/archive`, { archived: true });
      expect(error(r).code).toBe('SUPPLIER_HAS_BALANCE');
      expect(r.body).not.toContain('5432');
    }
    await pay(id, 600000n); // now they owe the shop
    expect(error(await owner.post(`/suppliers/${id}/archive`, { archived: true })).code).toBe('SUPPLIER_HAS_BALANCE');
    await entry(id, { kind: 'purchase', purchaseId: bill, amount: 56790n });
    body(await owner.post(`/suppliers/${id}/archive`, { archived: true }), 204);
    const names = async (q = '') => body(await owner.get(`/suppliers${q}`), 200).items.map((i: any) => i.name);
    expect(await names()).toEqual([]);
    expect(await names('?archived=true')).toEqual(['Sharma']);
    body(await owner.post(`/suppliers/${id}/archive`, { archived: false }), 204);
    expect(await names()).toEqual(['Sharma']);
    const log = await asSuperuser("select notes from activity_log where shop_id = $1 and type = 'supplier'", [shop.shopId]);
    expect(log.map((l) => l.notes).join(' ')).not.toMatch(/\d\.\d/);
  });

  it('takes the opening amount, not in the future, only with the right to see money', async () => {
    const clerk = await staff('clerk', ['suppliers.view', 'suppliers.create', 'suppliers.edit']);
    expect((await clerk.post('/suppliers', { requestKey: randomUUID(), name: 'A', opening: { amount: '5', date: today() } }, at())).statusCode).toBe(403);
    const id = await add('A', {}, clerk);
    const opening = { amount: '5', date: today() };
    expect((await clerk.post(`/suppliers/${id}/opening`, opening, at())).statusCode).toBe(403);
    expect(error(await owner.post(`/suppliers/${id}/opening`, { amount: '5', date: '2099-01-01' }, at())).code).toBe('VALIDATION');
    body(await owner.post(`/suppliers/${id}/opening`, opening, at()), 204);
    // Typed again by someone who saw nothing typed: not overwritten.
    expect(error(await owner.post(`/suppliers/${id}/opening`, opening, at())).code).toBe('SUPPLIER_CHANGED');
    expect(body(await owner.get(`/suppliers/${id}`), 200).money).toMatchObject({ balance: '5.00', opening: { amount: '5.00', date: today() } });
    const [row] = await asSuperuser('select branch_id, count(*)::int as n from supplier_entry where supplier_id = $1 group by branch_id', [id]);
    expect(row).toEqual({ branch_id: shop.branchId, n: 1 });
  });

  it('corrects the opening amount and its date by an entry for the difference, never over one the person did not see', async () => {
    const id = await add('Sharma');
    const send = (b: Record<string, unknown>) => owner.post(`/suppliers/${id}/opening`, b, at());
    expect(error(await send({ amount: '0', date: today() })).code).toBe('VALIDATION'); // the first is above zero
    body(await send({ amount: '500000', date: '2026-12-01' }), 204);
    const bill = await purchase(id, '2026-06-01', 100n);
    for (const seen of [null, '50000']) expect(error(await send({ amount: '50000', date: '2026-01-05', seen })).code).toBe('SUPPLIER_CHANGED');
    body(await send({ amount: '50000', date: '2026-01-05', seen: '500000.00' }), 204);
    body(await send({ amount: '50000', date: '2026-01-05', seen: '50000' }), 204); // the same amount: no entry
    // The corrected date puts the opening bill before the purchase.
    expect((await standing(id)).bills).toMatchObject([{ purchaseId: 'opening', billDate: '2026-01-05', amount: 5000000n }, { purchaseId: bill }]);
    await pay(id, 100n);
    expect(await lefts(id, 'opening', bill)).toEqual([4999900n, 100n, 0n]);
    body(await send({ amount: '0', date: '2026-01-05', seen: '50000' }), 204);
    expect(body(await owner.get(`/suppliers/${id}`), 200).money.opening).toEqual({ amount: '0.00', date: '2026-01-05' });
    const { items } = body(await owner.get(`/suppliers/${id}/entries`), 200);
    expect(items.filter((e: any) => e.kind === 'opening').map((e: any) => e.amount)).toEqual(['-50000.00', '-450000.00', '500000.00']);
    const log = await asSuperuser("select notes from activity_log where shop_id = $1 and type = 'supplier'", [shop.shopId]);
    expect(log.map((l) => l.notes).join(' ')).toContain('Corrected what was owed before Vyom');
    expect(log.map((l) => l.notes).join(' ')).not.toMatch(/\d{3}/);
  });

  it('takes a put away supplier back when a payment to it is undone', async () => {
    const id = await add('Sharma', { opening: { amount: '100', date: '2026-01-05' } });
    const paid = body(
      await owner.post(`/suppliers/${id}/payments`, { requestKey: randomUUID(), amount: '100', date: today(), parts: [{ way: 'cash', accountId: null, amount: '100' }] }, at()),
      201,
    );
    body(await owner.post(`/suppliers/${id}/archive`, { archived: true }), 204);
    body(await owner.post(`/supplier-payments/${paid.id}/undo`, { requestKey: randomUUID(), reason: 'Bounced' }, at()), 200);
    expect(body(await owner.get('/suppliers?sort=owed'), 200).items).toMatchObject([{ id, archived: false, money: { balance: '100.00' } }]);
  });

  it('opens bills and entries of an archived branch of the reader', async () => {
    const id = await add('Sharma');
    const [{ id: old }] = await asSuperuser("insert into branch (shop_id, name, code, archived_at) values ($1, 'Old', 'OL', now()) returning id", [shop.shopId]);
    await purchase(id, '2026-12-01', 100n, { branchId: old as string });
    await seedStaff(shop.shopId, { userId: 'clerk', perms: ['suppliers.view', 'suppliers.financial'], branchIds: [shop.branchId, old as string] });
    const clerk = await loginAs(app, 'acme', 'clerk');
    expect(body(await clerk.get(`/suppliers/${id}`), 200).money.bills).toMatchObject([{ opens: true }]);
    expect(body(await clerk.get(`/suppliers/${id}/entries`), 200).items).toMatchObject([{ opens: true }]);
  });

  it('says nothing of money without suppliers.financial, in no list, order, search or detail', async () => {
    const id = await add('Sharma', { phone: '9876543210', daysToPay: 1 });
    await purchase(id, '2026-01-01', 543210n, { due: '2026-01-02' });
    const clerk = await staff('clerk', ['suppliers.view', 'purchases.pay']);
    const replies = [await clerk.get('/suppliers'), await clerk.get('/suppliers?search=98765'), await clerk.get(`/suppliers/${id}`)];
    for (const r of replies) {
      body(r, 200);
      expect(r.body).not.toMatch(/money|balance|overdue|advance|5432\.10/i);
    }
    expect(body(replies[1]!, 200).total).toBe(1);
    for (const url of ['/suppliers?sort=owed', '/suppliers?sort=overdue', `/suppliers/${id}/entries`]) {
      expect((await clerk.get(url)).statusCode, url).toBe(403);
    }
    expect((await (await staff('none', [])).get('/suppliers')).statusCode).toBe(403);
  });

  it('lists owed and overdue, sorted by either, within 500 ms with 20,000 purchases over 300 suppliers', async () => {
    await asSuperuser("insert into supplier (shop_id, name) select $1, 'S' || lpad(n::text, 3, '0') from generate_series(1, 300) n", [shop.shopId]);
    await asSuperuser(
      `insert into purchase (shop_id, branch_id, number, kind, supplier_id, bill_state, bill_date, due_date, prices_with_gst, cost_with_gst, actor_name)
       select $1, $2, 'MN/P/' || n, 'purchase', s.id, 'has', date '2025-01-01' + (n % 300), date '2025-02-01' + (n % 300), true, true, 'x'
       from generate_series(1, 20000) n
       join (select id, (row_number() over (order by name))::int - 1 as i from supplier where shop_id = $1) s on s.i = n % 300`,
      [shop.shopId, shop.branchId],
    );
    await asSuperuser('insert into purchase_line (shop_id, purchase_id, line_no, variant_id, qty, price, gst_rate) select $1, id, 1, $2, 1, 100, 0 from purchase where shop_id = $1', [shop.shopId, variant]);
    await asSuperuser(
      `insert into supplier_entry (shop_id, supplier_id, branch_id, kind, amount, on_date, purchase_id, actor_name)
       select shop_id, supplier_id, branch_id, 'purchase', 100, bill_date, id, 'x' from purchase where shop_id = $1`,
      [shop.shopId],
    );
    await asSuperuser(
      `with p as (insert into supplier_payment (shop_id, branch_id, supplier_id, number, paid_on, amount, actor_name)
         select shop_id, $2, id, 'MN/PP/' || name, current_date, case when name = 'S007' then 1 else 5000 end, 'x' from supplier where shop_id = $1
         returning shop_id, id, supplier_id, amount)
       insert into supplier_entry (shop_id, supplier_id, branch_id, kind, amount, on_date, payment_id, actor_name)
       select shop_id, supplier_id, $2, 'payment', -amount, current_date, id, 'x' from p`,
      [shop.shopId, shop.branchId],
    );
    await asSuperuser('analyze');
    const start = performance.now();
    const list = body(await owner.get('/suppliers?sort=overdue'), 200);
    expect(performance.now() - start).toBeLessThan(500);
    expect(list.total).toBe(300);
    expect(list.items).toHaveLength(50);
    // 67 bills of 100, less 1 paid.
    expect(list.items[0]).toMatchObject({ name: 'S007', money: { balance: '6699.00', overdue: '6699.00', final: true } });
    expect(body(await owner.get('/suppliers?sort=name&offset=299'), 200).items[0].name).toBe('S300');
  });
});
