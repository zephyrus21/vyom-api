import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client, type Reply } from './helpers.ts';
import { todayIn } from '../src/shared/stock-rules.ts';

type Body = Record<string, any>;
type Batch = { id: string; packs: string; loose: string; version: number };

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

// Each test starts from an empty database: a shop with an owner, branch 'Main' and branch 'Second', a product 'Milk' that
// tracks expiry and costs 40.00, with 10 packs in Main in one batch dated 2027-05-01. Also one loss reason and one plain reason.
type Ctx = {
  slug: string;
  shopId: string;
  main: string;
  second: string;
  owner: Client;
  product: string;
  variant: string;
  batch: string;
  lossReason: string;
  plainReason: string;
};
let ctx: Ctx;

const at = (branch: string) => ({ 'x-branch-id': branch });
const json = (r: Reply) => JSON.parse(r.body) as Body;
const errorOf = (r: Reply) => json(r).error as { code: string; message: string };

// A product body, with the cost on its variant. Fields may be overridden.
function productBody(unit: string, over: Body = {}): Body {
  const { costPrice, ...fields } = over;
  return {
    name: 'Rice',
    categoryId: null,
    unitId: unit,
    hsn: '',
    gstRate: '5',
    tracksExpiry: false,
    lowStockLevel: '5',
    packSize: null,
    pieceUnitId: null,
    optionNames: [],
    details: [],
    variants: [{ optionValues: [], price: '100', piecePrice: null, barcode: '', ...(costPrice ? { costPrice } : {}) }],
    ...fields,
  };
}

async function setup(slug = 'stock-a'): Promise<Ctx> {
  const seeded = await seedShop(slug);
  const [{ id: second }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [
    seeded.shopId,
  ]);
  const [{ id: lossReason }] = await asSuperuser('select id from stock_reason where shop_id = $1 and is_loss order by sort_order limit 1', [
    seeded.shopId,
  ]);
  const [{ id: plainReason }] = await asSuperuser(
    'select id from stock_reason where shop_id = $1 and not is_loss and not is_use order by sort_order limit 1',
    [seeded.shopId],
  );
  const [{ id: pcs }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [seeded.shopId]);
  const owner = await loginAs(app, slug, 'owner');
  const created = await owner.post(
    '/products',
    { ...productBody(pcs as string, { name: 'Milk', tracksExpiry: true, costPrice: '40.00' }), requestKey: randomUUID() },
    at(seeded.branchId),
  );
  expect(created.statusCode, created.body).toBe(201);
  const product = json(created).id as string;
  const [{ id: variant }] = await asSuperuser('select id from variant where product_id = $1', [product]);
  const c: Ctx = {
    slug,
    shopId: seeded.shopId,
    main: seeded.branchId,
    second: second as string,
    owner,
    product,
    variant: variant as string,
    batch: '',
    lossReason: lossReason as string,
    plainReason: plainReason as string,
  };
  const first = await stockIn(c, { qty: '10', expiryDate: '2027-05-01' });
  expect(first.statusCode, first.body).toBe(200);
  c.batch = (await batchesOf(c.variant, c.main))[0]!.id;
  return c;
}

async function stockIn(c: Ctx, over: Body = {}, client: Client = c.owner, branch = c.main): Promise<Reply> {
  return client.post(
    '/stock/in',
    { requestKey: randomUUID(), variantId: c.variant, qty: '1', inPieces: false, expiryDate: null, source: '', notes: '', ...over },
    at(branch),
  );
}
async function stockOut(c: Ctx, over: Body = {}, client: Client = c.owner, branch = c.main): Promise<Reply> {
  return client.post(
    '/stock/out',
    { requestKey: randomUUID(), variantId: c.variant, qty: '1', inPieces: false, reasonId: c.plainReason, isLoss: false, notes: '', ...over },
    at(branch),
  );
}
async function batches(c: Ctx, client: Client = c.owner, branch = c.main): Promise<Reply> {
  return client.get(`/products/${c.product}/batches`, at(branch));
}
async function history(c: Ctx, client: Client = c.owner, before?: string, branch = c.main): Promise<Reply> {
  return client.get(`/products/${c.product}/history${before ? `?before=${before}` : ''}`, at(branch));
}

// Reads past row-level security, as the superuser: the batches of a variant in a branch, in the order stock leaves them.
async function batchesOf(variantId: string, branchId: string): Promise<Batch[]> {
  const rows = await asSuperuser(
    'select id, qty::text as packs, loose_qty::text as loose, version from stock_batch where variant_id = $1 and branch_id = $2 order by created_at, id',
    [variantId, branchId],
  );
  return rows as Batch[];
}
async function movementCount(variantId: string, type: string): Promise<number> {
  const rows = await asSuperuser('select count(*)::int as n from stock_movement where variant_id = $1 and type = $2', [variantId, type]);
  return rows[0]!.n as number;
}

// A staff member of the shop with exactly these permissions, in these branches.
async function staffWith(c: Ctx, userId: string, perms: PermissionKey[], branchIds: string[] = [c.main], name = userId): Promise<Client> {
  await seedStaff(c.shopId, { userId, name, perms, branchIds });
  return loginAs(app, c.slug, userId);
}

beforeEach(async () => {
  await resetDb();
  ctx = await setup();
});

