import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { HEADINGS, IMPORT_TEMPLATE } from '../src/import.ts';
import { asSuperuser, holdTransaction, loginAs, resetDb, seedShop, seedStaff, untilBlocked, type Client, type Reply } from './helpers.ts';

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
type Ctx = { slug: string; shopId: string; main: string; second: string; units: Record<string, string>; owner: Client };
let ctx: Ctx;

async function setup(slug = 'import-a'): Promise<Ctx> {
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
    units: Object.fromEntries(rows.map((r) => [r.name as string, r.id as string])),
    owner: await loginAs(app, slug, 'owner'),
  };
}

const at = (branch: string) => ({ 'x-branch-id': branch });
// The one message an import refused for its file's problems gets: the rows come from the preview.
const CHANGED = 'Nothing was imported. The shop changed since the file was checked.';
const CSV = { 'content-type': 'text/csv' };
const row = (values: Record<string, string>) => HEADINGS.map((h) => values[h] ?? '').join(',');
const csvOf = (...lines: string[]) => [HEADINGS.join(','), ...lines].join('\n');

const preview = (c: Client, body: string, branch = ctx.main): Promise<Reply> => c.post('/products/import/preview', body, { ...CSV, ...at(branch) });
const importFile = (c: Client, body: string | Buffer, key = randomUUID(), branch = ctx.main): Promise<Reply> =>
  c.post(`/products/import?key=${key}`, body, { ...CSV, ...at(branch) });

const productCount = async () => (await asSuperuser('select count(*)::int as n from product where shop_id = $1', [ctx.shopId]))[0]!.n as number;

async function listed(c: Client, branch: string) {
  const res = await c.get('/products?sort=name&offset=0', at(branch));
  expect(res.statusCode).toBe(200);
  return res.json().items as { name: string; categoryName: string | null; variants: { stock: { packs: string } }[] }[];
}

const oneRice = (over: Record<string, string> = {}) => csvOf(row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'GST rate': '5', ...over }));

beforeEach(async () => {
  ctx = await setup();
});

describe('previewing an import', () => {
  it('writes nothing', async () => {
    const res = await preview(ctx.owner, oneRice());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ products: 1, variants: 1, newCategories: [], errors: [] });
    expect(await productCount()).toBe(0);
  });

  it('lists every problem with its row, and keeps the rows that are fine', async () => {
    const body = csvOf(
      row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'GST rate': '5' }),
      row({ Name: 'Sugar', Unit: 'bag', 'Sell price': '60', 'GST rate': '5' }),
      row({ Name: 'Salt', Unit: 'pcs', 'Sell price': '', 'GST rate': '5' }),
    );
    const res = await preview(ctx.owner, body);
    expect(res.statusCode).toBe(200);
    expect(res.json().errors.map((e: { row: number }) => e.row)).toEqual([3, 4]);
  });
});

