import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop, type Tx } from '../src/db/client.ts';
import { formatQty, parseQty } from '../src/shared/decimal.ts';
import { createProduct } from '../src/routes/products.ts';
import { productFields } from '../src/shared/product-schemas.ts';
import { addStock, lockForStock, removeStock, type LockedVariant, type StockTarget } from '../src/stock.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, sleep, type Client, type Reply } from './helpers.ts';

type Body = Record<string, any>;
type Json = Record<string, any>;

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(resetDb);

// The shop used by most tests: an owner, branch 'Main' (ctx.main) and branch 'Second' (ctx.second), and its unit ids by name.
type Ctx = { slug: string; shopId: string; main: string; second: string; ownerId: string; units: Record<string, string>; owner: Client };
let ctx: Ctx;

async function setup(slug = 'products-a'): Promise<Ctx> {
  const seeded = await seedShop(slug);
  const [{ id: second }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [
    seeded.shopId,
  ]);
  const rows = await asSuperuser('select id, name from unit where shop_id = $1', [seeded.shopId]);
  return {
    slug,
    shopId: seeded.shopId,
    main: seeded.branchId,
    second: second as string,
    ownerId: seeded.ownerId,
    units: Object.fromEntries(rows.map((r) => [r.name as string, r.id as string])),
    owner: await loginAs(app, slug, 'owner'),
  };
}

const at = (branch: string) => ({ 'x-branch-id': branch });

// A create body without the request key, so the same base serves edits too. Starter 'any' units: pcs, box, pack, kg, m.
function base(over: Body = {}): Body {
  return {
    name: 'Rice',
    categoryId: null,
    unitId: ctx.units.pcs,
    hsn: '',
    gstRate: '5',
    tracksExpiry: false,
    lowStockLevel: null,
    packSize: null,
    pieceUnitId: null,
    optionNames: [],
    details: [],
    variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '' }],
    ...over,
  };
}
const createBody = (over: Body = {}): Body => ({ ...base(over), requestKey: randomUUID() });

// The form's view of a product: what the server returned, ready to send back with changes.
function formOf(d: Json, over: Body = {}): Body {
  return {
    name: d.name,
    categoryId: d.categoryId,
    unitId: d.unitId,
    hsn: d.hsn,
    gstRate: d.gstRate,
    tracksExpiry: d.tracksExpiry,
    lowStockLevel: d.lowStockLevel,
    packSize: d.packSize,
    pieceUnitId: d.pieceUnitId,
    optionNames: d.optionNames,
    details: d.details,
    variants: d.variants.map((v: Json) => ({
      id: v.id,
      optionValues: v.optionValues,
      price: v.price,
      piecePrice: v.piecePrice,
      barcode: v.barcode,
      ...('costPrice' in v ? { costPrice: v.costPrice } : {}),
    })),
    version: d.version,
    ...over,
  };
}

async function create(c: Client, over: Body = {}, branch = ctx.main): Promise<Reply> {
  return c.post('/products', createBody(over), at(branch));
}
async function createdId(c: Client, over: Body = {}, branch = ctx.main): Promise<string> {
  const r = await create(c, over, branch);
  expect(r.statusCode, r.body).toBe(201);
  return JSON.parse(r.body).id as string;
}
async function detail(c: Client, id: string, branch = ctx.main): Promise<Json> {
  const r = await c.get(`/products/${id}`, at(branch));
  expect(r.statusCode, r.body).toBe(200);
  return JSON.parse(r.body);
}
async function edit(c: Client, id: string, body: Body, branch = ctx.main): Promise<Reply> {
  return c.put(`/products/${id}`, body, at(branch));
}
async function remove(c: Client, id: string, branch = ctx.main): Promise<Reply> {
  return c.del(`/products/${id}`, at(branch));
}
const errorOf = (r: Reply) => JSON.parse(r.body).error as { code: string; message: string };

// Reads past row-level security, as the superuser. Quantities come back normalised ('5', '2.5').
async function onHand(variantId: string, branch: string): Promise<{ packs: string; loose: string }> {
  const [r] = await asSuperuser(
    'select coalesce(sum(qty), 0)::text as packs, coalesce(sum(loose_qty), 0)::text as loose from stock_batch where variant_id = $1 and branch_id = $2',
    [variantId, branch],
  );
  return { packs: formatQty(parseQty(r!.packs as string)), loose: formatQty(parseQty(r!.loose as string)) };
}
async function variantRows(productId: string) {
  return asSuperuser(
    'select id, option_values, price::text as price, cost_price::text as cost, piece_price::text as piece, barcode, sort_order, archived_at from variant where product_id = $1 order by sort_order, id',
    [productId],
  );
}
async function productRow(id: string) {
  const [row] = await asSuperuser('select * from product where id = $1', [id]);
  return row;
}
// Makes a product's stock zero without a movement, so it has history but nothing on hand.
async function clearStock(variantId: string): Promise<void> {
  await asSuperuser('delete from stock_batch where variant_id = $1', [variantId]);
}
async function activityNotes(): Promise<string[]> {
  const rows = await asSuperuser('select notes from activity_log where shop_id = $1 order by created_at, id', [ctx.shopId]);
  return rows.map((r) => r.notes as string);
}

