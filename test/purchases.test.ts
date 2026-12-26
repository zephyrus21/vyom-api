import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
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

type Json = Record<string, any>;
let shop: Awaited<ReturnType<typeof seedShop>>;
let owner: Client;
let supplierId = '';

const at = (branchId = shop.branchId) => ({ 'x-branch-id': branchId });
function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply) => JSON.parse(r.body).error;
const today = () => todayIn('Asia/Kolkata');
const day = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);

const unitId = async (name: string) => (await asSuperuser('select id from unit where shop_id = $1 and name = $2', [shop.shopId, name]))[0]!.id as string;
// A product with one variant; answers the variant's and the product's ids.
async function product(name: string, over: Json = {}) {
  const made = body(
    await owner.post(
      '/products',
      {
        requestKey: randomUUID(),
        name,
        categoryId: null,
        unitId: await unitId('pcs'),
        hsn: '',
        gstRate: '0',
        tracksExpiry: false,
        lowStockLevel: null,
        packSize: null,
        pieceUnitId: null,
        optionNames: [],
        details: [],
        variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '' }],
        ...over,
      },
      at(),
    ),
    201,
  );
  const d = body(await owner.get(`/products/${made.id}`, at()), 200);
  return { id: made.id as string, variantId: d.variants[0].id as string };
}
const costOf = async (p: { id: string }) => body(await owner.get(`/products/${p.id}`, at()), 200).variants[0].costPrice as string | null;
const versionOf = async (p: { id: string }) => body(await owner.get(`/products/${p.id}`, at()), 200).version as number;

const line = (p: { variantId: string }, qty: string, price: string | null, over: Json = {}): Json => ({ variantId: p.variantId, qty, price, ...over });
const purchaseBody = (lines: Json[], over: Json = {}): Json => ({
  requestKey: randomUUID(),
  kind: 'purchase',
  supplierId,
  billState: 'later',
  billDate: today(),
  lines,
  ...over,
});
const save = (b: Json, c = owner, branchId = shop.branchId) => c.post('/purchases', b, at(branchId));
const buy = async (lines: Json[], over: Json = {}, c = owner) => body(await save(purchaseBody(lines, over), c), 201);
const made = (lines: Json[], over: Json = {}) => ({ requestKey: randomUUID(), kind: 'made', billDate: today(), lines, ...over });
const staff = async (userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) => {
  await seedStaff(shop.shopId, { userId, perms, branchIds });
  return loginAs(app, 'acme', userId);
};
const count = async (table: string) => (await asSuperuser(`select count(*)::int as n from ${table} where shop_id = $1`, [shop.shopId]))[0]!.n as number;
const gstBranch = () => asSuperuser("update branch set gstin = '19ABCDE1234F1Z5', gst_state_code = '19' where id = $1", [shop.branchId]);
const otherBranch = async () =>
  (await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'QB') returning id", [shop.shopId]))[0]!.id as string;

beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  supplierId = body(await owner.post('/suppliers', { requestKey: randomUUID(), name: 'Sharma Traders', daysToPay: 10 }, at()), 201).id;
});

// The form in the spec: rice 10 bags at 120 with 5% GST, screws 2 boxes at 90 with 18%, 500 of charges.
async function formExample() {
  const rice = await product('Rice 5 kg', { gstRate: '5' });
  const screws = await product('Wood screw', {
    gstRate: '18',
    packSize: '100',
    pieceUnitId: await unitId('pcs'),
    unitId: await unitId('box'),
    variants: [{ optionValues: [], price: '120', piecePrice: null, barcode: '' }],
  });
  return { rice, screws, lines: [line(rice, '10', '120'), line(screws, '2', '90')] };
}