describe('permissions: each write and read needs its own key', () => {
  // Stock in and out are checked by the movement count and the batch rows; expiry changes by the batch row itself.
  const state = async () => JSON.stringify([await batchesOf(ctx.variant, ctx.main), await movementCount(ctx.variant, 'in')]);
  const writes: { name: string; perm: PermissionKey; ok: number; send: (c: Client) => Promise<Reply> }[] = [
    { name: 'POST /stock/in', perm: 'stock.in', ok: 200, send: (c) => stockIn(ctx, {}, c) },
    { name: 'POST /stock/out', perm: 'stock.out', ok: 200, send: (c) => stockOut(ctx, {}, c) },
    {
      name: 'PATCH /stock/batches/:id',
      perm: 'stock.expiry',
      ok: 204,
      send: (c) => c.patch(`/stock/batches/${ctx.batch}`, { version: 1, expiryDate: '2027-06-01' }, at(ctx.main)),
    },
    {
      name: 'POST /stock/batches/:id/write-off',
      perm: 'stock.expiry',
      ok: 204,
      send: (c) => c.post(`/stock/batches/${ctx.batch}/write-off`, { version: 1 }, at(ctx.main)),
    },
  ];
  writes.forEach((w, i) => {
    it(`${w.name} works with ${w.perm} and is refused without it, changing nothing`, async () => {
      const holder = await staffWith(ctx, `holder${i}`, [w.perm]);
      const nobody = await staffWith(ctx, `nobody${i}`, []);
      const before = await state();
      const refused = await w.send(nobody);
      expect(refused.statusCode).toBe(403);
      expect(errorOf(refused).code).toBe('FORBIDDEN');
      expect(await state()).toBe(before);
      const held = await w.send(holder);
      expect(held.statusCode, held.body).toBe(w.ok);
      expect(await state()).not.toBe(before);
    });
  });

  it('GET batches needs stock.view and GET history needs activity.view', async () => {
    const viewer = await staffWith(ctx, 'viewer', ['stock.view']);
    const auditor = await staffWith(ctx, 'auditor', ['activity.view']);
    const nobody = await staffWith(ctx, 'nobody', []);
    expect((await batches(ctx, viewer)).statusCode).toBe(200);
    expect(errorOf(await batches(ctx, auditor)).code).toBe('FORBIDDEN');
    expect((await history(ctx, auditor)).statusCode).toBe(200);
    expect(errorOf(await history(ctx, viewer)).code).toBe('FORBIDDEN');
    expect(errorOf(await batches(ctx, nobody)).code).toBe('FORBIDDEN');
    expect(errorOf(await history(ctx, nobody)).code).toBe('FORBIDDEN');
  });
});

describe('closed branch', () => {
  beforeEach(async () => {
    expect((await ctx.owner.post('/branch/status', { isOpen: false }, at(ctx.main))).statusCode).toBe(200);
  });

  it('refuses the four writes from staff with BRANCH_CLOSED, and reads still work', async () => {
    const staff = await staffWith(ctx, 'closed-staff', ['stock.in', 'stock.out', 'stock.expiry', 'stock.view', 'activity.view']);
    const before = await batchesOf(ctx.variant, ctx.main);
    const replies = [
      await stockIn(ctx, {}, staff),
      await stockOut(ctx, {}, staff),
      await staff.patch(`/stock/batches/${ctx.batch}`, { version: 1, expiryDate: '2027-06-01' }, at(ctx.main)),
      await staff.post(`/stock/batches/${ctx.batch}/write-off`, { version: 1 }, at(ctx.main)),
    ];
    for (const r of replies) {
      expect(r.statusCode, r.body).toBe(409);
      expect(errorOf(r).code).toBe('BRANCH_CLOSED');
    }
    expect(await batchesOf(ctx.variant, ctx.main)).toEqual(before);
    expect((await batches(ctx, staff)).statusCode).toBe(200);
    expect((await history(ctx, staff)).statusCode).toBe(200);
  });

  it('lets the Owner write', async () => {
    expect((await stockIn(ctx)).statusCode).toBe(200);
  });
});

