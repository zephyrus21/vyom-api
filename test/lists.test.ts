import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import {
  asSuperuser,
  holdTransaction,
  loginAs,
  resetDb,
  seedShop,
  seedStaff,
  untilBlocked,
  type Client,
  type Reply,
} from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp({ logStream: new Writable({ write: (_chunk, _enc, cb) => cb() }) });
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(resetDb);

// The shop of most tests: starter 'any' lists (units pcs, box, pack, set, kg, g, l, ml, m; no categories) and one branch.
type Ctx = { shopId: string; branchId: string; units: Record<string, string>; owner: Client; manager: Client; helper: Client; clerk: Client };

async function setup(): Promise<Ctx> {
  const seeded = await seedShop('lists-a');
  await seedStaff(seeded.shopId, {
    userId: 'manager',
    perms: ['store.lists', 'items.create', 'items.edit', 'items.delete', 'stock.view'],
    branchIds: [seeded.branchId],
  });
  await seedStaff(seeded.shopId, { userId: 'helper', branchIds: [seeded.branchId] });
  // Holds every product permission but not store.lists: a refusal for a missing store.lists must not depend on having none.
  await seedStaff(seeded.shopId, {
    userId: 'clerk',
    perms: ['items.create', 'items.edit', 'items.delete', 'stock.view', 'stock.in'],
    branchIds: [seeded.branchId],
  });
  const rows = await asSuperuser('select id, name from unit where shop_id = $1', [seeded.shopId]);
  return {
    shopId: seeded.shopId,
    branchId: seeded.branchId,
    units: Object.fromEntries(rows.map((r) => [r.name as string, r.id as string])),
    owner: await loginAs(app, 'lists-a', 'owner'),
    manager: await loginAs(app, 'lists-a', 'manager'),
    helper: await loginAs(app, 'lists-a', 'helper'),
    clerk: await loginAs(app, 'lists-a', 'clerk'),
  };
}

const at = (branchId: string) => ({ 'x-branch-id': branchId });
const json = (reply: Reply) => JSON.parse(reply.body);

// A product body the create route accepts. Names are unique per test, so the default name is rarely needed.
function productBody(over: Record<string, unknown> = {}) {
  return {
    name: 'Rice',
    categoryId: null,
    unitId: null,
    hsn: '',
    gstRate: '5',
    tracksExpiry: false,
    lowStockLevel: null,
    packSize: null,
    pieceUnitId: null,
    optionNames: [],
    details: [],
    variants: [{ optionValues: [], price: '1', piecePrice: null, barcode: '' }],
    requestKey: randomUUID(),
    ...over,
  };
}

async function activity(shopId: string): Promise<string[]> {
  const rows = await asSuperuser('select notes from activity_log where shop_id = $1 order by created_at, id', [shopId]);
  return rows.map((r) => r.notes as string);
}

async function addCategory(c: Ctx, name: string): Promise<string> {
  const res = await c.owner.post('/lists/categories', { name });
  expect(res.statusCode).toBe(201);
  return json(res).id as string;
}

async function listNames(c: Ctx, kind: 'categories' | 'units' | 'reasons'): Promise<string[]> {
  const body = json(await c.owner.get('/lists'));
  return body[kind].map((e: { name: string }) => e.name);
}

describe('GET /lists', () => {
  it('lists every category, unit and reason with the number of products that use each, to any signed-in member', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    await c.owner.post('/products', productBody({ name: 'Chips', categoryId: snacks, unitId: c.units.pcs }), at(c.branchId));

    const res = await c.helper.get('/lists');

    expect(res.statusCode).toBe(200);
    const body = json(res);
    expect(body.categories).toEqual([{ id: snacks, name: 'Snacks', productCount: 1 }]);
    const pcs = body.units.find((u: { name: string }) => u.name === 'pcs');
    expect(pcs).toMatchObject({ allowsDecimals: false, productCount: 1 });
    expect(body.units.find((u: { name: string }) => u.name === 'kg')).toMatchObject({ allowsDecimals: true, productCount: 0 });
    expect(body.reasons.map((r: { name: string }) => r.name)).toEqual([
      'Damaged', 'Expired', 'Lost or stolen', 'Used in the shop', 'Given away', 'Correction',
    ]);
  });
});