describe('a purchase', () => {
  it('adds the stock, keeps each cost and owes what their bill says, once even when sent twice', async () => {
    await gstBranch();
    const { rice, screws, lines } = await formExample();
    const b = purchaseBody(lines, { charges: '500', typedTotal: '1972', billState: 'has', billNo: ' 1187 ', note: 'by lorry' });
    const p = body(await save(b), 201);
    expect(body(await save(b), 201).id).toBe(p.id);
    expect(p.number).toMatch(/^MN\/P[0-9]{4}\/0001$/);
    expect(p).toMatchObject({ kind: 'purchase', supplierName: 'Sharma Traders', billNo: '1187', costWithGst: false, pricesMissing: false, somePriced: true, billMissing: false });
    expect(p.amounts).toEqual({
      discount: '0.00', charges: '500.00', typedTotal: '1972.00', net: '1380.00', gst: '92.40', sum: '1972.40', rounding: '-0.40', total: '1972.00', final: true,
    });
    expect(p.money).toEqual({ owed: '1972.00', left: '1972.00', dueDate: day(10), state: 'unpaid' });
    expect(p.lines).toMatchObject([
      { lineNo: 1, variantId: rice.variantId, qty: '10', price: '120.00', gstRate: '5.00', value: '1200.00', gst: '60.00', total: '1260.00', onHand: '10', gone: '0', settled: '0' },
      { lineNo: 2, variantId: screws.variantId, qty: '2', price: '90.00', value: '180.00', total: '212.40', onHand: '200', gone: '0', packSize: '100' },
    ]);
    expect(await count('purchase')).toBe(1);
    expect(await count('delivery')).toBe(2);
    expect((await asSuperuser('select amount::text, kind from supplier_entry where shop_id = $1', [shop.shopId]))).toEqual([{ amount: '1972.00', kind: 'purchase' }]);
    const [log] = await asSuperuser("select notes from activity_log where shop_id = $1 and type = 'purchase'", [shop.shopId]);
    expect(log!.notes).toBe(`Recorded purchase ${p.number} from Sharma Traders.`);
  });

  it('keeps cost with GST in a branch that charges none, and takes the discount off the goods', async () => {
    const { lines } = await formExample();
    const p = await buy(lines, { discount: '100', charges: '500', dueDate: day(3), billState: 'none' });
    expect(p.costWithGst).toBe(true);
    // 100 spread over 1200 and 180 of goods: 86.96 and 13.04.
    expect(p.lines.map((l: Json) => [l.net, l.value])).toEqual([['1113.04', '1168.69'], ['166.96', '197.01']]);
    expect(p.money).toMatchObject({ owed: '1865.70', dueDate: day(3) });
    expect(p.billMissing).toBe(false);
    expect(error(await save(purchaseBody(lines, { discount: '1381' }))).message).toBe("The discount can't be more than the goods.");
  });

  it('asks again when their total is more than a rupee off', async () => {
    const rice = await product('Rice');
    const b = purchaseBody([line(rice, '10', '120')], { typedTotal: '1198.99' });
    const refused = await save(b);
    expect(refused.statusCode).toBe(409);
    expect(error(refused)).toMatchObject({ code: 'TOTAL_DIFFERS', details: { typed: '1198.99', sum: '1200.00' } });
    expect(await count('delivery')).toBe(0);
    expect((body(await save({ ...b, typedAnyway: true }), 201)).amounts).toMatchObject({ total: '1198.99', rounding: '-1.01' });
    expect((await save(purchaseBody([line(rice, '10', '120')], { typedTotal: '1201' }))).statusCode).toBe(201);
    // With a price missing there is nothing to compare: what they say is owed, not final.
    const open = await buy([line(rice, '1', null)], { typedTotal: '900' });
    expect(open).toMatchObject({ pricesMissing: true, somePriced: false, amounts: { total: '900.00', final: false } });
  });

  it('warns of the same bill number of the supplier in the year, naming the other purchase', async () => {
    const rice = await product('Rice');
    const first = await buy([line(rice, '1', '10')], { billState: 'has', billNo: 'A-7' });
    const b = purchaseBody([line(rice, '1', '10')], { billState: 'has', billNo: ' a-7 ' });
    const warned = await save(b);
    expect(warned.statusCode).toBe(409);
    expect(error(warned)).toMatchObject({ code: 'PURCHASE_SAME_BILL', details: { purchaseId: first.id, number: first.number, billDate: today() } });
    expect(error(warned).message).toContain(first.number);
    expect(error(warned).message).not.toContain('10.00');
    body(await save({ ...b, sameBillAnyway: true }), 201);
    await buy([line(rice, '1', '10')], { billState: 'has', billNo: 'A-7', billDate: day(-400) });
    await asSuperuser("update purchase set state = 'cancelled' where shop_id = $1", [shop.shopId]);
    await buy([line(rice, '1', '10')], { billState: 'has', billNo: 'A-7' });
  });

  it('refuses what cannot be bought and leaves nothing behind', async () => {
    const milk = await product('Milk', { tracksExpiry: true });
    const rice = await product('Rice');
    const service = await product('Repair', { countsStock: false });
    const old = await product('Old soap');
    await asSuperuser('update product set archived_at = now(), unit_id = null where id = $1', [old.id]);
    const no = async (lines: Json[], over: Json = {}) => {
      const r = await save(purchaseBody(lines, over));
      expect(r.statusCode, r.body).toBe(400);
      return error(r).message as string;
    };
    expect(await no([line(rice, '1', '1'), line(milk, '1', '1', { expiryDate: day(-1) })])).toBe('Milk: that date has passed. Enter today or a later date.');
    expect(await no([line(rice, '1', '1', { expiryDate: day(1) })])).toBe("Rice: this product doesn't track expiry dates.");
    expect(await no([line(rice, '1.5', '1')])).toContain("Rice: enter a whole number");
    expect(await no([line(rice, '1', '1', { inPieces: true })])).toBe("Rice: this product isn't counted in pieces.");
    expect(await no([line(service, '1', '1')])).toBe("Stock isn't counted for Repair, so it can't be bought here.");
    expect(await no(Array.from({ length: 101 }, () => line(rice, '1', '1')))).toContain('up to 100 lines');
    expect(await no([line(rice, '1', '1')], { billDate: day(1) })).toBe("The bill date can't be in the future.");
    expect(await no([line(rice, '1', '1')], { billState: 'has' })).toContain('bill number');
    expect(await no([line(old, '1', '1')])).toBe("Old soap is put away, so it can't be bought here.");
    body(await owner.post(`/suppliers/${supplierId}/archive`, { archived: true }), 204);
    expect(await no([line(rice, '1', '1')])).toBe('This supplier is put away. Take them back first.');
    expect([await count('purchase'), await count('delivery'), await count('supplier_entry')]).toEqual([0, 0, 0]);
  });

  it('says which size is put away, not the product', async () => {
    const shirt = await product('Shirt', {
      optionNames: ['Size'],
      variants: ['M', 'L'].map((s) => ({ optionValues: [s], price: '10', piecePrice: null, barcode: '' })),
    });
    await asSuperuser('update variant set archived_at = now() where id = $1', [shirt.variantId]);
    const [v] = await asSuperuser('select option_values[1] as size from variant where id = $1', [shirt.variantId]);
    expect(error(await save(purchaseBody([line(shirt, '1', '1')]))).message).toBe(`Shirt (${v!.size}) is a size that is put away, so it can't be bought here.`);
  });

  it('keeps the supplier\'s "prices with GST" when a purchase comes without prices', async () => {
    const rice = await product('Rice');
    await buy([line(rice, '1', '10')], { pricesWithGst: true });
    const unpriced = await buy([line(rice, '1', null)]);
    expect(unpriced.pricesWithGst).toBe(true);
    await asSuperuser('update purchase set prices_with_gst = false where id = $1', [unpriced.id]);
    expect(body(await owner.get(`/purchases/form?supplierId=${supplierId}`), 200).pricesWithGst).toBe(true);
  });

  it('settles sales that were waiting for stock', async () => {
    const rice = await product('Rice');
    body(
      await owner.post(
        '/bills',
        {
          requestKey: randomUUID(),
          kind: 'normal',
          lines: [{ variantId: rice.variantId, inPieces: false, qty: '4', discount: null, seen: { price: '10', gstRate: '0' } }],
          discount: null,
          customer: null,
          payments: { cash: '40' },
          seenTotal: '40',
          seen: { pricesIncludeGst: true, roundBills: true },
        },
        at(),
      ),
      201,
    );
    const p = await buy([line(rice, '10', '7')]);
    expect(p.lines[0]).toMatchObject({ settled: '4', onHand: '6', gone: '0' });
  });
});