describe('importing', () => {
  it('creates nothing when one row is bad, and answers IMPORT_INVALID with its row', async () => {
    const body = csvOf(
      row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'GST rate': '5' }),
      row({ Name: 'Sugar', Unit: 'bag', 'Sell price': '60', 'GST rate': '5' }),
    );
    const res = await importFile(ctx.owner, body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IMPORT_INVALID');
    expect(res.json().error.message).toBe(CHANGED);
    expect(await productCount()).toBe(0);
  });

  it('creates products, a new category and opening stock in the active branch only', async () => {
    await asSuperuser("insert into category (shop_id, name, sort_order) values ($1, 'Staples', 7)", [ctx.shopId]);
    const body = csvOf(row({ Name: 'Milk', Category: 'Dairy', Unit: 'pcs', 'Sell price': '30', 'Opening qty': '5', 'GST rate': '5', 'Tracks expiry': 'No' }));
    const res = await importFile(ctx.owner, body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ products: 1, variants: 1 });
    const inMain = await listed(ctx.owner, ctx.main);
    expect(inMain).toEqual([expect.objectContaining({ name: 'Milk', categoryName: 'Dairy' })]);
    expect(inMain[0]!.variants[0]!.stock.packs).toBe('5');
    expect((await listed(ctx.owner, ctx.second))[0]!.variants[0]!.stock.packs).toBe('0');
    const lists = await ctx.owner.get('/lists');
    expect(lists.json().categories.map((c: { name: string }) => c.name)).toContain('Dairy');
    const order = await asSuperuser('select name, sort_order from category where shop_id = $1 order by sort_order', [ctx.shopId]);
    expect(order).toEqual([{ name: 'Staples', sort_order: 7 }, { name: 'Dairy', sort_order: 8 }]);
    const logged = await asSuperuser('select notes from activity_log where shop_id = $1 and notes = $2', [ctx.shopId, 'Added Milk.']);
    expect(logged).toHaveLength(1);
  });

  it('refuses a key that was used in another branch, rather than replaying it', async () => {
    const key = randomUUID();
    expect((await importFile(ctx.owner, oneRice(), key, ctx.main)).statusCode).toBe(201);
    const res = await importFile(ctx.owner, oneRice({ Name: 'Sugar' }), key, ctx.second);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(await productCount()).toBe(1);
  });

  it('creates once when the same key is sent twice', async () => {
    const key = randomUUID();
    const first = await importFile(ctx.owner, oneRice(), key);
    const second = await importFile(ctx.owner, oneRice(), key);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(await productCount()).toBe(1);
  });

  it('stores a cell that starts with =, +, - or @ as plain text', async () => {
    const body = csvOf(
      row({ Name: '=SUM(A1)', Unit: 'pcs', 'Sell price': '10' }),
      row({ Name: '+Rice', Unit: 'pcs', 'Sell price': '10' }),
      row({ Name: '-Sugar', Unit: 'pcs', 'Sell price': '10' }),
      row({ Name: '@Tea', Unit: 'pcs', 'Sell price': '10' }),
    );
    expect((await importFile(ctx.owner, body)).statusCode).toBe(201);
    const names = (await listed(ctx.owner, ctx.main)).map((p) => p.name).sort();
    expect(names).toEqual(['+Rice', '-Sugar', '=SUM(A1)', '@Tea']);
  });

  it('imports 2,000 rows of one variant with opening stock', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => row({ Name: `Item ${String(i).padStart(4, '0')}`, Unit: 'pcs', 'Sell price': '10', 'Opening qty': '1', 'GST rate': '5' }));
    const res = await importFile(ctx.owner, csvOf(...lines));
    expect(res.statusCode).toBe(201);
    expect(await productCount()).toBe(2000);
  }, 120_000);

  it('answers a name taken after the preview with IMPORT_INVALID and its row, not a server error', async () => {
    const held = await holdTransaction([
      [
        'insert into product (id, shop_id, name, unit_id, gst_rate, tracks_expiry, option_names, details) values ($1, $2, $3, $4, $5, false, $6, $7)',
        [randomUUID(), ctx.shopId, 'Rice', ctx.units.pcs, '5', [], '[]'],
      ],
    ]);
    const body = csvOf(row({ Name: 'Sugar', Unit: 'pcs', 'Sell price': '60', 'GST rate': '5' }), row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'GST rate': '5' }));
    const pending = importFile(ctx.owner, body);
    await untilBlocked(1);
    await held.commit();
    const res = await pending;
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IMPORT_INVALID');
    expect(res.json().error.message).toBe(CHANGED);
    expect(await productCount()).toBe(1);
  });

  it('uses a category that someone else adds at the same moment, and does not make a second one', async () => {
    const held = await holdTransaction([
      ['insert into category (shop_id, name, sort_order) values ($1, $2, 99)', [ctx.shopId, 'Dairy']],
    ]);
    const pending = importFile(ctx.owner, oneRice({ Category: 'Dairy' }));
    await untilBlocked(1);
    await held.commit();
    expect((await pending).statusCode).toBe(201);
    const dairy = await asSuperuser("select id from category where shop_id = $1 and name = 'Dairy'", [ctx.shopId]);
    expect(dairy).toHaveLength(1);
    const used = await asSuperuser("select category_id from product where shop_id = $1 and name = 'Rice'", [ctx.shopId]);
    expect(used[0]!.category_id).toBe(dairy[0]!.id);
  });

  it('waits for a category that is being changed, then imports', async () => {
    const [{ id: dairy }] = await asSuperuser("insert into category (shop_id, name, sort_order) values ($1, 'Dairy', 50) returning id", [ctx.shopId]);
    const held = await holdTransaction([['select id from category where id = $1 for update', [dairy]]]);
    const pending = importFile(ctx.owner, oneRice({ Category: 'Dairy' }));
    await untilBlocked(1);
    await held.commit();
    expect((await pending).statusCode).toBe(201);
  });

  it('waits for a unit that is being changed, then imports', async () => {
    const held = await holdTransaction([['select id from unit where id = $1 for update', [ctx.units.kg]]]);
    const pending = importFile(ctx.owner, csvOf(row({ Name: 'Rice', Unit: 'kg', 'Sell price': '100', 'GST rate': '5' })));
    await untilBlocked(1);
    await held.commit();
    expect((await pending).statusCode).toBe(201);
  });

  it('answers BUSY, and creates nothing, when it is the one a deadlock aborts', async () => {
    // PostgreSQL aborts whichever session looks for the cycle first: each looks once, deadlock_timeout after its own wait
    // began. So the holder is told to look only after a minute, and the import must begin a wait after the cycle exists.
    // The import locks every unit in id order. A gate holds the second unit, where the import stops holding the first.
    // The holder, which has the highest unit, then asks for the first. Opening the gate sends the import on to the highest:
    // that wait closes the cycle. The app logs the reason, so a lock timeout (55P03) cannot pass for the deadlock.
    const logs: string[] = [];
    const logging = await buildApp({ logStream: new Writable({ write: (chunk, _encoding, done) => (logs.push(String(chunk)), done()) }) });
    const owner = await loginAs(logging, ctx.slug, 'owner');
    const ids = Object.values(ctx.units).sort();
    const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
    url.username = 'postgres';
    url.password = 'postgres';
    const holder = new pg.Client({ connectionString: url.toString() });
    await holder.connect();
    const gate = await holdTransaction([['select id from unit where id = $1 for update', [ids[1]]]]);
    try {
      await holder.query("set deadlock_timeout = '60s'");
      await holder.query('begin');
      await holder.query('select id from unit where id = $1 for update', [ids[ids.length - 1]]);
      const pending = importFile(owner, oneRice());
      await untilBlocked(1);
      const lowest = holder.query('select id from unit where id = $1 for update', [ids[0]]).then(
        () => 'got it',
        (error: { code?: string }) => error.code,
      );
      await untilBlocked(2);
      await gate.commit();
      const res = await pending;
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('BUSY');
      expect(logs.join('\n')).toContain('"reason":"40P01"');
      expect(await lowest).toBe('got it');
      await holder.query('commit');
    } finally {
      // Already committed unless something above failed; then its lock must not outlive the test.
      await gate.rollback().catch(() => undefined);
      await holder.end();
      await logging.close();
    }
    expect(await productCount()).toBe(0);
  }, 30_000);

  it('creates the category again when someone deletes it while the file waits, rather than failing', async () => {
    const [{ id: dairy }] = await asSuperuser("insert into category (shop_id, name, sort_order) values ($1, 'Dairy', 50) returning id", [ctx.shopId]);
    const held = await holdTransaction([['delete from category where id = $1', [dairy]]]);
    const pending = importFile(ctx.owner, oneRice({ Category: 'Dairy' }));
    await untilBlocked(1);
    await held.commit();
    expect((await pending).statusCode).toBe(201);
    expect(await asSuperuser("select id from category where shop_id = $1 and name = 'Dairy'", [ctx.shopId])).toHaveLength(1);
  });

  it('answers a NUL character in a cell as a row error in the preview, and refuses the import with that row', async () => {
    const body = csvOf(row({ Name: 'Rice\u0000', Unit: 'pcs', 'Sell price': '100', 'GST rate': '5' }));
    const previewed = await preview(ctx.owner, body);
    expect(previewed.statusCode).toBe(200);
    expect(previewed.json().errors).toEqual([expect.objectContaining({ row: 2 })]);
    const res = await importFile(ctx.owner, body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IMPORT_INVALID');
    expect(res.json().error.message).toBe(CHANGED);
    expect(await productCount()).toBe(0);
  });

  it('sends at most 200 real problems in the preview, and says how many were left out', async () => {
    const body = ['Name,Unit,Sell price', ...Array.from({ length: 230 }, (_, i) => `Item ${i},pcs,`)].join('\r\n');
    const res = await preview(ctx.owner, body);
    expect(res.statusCode).toBe(200);
    expect(res.json().errors).toHaveLength(200);
    expect(res.json().moreErrors).toBe(30);
    expect(res.json().errors.every((e: { message: string }) => !e.message.includes('more problems'))).toBe(true);
  });

  it('refuses a file with one unreadable price, with one message for that row and nothing created', async () => {
    const body = csvOf(row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '"12,50"', 'GST rate': '5' }));
    const res = await importFile(ctx.owner, body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe(CHANGED);
    expect(await productCount()).toBe(0);
  });

  it('refuses a file with only headings as having no products', async () => {
    const res = await importFile(ctx.owner, HEADINGS.join(','));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IMPORT_INVALID');
    expect(res.json().error.message).toBe(CHANGED);
  });

  it('refuses a file with a byte that is not UTF-8, with a message that says how to save it', async () => {
    const res = await importFile(ctx.owner, Buffer.from([0x4e, 0x61, 0x6d, 0x65, 0x0a, 0xff, 0xfe]));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IMPORT_INVALID');
    expect(res.json().error.message).toContain('CSV UTF-8');
  });

  it('refuses a file over 1,000,000 bytes', async () => {
    const res = await importFile(ctx.owner, 'x'.repeat(1_000_001));
    expect(res.statusCode).toBe(413);
  });
});