describe('list names', () => {
  it('refuses a name already in the list, ignoring case, on create and on rename', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    await addCategory(c, 'Dairy');

    const created = await c.owner.post('/lists/categories', { name: 'snacks' });
    const renamed = await c.owner.patch(`/lists/categories/${snacks}`, { name: ' DAIRY ' });

    for (const res of [created, renamed]) {
      expect(res.statusCode).toBe(409);
      expect(json(res).error.code).toBe('LIST_NAME_TAKEN');
    }
    expect(await listNames(c, 'categories')).toEqual(['Snacks', 'Dairy']);
  });

  it('turns a duplicate that another transaction commits first into LIST_NAME_TAKEN, on create and on rename', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    const blocker = await holdTransaction([
      ["insert into category (shop_id, name, sort_order) values ($1, 'Clash', 99)", [c.shopId]],
      ["insert into unit (shop_id, name, allows_decimals, sort_order) values ($1, 'Clash', false, 99)", [c.shopId]],
    ]);

    const created = c.owner.post('/lists/units', { name: 'clash', allowsDecimals: false });
    const renamed = c.owner.patch(`/lists/categories/${snacks}`, { name: 'clash' });
    await untilBlocked(2);
    await blocker.commit();

    for (const res of [await created, await renamed]) {
      expect(res.statusCode).toBe(409);
      expect(json(res).error.code).toBe('LIST_NAME_TAKEN');
    }
  });
});

