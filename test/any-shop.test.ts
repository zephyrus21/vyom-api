import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { HEADINGS } from '../src/import.ts';
import { ALL_PERMISSIONS, ROLE_PRESETS } from '../src/shared/permissions.ts';
import { STARTER_KEYS, STARTER_LISTS, STARTER_REASONS, type StarterKey } from '../src/shared/starter-lists.ts';
import { asSuperuser, loginAs, loginPlatformAs, OWNER_PASSWORD, resetDb, seedPlatformAdmin, type Client, type Reply } from './helpers.ts';

// Every shop starts from the "Any shop" list and is set up through the public HTTP routes: lists, settings, products,
// stock. The one exception is the route list: the cost test reads the shop routes buildApp reports (its onRoute hook),
// so it can check that every route is covered. Expected amounts are worked out by hand in the comments; none is
// computed with the code under test. Money is in rupees with two decimals and quantities in units with up to three.

type Json = Record<string, any>;

let app: App;
// Every route buildApp registers with access 'shop', as the cost test's route check reads them.
const shopRoutes: { method: string; url: string }[] = [];
beforeAll(async () => {
  app = await buildApp({
    onRoute: (route) => {
      if (route.config?.access !== 'shop') return;
      for (const method of [route.method].flat()) shopRoutes.push({ method, url: route.url });
    },
  });
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(resetDb);

// The shop's own day. Vyom's default timezone is Asia/Kolkata, and dates are written relative to it so the tests pass on any day.
const SHOP_TZ = 'Asia/Kolkata';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: SHOP_TZ });
function daysFromToday(n: number): string {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

type Shop = { c: Client; branch: string };
const at = (s: Shop) => ({ 'x-branch-id': s.branch });
// The first day of the month `back` months before this one.
function monthStart(back: number): string {
  const d = new Date(`${today().slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - back);
  return d.toISOString().slice(0, 10);
}

async function addPerson(s: Shop, name: string, firstDay: string, kind: 'monthly' | 'daily', amount: string, over: Json = {}): Promise<string> {
  const rate = { kind, amount, daysOff: '0', holidaysPaid: true };
  return body(await s.c.post('/people', { requestKey: randomUUID(), name, branchId: s.branch, firstDay, rate, ...over }), 201).id;
}
async function markDay(s: Shop, personId: string, date: string, mark: string, was: string | null = null): Promise<void> {
  const marks = [{ personId, mark, was: was && { mark: was, note: '' } }];
  body(await s.c.put('/attendance/day', { date, marks }, at(s)), 200);
}
// Confirms what GET next offers, taking in every correction.
async function confirmNext(s: Shop, personId: string, over: Json = {}, to = ''): Promise<Json> {
  const next = body(await s.c.get(`/pay/people/${personId}/next${to && `?to=${to}`}`), 200);
  const lines = next.corrections.map((c: Json) => ({ kind: 'correction', forPayslipId: c.payslipId, amount: c.amount }));
  const b = { requestKey: randomUUID(), seen: next.seen, lines, takeBack: '0', ...(to && { to }), ...over };
  return body(await s.c.post(`/pay/people/${personId}/payslips`, b, at(s)), 201);
}
const cashPay = (kind: string, amount: string, note = '') =>
  ({ requestKey: randomUUID(), kind, amount, note, date: today(), parts: [{ way: 'cash', accountId: null, amount }] });
const payStaff = async (s: Shop, personId: string, kind: string, amount: string, note = ''): Promise<Json> =>
  body(await s.c.post(`/pay/people/${personId}/payments`, cashPay(kind, amount, note), at(s)), 201);

// Staff work the same whatever the shop sells: a monthly and a daily person are marked, confirmed, paid and corrected.
async function staffAtWork(s: Shop): Promise<void> {
  const due = async (id: string) => body(await s.c.get(`/people/${id}`), 200).due;
  // Monthly, 12000 for the whole of last month.
  const monthly = await addPerson(s, 'Asha', monthStart(1), 'monthly', '12000');
  await markDay(s, monthly, monthStart(1), 'present');
  expect(await confirmNext(s, monthly)).toMatchObject({ toPay: '12000.00' });
  await payStaff(s, monthly, 'pay', '12000');
  expect(await due(monthly)).toBe('0.00');

  // Daily, 600: two days confirmed and paid, then one of them corrected to a half day, taken into the next payslip.
  const [three, two, one] = [daysFromToday(-3), daysFromToday(-2), daysFromToday(-1)];
  const daily = await addPerson(s, 'Binu', three, 'daily', '600');
  await markDay(s, daily, three, 'present');
  await markDay(s, daily, two, 'present');
  expect(await confirmNext(s, daily, {}, two)).toMatchObject({ toPay: '1200.00' });
  await payStaff(s, daily, 'pay', '1200');
  await markDay(s, daily, three, 'half', 'present');
  await markDay(s, daily, one, 'present');
  // 600 for yesterday, less 300.
  expect(await confirmNext(s, daily, {}, one)).toMatchObject({ toPay: '300.00' });
  await payStaff(s, daily, 'pay', '300');
  expect(await due(daily)).toBe('0.00');
}

// Creates the shop as the platform admin does, with the "Any shop" starter, then the owner changes the
// temporary password and signs in again. The branch id comes from GET /branches.
const ADMIN_EMAIL = 'admin@ops.example';
const ADMIN_PASSWORD = 'admin-password-1';
const OWNER_NEW_PASSWORD = 'owner-password-2';
async function start(slug: string, starter: StarterKey = 'any'): Promise<Shop> {
  await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
  const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
  body(
    await admin.post('/platform/shops', {
      name: slug,
      slug,
      branch: { name: 'Main', code: 'MN' },
      owner: { userId: 'owner', name: 'Owner', password: OWNER_PASSWORD },
      starter,
    }),
    201,
  );
  const first = await loginAs(app, slug, 'owner');
  body(await first.post('/me/password', { current: OWNER_PASSWORD, next: OWNER_NEW_PASSWORD }), 204);
  const c = await loginAs(app, slug, 'owner', OWNER_NEW_PASSWORD);
  const branches: Json[] = body(await c.get('/branches'), 200);
  return { c, branch: branches[0]!.id };
}

// The body of a reply, after checking its status. Failures show the server's message.
function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const errorOf = (r: Reply): { code: string; message: string } => JSON.parse(r.body).error;

async function addUnit(s: Shop, name: string, allowsDecimals: boolean): Promise<string> {
  return body(await s.c.post('/lists/units', { name, allowsDecimals }), 201).id;
}
async function addCategory(s: Shop, name: string): Promise<string> {
  return body(await s.c.post('/lists/categories', { name }), 201).id;
}
async function unitId(s: Shop, name: string): Promise<string> {
  const lists = body(await s.c.get('/lists'), 200);
  return lists.units.find((u: Json) => u.name === name).id;
}
async function reasonId(s: Shop, name: string): Promise<string> {
  const lists = body(await s.c.get('/lists'), 200);
  return lists.reasons.find((r: Json) => r.name === name).id;
}

// Changes some switches and levels. The settings route wants every field, so the current ones are sent back.
async function settings(s: Shop, change: Json): Promise<void> {
  const current = body(await s.c.get('/shop/settings'), 200);
  body(await s.c.patch('/shop/settings', { ...current, ...change }), 200);
}

// A product body with the form's defaults: no category, no options, no details, no expiry, GST 5.
function productBody(over: Json): Json {
  return {
    name: '',
    categoryId: null,
    unitId: '',
    hsn: '',
    gstRate: '5',
    tracksExpiry: false,
    lowStockLevel: null,
    packSize: null,
    pieceUnitId: null,
    optionNames: [],
    details: [],
    variants: [],
    ...over,
  };
}
// One variant row of the form.
const variant = (optionValues: string[], price: string, over: Json = {}): Json => ({
  optionValues,
  price,
  piecePrice: null,
  barcode: '',
  ...over,
});

async function newProduct(s: Shop, over: Json): Promise<string> {
  const r = await s.c.post('/products', { ...productBody(over), requestKey: randomUUID() }, at(s));
  return body(r, 201).id;
}
async function detail(s: Shop, id: string): Promise<Json> {
  return body(await s.c.get(`/products/${id}`, at(s)), 200);
}
// The id of the variant with these option values, in the order the product's options are named.
function vid(d: Json, ...optionValues: string[]): string {
  const found = d.variants.find((x: Json) => JSON.stringify(x.optionValues) === JSON.stringify(optionValues));
  if (!found) throw new Error(`no variant ${optionValues.join('/')}`);
  return found.id;
}
const statusesOf = (d: Json): string[] => d.variants.map((x: Json) => x.status);

async function stockIn(s: Shop, variantId: string, qty: string, over: Json = {}): Promise<Reply> {
  return s.c.post('/stock/in', { requestKey: randomUUID(), variantId, qty, inPieces: false, expiryDate: null, source: '', notes: '', ...over }, at(s));
}
async function stockOut(s: Shop, variantId: string, qty: string, reason: string, over: Json = {}): Promise<Reply> {
  const reasonIdValue = await reasonId(s, reason);
  return s.c.post('/stock/out', { requestKey: randomUUID(), variantId, qty, inPieces: false, reasonId: reasonIdValue, isLoss: false, notes: '', ...over }, at(s));
}
async function summary(s: Shop): Promise<Json> {
  return body(await s.c.get('/products/summary', at(s)), 200);
}
// The stock list, in name order. `query` is extra text such as '&search=Anita' or '&status=low'.
async function listing(s: Shop, query = ''): Promise<Json> {
  return body(await s.c.get(`/products?sort=name&offset=0${query}`, at(s)), 200);
}
async function history(s: Shop, id: string): Promise<Json[]> {
  return body(await s.c.get(`/products/${id}/history`, at(s)), 200).items;
}
async function batches(s: Shop, id: string): Promise<Json[]> {
  return body(await s.c.get(`/products/${id}/batches`, at(s)), 200).items;
}

describe('any shop: six kinds of shop, set up from "Any shop" through public routes only', () => {
  it('shoes: sizes and colours; one size runs out while the others stay in stock', async () => {
    const s = await start('any-shoes');
    await settings(s, { usesExpiry: false, usesPacks: false });
    const pair = await addUnit(s, 'pair', false);
    const men = await addCategory(s, 'Men');
    const id = await newProduct(s, {
      name: 'Running shoe',
      categoryId: men,
      unitId: pair,
      gstRate: '18',
      optionNames: ['Size', 'Colour'],
      variants: [
        variant(['6', 'Black'], '1999', { costPrice: '1200', barcode: 'SH-6-BK', openingQty: '6' }),
        variant(['7', 'Black'], '1999', { costPrice: '1200', barcode: 'SH-7-BK', openingQty: '10' }),
        variant(['8', 'Black'], '1999', { costPrice: '1200', barcode: 'SH-8-BK', openingQty: '12' }),
        variant(['9', 'Black'], '1999', { costPrice: '1200', barcode: 'SH-9-BK', openingQty: '4' }),
      ],
    });
    let d = await detail(s, id);
    // Status by hand, low at 5 or fewer pairs: 6 ok, 7 ok, 8 ok, 9 low (4).
    expect(statusesOf(d)).toEqual(['ok', 'ok', 'ok', 'low']);
    // Value at 1999 a pair: (10 + 12 + 4 + 6) x 1999 = 32 x 1999 = 63968, so 63968.00.
    expect(await summary(s)).toEqual({ products: 1, stockValue: '63968.00', lowOrOut: 1, expiring: 0, short: 0 });

    // Stock out of size 6 takes all six pairs: that size is out.
    const sold = body(await stockOut(s, vid(d, '6', 'Black'), '6', 'Used in the shop'), 200);
    expect(sold).toEqual({ variantId: vid(d, '6', 'Black'), stock: { packs: '0', loose: '0' }, status: 'out' });
    d = await detail(s, id);
    expect(statusesOf(d)).toEqual(['out', 'ok', 'ok', 'low']);
    // The product counts once in the tile: one product is low or out, however many of its sizes are.
    // Value: 0 + 10 x 1999 + 12 x 1999 + 4 x 1999 = 26 x 1999 = 51974.
    expect(await summary(s)).toEqual({ products: 1, stockValue: '51974.00', lowOrOut: 1, expiring: 0, short: 0 });
    const afterSale = await listing(s);
    expect(afterSale.items[0]).toMatchObject({ lowCount: 1, outCount: 1 });

    // Five pairs of size 9, with four on hand: refused, and the answer says how many are there.
    const tooMany = await stockOut(s, vid(d, '9', 'Black'), '5', 'Used in the shop');
    expect(tooMany.statusCode).toBe(409);
    expect(errorOf(tooMany)).toMatchObject({ code: 'NOT_ENOUGH_STOCK', message: 'Only 4 pair in stock.' });
    // Half a pair is refused: the unit does not allow decimals.
    const halfPair = await stockOut(s, vid(d, '7', 'Black'), '2.5', 'Used in the shop');
    expect(halfPair.statusCode).toBe(400);
    expect(errorOf(halfPair).message).toBe('Enter a whole number, such as 2. “pair” can\'t be split.');

    // Four pairs of size 6 come in: 4 is low again. Value: 4 x 1999 more, so 51974 + 7996 = 59970.
    expect(body(await stockIn(s, vid(d, '6', 'Black'), '4'), 200).status).toBe('low');
    d = await detail(s, id);
    expect(statusesOf(d)).toEqual(['low', 'ok', 'ok', 'low']);
    expect(await summary(s)).toEqual({ products: 1, stockValue: '59970.00', lowOrOut: 1, expiring: 0, short: 0 });
    expect((await listing(s, '&status=low')).items.map((p: Json) => p.name)).toEqual(['Running shoe']);

    // Search by name, by option value and by barcode.
    expect((await listing(s, '&search=running')).total).toBe(1);
    expect((await listing(s, '&search=Black')).total).toBe(1);
    const byBarcode = await listing(s, '&search=SH-8-BK');
    expect(byBarcode.items).toHaveLength(1);
    expect(byBarcode.items[0]).toMatchObject({ name: 'Running shoe', matchedBarcode: true });

    // History, newest first: 4 openings, one out, one in.
    const log = await history(s, id);
    expect(log).toHaveLength(6);
    expect(log[0]).toMatchObject({ type: 'in', variantLabel: 'Running shoe (6, Black)', qty: '4' });
    expect(log[1]).toMatchObject({ type: 'used', variantLabel: 'Running shoe (6, Black)', qty: '6', reason: 'Used in the shop', isLoss: false });
  });

  it('screws: sold by the box and by the piece; value and status with loose pieces', async () => {
    const s = await start('any-screws');
    await settings(s, { usesOptions: false, usesExpiry: false });
    const fasteners = await addCategory(s, 'Fasteners');
    const id = await newProduct(s, {
      name: 'Wood screw 1in',
      categoryId: fasteners,
      unitId: await unitId(s, 'box'),
      pieceUnitId: await unitId(s, 'pcs'),
      packSize: '100',
      gstRate: '18',
      variants: [variant([], '180', { costPrice: '120', openingQty: '3' })],
    });
    let d = await detail(s, id);
    const screw = vid(d);
    // Three boxes of 100: 3 boxes is low (at or below 5 boxes). Value 3 x 180 = 540.
    expect(statusesOf(d)).toEqual(['low']);
    expect(await summary(s)).toEqual({ products: 1, stockValue: '540.00', lowOrOut: 1, expiring: 0, short: 0 });

    // 40 pieces: no loose pieces yet, so one box is opened. 2 boxes and 60 loose. Piece price 180 / 100 = 1.80.
    // Value: 2 x 180 + 60 x 1.80 = 360 + 108 = 468.
    const forty = body(await stockOut(s, screw, '40', 'Used in the shop', { inPieces: true }), 200);
    expect(forty).toEqual({ variantId: screw, stock: { packs: '2', loose: '60' }, status: 'low' });
    expect(await batches(s, id)).toMatchObject([{ packs: '2', loose: '60' }]);
    expect(await summary(s)).toMatchObject({ stockValue: '468.00' });
    d = await detail(s, id);
    expect(d.variants[0].piecePrice).toBeNull();
    expect(d.variants[0].stock).toEqual({ packs: '2', loose: '60' });

    // Packs are not split: 1.5 boxes is refused.
    const half = await stockOut(s, screw, '1.5', 'Used in the shop');
    expect(half.statusCode).toBe(400);
    expect(errorOf(half).message).toBe('Enter a whole number, such as 2. To count loose pcs, choose pcs above.');

    // One box: 1 box and 60 loose. Value 180 + 108 = 288.
    body(await stockOut(s, screw, '1', 'Used in the shop'), 200);
    expect(await summary(s)).toMatchObject({ stockValue: '288.00' });
    // One more box: no boxes, 60 loose. Value 60 x 1.80 = 108, still low.
    expect(body(await stockOut(s, screw, '1', 'Used in the shop'), 200)).toEqual({
      variantId: screw,
      stock: { packs: '0', loose: '60' },
      status: 'low',
    });
    expect(await summary(s)).toEqual({ products: 1, stockValue: '108.00', lowOrOut: 1, expiring: 0, short: 0 });

    // 70 pieces when 60 are loose: refused with what is there.
    const tooMany = await stockOut(s, screw, '70', 'Used in the shop', { inPieces: true });
    expect(errorOf(tooMany)).toMatchObject({ code: 'NOT_ENOUGH_STOCK', message: 'Only 60 pcs in stock.' });

    // The last 60 pieces: nothing sellable. Out, with value 0.00.
    expect(body(await stockOut(s, screw, '60', 'Used in the shop', { inPieces: true }), 200).status).toBe('out');
    expect(await summary(s)).toEqual({ products: 1, stockValue: '0.00', lowOrOut: 1, expiring: 0, short: 0 });
    expect(await batches(s, id)).toEqual([]);

    // History, newest first: the last 60 pieces, two boxes, one 40-piece removal and the opening.
    const log = await history(s, id);
    expect(log.map((m: Json) => [m.type, m.qty, m.inPieces])).toEqual([
      ['used', '60', true],
      ['used', '1', false],
      ['used', '1', false],
      ['used', '40', true],
      ['opening', '3', false],
    ]);

    // Stock in: two boxes, then 30 loose pieces by the piece, then one more box. Each delivery keeps its own batch.
    // 2 boxes: status low. Value 2 x 180 = 360, then + 30 x 1.80 = 54: 414. Then + 1 box: 3 boxes and 30 pieces, 540 + 54 = 594.
    expect(body(await stockIn(s, screw, '2'), 200).status).toBe('low');
    expect(body(await stockIn(s, screw, '30', { inPieces: true }), 200)).toEqual({
      variantId: screw,
      stock: { packs: '2', loose: '30' },
      status: 'low',
    });
    expect(await summary(s)).toEqual({ products: 1, stockValue: '414.00', lowOrOut: 1, expiring: 0, short: 0 });
    body(await stockIn(s, screw, '1'), 200);
    expect(await batches(s, id)).toMatchObject([{ packs: '2', loose: '0' }, { packs: '0', loose: '30' }, { packs: '1', loose: '0' }]);
    expect(await summary(s)).toEqual({ products: 1, stockValue: '594.00', lowOrOut: 1, expiring: 0, short: 0 });
    // The three receipts, newest first: a box, 30 pieces by the piece, and 2 boxes.
    expect((await history(s, id)).slice(0, 3).map((m: Json) => [m.type, m.qty, m.inPieces])).toEqual([
      ['in', '1', false],
      ['in', '30', true],
      ['in', '2', false],
    ]);
  });

  it('wire: sold by the metre with decimals; a unit without decimals refuses 2.5', async () => {
    const s = await start('any-wire');
    await settings(s, { usesOptions: false, usesPacks: false, usesExpiry: false, lowStockLevel: '10' });
    const electrical = await addCategory(s, 'Electrical');
    const id = await newProduct(s, {
      name: 'Copper wire',
      categoryId: electrical,
      unitId: await unitId(s, 'm'),
      gstRate: '18',
      variants: [variant([], '42', { costPrice: '30', barcode: 'WIRE-1MM', openingQty: '120' })],
    });
    let d = await detail(s, id);
    const wire = vid(d);
    // 120 m, shop level 10: In stock. Value 120 x 42 = 5040.
    expect(statusesOf(d)).toEqual(['ok']);
    expect(await summary(s)).toEqual({ products: 1, stockValue: '5040.00', lowOrOut: 0, expiring: 0, short: 0 });

    // Cut 1.5 m: 118.5 m left. Value 118.5 x 42 = 4977.
    expect(body(await stockOut(s, wire, '1.5', 'Used in the shop'), 200)).toEqual({
      variantId: wire,
      stock: { packs: '118.5', loose: '0' },
      status: 'ok',
    });
    expect(await summary(s)).toMatchObject({ stockValue: '4977.00' });

    // More than is on hand: refused, with the amount in metres.
    const tooMuch = await stockOut(s, wire, '200', 'Used in the shop');
    expect(errorOf(tooMuch)).toMatchObject({ code: 'NOT_ENOUGH_STOCK', message: 'Only 118.5 m in stock.' });

    // Cut 110.5 m: 8 m left, at or below 10, so low. Value 8 x 42 = 336.
    expect(body(await stockOut(s, wire, '110.5', 'Used in the shop'), 200).status).toBe('low');
    d = await detail(s, id);
    expect(statusesOf(d)).toEqual(['low']);
    expect(await summary(s)).toEqual({ products: 1, stockValue: '336.00', lowOrOut: 1, expiring: 0, short: 0 });

    // A joint counted in pieces, a unit without decimals: 2.5 is refused, 3 is accepted (3 is low at level 10).
    const joint = await newProduct(s, { name: 'Wire joint', unitId: await unitId(s, 'pcs'), variants: [variant([], '5')] });
    const jointId = vid(await detail(s, joint));
    const half = await stockIn(s, jointId, '2.5');
    expect(half.statusCode).toBe(400);
    expect(errorOf(half).message).toBe('Enter a whole number, such as 2. “pcs” can\'t be split.');
    expect(body(await stockIn(s, jointId, '3'), 200)).toMatchObject({ stock: { packs: '3', loose: '0' }, status: 'low' });
    // Value 336 + 3 x 5 = 351. Two products, both low.
    expect(await summary(s)).toEqual({ products: 2, stockValue: '351.00', lowOrOut: 2, expiring: 0, short: 0 });
    // A delivery of 10.5 m of the same wire, with decimals: 8 + 10.5 = 18.5 m, In stock above 10.
    // Value 18.5 x 42 = 777, plus the joint's 15 = 792.
    expect(body(await stockIn(s, wire, '10.5'), 200)).toEqual({ variantId: wire, stock: { packs: '18.5', loose: '0' }, status: 'ok' });
    expect(await summary(s)).toEqual({ products: 2, stockValue: '792.00', lowOrOut: 1, expiring: 0, short: 0 });

    // Search by name and by the item's barcode.
    expect((await listing(s, '&search=copper')).total).toBe(1);
    const byCode = await listing(s, '&search=WIRE-1MM');
    expect(byCode.items[0]).toMatchObject({ name: 'Copper wire', matchedBarcode: true });

    // History, newest first: the delivery, the two cuts, then the opening.
    const log = await history(s, id);
    expect(log.map((m: Json) => [m.type, m.qty])).toEqual([
      ['in', '10.5'],
      ['used', '110.5'],
      ['used', '1.5'],
      ['opening', '120'],
    ]);
  });

  it('bread: two expiry dates, the soonest goes first; one batch is written off as a loss', async () => {
    const s = await start('any-bread');
    await settings(s, { usesOptions: false, usesPacks: false, expiringSoonDays: 3 });
    const breads = await addCategory(s, 'Breads');
    const loaf = await addUnit(s, 'loaf', false);
    const soon = daysFromToday(2);
    const later = daysFromToday(6);
    const id = await newProduct(s, {
      name: 'White bread 400 g',
      categoryId: breads,
      unitId: loaf,
      gstRate: '0',
      tracksExpiry: true,
      variants: [variant([], '40', { costPrice: '25', barcode: 'BRD-400', openingQty: '5', openingExpiry: soon })],
    });
    const bread = vid(await detail(s, id));

    // A second batch with a later date. 5 + 4 = 9 loaves, value 9 x 40 = 360.
    expect(body(await stockIn(s, bread, '4', { expiryDate: later }), 200).status).toBe('ok');
    // A date before the shop's today is refused.
    const past = await stockIn(s, bread, '1', { expiryDate: daysFromToday(-1) });
    expect(errorOf(past)).toMatchObject({ code: 'VALIDATION', message: 'That date has passed. Enter today or a later date.' });

    expect(await batches(s, id)).toMatchObject([
      { expiryDate: soon, packs: '5', loose: '0' },
      { expiryDate: later, packs: '4', loose: '0' },
    ]);
    expect(await summary(s)).toEqual({ products: 1, stockValue: '360.00', lowOrOut: 0, expiring: 1, short: 0 });
    expect((await listing(s, '&status=expiring')).total).toBe(1);

    // Three loaves out: the soonest batch gives them. 2 left there, 4 later. Value 6 x 40 = 240.
    body(await stockOut(s, bread, '3', 'Used in the shop'), 200);
    const afterOut = await batches(s, id);
    expect(afterOut).toMatchObject([
      { expiryDate: soon, packs: '2' },
      { expiryDate: later, packs: '4' },
    ]);
    expect(await summary(s)).toMatchObject({ stockValue: '240.00' });

    // The 2 loaves on the soonest date are written off as a loss: 2 x cost 25 = 50.00. Left: 4 later loaves, low at 5.
    const soonBatch = afterOut.find((b) => b.expiryDate === soon);
    if (!soonBatch) throw new Error('no batch on the soonest date');
    const writeOff = await s.c.post(`/stock/batches/${soonBatch.id}/write-off`, { version: soonBatch.version }, at(s));
    expect(writeOff.statusCode, writeOff.body).toBe(204);
    expect(await batches(s, id)).toMatchObject([{ expiryDate: later, packs: '4', loose: '0' }]);
    // Value 4 x 40 = 160. The soonest date is now six days off, past the 3-day warning.
    expect(await summary(s)).toEqual({ products: 1, stockValue: '160.00', lowOrOut: 1, expiring: 0, short: 0 });
    expect((await detail(s, id)).variants[0].status).toBe('low');

    // History, newest first: the write-off with its loss, the 3 loaves out, the second batch, the opening.
    const log = await history(s, id);
    expect(log.map((m: Json) => m.type)).toEqual(['write_off', 'used', 'in', 'opening']);
    expect(log[0]).toMatchObject({ qty: '2', isLoss: true, lossValue: '50.00', reason: null });
    expect(log[1]).toMatchObject({ qty: '3', isLoss: false, reason: 'Used in the shop' });
  });

  it('books: an Author detail is searchable, offered as a label, and a damaged copy is a loss', async () => {
    const s = await start('any-books');
    await settings(s, { usesOptions: false, usesExpiry: false, usesPacks: false });
    const fiction = await addCategory(s, 'Fiction');
    const pcs = await unitId(s, 'pcs');
    const first = await newProduct(s, {
      name: 'Clear Light of Day',
      categoryId: fiction,
      unitId: pcs,
      gstRate: '0',
      hsn: '4901',
      details: [
        { label: 'Author', value: 'Anita Desai' },
        { label: 'Publisher', value: 'Penguin' },
      ],
      variants: [variant([], '350', { costPrice: '210', barcode: '9780143', openingQty: '6' })],
    });
    const second = await newProduct(s, {
      name: "Midnight's Children",
      categoryId: fiction,
      unitId: pcs,
      gstRate: '0',
      details: [{ label: 'Author', value: 'Salman Rushdie' }],
      variants: [variant([], '420', { costPrice: '260', barcode: '9780143991', openingQty: '12' })],
    });
    // Value 6 x 350 + 12 x 420 = 2100 + 5040 = 7140.
    expect(await summary(s)).toEqual({ products: 2, stockValue: '7140.00', lowOrOut: 0, expiring: 0, short: 0 });

    // Two damaged copies, a loss at cost: 2 x 210 = 420. Left 4, low at 5.
    const damaged = body(await stockOut(s, vid(await detail(s, first)), '2', 'Damaged', { isLoss: true }), 200);
    expect(damaged).toMatchObject({ status: 'low', stock: { packs: '4', loose: '0' } });
    // Value 4 x 350 + 5040 = 1400 + 5040 = 6440.
    expect(await summary(s)).toEqual({ products: 2, stockValue: '6440.00', lowOrOut: 1, expiring: 0, short: 0 });
    expect((await listing(s, '&status=low')).items.map((p: Json) => p.name)).toEqual(['Clear Light of Day']);

    // The Author is found again in the product, by its name, and is offered as a label for the next product.
    const byAuthor = await listing(s, '&search=Anita');
    expect(byAuthor.items.map((p: Json) => p.name)).toEqual(['Clear Light of Day']);
    expect((await listing(s, '&search=Rushdie')).items.map((p: Json) => p.name)).toEqual(["Midnight's Children"]);
    expect(body(await s.c.get('/product-details/labels', at(s)), 200).items).toEqual(['Author', 'Publisher']);
    // Searching the second barcode finds one product, the first is not matched by it.
    const byCode = await listing(s, '&search=9780143991');
    expect(byCode.items.map((p: Json) => p.name)).toEqual(["Midnight's Children"]);

    // The loss carries its value; the history of the first product, newest first.
    const log = await history(s, first);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ type: 'out', qty: '2', reason: 'Damaged', isLoss: true, lossValue: '420.00' });
    expect(log[1]).toMatchObject({ type: 'opening', qty: '6' });
    expect((await detail(s, first)).details).toEqual([
      { label: 'Author', value: 'Anita Desai' },
      { label: 'Publisher', value: 'Penguin' },
    ]);

    // Three more copies of the second title come in, as a delivery of their own: 12 + 3 = 15 copies.
    // Value 4 x 350 + 15 x 420 = 1400 + 6300 = 7700.
    expect(body(await stockIn(s, vid(await detail(s, second)), '3'), 200).status).toBe('ok');
    expect(await batches(s, second)).toMatchObject([{ packs: '12', loose: '0' }, { packs: '3', loose: '0' }]);
    expect(await summary(s)).toEqual({ products: 2, stockValue: '7700.00', lowOrOut: 1, expiring: 0, short: 0 });
    expect((await history(s, second))[0]).toMatchObject({ type: 'in', qty: '3' });
  });

  it('plants: no category at all; one product has only a name, unit, price and GST', async () => {
    const s = await start('any-plants');
    await settings(s, { usesOptions: false, usesExpiry: false, usesPacks: false });
    const pcs = await unitId(s, 'pcs');
    // Only the name, unit, price and GST: the form's other fields keep their empty defaults.
    const snake = await newProduct(s, { name: 'Snake plant', unitId: pcs, gstRate: '5', variants: [variant([], '299')] });
    const money = await newProduct(s, {
      name: 'Money plant',
      unitId: pcs,
      gstRate: '5',
      lowStockLevel: '3',
      details: [{ label: 'Light', value: 'Bright indirect' }],
      variants: [variant([], '150', { openingQty: '4' })],
    });
    expect(body(await s.c.get('/lists'), 200).categories).toEqual([]);
    expect((await detail(s, snake)).categoryName).toBeNull();

    // Snake plant has no stock: out. Money plant has 4 and its own level of 3: in stock, though the shop's level is 5.
    expect(statusesOf(await detail(s, snake))).toEqual(['out']);
    expect(statusesOf(await detail(s, money))).toEqual(['ok']);
    // Value 4 x 150 = 600. Out counts as low or out.
    expect(await summary(s)).toEqual({ products: 2, stockValue: '600.00', lowOrOut: 1, expiring: 0, short: 0 });

    // 12 snake plants arrive: 12 x 299 = 3588, plus 600 = 4188.
    const snakeId = vid(await detail(s, snake));
    expect(body(await stockIn(s, snakeId, '12'), 200).status).toBe('ok');
    expect(await summary(s)).toEqual({ products: 2, stockValue: '4188.00', lowOrOut: 0, expiring: 0, short: 0 });
    // This product does not track expiry, so a date is refused.
    const dated = await stockIn(s, snakeId, '1', { expiryDate: daysFromToday(10) });
    expect(errorOf(dated)).toMatchObject({ code: 'VALIDATION', message: "This product doesn't track expiry dates." });

    // Eight sold: 4 left, at or below the shop's level of 5, so low. Value 4 x 299 = 1196, plus 600 = 1796.
    expect(body(await stockOut(s, snakeId, '8', 'Given away'), 200).status).toBe('low');
    expect(await summary(s)).toEqual({ products: 2, stockValue: '1796.00', lowOrOut: 1, expiring: 0, short: 0 });

    // One money plant given away: 3 left, at the product's own level of 3, so low. Value 1196 + 3 x 150 = 1646.
    expect(body(await stockOut(s, vid(await detail(s, money)), '1', 'Given away'), 200).status).toBe('low');
    expect(await summary(s)).toEqual({ products: 2, stockValue: '1646.00', lowOrOut: 2, expiring: 0, short: 0 });

    expect((await listing(s, '&search=snake')).items).toMatchObject([{ name: 'Snake plant', categoryName: null }]);
    // History of the snake plant, newest first: the 8 given away, then the 12 received. No opening stock.
    const log = await history(s, snake);
    expect(log.map((m: Json) => [m.type, m.qty, m.reason])).toEqual([
      ['out', '8', 'Given away'],
      ['in', '12', null],
    ]);
  });
});

// "Done when": every starter list makes a working shop. One product, stock in and out, the stock checked.
describe('every starter list makes a working shop', () => {
  it.each(STARTER_KEYS)('starter "%s": a product gets stock in and out, and the stock is right', async (key) => {
    const s = await start(`starter-${key}`, key);
    const lists = body(await s.c.get('/lists'), 200);
    const unit = lists.units[0];
    const reason = lists.reasons[0];
    const id = await newProduct(s, { name: `Item from ${key}`, unitId: unit.id, variants: [variant([], '10')] });
    const v = vid(await detail(s, id));
    // 2 in, then 1 out for the first reason: 1 left, at or below 5, so low.
    expect(body(await stockIn(s, v, '2'), 200)).toMatchObject({ stock: { packs: '2', loose: '0' }, status: 'low' });
    expect(body(await stockOut(s, v, '1', reason.name), 200)).toEqual({ variantId: v, stock: { packs: '1', loose: '0' }, status: 'low' });
    expect((await detail(s, id)).variants[0].stock).toEqual({ packs: '1', loose: '0' });
  });

  it.each(STARTER_KEYS)('starter "%s": a monthly and a daily person are marked, paid and corrected', async (key) => {
    await staffAtWork(await start(`staff-${key}`, key));
  }, 30_000);
});

// "Done when": a shop from "any" can do what a shop from any other list can. Its three switches are on, and it can
// add every unit (with its decimals) and category the other lists contain; it already has every reason.
describe('the "any" shop can do what every other starter list can', () => {
  it('has all three switches on, and holds each unit, category and reason the other lists contain', async () => {
    const s = await start('any-parity');
    expect(body(await s.c.get('/shop/settings'), 200)).toMatchObject({ usesOptions: true, usesExpiry: true, usesPacks: true });

    const lists = body(await s.c.get('/lists'), 200);
    const units = new Map<string, boolean>(lists.units.map((u: Json) => [u.name.toLowerCase(), u.allowsDecimals]));
    const categories = new Set<string>(lists.categories.map((c: Json) => c.name.toLowerCase()));
    const reasons = new Set<string>(lists.reasons.map((r: Json) => r.name.toLowerCase()));
    for (const key of STARTER_KEYS) {
      const list = STARTER_LISTS[key];
      for (const unit of list.units) {
        const name = unit.name.toLowerCase();
        if (units.has(name)) {
          expect(units.get(name), `${key}: unit ${unit.name} decimals`).toBe(unit.allowsDecimals);
          continue;
        }
        const r = await s.c.post('/lists/units', { name: unit.name, allowsDecimals: unit.allowsDecimals });
        expect(r.statusCode, `${key}: unit ${unit.name}: ${r.body}`).toBe(201);
        units.set(name, unit.allowsDecimals);
      }
      for (const category of list.categories) {
        if (categories.has(category.toLowerCase())) continue;
        await addCategory(s, category);
        categories.add(category.toLowerCase());
      }
      for (const reason of STARTER_REASONS) {
        expect(reasons.has(reason.name.toLowerCase()), `${key}: reason ${reason.name}`).toBe(true);
      }
    }

    const after = body(await s.c.get('/lists'), 200);
    for (const key of STARTER_KEYS) {
      for (const unit of STARTER_LISTS[key].units) {
        const held = after.units.find((u: Json) => u.name.toLowerCase() === unit.name.toLowerCase());
        expect(held?.allowsDecimals, `${key}: unit ${unit.name}`).toBe(unit.allowsDecimals);
      }
      for (const category of STARTER_LISTS[key].categories) {
        expect(after.categories.some((c: Json) => c.name.toLowerCase() === category.toLowerCase()), `${key}: category ${category}`).toBe(true);
      }
    }
  });

  it('can hold a product that uses all three switches: options, expiry and packs', async () => {
    const s = await start('any-combined');
    await newProduct(s, {
      name: 'Mixed pack',
      unitId: await unitId(s, 'box'),
      pieceUnitId: await unitId(s, 'pcs'),
      packSize: '10',
      tracksExpiry: true,
      optionNames: ['Size'],
      variants: [variant(['S'], '50', { openingQty: '2', openingExpiry: daysFromToday(3) }), variant(['M'], '60')],
    });
  });
});

// A short day of selling, the same in every kind of shop: each starter list, and an "Any shop" that also sells services
// that are not counted, one of them asking its price. No branch has a GSTIN, so every bill is a normal bill without tax.
// The list decides how the two goods that differ are sold: by the pack and the piece where it uses packs, by a decimal
// quantity where it has such a unit, else by the piece. Each comes to 150 either way, so the money is the same in every
// shop. Only the stock differs.
const DAYS = [
  ...STARTER_KEYS.map((key) => ({ name: `starter "${key}"`, key, services: false })),
  { name: '"any" with services that are not counted', key: 'any' as StarterKey, services: true },
];

describe('a short day of selling in every kind of shop', () => {
  it.each(DAYS)('$name: bills, udhaar, a payment, a shortage and a cancel leave the figures worked out by hand', async ({ key, services }) => {
    const s = await start('any-day', key);
    const list = STARTER_LISTS[key];
    const pcs = await unitId(s, 'pcs');
    const goods = async (name: string, price: string, openingQty: string, over: Json = {}) =>
      detail(s, await newProduct(s, { name, unitId: pcs, gstRate: '0', variants: [variant([], price, { openingQty })], ...over }));

    const main = await goods('Main item', '200', '10');
    const low = await goods('Last one', '80', '1');
    // Packs: a box or pack of 10 at 100, so a piece is 10. One pack and 5 pieces: 100 + 50 = 150. Without packs, 3 at 50.
    const packUnit = list.units.find((u) => u.name === 'box' || u.name === 'pack');
    const packed = list.usesPacks
      ? await goods('Packed item', '100', '5', { unitId: await unitId(s, packUnit!.name), pieceUnitId: pcs, packSize: '10' })
      : await goods('Packed item', '50', '5');
    // Decimals: 1.5 at 100 = 150. Without such a unit, 3 at 50.
    const decimalUnit = list.units.find((u) => u.allowsDecimals);
    const loose = decimalUnit
      ? await goods('Loose item', '100', '10', { unitId: await unitId(s, decimalUnit.name) })
      : await goods('Loose item', '50', '10');

    const line = (d: Json, qty: string, over: Json = {}): Json => ({
      variantId: vid(d), inPieces: false, qty, discount: null, seen: { price: d.variants[0].price, gstRate: d.gstRate }, ...over,
    });
    const sell = async (lines: Json[], total: string, payments: Json, customer: Json | null = null): Promise<Json> =>
      body(
        await s.c.post('/bills', { requestKey: randomUUID(), kind: 'normal', lines, discount: null, customer, payments, seenTotal: total, seen: { pricesIncludeGst: true, roundBills: true } }, at(s)),
        201,
      );
    const customer = { phone: '9876543210', name: 'Asha', gstin: '', placeOfSupply: '', address: '' };

    // 1. Cash: 2 x 200 = 400. Main 10 - 2 = 8.
    await sell([line(main, '2')], '400', { cash: '400' });
    // 2. Split: 3 x 200 = 600 as cash 100, UPI 200 and udhaar 300. Main 8 - 3 = 5. Owes 300.
    const split = await sell([line(main, '3')], '600', { cash: '100', upi: '200', udhaar: '300' }, customer);
    const customerId = split.customer.id as string;
    // 3. 120 of the udhaar is paid back in cash. Owes 180.
    const paid = body(await s.c.post(`/customers/${customerId}/payments`, { requestKey: randomUUID(), amount: '120', method: 'cash' }, at(s)), 200);
    expect(paid.balanceAfter).toBe('180.00');
    // 4. Packs with pieces, and a decimal quantity, where the list allows: 150 + 150 = 300 by card.
    const packLines = list.usesPacks
      ? [line(packed, '1'), line(packed, '5', { inPieces: true, seen: { price: '10', gstRate: '0' } })]
      : [line(packed, '3')];
    await sell([...packLines, line(loose, decimalUnit ? '1.5' : '3')], '300', { card: '300' });
    // 5. 3 of an item with 1 on hand: 240 by UPI. 2 are sold without stock.
    await sell([line(low, '3')], '240', { upi: '240' });
    expect((await detail(s, low.id)).variants[0]).toMatchObject({ stock: { packs: '0', loose: '0' }, short: { packs: '2', loose: '0' } });
    // A delivery of 10 settles the 2 first: 8 on the shelf.
    expect(body(await stockIn(s, vid(low), '10'), 200).stock).toEqual({ packs: '8', loose: '0' });
    // 6. Another 1 x 200, all on udhaar: Main 4. Owes 180 + 200 = 380.
    await sell([line(main, '1')], '200', { udhaar: '200' }, customer);

    // Services: 1 fitting at its price of 100 and 1 repair at the 250 typed for it, 350 in cash.
    if (services) {
      const service = async (name: string, price: string, asksPrice: boolean) =>
        detail(s, await newProduct(s, { name, unitId: pcs, gstRate: '0', countsStock: false, asksPrice, variants: [variant([], price)] }));
      const fitting = await service('Fitting', '100', false);
      const repair = await service('Repair', '0', true);
      await sell([line(fitting, '1'), line(repair, '1', { typedPrice: '250', seen: { price: '0', gstRate: '0' } })], '350', { cash: '350' });
      for (const d of [fitting, repair]) expect((await detail(s, d.id)).variants[0].status).toBeNull();
    }

    // Cancel bill 2. Its 3 go back to Main: 4 + 3 = 7. Its udhaar of 300 comes off the 380, and the 120 paid towards it
    // moves to the 200 of bill 6: owes 80. The 300 paid at the counter for bill 2 is handed back in cash.
    const preview = body(await s.c.get(`/bills/${split.id}/cancel`, at(s)), 200);
    expect(preview.giveBack).toBe('300.00');
    body(await s.c.post(`/bills/${split.id}/cancel`, { requestKey: randomUUID(), reason: 'Changed mind', money: 'give_back', method: 'cash', seenGiveBack: preview.giveBack }, at(s)), 200);

    // Stock. Packs: 5, less one pack, less one opened for 5 pieces: 3 packs and 5 loose. Else 5 - 3 = 2.
    // Decimals: 10 - 1.5 = 8.5. Else 10 - 3 = 7.
    const onHand = async (d: Json) => {
      const v = (await detail(s, d.id)).variants[0];
      expect(v.short).toEqual({ packs: '0', loose: '0' });
      return v.stock;
    };
    expect(await onHand(main)).toEqual({ packs: '7', loose: '0' });
    expect(await onHand(low)).toEqual({ packs: '8', loose: '0' });
    expect(await onHand(packed)).toEqual(list.usesPacks ? { packs: '3', loose: '5' } : { packs: '2', loose: '0' });
    expect(await onHand(loose)).toEqual({ packs: decimalUnit ? '8.5' : '7', loose: '0' });
    // At selling price: main 7 x 200 = 1400, last one 8 x 80 = 640, packed 3 x 100 + 5 x 10 = 350 or 2 x 50 = 100, loose
    // 8.5 x 100 = 850 or 7 x 50 = 350. Only the packed item is at or below the level of 5. Services have no stock.
    const value = 1400 + 640 + (list.usesPacks ? 350 : 100) + (decimalUnit ? 850 : 350);
    expect(await summary(s)).toEqual({ products: services ? 6 : 4, stockValue: `${value}.00`, lowOrOut: 1, expiring: 0, short: 0 });

    // The balance.
    expect(body(await s.c.get(`/customers/${customerId}`), 200).balance).toBe('80.00');

    // The day. Cash: 400 + 100 on bills (and 350 for the services), 120 received, 300 handed back. UPI: 200 + 240.
    // Card: 300. Udhaar given: 300 + 200. A cancelled bill stays counted in the bills made and what was paid on them.
    const ways = (cash: string, upi = '0.00', card = '0.00') => ({ cash, upi, card });
    expect(body(await s.c.get(`/bills/summary?date=${split.date}`, at(s)), 200)).toEqual({
      date: split.date,
      bills: services ? 6 : 5,
      cancellations: 1,
      billPayments: { ...ways(services ? '850.00' : '500.00', '440.00', '300.00'), udhaar: '500.00', credit: '0.00' },
      short: '0.00',
      udhaarReceived: ways('120.00'),
      udhaarReversed: ways('0.00'),
      cancelReturns: ways('300.00'),
      cancelWrong: '0.00',
      creditHandedBack: ways('0.00'),
      returnsGiven: ways('0.00'),
      net: ways(services ? '670.00' : '320.00', '440.00', '300.00'),
      taken: services ? '1410.00' : '1060.00',
    });
  }, 30_000);
});

// Where the money of a day is, the same in every kind of shop: the drawer's two counts, the lines in between, and the bank.
describe('the cash book in every kind of shop', () => {
  it.each(STARTER_KEYS)('starter "%s": sale, return, udhaar, expense, move, count, bank check and second count', async (key) => {
    const s = await start('any-cash', key);
    const pcs = await unitId(s, 'pcs');
    const item = await detail(s, await newProduct(s, { name: 'Item', unitId: pcs, gstRate: '0', variants: [variant([], '200', { openingQty: '10' })] }));
    const get = async (url: string): Promise<Json> => body(await s.c.get(url, at(s)), 200);
    const post = async (url: string, payload: Json, status = 201): Promise<Json> => body(await s.c.post(url, { requestKey: randomUUID(), ...payload }, at(s)), status);
    const count = async (counted: string) => post('/cashbook/counts', { counted, openedAt: (await get('/cashbook/here')).now });
    const date = today();
    const sell = (qty: string, total: string, payments: Json, customer: Json | null = null) =>
      post('/bills', {
        kind: 'normal', lines: [{ variantId: vid(item), inPieces: false, qty, discount: null, seen: { price: '200', gstRate: '0' } }],
        discount: null, customer, payments, seenTotal: total, seen: { pricesIncludeGst: true, roundBills: true },
      });

    expect((await count('1000')).expected).toBeNull();
    // Cash 400; then 600 as cash 100, UPI 200 and udhaar 300; 1 of the first comes back for 200; 100 of the udhaar is paid.
    const first = await sell('2', '400', { cash: '400' });
    const split = await sell('3', '600', { cash: '100', upi: '200', udhaar: '300' }, { phone: '9876543210', name: 'Asha', gstin: '', placeOfSupply: '', address: '' });
    await post(`/bills/${first.id}/returns`, { lines: [{ lineNo: 1, qty: '1', sellable: true }], give: 'money', method: 'cash', outsideRules: false, seen: { value: '200', lowered: '0', give: '200', returns: 0 } });
    await post(`/customers/${split.customer.id}/payments`, { amount: '100', method: 'cash' }, 200);
    const category = (await get('/expense-categories')).items[0].id;
    await post('/expenses', { categoryId: category, costDate: date, amount: '50', gst: null, pay: { date, parts: [{ way: 'cash', accountId: null, amount: '50' }] } });
    const bank = (await get('/cashbook/here')).upiAccountId;
    await post('/cashbook/moves', { from: { branchId: s.branch }, to: { accountId: bank }, amount: '500', date });

    // 1000 + 400 + 100 - 200 + 100 - 50 - 500 = 850.
    const counted = await count('800');
    expect([counted.expected, counted.difference]).toEqual(['850.00', '-50.00']);
    // The book has 200 by UPI and 500 moved in. The first check starts at what the bank shows; the second finds 10 gone.
    expect((await post(`/cashbook/banks/${bank}/checks`, { shown: '690' })).balance).toBe('690.00');
    const check = (await post(`/cashbook/banks/${bank}/checks`, { shown: '680' })).check;
    expect([check.book, check.difference]).toEqual(['690.00', '-10.00']);
    expect((await post(`/cashbook/checks/${check.id}/difference`, {})).balance).toBe('680.00');
    const second = await count('800');
    expect([second.expected, second.difference]).toEqual(['800.00', '0.00']);
    expect((await get('/cashbook/drawer')).balance).toBe('800.00');
  }, 30_000);
});

// After the sale, in the same kinds of shop: a return, an exchange and points, in each shop's own units. Where the list
// sells by the pack, pieces come back loose; where it has a decimal unit, part of it comes back and can't be sold again;
// where it has options, one size is swapped for another, else a dearer product is taken instead; where it has services,
// one with a typed price comes back. One point for every full 10, 10 points to the rupee.
describe('returns, exchanges and points in every kind of shop', () => {
  it.each(DAYS)('$name: goods come back, are exchanged and earn and use points, as worked out by hand', async ({ key, services }) => {
    const s = await start('any-after', key);
    const list = STARTER_LISTS[key];
    const pcs = await unitId(s, 'pcs');
    body(await s.c.patch('/shop/settings', { loyaltyEnabled: true, earnPer: '10', minPoints: 10 }), 200);
    const goods = async (name: string, price: string, openingQty: string, over: Json = {}) =>
      detail(s, await newProduct(s, { name, unitId: pcs, gstRate: '0', variants: [variant([], price, { openingQty })], ...over }));

    const main = list.usesOptions
      ? await goods('Main item', '200', '10', { optionNames: ['Size'], variants: ['S', 'M'].map((size) => variant([size], '200', { openingQty: '10' })) })
      : await goods('Main item', '200', '10');
    const other = list.usesOptions ? null : await goods('Other item', '250', '3');
    const packUnit = list.units.find((u) => u.name === 'box' || u.name === 'pack');
    // Where the list has dates, the packed item is dated, so its pieces go back to their date.
    const dated = list.usesExpiry ? { tracksExpiry: true } : {};
    const opening = (price: string) => [variant([], price, { openingQty: '5', ...(list.usesExpiry ? { openingExpiry: daysFromToday(30) } : {}) })];
    const packed = list.usesPacks
      ? await goods('Packed item', '100', '5', { unitId: await unitId(s, packUnit!.name), pieceUnitId: pcs, packSize: '10', variants: opening('100'), ...dated })
      : await goods('Packed item', '50', '5', { variants: opening('50'), ...dated });
    const decimalUnit = list.units.find((u) => u.allowsDecimals);
    const loose = decimalUnit
      ? await goods('Loose item', '100', '10', { unitId: await unitId(s, decimalUnit.name) })
      : await goods('Loose item', '50', '10');
    const service = async (name: string, price: string, asksPrice: boolean) =>
      detail(s, await newProduct(s, { name, unitId: pcs, gstRate: '0', countsStock: false, asksPrice, variants: [variant([], price)] }));
    const fitting = services ? await service('Fitting', '100', false) : null;
    const repair = services ? await service('Repair', '0', true) : null;

    const line = (variantId: string, price: string, qty: string, over: Json = {}): Json => ({
      variantId, inPieces: false, qty, discount: null, seen: { price, gstRate: '0' }, ...over,
    });
    const mainS = list.usesOptions ? vid(main, 'S') : vid(main);
    const customer = { phone: '9876543210', name: 'Asha', gstin: '', placeOfSupply: '', address: '' };
    const newBill = (lines: Json[], total: string, payments: Json, more: Json = {}): Json => ({
      kind: 'normal', lines, discount: null, customer, payments, seenTotal: total, seen: { pricesIncludeGst: true, roundBills: true }, ...more,
    });
    const sell = async (lines: Json[], total: string, more: Json = {}): Promise<Json> =>
      body(await s.c.post('/bills', { requestKey: randomUUID(), ...newBill(lines, total, { cash: total }, more) }, at(s)), 201);

    // Bill A, cash: 2 main at 200, one pack and 5 pieces (or 3 at 50), 1.5 (or 3) of the loose item: 700. With the
    // services, one fitting at 100 and one repair at the 250 typed: 1050.
    const lines = [
      line(mainS, '200', '2'),
      ...(list.usesPacks ? [line(vid(packed), '100', '1'), line(vid(packed), '10', '5', { inPieces: true })] : [line(vid(packed), '50', '3')]),
      line(vid(loose), decimalUnit ? '100' : '50', decimalUnit ? '1.5' : '3'),
      ...(services ? [line(vid(fitting!), '100', '1'), line(vid(repair!), '0', '1', { typedPrice: '250' })] : []),
    ];
    const a = await sell(lines, services ? '1050' : '700');
    const cid = a.customer.id as string;
    const asha = async (): Promise<Json> => body(await s.c.get(`/customers/${cid}`), 200);
    // 1 point for every 10: 70, or 105.
    expect((await asha()).loyalty.points).toBe(services ? 105 : 70);

    // The return: the 5 pieces (or 1 at 50) back to stock, 0.5 (or 1) of the loose item that can't be sold again: 50 + 50.
    // With the services, the repair too: 350. All as cash.
    const back = async (billId: string, returned: Json[], value: string): Promise<Json> =>
      body(
        await s.c.post(
          `/bills/${billId}/returns`,
          { requestKey: randomUUID(), lines: returned, give: 'money', method: 'cash', outsideRules: false, seen: { value, lowered: '0', give: value, returns: 0 } },
          at(s),
        ),
        201,
      );
    const looseLine = list.usesPacks ? 4 : 3;
    const slip = await back(
      a.id,
      [
        { lineNo: looseLine - 1, qty: list.usesPacks ? '5' : '1', sellable: true },
        { lineNo: looseLine, qty: decimalUnit ? '0.5' : '1', sellable: false },
        ...(services ? [{ lineNo: looseLine + 2, qty: '1', sellable: true }] : []),
      ],
      services ? '350' : '100',
    );
    expect(slip).toMatchObject({ value: services ? '350.00' : '100.00', given: services ? '350.00' : '100.00', everything: false });
    // Earned worked out again on what is left, 600 or 700: 60 or 70.
    expect((await asha()).loyalty.points).toBe(services ? 70 : 60);
    const stockOf = async (d: Json, at_ = 0) => (await detail(s, d.id)).variants[at_].stock;
    // Packs: 5, less one sold, less one opened for the 5 pieces; the 5 pieces come back loose. Else 5 - 3 + 1.
    expect(await stockOf(packed)).toEqual(list.usesPacks ? { packs: '3', loose: '10' } : { packs: '3', loose: '0' });
    // What can't be sold again leaves stock as it was: 10 - 1.5, or 10 - 3.
    expect(await stockOf(loose)).toEqual({ packs: decimalUnit ? '8.5' : '7', loose: '0' });
    if (services) for (const d of [fitting!, repair!]) expect((await detail(s, d.id)).variants[0].status).toBeNull();

    // The exchange of one main item: size S for size M costs nothing; with no options, the other item at 250 costs 50 more.
    const swaps = list.usesOptions;
    const exchanged = body(
      await s.c.post(
        `/bills/${a.id}/exchange`,
        {
          requestKey: randomUUID(),
          back: { lines: [{ lineNo: 1, qty: '1', sellable: true }], outsideRules: false },
          bill: newBill(
            [swaps ? line(vid(main, 'M'), '200', '1', { swapOf: 1 }) : line(vid(other!), '250', '1')],
            swaps ? '200' : '250',
            swaps ? {} : { cash: '50' },
            { customer: null },
          ),
          rest: { give: null },
          seen: { value: '200', lowered: '0', used: '200', give: '0', returns: 1 },
        },
        at(s),
      ),
      201,
    );
    expect(exchanged.return).toMatchObject({ value: '200.00', exchanged: '200.00', given: '0.00' });
    expect(exchanged.bill).toMatchObject({ total: swaps ? '200.00' : '250.00', customer: { id: cid } });
    // A swap moves no points. Else 20 are taken back with the 200, and the 250 earns 25.
    const points = (services ? 70 : 60) + (swaps ? 0 : 5);
    expect((await asha()).loyalty.points).toBe(points);

    // Bill B uses 50 points, worth 5: 200 - 5 = 195, which earns 19. All of it comes back, and the points with it.
    const b = await sell([line(mainS, '200', '1')], '195', { points: 50 });
    expect((await asha()).loyalty.points).toBe(points - 50 + 19);
    expect(await back(b.id, [{ lineNo: 1, qty: '1', sellable: true }], '195')).toMatchObject({ given: '195.00', everything: true });
    expect((await asha()).loyalty.points).toBe(points);

    // Main: 10 - 2 + 1 back in the exchange, and B's 1 came back. Size M gave 1 to the swap; the other item 1 of 3.
    expect(await stockOf(main)).toEqual({ packs: '9', loose: '0' });
    expect(await stockOf(swaps ? main : other!, swaps ? 1 : 0)).toEqual({ packs: swaps ? '9' : '2', loose: '0' });

    // The customer spent their bills less what came back: the same as the cash that stayed in the till.
    const kept = (services ? 700 : 600) + (swaps ? 0 : 50);
    expect((await asha()).spend).toBe(`${kept}.00`);
    const day = body(await s.c.get(`/bills/summary?date=${a.date}`, at(s)), 200);
    const cash = (services ? 1050 : 700) + (swaps ? 0 : 50) + 195;
    expect(day).toMatchObject({
      bills: 3,
      billPayments: { cash: `${cash}.00`, upi: '0.00', card: '0.00', udhaar: '0.00', credit: '0.00' },
      returnsGiven: { cash: `${(services ? 350 : 100) + 195}.00`, upi: '0.00', card: '0.00' },
      net: { cash: `${kept}.00`, upi: '0.00', card: '0.00' },
    });
  }, 30_000);
});

// Buying, in every kind of shop. A delivery a Storekeeper records without prices settles a sale made before it; the Owner
// enters the prices, sells, corrects one, takes a return, returns goods both ways and pays. "Packed" is bought by the box or
// pack of 10 where the list has packs, else by the pair or piece. "Loose" is in the list's decimal unit where it has one.
// Both are dated where the list has dates. The costs are 70 a packed one and 40, later 50, for one loose.
describe('buying, selling, correcting and returning in every kind of shop', () => {
  it.each(STARTER_KEYS)('starter "%s": stock, the supplier balance and the drawer are as worked out by hand', async (key) => {
    const s = await start('any-buy', key);
    const list = STARTER_LISTS[key];
    const unitNamed = (...names: string[]) => list.units.find((u) => names.includes(u.name));
    const packUnit = list.usesPacks ? unitNamed('box', 'pack')! : (unitNamed('pair') ?? unitNamed('pcs'))!;
    const decimalUnit = list.units.find((u) => u.allowsDecimals);
    const dated = list.usesExpiry;
    const date = today();
    const get = async (url: string): Promise<Json> => body(await s.c.get(url, at(s)), 200);
    const post = async (url: string, payload: Json, status = 201, who = s): Promise<Json> =>
      body(await who.c.post(url, { requestKey: randomUUID(), ...payload }, at(who)), status);

    const item = async (name: string, price: string, unit: string, over: Json = {}) =>
      detail(s, await newProduct(s, { name, unitId: await unitId(s, unit), gstRate: '0', tracksExpiry: dated, variants: [variant([], price)], ...over }));
    const packed = await item('Packed item', '100', packUnit.name, list.usesPacks ? { pieceUnitId: await unitId(s, 'pcs'), packSize: '10' } : {});
    const loose = await item('Loose item', '60', (decimalUnit ?? unitNamed('pcs'))!.name);
    const [p, l] = [vid(packed), vid(loose)];
    const stock = async () => [(await detail(s, packed.id)).variants[0].stock, (await detail(s, loose.id)).variants[0].stock];
    const holds = (packs: string, loosePieces: string, looseQty: string) => [{ packs, loose: loosePieces }, { packs: looseQty, loose: '0' }];

    expect((await s.c.post('/cashbook/counts', { requestKey: randomUUID(), openedAt: (await get('/cashbook/here')).now, counted: '1000' }, at(s))).statusCode).toBe(201);
    const supplierId = (await post('/suppliers', { name: 'Sharma Traders' })).id as string;

    const sell = (lines: [variantId: string, price: string, qty: string, inPieces?: boolean][], total: string) =>
      post('/bills', {
        kind: 'normal',
        lines: lines.map(([variantId, price, qty, inPieces = false]) => ({ variantId, inPieces, qty, discount: null, seen: { price, gstRate: '0' } })),
        discount: null, customer: null, payments: { cash: total }, seenTotal: total, seen: { pricesIncludeGst: true, roundBills: true },
      });

    // 1. Sold before any stock: 1.5 at 60 = 90, or 2 = 120.
    const early = decimalUnit ? '1.5' : '2';
    await sell([[l, '60', early]], decimalUnit ? '90' : '120');
    expect((await detail(s, loose.id)).variants[0].short).toEqual({ packs: early, loose: '0' });

    // 2. A Storekeeper takes the delivery in: 6 packed and 10 loose, no prices. The waiting sale is settled.
    body(await s.c.post('/staff', { userId: 'keeper', name: 'Keeper', password: OWNER_PASSWORD, permissions: ROLE_PRESETS.Storekeeper, branchIds: [s.branch] }), 201);
    const first = await loginAs(app, 'any-buy', 'keeper');
    body(await first.post('/me/password', { current: OWNER_PASSWORD, next: OWNER_NEW_PASSWORD }), 204);
    const keeper: Shop = { c: await loginAs(app, 'any-buy', 'keeper', OWNER_NEW_PASSWORD), branch: s.branch };
    const goods = (variantId: string, qty: string, expiry: number, more: Json = {}): Json => ({
      variantId, qty, ...(dated && { expiryDate: daysFromToday(expiry) }), ...more,
    });
    const bought = await post('/purchases', { kind: 'purchase', supplierId, billState: 'later', billDate: date, lines: [goods(p, '6', 60), goods(l, '10', 30)] }, 201, keeper);
    expect(bought).toMatchObject({ pricesMissing: true, billMissing: true, lines: [{ onHand: list.usesPacks ? '60' : '6' }, { onHand: decimalUnit ? '8.5' : '8', settled: early }] });
    expect(JSON.stringify(bought)).not.toMatch(/"(price|value|total|owed|amounts|money)"/);
    expect((await detail(s, loose.id)).variants[0].short).toEqual({ packs: '0', loose: '0' });
    expect(await stock()).toEqual(holds('6', '0', decimalUnit ? '8.5' : '8'));
    const supplier = async () => (await get(`/suppliers/${supplierId}`)).money;
    expect(await supplier()).toMatchObject({ balance: '0.00', final: false });

    // 3. The Owner enters the prices: 6 x 70 + 10 x 40 = 420 + 400 = 820.
    const change = async (loosePrice: string): Promise<Json> => {
      const now = await get(`/purchases/${bought.id}`);
      const lines = [goods(p, '6', 60, { lineNo: 1, price: '70' }), goods(l, '10', 30, { lineNo: 2, price: loosePrice })];
      const form = { requestKey: randomUUID(), version: now.version, kind: 'purchase', supplierId, billState: 'has', billNo: 'B-1', billDate: date, lines };
      return body(await s.c.put(`/purchases/${bought.id}`, form, at(s)), 200);
    };
    expect((await change('40')).purchase).toMatchObject({ pricesMissing: false, amounts: { total: '820.00', final: true } });
    expect(await supplier()).toMatchObject({ balance: '820.00', final: true });

    // 4. A sale: one pack at 100 and 5 pieces at 10, or 2 at 100, and 2 loose at 60: 270 or 320.
    const sale = await sell(
      list.usesPacks ? [[p, '100', '1'], [p, '10', '5', true], [l, '60', '2']] : [[p, '100', '2'], [l, '60', '2']],
      list.usesPacks ? '270' : '320',
    );
    expect(await stock()).toEqual(holds('4', list.usesPacks ? '5' : '0', decimalUnit ? '6.5' : '6'));

    // 5. The loose price was 50, not 40: 420 + 500 = 920. The goods sold before are costed again, stock is as it was.
    const corrected = await change('50');
    expect(corrected.updatedSales.lines).toMatchObject([{ lineNo: 2 }]);
    expect(corrected.purchase.amounts.total).toBe('920.00');
    expect((await get(`/products/${loose.id}/deliveries`)).items).toMatchObject([{ cost: '50.00' }]);
    expect((await supplier()).balance).toBe('920.00');
    expect(await stock()).toEqual(holds('4', list.usesPacks ? '5' : '0', decimalUnit ? '6.5' : '6'));

    // 6. One loose comes back from the customer for 60 in cash.
    await post(`/bills/${sale.id}/returns`, {
      lines: [{ lineNo: list.usesPacks ? 3 : 2, qty: '1', sellable: true }], give: 'money', method: 'cash', outsideRules: false,
      seen: { value: '60', lowered: '0', give: '60', returns: 0 },
    });

    // 7. One pack goes back to the supplier for less to pay: 920 - 70 = 850.
    await post(`/purchases/${bought.id}/returns`, { lines: [{ lineNo: 1, qty: '1' }], reason: 'Damaged', settle: 'less' });
    expect((await supplier()).balance).toBe('850.00');

    // 8. Four loose go back to be replaced, and come as 1 and then 3. Nothing changes in what is owed.
    const swap = await post(`/purchases/${bought.id}/returns`, { lines: [{ lineNo: 2, qty: '4' }], reason: 'Wrong kind', settle: 'replacement' });
    expect(await stock()).toEqual(holds('3', list.usesPacks ? '5' : '0', decimalUnit ? '3.5' : '3'));
    const arrive = (qty: string, expiry: number) =>
      post(`/supplier-returns/${swap.return.id}/arrived`, { lines: [{ lineNo: 2, qty, ...(dated && { expiryDate: daysFromToday(expiry) }) }] }, 200);
    expect((await arrive('1', 40)).return.lines).toMatchObject([{ arrived: '1', toCome: '3' }]);
    const all = await arrive('3', 50);
    expect(all.return.lines).toMatchObject([{ arrived: '4', toCome: '0' }]);
    expect(all.purchase).toMatchObject({ stillToCome: false, lines: [{}, { onHand: decimalUnit ? '3.5' : '3', replacementOnHand: '4' }] });
    expect((await supplier()).balance).toBe('850.00');

    // 9. A second purchase, 5 loose at 50 = 250: 1100 is owed. 250 is paid for this bill, then 300 for none, which goes
    // to the oldest. 1100 - 250 - 300 = 550, all of it on the first bill.
    const second = await post('/purchases', { kind: 'purchase', supplierId, billState: 'has', billNo: 'B-2', billDate: date, lines: [goods(l, '5', 45, { price: '50' })] });
    expect((await supplier()).balance).toBe('1100.00');
    const pay = (amount: string, picks: string[]) =>
      post(`/suppliers/${supplierId}/payments`, { amount, date, parts: [{ way: 'cash', accountId: null, amount }], picks });
    const picked = await pay('250', [second.id]);
    await pay('300', []);
    const bills = async () => (await supplier()).bills.map((b: Json) => [b.billNo, b.left, b.state]).sort();
    expect(await bills()).toEqual([['B-1', '550.00', 'unpaid'], ['B-2', '0.00', 'paid']]);
    expect((await supplier()).balance).toBe('550.00');

    // 10. The picked payment is undone: its 250 is owed again on the second bill.
    await post(`/supplier-payments/${picked.id}/undo`, { reason: 'Never paid', cashBack: 'now' }, 200);
    expect(await bills()).toEqual([['B-1', '550.00', 'unpaid'], ['B-2', '250.00', 'unpaid']]);
    expect((await supplier()).balance).toBe('800.00');

    // Stock: 3 packed (and 5 pieces), loose 3.5 + 4 + 5 = 12.5, or 3 + 4 + 5 = 12.
    expect(await stock()).toEqual(holds('3', list.usesPacks ? '5' : '0', decimalUnit ? '12.5' : '12'));
    // The drawer: counted 1000, the two sales, 60 given back, 250 paid and undone, 300 paid.
    const cash = 1000 + (decimalUnit ? 90 : 120) + (list.usesPacks ? 270 : 320) - 60 - 250 - 300 + 250;
    expect((await get('/cashbook/drawer')).balance).toBe(`${cash}.00`);
  }, 30_000);
});

// Cost is the one thing a person without items.cost must never get back. Every product here has a cost, so a leak on any
// route shows one of the amounts below. The totals are worked out by hand: cost times quantity.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
// Amounts that must never reach the person: each stored cost, each cost total, and the stock on hand at cost.
// An amount matches as text or as a JSON number, with trailing zeros left out or added (1380.4, 1234.5600), but not inside a
// longer number (11234.56). All have three digits or more before the point, so none can be part of a time (03:14:45.104Z).
const COST_AMOUNTS = [
  '1234.56', // Tea cost
  '987.65', // Rice cost
  '345.10', // Curd cost
  '2962.95', // Rice loss: 3 x 987.65
  '3703.68', // Tea write-off of the older delivery: 3 x 1234.56
  '2469.12', // and of the newer: 2 x 1234.56
  '4938.24', // Tea on hand: 4 x 1234.56
  '6913.55', // Rice on hand: 7 x 987.65
  '1380.40', // Curd on hand: 4 x 345.10
  '13232.19', // all three on hand: 4938.24 + 6913.55 + 1380.40
];
const LEAK = new RegExp(
  `costPrice|lossValue|stockCost|(?<![\\d.])(?:${COST_AMOUNTS.map((a) => a.replace(/0$/, '').replace('.', '\\.')).join('|')})0*(?!\\d)`,
);
const csvOf = (rows: Record<string, string>[]): string =>
  [HEADINGS.join(','), ...rows.map((row) => HEADINGS.map((h) => row[h] ?? '').join(','))].join('\n') + '\n';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const sendAs: Record<Method, (c: Client, url: string, payload: unknown, headers: Record<string, string>) => Promise<Reply>> = {
  GET: (c, url, _payload, h) => c.get(url, h),
  POST: (c, url, payload, h) => c.post(url, payload, h),
  PUT: (c, url, payload, h) => c.put(url, payload, h),
  PATCH: (c, url, payload, h) => c.patch(url, payload, h),
  DELETE: (c, url, _payload, h) => c.del(url, h),
};
// Every route the cost test calls, by the name buildApp gives it ("METHOD /template"). Filled in by call().
const called = new Set<string>();
async function call(who: Shop, method: Method, template: string, url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  called.add(`${method} ${template}`);
  return sendAs[method](who.c, url, payload, { ...at(who), ...headers });
}
// Checks the status, that no cost is in the answer (empty for 204), and returns the parsed body for JSON answers.
function answer(r: Reply, label: string, status: number): any {
  expect(r.statusCode, `${label}: ${r.body}`).toBe(status);
  expect(r.body, label).not.toMatch(LEAK);
  if (status === 204) expect(r.body, label).toBe('');
  return String(r.headers['content-type'] ?? '').includes('json') ? JSON.parse(r.body) : r.body;
}

// The routes the cost test calls. The second test checks this list against buildApp's routes.
const CALLED_ROUTES = [
  'GET /products',
  'GET /products/summary',
  'GET /products/:id',
  'GET /products/:id/batches',
  'GET /products/:id/history',
  'GET /products/:id/photo',
  'GET /products/import/template',
  'GET /product-details/labels',
  'POST /products',
  'PUT /products/:id',
  'DELETE /products/:id',
  'PUT /products/:id/photo',
  'DELETE /products/:id/photo',
  'POST /stock/in',
  'POST /stock/out',
  'POST /stock/shortage/clear',
  'POST /consumables/use',
  'POST /stock/uses/:id/put-back',
  'GET /consumables/count',
  'POST /consumables/count',
  'GET /consumables/uses',
  'GET /billing/products',
  'GET /billing/scan',
  'POST /billing/lines',
  'POST /bills',
  'PATCH /products/:id/hsn',
  'POST /bills/search',
  'GET /bills/summary',
  'GET /bills/week',
  'GET /bills/:id',
  'GET /bills/:id/cancel',
  'POST /bills/:id/cancel',
  'GET /bills/by-number',
  'GET /bills/:id/return',
  'POST /bills/:id/returns',
  'POST /bills/:id/exchange',
  'GET /returns/:id',
  'POST /returns/search',
  'PATCH /stock/batches/:id',
  'POST /stock/batches/:id/write-off',
  'POST /products/import/preview',
  'POST /products/import',
  'POST /customers/lookup',
  'POST /customers/search',
  'GET /customers/owing',
  'GET /customers/:id',
  'POST /customers',
  'PATCH /customers/:id',
  'DELETE /customers/:id',
  'PUT /customers/:id/limit',
  'GET /customers/:id/points',
  'GET /customers/:id/entries',
  'POST /customers/:id/payments',
  'POST /customers/:id/opening',
  'POST /customers/:id/write-offs',
  'POST /customers/:id/refunds',
  'POST /customers/:id/entries/:entryId/reverse',
  'GET /customers/:id/entries/:entryId/receipt',
  'GET /cashbook/here',
  'GET /cashbook/drawer',
  'POST /cashbook/counts',
  'GET /cashbook/counts',
  'GET /cashbook/counts/:no',
  'POST /cashbook/counts/:no/note',
  'POST /cashbook/lines/search',
  'POST /cashbook/money',
  'POST /cashbook/moves',
  'POST /cashbook/lines/:id/undo',
  'GET /cashbook/banks',
  'POST /cashbook/banks/:id/checks',
  'POST /cashbook/checks/:id/difference',
  'GET /bank-accounts',
  'POST /bank-accounts',
  'PATCH /bank-accounts/:id',
  'GET /suppliers',
  'POST /suppliers',
  'GET /suppliers/:id',
  'PATCH /suppliers/:id',
  'DELETE /suppliers/:id',
  'POST /suppliers/:id/archive',
  'POST /suppliers/:id/opening',
  'GET /suppliers/:id/entries',
  'POST /suppliers/:id/payments',
  'GET /supplier-payments/:id',
  'POST /supplier-payments/:id/undo',
  'POST /purchases',
  'POST /purchases/search',
  'GET /purchases/unpriced',
  'GET /purchases/form',
  'GET /purchases/:id',
  'PUT /purchases/:id',
  'POST /purchases/:id/cancel',
  'POST /purchases/:id/returns',
  'GET /supplier-returns/:id',
  'POST /supplier-returns/:id/arrived',
  'POST /supplier-returns/:id/given-up',
  'POST /supplier-returns/:id/undo',
  'PUT /purchases/:id/photos/:no',
  'GET /purchases/:id/photos/:no',
  'DELETE /purchases/:id/photos/:no',
  'GET /products/:id/deliveries',
  'POST /expenses',
  'POST /expenses/search',
  'GET /expenses/payees',
  'GET /expenses/:id',
  'PATCH /expenses/:id',
  'PATCH /expenses/:id/months',
  'POST /expenses/:id/pay',
  'POST /expenses/:id/refuse',
  'POST /expenses/:id/cancel',
  'PUT /expenses/:id/photos/:no',
  'GET /expenses/:id/photos/:no',
  'DELETE /expenses/:id/photos/:no',
  'GET /expense-categories',
  'POST /expense-categories',
  'PATCH /expense-categories/:id',
];
// Routes with no product or stock behind them. Each is listed by its exact "METHOD /path", under the reason for its group.
const EXEMPT_ROUTES: { why: string; routes: string[] }[] = [
  { why: "Vyom AI: it reads through the routes tested here, as the person asking; ai.test.ts checks that no cost reaches it", routes: ['GET /ai/chats', 'GET /ai/chats/:id', 'DELETE /ai/chats/:id', 'POST /ai/ask'] },
  {
    why: 'branches',
    routes: ['GET /branches', 'POST /branches', 'PATCH /branches/:id', 'POST /branches/:id/archive'],
  },
  { why: 'branch open or closed flag', routes: ['POST /branch/status'] },
  {
    why: 'people and their permissions',
    routes: ['GET /staff', 'POST /staff', 'PATCH /staff/:id', 'DELETE /staff/:id', 'POST /staff/:id/archive'],
  },
  {
    why: 'units, categories and reasons: names only',
    routes: ['GET /lists', 'POST /lists/:kind', 'PATCH /lists/:kind/:id', 'DELETE /lists/:kind/:id', 'PUT /lists/:kind/order'],
  },
  { why: 'the signed-in person, their password and their own page', routes: ['GET /me', 'POST /me/password', 'GET /me/pay', 'GET /me/payslips/:id', 'GET /me/assets', 'PUT /me/dashboard'] },
  {
    why: 'the asset register: no product behind it; assets.test.ts checks that no price is answered without items.cost',
    routes: [
      'GET /assets', 'GET /assets/tiles', 'GET /assets/people', 'GET /assets/:id', 'POST /assets', 'PATCH /assets/:id', 'DELETE /assets/:id',
      'POST /assets/:id/step', 'POST /assets/:id/branch', 'PUT /assets/:id/files/:no', 'GET /assets/:id/files/:no', 'DELETE /assets/:id/files/:no',
      'POST /assets/buy', 'PUT /assets/purchases/:id', 'POST /assets/purchases/:id/cancel', 'POST /assets/:id/jobs', 'PATCH /assets/jobs/:id',
      'POST /assets/jobs/:id/expense', 'POST /assets/:id/sell', 'POST /assets/sales/:id/undo',
    ],
  },
  {
    why: 'report-leaks.test.ts looks for cost and pay in every card, every report, its file and the log',
    routes: ['GET /dashboard/:card', 'GET /reports', 'GET /reports/:key', 'GET /reports/:key/file', 'GET /activity'],
  },
  {
    why: 'staff, attendance and pay: no product behind them, and pay has its own leak test below',
    routes: [
      'GET /people', 'GET /people/logins', 'GET /people/:id', 'POST /people', 'PATCH /people/:id', 'DELETE /people/:id', 'POST /people/:id/left',
      'POST /people/:id/back', 'PUT /people/:id/rates', 'DELETE /people/:id/rates/:from', 'PUT /people/:id/opening', 'GET /attendance/day',
      'PUT /attendance/day', 'POST /attendance/fill', 'GET /attendance/month', 'GET /attendance/person/:id', 'GET /attendance/others', 'GET /pay',
      'GET /pay/people/:id/next', 'POST /pay/people/:id/payslips', 'GET /pay/payslips/:id', 'POST /pay/payslips/:id/undo',
      'POST /pay/payslips/:id/difference', 'POST /pay/settled/:id/undo', 'POST /pay/people/:id/payments', 'GET /pay/payments/:id',
      'POST /pay/payments/:id/undo', 'POST /pay/people/:id/let-go', 'POST /pay/entries/:id/undo',
    ],
  },
  {
    why: 'shop settings, name and logo',
    routes: ['GET /shop/settings', 'PATCH /shop', 'PATCH /shop/settings', 'PUT /shop/logo', 'DELETE /shop/logo'],
  },
];
const EXEMPT = new Set(EXEMPT_ROUTES.flatMap((group) => group.routes));

describe('cost never reaches a person without items.cost', () => {
  it('owner records the costs; the person without items.cost uses every product and stock route and sees no cost', async () => {
    const s = await start('any-cost');
    const pcs = await unitId(s, 'pcs');
    // Tea: 5 opening at 1234.56 cost. The owner writes off 1, so 4 are on the shelf.
    const tea = await newProduct(s, { name: 'Tea', unitId: pcs, variants: [variant([], '2000', { costPrice: '1234.56', barcode: 'TEA-1', openingQty: '5' })] });
    const teaV = vid(await detail(s, tea));
    body(await stockOut(s, teaV, '1', 'Damaged', { isLoss: true }), 200); // owner's loss at cost: 1 x 1234.56
    // Rice: 10 opening at 987.65 cost. The owner writes off 3: loss at cost 3 x 987.65 = 2962.95. 7 left.
    const rice = await newProduct(s, { name: 'Rice', unitId: pcs, variants: [variant([], '1500', { costPrice: '987.65', barcode: 'RICE-1', openingQty: '10' })] });
    body(await stockOut(s, vid(await detail(s, rice)), '3', 'Damaged', { isLoss: true }), 200);
    // Curd: expiry-tracked, 4 at 345.10 cost, expiring in 3 days.
    const curd = await newProduct(s, { name: 'Curd', unitId: pcs, tracksExpiry: true, variants: [variant([], '60', { costPrice: '345.10', openingQty: '4', openingExpiry: daysFromToday(3) })] });
    expect(JSON.stringify(await history(s, tea))).toContain('1234.56');
    expect(JSON.stringify(await history(s, rice))).toContain('2962.95');

    body(await s.c.post('/staff', { userId: 'clerk', name: 'Clerk', password: OWNER_PASSWORD, permissions: ALL_PERMISSIONS.filter((key) => key !== 'items.cost'), branchIds: [s.branch] }), 201);
    const first = await loginAs(app, 'any-cost', 'clerk');
    body(await first.post('/me/password', { current: OWNER_PASSWORD, next: OWNER_NEW_PASSWORD }), 204);
    const clerk: Shop = { c: await loginAs(app, 'any-cost', 'clerk', OWNER_NEW_PASSWORD), branch: s.branch };
    const teaUrl = `/products/${tea}`;

    // Photo: refused when it is not a picture, then uploaded; reads below need it.
    answer(await call(clerk, 'PUT', '/products/:id/photo', `${teaUrl}/photo`, Buffer.from('not a picture'), { 'content-type': 'image/png' }), 'PUT /products/:id/photo (not a picture)', 400);
    answer(await call(clerk, 'PUT', '/products/:id/photo', `${teaUrl}/photo`, PNG, { 'content-type': 'image/png' }), 'PUT /products/:id/photo', 204);

    // Reads with stock on hand: Tea 4, Rice 7, Curd 4. At cost: 4938.24, 6913.55, 1380.40; together 13232.19.
    // None of these may appear in the summary, the list or the details.
    const listed = answer(await call(clerk, 'GET', '/products', '/products?sort=name&offset=0'), 'GET /products', 200);
    expect(JSON.stringify(listed), 'GET /products').toContain(tea);
    expect(answer(await call(clerk, 'GET', '/products/summary', '/products/summary'), 'GET /products/summary', 200)).toHaveProperty('products');
    expect(JSON.stringify(answer(await call(clerk, 'GET', '/products/:id', teaUrl), 'GET /products/:id', 200))).toContain('Tea');
    const teaBatches = answer(await call(clerk, 'GET', '/products/:id/batches', `${teaUrl}/batches`), 'GET /products/:id/batches', 200).items;
    expect(teaBatches, 'Tea is one batch of 4 after the owner loss').toHaveLength(1);
    expect(answer(await call(clerk, 'GET', '/products/:id/history', `${teaUrl}/history`), 'GET /products/:id/history', 200).items.length).toBeGreaterThan(0);
    const photo = await call(clerk, 'GET', '/products/:id/photo', `${teaUrl}/photo`);
    expect(photo.statusCode, 'GET /products/:id/photo').toBe(200);
    expect(photo.rawPayload.equals(PNG), 'GET /products/:id/photo returns the picture').toBe(true);
    expect(answer(await call(clerk, 'GET', '/products/import/template', '/products/import/template'), 'GET /products/import/template', 200)).toContain('Name,Category');
    answer(await call(clerk, 'GET', '/product-details/labels', '/product-details/labels'), 'GET /product-details/labels', 200);
    const curdBatches = answer(await call(clerk, 'GET', '/products/:id/batches', `/products/${curd}/batches`), 'GET /products/:id/batches (Curd)', 200).items;
    expect(curdBatches, 'Curd is one batch').toHaveLength(1);

    // Create: a cost in the create is refused and the stored cost of Tea is not in the answer; a taken name is refused.
    expect(answer(await call(clerk, 'POST', '/products', '/products', { ...productBody({ name: 'Pen', unitId: pcs, variants: [variant([], '50', { costPrice: '777.77' })] }), requestKey: randomUUID() }), 'POST /products (cost)', 403).error.code).toBe('FORBIDDEN');
    expect(answer(await call(clerk, 'POST', '/products', '/products', { ...productBody({ name: 'Tea', unitId: pcs, variants: [variant([], '50')] }), requestKey: randomUUID() }), 'POST /products (taken name)', 409).error.code).toBe('PRODUCT_NAME_TAKEN');
    const lamp = (answer(await call(clerk, 'POST', '/products', '/products', { ...productBody({ name: 'Lamp', unitId: pcs, variants: [variant([], '300')] }), requestKey: randomUUID() }), 'POST /products', 201)).id as string;
    expect(lamp, 'Lamp id').toMatch(/^[0-9a-f-]{36}$/);

    // Edit: a cost in the edit is refused; an old version is refused; a plain edit keeps the stored cost.
    const teaVersion = (await detail(s, tea)).version;
    const edit = (version: number, price: string, extra: Json = {}) => ({
      ...productBody({ name: 'Tea', unitId: pcs, variants: [{ ...variant([], price, { barcode: 'TEA-1' }), id: teaV, ...extra }] }),
      version,
    });
    expect(answer(await call(clerk, 'PUT', '/products/:id', teaUrl, edit(teaVersion, '2000', { costPrice: '777.77' })), 'PUT /products/:id (cost)', 403).error.code).toBe('FORBIDDEN');
    expect(answer(await call(clerk, 'PUT', '/products/:id', teaUrl, edit(teaVersion + 9, '2100')), 'PUT /products/:id (old version)', 409).error.code).toBe('PRODUCT_CHANGED');
    answer(await call(clerk, 'PUT', '/products/:id', teaUrl, edit(teaVersion, '2100')), 'PUT /products/:id', 204);
    expect((await detail(s, tea)).variants[0].costPrice, 'the plain edit keeps the stored cost').toBe('1234.56');

    // Stock in: the answer is the stock, no cost. Tea is 4 + 2 = 6.
    const inAnswer = answer(await call(clerk, 'POST', '/stock/in', '/stock/in', { requestKey: randomUUID(), variantId: teaV, qty: '2', inPieces: false, expiryDate: null, source: '', notes: '' }), 'POST /stock/in', 200);
    expect(String(inAnswer.stock.packs), 'stock in answer').toBe('6');
    // Stock out refused: the message says what is there (6), and no cost.
    const tooMuch = answer(await call(clerk, 'POST', '/stock/out', '/stock/out', { requestKey: randomUUID(), variantId: teaV, qty: '99', inPieces: false, reasonId: await reasonId(s, 'Damaged'), isLoss: true, notes: '' }), 'POST /stock/out (too much)', 409);
    expect(tooMuch.error.code).toBe('NOT_ENOUGH_STOCK');
    expect(tooMuch.error.message).toBe('Only 6 pcs in stock.');
    // Stock out: the person's own loss at cost, answered without cost. Tea is 6 - 1 = 5.
    const outAnswer = answer(await call(clerk, 'POST', '/stock/out', '/stock/out', { requestKey: randomUUID(), variantId: teaV, qty: '1', inPieces: false, reasonId: await reasonId(s, 'Damaged'), isLoss: true, notes: '' }), 'POST /stock/out', 200);
    expect(String(outAnswer.stock.packs)).toBe('5');

    // Correct the count: nothing is short, so the stock is as it was.
    const cleared = answer(await call(clerk, 'POST', '/stock/shortage/clear', '/stock/shortage/clear', { requestKey: randomUUID(), variantId: teaV, notes: '', seen: { packs: '0', loose: '0' } }), 'POST /stock/shortage/clear', 200);
    expect(String(cleared.stock.packs)).toBe('5');

    // Date change on Curd: a stale version is refused, the right one moves the expiry.
    const curdBatch = curdBatches[0];
    answer(await call(clerk, 'PATCH', '/stock/batches/:id', `/stock/batches/${curdBatch.id}`, { version: curdBatch.version + 9, expiryDate: daysFromToday(10) }), 'PATCH /stock/batches/:id (old version)', 409);
    answer(await call(clerk, 'PATCH', '/stock/batches/:id', `/stock/batches/${curdBatch.id}`, { version: curdBatch.version, expiryDate: daysFromToday(10) }), 'PATCH /stock/batches/:id', 204);

    // Tea still holds 5, so a delete is refused. Then the write-off of Tea's two batches, 3 and 2: losses at cost 3703.68 and 2469.12.
    expect(answer(await call(clerk, 'DELETE', '/products/:id', teaUrl), 'DELETE /products/:id (stock)', 409).error.code).toBe('HAS_STOCK');
    const left = answer(await call(clerk, 'GET', '/products/:id/batches', `${teaUrl}/batches`), 'GET /products/:id/batches (Tea)', 200).items[0];
    answer(await call(clerk, 'POST', '/stock/batches/:id/write-off', `/stock/batches/${left.id}/write-off`, { version: left.version + 9 }), 'POST /stock/batches/:id/write-off (old version)', 409);
    answer(await call(clerk, 'POST', '/stock/batches/:id/write-off', `/stock/batches/${left.id}/write-off`, { version: left.version }), 'POST /stock/batches/:id/write-off', 204);
    const newer = answer(await call(clerk, 'GET', '/products/:id/batches', `${teaUrl}/batches`), 'GET /products/:id/batches (Tea, newer)', 200).items[0];
    answer(await call(clerk, 'POST', '/stock/batches/:id/write-off', `/stock/batches/${newer.id}/write-off`, { version: newer.version }), 'POST /stock/batches/:id/write-off', 204);

    // Import: a cost cell is refused in the preview and in the import; a file with no cost is accepted.
    const jug = { Name: 'Jug', Unit: 'pcs', 'Sell price': '150', 'GST rate': '5', 'Tracks expiry': 'No' };
    const mug = { Name: 'Mug', Unit: 'pcs', 'Cost price': '321.00', 'Sell price': '90', 'GST rate': '5', 'Tracks expiry': 'No' };
    const csv = { 'content-type': 'text/csv' };
    const preview = answer(await call(clerk, 'POST', '/products/import/preview', '/products/import/preview', csvOf([jug]), csv), 'POST /products/import/preview', 200);
    expect(preview.products).toBe(1);
    expect(preview.errors).toEqual([]);
    const refusedPreview = answer(await call(clerk, 'POST', '/products/import/preview', '/products/import/preview', csvOf([jug, mug]), csv), 'POST /products/import/preview (cost)', 200);
    expect(refusedPreview.errors.map((e: Json) => e.row)).toEqual([3]);
    expect(answer(await call(clerk, 'POST', '/products/import', `/products/import?key=${randomUUID()}`, csvOf([jug, mug]), csv), 'POST /products/import (cost)', 400).error.code).toBe('IMPORT_INVALID');
    const imported = answer(await call(clerk, 'POST', '/products/import', `/products/import?key=${randomUUID()}`, csvOf([jug]), csv), 'POST /products/import', 201);
    expect(imported.products).toBe(1);

    // Delete: Lamp has no stock and goes; Tea's photo goes; Tea is archived at the end, after the owner's checks.
    answer(await call(clerk, 'DELETE', '/products/:id', `/products/${lamp}`), 'DELETE /products/:id', 204);
    expect((await s.c.get(`/products/${lamp}`, at(s))).statusCode).toBe(404);
    answer(await call(clerk, 'DELETE', '/products/:id/photo', `${teaUrl}/photo`), 'DELETE /products/:id/photo', 204);

    // The owner's totals at cost: Tea's loss, Rice's loss, and the write-offs of 5 Tea. None is visible to the person.
    const teaLog = await history(s, tea);
    for (const loss of ['3703.68', '2469.12']) expect(JSON.stringify(teaLog)).toContain(loss);
    expect(JSON.stringify(await history(s, rice))).toContain('2962.95');
    // The person's own Tea log: no loss value on any line, in the order it happened, newest first.
    const clerkLog = answer(await call(clerk, 'GET', '/products/:id/history', `${teaUrl}/history`), 'GET /products/:id/history (Tea, last)', 200).items;
    expect(clerkLog.map((m: Json) => m.type)).toEqual(['write_off', 'write_off', 'out', 'in', 'out', 'opening']);
    for (const movement of clerkLog) expect(movement).not.toHaveProperty('lossValue');
    answer(await call(clerk, 'DELETE', '/products/:id', teaUrl), 'DELETE /products/:id (archive)', 204);

    // What is for own use: the same cost, and none of its answers says it.
    const roll = await newProduct(s, { name: 'Till roll', unitId: pcs, ownUse: true, variants: [variant([], '0', { costPrice: '1234.56', openingQty: '5' })] });
    const rollV = vid(await detail(s, roll));
    answer(await call(clerk, 'POST', '/consumables/use', '/consumables/use', { requestKey: randomUUID(), variantId: rollV, qty: '2', inPieces: false, notes: '' }), 'POST /consumables/use', 200);
    const used = answer(await call(clerk, 'GET', '/consumables/uses', '/consumables/uses'), 'GET /consumables/uses', 200).items;
    expect(used).toHaveLength(1);
    answer(await call(clerk, 'POST', '/stock/uses/:id/put-back', `/stock/uses/${used[0].id}/put-back`, { requestKey: randomUUID(), qty: '1', notes: '' }), 'POST /stock/uses/:id/put-back', 200);
    expect(answer(await call(clerk, 'GET', '/consumables/count', '/consumables/count'), 'GET /consumables/count', 200).items[0].packs).toBe('4');
    answer(await call(clerk, 'POST', '/consumables/count', '/consumables/count', { requestKey: randomUUID(), lines: [{ variantId: rollV, seen: { packs: '4', loose: '0' }, found: { packs: '3', loose: '0' } }] }), 'POST /consumables/count', 200);

    // Billing: Rice costs 987.65, and nothing on the billing screen or the bill says so. Loyalty is on, so the answers
    // carry its figures too.
    await asSuperuser('update shop_settings set loyalty_enabled = true');
    const tiles = answer(await call(clerk, 'GET', '/billing/products', '/billing/products?offset=0&search=Rice'), 'GET /billing/products', 200);
    const riceRow = tiles.items[0];
    expect(riceRow.name).toBe('Rice');
    const riceV = riceRow.variants[0].id as string;
    expect(answer(await call(clerk, 'GET', '/billing/scan', '/billing/scan?barcode=RICE-1'), 'GET /billing/scan', 200).variantId).toBe(riceV);
    answer(await call(clerk, 'POST', '/billing/lines', '/billing/lines', { variantIds: [riceV] }), 'POST /billing/lines', 200);
    answer(await call(clerk, 'PATCH', '/products/:id/hsn', `/products/${riceRow.id}/hsn`, { hsn: '1006' }), 'PATCH /products/:id/hsn', 204);
    const sale = {
      requestKey: randomUUID(),
      kind: 'normal',
      lines: [{ variantId: riceV, inPieces: false, qty: '1', discount: null, seen: { price: riceRow.variants[0].price, gstRate: riceRow.gstRate } }],
      discount: null,
      customer: null,
      payments: { cash: riceRow.variants[0].price },
      seenTotal: riceRow.variants[0].price,
      seen: { pricesIncludeGst: true, roundBills: true },
    };
    const made = answer(await call(clerk, 'POST', '/bills', '/bills', sale), 'POST /bills', 201);
    expect(made.lines[0].name).toBe('Rice');
    // The Bills page and cancelling, with that bill.
    answer(await call(clerk, 'POST', '/bills/search', '/bills/search', {}), 'POST /bills/search', 200);
    answer(await call(clerk, 'GET', '/bills/summary', `/bills/summary?date=${made.date}`), 'GET /bills/summary', 200);
    answer(await call(clerk, 'GET', '/bills/week', `/bills/week?date=${made.date}`), 'GET /bills/week', 200);
    answer(await call(clerk, 'GET', '/bills/:id', `/bills/${made.id}`), 'GET /bills/:id', 200);
    const shown = answer(await call(clerk, 'GET', '/bills/:id/cancel', `/bills/${made.id}/cancel`), 'GET /bills/:id/cancel', 200);
    const undo = { requestKey: randomUUID(), reason: 'Wrong item', money: 'give_back', method: 'cash', seenGiveBack: shown.giveBack };
    expect(answer(await call(clerk, 'POST', '/bills/:id/cancel', `/bills/${made.id}/cancel`, undo), 'POST /bills/:id/cancel', 200).cancelled.reason).toBe('Wrong item');

    // A return of Rice that can't be sold again: the loss is at cost, and no answer says it.
    const buyer = { phone: '9876543210', name: 'Asha', gstin: '', placeOfSupply: '', address: '' };
    const sold = answer(await call(clerk, 'POST', '/bills', '/bills', { ...sale, requestKey: randomUUID(), customer: buyer }), 'POST /bills (to return)', 201);
    answer(await call(clerk, 'GET', '/bills/by-number', `/bills/by-number?number=${sold.number}`), 'GET /bills/by-number', 200);
    const form = answer(await call(clerk, 'GET', '/bills/:id/return', `/bills/${sold.id}/return`), 'GET /bills/:id/return', 200);
    const back = {
      requestKey: randomUUID(),
      lines: [{ lineNo: 1, qty: '1', sellable: false }],
      give: 'money',
      method: 'cash',
      outsideRules: false,
      seen: { value: form.total, lowered: '0', give: form.total, returns: 0 },
    };
    const slip = answer(await call(clerk, 'POST', '/bills/:id/returns', `/bills/${sold.id}/returns`, back), 'POST /bills/:id/returns', 201);
    answer(await call(clerk, 'GET', '/returns/:id', `/returns/${slip.id}`), 'GET /returns/:id', 200);
    answer(await call(clerk, 'POST', '/returns/search', '/returns/search', {}), 'POST /returns/search', 200);

    // An exchange of Rice for Rice.
    const swapped = answer(await call(clerk, 'POST', '/bills', '/bills', { ...sale, requestKey: randomUUID() }), 'POST /bills (to exchange)', 201);
    const before = answer(await call(clerk, 'GET', '/bills/:id/return', `/bills/${swapped.id}/return`), 'GET /bills/:id/return (to exchange)', 200);
    const { requestKey: _key, ...fresh } = sale;
    const exchange = {
      requestKey: randomUUID(),
      back: { lines: [{ lineNo: 1, qty: '1', sellable: true }], outsideRules: false },
      bill: { ...fresh, lines: [{ ...sale.lines[0]!, swapOf: 1 }], payments: {} },
      rest: { give: null },
      seen: { value: before.total, lowered: '0', used: before.total, give: '0', returns: 0 },
    };
    const got = answer(await call(clerk, 'POST', '/bills/:id/exchange', `/bills/${swapped.id}/exchange`, exchange), 'POST /bills/:id/exchange', 201);
    // Every answer about them afterwards: the refusal with the new form, the old and new bills, the list, the day and cancelling.
    const late = answer(await call(clerk, 'POST', '/bills/:id/exchange', `/bills/${swapped.id}/exchange`, { ...exchange, requestKey: randomUUID() }), 'exchange again', 409);
    expect(late.error.code).toBe('RETURN_CHANGED');
    answer(await call(clerk, 'POST', '/bills/:id/returns', `/bills/${sold.id}/returns`, { ...back, requestKey: randomUUID() }), 'return again', 409);
    answer(await call(clerk, 'GET', '/bills/:id/return', `/bills/${sold.id}/return`), 'return form after', 200);
    answer(await call(clerk, 'GET', '/bills/:id', `/bills/${sold.id}`), 'returned bill', 200);
    answer(await call(clerk, 'GET', '/bills/:id', `/bills/${got.bill.id}`), 'exchange bill', 200);
    expect(answer(await call(clerk, 'POST', '/bills/search', '/bills/search', { returned: true }), 'bills with a return', 200).items.length).toBe(2);
    answer(await call(clerk, 'GET', '/bills/summary', `/bills/summary?date=${sold.date}`), 'day with returns', 200);
    const preview2 = answer(await call(clerk, 'GET', '/bills/:id/cancel', `/bills/${got.bill.id}/cancel`), 'cancel preview of an exchange bill', 200);
    const cancel2 = { requestKey: randomUUID(), reason: 'Wrong size', money: 'give_back', method: 'cash', seenGiveBack: preview2.giveBack, seenMustKeep: preview2.mustKeep };
    answer(await call(clerk, 'POST', '/bills/:id/cancel', `/bills/${got.bill.id}/cancel`, cancel2), 'cancel of an exchange bill', 200);

    // Customers and udhaar: a bill of Rice on udhaar, then every route of the account.
    const made2 = answer(await call(clerk, 'POST', '/bills', '/bills', { ...sale, requestKey: randomUUID(), payments: { udhaar: sale.seenTotal }, customer: { phone: '9876543210', name: 'Asha', gstin: '', placeOfSupply: '', address: '' } }), 'POST /bills (udhaar)', 201);
    const cid = made2.customer.id as string;
    const account = `/customers/${cid}`;
    answer(await call(clerk, 'POST', '/customers/lookup', '/customers/lookup', { phone: '9876543210' }), 'POST /customers/lookup', 200);
    answer(await call(clerk, 'POST', '/customers/search', '/customers/search', { sort: 'spend', offset: 0 }), 'POST /customers/search', 200);
    answer(await call(clerk, 'GET', '/customers/owing', '/customers/owing?sort=amount&offset=0'), 'GET /customers/owing', 200);
    const shownCustomer = answer(await call(clerk, 'GET', '/customers/:id', account), 'GET /customers/:id', 200);
    answer(await call(clerk, 'PATCH', '/customers/:id', account, { version: shownCustomer.version, note: 'Regular' }), 'PATCH /customers/:id', 204);
    answer(await call(clerk, 'PUT', '/customers/:id/limit', `${account}/limit`, { limit: null }), 'PUT /customers/:id/limit', 204);
    const paid = answer(await call(clerk, 'POST', '/customers/:id/payments', `${account}/payments`, { requestKey: randomUUID(), amount: '100', method: 'cash' }), 'POST /customers/:id/payments', 200);
    answer(await call(clerk, 'GET', '/customers/:id/entries/:entryId/receipt', `${account}/entries/${paid.id}/receipt`), 'GET receipt', 200);
    answer(await call(clerk, 'POST', '/customers/:id/entries/:entryId/reverse', `${account}/entries/${paid.id}/reverse`, { requestKey: randomUUID(), reason: 'Entered by mistake' }), 'POST reverse', 200);
    answer(await call(clerk, 'POST', '/customers/:id/opening', `${account}/opening`, { requestKey: randomUUID(), amount: '50', date: today() }), 'POST /customers/:id/opening', 200);
    answer(await call(clerk, 'POST', '/customers/:id/write-offs', `${account}/write-offs`, { requestKey: randomUUID(), amount: '50', reason: 'Old' }), 'POST /customers/:id/write-offs', 200);
    // The shop holds nothing of theirs, so a refund is refused; the refusal is checked for cost like any answer.
    answer(await call(clerk, 'POST', '/customers/:id/refunds', `${account}/refunds`, { requestKey: randomUUID(), amount: '1', method: 'cash' }), 'POST /customers/:id/refunds', 400);
    expect(answer(await call(clerk, 'GET', '/customers/:id/entries', `${account}/entries`), 'GET /customers/:id/entries', 200).items.length).toBeGreaterThan(0);
    answer(await call(clerk, 'POST', '/customers/search', '/customers/search', { occasion: 'week', sort: 'name', offset: 0 }), 'customers by occasion', 200);
    answer(await call(clerk, 'GET', '/customers/:id/points', `${account}/points`), 'GET /customers/:id/points', 200);
    const other = answer(await call(clerk, 'POST', '/customers', '/customers', { phone: '9000000001', name: 'Ravi' }), 'POST /customers', 201).id as string;
    answer(await call(clerk, 'DELETE', '/customers/:id', `/customers/${other}`), 'DELETE /customers/:id', 204);

    // The cash book, the bank and expenses, after all of the above: money only, never what anything cost.
    const money = async (method: Method, template: string, url: string, status: number, payload?: unknown): Promise<any> =>
      answer(await call(clerk, method, template, url, payload), `${method} ${template}`, status);
    const read = (template: string, url = template) => money('GET', template, url, 200);
    const write = (template: string, url: string, status: number, payload: Json) => money('POST', template, url, status, { requestKey: randomUUID(), ...payload });
    const here = await read('/cashbook/here');
    const bankId = here.upiAccountId as string;
    await write('/cashbook/counts', '/cashbook/counts', 201, { counted: '100', openedAt: here.now });
    const short = await write('/cashbook/counts', '/cashbook/counts', 201, { counted: '90', openedAt: (await read('/cashbook/here')).now });
    await read('/cashbook/counts');
    await read('/cashbook/counts/:no', `/cashbook/counts/${short.no}`);
    await money('POST', '/cashbook/counts/:no/note', `/cashbook/counts/${short.no}/note`, 200, { note: 'Change given wrong' });
    const entry = await write('/cashbook/money', '/cashbook/money', 201, { kind: 'owner_in', amount: '500', accountId: null, date: today() });
    await write('/cashbook/lines/:id/undo', `/cashbook/lines/${entry.lines[0].id}/undo`, 201, { reason: 'Twice' });
    await write('/cashbook/moves', '/cashbook/moves', 201, { from: { branchId: clerk.branch }, to: { accountId: bankId }, amount: '10', date: today() });
    await money('POST', '/cashbook/lines/search', '/cashbook/lines/search', 200, {});
    await read('/cashbook/drawer');
    await read('/cashbook/banks');
    await write('/cashbook/banks/:id/checks', `/cashbook/banks/${bankId}/checks`, 201, { shown: '100' });
    const off = (await write('/cashbook/banks/:id/checks', `/cashbook/banks/${bankId}/checks`, 201, { shown: '90' })).check;
    await write('/cashbook/checks/:id/difference', `/cashbook/checks/${off.id}/difference`, 201, {});
    await read('/bank-accounts');
    const spare = await money('POST', '/bank-accounts', '/bank-accounts', 201, { name: 'Spare' });
    await money('PATCH', '/bank-accounts/:id', `/bank-accounts/${spare.id}`, 200, { archived: true });

    const categories = await read('/expense-categories');
    const added = await money('POST', '/expense-categories', '/expense-categories', 201, { name: 'Flowers' });
    await money('PATCH', '/expense-categories/:id', `/expense-categories/${added.id}`, 204, { name: 'Blooms' });
    const spend = { categoryId: categories.items[0].id, costDate: today(), amount: '50', gst: null, payee: 'Ravi', pay: null };
    const pay = { date: today(), parts: [{ way: 'cash', accountId: null, amount: '50' }] };
    let expense = await write('/expenses', '/expenses', 201, spend);
    const one = `/expenses/${expense.id}`;
    await money('PUT', '/expenses/:id/photos/:no', `${one}/photos/1`, 400, Buffer.from('not a picture'));
    expect((await call(clerk, 'PUT', '/expenses/:id/photos/:no', `${one}/photos/1`, PNG, { 'content-type': 'image/png' })).statusCode).toBe(204);
    const version = (await read('/expenses/:id', one)).photos[0].version;
    expect((await call(clerk, 'GET', '/expenses/:id/photos/:no', `${one}/photos/1?v=${version}`)).rawPayload.equals(PNG)).toBe(true);
    await money('DELETE', '/expenses/:id/photos/:no', `${one}/photos/1`, 204);
    expense = await money('PATCH', '/expenses/:id', one, 200, { version: (await read('/expenses/:id', one)).version, note: 'Tea for staff' });
    expense = await money('PATCH', '/expenses/:id/months', `${one}/months`, 200, { version: expense.version, months: 3 });
    expense = await write('/expenses/:id/pay', `${one}/pay`, 200, { version: expense.version, pay });
    await write('/expenses/:id/cancel', `${one}/cancel`, 200, { version: expense.version, reason: 'Twice' });
    const waiting = await write('/expenses', '/expenses', 201, spend);
    await write('/expenses/:id/refuse', `/expenses/${waiting.id}/refuse`, 200, { version: waiting.version, reason: 'Not ours' });
    await money('POST', '/expenses/search', '/expenses/search', 200, {});
    await read('/expenses/payees');

    const supplier = await write('/suppliers', '/suppliers', 201, { name: 'Wholesale' });
    const theirs = `/suppliers/${supplier.id}`;
    await money('POST', '/suppliers/:id/opening', `${theirs}/opening`, 204, { amount: '50', date: today() });
    await read('/suppliers');
    await read('/suppliers/:id', theirs);
    await read('/suppliers/:id/entries', `${theirs}/entries`);
    await money('PATCH', '/suppliers/:id', theirs, 204, { version: 1, note: 'Mondays' });
    await money('POST', '/suppliers/:id/archive', `${theirs}/archive`, 409, { archived: true });
    await money('DELETE', '/suppliers/:id', theirs, 409);

    // The owner buys cocoa at Tea's cost, with charges so that what is owed is another figure: the clerk reads every answer.
    const cocoa = await newProduct(s, { name: 'Cocoa', unitId: pcs, variants: [variant([], '2000')] });
    const cocoaV = vid(await detail(s, cocoa));
    const bought = body(
      await s.c.post(
        '/purchases',
        { requestKey: randomUUID(), kind: 'purchase', supplierId: supplier.id, billState: 'later', billDate: today(), charges: '10', lines: [{ variantId: cocoaV, qty: '1', price: '1234.56' }] },
        at(s),
      ),
      201,
    );
    expect(JSON.stringify(bought)).toContain('1234.56');
    const goods = { kind: 'purchase', supplierId: supplier.id, billState: 'later', billDate: today() };
    await write('/purchases', '/purchases', 201, { ...goods, lines: [{ variantId: cocoaV, qty: '1' }] });
    await write('/purchases', '/purchases', 403, { ...goods, lines: [{ variantId: cocoaV, qty: '1', price: '5' }] });
    await read('/purchases/form', `/purchases/form?supplierId=${supplier.id}`);
    await money('POST', '/purchases/search', '/purchases/search', 200, {});
    await money('GET', '/purchases/unpriced', '/purchases/unpriced', 403);
    const purchased = `/purchases/${bought.id}`;
    await read('/purchases/:id', purchased);
    await read('/suppliers/:id', theirs);
    expect((await call(clerk, 'PUT', '/purchases/:id/photos/:no', `${purchased}/photos/1`, PNG, { 'content-type': 'image/png' })).statusCode).toBe(204);
    await money('GET', '/purchases/:id/photos/:no', `${purchased}/photos/1`, 403);
    // The photo stays: without the price right only an empty place is filled.
    await money('DELETE', '/purchases/:id/photos/:no', `${purchased}/photos/1`, 403);
    // Payments, also at the door: what is owed, which holds the cost and the charges, is asked about and answered.
    const paying = { amount: '1', date: today(), parts: [{ way: 'cash', accountId: null, amount: '1' }] };
    const payment = await write('/suppliers/:id/payments', `${theirs}/payments`, 201, { ...paying, picks: [bought.id] });
    await read('/supplier-payments/:id', `/supplier-payments/${payment.id}`);
    await write('/suppliers/:id/payments', `${theirs}/payments`, 409, { ...paying, amount: '99999', parts: [{ way: 'cash', accountId: null, amount: '99999' }] });
    await write('/purchases', '/purchases', 201, { ...goods, lines: [{ variantId: cocoaV, qty: '1' }], pay: paying });
    await write('/supplier-payments/:id/undo', `/supplier-payments/${payment.id}/undo`, 200, { reason: 'Twice' });
    await money('POST', '/cashbook/lines/search', '/cashbook/lines/search', 200, { kinds: ['supplier', 'supplier_undone'] });
    await read('/suppliers/:id', theirs);
    await read('/products/:id/deliveries', `/products/${cocoa}/deliveries`);
    // Goods back to the supplier: the owner returns them, the clerk reads every answer about it and may do nothing.
    const sent = body(await s.c.post(`/purchases/${bought.id}/returns`, { requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1' }], reason: 'Damaged', settle: 'replacement' }, at(s)), 201);
    expect(JSON.stringify(sent)).toContain('1234.56');
    const goingBack = `/supplier-returns/${sent.return.id}`;
    await read('/supplier-returns/:id', goingBack);
    await read('/purchases/:id', purchased);
    await read('/suppliers/:id', theirs);
    await write('/purchases/:id/returns', `${purchased}/returns`, 403, { lines: [{ lineNo: 1, qty: '1' }], reason: 'x', settle: 'less' });
    await write('/supplier-returns/:id/arrived', `${goingBack}/arrived`, 403, { lines: [{ lineNo: 1, qty: '1' }] });
    await write('/supplier-returns/:id/given-up', `${goingBack}/given-up`, 403, { settle: 'less' });
    await write('/supplier-returns/:id/undo', `${goingBack}/undo`, 403, { reason: 'x' });
    body(await s.c.post(`${goingBack}/undo`, { requestKey: randomUUID(), reason: 'Kept' }, at(s)), 200);
    // Putting one right and cancelling one, without the price right: only while no price is there.
    const open = await write('/purchases', '/purchases', 201, { ...goods, lines: [{ variantId: cocoaV, qty: '1' }] });
    const changed = await money('PUT', '/purchases/:id', `/purchases/${open.id}`, 200, { ...goods, requestKey: randomUUID(), version: 1, lines: [{ lineNo: 1, variantId: cocoaV, qty: '2' }] });
    await money('PUT', '/purchases/:id', purchased, 403, { ...goods, requestKey: randomUUID(), version: 1, lines: [{ lineNo: 1, variantId: cocoaV, qty: '2' }] });
    await write('/purchases/:id/cancel', `/purchases/${open.id}/cancel`, 200, { version: changed.purchase.version, reason: 'Twice' });
    await write('/purchases/:id/cancel', `${purchased}/cancel`, 200, { version: 1, reason: 'Twice' });

    // Last: every route the test calls is in the table, and no table entry is left uncalled.
    expect(CALLED_ROUTES.filter((key) => !called.has(key)), 'table entries no case called').toEqual([]);
  });

  it.each(['{"a":1234.56}', '{"a":"1234.5600"}', '{"a":1380.4}', '{"a":"1380.40"}', 'Cost is 1234.56.', 'Cost:345.1'])('sees the cost in %s', (text) => {
    expect(text).toMatch(LEAK);
  });
  it.each(['11234.56', '1234.567', '03:14:45.104Z', '1380.41'])('sees no cost in %s', (text) => {
    expect(text).not.toMatch(LEAK);
  });

  it('every shop route is called by a case or exempt, and no table entry names a route that is gone', () => {
    // HEAD is answered for every GET by Fastify, so only the other methods are listed.
    const registered = shopRoutes.filter((r) => r.method !== 'HEAD').map((r) => `${r.method} ${r.url}`);
    const unlisted = registered.filter((key) => !CALLED_ROUTES.includes(key) && !EXEMPT.has(key));
    expect(unlisted, 'shop routes with neither a case nor an exemption').toEqual([]);
    expect(CALLED_ROUTES.filter((key) => !registered.includes(key)), 'table entries for routes that do not exist').toEqual([]);
    expect([...EXEMPT].filter((key) => !registered.includes(key)), 'exempt entries for routes that do not exist').toEqual([]);
  });
});

// Pay must never reach a person without salary.* and advance.*. The amounts are planted so that each can be told apart, and
// worked out by hand: two people, one monthly at 31337 and one daily at 9771.
// Monthly: 31337 + an extra of 2719 = 34056, less 6500 of the advance = 27556. Open before Vyom: 7351 to pay, 6143 of advance.
// Still to pay 7351 + 27556 - 4211 = 30696. Advance 6143 + 5323 = 11466, less 6500 = 4966, less 1117 let go = 3849.
// Daily: two days = 19542, less 8887 paid = 10655.
const PAY_AMOUNTS = [31337, 2719, 34056, 6500, 27556, 7351, 6143, 30696, 11466, 4966, 1117, 3849, 9771, 19542, 10655];
// What left the drawer: the cash book and the drawer show these, without a name.
const CASH_AMOUNTS = [4211, 5323, 8887];
const amounts = (list: number[]) => new RegExp(`(?<![\\d.])(?:${list.join('|')})(?:\\.0{1,2})?(?!\\d|\\.\\d)`);
const withoutIds = (text: string) => text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '');

describe('pay never reaches a person without the salary and advance rights', () => {
  it('has every other right: no route answers an amount of pay, or a number or amount beside a name', async () => {
    const s = await start('any-pay');
    const month = monthStart(1).slice(0, 7);

    const devika = await addPerson(s, 'Devika Rao', monthStart(1), 'monthly', '31337', { opening: { due: '7351', advance: '6143', onDate: monthStart(1) } });
    body(await s.c.put('/attendance/day', { date: monthStart(1), marks: [{ personId: devika, mark: 'present', note: 'Came late', was: null }] }, at(s)), 200);
    const advance = await payStaff(s, devika, 'advance', '5323', 'For school fees');
    const slip = await confirmNext(s, devika, { takeBack: '6500', lines: [{ kind: 'extra', reason: 'Festival', amount: '2719' }] });
    const payment = await payStaff(s, devika, 'pay', '4211', 'First part');
    const letGo = body(await s.c.post(`/pay/people/${devika}/let-go`, { requestKey: randomUUID(), amount: '1117', reason: 'Old loan' }), 201);
    expect(slip).toMatchObject({ toPay: '27556.00' });
    expect(body(await s.c.get(`/people/${devika}`), 200)).toMatchObject({ due: '30696.00', advance: '3849.00' });

    const [two, one] = [daysFromToday(-2), daysFromToday(-1)];
    const tomas = await addPerson(s, 'Tomas Lim', two, 'daily', '9771');
    await markDay(s, tomas, two, 'present');
    await markDay(s, tomas, one, 'present');
    const daily = await confirmNext(s, tomas, {}, one);
    const dailyPaid = await payStaff(s, tomas, 'pay', '8887');
    // Someone who left in January 2025 and came back in February, with a payslip for each.
    const omar = await addPerson(s, 'Omar Aziz', '2025-01-01', 'monthly', '31337');
    body(await s.c.post(`/people/${omar}/left`, { lastDay: '2025-01-10' }), 204);
    body(await s.c.post(`/people/${omar}/back`, { firstDay: '2025-02-01' }), 204);
    const omarSlips = [await confirmNext(s, omar), await confirmNext(s, omar)];
    const here = body(await s.c.get('/cashbook/here', at(s)), 200);
    body(await s.c.post('/cashbook/counts', { requestKey: randomUUID(), counted: '1', openedAt: here.now }, at(s)), 201);

    const rights = ALL_PERMISSIONS.filter((key) => !/^(salary|advance)\./.test(key));
    const clerkLogin = async (userId: string, permissions: string[]): Promise<Shop> => {
      body(await s.c.post('/staff', { userId, name: userId, password: OWNER_PASSWORD, permissions, branchIds: [s.branch] }), 201);
      const first = await loginAs(app, 'any-pay', userId);
      body(await first.post('/me/password', { current: OWNER_PASSWORD, next: OWNER_NEW_PASSWORD }), 204);
      return { c: await loginAs(app, 'any-pay', userId, OWNER_NEW_PASSWORD), branch: s.branch };
    };
    const clerk = await clerkLogin('clerk', rights);

    const numbers = [slip.number, daily.number, ...omarSlips.map((x) => x.number)];
    const paymentNumbers = [advance.number, payment.number, dailyPaid.number];
    const names = /Devika|Tomas/;
    // `cash`: an answer of the cash book or the drawer, where amounts and payment numbers may be, but never whose.
    const clean = (text: string, label: string, cash = false) => {
      const bare = withoutIds(text);
      expect(bare, label).not.toMatch(amounts(PAY_AMOUNTS));
      for (const number of numbers) expect(bare, label).not.toContain(number);
      if (cash) {
        expect(bare, label).not.toMatch(names);
        for (const id of [devika, tomas, omar]) expect(text, label).not.toContain(id);
        return;
      }
      expect(bare, label).not.toMatch(amounts(CASH_AMOUNTS));
      for (const number of paymentNumbers) expect(bare, label).not.toContain(number);
    };

    // Every GET route there is, so a new one is walked too.
    const gets = shopRoutes.filter((r) => r.method === 'GET').map((r) => r.url);
    const queries: Record<string, string> = {
      '/attendance/month': `?month=${month}`,
      '/attendance/person/:id': `?month=${month}`,
      '/pay': `?month=${month}`,
      '/me/pay': `?month=${month}`,
      '/products': '?sort=name&offset=0',
      '/people/:id': '?all=true',
    };
    const idFor = (url: string) =>
      /^\/(people|attendance\/person|pay\/people)\//.test(url) ? devika : /payslips/.test(url) ? slip.id : /^\/pay\/payments/.test(url) ? payment.id : randomUUID();
    const statuses = new Map<string, number>();
    for (const template of gets) {
      const url = template.replace(':id', idFor(template)).replace(':no', '1').replace(/:\w+/g, randomUUID()) + (queries[template] ?? '');
      const r = await clerk.c.get(url, at(clerk));
      expect(r.statusCode, `${template}: ${r.body}`).toBeLessThan(500);
      statuses.set(template, r.statusCode);
      clean(r.body, `GET ${template}`, template.startsWith('/cashbook'));
    }
    // What they may read answered, so it was really looked through; what needs pay rights was refused.
    for (const url of ['/people', '/people/:id', '/attendance/day', '/attendance/month', '/attendance/person/:id', '/cashbook/drawer', '/cashbook/here', '/cashbook/counts']) {
      expect(statuses.get(url), url).toBe(200);
    }
    for (const url of gets.filter((u) => /^\/(pay|me\/)/.test(u))) expect(statuses.get(url), url).toBe(403);

    const book = body(await clerk.c.post('/cashbook/lines/search', {}, at(clerk)), 200);
    for (const cash of CASH_AMOUNTS) expect(JSON.stringify(book)).toContain(`${cash}.00`);
    clean(JSON.stringify(book), 'POST /cashbook/lines/search', true);

    // Every write of pay is refused, and the refusal tells nothing.
    const key = () => ({ requestKey: randomUUID(), reason: 'x' });
    const writes: [string, string, unknown?][] = [
      ['POST /pay/people/:id/payslips', `/pay/people/${devika}/payslips`, { requestKey: randomUUID(), seen: { from: null, to: null, earned: '0', corrections: [] }, takeBack: '0', lines: [] }],
      ['POST /pay/payslips/:id/undo', `/pay/payslips/${slip.id}/undo`, key()],
      ['POST /pay/payslips/:id/difference', `/pay/payslips/${slip.id}/difference`, { ...key(), as: 'let_go', amount: '1' }],
      ['POST /pay/settled/:id/undo', `/pay/settled/${randomUUID()}/undo`, key()],
      ...['pay', 'advance', 'back'].map((kind): [string, string, unknown] => ['POST /pay/people/:id/payments', `/pay/people/${devika}/payments`, cashPay(kind, '1')]),
      ['POST /pay/payments/:id/undo', `/pay/payments/${payment.id}/undo`, key()],
      ['POST /pay/people/:id/let-go', `/pay/people/${devika}/let-go`, { ...key(), amount: '1' }],
      ['POST /pay/entries/:id/undo', `/pay/entries/${letGo.id}/undo`, key()],
      ['PUT /people/:id/rates', `/people/${devika}/rates`, { from: monthStart(0), kind: 'monthly', amount: '1', daysOff: '0', holidaysPaid: true }],
      ['DELETE /people/:id/rates/:from', `/people/${devika}/rates/${monthStart(1)}`],
      ['PUT /people/:id/opening', `/people/${devika}/opening`, { due: '1', advance: '1', onDate: monthStart(1), seen: null }],
    ];
    const payWrites = shopRoutes.filter((r) => r.url.startsWith('/pay/') && r.method === 'POST').map((r) => `${r.method} ${r.url}`);
    expect(payWrites.filter((r) => !writes.some(([route]) => route === r)), 'pay routes not tried').toEqual([]);
    for (const [route, url, payload] of writes) {
      const method = route.split(' ')[0] as Method;
      const r = await sendAs[method](clerk.c, url, payload, at(clerk));
      expect(r.statusCode, `${route}: ${r.body}`).toBe(403);
      clean(r.body, route);
    }

    // What staff.manage and attendance.edit may still do answers no pay either, also when refused.
    const current = body(await clerk.c.get(`/people/${devika}`), 200);
    clean((await clerk.c.patch(`/people/${devika}`, { version: current.version, note: 'Evenings', firstDay: monthStart(2) })).body, 'PATCH /people/:id');
    clean((await clerk.c.del(`/people/${devika}`)).body, 'DELETE /people/:id');
    // A last day before the return would drop days that are on a payslip.
    const dropped = await clerk.c.post(`/people/${omar}/left`, { lastDay: '2025-01-05' });
    expect(dropped.statusCode, dropped.body).toBe(400);
    clean(dropped.body, 'POST /people/:id/left');

    // The activity log, which no route reads yet, holds no amount and no payment number (the cash book has both). A payslip's
    // number is in it: no screen shows that number beside an amount to someone without the right.
    for (const row of await asSuperuser('select notes from activity_log')) {
      const notes = String(row.notes);
      expect(notes).not.toMatch(amounts([...PAY_AMOUNTS, ...CASH_AMOUNTS]));
      for (const number of paymentNumbers) expect(notes).not.toContain(number);
    }

    // Someone who gives advances but sees no pay is told of no payslip, when one has taken the advance back.
    const lender = await clerkLogin('lender', ['advance.view', 'advance.approve']);
    const refused = await lender.c.post(`/pay/payments/${advance.id}/undo`, key(), at(lender));
    expect(refused.statusCode, refused.body).toBe(400);
    for (const number of numbers) expect(refused.body).not.toContain(number);
  }, 60_000);
});