describe('stock in and out', () => {
  it('answers the variant, its stock in the branch after the change, and the status the product detail shows', async () => {
    const out = await stockOut(ctx, { qty: '9' });
    expect(out.statusCode, out.body).toBe(200);
    expect(json(out)).toEqual({ variantId: ctx.variant, stock: { packs: '1', loose: '0' }, status: 'low' });
    expect(json(await ctx.owner.get(`/products/${ctx.product}`, at(ctx.main))).variants[0].status).toBe('low');
    const back = await stockIn(ctx, { qty: '6', expiryDate: '2027-05-01' });
    expect(json(back)).toEqual({ variantId: ctx.variant, stock: { packs: '7', loose: '0' }, status: 'ok' });
    expect(await batchesOf(ctx.variant, ctx.main)).toHaveLength(2); // one per delivery
  });

  it('answers out when nothing sellable is left', async () => {
    expect(json(await stockOut(ctx, { qty: '10' })).status).toBe('out');
  });

  it('refuses more than is on hand, naming the amount available, and changes nothing', async () => {
    const r = await stockOut(ctx, { qty: '11' });
    expect(r.statusCode).toBe(409);
    expect(errorOf(r).code).toBe('NOT_ENOUGH_STOCK');
    expect(errorOf(r).message).toContain('10');
    expect((await batchesOf(ctx.variant, ctx.main))[0]!.packs).toBe('10.000');
  });

  it("refuses a reason that is not in this shop's list, naming the reason", async () => {
    const r = await stockOut(ctx, { reasonId: randomUUID() });
    expect(r.statusCode).toBe(400);
    expect(errorOf(r).code).toBe('VALIDATION');
    expect(errorOf(r).message).toMatch(/reason/);
  });

  it('answers NOT_FOUND for a variant of another shop', async () => {
    const other = await seedShop('stock-b');
    const [{ id: pcs }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [other.shopId]);
    const [{ id: product }] = await asSuperuser('insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, $2, $3, 5, false) returning id', [
      other.shopId,
      'Victim',
      pcs,
    ]);
    const [{ id: variant }] = await asSuperuser(
      'insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 1, 1) returning id',
      [other.shopId, product],
    );
    const r = await stockIn(ctx, { variantId: variant });
    expect(r.statusCode).toBe(404);
    expect(errorOf(r).code).toBe('NOT_FOUND');
  });

  it('writes no activity_log row: the movements are the history of stock', async () => {
    const logRows = async () => (await asSuperuser('select count(*)::int as n from activity_log where shop_id = $1', [ctx.shopId]))[0]!.n;
    const before = await logRows();
    expect((await stockIn(ctx, { qty: '1' })).statusCode).toBe(200);
    expect((await stockOut(ctx, { qty: '1' })).statusCode).toBe(200);
    expect(await logRows()).toBe(before);
  });

  it('a repeated request key changes stock once and returns the same body', async () => {
    const body = { requestKey: randomUUID(), qty: '3', expiryDate: '2027-05-01' };
    const before = await movementCount(ctx.variant, 'in');
    const first = await stockIn(ctx, body);
    const again = await stockIn(ctx, body);
    expect(first.statusCode).toBe(200);
    expect(again.body).toBe(first.body);
    expect(await movementCount(ctx.variant, 'in')).toBe(before + 1);
    expect((await batchesOf(ctx.variant, ctx.main)).map((b) => b.packs)).toEqual(['10.000', '3.000']);
  });

  it('a repeated stock-out request key takes stock once, sequentially and when sent twice at the same time', async () => {
    const body = { requestKey: randomUUID(), qty: '3', reasonId: ctx.plainReason };
    const before = await movementCount(ctx.variant, 'out');
    const first = await stockOut(ctx, body);
    const again = await stockOut(ctx, body);
    expect(first.statusCode, first.body).toBe(200);
    expect(again.body).toBe(first.body);
    expect(await movementCount(ctx.variant, 'out')).toBe(before + 1);
    expect((await batchesOf(ctx.variant, ctx.main))[0]!.packs).toBe('7.000');

    const twice = { requestKey: randomUUID(), qty: '2', reasonId: ctx.plainReason };
    const [a, b] = await Promise.all([stockOut(ctx, twice), stockOut(ctx, twice)]);
    expect(a.statusCode).toBe(200);
    expect(b.body).toBe(a.body);
    expect(await movementCount(ctx.variant, 'out')).toBe(before + 2);
    expect((await batchesOf(ctx.variant, ctx.main))[0]!.packs).toBe('5.000');
  });

  it('the same request key sent twice at the same time gives one movement and identical bodies', async () => {
    const body = { requestKey: randomUUID(), qty: '3', expiryDate: '2027-05-01' };
    const before = await movementCount(ctx.variant, 'in');
    const [a, b] = await Promise.all([stockIn(ctx, body), stockIn(ctx, body)]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.body).toBe(a.body);
    expect(await movementCount(ctx.variant, 'in')).toBe(before + 1);
    expect((await batchesOf(ctx.variant, ctx.main)).map((b) => b.packs)).toEqual(['10.000', '3.000']);
  });

  it('two stock-outs of the last item sent at the same time: one is 200, the other NOT_ENOUGH_STOCK', async () => {
    expect((await stockOut(ctx, { qty: '9' })).statusCode).toBe(200);
    const [a, b] = await Promise.all([stockOut(ctx, { qty: '1' }), stockOut(ctx, { qty: '1' })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(errorOf(loser).code).toBe('NOT_ENOUGH_STOCK');
    expect(await batchesOf(ctx.variant, ctx.main)).toEqual([]);
  });

  it('a loss carries lossValue for someone who may see cost, and the key is absent for someone who may not', async () => {
    expect((await stockOut(ctx, { qty: '2', reasonId: ctx.lossReason, isLoss: true })).statusCode).toBe(200);
    const auditor = await staffWith(ctx, 'loss-reader', ['stock.out', 'activity.view']);
    expect((await stockOut(ctx, { qty: '1', reasonId: ctx.lossReason, isLoss: true }, auditor)).statusCode).toBe(200);

    const owner = json(await history(ctx)).items as Body[];
    expect(owner.find((r) => r.qty === '2')!.lossValue).toBe('80.00');

    const seen = json(await history(ctx, auditor)).items as Body[];
    expect(seen.find((r) => r.qty === '1')!.isLoss).toBe(true);
    for (const row of seen) expect(row).not.toHaveProperty('lossValue');
  });

  it('a non-loss out has no lossValue, even for someone who may see cost', async () => {
    expect((await stockOut(ctx, { qty: '1', isLoss: false })).statusCode).toBe(200);
    const row = json(await history(ctx)).items[0] as Body;
    expect(row.type).toBe('out');
    expect(row.isLoss).toBe(false);
    expect(row).not.toHaveProperty('lossValue');
  });
});

describe('batches', () => {
  it('lists the batches in the order stock leaves them: soonest first, undated last, and stock out takes that order', async () => {
    expect((await stockIn(ctx, { qty: '2', expiryDate: '2027-03-01' })).statusCode).toBe(200);
    expect((await stockIn(ctx, { qty: '4', expiryDate: null })).statusCode).toBe(200);
    const listed = json(await batches(ctx)).items as Body[];
    expect(listed.map((b) => b.expiryDate)).toEqual(['2027-03-01', '2027-05-01', null]);
    expect((await stockOut(ctx, { qty: '2' })).statusCode).toBe(200);
    expect(json(await batches(ctx)).items.map((b: Body) => b.expiryDate)).toEqual(['2027-05-01', null]);
  });

  it('returns each batch with its variant, packs, loose pieces, expiry and version', async () => {
    expect(json(await batches(ctx)).items).toEqual([
      { id: ctx.batch, variantId: ctx.variant, packs: '10', loose: '0', expiryDate: '2027-05-01', version: 1, cameOn: todayIn('Asia/Kolkata') },
    ]);
  });

  it('is NOT_FOUND for an unknown, malformed or archived product, for batches and history', async () => {
    for (const id of [randomUUID(), 'not-an-id']) {
      for (const path of [`/products/${id}/batches`, `/products/${id}/history`]) {
        const r = await ctx.owner.get(path, at(ctx.main));
        expect(r.statusCode, path).toBe(404);
        expect(errorOf(r).code).toBe('NOT_FOUND');
      }
    }
    // Stock out first: a product with stock cannot be deleted. With history it is archived, not removed.
    expect((await stockOut(ctx, { qty: '10' })).statusCode).toBe(200);
    expect((await ctx.owner.del(`/products/${ctx.product}`, at(ctx.main))).statusCode).toBe(204);
    expect((await batches(ctx)).statusCode).toBe(404);
    expect((await history(ctx)).statusCode).toBe(404);
  });

  it("another branch's batch id gives 404 and changes nothing, for a change of expiry and for a write-off", async () => {
    expect((await stockIn(ctx, {}, ctx.owner, ctx.second)).statusCode).toBe(200);
    const [elsewhere] = await batchesOf(ctx.variant, ctx.second);
    const mainBefore = await batchesOf(ctx.variant, ctx.main);
    const moved = await ctx.owner.patch(`/stock/batches/${elsewhere!.id}`, { version: elsewhere!.version, expiryDate: '2027-06-01' }, at(ctx.main));
    expect(moved.statusCode).toBe(404);
    expect(errorOf(moved).code).toBe('NOT_FOUND');
    const written = await ctx.owner.post(`/stock/batches/${elsewhere!.id}/write-off`, { version: elsewhere!.version }, at(ctx.main));
    expect(written.statusCode).toBe(404);
    expect(await batchesOf(ctx.variant, ctx.main)).toEqual(mainBefore);
    expect(await batchesOf(ctx.variant, ctx.second)).toEqual([elsewhere]);
  });

  it('a person assigned to two branches sees only the header branch, in batches and in history', async () => {
    const both = await staffWith(ctx, 'two-branches', ['stock.in', 'stock.view', 'activity.view'], [ctx.main, ctx.second]);
    expect((await stockIn(ctx, { qty: '5' }, both, ctx.second)).statusCode).toBe(200);
    expect(json(await batches(ctx, both, ctx.second)).items.map((b: Body) => b.packs)).toEqual(['5']);
    expect(json(await batches(ctx, both, ctx.main)).items.map((b: Body) => b.packs)).toEqual(['10']);
    const fromSecond = json(await history(ctx, both, undefined, ctx.second)).items as Body[];
    expect(fromSecond.map((r) => r.qty)).toEqual(['5']);
    const fromMain = json(await history(ctx, both, undefined, ctx.main)).items as Body[];
    expect(fromMain.map((r) => r.qty)).toEqual(['10']);
  });

  it('a change of expiry refuses a stale version with STOCK_CHANGED, and a date that has passed with VALIDATION', async () => {
    const stale = await ctx.owner.patch(`/stock/batches/${ctx.batch}`, { version: 7, expiryDate: '2027-06-01' }, at(ctx.main));
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale).code).toBe('STOCK_CHANGED');
    const past = await ctx.owner.patch(`/stock/batches/${ctx.batch}`, { version: 1, expiryDate: '2020-01-01' }, at(ctx.main));
    expect(past.statusCode).toBe(400);
    expect(errorOf(past).code).toBe('VALIDATION');
  });

  it('a change of expiry moves the batch, raises its version, and the list follows the new order', async () => {
    expect((await stockIn(ctx, { qty: '2', expiryDate: '2027-07-01' })).statusCode).toBe(200);
    const r = await ctx.owner.patch(`/stock/batches/${ctx.batch}`, { version: 1, expiryDate: '2027-08-01' }, at(ctx.main));
    expect(r.statusCode).toBe(204);
    const listed = json(await batches(ctx)).items as Body[];
    expect(listed.map((b) => b.expiryDate)).toEqual(['2027-07-01', '2027-08-01']);
    expect(listed[1]!.version).toBe(2);
  });

  it('a write-off removes the batch and records a loss with its value, for someone who may see cost', async () => {
    expect((await ctx.owner.post(`/stock/batches/${ctx.batch}/write-off`, { version: 1 }, at(ctx.main))).statusCode).toBe(204);
    expect(json(await batches(ctx)).items).toEqual([]);
    const [row] = json(await history(ctx)).items as Body[];
    expect(row).toMatchObject({ type: 'write_off', qty: '10', isLoss: true, lossValue: '400.00' });
  });
});