// Fails unless a query is waiting on a lock, so a passing wait test cannot be a request that was just slow.
async function waitForLockWait(count: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [row] = await asSuperuser(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if ((row!.n as number) >= count) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${count} requests waited on a lock`);
}

const TARGET = (): StockTarget => ({ shopId: ctx.shopId, branchId: ctx.main, actor: { id: ctx.ownerId, name: 'Owner' } });

describe('creating products', () => {
  it('creates a plain product with one variant and opening stock in the active branch only', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '', openingQty: '5' }] });
    const [v] = await variantRows(id);
    expect(await onHand(v!.id as string, ctx.main)).toEqual({ packs: '5', loose: '0' });
    expect(await onHand(v!.id as string, ctx.second)).toEqual({ packs: '0', loose: '0' });
    // Read in the other branch, the same product shows nothing there.
    expect((await detail(ctx.owner, id, ctx.second)).variants[0].stock).toEqual({ packs: '0', loose: '0' });
  });

  it('creates 6 variants from sizes and colours, each with its own price, cost, barcode and stock', async () => {
    ctx = await setup();
    const sizes = ['S', 'M', 'L'];
    const colours = ['Red', 'Blue'];
    const variants = sizes.flatMap((s) => colours.map((c) => [s, c])).map(([s, c], i) => ({
      optionValues: [s, c],
      price: `${100 + i}`,
      costPrice: `${50 + i}`,
      piecePrice: null,
      barcode: `BC${i}`,
      openingQty: `${i + 1}`,
    }));
    const id = await createdId(ctx.owner, { optionNames: ['Size', 'Colour'], variants });
    const rows = await variantRows(id);
    expect(rows).toHaveLength(6);
    for (const [i, row] of rows.entries()) {
      expect(row.price).toBe(`${100 + i}.00`);
      expect(row.cost).toBe(`${50 + i}.00`);
      expect(row.barcode).toBe(`BC${i}`);
      expect(await onHand(row.id as string, ctx.main)).toEqual({ packs: `${i + 1}`, loose: '0' });
    }
  });

  it('keeps leading zeros in a barcode', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '000123' }] });
    const [v] = await variantRows(id);
    expect(v!.barcode).toBe('000123');
    expect((await detail(ctx.owner, id)).variants[0].barcode).toBe('000123');
  });

  it("refuses a duplicate name, ignoring case and spaces, but not an archived product's name", async () => {
    ctx = await setup();
    await createdId(ctx.owner, { name: 'Rice' });
    const dup = await create(ctx.owner, { name: '  rice ' });
    expect(dup.statusCode).toBe(409);
    expect(errorOf(dup).code).toBe('PRODUCT_NAME_TAKEN');

    const tea = await createdId(ctx.owner, { name: 'Tea', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    const [v] = await variantRows(tea);
    await clearStock(v!.id as string);
    expect((await remove(ctx.owner, tea)).statusCode).toBe(204);
    expect((await create(ctx.owner, { name: 'TEA' })).statusCode).toBe(201);
  });

  it('refuses a barcode another live variant has, or the same one twice in the request', async () => {
    ctx = await setup();
    await createdId(ctx.owner, { name: 'A', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '111' }] });
    const taken = await create(ctx.owner, { name: 'B', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '111' }] });
    expect(taken.statusCode).toBe(409);
    expect(errorOf(taken).code).toBe('BARCODE_TAKEN');

    const twice = await create(ctx.owner, {
      name: 'C',
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '222' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '222' },
      ],
    });
    expect(twice.statusCode).toBe(400);
    expect(errorOf(twice).code).toBe('VALIDATION');
  });

  it('refuses a variant id in a create body', async () => {
    ctx = await setup();
    const r = await create(ctx.owner, { variants: [{ id: randomUUID(), optionValues: [], price: '10', piecePrice: null, barcode: '' }] });
    expect(r.statusCode).toBe(400);
    expect(errorOf(r).code).toBe('VALIDATION');
  });

  it('accepts a fractional pack size only when the piece unit allows decimals', async () => {
    ctx = await setup();
    const withPcs = (name: string, packSize: string, pieceUnitId: string) =>
      create(ctx.owner, { name, unitId: ctx.units.box, packSize, pieceUnitId, variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '' }] });

    const refused = await withPcs('Half pack', '2.5', ctx.units.pcs!);
    expect(refused.statusCode).toBe(400);
    expect(errorOf(refused).code).toBe('VALIDATION');
    expect(errorOf(refused).message).toMatch(/pack size/i);

    expect((await withPcs('Kg pack', '2.5', ctx.units.kg!)).statusCode).toBe(201);
    // Opening stock has no choice between packs and pieces, so the message must not speak of one.
    const split = await create(ctx.owner, {
      name: 'Split pack', unitId: ctx.units.kg, packSize: '12', pieceUnitId: ctx.units.pcs,
      variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '1.5' }],
    });
    expect(errorOf(split).message).toBe('Opening stock must be a whole number of packs. Add loose pcs afterwards with Stock in.');
    expect((await withPcs('Whole pack', '100', ctx.units.pcs!)).statusCode).toBe(201);
  });

  it('creates once when the same request key is sent twice', async () => {
    ctx = await setup();
    const body = createBody({ name: 'Twice' });
    const first = await ctx.owner.post('/products', body, at(ctx.main));
    const again = await ctx.owner.post('/products', body, at(ctx.main));
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(201);
    expect(JSON.parse(again.body).id).toBe(JSON.parse(first.body).id);
    const [{ n }] = await asSuperuser('select count(*)::int as n from product where shop_id = $1', [ctx.shopId]);
    expect(n).toBe(1);
  });

  it('opening stock lands in the header branch, and a read in that branch shows it', async () => {
    ctx = await setup();
    const id = await createdId(
      ctx.owner,
      { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '4' }] },
      ctx.second,
    );
    const [v] = await variantRows(id);
    expect(await onHand(v!.id as string, ctx.second)).toEqual({ packs: '4', loose: '0' });
    expect(await onHand(v!.id as string, ctx.main)).toEqual({ packs: '0', loose: '0' });
    const inSecond = await detail(ctx.owner, id, ctx.second);
    expect(inSecond.variants[0].stock).toEqual({ packs: '4', loose: '0' });
    expect(inSecond.variants[0].status).toBe('low');
    const inMain = await detail(ctx.owner, id, ctx.main);
    expect(inMain.variants[0].stock).toEqual({ packs: '0', loose: '0' });
    expect(inMain.variants[0].status).toBe('out');
  });

  it('needs stock.in for opening stock, and an open branch for it unless the person is the Owner', async () => {
    ctx = await setup();
    await seedStaff(ctx.shopId, { userId: 'clerk', perms: ['items.create', 'items.edit', 'stock.view'], branchIds: [ctx.main] });
    const clerk = await loginAs(app, ctx.slug, 'clerk');
    const opening = { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] };
    expect(errorOf(await create(clerk, opening)).code).toBe('FORBIDDEN');
    expect((await create(clerk, { name: 'No stock' })).statusCode).toBe(201);

    await asSuperuser('update branch set is_open = false where id = $1', [ctx.main]);
    expect((await create(clerk, { name: 'Closed, no stock' })).statusCode).toBe(201);
    await seedStaff(ctx.shopId, { userId: 'stocker', perms: ['items.create', 'stock.in', 'stock.view'], branchIds: [ctx.main] });
    const stocker = await loginAs(app, ctx.slug, 'stocker');
    expect(errorOf(await create(stocker, { name: 'Closed', ...opening })).code).toBe('BRANCH_CLOSED');
    expect((await create(ctx.owner, { name: 'Owner, closed', ...opening })).statusCode).toBe(201);
  });

  it('refuses an opening quantity on an edit with VALIDATION', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner);
    const d = await detail(ctx.owner, id);
    const r = await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] }));
    expect(r.statusCode).toBe(400);
    expect(errorOf(r).code).toBe('VALIDATION');
  });

  it('refuses a category or unit of another shop', async () => {
    ctx = await setup();
    const other = await setup('products-b');
    const [{ id: otherCategory }] = await asSuperuser(
      "insert into category (shop_id, name, sort_order) values ($1, 'Snacks', 1) returning id",
      [other.shopId],
    );
    const foreignUnit = await create(ctx.owner, { unitId: other.units.pcs });
    expect(foreignUnit.statusCode).toBe(400);
    expect(errorOf(foreignUnit).code).toBe('VALIDATION');
    const foreignCategory = await create(ctx.owner, { categoryId: otherCategory });
    expect(foreignCategory.statusCode).toBe(400);
    expect(errorOf(foreignCategory).code).toBe('VALIDATION');
  });
});

describe('editing products', () => {
  it('refuses a barcode another live variant has when saving an edit', async () => {
    ctx = await setup();
    await createdId(ctx.owner, { name: 'A', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '111' }] });
    const id = await createdId(ctx.owner, { name: 'B', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '' }] });
    const d = await detail(ctx.owner, id);
    const r = await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: [], price: '10', piecePrice: null, barcode: '111' }] }));
    expect(errorOf(r).code).toBe('BARCODE_TAKEN');
  });

  it('names the barcode that belongs to another product, on a create and on an edit', async () => {
    ctx = await setup();
    const one = (barcode: string, over: Body = {}) => ({ optionValues: [], price: '10', piecePrice: null, barcode, ...over });
    await createdId(ctx.owner, { name: 'A', variants: [one('8901234567890')] });
    const message = 'The barcode 8901234567890 belongs to another product. Check it, or remove it from that product first.';
    const made = await create(ctx.owner, {
      name: 'B',
      optionNames: ['Size'],
      variants: [one('222', { optionValues: ['S'] }), one('8901234567890', { optionValues: ['M'] })],
    });
    expect(made.statusCode).toBe(409);
    expect(errorOf(made)).toMatchObject({ code: 'BARCODE_TAKEN', message });

    const id = await createdId(ctx.owner, { name: 'C', variants: [one('333')] });
    const d = await detail(ctx.owner, id);
    const r = await edit(ctx.owner, id, formOf(d, { variants: [one('8901234567890', { id: d.variants[0].id })] }));
    expect(errorOf(r)).toMatchObject({ code: 'BARCODE_TAKEN', message });
    expect((await detail(ctx.owner, id)).variants[0].barcode).toBe('333');
  });

  it("takes a deleted product's barcode again, though its history keeps the old row", async () => {
    ctx = await setup();
    const one = { optionValues: [], price: '10', piecePrice: null, barcode: '555' };
    const old = await createdId(ctx.owner, { name: 'Old', variants: [{ ...one, openingQty: '2' }] });
    const [v] = await variantRows(old);
    await clearStock(v!.id as string);
    expect((await remove(ctx.owner, old)).statusCode).toBe(204);
    expect((await create(ctx.owner, { name: 'New', variants: [one] })).statusCode).toBe(201);
  });

  it('answers a repeated create with the first answer, not with its own barcode as taken', async () => {
    ctx = await setup();
    const body = createBody({ variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '444' }] });
    const first = await ctx.owner.post('/products', body, at(ctx.main));
    const again = await ctx.owner.post('/products', body, at(ctx.main));
    expect(again.statusCode, again.body).toBe(201);
    expect(JSON.parse(again.body)).toEqual(JSON.parse(first.body));
  });

  it('refuses a name another live product has when renaming', async () => {
    ctx = await setup();
    await createdId(ctx.owner, { name: 'Rice' });
    const id = await createdId(ctx.owner, { name: 'Dal' });
    const d = await detail(ctx.owner, id);
    expect(errorOf(await edit(ctx.owner, id, formOf(d, { name: 'rice' }))).code).toBe('PRODUCT_NAME_TAKEN');
  });

  it('swaps two variants’ barcodes in one save', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: 'AAA' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: 'BBB' },
      ],
    });
    const d = await detail(ctx.owner, id);
    const [s, m] = d.variants;
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, {
        variants: [
          { id: s.id, optionValues: ['S'], price: '10', piecePrice: null, barcode: 'BBB' },
          { id: m.id, optionValues: ['M'], price: '10', piecePrice: null, barcode: 'AAA' },
        ],
      }),
    );
    expect(r.statusCode, r.body).toBe(204);
    const rows = await variantRows(id);
    expect(rows.map((x) => x.barcode)).toEqual(['BBB', 'AAA']);
  });

  it('refuses a stale version with PRODUCT_CHANGED', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner);
    const d = await detail(ctx.owner, id);
    expect((await edit(ctx.owner, id, formOf(d, { name: 'First' }))).statusCode).toBe(204);
    const stale = await edit(ctx.owner, id, formOf(d, { name: 'Second' }));
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).code).toBe('PRODUCT_CHANGED');
    expect((await productRow(id))!.name).toBe('First');
  });

  it('gives present stock and barcode to the first combination when options are turned on', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: 'SOLO', openingQty: '3' }] });
    const d = await detail(ctx.owner, id);
    const old = d.variants[0].id as string;
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, {
        optionNames: ['Size'],
        variants: [
          { id: old, optionValues: ['S'], price: '10', piecePrice: null, barcode: 'SOLO' },
          { optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
        ],
      }),
    );
    expect(r.statusCode, r.body).toBe(204);
    const rows = await variantRows(id);
    expect(rows[0]!.id).toBe(old);
    expect(rows[0]!.barcode).toBe('SOLO');
    expect(await onHand(old, ctx.main)).toEqual({ packs: '3', loose: '0' });
    expect(await onHand(rows[1]!.id as string, ctx.main)).toEqual({ packs: '0', loose: '0' });
    expect(rows[1]!.barcode).toBeNull();
  });

  it('adds and renames values without touching stock', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '', openingQty: '4' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
      ],
    });
    const d = await detail(ctx.owner, id);
    const [s, m] = d.variants;
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, {
        variants: [
          { id: s.id, optionValues: ['Small'], price: '10', piecePrice: null, barcode: '' },
          { id: m.id, optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
          { optionValues: ['L'], price: '12', piecePrice: null, barcode: '' },
        ],
      }),
    );
    expect(r.statusCode, r.body).toBe(204);
    const rows = await variantRows(id);
    expect(rows.map((x) => x.option_values)).toEqual([['Small'], ['M'], ['L']]);
    expect(await onHand(s.id as string, ctx.main)).toEqual({ packs: '4', loose: '0' });
  });

  it('refuses to remove a variant with stock, naming only branches the person may see, else "another branch"', async () => {
    ctx = await setup();
    await seedStaff(ctx.shopId, { userId: 'manager', perms: ['items.edit', 'stock.view'], branchIds: [ctx.main] });
    const manager = await loginAs(app, ctx.slug, 'manager');
    const id = await createdId(
      ctx.owner,
      {
        optionNames: ['Size'],
        variants: [
          { optionValues: ['S'], price: '10', piecePrice: null, barcode: '' },
          { optionValues: ['M'], price: '10', piecePrice: null, barcode: '', openingQty: '2' },
        ],
      },
      ctx.second,
    );
    const d = await detail(ctx.owner, id, ctx.second);
    const keepS = formOf(d, { variants: [{ id: d.variants[0].id, optionValues: ['S'], price: '10', piecePrice: null, barcode: '' }] });

    const asOwner = await edit(ctx.owner, id, keepS, ctx.second);
    expect(asOwner.statusCode).toBe(409);
    expect(errorOf(asOwner).code).toBe('HAS_STOCK');
    expect(errorOf(asOwner).message).toBe('M still has stock at Second. Take it out with Stock out first.');

    const asManager = await edit(manager, id, keepS, ctx.main);
    expect(asManager.statusCode).toBe(409);
    expect(errorOf(asManager).code).toBe('HAS_STOCK');
    expect(errorOf(asManager).message).toContain('another branch');
    expect(errorOf(asManager).message).not.toContain('Second');

    // A product without options has no option to name when turning options on would remove it.
    const plain = await createdId(ctx.owner, { name: 'Plain', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    const sized = await edit(
      ctx.owner,
      plain,
      formOf(await detail(ctx.owner, plain), { optionNames: ['Size'], variants: [{ optionValues: ['S'], price: '10', piecePrice: null, barcode: '' }] }),
    );
    expect(errorOf(sized).message).toBe('This product still has stock at Main. Take it out with Stock out first.');
  });

  it('really deletes a removed variant without history, and archives one with history', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '', openingQty: '1' },
        { optionValues: ['L'], price: '10', piecePrice: null, barcode: '' },
      ],
    });
    const rows = await variantRows(id);
    await clearStock(rows[1]!.id as string);
    const d = await detail(ctx.owner, id);
    const r = await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: ['S'], price: '10', piecePrice: null, barcode: '' }] }));
    expect(r.statusCode, r.body).toBe(204);
    const after = await variantRows(id);
    expect(after.map((x) => x.option_values)).toEqual([['S'], ['M']]);
    expect(after[1]!.archived_at).not.toBeNull();
  });

  it('refuses to change unit, pack size or piece unit while any branch has stock, and lets tracks_expiry change', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      unitId: ctx.units.box,
      packSize: '100',
      pieceUnitId: ctx.units.pcs,
      variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '1' }],
    });
    const d = await detail(ctx.owner, id);

    const unit = await edit(ctx.owner, id, formOf(d, { unitId: ctx.units.pack }));
    expect(errorOf(unit).code).toBe('HAS_STOCK');
    expect(errorOf(unit).message).toMatch(/change the unit while/);

    const size = await edit(ctx.owner, id, formOf(d, { packSize: '50' }));
    expect(errorOf(size).code).toBe('HAS_STOCK');
    expect(errorOf(size).message).toMatch(/change the pack size while/);

    const piece = await edit(ctx.owner, id, formOf(d, { pieceUnitId: ctx.units.kg }));
    expect(errorOf(piece).code).toBe('HAS_STOCK');
    expect(errorOf(piece).message).toMatch(/change the piece unit while/);

    expect((await edit(ctx.owner, id, formOf(d, { tracksExpiry: true }))).statusCode).toBe(204);
  });

  it('answers without costPrice for someone without items.cost, refuses a sent cost, and keeps the stored cost on other edits', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '50' }] });
    await seedStaff(ctx.shopId, { userId: 'clerk', perms: ['items.create', 'items.edit', 'stock.view'], branchIds: [ctx.main] });
    const clerk = await loginAs(app, ctx.slug, 'clerk');

    const read = await detail(clerk, id);
    expect('costPrice' in read.variants[0]).toBe(false);

    const sent = await edit(clerk, id, formOf(read, { variants: [{ id: read.variants[0].id, optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '60' }] }));
    expect(sent.statusCode).toBe(403);
    expect(errorOf(sent).code).toBe('FORBIDDEN');
    expect(errorOf(await create(clerk, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: null }] })).code).toBe('FORBIDDEN');

    expect((await edit(clerk, id, formOf(read, { name: 'Basmati' }))).statusCode).toBe(204);
    const [v] = await variantRows(id);
    expect(v!.cost).toBe('50.00');
    const cleanId = await createdId(clerk, { name: 'Clerk made' });
    expect((await variantRows(cleanId))[0]!.cost).toBeNull();
    expect('costPrice' in (await detail(clerk, cleanId)).variants[0]).toBe(false);
  });

  it('edits a product while its branch is closed', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner);
    await seedStaff(ctx.shopId, { userId: 'clerk', perms: ['items.edit', 'stock.view'], branchIds: [ctx.main] });
    const clerk = await loginAs(app, ctx.slug, 'clerk');
    await asSuperuser('update branch set is_open = false where id = $1', [ctx.main]);
    const d = await detail(clerk, id);
    expect((await edit(clerk, id, formOf(d, { name: 'Closed edit' }))).statusCode).toBe(204);
  });

  it('logs a price change with both prices, and a cost change without amounts', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Milk', variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '', costPrice: '50' }] });
    const d = await detail(ctx.owner, id);
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, { variants: [{ id: d.variants[0].id, optionValues: [], price: '120', piecePrice: null, barcode: '', costPrice: '60' }] }),
    );
    expect(r.statusCode, r.body).toBe(204);
    const notes = await activityNotes();
    expect(notes).toContain('Changed the price of Milk from 100.00 to 120.00.');
    expect(notes).toContain('Cost changed for Milk.');
    expect(notes.join('\n')).not.toMatch(/50\.00|60\.00|50|60\b/);
  });

  it('answers 409 for a second of two saves with the same version, and only one is stored', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Race' });
    const d = await detail(ctx.owner, id);
    const [a, b] = await Promise.all([
      edit(ctx.owner, id, formOf(d, { name: 'Race A' })),
      edit(ctx.owner, id, formOf(d, { name: 'Race B' })),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([204, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(errorOf(loser).code).toBe('PRODUCT_CHANGED');
    expect(['Race A', 'Race B']).toContain((await productRow(id))!.name);
    expect((await productRow(id))!.version).toBe(d.version + 1);
  });

  it('makes a save wait for a stock removal that holds the variant lock, then see the new stock', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '', openingQty: '5' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
      ],
    });
    const rows = await variantRows(id);
    const sId = rows[0]!.id as string;
    const d = await detail(ctx.owner, id);

    // A stock-out holds the variant's lock, and takes all 5 of S, until it is released.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const t = TARGET();
    const removal = withShop(ctx.shopId, async (tx: Tx) => {
      const locked = await lockForStock(tx, t, [sId]);
      await removeStock(tx, t, locked.get(sId) as LockedVariant, { qty: 5_000n, inPieces: false, reason: 'Used', isLoss: false, notes: '' });
      markStarted();
      await gate;
    });
    await started;

    // Removes S, which holds the stock, and keeps M. The hold is released even if the wait never happens, so no later test is blocked.
    let save!: Promise<Reply>;
    try {
      save = edit(
        ctx.owner,
        id,
        formOf(d, { optionNames: ['Size'], variants: [{ id: d.variants[1].id, optionValues: ['M'], price: '10', piecePrice: null, barcode: '' }] }),
      );
      await waitForLockWait(1);
    } finally {
      release();
      await removal;
    }
    const r = await save;
    expect(r.statusCode, r.body).toBe(204);
    const after = await variantRows(id);
    expect(after.find((x) => x.id === sId)!.archived_at).not.toBeNull();
  });

  it('refuses a variant id of another product and of another shop', async () => {
    ctx = await setup();
    const other = await setup('products-b');
    const foreignId = await createdId(other.owner, { name: 'Their item', unitId: other.units.pcs }, other.main);
    const foreignVariant = (await variantRows(foreignId))[0]!.id as string;
    const id = await createdId(ctx.owner, { name: 'Ours' });
    const d = await detail(ctx.owner, id);
    const r = await edit(ctx.owner, id, formOf(d, { variants: [{ id: foreignVariant, optionValues: [], price: '10', piecePrice: null, barcode: '' }] }));
    expect(r.statusCode).toBe(400);
    expect(errorOf(r).code).toBe('VALIDATION');
    // A variant of another product in this same shop is refused the same way.
    const sibling = await createdId(ctx.owner, { name: 'Sibling' });
    const siblingVariant = (await variantRows(sibling))[0]!.id as string;
    const sameShop = await edit(ctx.owner, id, formOf(d, { variants: [{ id: siblingVariant, optionValues: [], price: '10', piecePrice: null, barcode: '' }] }));
    expect(sameShop.statusCode).toBe(400);
    expect(errorOf(sameShop).code).toBe('VALIDATION');
  });

  it('edits 100 variants in one save and reads them back', async () => {
    ctx = await setup();
    const variants = Array.from({ length: 100 }, (_, i) => ({
      optionValues: [`V${String(i).padStart(3, '0')}`],
      price: `${i + 1}`,
      piecePrice: null,
      barcode: `HUND${i}`,
      openingQty: '1',
    }));
    const id = await createdId(ctx.owner, { optionNames: ['Code'], variants });
    const d = await detail(ctx.owner, id);
    expect(d.variants).toHaveLength(100);
    const changed = formOf(d, { variants: d.variants.map((v: Json, i: number) => ({ id: v.id, optionValues: v.optionValues, price: `${i + 200}`, piecePrice: null, barcode: v.barcode })) });
    expect((await edit(ctx.owner, id, changed)).statusCode).toBe(204);
    const after = await detail(ctx.owner, id);
    expect(after.variants).toHaveLength(100);
    expect(after.variants[99].price).toBe('299.00');
  });
});

describe('reading and deleting products', () => {
  it('lists stock of the other branches the person is assigned to, never of ones they are not', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '1' }] });
    const [v] = await variantRows(id);
    const [{ id: third }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Third', 'TH') returning id", [ctx.shopId]);
    await asSuperuser(
      "insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty) values ($1, $2, $3, seed_delivery($1, $2, $3), 2), ($1, $4, $3, seed_delivery($1, $4, $3), 3)",
      [ctx.shopId, ctx.second, v!.id, third],
    );
    await seedStaff(ctx.shopId, { userId: 'manager', perms: ['stock.view'], branchIds: [ctx.main] });
    const manager = await loginAs(app, ctx.slug, 'manager');

    const owner = await detail(ctx.owner, id, ctx.main);
    expect(owner.otherBranches.map((b: Json) => [b.branchName, b.packs]).sort()).toEqual([
      ['Second', '2'],
      ['Third', '3'],
    ]);
    const limited = await detail(manager, id, ctx.main);
    expect(limited.otherBranches).toEqual([]);
    expect(JSON.stringify(limited)).not.toContain('Third');
  });

  it('refuses a product of another shop with NOT_FOUND, as for an unknown one', async () => {
    ctx = await setup();
    const other = await setup('products-b');
    const foreignId = await createdId(other.owner, { name: 'Theirs', unitId: other.units.pcs }, other.main);
    const unknown = randomUUID();
    const own = await ctx.owner.get(`/products/${foreignId}`, at(ctx.main));
    const none = await ctx.owner.get(`/products/${unknown}`, at(ctx.main));
    expect(own.statusCode).toBe(404);
    expect(errorOf(own).code).toBe('NOT_FOUND');
    expect(errorOf(own).message).toBe(errorOf(none).message);
  });

  it('deletes a product without history, archives one with history, and refuses one with stock', async () => {
    ctx = await setup();
    const plain = await createdId(ctx.owner, { name: 'Plain' });
    expect((await remove(ctx.owner, plain)).statusCode).toBe(204);
    expect(await productRow(plain)).toBeUndefined();

    const past = await createdId(ctx.owner, { name: 'Past', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    const [pv] = await variantRows(past);
    await clearStock(pv!.id as string);
    expect((await remove(ctx.owner, past)).statusCode).toBe(204);
    const archived = await productRow(past);
    expect(archived!.archived_at).not.toBeNull();
    expect((await variantRows(past))[0]!.archived_at).not.toBeNull();

    const stocked = await createdId(ctx.owner, { name: 'Stocked', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    const refused = await remove(ctx.owner, stocked);
    expect(refused.statusCode).toBe(409);
    expect(errorOf(refused).code).toBe('HAS_STOCK');
    expect((await productRow(stocked))!.archived_at).toBeNull();
  });

  it('answers a product with 100 variants on create and read', async () => {
    ctx = await setup();
    const variants = Array.from({ length: 100 }, (_, i) => ({
      optionValues: [`C${i}`],
      price: '10',
      piecePrice: null,
      barcode: `BULK${i}`,
      openingQty: '1',
    }));
    const id = await createdId(ctx.owner, { optionNames: ['Code'], variants });
    const d = await detail(ctx.owner, id);
    expect(d.variants).toHaveLength(100);
    expect(d.variants.every((v: Json) => v.stock.packs === '1')).toBe(true);
  });
});

// ─── Fix round 1 ───────────────────────────────────────────────────────────

// A second connection as the superuser, for holding a row lock across a request. Only for these tests.
async function superClient(): Promise<pg.Client> {
  const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
  url.username = 'postgres';
  url.password = 'postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

// Yesterday in the shop's timezone, as SQL, so an expired batch is expired whatever day the tests run.
const YESTERDAY = "(now() at time zone 'Asia/Kolkata')::date - 1";

describe('activity log', () => {
  it('logs Added, Edited, Archived and Deleted entries with the product name', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Rice' });
    expect(await activityNotes()).toContain('Added Rice.');

    const d = await detail(ctx.owner, id);
    expect((await edit(ctx.owner, id, formOf(d, { name: 'Basmati' }))).statusCode).toBe(204);
    expect(await activityNotes()).toContain('Edited Basmati: name.');
    expect((await remove(ctx.owner, id)).statusCode).toBe(204);
    expect(await activityNotes()).toContain('Deleted Basmati.');

    const past = await createdId(ctx.owner, { name: 'Past', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    await clearStock((await variantRows(past))[0]!.id as string);
    expect((await remove(ctx.owner, past)).statusCode).toBe(204);
    expect(await activityNotes()).toContain('Archived Past.');
  });

  it('logs no cost change when the cost is sent unchanged', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Steady', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '50' }] });
    const d = await detail(ctx.owner, id);
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, { name: 'Steady two', variants: [{ id: d.variants[0].id, optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '50' }] }),
    );
    expect(r.statusCode).toBe(204);
    const notes = await activityNotes();
    expect(notes).toContain('Edited Steady two: name.');
    expect(notes.some((n) => n.includes('Cost changed'))).toBe(false);
  });

  it('logs a piece price change with both values, and "none" when unset', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Pk', unitId: ctx.units.box, packSize: '10', pieceUnitId: ctx.units.pcs });
    const d = await detail(ctx.owner, id);
    const set = await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: [], price: '100', piecePrice: '12', barcode: '' }] }));
    expect(set.statusCode, set.body).toBe(204);
    expect(await activityNotes()).toContain('Changed the piece price of Pk from none to 12.00.');

    const again = await detail(ctx.owner, id);
    const unset = await edit(ctx.owner, id, formOf(again, { variants: [{ id: again.variants[0].id, optionValues: [], price: '100', piecePrice: null, barcode: '' }] }));
    expect(unset.statusCode, unset.body).toBe(204);
    expect(await activityNotes()).toContain('Changed the piece price of Pk from 12.00 to none.');
  });

  it('an edit that changes a barcode or renames an option value says so in its Edited entry', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      name: 'Rice',
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: 'A1' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
      ],
    });
    const d = await detail(ctx.owner, id);
    const [s, m] = d.variants;
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, {
        variants: [
          { id: s.id, optionValues: ['Small'], price: '10', piecePrice: null, barcode: 'A2' },
          { id: m.id, optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
        ],
      }),
    );
    expect(r.statusCode, r.body).toBe(204);
    expect(await activityNotes()).toContain('Edited Rice: barcode of Rice (Small), renamed Rice (S) to Rice (Small).');
  });
});

describe('product routes, edit and reading', () => {
  it('the detail gives the owner the cost price of each variant', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '50' }] });
    expect((await detail(ctx.owner, id)).variants[0].costPrice).toBe('50.00');
  });

  it('a cost sent as null clears the stored cost', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '50' }] });
    const d = await detail(ctx.owner, id);
    const r = await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: null }] }));
    expect(r.statusCode, r.body).toBe(204);
    expect((await variantRows(id))[0]!.cost).toBeNull();
  });

  it('stores the opening expiry date of a tracked product', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      tracksExpiry: true,
      variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2', openingExpiry: '2099-01-01' }],
    });
    const [v] = await variantRows(id);
    const [batch] = await asSuperuser('select expiry_date::text as e from stock_batch where variant_id = $1', [v!.id]);
    expect(batch!.e).toBe('2099-01-01');
  });

  it('sort order follows the body on an edit', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
      ],
    });
    const d = await detail(ctx.owner, id);
    const [s, m] = d.variants;
    const r = await edit(
      ctx.owner,
      id,
      formOf(d, {
        variants: [
          { id: m.id, optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
          { id: s.id, optionValues: ['S'], price: '10', piecePrice: null, barcode: '' },
        ],
      }),
    );
    expect(r.statusCode, r.body).toBe(204);
    expect((await detail(ctx.owner, id)).variants.map((v: Json) => v.optionValues)).toEqual([['M'], ['S']]);
    expect((await variantRows(id)).map((x) => x.option_values)).toEqual([['M'], ['S']]);
  });

  it('a missing category gives VALIDATION that names the category', async () => {
    ctx = await setup();
    const r = await create(ctx.owner, { categoryId: randomUUID() });
    expect(r.statusCode).toBe(400);
    expect(errorOf(r).code).toBe('VALIDATION');
    expect(errorOf(r).message).toContain('Choose a category from the list');
  });

  it('the detail status counts sellable stock only: expired stock does not count', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { tracksExpiry: true });
    const [v] = await variantRows(id);
    await asSuperuser(`insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, expiry_date) values ($1, $2, $3, seed_delivery($1, $2, $3), 3, ${YESTERDAY})`, [
      ctx.shopId,
      ctx.main,
      v!.id,
    ]);
    const d = await detail(ctx.owner, id);
    expect(d.variants[0].stock).toEqual({ packs: '3', loose: '0' });
    expect(d.variants[0].status).toBe('out');
  });

  it("the detail status uses the product's own low level over the shop's", async () => {
    ctx = await setup();
    // Four in stock: low against the shop's default of 5, but ok against this product's level of 2.
    const id = await createdId(ctx.owner, { lowStockLevel: '2', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '4' }] });
    expect((await detail(ctx.owner, id)).variants[0].status).toBe('ok');
  });

  it('the detail status counts loose pieces in packs of the pack size', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { unitId: ctx.units.box, packSize: '10', pieceUnitId: ctx.units.pcs });
    const [v] = await variantRows(id);
    // 30 loose pieces are 3 packs of 10: at or below the shop's level of 5 packs, so low.
    await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty) values ($1, $2, $3, seed_delivery($1, $2, $3), 0, 30)', [ctx.shopId, ctx.main, v!.id]);
    expect((await detail(ctx.owner, id)).variants[0].status).toBe('low');
  });

  it('the detail leaves out archived variants', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '', openingQty: '1' },
      ],
    });
    await clearStock((await variantRows(id))[1]!.id as string);
    const d = await detail(ctx.owner, id);
    expect((await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: ['S'], price: '10', piecePrice: null, barcode: '' }] }))).statusCode).toBe(204);
    expect((await detail(ctx.owner, id)).variants.map((v: Json) => v.optionValues)).toEqual([['S']]);
  });

  it('archiving a product deletes its photo', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Photo', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    await asSuperuser('insert into product_photo (shop_id, product_id, bytes, type, version) values ($1, $2, $3, $4, 1)', [
      ctx.shopId,
      id,
      Buffer.from([1, 2, 3]),
      'image/png',
    ]);
    await clearStock((await variantRows(id))[0]!.id as string);
    expect((await remove(ctx.owner, id)).statusCode).toBe(204);
    expect(await asSuperuser('select 1 from product_photo where product_id = $1', [id])).toEqual([]);
  });

  it('GET, PUT and DELETE answer NOT_FOUND for an archived product', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Old', variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }] });
    await clearStock((await variantRows(id))[0]!.id as string);
    expect((await remove(ctx.owner, id)).statusCode).toBe(204);
    const version = (await productRow(id))!.version as number;

    const got = await ctx.owner.get(`/products/${id}`, at(ctx.main));
    expect(got.statusCode).toBe(404);
    expect(errorOf(got).code).toBe('NOT_FOUND');
    const put = await edit(ctx.owner, id, base({ version }));
    expect(put.statusCode).toBe(404);
    expect(errorOf(put).code).toBe('NOT_FOUND');
    const del = await remove(ctx.owner, id);
    expect(del.statusCode).toBe(404);
    expect(errorOf(del).code).toBe('NOT_FOUND');
  });

  it('the status is read for the header branch, not the other one', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '1' }] });
    expect((await detail(ctx.owner, id, ctx.second)).variants[0].status).toBe('out');
  });
});

describe('product routes, permissions, stock and locks', () => {
  it('GET needs stock.view', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner);
    await seedStaff(ctx.shopId, { userId: 'editor', perms: ['items.edit'], branchIds: [ctx.main] });
    const editor = await loginAs(app, ctx.slug, 'editor');
    const r = await editor.get(`/products/${id}`, at(ctx.main));
    expect(r.statusCode).toBe(403);
    expect(errorOf(r).code).toBe('FORBIDDEN');
  });

  it('DELETE needs items.delete, not items.create', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner);
    await seedStaff(ctx.shopId, { userId: 'creator', perms: ['items.create', 'stock.view'], branchIds: [ctx.main] });
    const creator = await loginAs(app, ctx.slug, 'creator');
    const r = await remove(creator, id);
    expect(r.statusCode).toBe(403);
    expect(errorOf(r).code).toBe('FORBIDDEN');
    expect((await productRow(id))!.archived_at).toBeNull();
  });

  it('PUT refuses a pack size of 2.5 with pcs, and another shop\'s unit, naming the field', async () => {
    ctx = await setup();
    const other = await setup('products-b');
    const id = await createdId(ctx.owner, { name: 'Packed', unitId: ctx.units.box, packSize: '100', pieceUnitId: ctx.units.pcs });
    const d = await detail(ctx.owner, id);

    const half = await edit(ctx.owner, id, formOf(d, { packSize: '2.5' }));
    expect(half.statusCode).toBe(400);
    expect(errorOf(half).message).toContain('pack size');

    const foreignUnit = await edit(ctx.owner, id, formOf(d, { unitId: other.units.pcs }));
    expect(foreignUnit.statusCode).toBe(400);
    expect(errorOf(foreignUnit).code).toBe('VALIDATION');
    expect(errorOf(foreignUnit).message).toContain('Choose a unit from the list');
  });

  it('refuses to remove a variant, or delete a product, that holds only loose pieces', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, {
      optionNames: ['Size'],
      variants: [
        { optionValues: ['S'], price: '10', piecePrice: null, barcode: '' },
        { optionValues: ['M'], price: '10', piecePrice: null, barcode: '' },
      ],
    });
    const [, m] = await variantRows(id);
    await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty) values ($1, $2, $3, seed_delivery($1, $2, $3), 0, 2)', [ctx.shopId, ctx.main, m!.id]);
    const d = await detail(ctx.owner, id);
    const removal = await edit(ctx.owner, id, formOf(d, { variants: [{ id: d.variants[0].id, optionValues: ['S'], price: '10', piecePrice: null, barcode: '' }] }));
    expect(removal.statusCode).toBe(409);
    expect(errorOf(removal).code).toBe('HAS_STOCK');

    const loose = await createdId(ctx.owner, { name: 'Loose' });
    const [lv] = await variantRows(loose);
    await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty) values ($1, $2, $3, seed_delivery($1, $2, $3), 0, 2)', [ctx.shopId, ctx.main, lv!.id]);
    const deleted = await remove(ctx.owner, loose);
    expect(deleted.statusCode).toBe(409);
    expect(errorOf(deleted).code).toBe('HAS_STOCK');
  });

  it('a sent cost of 7.5 is stored as 7.50', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', costPrice: '7.5' }] });
    expect((await variantRows(id))[0]!.cost).toBe('7.50');
  });

  it('createProduct refuses opening stock without stock.in, on its own', async () => {
    ctx = await setup();
    const body = productFields.parse({
      name: 'Direct',
      categoryId: null,
      unitId: ctx.units.pcs,
      hsn: '',
      gstRate: '5',
      tracksExpiry: false,
      lowStockLevel: null,
      packSize: null,
      pieceUnitId: null,
      optionNames: [],
      details: [],
      variants: [{ optionValues: [], price: '10', piecePrice: null, barcode: '', openingQty: '2' }],
    });
    await expect(
      withShop(ctx.shopId, (tx) => createProduct(tx, TARGET(), body, { role: 'Staff', permissions: ['items.create'] })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await asSuperuser('select 1 from product where shop_id = $1', [ctx.shopId])).toEqual([]);
  });

  it('DELETE waits for a stock-in that holds the variant lock, then sees the stock', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Locked' });
    const vid = (await variantRows(id))[0]!.id as string;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const t = TARGET();
    const stockIn = withShop(ctx.shopId, async (tx: Tx) => {
      const locked = await lockForStock(tx, t, [vid]);
      await addStock(tx, t, locked.get(vid) as LockedVariant, { qty: 2_000n, inPieces: false, expiryDate: null, type: 'in', source: 'Test', notes: '' });
      markStarted();
      await gate;
    });
    await started;
    let del!: Promise<Reply>;
    try {
      del = remove(ctx.owner, id);
      await waitForLockWait(1);
    } finally {
      release();
      await stockIn;
    }
    const r = await del;
    expect(r.statusCode).toBe(409);
    expect(errorOf(r).code).toBe('HAS_STOCK');
    expect((await productRow(id))!.archived_at).toBeNull();
  });

  it('PUT waits for a holder of the product row, then answers PRODUCT_CHANGED', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Held' });
    const d = await detail(ctx.owner, id);
    const holder = await superClient();
    try {
      await holder.query('begin');
      await holder.query('select id from product where id = $1 for update', [id]);
      await holder.query('update product set version = version + 1 where id = $1', [id]);
      const save = edit(ctx.owner, id, formOf(d, { name: 'Late' }));
      await waitForLockWait(1);
      await holder.query('commit');
      const r = await save;
      expect(r.statusCode).toBe(409);
      expect(errorOf(r).code).toBe('PRODUCT_CHANGED');
    } finally {
      await holder.end();
    }
  });

  it('DELETE waits for a holder of the product row, then answers for the product as the holder left it', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Gone' });
    const holder = await superClient();
    try {
      // The holder archives the product and touches no variant, so only the product lock can make the DELETE wait.
      await holder.query('begin');
      await holder.query('select id from product where id = $1 for update', [id]);
      await holder.query('update product set archived_at = now(), category_id = null, unit_id = null, pack_size = null, piece_unit_id = null where id = $1', [id]);
      const del = remove(ctx.owner, id);
      await waitForLockWait(1);
      await holder.query('commit');
      const r = await del;
      expect(r.statusCode).toBe(404);
      expect(errorOf(r).code).toBe('NOT_FOUND');
      expect((await productRow(id))!.name).toBe('Gone');
    } finally {
      await holder.end();
    }
  });
});

describe('other branches, sellable only', () => {
  it('otherBranches leaves out expired stock and an archived branch, and lists loose pieces', async () => {
    ctx = await setup();
    const id = await createdId(ctx.owner, { name: 'Tracked', tracksExpiry: true });
    const vid = (await variantRows(id))[0]!.id as string;
    const [{ id: third }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Third', 'TH') returning id", [ctx.shopId]);
    const [{ id: old }] = await asSuperuser("insert into branch (shop_id, name, code, archived_at) values ($1, 'Old', 'OL', now()) returning id", [ctx.shopId]);
    // Expired at Second: left out. Loose pieces at Third: listed. Stock at the archived branch: left out.
    await asSuperuser(`insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, expiry_date) values ($1, $2, $3, seed_delivery($1, $2, $3), 3, ${YESTERDAY})`, [ctx.shopId, ctx.second, vid]);
    await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty) values ($1, $2, $3, seed_delivery($1, $2, $3), 0, 2)', [ctx.shopId, third, vid]);
    await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty) values ($1, $2, $3, seed_delivery($1, $2, $3), 4)', [ctx.shopId, old, vid]);

    const owner = await detail(ctx.owner, id);
    expect(owner.otherBranches).toEqual([{ branchName: 'Third', variantId: vid, packs: '0', loose: '2' }]);

    // A person assigned to the archived branch still does not see it listed: it is not an active branch of theirs.
    await seedStaff(ctx.shopId, { userId: 'roamer', perms: ['stock.view'], branchIds: [ctx.main, old] });
    const roamer = await loginAs(app, ctx.slug, 'roamer');
    expect((await detail(roamer, id, ctx.main)).otherBranches).toEqual([]);
  });
});


// A request key is for one branch: the same key from another branch is refused, and that branch gets nothing.
describe('a request key used with another branch', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  it('POST /products with opening stock: refused as VALIDATION, the other branch gets no product stock', async () => {
    const body = {
      ...base({ name: 'Sugar', variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '', openingQty: '5' }] }),
      requestKey: randomUUID(),
    };
    const first = await ctx.owner.post('/products', body, at(ctx.main));
    expect(first.statusCode, first.body).toBe(201);
    const second = await ctx.owner.post('/products', body, at(ctx.second));
    expect(second.statusCode).toBe(400);
    expect(errorOf(second).code).toBe('VALIDATION');
    expect(second.body).not.toContain(JSON.parse(first.body).id);
    const [{ n: products }] = await asSuperuser('select count(*)::int as n from product where shop_id = $1 and name = $2', [ctx.shopId, 'Sugar']);
    expect(products).toBe(1);
    const [{ n: elsewhere }] = await asSuperuser('select count(*)::int as n from stock_batch where shop_id = $1 and branch_id = $2', [ctx.shopId, ctx.second]);
    expect(elsewhere).toBe(0);
  });

  it('POST /products without opening stock: refused as VALIDATION, one product only', async () => {
    const body = { ...base({ name: 'Salt' }), requestKey: randomUUID() };
    expect((await ctx.owner.post('/products', body, at(ctx.main))).statusCode).toBe(201);
    const second = await ctx.owner.post('/products', body, at(ctx.second));
    expect(second.statusCode).toBe(400);
    expect(errorOf(second).code).toBe('VALIDATION');
    const [{ n }] = await asSuperuser('select count(*)::int as n from product where shop_id = $1 and name = $2', [ctx.shopId, 'Salt']);
    expect(n).toBe(1);
  });
});

// ─── Products that are not counted, and products on a bill ──────────────────

const UNCOUNTED = { countsStock: false };
const shortOf = (variantId: string, column: 'short_qty' | 'short_loose' = 'short_qty') =>
  asSuperuser(
    `insert into stock (shop_id, branch_id, variant_id, ${column}) values ($1, $2, $3, 2)
     on conflict (shop_id, branch_id, variant_id) do update set ${column} = 2`,
    [ctx.shopId, ctx.second, variantId],
  );
const stockInReply = (variantId: string) =>
  ctx.owner.post(
    '/stock/in',
    { requestKey: randomUUID(), variantId, qty: '1', inPieces: false, expiryDate: null, source: '', notes: '' },
    at(ctx.main),
  );
const flagsOf = async (id: string) => {
  const d = await detail(ctx.owner, id);
  return { countsStock: d.countsStock, asksPrice: d.asksPrice };
};

describe('the switches "Don\'t count stock" and "Ask the price"', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  it('start as counted with a fixed price, save, and stay when an edit does not send them', async () => {
    const counted = await createdId(ctx.owner);
    expect(await flagsOf(counted)).toEqual({ countsStock: true, asksPrice: false });

    const id = await createdId(ctx.owner, { name: 'Repair', ...UNCOUNTED, asksPrice: true });
    expect(await flagsOf(id)).toEqual({ countsStock: false, asksPrice: true });

    const { countsStock: _a, asksPrice: _b, ...form } = formOf(await detail(ctx.owner, id), { name: 'Repairs' });
    expect((await edit(ctx.owner, id, form)).statusCode).toBe(204);
    expect(await flagsOf(id)).toEqual({ countsStock: false, asksPrice: true });
  });

  it('refuse asking the price of a counted product, on create and on either change', async () => {
    const res = await create(ctx.owner, { asksPrice: true });
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION');
    expect(errorOf(res).message).toContain("Don't count stock");

    const id = await createdId(ctx.owner);
    const form = formOf(await detail(ctx.owner, id));
    expect(errorOf(await edit(ctx.owner, id, { ...form, asksPrice: true })).code).toBe('VALIDATION');

    const service = await createdId(ctx.owner, { name: 'Repair', ...UNCOUNTED, asksPrice: true });
    const back = formOf(await detail(ctx.owner, service), { countsStock: true });
    delete back.asksPrice;
    expect(errorOf(await edit(ctx.owner, service, back)).code).toBe('VALIDATION');
    expect(await flagsOf(service)).toEqual({ countsStock: false, asksPrice: true });
    expect((await edit(ctx.owner, service, { ...back, asksPrice: false })).statusCode).toBe(204);
    expect(await flagsOf(service)).toEqual({ countsStock: true, asksPrice: false });
  });

  it('cannot change while a branch has stock, and are logged when they do', async () => {
    const id = await createdId(ctx.owner);
    const v = (await detail(ctx.owner, id)).variants[0].id;
    expect((await stockInReply(v)).statusCode).toBe(200);
    const form = formOf(await detail(ctx.owner, id), UNCOUNTED);

    const res = await edit(ctx.owner, id, form);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('HAS_STOCK');
    expect(errorOf(res).message).toContain('Main');

    await asSuperuser('delete from stock_batch where variant_id = $1', [v]);
    expect((await edit(ctx.owner, id, { ...form, asksPrice: true })).statusCode).toBe(204);
    const [{ notes }] = await asSuperuser("select notes from activity_log where shop_id = $1 and notes like 'Edited%'", [ctx.shopId]);
    expect(notes).toBe('Edited Rice: stock counting, price on the bill.');
  });

  it.each(['short_qty', 'short_loose'] as const)('cannot change while a branch has a shortage (%s)', async (column) => {
    const id = await createdId(ctx.owner);
    await shortOf((await detail(ctx.owner, id)).variants[0].id, column);
    const form = formOf(await detail(ctx.owner, id), UNCOUNTED);

    const res = await edit(ctx.owner, id, form);
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe('HAS_STOCK');
    expect(errorOf(res).message).toContain('Second');
    expect(await flagsOf(id)).toEqual({ countsStock: true, asksPrice: false });
    // Other changes are not held back by the shortage here.
    expect((await edit(ctx.owner, id, formOf(await detail(ctx.owner, id), { name: 'Better rice' }))).statusCode).toBe(204);
  });

  it('leave an uncounted product without a status, out of low and expiring, and last by stock', async () => {
    const service = await createdId(ctx.owner, { name: 'Repair', ...UNCOUNTED });
    await createdId(ctx.owner, { name: 'Rice', variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '', openingQty: '50' }] });
    await createdId(ctx.owner, { name: 'Salt' });

    const list = async (query: string) => (await ctx.owner.get(`/products?${query}&offset=0`, at(ctx.main))).json();
    const all = await list('sort=stock');
    expect(all.items.map((i: Json) => i.name)).toEqual(['Salt', 'Rice', 'Repair']);
    const row = all.items[2];
    expect(row).toMatchObject({ countsStock: false, asksPrice: false, lowCount: 0, outCount: 0, expiry: 'none' });
    expect(row.variants[0].status).toBeNull();
    expect(all.items[0].countsStock).toBe(true);
    expect((await list('sort=name&status=low')).items.map((i: Json) => i.name)).toEqual(['Salt']);
    expect((await list('sort=name&status=expiring')).items).toEqual([]);

    const summary = (await ctx.owner.get('/products/summary', at(ctx.main))).json();
    expect(summary).toMatchObject({ products: 3, lowOrOut: 1, expiring: 0 });
    expect((await detail(ctx.owner, service)).variants[0].status).toBeNull();
  });

  it('refuse stock in and opening stock for an uncounted product', async () => {
    const id = await createdId(ctx.owner, { name: 'Repair', ...UNCOUNTED });
    const v = (await detail(ctx.owner, id)).variants[0].id;

    const res = await stockInReply(v);
    expect(res.statusCode).toBe(400);
    expect(errorOf(res).message).toContain("isn't counted");

    const opening = await create(ctx.owner, {
      name: 'Delivery',
      ...UNCOUNTED,
      variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '', openingQty: '1' }],
    });
    expect(opening.statusCode).toBe(400);
    expect(errorOf(opening).message).toContain("isn't counted");
    expect(await asSuperuser('select 1 from stock_batch where shop_id = $1', [ctx.shopId])).toEqual([]);
    expect(await asSuperuser("select 1 from product where shop_id = $1 and name = 'Delivery'", [ctx.shopId])).toEqual([]);
  });
});

describe('a product on a bill', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  async function putOnBill(variantId: string) {
    const [{ id: billId }] = await asSuperuser(
      `insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount,
         taxable, cgst, sgst, igst, round_off, total, short, actor_name)
       values ($1, $2, 'MN/N2627/0001', 'normal', '2026-12-24', '{}', true, 100, 0, 100, 0, 0, 0, 0, 100, 0, 'Owner') returning id`,
      [ctx.shopId, ctx.main],
    );
    await asSuperuser(
      `insert into bill_line (shop_id, branch_id, bill_id, bill_at, line_no, variant_id, name, unit_name, in_pieces, qty, price,
         gst_rate, amount, line_discount, bill_discount, taxable, cgst, sgst, igst, total, counted, unit_id)
       values ($1, $2, $3, now(), 1, $4, 'Rice', 'pcs', false, 1, 100, 0, 100, 0, 0, 100, 0, 0, 0, 100, true, $5)`,
      [ctx.shopId, ctx.main, billId, variantId, ctx.units.pcs],
    );
  }

  it('is archived when deleted, not removed, also without any stock history', async () => {
    const id = await createdId(ctx.owner);
    await putOnBill((await detail(ctx.owner, id)).variants[0].id);

    expect((await remove(ctx.owner, id)).statusCode).toBe(204);

    const rows = await asSuperuser(
      'select p.archived_at is not null as product, v.archived_at is not null as variant from product p join variant v on v.product_id = p.id where p.id = $1',
      [id],
    );
    expect(rows).toEqual([{ product: true, variant: true }]);
  });

  it('archives a removed option that is on a bill', async () => {
    const options = ['S', 'M'].map((v) => ({ optionValues: [v], price: '100', piecePrice: null, barcode: '' }));
    const id = await createdId(ctx.owner, { optionNames: ['Size'], variants: options });
    const before = await detail(ctx.owner, id);
    await putOnBill(before.variants[0].id);
    const form = formOf(before);

    expect((await edit(ctx.owner, id, { ...form, variants: [form.variants[1]] })).statusCode).toBe(204);

    const [row] = await asSuperuser('select archived_at is not null as archived from variant where id = $1', [before.variants[0].id]);
    expect(row).toEqual({ archived: true });
  });
});

describe('can be returned', () => {
  const stored = async (id: string) => (await asSuperuser('select returnable from product where id = $1', [id]))[0]!.returnable;

  it('is yes for a new product, saved through create and edit, kept when left out, and logged', async () => {
    ctx = await setup();
    const plain = await createdId(ctx.owner);
    const id = await createdId(ctx.owner, { name: 'Cut cloth', returnable: false });

    expect([(await detail(ctx.owner, plain)).returnable, (await detail(ctx.owner, id)).returnable]).toEqual([true, false]);
    expect([await stored(plain), await stored(id)]).toEqual([true, false]);

    const { returnable: _r, ...form } = formOf(await detail(ctx.owner, id), { name: 'Cloth' });
    expect((await edit(ctx.owner, id, form)).statusCode).toBe(204);
    expect(await stored(id)).toBe(false);

    expect((await edit(ctx.owner, id, formOf(await detail(ctx.owner, id), { returnable: true }))).statusCode).toBe(204);
    expect(await stored(id)).toBe(true);
    expect((await activityNotes()).at(-1)).toContain('can be returned');
  });
});