describe('deleting or changing an entry in use', () => {
  it('does not delete a category in use, and the message gives the number of products', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    for (const name of ['Chips', 'Crisps']) {
      await c.owner.post('/products', productBody({ name, categoryId: snacks, unitId: c.units.pcs }), at(c.branchId));
    }

    const res = await c.owner.del(`/lists/categories/${snacks}`);

    expect(res.statusCode).toBe(409);
    expect(json(res).error).toEqual({ code: 'IN_USE', message: '2 products use this category. Change those products first, then try again.' });
    expect(await listNames(c, 'categories')).toEqual(['Snacks']);
  });

  it('counts a product once when one unit is both its unit and its piece unit', async () => {
    const c = await setup();
    const { pack } = c.units;
    await c.owner.post('/products', productBody({ name: 'Box', unitId: pack, pieceUnitId: pack, packSize: '2' }), at(c.branchId));

    const body = json(await c.owner.get('/lists'));
    const deleted = await c.owner.del(`/lists/units/${pack}`);

    expect(body.units.find((u: { name: string }) => u.name === 'pack').productCount).toBe(1);
    expect(deleted.statusCode).toBe(409);
    expect(json(deleted).error.message).toBe('1 product uses this unit. Change it first, then try again.');
  });

  it('counts a unit used only as a piece unit', async () => {
    const c = await setup();
    const { pcs, m } = c.units;
    await c.owner.post('/products', productBody({ name: 'Bolt', unitId: pcs, pieceUnitId: m, packSize: '2.5' }), at(c.branchId));

    const body = json(await c.owner.get('/lists'));
    const deleted = await c.owner.del(`/lists/units/${m}`);

    expect(body.units.find((u: { name: string }) => u.name === 'm').productCount).toBe(1);
    expect(json(deleted).error.message).toBe('1 product uses this unit. Change it first, then try again.');
  });

  it('counts archived products as no use, so their category can be deleted', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    const created = await c.owner.post('/products', productBody({ name: 'Old tea', categoryId: snacks, unitId: c.units.pcs }), at(c.branchId));
    // Archiving clears the category and unit, as the product route does when a product keeps its history.
    await asSuperuser('update product set archived_at = now(), category_id = null, unit_id = null where id = $1', [json(created).id]);

    const res = await c.owner.del(`/lists/categories/${snacks}`);

    expect(res.statusCode).toBe(204);
    expect(await listNames(c, 'categories')).toEqual([]);
  });

  it('does not delete a unit that is used as a unit or as a piece unit', async () => {
    const c = await setup();
    const { pcs, pack, m } = c.units;
    await c.owner.post('/products', productBody({ name: 'Bolt', unitId: pcs, pieceUnitId: m, packSize: '2.5' }), at(c.branchId));
    await c.owner.post('/products', productBody({ name: 'Box', unitId: pack }), at(c.branchId));

    const asPiece = await c.owner.del(`/lists/units/${m}`);
    const asUnit = await c.owner.del(`/lists/units/${pack}`);

    expect(asPiece.statusCode).toBe(409);
    expect(json(asPiece).error.message).toBe('1 product uses this unit. Change it first, then try again.');
    expect(asUnit.statusCode).toBe(409);
    expect(json(asUnit).error.code).toBe('IN_USE');
  });

  it('refuses to change allowsDecimals while the unit is used as a unit or as a piece unit, and allows a rename', async () => {
    const c = await setup();
    const { pcs, m } = c.units;
    await c.owner.post('/products', productBody({ name: 'Bolt', unitId: pcs, pieceUnitId: m, packSize: '2.5' }), at(c.branchId));

    const flipped = await c.owner.patch(`/lists/units/${m}`, { name: 'm', allowsDecimals: false });
    const renamed = await c.owner.patch(`/lists/units/${m}`, { name: 'metre', allowsDecimals: true });

    expect(flipped.statusCode).toBe(409);
    expect(json(flipped).error.code).toBe('IN_USE');
    expect(renamed.statusCode).toBe(204);
  });

  it('deletes an unused unit while others remain', async () => {
    const c = await setup();

    const res = await c.owner.del(`/lists/units/${c.units.box}`);

    expect(res.statusCode).toBe(204);
    expect(await listNames(c, 'units')).not.toContain('box');
  });

  it('refuses to delete the last unit', async () => {
    const c = await setup();
    await asSuperuser("delete from unit where shop_id = $1 and name <> 'pcs'", [c.shopId]);

    const res = await c.owner.del(`/lists/units/${c.units.pcs}`);

    expect(res.statusCode).toBe(400);
    expect(json(res).error.code).toBe('VALIDATION');
    expect(await listNames(c, 'units')).toEqual(['pcs']);
  });

  it('deletes a stock reason in use, and its history keeps the wording', async () => {
    const c = await setup();
    const [{ id: reason }] = await asSuperuser("select id from stock_reason where shop_id = $1 and name = 'Damaged'", [c.shopId]);
    const [{ id: product }] = await asSuperuser(
      "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, 'Tea', $2, 0, false) returning id",
      [c.shopId, c.units.pcs],
    );
    const [{ id: variant }] = await asSuperuser(
      'insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 1, 1) returning id',
      [c.shopId, product],
    );
    await asSuperuser(
      "insert into stock_movement (shop_id, branch_id, variant_id, type, qty, reason, is_loss, actor_name) values ($1, $2, $3, 'out', 1, 'Damaged', true, 'Owner')",
      [c.shopId, c.branchId, variant],
    );

    const res = await c.owner.del(`/lists/reasons/${reason}`);

    expect(res.statusCode).toBe(204);
    const history = await asSuperuser('select reason from stock_movement where shop_id = $1', [c.shopId]);
    expect(history).toEqual([{ reason: 'Damaged' }]);
  });

  it('lets two deletes of the last two units meet: one goes, the other is refused as the last unit', async () => {
    const c = await setup();
    await asSuperuser("delete from unit where shop_id = $1 and name not in ('pcs', 'm')", [c.shopId]);
    // The blocker holds m as a product save would. Each delete locks every unit, so both queue behind it; whichever goes second is refused.
    const blocker = await holdTransaction([['select id from unit where id = $1 for share', [c.units.m]]]);
    const first = c.owner.del(`/lists/units/${c.units.pcs}`);
    await untilBlocked(1);
    const second = c.owner.del(`/lists/units/${c.units.m}`);
    await untilBlocked(2);
    await blocker.commit();

    const statuses = [(await first).statusCode, (await second).statusCode].sort();
    expect(statuses).toEqual([204, 400]);
    expect(await listNames(c, 'units')).toHaveLength(1);
  });

  it('makes a unit change wait for a product save in progress, then refuses it as in use', async () => {
    const c = await setup();
    const { pcs, m } = c.units;
    // Save first: the product save holds a share lock on m while it waits behind the blocker's name, then the unit change waits on it.
    const blocker = await holdTransaction([
      ["insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, 'Clash', $2, 0, false)", [c.shopId, pcs]],
    ]);
    const save = c.owner.post('/products', productBody({ name: 'Clash', unitId: pcs, pieceUnitId: m, packSize: '2.5' }), at(c.branchId));
    await untilBlocked(1);
    const change = c.owner.patch(`/lists/units/${m}`, { name: 'm', allowsDecimals: false });
    await untilBlocked(2);
    await blocker.rollback();

    expect((await save).statusCode).toBe(201);
    const changed = await change;
    expect(changed.statusCode).toBe(409);
    expect(json(changed).error.code).toBe('IN_USE');
    expect(await asSuperuser('select allows_decimals from unit where id = $1', [m])).toEqual([{ allows_decimals: true }]);
  });

  it('makes a product save see a unit change that commits first, and refuse the pack as a whole number', async () => {
    const c = await setup();
    const { pcs, m } = c.units;
    // Change first: the unit change holds m's row while it waits on the blocker's name, and the save waits on its share lock.
    const blocker = await holdTransaction([
      ["insert into unit (shop_id, name, allows_decimals, sort_order) values ($1, 'Metre', true, 99)", [c.shopId]],
    ]);
    const change = c.owner.patch(`/lists/units/${m}`, { name: 'Metre', allowsDecimals: false });
    await untilBlocked(1);
    const save = c.owner.post('/products', productBody({ name: 'Bolt', unitId: pcs, pieceUnitId: m, packSize: '2.5' }), at(c.branchId));
    await untilBlocked(2);
    await blocker.rollback();

    expect((await change).statusCode).toBe(204);
    const saved = await save;
    expect(saved.statusCode).toBe(400);
    expect(json(saved).error).toEqual({ code: 'VALIDATION', message: 'The pack size must be a whole number of Metre.' });
  });

  it('turns a unit deleted by another transaction into the normal "Choose a piece unit" message, not a failure', async () => {
    const c = await setup();
    const { pcs, m } = c.units;
    const blocker = await holdTransaction([["delete from unit where id = $1", [m]]]);
    const save = c.owner.post('/products', productBody({ name: 'Bolt', unitId: pcs, pieceUnitId: m, packSize: '2.5' }), at(c.branchId));
    await untilBlocked(1);
    await blocker.commit();

    const saved = await save;
    expect(saved.statusCode).toBe(400);
    expect(json(saved).error).toEqual({ code: 'VALIDATION', message: 'Choose a piece unit from the list. It may have been removed.' });
  });

  it('makes a category delete wait for a product save in progress, then refuses it as in use', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    const blocker = await holdTransaction([
      ["insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, 'Clash', $2, 0, false)", [c.shopId, c.units.pcs]],
    ]);
    const save = c.owner.post('/products', productBody({ name: 'Clash', categoryId: snacks, unitId: c.units.pcs }), at(c.branchId));
    await untilBlocked(1);
    const del = c.owner.del(`/lists/categories/${snacks}`);
    await untilBlocked(2);
    await blocker.rollback();

    expect((await save).statusCode).toBe(201);
    const deleted = await del;
    expect(deleted.statusCode).toBe(409);
    expect(json(deleted).error).toEqual({ code: 'IN_USE', message: '1 product uses this category. Change it first, then try again.' });
  });

  it('turns a category deleted by another transaction into the normal "Choose a category" message', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    const blocker = await holdTransaction([["delete from category where id = $1", [snacks]]]);
    const save = c.owner.post('/products', productBody({ name: 'Crisps', categoryId: snacks, unitId: c.units.pcs }), at(c.branchId));
    await untilBlocked(1);
    await blocker.commit();

    const saved = await save;
    expect(saved.statusCode).toBe(400);
    expect(json(saved).error).toEqual({ code: 'VALIDATION', message: 'Choose a category from the list. It may have been removed.' });
  });
});