describe('history', () => {
  it('is newest first and says whether there is a next page', async () => {
    expect((await stockOut(ctx, { qty: '1' })).statusCode).toBe(200);
    expect((await stockIn(ctx, { qty: '1' })).statusCode).toBe(200);
    const r = json(await history(ctx));
    expect(r.items.map((i: Body) => i.type)).toEqual(['in', 'out', 'in']);
    expect(r.next).toBeNull();
    expect(r.items[0]).toMatchObject({ variantLabel: 'Milk', qty: '1', inPieces: false, source: '', actorName: 'Owner' });
    expect(new Date(r.items[0].createdAt).toISOString()).toBe(r.items[0].createdAt);
  });

  it('includes movements of a variant that has since been removed', async () => {
    expect((await stockOut(ctx, { qty: '10' })).statusCode).toBe(200);
    await asSuperuser('update variant set archived_at = now() where id = $1', [ctx.variant]);
    const items = json(await history(ctx)).items as Body[];
    expect(items.map((i) => i.type)).toEqual(['out', 'in']);
  });

  it('keeps the name of a person after they are deleted', async () => {
    const leaver = await staffWith(ctx, 'leaving-lee', ['stock.in'], [ctx.main], 'Leaving Lee');
    expect((await stockIn(ctx, { qty: '1' }, leaver)).statusCode).toBe(200);
    const [{ id }] = await asSuperuser("select id from app_user where user_id = 'leaving-lee'");
    await ctx.owner.post(`/staff/${id}/archive`, { archived: true });
    await ctx.owner.del(`/staff/${id}`);
    expect(await asSuperuser('select id from app_user where id = $1', [id])).toEqual([]);
    const items = json(await history(ctx)).items as Body[];
    expect(items.find((r) => r.qty === '1')!.actorName).toBe('Leaving Lee');
  });

  it('keeps the reason text after the reason is renamed or deleted', async () => {
    const [{ name }] = await asSuperuser('select name from stock_reason where id = $1', [ctx.lossReason]);
    expect((await stockOut(ctx, { qty: '1', reasonId: ctx.lossReason, isLoss: true })).statusCode).toBe(200);
    await asSuperuser("update stock_reason set name = 'Renamed later' where id = $1", [ctx.lossReason]);
    expect((await stockOut(ctx, { qty: '1', reasonId: ctx.plainReason })).statusCode).toBe(200);
    await asSuperuser('delete from stock_reason where id = $1', [ctx.lossReason]);
    const items = json(await history(ctx)).items as Body[];
    expect(items.find((r) => r.isLoss === true)!.reason).toBe(name);
    expect(items.find((r) => r.isLoss === false && r.type === 'out')!.reason).not.toBeNull();
  });

  it('pages 50 at a time; a page boundary inside a group of movements with the same created_at neither skips nor repeats', async () => {
    await asSuperuser(
      `insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name, created_at)
       select $1, $2, $3, 'in', 1, 'Batch', '2027-04-01 10:00:00+00' from generate_series(1, 120)`,
      [ctx.shopId, ctx.main, ctx.variant],
    );
    const seen: string[] = [];
    let before: string | undefined;
    let pages = 0;
    do {
      const page = json(await history(ctx, ctx.owner, before));
      expect(page.items.length).toBeLessThanOrEqual(50);
      seen.push(...page.items.map((i: Body) => i.id));
      before = page.next ?? undefined;
      pages += 1;
    } while (before);
    const expected = await asSuperuser('select id from stock_movement where shop_id = $1 and branch_id = $2 order by created_at desc, id desc', [
      ctx.shopId,
      ctx.main,
    ]);
    expect(pages).toBe(3);
    expect(seen).toEqual(expected.map((r) => r.id));
    expect(new Set(seen).size).toBe(121);
  });

  it('pages by the database time, so rows that differ only in microseconds are neither lost nor repeated', async () => {
    await asSuperuser(
      `insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name, created_at)
       select $1, $2, $3, 'in', 1, 'Tick', '2027-04-01 10:00:00.000000+00'::timestamptz + g * interval '1 microsecond'
       from generate_series(1, 60) g`,
      [ctx.shopId, ctx.main, ctx.variant],
    );
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = json(await history(ctx, ctx.owner, before));
      seen.push(...page.items.map((i: Body) => i.id));
      before = page.next ?? undefined;
    } while (before);
    expect(seen).toHaveLength(61);
    expect(new Set(seen).size).toBe(61);
  });

  it('refuses a before that is not a movement of this product and branch with VALIDATION', async () => {
    const [{ id: pcs }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [ctx.shopId]);
    const bread = await ctx.owner.post('/products', { ...productBody(pcs as string, { name: 'Bread' }), requestKey: randomUUID() }, at(ctx.main));
    const [{ id: breadVariant }] = await asSuperuser('select id from variant where product_id = $1', [json(bread).id]);
    expect((await stockIn(ctx, { variantId: breadVariant as string, qty: '1' })).statusCode).toBe(200);
    const [{ id: foreign }] = await asSuperuser('select id from stock_movement where variant_id = $1', [breadVariant]);
    for (const before of [foreign as string, randomUUID()]) {
      const r = await history(ctx, ctx.owner, before);
      expect(r.statusCode).toBe(400);
      expect(errorOf(r).code).toBe('VALIDATION');
    }
  });
});

