import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { appPool, closeDb } from '../src/db/client.ts';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/db/schema.ts';
import { planWholeShop } from '../src/routes/products.ts';
import { divideRound, formatMoney, formatQty, parseMoney, parseQty, piecePrice } from '../src/shared/decimal.ts';
import { expiryStatus, sellable, stockStatus, todayIn, type BatchQty } from '../src/shared/stock-rules.ts';
import { loginAs, resetDb, seedShop, seedStaff, type Client } from './helpers.ts';

// The clock is fixed, so "today" is known: 2026-12-23 in UTC, 2026-12-24 in Auckland (UTC+13 in December).
const FAKE_NOW = new Date('2026-12-23T12:30:00Z');
const SEED = 20261223;

let app: App;
let db: pg.Client;
const q = async (text: string, values: unknown[] = []): Promise<any[]> => (await db.query(text, values)).rows;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FAKE_NOW);
  app = await buildApp();
  // Reads and writes past row-level security, as the compose superuser. Test data only.
  const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
  url.username = 'postgres';
  url.password = 'postgres';
  db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
});
afterAll(async () => {
  await db?.end();
  await app?.close();
  await closeDb();
  vi.useRealTimers();
});
beforeEach(resetDb);

type Ctx = { shopId: string; main: string; second: string; owner: Client; units: Record<string, string>; soon: number; level: string };
const at = (branch: string) => ({ 'x-branch-id': branch });

