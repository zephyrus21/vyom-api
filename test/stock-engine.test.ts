import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { addStock, changeBatchExpiry, clearShortage, lockForStock, removeStock, returnSale, sellStock, writeMovements, writeOffBatch, type LockedVariant, type StockTarget } from '../src/stock.ts';
import { closeDb, withShop, type Tx } from '../src/db/client.ts';
import { AppError } from '../src/shared/errors.ts';
import { lossValues } from '../src/deliveries.ts';
import { formatMoney, parseQty, parseMoney } from '../src/shared/decimal.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, resetDb, seedShop, sleep } from './helpers.ts';

afterAll(async () => {
  await closeDb();
});

beforeEach(resetDb);

type Fixture = { shopId: string; branchId: string; branch2Id: string; actor: { id: string; name: string } };

async function shopFixture(slug: string): Promise<Fixture> {
  const seeded = await seedShop(slug);
  const [{ id: branch2Id }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [
    seeded.shopId,
  ]);
  return { shopId: seeded.shopId, branchId: seeded.branchId, branch2Id, actor: { id: seeded.ownerId, name: 'Owner' } };
}

// Starter 'any' units: pcs, box, pack, kg (decimals), m (decimals). A pack of 90 m, 2.5 kg, or 100 pcs.
async function unitId(f: Fixture, name: string): Promise<string> {
  const [row] = await asSuperuser('select id from unit where shop_id = $1 and name = $2', [f.shopId, name]);
  return row.id as string;
}

async function product(
  f: Fixture,
  o: { unit: string; pieceUnit?: string; packSize?: string; tracksExpiry?: boolean; price?: string; cost?: string | null; variantId?: string },
): Promise<string> {
  const pieceUnitId = o.pieceUnit ? await unitId(f, o.pieceUnit) : null;
  const [{ id: productId }] = await asSuperuser(
    'insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry, pack_size, piece_unit_id) values ($1, $2, $3, 0, $4, $5, $6) returning id',
    [f.shopId, `Item ${randomUUID()}`, await unitId(f, o.unit), o.tracksExpiry ?? false, o.packSize ?? null, pieceUnitId],
  );
  const [{ id }] = await asSuperuser(
    'insert into variant (id, shop_id, product_id, price, cost_price, sort_order) values ($1, $2, $3, $4, $5, 1) returning id',
    [o.variantId ?? randomUUID(), f.shopId, productId, o.price ?? '800.00', o.cost ?? null],
  );
  return id as string;
}