describe('order', () => {
  it('puts a new entry last, and a reorder takes exactly the shop\'s ids', async () => {
    const c = await setup();
    const [a, b] = [await addCategory(c, 'A'), await addCategory(c, 'B')];
    const d = await addCategory(c, 'D');
    expect(await listNames(c, 'categories')).toEqual(['A', 'B', 'D']);

    const reorder = await c.owner.put('/lists/categories/order', { ids: [d, a, b] });

    expect(reorder.statusCode).toBe(204);
    expect(await listNames(c, 'categories')).toEqual(['D', 'A', 'B']);
  });

  it('stores the position as the next number after the last, so a new entry is last in the stored order too', async () => {
    const c = await setup();
    await addCategory(c, 'A');
    await addCategory(c, 'B');
    await addCategory(c, 'D');

    expect(await asSuperuser('select name, sort_order from category where shop_id = $1 order by sort_order', [c.shopId])).toEqual([
      { name: 'A', sort_order: 1 },
      { name: 'B', sort_order: 2 },
      { name: 'D', sort_order: 3 },
    ]);
  });

  it('refuses an order with a missing, extra or repeated id, and NOT_FOUND for an unknown id or another shop\'s', async () => {
    const c = await setup();
    const [a, b] = [await addCategory(c, 'A'), await addCategory(c, 'B')];
    const other = await seedShop('lists-b');
    const [{ id: foreign }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [other.shopId]);

    const missing = await c.owner.put('/lists/categories/order', { ids: [a] });
    const repeated = await c.owner.put('/lists/categories/order', { ids: [a, a, b] });
    const unknown = await c.owner.put('/lists/categories/order', { ids: [a, b, randomUUID()] });
    const elsewhere = await c.owner.put('/lists/units/order', { ids: [...Object.values(c.units), foreign] });

    expect(missing.statusCode).toBe(400);
    expect(repeated.statusCode).toBe(400);
    expect(unknown.statusCode).toBe(404);
    expect(json(unknown).error.code).toBe('NOT_FOUND');
    expect(elsewhere.statusCode).toBe(404);
    expect(await listNames(c, 'categories')).toEqual(['A', 'B']);
  });

  it('writes and logs nothing for an order that changes nothing, and logs a real reorder', async () => {
    const c = await setup();
    const [a, b] = [await addCategory(c, 'A'), await addCategory(c, 'B')];

    expect((await c.owner.put('/lists/categories/order', { ids: [a, b] })).statusCode).toBe(204);
    expect((await c.owner.put('/lists/categories/order', { ids: [b, a] })).statusCode).toBe(204);
    expect((await c.owner.put('/lists/categories/order', { ids: [a, b] })).statusCode).toBe(204);

    expect(await activity(c.shopId)).toEqual([
      'Added category A.',
      'Added category B.',
      'Changed the order of the categories.',
      'Changed the order of the categories.',
    ]);
  });
});