// A request key is for one branch: the same key from another branch is refused, and that branch gets nothing of the first's.
describe('a request key used with another branch', () => {
  it('stock in: refused as VALIDATION; the other branch gets no batch and no figures', async () => {
    const body = { requestKey: randomUUID(), qty: '3', expiryDate: '2027-05-01' };
    expect((await stockIn(ctx, body)).statusCode).toBe(200);
    const second = await stockIn(ctx, body, ctx.owner, ctx.second);
    expect(second.statusCode).toBe(400);
    expect(errorOf(second).code).toBe('VALIDATION');
    expect(second.body).not.toContain('"packs"');
    expect(second.body).not.toContain(ctx.variant);
    expect(await batchesOf(ctx.variant, ctx.second)).toEqual([]);
    expect((await batchesOf(ctx.variant, ctx.main)).map((b) => b.packs)).toEqual(['10.000', '3.000']);
  });

  it('stock out: refused as VALIDATION; the other branch, which holds nothing, is not asked to give stock', async () => {
    const body = { requestKey: randomUUID(), qty: '2', reasonId: ctx.plainReason };
    expect((await stockOut(ctx, body)).statusCode).toBe(200);
    const second = await stockOut(ctx, body, ctx.owner, ctx.second);
    expect(second.statusCode).toBe(400);
    expect(errorOf(second).code).toBe('VALIDATION');
    expect(second.body).not.toContain('"packs"');
    expect(await batchesOf(ctx.variant, ctx.second)).toEqual([]);
    expect((await batchesOf(ctx.variant, ctx.main))[0]!.packs).toBe('8.000');
  });
});