describe('the template', () => {
  it('is CSV with the exact headings, and imports without errors in a shop that has its units', async () => {
    const res = await ctx.owner.get('/products/import/template');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.body).toBe(IMPORT_TEMPLATE);
    expect(IMPORT_TEMPLATE.split('\n')[0]).toBe(HEADINGS.join(','));
    const checked = await preview(ctx.owner, res.body);
    expect(checked.json().errors).toEqual([]);
    expect((await importFile(ctx.owner, res.body)).statusCode).toBe(201);
  });
});

describe('who may import', () => {
  it('refuses a person without items.create, from the template and from both routes', async () => {
    await seedStaff(ctx.shopId, { userId: 'reader', perms: ['stock.view'], branchIds: [ctx.main] });
    const reader = await loginAs(app, ctx.slug, 'reader');
    expect((await reader.get('/products/import/template')).statusCode).toBe(403);
    expect((await preview(reader, oneRice())).statusCode).toBe(403);
    expect((await importFile(reader, oneRice())).statusCode).toBe(403);
  });

  it('refuses opening stock without stock.in, and a cost without items.cost, row by row', async () => {
    await seedStaff(ctx.shopId, { userId: 'clerk', perms: ['items.create', 'stock.in'], branchIds: [ctx.main] });
    await seedStaff(ctx.shopId, { userId: 'stock', perms: ['items.create'], branchIds: [ctx.main] });
    const clerk = await loginAs(app, ctx.slug, 'clerk');
    const stock = await loginAs(app, ctx.slug, 'stock');
    const cost = csvOf(row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'Cost price': '60', 'GST rate': '5' }));
    const res = await importFile(clerk, cost);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe(CHANGED);
    expect((await preview(clerk, cost)).json().errors).toEqual([expect.objectContaining({ row: 2, message: expect.stringContaining("Cost price: you can't set it") })]);
    const opening = await importFile(stock, oneRice({ 'Opening qty': '3' }));
    expect(opening.statusCode).toBe(400);
    expect(opening.json().error.message).toBe(CHANGED);
    expect((await preview(stock, oneRice({ 'Opening qty': '3' }))).json().errors).toEqual([
      expect.objectContaining({ row: 2, message: expect.stringContaining("Opening qty: you can't add opening stock") }),
    ]);
    expect(await productCount()).toBe(0);
  });

  it('refuses a new category without store.lists, and allows it with', async () => {
    await seedStaff(ctx.shopId, { userId: 'nolist', perms: ['items.create'], branchIds: [ctx.main] });
    const nolist = await loginAs(app, ctx.slug, 'nolist');
    const res = await importFile(nolist, oneRice({ Category: 'Dairy' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe(CHANGED);
    expect((await importFile(ctx.owner, oneRice({ Category: 'Dairy' }))).statusCode).toBe(201);
  });

  it('refuses a closed branch to anyone but the Owner', async () => {
    await asSuperuser('update branch set is_open = false where id = $1', [ctx.main]);
    await seedStaff(ctx.shopId, { userId: 'closed', perms: ['items.create'], branchIds: [ctx.main] });
    const staff = await loginAs(app, ctx.slug, 'closed');
    const refused = await importFile(staff, oneRice());
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('BRANCH_CLOSED');
    expect((await importFile(ctx.owner, oneRice())).statusCode).toBe(201);
  });

  it('refuses a branch the person is not assigned to', async () => {
    await seedStaff(ctx.shopId, { userId: 'front', perms: ['items.create'], branchIds: [ctx.main] });
    const front = await loginAs(app, ctx.slug, 'front');
    const res = await importFile(front, oneRice(), randomUUID(), ctx.second);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('BRANCH_NOT_ALLOWED');
  });
});

describe('the column "Count stock"', () => {
  it('reads yes, no and empty, empty meaning yes', async () => {
    const body = csvOf(
      row({ Name: 'Repair', Unit: 'pcs', 'Sell price': '150', 'Count stock': 'No' }),
      row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'Count stock': 'YES' }),
      row({ Name: 'Salt', Unit: 'pcs', 'Sell price': '20' }),
    );

    expect((await importFile(ctx.owner, body)).statusCode).toBe(201);

    const rows = await asSuperuser('select name, counts_stock from product where shop_id = $1 order by name', [ctx.shopId]);
    expect(rows).toEqual([
      { name: 'Repair', counts_stock: false },
      { name: 'Rice', counts_stock: true },
      { name: 'Salt', counts_stock: true },
    ]);
  });

  it('names the rows with another word, with opening stock for an uncounted product, or that differ', async () => {
    const body = csvOf(
      row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'Count stock': 'maybe' }),
      row({ Name: 'Repair', Unit: 'pcs', 'Sell price': '150', 'Count stock': 'No', 'Opening qty': '2' }),
      row({ Name: 'Tee', Unit: 'pcs', 'Sell price': '1', 'Option 1': 'Size', 'Value 1': 'S' }),
      row({ Name: 'Tee', Unit: 'pcs', 'Sell price': '1', 'Option 1': 'Size', 'Value 1': 'M', 'Count stock': 'No' }),
    );

    const res = await preview(ctx.owner, body);

    expect(res.json().errors).toEqual([
      { row: 2, message: 'Count stock must be Yes or No, or left empty.' },
      { row: 3, message: "Opening qty: stock isn't counted for this product. Leave it empty, or set Count stock to Yes." },
      { row: 5, message: 'Count stock differs from row 4. Rows for one product must match.' },
    ]);
  });
});