describe('the cost price', () => {
  it('is set from the line, per pack, and the product notices', async () => {
    const { rice, screws } = await formExample();
    const version = await versionOf(rice);
    // 250 screws at 0.90 a piece with 18%: 265.50 for 2.5 boxes, 106.20 a box. The last priced line above 0 counts.
    await buy([line(rice, '10', '110'), line(screws, '250', '0.90', { inPieces: true }), line(rice, '2', '120'), line(rice, '1', '0'), line(rice, '1', null)]);
    expect(await costOf(rice)).toBe('126.00');
    expect(await costOf(screws)).toBe('106.20');
    expect(await versionOf(rice)).toBe(version + 1);
    await buy([line(rice, '1', '0')]);
    await buy([line(rice, '1', null)]);
    expect(await costOf(rice)).toBe('126.00');
  });

  it('is not set over a purchase with a later bill date, and changes no delivery', async () => {
    const rice = await product('Rice');
    body(await owner.post('/stock/in', { requestKey: randomUUID(), variantId: rice.variantId, qty: '1', inPieces: false, expiryDate: null, source: '', notes: '' }, at()), 200);
    await buy([line(rice, '1', '8')]);
    await buy([line(rice, '1', '5')], { billDate: day(-1) });
    expect(await costOf(rice)).toBe('8.00');
    expect((await asSuperuser("select value from delivery where shop_id = $1 and kind = 'in'", [shop.shopId]))[0]!.value).toBeNull();
    await buy([line(rice, '1', '9')]);
    expect(await costOf(rice)).toBe('9.00');
  });
});