// Status the product detail shows for this variant in the context's branch.
async function detailStatus(c: Ctx): Promise<string> {
  const d = json(await c.owner.get(`/products/${c.product}`, at(c.main)));
  return d.variants.find((v: Body) => v.id === c.variant).status;
}
async function unitId(shopId: string, name: string): Promise<string> {
  return (await asSuperuser('select id from unit where shop_id = $1 and name = $2', [shopId, name]))[0]!.id as string;
}

describe('pieces of a pack product', () => {
  it('pieces in, then pieces out that open a box: answers, batches and history carry the pieces, source and notes', async () => {
    const created = await ctx.owner.post(
      '/products',
      { ...productBody(await unitId(ctx.shopId, 'box'), { name: 'Rice', packSize: '100', pieceUnitId: await unitId(ctx.shopId, 'pcs') }), requestKey: randomUUID() },
      at(ctx.main),
    );
    expect(created.statusCode, created.body).toBe(201);
    const [{ id: variant }] = await asSuperuser('select id from variant where product_id = $1', [json(created).id]);
    const rice: Ctx = { ...ctx, product: json(created).id, variant: variant as string, batch: '' };

    expect((await stockIn(rice, { qty: '2' })).statusCode).toBe(200);
    const pieces = await stockIn(rice, { qty: '50', inPieces: true, source: 'Supplier X', notes: 'loose tray' });
    expect(pieces.statusCode, pieces.body).toBe(200);
    expect(json(pieces)).toEqual({ variantId: rice.variant, stock: { packs: '2', loose: '50' }, status: await detailStatus(rice) });

    // 70 pieces: the 50 loose go first, then one box is opened for the other 20 and 80 are left loose.
    const opened = await stockOut(rice, { qty: '70', inPieces: true, notes: 'opened a box' });
    expect(opened.statusCode, opened.body).toBe(200);
    expect(json(opened)).toEqual({ variantId: rice.variant, stock: { packs: '1', loose: '80' }, status: await detailStatus(rice) });

    expect(json(await batches(rice)).items).toEqual([
      { id: expect.any(String), variantId: rice.variant, packs: '1', loose: '80', expiryDate: null, version: 2, cameOn: todayIn('Asia/Kolkata') },
    ]);

    const items = json(await history(rice)).items as Body[];
    expect(items.map((i) => i.type)).toEqual(['out', 'in', 'in']);
    expect(items[0]).toMatchObject({ type: 'out', qty: '70', inPieces: true, notes: 'opened a box', isLoss: false, source: '' });
    expect(items[1]).toMatchObject({ type: 'in', qty: '50', inPieces: true, source: 'Supplier X', notes: 'loose tray' });
    expect(items[2]).toMatchObject({ type: 'in', qty: '2', inPieces: false, source: '', notes: '' });
  });

  it('old history rows keep the unit they were counted in after the product unit changes', async () => {
    const box = await unitId(ctx.shopId, 'box');
    const pcs = await unitId(ctx.shopId, 'pcs');
    const created = await ctx.owner.post(
      '/products',
      { ...productBody(box, { name: 'Bolts', packSize: '12', pieceUnitId: pcs }), requestKey: randomUUID() },
      at(ctx.main),
    );
    expect(created.statusCode, created.body).toBe(201);
    const id = json(created).id as string;
    const [{ id: variant }] = await asSuperuser('select id from variant where product_id = $1', [id]);
    const bolts: Ctx = { ...ctx, product: id, variant: variant as string, batch: '' };

    expect((await stockIn(bolts, { qty: '5' })).statusCode).toBe(200);
    const half = await stockIn(bolts, { qty: '0.5', inPieces: true });
    expect(errorOf(half).message).toBe('Enter a whole number, such as 2. “pcs” can\'t be split.');
    expect((await stockOut(bolts, { qty: '12', inPieces: true })).statusCode).toBe(200);
    expect((await stockOut(bolts, { qty: '4' })).statusCode).toBe(200);

    // Empty now, so the unit may change.
    const d = json(await ctx.owner.get(`/products/${id}`, at(ctx.main)));
    const changed = await ctx.owner.put(
      `/products/${id}`,
      {
        ...productBody(await unitId(ctx.shopId, 'kg'), { name: 'Bolts' }),
        version: d.version,
        variants: [{ id: variant, optionValues: [], price: '10', piecePrice: null, barcode: '' }],
      },
      at(ctx.main),
    );
    expect(changed.statusCode, changed.body).toBe(204);

    const items = json(await history(bolts)).items as Body[];
    expect(items.map((i) => [i.qty, i.unitName])).toEqual([['4', 'box'], ['12', 'pcs'], ['5', 'box']]);

    // A row from before the unit was stored has none; the screen then shows the present unit.
    await asSuperuser('update stock_movement set unit_name = null where variant_id = $1', [variant]);
    expect((json(await history(bolts)).items as Body[]).map((i) => i.unitName)).toEqual([null, null, null]);
  });

  it('write-off with a stale version: STOCK_CHANGED, and the batch stays', async () => {
    const r = await ctx.owner.post(`/stock/batches/${ctx.batch}/write-off`, { version: 99 }, at(ctx.main));
    expect(r.statusCode).toBe(409);
    expect(errorOf(r).code).toBe('STOCK_CHANGED');
    expect(await batchesOf(ctx.variant, ctx.main)).toHaveLength(1);
  });
});