describe('the column "Can be returned"', () => {
  const flags = () => asSuperuser('select name, returnable from product where shop_id = $1 order by name', [ctx.shopId]);

  it('reads yes, no and empty, empty meaning yes', async () => {
    const body = csvOf(
      row({ Name: 'Cloth', Unit: 'pcs', 'Sell price': '150', 'Can be returned': 'No' }),
      row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'Can be returned': 'YES' }),
      row({ Name: 'Salt', Unit: 'pcs', 'Sell price': '20' }),
    );

    expect((await importFile(ctx.owner, body)).statusCode).toBe(201);
    expect(await flags()).toEqual([
      { name: 'Cloth', returnable: false },
      { name: 'Rice', returnable: true },
      { name: 'Salt', returnable: true },
    ]);
  });

  it('imports a file made before the column as before', async () => {
    const body = 'Name,Unit,Sell price,Count stock,Brand\nRice,pcs,100,Yes,Acme';

    expect((await preview(ctx.owner, body)).json().errors).toEqual([]);
    expect((await importFile(ctx.owner, body)).statusCode).toBe(201);
    expect(await flags()).toEqual([{ name: 'Rice', returnable: true }]);
  });

  it('names the rows with another word, or that differ', async () => {
    const body = csvOf(
      row({ Name: 'Rice', Unit: 'pcs', 'Sell price': '100', 'Can be returned': 'maybe' }),
      row({ Name: 'Tee', Unit: 'pcs', 'Sell price': '1', 'Option 1': 'Size', 'Value 1': 'S' }),
      row({ Name: 'Tee', Unit: 'pcs', 'Sell price': '1', 'Option 1': 'Size', 'Value 1': 'M', 'Can be returned': 'No' }),
    );

    expect((await preview(ctx.owner, body)).json().errors).toEqual([
      { row: 2, message: 'Can be returned must be Yes or No, or left empty.' },
      { row: 4, message: 'Can be returned differs from row 3. Rows for one product must match.' },
    ]);
  });
});