async function setup(slug = 'list-a', timezone = 'UTC'): Promise<Ctx> {
  const seeded = await seedShop(slug);
  const [{ id: second }] = await q("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [seeded.shopId]);
  await q('update shop set timezone = $2 where id = $1', [seeded.shopId, timezone]);
  const units = await q('select id, name from unit where shop_id = $1', [seeded.shopId]);
  const [settings] = await q('select low_stock_level::text as level, expiring_soon_days as soon from shop_settings where shop_id = $1', [seeded.shopId]);
  return {
    shopId: seeded.shopId,
    main: seeded.branchId,
    second,
    owner: await loginAs(app, slug, 'owner'),
    units: Object.fromEntries(units.map((u) => [u.name, u.id])),
    soon: settings.soon,
    level: settings.level,
  };
}

type ProductSpec = {
  name: string;
  unit?: string;
  packSize?: string | null;
  pieceUnit?: string | null;
  tracks?: boolean;
  level?: string | null;
  optionNames?: string[];
  details?: { label: string; value: string }[];
  createdAt?: string;
};
async function addProduct(c: Ctx, p: ProductSpec): Promise<string> {
  const [row] = await q(
    `insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry, low_stock_level, pack_size, piece_unit_id, option_names, details, created_at)
     values ($1, $2, $3, 0, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now())) returning id`,
    [
      c.shopId,
      p.name,
      c.units[p.unit ?? 'pcs'],
      p.tracks ?? false,
      p.level ?? null,
      p.packSize ?? null,
      p.pieceUnit ? c.units[p.pieceUnit] : null,
      p.optionNames ?? [],
      JSON.stringify(p.details ?? []),
      p.createdAt ?? null,
    ],
  );
  return row.id;
}

type VariantSpec = { options?: string[]; price?: string; piece?: string | null; barcode?: string | null; sort?: number };
async function addVariant(c: Ctx, productId: string, v: VariantSpec = {}): Promise<string> {
  const [row] = await q(
    `insert into variant (shop_id, product_id, option_values, price, piece_price, barcode, sort_order)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [c.shopId, productId, v.options ?? [], v.price ?? '100.00', v.piece ?? null, v.barcode ?? null, v.sort ?? 1],
  );
  return row.id;
}

type BatchSpec = { packs?: string; loose?: string; expiry?: string | null };
async function addStock(c: Ctx, branch: string, variantId: string, b: BatchSpec): Promise<void> {
  await q(
    'insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty, loose_qty) values ($1, $2, $3, seed_delivery($1, $2, $3), $4, $5, $6)',
    [c.shopId, branch, variantId, b.expiry ?? null, b.packs ?? '0', b.loose ?? '0'],
  );
}

// A product with one variant, one batch in the main branch. The common case.
async function simple(c: Ctx, name: string, packs: string, over: Partial<ProductSpec> & VariantSpec & BatchSpec = {}): Promise<{ id: string; variant: string }> {
  const id = await addProduct(c, { ...over, name });
  const variant = await addVariant(c, id, over);
  if (packs !== '0' || over.loose) await addStock(c, c.main, variant, { packs, loose: over.loose, expiry: over.expiry });
  return { id, variant };
}

type ListQuery = { search?: string; categoryId?: string; status?: 'low' | 'expiring' | 'short'; sort?: string; offset?: number };
async function list(c: Ctx, branch: string, qs: ListQuery = {}): Promise<any> {
  const params = new URLSearchParams({ sort: qs.sort ?? 'name', offset: String(qs.offset ?? 0) });
  if (qs.search !== undefined) params.set('search', qs.search);
  if (qs.categoryId !== undefined) params.set('categoryId', qs.categoryId);
  if (qs.status !== undefined) params.set('status', qs.status);
  const r = await c.owner.get(`/products?${params}`, at(branch));
  expect(r.statusCode, r.body).toBe(200);
  return JSON.parse(r.body);
}
const namesOf = (body: any): string[] => body.items.map((i: any) => i.name);
async function summary(c: Ctx, branch: string): Promise<any> {
  const r = await c.owner.get('/products/summary', at(branch));
  expect(r.statusCode, r.body).toBe(200);
  return JSON.parse(r.body);
}

describe('search', () => {
  it('puts an exact barcode match first, then name, option value, barcode and extra-detail matches', async () => {
    const c = await setup();
    await simple(c, 'Nail', '1', { barcode: 'N1' });
    await simple(c, 'Shelf', '1', { details: [{ label: 'Material', value: 'ringwood' }] });
    await simple(c, 'Table', '1', { barcode: 'X-RING-1' });
    const chair = await addProduct(c, { name: 'Chair', optionNames: ['Style'] });
    await addStock(c, c.main, await addVariant(c, chair, { options: ['Ring-Style'] }), { packs: '1' });
    await simple(c, 'Ring stand', '1');
    await simple(c, 'Lamp', '1', { barcode: 'ring' });

    const body = await list(c, c.main, { search: 'ring' });
    expect(namesOf(body)).toEqual(['Lamp', 'Ring stand', 'Chair', 'Table', 'Shelf']);
    expect(body.total).toBe(5);
    expect(body.items.map((i: any) => i.matchedBarcode)).toEqual([true, false, false, false, false]);
  });

  it('finds a product when every word matches somewhere: name, options, barcode or details, in any order', async () => {
    const c = await setup();
    const shoe = await addProduct(c, { name: 'Running shoe', optionNames: ['Size', 'Colour'] });
    await addStock(c, c.main, await addVariant(c, shoe, { options: ['9', 'White'] }), { packs: '1' });
    await simple(c, 'River', '1', { details: [{ label: 'Author', value: 'Meera Nair' }] });
    await simple(c, 'River stone', '1');

    expect(namesOf(await list(c, c.main, { search: '9 white' }))).toEqual(['Running shoe']);
    expect(namesOf(await list(c, c.main, { search: 'shoe  running' }))).toEqual(['Running shoe']);
    expect(namesOf(await list(c, c.main, { search: 'river meera' }))).toEqual(['River']);
    expect(namesOf(await list(c, c.main, { search: 'river white' }))).toEqual([]);
    // A word found in the name or an option counts for more than one inside a barcode, also under Newest first.
    const walking = await addProduct(c, { name: 'Walking shoe', optionNames: ['Size'] });
    await addStock(c, c.main, await addVariant(c, walking, { options: ['6'], barcode: '8909' }), { packs: '1' });
    expect(namesOf(await list(c, c.main, { search: 'shoe 9', sort: 'added' }))).toEqual(['Running shoe', 'Walking shoe']);
    // The text as typed stands first: "Nail 5" before "Nail 15", which sorts before it by name.
    await simple(c, 'Nail 15', '1');
    await simple(c, 'Nail 5', '1');
    expect(namesOf(await list(c, c.main, { search: 'nail 5' }))).toEqual(['Nail 5', 'Nail 15']);
    // A name with every word stands before a match in several places.
    expect(namesOf(await list(c, c.main, { search: 'stone river' }))).toEqual(['River stone']);
  });

  it('treats % and _ in a search as plain characters', async () => {
    const c = await setup();
    await simple(c, 'Rice 100% pure', '1');
    await simple(c, 'Rice 1000 pure', '1');
    await simple(c, 'snack_mix', '1');
    await simple(c, 'snackXmix', '1');

    expect(namesOf(await list(c, c.main, { search: '100%' }))).toEqual(['Rice 100% pure']);
    expect(namesOf(await list(c, c.main, { search: '_' }))).toEqual(['snack_mix']);
    expect(namesOf(await list(c, c.main, { search: '%' }))).toEqual(['Rice 100% pure']);
    expect(namesOf(await list(c, c.main, { search: '\\' }))).toEqual([]);
  });

  it('refuses a search longer than 120 characters', async () => {
    const c = await setup();
    const r = await c.owner.get(`/products?sort=name&offset=0&search=${'a'.repeat(121)}`, at(c.main));
    expect(r.statusCode).toBe(400);
  });
});

describe('status and tiles', () => {
  it('marks a product low when one size is low, and counts it once in the tile', async () => {
    const c = await setup();
    const shoe = await addProduct(c, { name: 'Running shoe', optionNames: ['Size'] });
    const six = await addVariant(c, shoe, { options: ['6'], sort: 1 });
    const seven = await addVariant(c, shoe, { options: ['7'], sort: 2 });
    await addStock(c, c.main, six, { packs: '4' });
    await addStock(c, c.main, seven, { packs: '20' });
    const hat = await addProduct(c, { name: 'Hat', optionNames: ['Size'] });
    await addStock(c, c.main, await addVariant(c, hat, { options: ['S'], sort: 1 }), { packs: '1' });
    await addStock(c, c.main, await addVariant(c, hat, { options: ['M'], sort: 2 }), { packs: '2' });
    await simple(c, 'Mug', '20');

    const low = await list(c, c.main, { status: 'low' });
    expect(namesOf(low)).toEqual(['Hat', 'Running shoe']);
    expect(low.items[1].lowCount).toBe(1);
    expect(low.items[0].lowCount).toBe(2);
    expect(low.items[1].variants.map((v: any) => v.status)).toEqual(['low', 'ok']);
    expect((await summary(c, c.main)).lowOrOut).toBe(low.total);
  });

  it('excludes expired stock from status but not from the quantity on hand', async () => {
    const c = await setup();
    const yesterday = '2026-12-22';
    const milk = await addProduct(c, { name: 'Milk', tracks: true });
    await addStock(c, c.main, await addVariant(c, milk), { packs: '3', expiry: yesterday });
    const bread = await addProduct(c, { name: 'Bread', tracks: true });
    const loaf = await addVariant(c, bread);
    await addStock(c, c.main, loaf, { packs: '2', expiry: yesterday });
    await addStock(c, c.main, loaf, { packs: '10', expiry: '2027-02-01' });

    const body = await list(c, c.main);
    const [bread2, milk2] = [body.items[0], body.items[1]];
    expect(milk2.name).toBe('Milk');
    expect(milk2.variants[0]).toMatchObject({ stock: { packs: '3', loose: '0' }, status: 'out' });
    expect(milk2.expiry).toBe('expired');
    expect(bread2.variants[0]).toMatchObject({ stock: { packs: '12', loose: '0' }, status: 'ok' });
    expect(bread2.earliestExpiry).toBe(yesterday);
    expect(bread2.expiry).toBe('expired');
  });

  it("judges expiry by the shop's date", async () => {
    // Auckland is on 24 December at the fixed time, so a batch dated 23 December is already expired there.
    const c = await setup('list-nz', 'Pacific/Auckland');
    await simple(c, 'Yoghurt', '8', { tracks: true, expiry: '2026-12-23' });
    await simple(c, 'Cheese', '8', { tracks: true, expiry: '2026-12-24' });

    const body = await list(c, c.main);
    expect(body.items.map((i: any) => [i.name, i.variants[0].status, i.expiry])).toEqual([
      ['Cheese', 'ok', 'expiring'],
      ['Yoghurt', 'out', 'expired'],
    ]);
    expect(namesOf(await list(c, c.main, { status: 'expiring' }))).toEqual(['Cheese', 'Yoghurt']);
  });

  it("uses the product's own low level, else the shop's", async () => {
    const c = await setup();
    await simple(c, 'Own', '3', { level: '2' });
    await simple(c, 'Shop', '3');
    await simple(c, 'Own high', '8', { level: '10' });

    const body = await list(c, c.main, { status: 'low' });
    expect(namesOf(body)).toEqual(['Own high', 'Shop']);
  });
});

describe('totals', () => {
  it('values stock at selling price: packs x price + loose x piece price', async () => {
    const c = await setup();
    const rope = await addProduct(c, { name: 'Rope', packSize: '10', pieceUnit: 'm' });
    await addStock(c, c.main, await addVariant(c, rope, { price: '100.00' }), { packs: '2', loose: '3.5' });
    await addStock(c, c.main, await addVariant(c, rope, { price: '50.00', piece: '12.25', sort: 2, options: [] }), { loose: '1' });
    const nails = await addProduct(c, { name: 'Nails' });
    await addStock(c, c.main, await addVariant(c, nails, { price: '1.50' }), { packs: '4' });
    // 10.00 over 3 pieces is 3.33 a piece, rounded to 2 places, so 1 piece is 3.33.
    const thread = await addProduct(c, { name: 'Thread', packSize: '3', pieceUnit: 'm' });
    await addStock(c, c.main, await addVariant(c, thread, { price: '10.00' }), { loose: '1' });

    // 2 x 100 + 3.5 x 10 = 235.00; 12.25; 4 x 1.50 = 6.00; 3.33
    expect((await summary(c, c.main)).stockValue).toBe('256.58');
  });

  it("counts only the active branch's stock", async () => {
    const c = await setup();
    const pen = await addProduct(c, { name: 'Pen' });
    await addStock(c, c.second, await addVariant(c, pen, { price: '10.00' }), { packs: '6' });

    expect(namesOf(await list(c, c.main, { status: 'low' }))).toEqual(['Pen']);
    expect(await summary(c, c.main)).toEqual({ products: 1, stockValue: '0.00', lowOrOut: 1, expiring: 0, short: 0 });
    expect(await summary(c, c.second)).toEqual({ products: 1, stockValue: '60.00', lowOrOut: 0, expiring: 0, short: 0 });
    const body = await list(c, c.second);
    expect(body.items[0].variants[0]).toMatchObject({ stock: { packs: '6', loose: '0' }, status: 'ok' });
  });

  it('answers an empty shop with 0.00 and zero counts', async () => {
    const c = await setup();
    expect(await summary(c, c.main)).toEqual({ products: 0, stockValue: '0.00', lowOrOut: 0, expiring: 0, short: 0 });
    expect(await list(c, c.main)).toEqual({ total: 0, items: [] });
  });

  it('reads a closed branch', async () => {
    const c = await setup();
    await simple(c, 'Salt', '2');
    await q('update branch set is_open = false where id = $1', [c.main]);
    expect(namesOf(await list(c, c.main))).toEqual(['Salt']);
    expect((await summary(c, c.main)).products).toBe(1);
  });
});

describe('sorting', () => {
  it('sorts by added, name, stock and expiry, with a stable order for ties', async () => {
    const c = await setup();
    const bee = await addProduct(c, { name: 'Bee', tracks: true, createdAt: '2026-01-01T00:00:00Z' });
    await addStock(c, c.main, await addVariant(c, bee), { packs: '5', expiry: '2027-01-10' });
    const ant = await addProduct(c, { name: 'ant', tracks: true, createdAt: '2026-01-02T00:00:00Z' });
    await addStock(c, c.main, await addVariant(c, ant), { packs: '1', expiry: '2027-01-05' });
    // Cat and Dog were added in the same instant, so the name decides their order. Dog has no stock.
    const cat = await addProduct(c, { name: 'Cat', createdAt: '2026-01-03T00:00:00Z' });
    await addStock(c, c.main, await addVariant(c, cat), { packs: '1' });
    const dog = await addProduct(c, { name: 'Dog', tracks: true, createdAt: '2026-01-03T00:00:00Z' });
    await addVariant(c, dog);

    expect(namesOf(await list(c, c.main, { sort: 'added' }))).toEqual(['Cat', 'Dog', 'ant', 'Bee']);
    expect(namesOf(await list(c, c.main, { sort: 'name' }))).toEqual(['ant', 'Bee', 'Cat', 'Dog']);
    expect(namesOf(await list(c, c.main, { sort: 'stock' }))).toEqual(['Dog', 'ant', 'Cat', 'Bee']);
    expect(namesOf(await list(c, c.main, { sort: 'expiry' }))).toEqual(['ant', 'Bee', 'Cat', 'Dog']);
  });

  it('sorts stock by packs, with loose pieces counted as part of a pack', async () => {
    const c = await setup();
    const big = await addProduct(c, { name: 'Big', packSize: '10', pieceUnit: 'm' });
    await addStock(c, c.main, await addVariant(c, big), { packs: '1', loose: '5' }); // 1.5 packs
    const small = await addProduct(c, { name: 'Small', packSize: '10', pieceUnit: 'm' });
    await addStock(c, c.main, await addVariant(c, small), { packs: '1', loose: '2' }); // 1.2 packs
    expect(namesOf(await list(c, c.main, { sort: 'stock' }))).toEqual(['Small', 'Big']);
  });

  it('pages never repeat or skip a product', async () => {
    const c = await setup();
    for (let i = 0; i < 120; i++) await simple(c, `Item ${String(i).padStart(3, '0')}`, String(i % 4));
    const seen: string[] = [];
    for (const offset of [0, 50, 100]) seen.push(...namesOf(await list(c, c.main, { sort: 'stock', offset })));
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect((await list(c, c.main, { sort: 'stock', offset: 100 })).total).toBe(120);
  });
});

describe('extra details and labels', () => {
  it('lists labels most used first, spelled as most often, from this shop only', async () => {
    const c = await setup();
    await addProduct(c, { name: 'A', details: [{ label: 'Brand', value: 'x' }, { label: 'Rack', value: '1' }] });
    await addProduct(c, { name: 'B', details: [{ label: 'Brand', value: 'y' }, { label: 'Material', value: 'z' }] });
    await addProduct(c, { name: 'C', details: [{ label: 'brand', value: 'w' }, { label: 'Material', value: 'v' }] });
    const other = await setup('list-other');
    await addProduct(other, { name: 'Secret', details: [{ label: 'Secret label', value: 's' }] });

    const r = await c.owner.get('/product-details/labels', at(c.main));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ items: ['Brand', 'Material', 'Rack'] });
  });

  it('orders labels with the name order: accents beside their letters, Latin before Hindi', async () => {
    const c = await setup('list-label-order');
    await addProduct(c, { name: 'One', details: [{ label: 'Zebra', value: '1' }, { label: 'apple', value: '1' }] });
    await addProduct(c, { name: 'Two', details: [{ label: 'Éclair', value: '2' }, { label: 'मसाला', value: '2' }] });
    const r = await c.owner.get('/product-details/labels', at(c.main));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ items: ['apple', 'Éclair', 'Zebra', 'मसाला'] });
  });
});

describe('permissions', () => {
  it('refuses the list, summary and labels to someone without stock.view', async () => {
    const c = await setup('list-perm');
    await seedStaff(c.shopId, { userId: 'nobody', perms: [], branchIds: [c.main] });
    const nobody = await loginAs(app, 'list-perm', 'nobody');
    for (const url of ['/products?sort=name&offset=0', '/products/summary', '/product-details/labels']) {
      const r = await nobody.get(url, at(c.main));
      expect(r.statusCode, url).toBe(403);
      expect(JSON.parse(r.body).error.code).toBe('FORBIDDEN');
    }
  });
});

describe('plan for a shop whose rows are newer than the last ANALYZE', () => {
  // Autovacuum is off on the three tables while the test loads a shop, so the statistics stay as they were before it.
  const AUTOVACUUM_TABLES = ['product', 'variant', 'stock_batch'];
  const setAutovacuum = async (on: boolean) => {
    for (const t of AUTOVACUUM_TABLES) {
      await q(on ? `alter table ${t} reset (autovacuum_enabled)` : `alter table ${t} set (autovacuum_enabled = false)`);
    }
  };

  it('answers the list, a search, both filters and the summary with 200 for a 2,000-product shop loaded after the last ANALYZE', async () => {
    await setAutovacuum(false);
    try {
      const other = await setup('list-stats');
      await simple(other, 'Old', '2');
      await q('analyze product, variant, stock_batch');
      const c = await setup('list-fresh');
      await q(
        `insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select $1, 'Item ' || g, $2, 5, (g % 2 = 0) from generate_series(1, 2000) g`,
        [c.shopId, c.units.pcs],
      );
      await q(
        `insert into variant (shop_id, product_id, price, barcode, sort_order)
         select $1, p.id, 10 + (abs(hashtext(p.name)) % 90), 'BC' || p.name || '-' || v.n, v.n from product p cross join generate_series(1, 4) v(n) where p.shop_id = $1`,
        [c.shopId],
      );
      await q(
        `insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty)
         select $1, $2, v.id, seed_delivery($1, $2, v.id), current_date + ((v.sort_order * 7 + g * 13) % 90 - 20), (v.sort_order * 3 + g) % 25 from variant v cross join generate_series(1, 2) g where v.shop_id = $1`,
        [c.shopId, c.main],
      );
      for (const url of [
        '/products?sort=added&offset=0',
        '/products?search=Item%201&sort=name&offset=0',
        '/products?search=i%20t%20e%20m%201%20it%20te%20em&sort=name&offset=0', // eight words, the most that are looked at
        '/products?status=low&sort=stock&offset=0',
        '/products?status=expiring&sort=expiry&offset=0',
        '/products/summary',
      ]) {
        const r = await c.owner.get(url, at(c.main));
        expect(r.statusCode, url).toBe(200);
      }
    } finally {
      await setAutovacuum(true);
    }
  }, 120_000);

  it('sets the plan for one transaction only: the next transaction on the same connection plans as before', async () => {
    const client = await appPool.connect();
    try {
      await drizzle(client, { schema }).transaction((tx) => planWholeShop(tx));
      // Read in a new transaction on the same connection: the settings are back to their defaults.
      expect((await client.query('show enable_nestloop')).rows[0]).toEqual({ enable_nestloop: 'on' });
      expect((await client.query('show jit')).rows[0]).toEqual({ jit: 'on' });
    } finally {
      client.release();
    }
  });
});

describe('summary route', () => {
  it('answers /products/summary and not the product with the id "summary"', async () => {
    const c = await setup();
    await simple(c, 'Salt', '2');
    const r = await c.owner.get('/products/summary', at(c.main));
    expect(r.statusCode).toBe(200);
    expect(Object.keys(JSON.parse(r.body)).sort()).toEqual(['expiring', 'lowOrOut', 'products', 'short', 'stockValue']);
  });
});

describe('queries', () => {
  it('fills a full page with the same number of queries as a single product', async () => {
    const c = await setup();
    for (let i = 0; i < 50; i++) {
      const id = await addProduct(c, { name: `Item ${i}`, tracks: true });
      for (let k = 0; k < 4; k++) await addStock(c, c.main, await addVariant(c, id, { sort: k + 1, options: [`${k}`] }), { packs: '2', expiry: '2027-01-01' });
    }
    // Only the fields of the first page are read by the client, so the count is taken per request.
    const count = async (qs: ListQuery) => {
      const spy = vi.spyOn(pg.Client.prototype, 'query');
      try {
        const body = await list(c, c.main, qs);
        return { body, queries: spy.mock.calls.length };
      } finally {
        spy.mockRestore();
      }
    };
    const full = await count({ sort: 'name' });
    const single = await count({ sort: 'name', search: 'Item 49' });
    expect(full.body.items).toHaveLength(50);
    expect(single.body.items).toHaveLength(1);
    expect(full.queries).toBe(single.queries);
  });
});

describe('archived rows, categories and totals', () => {
  it('leaves an archived variant out of the list, the value and the tiles, though it still has stock', async () => {
    const c = await setup('list-archived-variant');
    const { id, variant: live } = await simple(c, 'Kept', '20', { price: '10.00' });
    const removed = await addVariant(c, id, { price: '100.00', sort: 2, options: ['Big'] });
    await q('update variant set archived_at = now() where id = $1', [removed]);
    await addStock(c, c.main, removed, { packs: '0' });
    const body = await list(c, c.main, { sort: 'name' });
    expect(body.items[0].variants.map((v: any) => v.id)).toEqual([live]);
    const tiles = await summary(c, c.main);
    expect(tiles.stockValue).toBe('200.00');
    expect(tiles.lowOrOut).toBe(0);
  });

  it('leaves an archived product out of the list, the value and the tiles, though it still has stock', async () => {
    const c = await setup('list-archived-product');
    await simple(c, 'Live', '20', { price: '10.00' });
    const gone = await simple(c, 'Gone', '5', { price: '100.00' });
    await q('update product set archived_at = now(), unit_id = null, pack_size = null, piece_unit_id = null where id = $1', [gone.id]);
    expect(namesOf(await list(c, c.main, { sort: 'name' }))).toEqual(['Live']);
    const tiles = await summary(c, c.main);
    expect(tiles.products).toBe(1);
    expect(tiles.stockValue).toBe('200.00');
    expect(tiles.lowOrOut).toBe(0);
  });

  it('filters by category, and an unknown category gives no items', async () => {
    const c = await setup('list-category');
    const [{ id: dairy }] = await q("insert into category (shop_id, name, sort_order) values ($1, 'Dairy', 1) returning id", [c.shopId]);
    const milk = await simple(c, 'Milk', '3');
    await simple(c, 'Rice', '3');
    await q('update product set category_id = $2 where id = $1', [milk.id, dairy]);
    expect(namesOf(await list(c, c.main, { categoryId: dairy }))).toEqual(['Milk']);
    expect((await list(c, c.main, { categoryId: '00000000-0000-4000-8000-000000000000' })).items).toEqual([]);
  });

  it('counts the total when the page is past the last one: 50 products at offset 50, and 51 products over two pages', async () => {
    const c = await setup('list-count');
    for (let i = 0; i < 50; i++) await simple(c, `Item ${String(i).padStart(2, '0')}`, '1');
    const past = await list(c, c.main, { sort: 'name', offset: 50 });
    expect(past.items).toEqual([]);
    expect(past.total).toBe(50);

    await simple(c, 'Item 50', '1');
    const first = await list(c, c.main, { sort: 'name' });
    expect(first.items).toHaveLength(50);
    expect(first.total).toBe(51);
    const second = await list(c, c.main, { sort: 'name', offset: 50 });
    expect(namesOf(second)).toEqual(['Item 50']);
    expect(second.total).toBe(51);
  });
});

describe('name order', () => {
  it('sorts names as a reader does: accents beside their letters, Latin before Hindi', async () => {
    const c = await setup('list-collate');
    for (const name of ['Zebra', 'apple', 'Éclair', 'मसाला']) await simple(c, name, '1');
    expect(namesOf(await list(c, c.main, { sort: 'name' }))).toEqual(['apple', 'Éclair', 'Zebra', 'मसाला']);
  });
});

describe('agrees with stock-rules and decimal on random products', () => {
  it(`compares 200 random products, seed ${SEED}, for every sort and filter`, async () => {
    const c = await setup('list-random', 'Pacific/Auckland');
    console.log(`product-list random seed: ${SEED}`);
    let a = SEED >>> 0;
    const rand = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const pick = <T,>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const today = todayIn('Pacific/Auckland');
    const dayOffset = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const sizes = ['2', '6', '10', '12.5', '1.5', '100'];

    type RefVariant = { price: bigint; piece: bigint | null; batches: BatchQty[] };
    type RefProduct = { id: string; name: string; tracks: boolean; size: bigint | null; level: bigint | null; created: number; variants: RefVariant[] };
    const refs: RefProduct[] = [];

    for (let i = 0; i < 200; i++) {
      const packed = rand() < 0.5;
      const size = packed ? pick(sizes) : null;
      const tracks = rand() < 0.6;
      const level = rand() < 0.4 ? pick(['2', '8.5', '0']) : null;
      const created = int(0, 6);
      const count = int(1, 3);
      const name = `${pick(['alpha', 'Beta', 'gamma', 'DELTA', 'Epsilon'])} ${i}`;
      const id = await addProduct(c, {
        name,
        tracks,
        packSize: size,
        pieceUnit: packed ? 'm' : undefined,
        level,
        optionNames: count > 1 ? ['Size'] : [],
        createdAt: `2026-01-0${created + 1}T00:00:00Z`,
      });
      const variants: RefVariant[] = [];
      for (let k = 0; k < count; k++) {
        const priceText = `${int(1, 500)}.${pick(['00', '50', '25', '99'])}`;
        const pieceText = packed && rand() < 0.3 ? `${int(1, 50)}.${pick(['00', '25'])}` : null;
        const variantId = await addVariant(c, id, { options: count > 1 ? [`V${k}`] : [], price: priceText, piece: pieceText, sort: k + 1 });
        const batches: BatchQty[] = [];
        for (let b = 0; b < int(0, 3); b++) {
          const packs = String(int(0, 4));
          const loose = packed && rand() < 0.5 ? formatQty(parseQty(`${int(0, 9)}.${String(int(0, 999)).padStart(3, '0')}`)) : '0';
          const expiry = pick<string | null>([dayOffset(-6), dayOffset(-1), dayOffset(0), dayOffset(3), dayOffset(c.soon), dayOffset(c.soon + 1), dayOffset(30), null]);
          await addStock(c, c.main, variantId, { packs, loose, expiry });
          batches.push({ packs: parseQty(packs), loose: parseQty(loose), expiryDate: expiry });
        }
        variants.push({ price: parseMoney(priceText), piece: pieceText === null ? null : parseMoney(pieceText), batches });
      }
      refs.push({ id, name, tracks, size: size === null ? null : parseQty(size), level: level === null ? null : parseQty(level), created, variants });
    }

    // Cases a random draw can miss: stock exactly at the level, a batch dated today, and one dated exactly at the warning limit.
    const boundary: [name: string, tracks: boolean, level: string | null, packs: string, expiry: string | null][] = [
      ['Boundary level', false, '3', '3', null],
      ['Boundary today', true, null, '2', today],
      ['Boundary limit', true, null, '2', dayOffset(c.soon)],
    ];
    for (const [name, tracks, level, packs, expiry] of boundary) {
      const id = await addProduct(c, { name, tracks, level, createdAt: '2026-01-01T00:00:00Z' });
      const variantId = await addVariant(c, id, { price: '10.00' });
      await addStock(c, c.main, variantId, { packs, expiry });
      refs.push({
        id,
        name,
        tracks,
        size: null,
        level: level === null ? null : parseQty(level),
        created: 0,
        variants: [{ price: parseMoney('10.00'), piece: null, batches: [{ packs: parseQty(packs), loose: 0n, expiryDate: expiry }] }],
      });
    }

    const [settings] = await q('select low_stock_level as level from shop_settings where shop_id = $1', [c.shopId]);
    const shopLevel = parseQty(settings.level);
    const soon = c.soon;

    type Ref = { id: string; name: string; created: number; low: number; out: number; earliest: string | null; expiry: string; stockKey: bigint; variants: { packs: string; loose: string; status: string }[] };
    const reference = (p: RefProduct): Ref => {
      const sizeT = p.size ?? 1000n;
      const statuses = p.variants.map((v) => stockStatus(sellable(v.batches, p.tracks, today), p.size, p.level ?? shopLevel));
      const dated = p.variants.flatMap((v) => v.batches.filter((b) => b.packs + b.loose > 0n).map((b) => b.expiryDate)).filter((d): d is string => d !== null);
      const earliest = p.tracks && dated.length > 0 ? dated.reduce((x, y) => (y < x ? y : x)) : null;
      let stockKey = 0n;
      for (const v of p.variants) {
        const packs = v.batches.reduce((s, b) => s + b.packs, 0n);
        const loose = v.batches.reduce((s, b) => s + b.loose, 0n);
        stockKey += packs * 1000n + divideRound(loose * 1_000_000n, sizeT);
      }
      return {
        id: p.id,
        name: p.name,
        created: p.created,
        low: statuses.filter((s) => s === 'low').length,
        out: statuses.filter((s) => s === 'out').length,
        earliest,
        expiry: expiryStatus(earliest, p.tracks, today, soon),
        stockKey,
        variants: p.variants.map((v, i) => {
          const packs = v.batches.reduce((s, b) => s + b.packs, 0n);
          const loose = v.batches.reduce((s, b) => s + b.loose, 0n);
          return { packs: formatQty(packs), loose: formatQty(loose), status: statuses[i]! };
        }),
      };
    };
    const refById = new Map(refs.map((p) => [p.id, reference(p)]));
    const all = [...refById.values()];

    // The data must reach every case, or the comparison could pass while never testing one.
    const statuses = new Set(all.flatMap((r) => r.variants.map((v) => v.status)));
    expect([...statuses].sort()).toEqual(['low', 'ok', 'out']);
    expect(new Set(all.map((r) => r.expiry)).size).toBe(4);
    expect(refs.some((p) => p.variants.some((v) => v.piece !== null))).toBe(true);
    expect(refs.some((p) => p.variants.some((v) => v.batches.some((b) => b.loose > 0n)))).toBe(true);
    const bySource = (name: string) => refById.get(refs.find((p) => p.name === name)!.id)!;
    expect(bySource('Boundary level').variants[0]!.status).toBe('low');
    expect(bySource('Boundary today').earliest).toBe(today);
    expect(bySource('Boundary limit').earliest).toBe(dayOffset(c.soon));
    expect(bySource('Boundary limit').expiry).toBe('expiring');

    // Stock value at selling price, every variant's on-hand stock, expired included.
    let valueText = '0.00';
    let total = 0n;
    for (const p of refs) {
      const sizeT = p.size ?? 1000n;
      for (const v of p.variants) {
        const packsT = v.batches.reduce((s, b) => s + b.packs, 0n);
        const looseT = v.batches.reduce((s, b) => s + b.loose, 0n);
        const piece = piecePrice(v.price, sizeT, v.piece);
        total += divideRound(v.price * packsT + piece * looseT, 1000n);
      }
    }
    valueText = formatMoney(total);

    const expiring = (r: Ref) => r.expiry === 'expiring' || r.expiry === 'expired';
    const lowOrOut = (r: Ref) => r.low + r.out > 0;
    const byName = (x: Ref, y: Ref) => (x.name.toLowerCase() < y.name.toLowerCase() ? -1 : x.name.toLowerCase() > y.name.toLowerCase() ? 1 : x.id < y.id ? -1 : 1);
    const sorts: Record<string, (x: Ref, y: Ref) => number> = {
      added: (x, y) => y.created - x.created || byName(x, y),
      name: byName,
      stock: (x, y) => (x.stockKey < y.stockKey ? -1 : x.stockKey > y.stockKey ? 1 : byName(x, y)),
      // Soonest first, undated last.
      expiry: (x, y) => {
        if (x.earliest === null || y.earliest === null) {
          if (x.earliest === y.earliest) return byName(x, y);
          return x.earliest === null ? 1 : -1;
        }
        if (x.earliest !== y.earliest) return x.earliest < y.earliest ? -1 : 1;
        return byName(x, y);
      },
    };
    const filters: [string, ((r: Ref) => boolean) | undefined, 'low' | 'expiring' | undefined][] = [
      ['none', undefined, undefined],
      ['low', lowOrOut, 'low'],
      ['expiring', expiring, 'expiring'],
    ];

    for (const [sortName, cmp] of Object.entries(sorts)) {
      for (const [filterName, keep, status] of filters) {
        const expected = all.filter((r) => (keep ? keep(r) : true)).sort(cmp);
        const got: any[] = [];
        for (let offset = 0; ; offset += 50) {
          const body = await list(c, c.main, { sort: sortName, status, offset });
          expect(body.total, `${sortName}/${filterName} total`).toBe(expected.length);
          got.push(...body.items);
          if (offset + 50 >= body.total) break;
        }
        expect(got.map((i) => i.id), `${sortName}/${filterName} order`).toEqual(expected.map((r) => r.id));
        for (const [i, item] of got.entries()) {
          const r = refById.get(item.id)!;
          expect({ low: item.lowCount, out: item.outCount, earliest: item.earliestExpiry, expiry: item.expiry, variants: item.variants.map((v: any) => ({ packs: v.stock.packs, loose: v.stock.loose, status: v.status })) }, `${sortName}/${filterName} row ${i}`).toEqual({
            low: r.low,
            out: r.out,
            earliest: r.earliest,
            expiry: r.expiry,
            variants: r.variants,
          });
        }
      }
    }

    const s = await summary(c, c.main);
    expect(s).toEqual({ products: all.length, stockValue: valueText, lowOrOut: all.filter(lowOrOut).length, expiring: all.filter(expiring).length, short: 0 });
  }, 60_000);
});

describe('sold without stock', () => {
  const short = (c: Ctx, branch: string, variantId: string, packs: string, loose = '0') =>
    q('insert into stock (shop_id, branch_id, variant_id, short_qty, short_loose) values ($1, $2, $3, $4, $5)', [c.shopId, branch, variantId, packs, loose]);

  it('has its own filter and tile, per branch, and leaves the status to what can be sold', async () => {
    const c = await setup('list-short');
    const gone = await simple(c, 'Gone', '0');
    await short(c, c.main, gone.variant, '2');
    const boxes = await simple(c, 'Boxes', '0', { packSize: '100', pieceUnit: 'pcs', loose: '40' });
    await short(c, c.main, boxes.variant, '1');
    const pieces = await simple(c, 'Pieces', '20', { packSize: '10', pieceUnit: 'pcs' });
    await short(c, c.main, pieces.variant, '0', '2.5');
    await simple(c, 'Fine', '20');
    const elsewhere = await simple(c, 'Elsewhere', '20');
    await short(c, c.second, elsewhere.variant, '1');

    const body = await list(c, c.main, { status: 'short', sort: 'name' });
    expect(namesOf(body)).toEqual(['Boxes', 'Gone', 'Pieces']);
    expect(body.items.map((i: any) => [i.variants[0].short, i.variants[0].status])).toEqual([
      [{ packs: '1', loose: '0' }, 'low'],
      [{ packs: '2', loose: '0' }, 'out'],
      [{ packs: '0', loose: '2.5' }, 'ok'],
    ]);
    expect(await summary(c, c.main)).toMatchObject({ short: 3, lowOrOut: 2 });
    expect(await summary(c, c.second)).toMatchObject({ short: 1 });
    expect((await list(c, c.main, { sort: 'name' })).items.find((i: any) => i.name === 'Fine').variants[0].short).toEqual({ packs: '0', loose: '0' });

    const detail = JSON.parse((await c.owner.get(`/products/${boxes.id}`, at(c.main))).body);
    expect(detail.variants[0].short).toEqual({ packs: '1', loose: '0' });
    expect(JSON.parse((await c.owner.get(`/products/${boxes.id}`, at(c.second))).body).variants[0].short).toEqual({ packs: '0', loose: '0' });
  });

  it('counts a product once, and never an archived option, an archived product or an uncounted one', async () => {
    const c = await setup('list-short-hidden');
    const two = await simple(c, 'Two options', '0', { optionNames: ['Size'], options: ['S'] });
    const big = await addVariant(c, two.id, { options: ['L'], sort: 2 });
    await short(c, c.main, two.variant, '1');
    await short(c, c.main, big, '1');
    const archivedOption = await simple(c, 'Old option', '20', { optionNames: ['Size'], options: ['S'] });
    const old = await addVariant(c, archivedOption.id, { options: ['L'], sort: 2 });
    await q('update variant set archived_at = now() where id = $1', [old]);
    await short(c, c.main, old, '1');
    const archived = await simple(c, 'Gone', '0');
    await short(c, c.main, archived.variant, '1');
    await q('update product set archived_at = now(), unit_id = null where id = $1', [archived.id]);
    const uncounted = await simple(c, 'Repair', '0');
    await short(c, c.main, uncounted.variant, '1');
    await q('update product set counts_stock = false where id = $1', [uncounted.id]);

    expect(namesOf(await list(c, c.main, { status: 'short' }))).toEqual(['Two options']);
    expect(await summary(c, c.main)).toMatchObject({ short: 1 });
  });
});