describe('batch order', () => {
  it('with expiry off, dated batches list by age, not by date', async () => {
    // Milk's first batch is dated 2027-05-01 and was made first; a later batch is dated 2027-03-01.
    expect((await stockIn(ctx, { qty: '2', expiryDate: '2027-03-01' })).statusCode).toBe(200);
    await asSuperuser('update product set tracks_expiry = false where id = $1', [ctx.product]);
    const listed = json(await batches(ctx)).items as Body[];
    expect(listed.map((b) => b.expiryDate)).toEqual(['2027-05-01', '2027-03-01']);
  });

  it('with expiry off, batches keep the order they were made in, whatever their ids', async () => {
    const [{ id: product }] = await asSuperuser(
      "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, 'Pins', $2, 5, false) returning id",
      [ctx.shopId, await unitId(ctx.shopId, 'pcs')],
    );
    const [{ id: variant }] = await asSuperuser('insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 1, 1) returning id', [
      ctx.shopId,
      product,
    ]);
    // Ids sort opposite to creation: the first listed is the oldest, and its id sorts last.
    const ids = ['00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001'];
    for (const [i, id] of ids.entries()) {
      await asSuperuser(
        'insert into stock_batch (id, shop_id, branch_id, variant_id, delivery_id, qty, loose_qty, created_at) values ($1, $2, $3, $4, seed_delivery($2, $3, $4), $5, 0, $6)',
        [id, ctx.shopId, ctx.main, variant, i + 1, `2027-01-01T10:00:0${i}Z`],
      );
    }
    const listed = json(await batches({ ...ctx, product: product as string })).items as Body[];
    expect(listed.map((b) => b.id)).toEqual(ids);
  });

  it('with two variants, batches list in the variants order, not by age', async () => {
    // The large size has the lower id and the smaller sort order: a list by id, or by age, would put it first. Large is made first.
    const [{ id: product }] = await asSuperuser(
      "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, 'Shirt', $2, 5, false) returning id",
      [ctx.shopId, await unitId(ctx.shopId, 'pcs')],
    );
    const [{ id: small }] = await asSuperuser(
      "insert into variant (id, shop_id, product_id, price, sort_order) values ('00000000-0000-4000-8000-000000000002', $1, $2, 1, 1) returning id",
      [ctx.shopId, product],
    );
    const [{ id: large }] = await asSuperuser(
      "insert into variant (id, shop_id, product_id, price, sort_order) values ('00000000-0000-4000-8000-000000000001', $1, $2, 1, 2) returning id",
      [ctx.shopId, product],
    );
    const c = { ...ctx, product: product as string };
    expect((await stockIn({ ...c, variant: large as string }, { qty: '1' })).statusCode).toBe(200);
    expect((await stockIn({ ...c, variant: small as string }, { qty: '1' })).statusCode).toBe(200);
    const listed = json(await batches(c)).items as Body[];
    expect(listed.map((b) => b.variantId)).toEqual([small, large]);
  });
});

// ─── Sold without stock ────────────────────────────────────────────────────

// As a bill would leave it: the shortage on the stock row, and the movement that goes with it.
async function makeShort(c: Ctx, variantId = c.variant, branch = c.main, packs = 2): Promise<void> {
  await asSuperuser(
    `insert into stock (shop_id, branch_id, variant_id, short_qty) values ($1, $2, $3, $4)
     on conflict (shop_id, branch_id, variant_id) do update set short_qty = $4`,
    [c.shopId, branch, variantId, packs],
  );
}
const shortRow = async (c: Ctx, branch = c.main) =>
  (await asSuperuser('select short_qty::float as packs from stock where branch_id = $1 and variant_id = $2', [branch, c.variant]))[0]?.packs;
const clearShort = (c: Ctx, over: Body = {}, client: Client = c.owner, branch = c.main): Promise<Reply> =>
  client.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: c.variant, notes: '', seen: { packs: '2', loose: '0' }, ...over }, at(branch));