const today = () => todayIn('Asia/Kolkata');
function dateAfter(days: number): string {
  const [y, m, d] = today().split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const target = (f: Fixture, branchId = f.branchId): StockTarget => ({ shopId: f.shopId, branchId, actor: f.actor });

// Runs one change in its own transaction, the way a route will: lock first, then the engine.
function change<T>(t: StockTarget, variantIds: string[], fn: (tx: Tx, m: Map<string, LockedVariant>) => Promise<T>): Promise<T> {
  return withShop(t.shopId, async (tx) => fn(tx, await lockForStock(tx, t, variantIds)));
}

// Holds one change's transaction open after fn finishes, so another change has to wait for it.
function hold<T>(t: StockTarget, variantIds: string[], fn: (tx: Tx, m: Map<string, LockedVariant>) => Promise<T>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const done = change(t, variantIds, async (tx, m) => {
    const out = await fn(tx, m);
    markStarted();
    await gate;
    return out;
  });
  return { started, release, done };
}

type AddOpts = { qty: bigint; inPieces?: boolean; expiryDate?: string | null; type?: 'opening' | 'in' };
const add = (t: StockTarget, v: string, o: AddOpts) =>
  change(t, [v], (tx, m) =>
    addStock(tx, t, m.get(v)!, {
      qty: o.qty,
      inPieces: o.inPieces ?? false,
      expiryDate: o.expiryDate ?? null,
      type: o.type ?? 'in',
      source: 'Test',
      notes: '',
    }),
  );

type RemoveOpts = { qty: bigint; inPieces?: boolean; isLoss?: boolean; reason?: string; notes?: string };
const remove = (t: StockTarget, v: string, o: RemoveOpts) =>
  change(t, [v], (tx, m) =>
    removeStock(tx, t, m.get(v)!, {
      qty: o.qty,
      inPieces: o.inPieces ?? false,
      reason: o.reason ?? 'Used in the shop',
      isLoss: o.isLoss ?? false,
      notes: o.notes ?? '',
    }),
  );

const writeOff = (t: StockTarget, v: string, batchId: string, version: number) =>
  change(t, [v], (tx, m) => writeOffBatch(tx, t, m.get(v)!, batchId, version));

const setExpiry = (t: StockTarget, v: string, batchId: string, version: number, date: string | null) =>
  change(t, [v], (tx, m) => changeBatchExpiry(tx, t, m.get(v)!, batchId, version, date));

// Reads as the superuser by default; the random test passes one open connection, so 200 checks do not open 1200.
type Query = (text: string, values?: unknown[]) => Promise<pg.QueryResultRow[]>;

type Batch = { id: string; qty: bigint; loose: bigint; expiry: string | null; version: number };
async function batches(f: Fixture, variantId: string, branchId = f.branchId, query: Query = asSuperuser): Promise<Batch[]> {
  const rows = await query(
    'select id, qty::text as qty, loose_qty::text as loose, expiry_date::text as expiry, version from stock_batch where shop_id = $1 and branch_id = $2 and variant_id = $3 order by created_at, id',
    [f.shopId, branchId, variantId],
  );
  return rows.map((r) => ({
    id: r.id as string,
    qty: parseQty(r.qty as string),
    loose: parseQty(r.loose as string),
    expiry: r.expiry as string | null,
    version: r.version as number,
  }));
}

type Movement = { type: string; qty: bigint; inPieces: boolean; reason: string | null; isLoss: boolean; loss: string | null; notes: string };
async function movements(f: Fixture, variantId: string, query: Query = asSuperuser): Promise<Movement[]> {
  const rows = await query(
    'select id, type, qty::text as qty, in_pieces, reason, is_loss, loss_each::text as each, notes from stock_movement where shop_id = $1 and variant_id = $2 order by created_at, id',
    [f.shopId, variantId],
  );
  // A loss's value is not stored: it is worked out from its deliveries.
  const lost = rows.filter((r) => r.is_loss).map((r) => ({ id: r.id as string, qty: r.qty as string, inPieces: r.in_pieces as boolean, lossEach: r.each as string | null }));
  const worth = await withShop(f.shopId, (tx) => lossValues(tx, f.shopId, lost));
  const loss = (id: string) => (worth.get(id) == null ? null : formatMoney(worth.get(id)!));
  return rows.map((r) => ({
    type: r.type as string,
    qty: parseQty(r.qty as string),
    inPieces: r.in_pieces as boolean,
    reason: r.reason as string | null,
    isLoss: r.is_loss as boolean,
    loss: loss(r.id as string),
    notes: r.notes as string,
  }));
}

// Fails unless the number of queries waiting on a lock reaches `count`, so a passing wait test cannot be a slow request.
async function waitForLockWait(count: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [row] = await asSuperuser(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if ((row.n as number) >= count) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${count} requests waited on a lock`);
}

// The error code a promise rejects with, or 'ok'.
async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (error) {
    return error instanceof AppError ? error.code : `not an AppError: ${String(error)}`;
  }
}

async function messageOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof AppError ? error.message : String(error);
  }
  return 'no error';
}

async function superuserClient(): Promise<pg.Client> {
  const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
  url.username = 'postgres';
  url.password = 'postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

describe('removing pieces', () => {
  it('removes 30 pieces from 10 loose and packs of 100: one pack opened, 80 loose', async () => {
    const f = await shopFixture('remove-30');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100' });
    const t = target(f);
    await add(t, v, { qty: 1000n });
    await add(t, v, { qty: 10_000n, inPieces: true });
    await remove(t, v, { qty: 30_000n, inPieces: true });
    const [b] = await batches(f, v);
    expect({ packs: b!.qty, loose: b!.loose }).toEqual({ packs: 0n, loose: 80_000n });
  });

  it('keeps the other 99 pieces expired when one is taken from an expired box', async () => {
    const f = await shopFixture('expired-box');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', tracksExpiry: true });
    // Past dates are refused by addStock, so the expired box is put in directly.
    await asSuperuser(
      'insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty, loose_qty) values ($1, $2, $3, seed_delivery($1, $2, $3), $4, 1, 0)',
      [f.shopId, f.branchId, v, dateAfter(-1)],
    );
    await remove(target(f), v, { qty: 1000n, inPieces: true });
    const [b] = await batches(f, v);
    expect({ packs: b!.qty, loose: b!.loose, expiry: b!.expiry }).toEqual({ packs: 0n, loose: 99_000n, expiry: dateAfter(-1) });
  });

  it('takes the soonest date first, undated last, across several batches', async () => {
    const f = await shopFixture('order');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(30) });
    await add(t, v, { qty: 1000n, expiryDate: null });
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(10) });
    await remove(t, v, { qty: 1000n });
    expect((await batches(f, v)).map((b) => b.expiry)).toEqual([dateAfter(30), null]);
    await remove(t, v, { qty: 1000n });
    expect((await batches(f, v)).map((b) => b.expiry)).toEqual([null]);
  });

  it('removes a whole pack only from whole packs', async () => {
    const f = await shopFixture('whole-packs');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100' });
    const t = target(f);
    await add(t, v, { qty: 150_000n, inPieces: true });
    expect(await codeOf(remove(t, v, { qty: 1000n }))).toBe('NOT_ENOUGH_STOCK');
    expect(await messageOf(remove(t, v, { qty: 1000n }))).toBe('Only 150 pcs in stock.');
    expect((await batches(f, v))[0]!.loose).toBe(150_000n);
  });

  it('refuses a removal larger than stock, naming what is on hand, and changes nothing', async () => {
    const f = await shopFixture('not-enough');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100' });
    const t = target(f);
    await add(t, v, { qty: 2000n });
    await add(t, v, { qty: 40_000n, inPieces: true });
    const error = await change(t, [v], (tx, m) =>
      removeStock(tx, t, m.get(v)!, { qty: 3000n, inPieces: false, reason: 'Used in the shop', isLoss: false, notes: '' }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toBe('Only 2 box + 40 pcs in stock.');
    expect((await batches(f, v))[0]!.qty).toBe(2000n);
  });
});

describe('units and quantities', () => {
  it('accepts 2.5 for a unit with decimals and refuses 2.5 for one without', async () => {
    const f = await shopFixture('decimals');
    const kg = await product(f, { unit: 'kg' });
    const pcs = await product(f, { unit: 'pcs' });
    const t = target(f);
    await add(t, kg, { qty: 2500n });
    expect(await codeOf(add(t, pcs, { qty: 2500n }))).toBe('VALIDATION');
    expect(await messageOf(add(t, pcs, { qty: 2500n }))).toContain('pcs');
  });

  it('refuses pieces for a product that has no packs', async () => {
    const f = await shopFixture('no-packs');
    const kg = await product(f, { unit: 'kg' });
    expect(await codeOf(add(target(f), kg, { qty: 1000n, inPieces: true }))).toBe('VALIDATION');
  });

  it('refuses a quantity of zero or less', async () => {
    const f = await shopFixture('zero');
    const v = await product(f, { unit: 'pcs' });
    expect(await codeOf(add(target(f), v, { qty: 0n }))).toBe('VALIDATION');
    expect(await codeOf(add(target(f), v, { qty: -1000n }))).toBe('VALIDATION');
  });

  it('refuses 1.5 packs even when the unit allows decimals, if the product has packs', async () => {
    const f = await shopFixture('packs-whole');
    const kg = await product(f, { unit: 'kg', pieceUnit: 'kg', packSize: '2.5' });
    const t = target(f);
    expect(await codeOf(add(t, kg, { qty: 1500n }))).toBe('VALIDATION');
    await add(t, kg, { qty: 1500n, inPieces: true });
    expect((await batches(f, kg))[0]!.loose).toBe(1500n);
  });

  it('refuses a quantity beyond 999999999.999', async () => {
    const f = await shopFixture('overflow');
    const v = await product(f, { unit: 'kg' });
    const t = target(f);
    expect(await codeOf(add(t, v, { qty: 1_000_000_000_000n }))).toBe('VALIDATION');
    await add(t, v, { qty: 999_999_999_999n });
    expect((await batches(f, v))[0]!.qty).toBe(999_999_999_999n);
  });
});

describe('expiry dates on stock in', () => {
  it('refuses an expiry date before today, and any date when expiry is not tracked', async () => {
    const f = await shopFixture('dates');
    const tracked = await product(f, { unit: 'pcs', tracksExpiry: true });
    const plain = await product(f, { unit: 'pcs' });
    const t = target(f);
    expect(await codeOf(add(t, tracked, { qty: 1000n, expiryDate: dateAfter(-1) }))).toBe('VALIDATION');
    expect(await codeOf(add(t, plain, { qty: 1000n, expiryDate: dateAfter(5) }))).toBe('VALIDATION');
  });

  it('keeps two stock ins with the same date apart', async () => {
    const f = await shopFixture('merge');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(5) });
    await add(t, v, { qty: 2000n, expiryDate: dateAfter(5) });
    const rows = await batches(f, v);
    expect(rows.map((r) => ({ packs: r.qty, version: r.version }))).toEqual([{ packs: 1000n, version: 1 }, { packs: 2000n, version: 1 }]);
  });
});

describe('loss values and movements', () => {
  it('records loss as qty x cost, or price when cost is empty; a piece is worth cost / pack size', async () => {
    const f = await shopFixture('loss');
    const withCost = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', cost: '500.00', price: '800.00' });
    const noCost = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', cost: null, price: '800.00' });
    const oddPack = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '3', cost: '2.00', price: '9.00' });
    const t = target(f);
    await add(t, withCost, { qty: 2000n });
    await remove(t, withCost, { qty: 1000n, isLoss: true, reason: 'Damaged' });
    await remove(t, withCost, { qty: 30_000n, inPieces: true, isLoss: true, reason: 'Damaged' });
    await add(t, noCost, { qty: 1000n });
    await remove(t, noCost, { qty: 1000n, isLoss: true, reason: 'Damaged' });
    await add(t, oddPack, { qty: 1000n });
    await remove(t, oddPack, { qty: 1000n, inPieces: true, isLoss: true, reason: 'Damaged' });

    const losses = (await movements(f, withCost)).filter((m) => m.isLoss).map((m) => m.loss);
    expect(losses).toEqual(['500.00', '150.00']);
    expect((await movements(f, noCost)).find((m) => m.isLoss)!.loss).toBe('800.00');
    // 2.00 / 3 = 0.6667, rounded once to 0.67.
    expect((await movements(f, oddPack)).find((m) => m.isLoss)!.loss).toBe('0.67');
    expect((await movements(f, withCost)).filter((m) => !m.isLoss)).toHaveLength(1);
    expect((await movements(f, withCost)).find((m) => !m.isLoss && m.type === 'in')!.loss).toBeNull();
  });
});

describe('concurrency', () => {
  it('two removals of the last pair at once: one succeeds, one gets NOT_ENOUGH_STOCK, stock is 0', async () => {
    const f = await shopFixture('last-pair');
    const v = await product(f, { unit: 'pcs' });
    const t = target(f);
    await add(t, v, { qty: 2000n });
    const first = hold(t, [v], (tx, m) =>
      removeStock(tx, t, m.get(v)!, { qty: 2000n, inPieces: false, reason: 'Used in the shop', isLoss: false, notes: '' }),
    );
    await first.started;
    const second = remove(t, v, { qty: 2000n });
    await waitForLockWait(1);
    first.release();
    expect(await codeOf(first.done)).toBe('ok');
    expect(await codeOf(second)).toBe('NOT_ENOUGH_STOCK');
    expect(await batches(f, v)).toEqual([]);
  });

  it('two branches change the same variant at once and neither waits', async () => {
    const f = await shopFixture('branches');
    const v = await product(f, { unit: 'pcs' });
    await add(target(f), v, { qty: 5000n });
    await add(target(f, f.branch2Id), v, { qty: 5000n });
    const held = hold(target(f), [v], (tx, m) =>
      removeStock(tx, target(f), m.get(v)!, { qty: 1000n, inPieces: false, reason: 'Used in the shop', isLoss: false, notes: '' }),
    );
    await held.started;
    // Holding the first branch open: the second must finish, not wait. Lock timeout would fail it after 5 s.
    expect(await codeOf(remove(target(f, f.branch2Id), v, { qty: 1000n }))).toBe('ok');
    held.release();
    expect(await codeOf(held.done)).toBe('ok');
  });

  it('two changes naming variants in opposite orders do not deadlock', async () => {
    const f = await shopFixture('opposite');
    // The higher id is inserted first, so a scan of the table meets it first. Only the query's ORDER BY puts the lower
    // id first; without it the change below would lock high, then wait for low while the holder waits for high.
    const low = '00000000-0000-4000-8000-000000000001';
    const high = 'ffffffff-ffff-4fff-8fff-fffffffffff2';
    await product(f, { unit: 'pcs', variantId: high });
    await product(f, { unit: 'pcs', variantId: low });
    const t = target(f);
    // An exclusive holder takes the lower id, as Task 6 will, then asks for the higher one.
    const holder = await superuserClient();
    await holder.query('begin');
    await holder.query('select id from variant where id = $1 for update', [low]);
    const pending = change(t, [high, low], async () => 'ok');
    try {
      await waitForLockWait(1);
      await holder.query('select id from variant where id = $1 for update', [high]);
    } finally {
      await holder.query('commit').catch(() => undefined);
      await holder.end();
    }
    expect(await codeOf(pending)).toBe('ok');
  });

  it('refuses archived or unknown variants, and variants of an archived product, with NOT_FOUND', async () => {
    const f = await shopFixture('not-found');
    const live = await product(f, { unit: 'pcs' });
    const archived = await product(f, { unit: 'pcs' });
    const inArchivedProduct = await product(f, { unit: 'pcs' });
    await asSuperuser('update variant set archived_at = now() where id = $1', [archived]);
    await asSuperuser(
      'update product set archived_at = now(), unit_id = null where id = (select product_id from variant where id = $1)',
      [inArchivedProduct],
    );
    const t = target(f);
    expect(await codeOf(change(t, [live, archived], async () => 'ok'))).toBe('NOT_FOUND');
    expect(await codeOf(change(t, [inArchivedProduct], async () => 'ok'))).toBe('NOT_FOUND');
    expect(await codeOf(change(t, [randomUUID()], async () => 'ok'))).toBe('NOT_FOUND');
    expect(await codeOf(change(t, [live, live], async () => 'ok'))).toBe('ok');
  });
});

describe('write-offs and expiry changes', () => {
  it('a write-off of packs and loose pieces writes two movements, one in pieces, each with its own loss', async () => {
    const f = await shopFixture('write-off');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', cost: '500.00' });
    const t = target(f);
    await add(t, v, { qty: 3000n });
    await remove(t, v, { qty: 70_000n, inPieces: true }); // one box opened: 2 boxes and 30 loose
    const [b] = await batches(f, v);
    await writeOff(t, v, b!.id, b!.version);
    expect(await batches(f, v)).toEqual([]);
    // Both movements share one transaction timestamp, so they are compared as a set, by quantity.
    const written = (await movements(f, v)).filter((m) => m.type === 'write_off').sort((a, b) => Number(a.qty - b.qty));
    expect(written.map((m) => ({ qty: m.qty, inPieces: m.inPieces, isLoss: m.isLoss, reason: m.reason, loss: m.loss }))).toEqual([
      { qty: 2000n, inPieces: false, isLoss: true, reason: null, loss: '1000.00' },
      { qty: 30_000n, inPieces: true, isLoss: true, reason: null, loss: '150.00' },
    ]);
  });

  it('refuses a batch action when the batch changed since it was read', async () => {
    const f = await shopFixture('stale');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 2000n, expiryDate: dateAfter(9) });
    const [before] = await batches(f, v);
    await remove(t, v, { qty: 1000n }); // the batch changes
    expect(await codeOf(writeOff(t, v, before!.id, before!.version))).toBe('STOCK_CHANGED');
    expect(await codeOf(setExpiry(t, v, before!.id, before!.version, dateAfter(20)))).toBe('STOCK_CHANGED');
    await remove(t, v, { qty: 1000n });
    expect(await codeOf(writeOff(t, v, before!.id, before!.version))).toBe('STOCK_CHANGED');
  });

  it("changes a date with one expiry_change movement, leaves another delivery's batch of that date alone, and ignores the same date", async () => {
    const f = await shopFixture('expiry');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(5) });
    await add(t, v, { qty: 2000n, expiryDate: dateAfter(9) });
    const [first, second] = await batches(f, v);
    await setExpiry(t, v, first!.id, first!.version, first!.expiry);
    expect((await batches(f, v))[0]!.version).toBe(first!.version);
    await setExpiry(t, v, first!.id, first!.version, dateAfter(9));
    const rows = await batches(f, v);
    expect(rows).toEqual([
      { id: first!.id, qty: 1000n, loose: 0n, expiry: dateAfter(9), version: first!.version + 1 },
      { id: second!.id, qty: 2000n, loose: 0n, expiry: dateAfter(9), version: second!.version },
    ]);
    const changes = (await movements(f, v)).filter((m) => m.type === 'expiry_change');
    expect(changes.map((m) => m.notes)).toEqual([`${dateAfter(5)} to ${dateAfter(9)}`]);
    expect(changes[0]!.qty).toBe(1000n);
  });

  it('refuses a date change on a product that does not track expiry, and a date before today', async () => {
    const f = await shopFixture('expiry-refused');
    const plain = await product(f, { unit: 'pcs' });
    const tracked = await product(f, { unit: 'pcs', tracksExpiry: true });
    const t = target(f);
    await add(t, plain, { qty: 1000n });
    await add(t, tracked, { qty: 1000n, expiryDate: dateAfter(4) });
    const [p] = await batches(f, plain);
    const [k] = await batches(f, tracked);
    expect(await codeOf(setExpiry(t, plain, p!.id, p!.version, dateAfter(4)))).toBe('VALIDATION');
    expect(await codeOf(setExpiry(t, tracked, k!.id, k!.version, dateAfter(-1)))).toBe('VALIDATION');
  });
});

// A fixed seed, printed, so any failure can be replayed exactly.
const SEED = 20261223;
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// An independent model of one item's stock, written from the spec's rules. It is fed the requested operations only and
// never reads the database; the engine's batches are compared with it after every step.
type Pool = { date: string | null; seq: number; packs: bigint; loose: bigint };
type Model = { tracks: boolean; packSize: bigint; pools: Pool[]; seq: number };

// Stock leaves soonest date first, undated last, then oldest. Without expiry tracking, age alone.
function leaveOrder(m: Model): Pool[] {
  return [...m.pools].sort((a, b) => {
    if (m.tracks && a.date !== b.date) {
      if (a.date === null) return 1;
      if (b.date === null) return -1;
      return a.date < b.date ? -1 : 1;
    }
    return a.seq - b.seq;
  });
}

// Packs leave whole. Pieces leave loose first, then open as many packs as needed. Returns false when stock is short.
function modelRemove(m: Model, qty: bigint, inPieces: boolean): boolean {
  const order = leaveOrder(m);
  const packsOnHand = order.reduce((sum, p) => sum + p.packs, 0n);
  const looseOnHand = order.reduce((sum, p) => sum + p.loose, 0n);
  const available = inPieces ? (packsOnHand / 1000n) * m.packSize + looseOnHand : packsOnHand;
  if (qty > available) return false;
  let left = qty;
  if (inPieces) {
    for (const p of order) {
      const take = p.loose < left ? p.loose : left;
      p.loose -= take;
      left -= take;
    }
    for (const p of order) {
      if (left === 0n) break;
      const wanted = (left + m.packSize - 1n) / m.packSize;
      const open = p.packs / 1000n < wanted ? p.packs / 1000n : wanted;
      if (open === 0n) continue;
      p.packs -= open * 1000n;
      const used = open * m.packSize < left ? open * m.packSize : left;
      p.loose += open * m.packSize - used;
      left -= used;
    }
  } else {
    for (const p of order) {
      const take = p.packs < left ? p.packs : left;
      p.packs -= take;
      left -= take;
    }
  }
  m.pools = m.pools.filter((p) => p.packs > 0n || p.loose > 0n);
  return true;
}

// Each stock in is a delivery with a pile of its own, so the pools stay in the order the piles were made.
function modelAdd(m: Model, date: string | null, packs: bigint, loose: bigint): void {
  m.pools.push({ date, seq: m.seq++, packs, loose });
}

describe('random changes', () => {
  it('matches an independent model after 200 random changes, and refuses exactly what the model cannot supply', async () => {
    process.stdout.write(`random stock test seed: ${SEED}\n`);
    const rng = mulberry32(SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[Math.floor(rng() * xs.length)]!;
    const f = await shopFixture('random');
    const kinds = [
      { name: 'metre', unit: 'pack', pieceUnit: 'm', packSize: '90', tracks: true, decimals: true },
      { name: 'kilo', unit: 'pack', pieceUnit: 'kg', packSize: '2.5', tracks: true, decimals: true },
      { name: 'piece', unit: 'box', pieceUnit: 'pcs', packSize: '100', tracks: false, decimals: false },
    ];
    const items: { id: string; kind: (typeof kinds)[number]; model: Model }[] = [];
    for (const kind of kinds) {
      const id = await product(f, { unit: kind.unit, pieceUnit: kind.pieceUnit, packSize: kind.packSize, tracksExpiry: kind.tracks });
      items.push({ id, kind, model: { tracks: kind.tracks, packSize: parseQty(kind.packSize), pools: [], seq: 0 } });
    }
    const t = target(f);
    const client = await superuserClient();
    const query: Query = async (text, values) => (await client.query(text, values)).rows;
    const dateChoices = () => pick<string | null>([null, dateAfter(int(1, 8)), dateAfter(int(9, 14))]);

    const ran: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      const item = pick(items);
      const { id, kind, model } = item;
      const packs = BigInt(int(1, 3)) * 1000n;
      const pieces = kind.decimals ? BigInt(int(1, 5000)) : BigInt(int(1, 150)) * 1000n;
      const inPieces = rng() < 0.5;
      const r = rng();
      let label: string;
      if (r < 0.35) {
        label = 'add';
        const date = kind.tracks ? dateChoices() : null;
        const qty = inPieces ? pieces : packs;
        await add(t, id, { qty, inPieces, expiryDate: date, type: pick<'opening' | 'in'>(['opening', 'in']) });
        if (inPieces) modelAdd(model, date, 0n, qty);
        else modelAdd(model, date, qty, 0n);
      } else if (r < 0.7) {
        const qty = inPieces ? pieces : packs;
        const isLoss = rng() < 0.3;
        const modelSaysOk = modelRemove(model, qty, inPieces);
        const expected = modelSaysOk ? 'ok' : 'NOT_ENOUGH_STOCK';
        label = `remove ${expected}`;
        expect(await codeOf(remove(t, id, { qty, inPieces, isLoss, reason: 'Damaged' })), `seed ${SEED}, step ${i}, ${kind.name}`).toBe(expected);
      } else if (r < 0.85) {
        if (model.pools.length === 0) continue;
        label = 'write-off';
        const pool = pick(model.pools);
        const row = (await batches(f, id, f.branchId, query))[model.pools.indexOf(pool)];
        expect(row, `seed ${SEED}, step ${i}: batch for ${pool.date} exists in the database`).toBeDefined();
        await writeOff(t, id, row!.id, row!.version);
        model.pools = model.pools.filter((p) => p !== pool);
      } else {
        if (model.pools.length === 0 || !kind.tracks) continue;
        label = 'expiry';
        const pool = pick(model.pools);
        const next = dateChoices();
        const row = (await batches(f, id, f.branchId, query))[model.pools.indexOf(pool)];
        expect(row, `seed ${SEED}, step ${i}: batch for ${pool.date} exists in the database`).toBeDefined();
        await setExpiry(t, id, row!.id, row!.version, next);
        pool.date = next;
      }
      ran[label] = (ran[label] ?? 0) + 1;

      // The database must hold exactly the model's batches, and no date may appear in two batches.
      const rows = await batches(f, id, f.branchId, query);
      const fromDb = rows.map((b) => `${b.expiry}|${b.qty}|${b.loose}`);
      const fromModel = model.pools.map((p) => `${p.date}|${p.packs}|${p.loose}`);
      expect(fromDb, `seed ${SEED}, step ${i}, ${label}, ${kind.name}`).toEqual(fromModel);
      // The movements in the database, signed and in pieces, must add up to the model's total. Expiry changes are not stock.
      const signed = (await movements(f, id, query)).reduce((sum, m) => {
        if (m.type === 'expiry_change') return sum;
        const pieces = m.inPieces ? m.qty : (m.qty / 1000n) * model.packSize;
        return m.type === 'out' || m.type === 'write_off' ? sum - pieces : sum + pieces;
      }, 0n);
      const onShelf = model.pools.reduce((sum, p) => sum + (p.packs / 1000n) * model.packSize + p.loose, 0n);
      expect(signed, `seed ${SEED}, step ${i}, ${label}, ${kind.name}: movements do not sum to the stock`).toBe(onShelf);
    }
    process.stdout.write(`random stock test seed ${SEED} ran: ${JSON.stringify(ran)}\n`);
    await client.end();
  }, 120_000);
});

describe('round 1: locks, values and limits', () => {
  it('waits for a held edit of the variant, then prices the removal with the new values', async () => {
    const f = await shopFixture('edit-wait');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', cost: '500.00', price: '800.00' });
    const t = target(f);
    await add(t, v, { qty: 1000n });
    const edit = await superuserClient();
    await edit.query('begin');
    await edit.query('update variant set cost_price = 800.00 where id = $1', [v]);
    await edit.query('update product set pack_size = 50 where id = (select product_id from variant where id = $1)', [v]);
    const removal = remove(t, v, { qty: 30_000n, inPieces: true, isLoss: true, reason: 'Damaged' });
    removal.catch(() => undefined);
    try {
      await waitForLockWait(1);
    } finally {
      await edit.query('commit');
      await edit.end();
    }
    expect(await codeOf(removal)).toBe('ok');
    // The loss keeps the cost price of the moment, and 30 pieces leave a 50-piece pack: the old values would give 500.00
    // and 70 loose pieces. What it is worth follows the delivery.
    expect(await asSuperuser("select loss_each::text as each from stock_movement where variant_id = $1 and is_loss", [v])).toEqual([{ each: '800.00' }]);
    expect((await batches(f, v))[0]!.loose).toBe(20_000n);
  }, 30_000);

  it('two first adds at once on a fresh variant, with the same date, give a batch each', async () => {
    const f = await shopFixture('first-adds');
    const v = await product(f, { unit: 'pcs', tracksExpiry: true });
    const t = target(f);
    const date = dateAfter(5);
    const first = hold(t, [v], (tx, m) =>
      addStock(tx, t, m.get(v)!, { qty: 1000n, inPieces: false, expiryDate: date, type: 'in', source: 'A', notes: '' }),
    );
    await first.started;
    const second = add(t, v, { qty: 2000n, expiryDate: date });
    await waitForLockWait(1);
    first.release();
    expect(await codeOf(first.done)).toBe('ok');
    expect(await codeOf(second)).toBe('ok');
    const rows = await batches(f, v);
    expect(rows.map((b) => ({ qty: b.qty, expiry: b.expiry }))).toEqual([{ qty: 1000n, expiry: date }, { qty: 2000n, expiry: date }]);
  });

  it('refuses a loss too large for numeric(20,2) with VALIDATION, not a database error', async () => {
    const f = await shopFixture('loss-limit');
    const v = await product(f, { unit: 'kg', price: '9999999999.99' });
    const t = target(f);
    await add(t, v, { qty: 999_999_999_999n });
    expect(await codeOf(remove(t, v, { qty: 999_999_999_999n, isLoss: true, reason: 'Damaged' }))).toBe('VALIDATION');
    expect((await batches(f, v))[0]!.qty).toBe(999_999_999_999n);
  });

  it('refuses a removal past 999999999.999 across batches with VALIDATION, not a database error', async () => {
    const f = await shopFixture('qty-limit');
    const v = await product(f, { unit: 'kg', tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 999_999_999_999n, expiryDate: dateAfter(3) });
    await add(t, v, { qty: 999_999_999_999n, expiryDate: dateAfter(4) });
    expect(await codeOf(remove(t, v, { qty: 1_500_000_000_000n }))).toBe('VALIDATION');
    expect((await batches(f, v)).map((b) => b.qty)).toEqual([999_999_999_999n, 999_999_999_999n]);
  });

  it('records an expiry change of a batch with packs and loose pieces as its total in pieces', async () => {
    const f = await shopFixture('mixed-expiry');
    const v = await product(f, { unit: 'box', pieceUnit: 'pcs', packSize: '100', tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 2000n, expiryDate: dateAfter(5) });
    await remove(t, v, { qty: 70_000n, inPieces: true }); // one box opened: 1 box and 30 loose
    const [b] = await batches(f, v);
    await setExpiry(t, v, b!.id, b!.version, dateAfter(9));
    const changes = (await movements(f, v)).filter((m) => m.type === 'expiry_change');
    expect(changes.map((m) => ({ qty: m.qty, inPieces: m.inPieces, notes: m.notes }))).toEqual([
      { qty: 130_000n, inPieces: true, notes: `${dateAfter(5)} to ${dateAfter(9)}` },
    ]);
  });
});

// ─── Selling ───────────────────────────────────────────────────────────────

const BILL = 'MN/N2627/0001';
type SellOpts = { qty: bigint; inPieces?: boolean; allowShort?: boolean };
const sellIn = async (tx: Tx, t: StockTarget, v: LockedVariant, o: SellOpts) => {
  const sold = await sellStock(tx, t, v, { qty: o.qty, inPieces: o.inPieces ?? false, allowShort: o.allowShort ?? true });
  await writeMovements(tx, sold.movements, BILL);
  return sold;
};
const sell = (t: StockTarget, v: string, o: SellOpts) => change(t, [v], (tx, m) => sellIn(tx, t, m.get(v)!, o));
const giveBack = (t: StockTarget, v: string, sold: { taken: { expiryDate: string | null; qty: bigint }[]; short: bigint }, inPieces = false) =>
  change(t, [v], async (tx, m) => {
    await writeMovements(tx, await returnSale(tx, t, m.get(v)!, { inPieces, taken: sold.taken, short: sold.short }), BILL);
  });
const clear = (t: StockTarget, v: string) => change(t, [v], (tx, m) => clearShortage(tx, t, m.get(v)!, 'Counted again'));

async function shortOf(f: Fixture, variantId: string, branchId = f.branchId) {
  const [row] = await asSuperuser('select short_qty::text as packs, short_loose::text as loose from stock where branch_id = $1 and variant_id = $2', [branchId, variantId]);
  return { packs: parseQty((row?.packs as string) ?? '0'), loose: parseQty((row?.loose as string) ?? '0') };
}
const held = async (f: Fixture, v: string, branchId = f.branchId) =>
  (await batches(f, v, branchId)).map((b) => ({ packs: b.qty, loose: b.loose, expiry: b.expiry }));

// Movements, signed and in pieces, against the batches less the shortage. Branch Main only.
async function expectBalanced(f: Fixture, v: string, packSize = 1000n) {
  const pieces = (packs: bigint, loose: bigint) => (packs * packSize) / 1000n + loose;
  const moved = (await movements(f, v)).reduce((sum, m) => {
    if (m.type === 'expiry_change') return sum;
    const n = m.inPieces ? m.qty : pieces(m.qty, 0n);
    return ['out', 'write_off', 'sale'].includes(m.type) ? sum - n : sum + n;
  }, 0n);
  const short = await shortOf(f, v);
  const onHand = (await batches(f, v)).reduce((sum, b) => sum + pieces(b.qty, b.loose), 0n);
  expect(moved).toBe(onHand - pieces(short.packs, short.loose));
}

const BOXES = { unit: 'box', pieceUnit: 'pcs', packSize: '100' } as const;

// A batch whose date has passed cannot be added through the engine. Its movement keeps the sum right.
async function expiredBatch(f: Fixture, v: string, packs: number) {
  await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty) values ($1, $2, $3, seed_delivery($1, $2, $3), $4, $5)', [f.shopId, f.branchId, v, dateAfter(-1), packs]);
  await asSuperuser("insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name) values ($1, $2, $3, 'in', $4, 'Owner')", [f.shopId, f.branchId, v, packs]);
}

describe('selling', () => {
  it('takes the soonest date first, never expired stock, and says which dates it took', async () => {
    const f = await shopFixture('sell-order');
    const v = await product(f, { unit: 'pcs', tracksExpiry: true });
    const t = target(f);
    await expiredBatch(f, v, 5);
    await add(t, v, { qty: 2000n, expiryDate: null });
    await add(t, v, { qty: 2000n, expiryDate: dateAfter(9) });
    await add(t, v, { qty: 1000n, expiryDate: today() });
    const sold = await sell(t, v, { qty: 4000n });
    expect(sold.short).toBe(0n);
    expect(sold.taken).toEqual([
      { expiryDate: today(), qty: 1000n },
      { expiryDate: dateAfter(9), qty: 2000n },
      { expiryDate: null, qty: 1000n },
    ]);
    expect(await held(f, v)).toEqual([
      { packs: 5000n, loose: 0n, expiry: dateAfter(-1) },
      { packs: 1000n, loose: 0n, expiry: null },
    ]);
    const [row] = await asSuperuser("select bill_number, qty::text as qty from stock_movement where variant_id = $1 and type = 'sale'", [v]);
    expect(row).toMatchObject({ bill_number: BILL, qty: '4.000' });
    await expectBalanced(f, v);
  });

  it('sells loose pieces first, then opens packs, and records the pieces taken from each date', async () => {
    const f = await shopFixture('sell-pieces');
    const v = await product(f, { ...BOXES, tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(3) });
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(7) });
    await add(t, v, { qty: 10_000n, inPieces: true, expiryDate: dateAfter(7) });
    const sold = await sell(t, v, { qty: 130_000n, inPieces: true });
    expect(sold.taken).toEqual([
      { expiryDate: dateAfter(3), qty: 100_000n },
      { expiryDate: dateAfter(7), qty: 30_000n },
    ]);
    expect(await held(f, v)).toEqual([{ packs: 0n, loose: 80_000n, expiry: dateAfter(7) }]);
    await expectBalanced(f, v, 100_000n);
  });

  it('records what is missing as sold without stock, for this branch only', async () => {
    const f = await shopFixture('sell-short');
    const v = await product(f, { unit: 'pcs' });
    const t = target(f);
    await add(t, v, { qty: 1000n });
    expect(await sell(t, v, { qty: 3000n })).toMatchObject({ short: 2000n, taken: [{ expiryDate: null, qty: 1000n }] });
    await sell(t, v, { qty: 1000n });
    expect(await shortOf(f, v)).toEqual({ packs: 3000n, loose: 0n });
    expect(await shortOf(f, v, f.branch2Id)).toEqual({ packs: 0n, loose: 0n });
    expect((await movements(f, v)).filter((m) => m.type === 'sale').map((m) => m.qty)).toEqual([3000n, 1000n]);
    await expectBalanced(f, v);
  });

  it('refuses with what is left when selling without stock is off, and changes nothing', async () => {
    const f = await shopFixture('sell-refused');
    const v = await product(f, { ...BOXES, tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 40_000n, inPieces: true });
    await expiredBatch(f, v, 2);
    const refused = sell(t, v, { qty: 1000n, allowShort: false });
    expect(await codeOf(refused)).toBe('NOT_ENOUGH_STOCK');
    expect(await messageOf(refused)).toMatch(/^Only 40 pcs of Item .* can be sold from stock\.$/);
    expect(await held(f, v)).toHaveLength(2);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
    expect((await movements(f, v)).filter((m) => m.type === 'sale')).toEqual([]);
    await sell(t, v, { qty: 40_000n, inPieces: true, allowShort: false });
    expect(await messageOf(sell(t, v, { qty: 1000n, inPieces: true, allowShort: false }))).toMatch(
      /^Item .* has no stock that can be sold\. The stock in Vyom has expired\. Check the date\.$/,
    );
  });

  it('sees the first sale when two lines of one bill name the same variant', async () => {
    const f = await shopFixture('sell-twice');
    const v = await product(f, BOXES);
    const t = target(f);
    await add(t, v, { qty: 1000n });
    const [a, b] = await change(t, [v, v], async (tx, m) => [
      await sellIn(tx, t, m.get(v)!, { qty: 60_000n, inPieces: true }),
      await sellIn(tx, t, m.get(v)!, { qty: 60_000n, inPieces: true }),
    ]);
    expect([a!.short, b!.short]).toEqual([0n, 20_000n]);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 20_000n });
    expect(await held(f, v)).toEqual([]);
    await expectBalanced(f, v, 100_000n);
  });

  it('refuses amounts the unit cannot have, also for a product that is not counted', async () => {
    const f = await shopFixture('sell-amounts');
    const v = await product(f, { unit: 'pcs' });
    const t = target(f);
    expect(await codeOf(sell(t, v, { qty: 1500n }))).toBe('VALIDATION');
    expect(await codeOf(sell(t, v, { qty: 0n }))).toBe('VALIDATION');
    await asSuperuser('update product set counts_stock = false');
    expect(await codeOf(sell(t, v, { qty: 1500n }))).toBe('VALIDATION');
  });

  it('changes nothing for a product that is not counted, and refuses stock in for it', async () => {
    const f = await shopFixture('uncounted');
    const v = await product(f, { unit: 'pcs' });
    await asSuperuser('update product set counts_stock = false');
    const t = target(f);
    expect(await sell(t, v, { qty: 2000n, allowShort: false })).toEqual({ taken: [], short: 0n, movements: [] });
    await giveBack(t, v, { taken: [{ expiryDate: null, qty: 1000n }], short: 1000n });
    expect(await codeOf(add(t, v, { qty: 1000n }))).toBe('VALIDATION');
    expect(await movements(f, v)).toEqual([]);
    expect(await held(f, v)).toEqual([]);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
  });
});

describe('a shortage and stock in', () => {
  const addAndReport = (t: StockTarget, v: string, qty: bigint, inPieces = false) =>
    change(t, [v], (tx, m) => addStock(tx, t, m.get(v)!, { qty, inPieces, expiryDate: null, type: 'in', source: '', notes: '' }));

  it('is settled first, and the answer says how much', async () => {
    const f = await shopFixture('settle');
    const v = await product(f, { unit: 'pcs' });
    const t = target(f);
    await sell(t, v, { qty: 2000n });
    expect(await addAndReport(t, v, 10_000n)).toEqual({ packs: 2000n, loose: 0n });
    expect(await held(f, v)).toEqual([{ packs: 8000n, loose: 0n, expiry: null }]);
    expect(await addAndReport(t, v, 1000n)).toEqual({ packs: 0n, loose: 0n });
    expect((await movements(f, v)).filter((m) => m.type === 'in').map((m) => m.qty)).toEqual([10_000n, 1000n]);
    await expectBalanced(f, v);
  });

  it('of 30 pieces: a box of 100 is opened and 70 loose pieces are left', async () => {
    const f = await shopFixture('settle-open');
    const v = await product(f, BOXES);
    const t = target(f);
    await sell(t, v, { qty: 30_000n, inPieces: true });
    expect(await addAndReport(t, v, 1000n)).toEqual({ packs: 0n, loose: 30_000n });
    expect(await held(f, v)).toEqual([{ packs: 0n, loose: 70_000n, expiry: null }]);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
    await expectBalanced(f, v, 100_000n);
  });

  it('settles a box shortage first, then opens boxes for pieces', async () => {
    const f = await shopFixture('settle-both');
    const v = await product(f, BOXES);
    const t = target(f);
    await sell(t, v, { qty: 1000n });
    await sell(t, v, { qty: 250_000n, inPieces: true });
    expect(await addAndReport(t, v, 3000n)).toEqual({ packs: 1000n, loose: 200_000n });
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 50_000n });
    expect(await held(f, v)).toEqual([]);
    await expectBalanced(f, v, 100_000n);
  });

  it('of one box beside 40 loose pieces is settled only by a box', async () => {
    const f = await shopFixture('settle-box');
    const v = await product(f, BOXES);
    const t = target(f);
    await add(t, v, { qty: 40_000n, inPieces: true });
    await sell(t, v, { qty: 1000n });
    expect(await addAndReport(t, v, 200_000n, true)).toEqual({ packs: 0n, loose: 0n });
    expect(await shortOf(f, v)).toEqual({ packs: 1000n, loose: 0n });
    expect(await held(f, v)).toEqual([{ packs: 0n, loose: 40_000n, expiry: null }, { packs: 0n, loose: 200_000n, expiry: null }]);
    expect(await addAndReport(t, v, 1000n)).toEqual({ packs: 1000n, loose: 0n });
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
    await expectBalanced(f, v, 100_000n);
  });

  it('is set to nothing by correcting the count, with a movement for each kind', async () => {
    const f = await shopFixture('clear');
    const v = await product(f, BOXES);
    const t = target(f);
    await sell(t, v, { qty: 1000n });
    await sell(t, v, { qty: 30_000n, inPieces: true });
    await clear(t, v);
    await clear(t, v);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
    const counts = await asSuperuser("select qty::text as qty, in_pieces, notes, bill_number, unit_name from stock_movement where variant_id = $1 and type = 'count' order by in_pieces", [v]);
    expect(counts).toEqual([
      { qty: '1.000', in_pieces: false, notes: 'Counted again', bill_number: null, unit_name: 'box' },
      { qty: '30.000', in_pieces: true, notes: 'Counted again', bill_number: null, unit_name: 'pcs' },
    ]);
    await expectBalanced(f, v, 100_000n);
  });

  it('is never made by stock out', async () => {
    const f = await shopFixture('out-no-short');
    const v = await product(f, { unit: 'pcs' });
    const t = target(f);
    await add(t, v, { qty: 1000n });
    expect(await codeOf(remove(t, v, { qty: 2000n }))).toBe('NOT_ENOUGH_STOCK');
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
  });
});

describe('returning a sale', () => {
  it('lowers the shortage first and puts stock back with the dates it came from, pieces as loose', async () => {
    const f = await shopFixture('return');
    const v = await product(f, { ...BOXES, tracksExpiry: true });
    const t = target(f);
    await add(t, v, { qty: 1000n, expiryDate: dateAfter(3) });
    const sold = await sell(t, v, { qty: 130_000n, inPieces: true });
    await giveBack(t, v, sold, true);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
    expect(await held(f, v)).toEqual([{ packs: 0n, loose: 100_000n, expiry: dateAfter(3) }]);
    const [back] = await asSuperuser("select qty::text as qty, in_pieces, bill_number from stock_movement where variant_id = $1 and type = 'sale_cancel'", [v]);
    expect(back).toEqual({ qty: '130.000', in_pieces: true, bill_number: BILL });
    await expectBalanced(f, v, 100_000n);
  });

  it('puts back without a date what was sold without stock and has been settled since, also after the date passed', async () => {
    const f = await shopFixture('return-settled');
    const v = await product(f, { unit: 'pcs', tracksExpiry: true });
    const t = target(f);
    await sell(t, v, { qty: 3000n });
    await add(t, v, { qty: 2000n });
    await giveBack(t, v, { taken: [{ expiryDate: dateAfter(-1), qty: 1000n }], short: 3000n });
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 0n });
    // One transaction made both batches, so their order is not fixed.
    expect((await held(f, v)).sort((a, b) => Number(a.packs - b.packs))).toEqual([
      { packs: 1000n, loose: 0n, expiry: dateAfter(-1) },
      { packs: 2000n, loose: 0n, expiry: null },
    ]);
  });

  it('lowers only the shortage of the kind that was sold', async () => {
    const f = await shopFixture('return-kind');
    const v = await product(f, BOXES);
    const t = target(f);
    const box = await sell(t, v, { qty: 1000n });
    await sell(t, v, { qty: 30_000n, inPieces: true });
    await giveBack(t, v, box);
    expect(await shortOf(f, v)).toEqual({ packs: 0n, loose: 30_000n });
    await expectBalanced(f, v, 100_000n);
  });
});

describe('locking for stock', () => {
  it('copies what a bill line needs', async () => {
    const f = await shopFixture('copies');
    const v = await product(f, BOXES);
    await asSuperuser("update product set hsn = '4015', gst_rate = 12, asks_price = true, counts_stock = false");
    const locked = await change(target(f), [v], async (_, m) => m.get(v)!);
    expect(locked).toMatchObject({
      unitId: await unitId(f, 'box'),
      pieceUnitId: await unitId(f, 'pcs'),
      hsn: '4015',
      gstRate: 1200n,
      countsStock: false,
      asksPrice: true,
    });
  });

  it('leaves removed variants out when asked to, and refuses them otherwise', async () => {
    const f = await shopFixture('skip');
    const kept = await product(f, { unit: 'pcs' });
    const gone = await product(f, { unit: 'pcs' });
    await asSuperuser('update variant set archived_at = now() where id = $1', [gone]);
    const ids = [kept, gone, randomUUID()];
    expect(await codeOf(change(target(f), ids, async () => undefined))).toBe('NOT_FOUND');
    const found = await withShop(f.shopId, (tx) => lockForStock(tx, target(f), ids, { skipMissing: true }));
    expect([...found.keys()]).toEqual([kept]);
  });
});

describe('two counters selling the last pair', () => {
  it.each([true, false])('selling without stock %s', async (allowShort) => {
    const f = await shopFixture('last-pair');
    const v = await product(f, { unit: 'pcs' });
    const t = target(f);
    await add(t, v, { qty: 1000n });
    const first = hold(t, [v], (tx, m) => sellIn(tx, t, m.get(v)!, { qty: 1000n, allowShort }));
    await first.started;
    const second = sell(t, v, { qty: 1000n, allowShort });
    second.catch(() => undefined);
    await waitForLockWait(1);
    first.release();
    expect(await codeOf(first.done)).toBe('ok');
    expect(await codeOf(second)).toBe(allowShort ? 'ok' : 'NOT_ENOUGH_STOCK');
    expect(await shortOf(f, v)).toEqual({ packs: allowShort ? 1000n : 0n, loose: 0n });
    await expectBalanced(f, v);
  });
});