describe('writes', () => {
  it('logs each real change and nothing for a repeat', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    await c.owner.patch(`/lists/categories/${snacks}`, { name: 'Snacks' });
    await c.owner.patch(`/lists/categories/${snacks}`, { name: 'Treats' });
    await c.owner.del(`/lists/categories/${snacks}`);

    expect(await activity(c.shopId)).toEqual(['Added category Snacks.', 'Renamed category Snacks to Treats.', 'Removed category Treats.']);
  });

  it('changes or removes only the entry its id names, when the shop has several', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');
    const dairy = await addCategory(c, 'Dairy');

    expect((await c.owner.patch(`/lists/categories/${dairy}`, { name: 'Milk' })).statusCode).toBe(204);
    expect((await c.owner.del(`/lists/categories/${snacks}`)).statusCode).toBe(204);

    expect(await listNames(c, 'categories')).toEqual(['Milk']);
  });

  it('gives each new unit and reason its list position and flags, and logs them', async () => {
    const c = await setup();
    const created = await c.owner.post('/lists/units', { name: 'dozen', allowsDecimals: false });
    const reason = await c.owner.post('/lists/reasons', { name: 'Broke in the rain', isLoss: true });

    expect(created.statusCode).toBe(201);
    expect(reason.statusCode).toBe(201);
    const body = json(await c.owner.get('/lists'));
    expect(body.units.at(-1)).toMatchObject({ name: 'dozen', allowsDecimals: false, productCount: 0 });
    expect(body.reasons.at(-1)).toEqual({ id: json(reason).id, name: 'Broke in the rain', isLoss: true, isUse: false });
    expect(await activity(c.shopId)).toEqual(['Added unit dozen.', 'Added reason Broke in the rain.']);
  });

  it('answers a missing body, a missing or wrong-typed flag and an extra field in plain words, with VALIDATION', async () => {
    const c = await setup();

    const none = await c.owner.post('/lists/categories');
    const missingFlag = await c.owner.post('/lists/units', { name: 'dozen' });
    const extra = await c.owner.post('/lists/categories', { name: 'Snacks', isLoss: true });
    const wrongType = await c.owner.post('/lists/units', { name: 'dozen', allowsDecimals: 'yes' });

    expect(none.statusCode).toBe(400);
    expect(json(none).error).toEqual({ code: 'VALIDATION', message: 'This is required.' });
    expect(json(missingFlag).error).toEqual({ code: 'VALIDATION', message: 'allowsDecimals: This is required.' });
    expect(json(extra).error).toEqual({ code: 'VALIDATION', message: "This request has a field we don't recognise." });
    expect(json(wrongType).error).toEqual({ code: 'VALIDATION', message: 'allowsDecimals: This value is not valid.' });
  });

  it('refuses a body with an empty name or a field the list does not take, with VALIDATION', async () => {
    const c = await setup();

    const empty = await c.owner.post('/lists/categories', { name: '   ' });
    const extra = await c.owner.post('/lists/categories', { name: 'Snacks', isLoss: true });
    const missingFlag = await c.owner.post('/lists/units', { name: 'dozen' });

    for (const res of [empty, extra, missingFlag]) {
      expect(res.statusCode).toBe(400);
      expect(json(res).error.code).toBe('VALIDATION');
    }
    expect(await activity(c.shopId)).toEqual([]);
  });

  it('refuses an unknown list kind with VALIDATION', async () => {
    const c = await setup();
    expect((await c.owner.post('/lists/sales', { name: 'Bills' })).statusCode).toBe(400);
  });

  it('refuses a member without store.lists with FORBIDDEN on every write, and writes nothing', async () => {
    const c = await setup();
    const snacks = await addCategory(c, 'Snacks');

    const results = [
      await c.clerk.post('/lists/categories', { name: 'Dairy' }),
      await c.clerk.patch(`/lists/categories/${snacks}`, { name: 'Treats' }),
      await c.clerk.put('/lists/categories/order', { ids: [snacks] }),
      await c.clerk.del(`/lists/categories/${snacks}`),
      await c.helper.post('/lists/categories', { name: 'Dairy' }),
    ];

    for (const res of results) {
      expect(res.statusCode).toBe(403);
      expect(json(res).error.code).toBe('FORBIDDEN');
    }
    expect(await listNames(c, 'categories')).toEqual(['Snacks']);
  });

  it('lets a manager with store.lists write, as the owner does', async () => {
    const c = await setup();
    expect((await c.manager.post('/lists/categories', { name: 'Dairy' })).statusCode).toBe(201);
  });
});