describe('correcting the count of what was sold without stock', () => {
  beforeEach(async () => {
    await makeShort(ctx);
    await makeShort(ctx, ctx.variant, ctx.second);
  });

  it('sets this branch to nothing, once for one request key, and writes the history', async () => {
    const requestKey = randomUUID();
    const res = await clearShort(ctx, { requestKey, notes: 'Found on the shelf' });
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res)).toMatchObject({ variantId: ctx.variant, stock: { packs: '10', loose: '0' } });
    expect((await clearShort(ctx, { requestKey, notes: 'Found on the shelf' })).statusCode).toBe(200);
    expect(await shortRow(ctx)).toBe(0);
    expect(await shortRow(ctx, ctx.second)).toBe(2);
    expect(await movementCount(ctx.variant, 'count')).toBe(1);
    expect(json(await history(ctx)).items[0]).toMatchObject({ type: 'count', qty: '2', notes: 'Found on the shelf', actorName: 'Owner' });
  });

  it('changes nothing when the shortage is no longer the one shown', async () => {
    for (const seen of [{ packs: '1', loose: '0' }, { packs: '2', loose: '1' }]) {
      expect(errorOf(await clearShort(ctx, { seen })).code).toBe('STOCK_CHANGED');
    }
    expect((await clearShort(ctx, { seen: undefined })).statusCode).toBe(400);
    expect(await shortRow(ctx)).toBe(2);
    expect(await movementCount(ctx.variant, 'count')).toBe(0);
  });

  it('needs stock.out', async () => {
    const without = await staffWith(ctx, 'viewer', ['stock.view', 'stock.in', 'stock.expiry']);
    expect((await clearShort(ctx, {}, without)).statusCode).toBe(403);
    expect(await shortRow(ctx)).toBe(2);
    const withIt = await staffWith(ctx, 'counter', ['stock.out']);
    expect((await clearShort(ctx, {}, withIt)).statusCode).toBe(200);
  });

  it('is for the Owner only while the branch is closed', async () => {
    const clerk = await staffWith(ctx, 'counter', ['stock.out']);
    await asSuperuser('update branch set is_open = false where id = $1', [ctx.main]);
    expect(errorOf(await clearShort(ctx, {}, clerk)).code).toBe('BRANCH_CLOSED');
    expect((await clearShort(ctx)).statusCode).toBe(200);
  });

  it('is settled by stock in', async () => {
    expect((await stockIn(ctx, { qty: '5', expiryDate: '2027-05-01' })).statusCode).toBe(200);
    expect(await shortRow(ctx)).toBe(0);
    expect((await batchesOf(ctx.variant, ctx.main)).map((b) => b.packs)).toEqual(['10.000', '3.000']);
  });
});

describe('a product with something sold without stock', () => {
  beforeEach(async () => {
    // No stock on hand anywhere, so only the shortage can stand in the way.
    await asSuperuser('delete from stock_batch');
    await makeShort(ctx, ctx.variant, ctx.second);
  });

  const HOW = 'at Second. Choose “Correct the count” on the product\'s stock first.';
  const form = async (over: Body = {}) => {
    const d = json(await ctx.owner.get(`/products/${ctx.product}`, at(ctx.main)));
    const { id, photoVersion, categoryName, unitName, pieceUnitName, otherBranches, variants, ...fields } = d;
    return {
      ...fields,
      variants: variants.map((v: Body) => ({ id: v.id, optionValues: v.optionValues, price: v.price, piecePrice: v.piecePrice, barcode: v.barcode })),
      ...over,
    };
  };
  const save = async (over: Body) => ctx.owner.put(`/products/${ctx.product}`, await form(over), at(ctx.main));

  it('keeps its unit and pack size', async () => {
    const first = await save({ unitId: await unitId(ctx.shopId, 'box') });
    expect(first.statusCode, first.body).toBe(409);
    const unit = errorOf(first);
    expect(unit).toEqual({ code: 'HAS_STOCK', message: `Can't change the unit while something is sold without stock ${HOW}` });
    const pack = errorOf(await save({ packSize: '10', pieceUnitId: await unitId(ctx.shopId, 'm') }));
    expect(pack).toEqual({ code: 'HAS_STOCK', message: `Can't change the pack size, piece unit while something is sold without stock ${HOW}` });
  });

  it('keeps counting its stock', async () => {
    expect(errorOf(await save({ countsStock: false }))).toEqual({
      code: 'HAS_STOCK',
      message: `Can't change “Don't count stock” while something is sold without stock ${HOW}`,
    });
  });

  it('cannot be deleted', async () => {
    const res = await ctx.owner.del(`/products/${ctx.product}`, at(ctx.main));
    expect(errorOf(res)).toEqual({ code: 'HAS_STOCK', message: `Can't delete this product while something is sold without stock ${HOW}` });
  });

  it('keeps the option it was sold as', async () => {
    const [{ id: other }] = await asSuperuser(
      "insert into variant (shop_id, product_id, option_values, price, sort_order) values ($1, $2, '{Big}', 1, 2) returning id",
      [ctx.shopId, ctx.product],
    );
    await asSuperuser("update product set option_names = '{Size}' where id = $1", [ctx.product]);
    await asSuperuser("update variant set option_values = '{Small}' where id = $1", [ctx.variant]);
    const d = await form();
    const res = await ctx.owner.put(`/products/${ctx.product}`, { ...d, variants: d.variants.filter((v: Body) => v.id === other) }, at(ctx.main));
    expect(errorOf(res), res.body).toEqual({ code: 'HAS_STOCK', message: `Can't remove Small while something is sold without stock ${HOW}` });
  });

  it('can be changed and deleted once the count is corrected', async () => {
    expect((await clearShort(ctx, {}, ctx.owner, ctx.second)).statusCode).toBe(200);
    expect((await ctx.owner.del(`/products/${ctx.product}`, at(ctx.main))).statusCode).toBe(204);
  });
});