describe('made here', () => {
  it('owes nothing and keeps its cost', async () => {
    const bread = await product('Bread', { tracksExpiry: true });
    const p = body(await save(made([line(bread, '20', '6', { expiryDate: day(2) })])), 201);
    expect(p).toMatchObject({ kind: 'made', supplierId: null, supplierName: '', billMissing: false, amounts: { total: '120.00' } });
    expect(p.money).toBeUndefined();
    expect(p.lines[0]).toMatchObject({ value: '120.00', onHand: '20', expiryDate: day(2) });
    expect(await count('supplier_entry')).toBe(0);
    expect(await costOf(bread)).toBe('6.00');
    for (const extra of [{ supplierId }, { charges: '1' }, { billState: 'none' }]) expect((await save(made([line(bread, '1', null)], extra))).statusCode).toBe(400);
  });
});

describe('rights', () => {
  it('lets a person without the price right record quantities only, and shows them no price anywhere', async () => {
    const rice = await product('Rice');
    await buy([line(rice, '1', '77.70')], { charges: '3.30' });
    const keeper = await staff('keeper', ['suppliers.view', 'purchases.create', 'stock.view']);
    for (const sent of [{ discount: '0' }, { charges: '1' }, { typedTotal: '1' }]) {
      expect((await save(purchaseBody([line(rice, '1', null)], sent), keeper)).statusCode).toBe(403);
    }
    expect((await save(purchaseBody([line(rice, '1', '0')]), keeper)).statusCode).toBe(403);
    const mine = await save(purchaseBody([line(rice, '2', null)]), keeper);
    body(mine, 201);
    const replies = [
      mine,
      await keeper.post('/purchases/search', {}, at()),
      await keeper.get(`/purchases/form?supplierId=${supplierId}`),
      await keeper.get(`/suppliers/${supplierId}`),
      await keeper.get(`/products/${rice.id}/deliveries`, at()),
    ];
    const first = JSON.parse(replies[1]!.body).rows.at(-1).id;
    replies.push(await keeper.get(`/purchases/${first}`));
    for (const r of replies) {
      body(r, r === mine ? 201 : 200);
      expect(r.body).not.toMatch(/77\.7|3\.30|81\.00|"(price|cost|value|total|amounts|money|owed|left_amount)"/);
    }
    expect((await keeper.get('/purchases/unpriced', at())).statusCode).toBe(403);
    body(await owner.put(`/purchases/${first}/photos/1`, PNG, { 'content-type': 'image/png', ...at() }), 204);
    expect((await keeper.get(`/purchases/${first}/photos/1`)).statusCode).toBe(403);
    body(await keeper.put(`/purchases/${first}/photos/2`, PNG, { 'content-type': 'image/png', ...at() }), 204);
    // Without the price right only an empty place is filled: what is there stays.
    const png = { 'content-type': 'image/png', ...at() };
    const other = Buffer.concat([PNG, Buffer.from([2])]);
    body(await keeper.put(`/purchases/${first}/photos/2`, PNG, png), 204);
    expect((await keeper.put(`/purchases/${first}/photos/1`, other, png)).statusCode).toBe(403);
    expect((await keeper.del(`/purchases/${first}/photos/1`, at())).statusCode).toBe(403);
    expect(body(await owner.get(`/purchases/${first}`), 200).photos.map((x: Json) => x.no)).toEqual([1, 2]);
    expect(body(await owner.get('/purchases/unpriced', at()), 200)).toEqual({ count: 1 });
  });

  it('shows what is owed only with the supplier money right', async () => {
    const rice = await product('Rice');
    const p = await buy([line(rice, '1', '50')], { billDate: day(-20) });
    const manager = await staff('manager', ['suppliers.view', 'purchases.create', 'items.cost']);
    const seen = body(await manager.get(`/purchases/${p.id}`), 200);
    expect(seen.amounts.total).toBe('50.00');
    expect(seen.money).toBeUndefined();
    const list = body(await manager.post('/purchases/search', {}, at()), 200);
    expect(list.rows[0].money).toBeUndefined();
    for (const state of ['unpaid', 'overdue']) expect((await manager.post('/purchases/search', { state }, at())).statusCode).toBe(403);
    expect(body(await owner.post('/purchases/search', { state: 'overdue' }, at()), 200).rows).toMatchObject([
      { id: p.id, total: '50.00', money: { owed: '50.00', left: '50.00', state: 'overdue' } },
    ]);
    const nobody = await staff('nobody', ['stock.view']);
    expect((await nobody.get(`/purchases/${p.id}`)).statusCode).toBe(403);
    expect((await save(purchaseBody([line(rice, '1', null)]), nobody)).statusCode).toBe(403);
  });

  it('keeps another branch out, and a closed branch for the owner', async () => {
    const rice = await product('Rice');
    const p = await buy([line(rice, '1', '50')]);
    const second = await otherBranch();
    const there = await staff('there', ['suppliers.view', 'purchases.create', 'items.cost'], [second]);
    expect((await there.get(`/purchases/${p.id}`)).statusCode).toBe(404);
    expect((await there.put(`/purchases/${p.id}/photos/1`, PNG, { 'content-type': 'image/png', ...at(second) })).statusCode).toBe(404);
    expect((await there.get(`/purchases/${p.id}/photos/1`)).statusCode).toBe(404);
    expect((await owner.put(`/purchases/${p.id}/photos/1`, PNG, { 'content-type': 'image/png', ...at(second) })).statusCode).toBe(404);
    expect(body(await there.post('/purchases/search', {}, at(second)), 200).rows).toEqual([]);
    expect((await save(purchaseBody([line(rice, '1', null)]), there)).statusCode).toBe(403);
    await asSuperuser('update branch set is_open = false where id = $1', [second]);
    expect(error(await save(purchaseBody([line(rice, '1', null)]), there, second)).code).toBe('BRANCH_CLOSED');
    body(await save(purchaseBody([line(rice, '1', null)]), owner, second), 201);
  });
});

describe('reading', () => {
  it('searches, filters, pages and totals without the cancelled ones', async () => {
    const rice = await product('Basmati');
    const soap = await product('Soap');
    const a = await buy([line(rice, '1', '10')], { billState: 'has', billNo: 'ZX-99', billDate: day(-2) });
    const b = await buy([line(soap, '1', null)], { billDate: day(-1) });
    const c = body(await save(made([line(rice, '2', '4')])), 201);
    const d = await buy([line(soap, '1', '100')]);
    await asSuperuser("update purchase set state = 'cancelled' where id = $1", [d.id]);
    const find = async (q: Json) => body(await owner.post('/purchases/search', q, at()), 200);
    const ids = async (q: Json) => (await find(q)).rows.map((r: Json) => r.id);

    const all = await find({});
    expect(all.rows.map((r: Json) => r.id)).toEqual([d.id, c.id, b.id, a.id]);
    expect(all).toMatchObject({ more: false, total: '18.00' });
    expect(all.rows[0]).toMatchObject({ cancelled: true });
    expect(await ids({ before: c.id })).toEqual([b.id, a.id]);
    expect(await ids({ search: 'zx-9' })).toEqual([a.id]);
    expect(await ids({ search: 'basm' })).toEqual([c.id, a.id]);
    expect(await ids({ search: 'sharma' })).toEqual([d.id, b.id, a.id]);
    expect(await ids({ search: a.number })).toEqual([a.id]);
    expect(await ids({ from: day(-1), to: day(-1) })).toEqual([b.id]);
    expect(await ids({ supplierId })).toEqual([d.id, b.id, a.id]);
    expect(await ids({ state: 'prices_missing' })).toEqual([b.id]);
    expect(await ids({ state: 'bill_missing' })).toEqual([b.id]);
    expect(await ids({ state: 'cancelled' })).toEqual([d.id]);
    expect(await ids({ state: 'still_to_come' })).toEqual([]);
    expect(await ids({ state: 'unpaid' })).toEqual([b.id, a.id]);
  });

  it('pages at 50', async () => {
    const rice = await product('Rice');
    for (let i = 0; i < 51; i++) await buy([line(rice, '1', '1')]);
    const first = body(await owner.post('/purchases/search', {}, at()), 200);
    expect(first).toMatchObject({ more: true, total: '51.00' });
    const rest = body(await owner.post('/purchases/search', { before: first.rows.at(-1).id }, at()), 200);
    expect([first.rows.length, rest.rows.length, rest.more]).toEqual([50, 1, false]);
  });

  it("offers what was bought from a supplier, and lists a product's deliveries", async () => {
    const rice = await product('Rice');
    const soap = await product('Soap');
    await buy([line(rice, '1', '10')], { billDate: day(-3), pricesWithGst: false });
    await buy([line(soap, '1', '20')], { billDate: day(-2) });
    const last = await buy([line(rice, '2', null)], { pricesWithGst: true });
    const form = body(await owner.get(`/purchases/form?supplierId=${supplierId}`), 200);
    expect(form.pricesWithGst).toBe(false); // the unpriced purchase's switch says nothing
    // The last price of rice is that of the last priced line.
    expect(form.products.map((p: Json) => [p.name, p.price, p.on])).toEqual([['Soap', '20.00', day(-2)], ['Rice', '10.00', day(-3)]]);
    expect(body(await owner.get(`/suppliers/${supplierId}`), 200).products).toEqual(form.products);

    const list = body(await owner.get(`/products/${rice.id}/deliveries`, at()), 200);
    expect(list.more).toBe(false);
    expect(list.items).toMatchObject([
      { kind: 'purchase', supplierName: 'Sharma Traders', purchaseId: last.id, number: last.number, qty: '2', left: '2', cost: null, day: today() },
      { kind: 'purchase', qty: '1', left: '1', cost: '10.00', day: day(-3) },
    ]);
    expect(body(await owner.get(`/products/${rice.id}/deliveries?before=${list.items[0].id}`, at()), 200).items).toHaveLength(1);
    const stocker = await staff('stocker', ['stock.view']);
    expect(body(await stocker.get(`/products/${rice.id}/deliveries`, at()), 200).items[0].supplierName).toBeUndefined();
    expect((await stocker.get(`/purchases/form?supplierId=${supplierId}`)).statusCode).toBe(403);
  });

  it('keeps up to three photos', async () => {
    const rice = await product('Rice');
    const p = await buy([line(rice, '1', '1')]);
    const png = { 'content-type': 'image/png', ...at() };
    for (const no of [1, 2, 3]) body(await owner.put(`/purchases/${p.id}/photos/${no}`, PNG, png), 204);
    expect((await owner.put(`/purchases/${p.id}/photos/4`, PNG, png)).statusCode).toBe(404);
    expect(error(await owner.put(`/purchases/${p.id}/photos/1`, Buffer.from('no'), png)).code).toBe('PHOTO_INVALID');
    body(await owner.del(`/purchases/${p.id}/photos/2`, at()), 204);
    const seen = body(await owner.get(`/purchases/${p.id}`), 200);
    expect(seen.photos.map((x: Json) => x.no)).toEqual([1, 3]);
    const got = await owner.get(`/purchases/${p.id}/photos/1?v=${seen.photos[0].version}`);
    expect(got.rawPayload.equals(PNG)).toBe(true);
    expect(got.headers['cache-control']).toContain('immutable');
  });
});

describe('putting a supplier away', () => {
  it('is refused while a purchase of theirs misses a price', async () => {
    const rice = await product('Rice');
    await buy([line(rice, '1', null)]);
    const refused = await owner.post(`/suppliers/${supplierId}/archive`, { archived: true });
    expect(refused.statusCode).toBe(409);
    expect(error(refused).message).toBe('A purchase from this supplier still misses a price. Enter the prices first.');
    await asSuperuser("update purchase set state = 'cancelled' where shop_id = $1", [shop.shopId]);
    body(await owner.post(`/suppliers/${supplierId}/archive`, { archived: true }), 204);
  });
});
