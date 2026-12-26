// Two things at the same goods at the same moment. The test holds a lock, sends both, waits until both queue for it,
// then lets go: the one sent first goes first.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { lower, setValue } from '../src/deliveries.ts';
import { lockForStock, type StockTarget } from '../src/stock.ts';
import { billShop, ok, q, type Item, type Kit } from './bill-kit.ts';
import { holdTransaction, untilBlocked } from './helpers.ts';

let app: App;
let k: Kit;
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const stockIn = (variantId: string, qty: string) =>
  k.owner.post('/stock/in', { requestKey: randomUUID(), variantId, qty, inPieces: false, expiryDate: null, source: '', notes: '' }, k.at());
const sell = (lines: [Item, string][]) => k.owner.post('/bills', k.billBody(lines.map(([i, qty]) => k.line(i, { qty }))), k.at());

/** Sends both while `lock` is held, `first` ahead in the queue. */
async function inOrder<A, B>(lock: [string, unknown[]], first: () => Promise<A>, second: () => Promise<B>) {
  const held = await holdTransaction([lock]);
  const a = first();
  await untilBlocked(1);
  const b = second();
  await untilBlocked(2);
  await held.commit();
  return Promise.allSettled([a, b]);
}

/** On hand, waiting, and every delivery's size beside what is on hand plus gone. */
async function state(variantId: string) {
  const [s] = await q(
    `select (select coalesce(sum(qty), 0) from stock_batch where variant_id = $1)::float as held,
       (select short_qty from stock where variant_id = $1)::float as short,
       (select coalesce(sum(size), 0) from delivery where variant_id = $1)::float as size,
       (select coalesce(sum(qty), 0) from delivery_use where variant_id = $1 and delivery_id is not null)::float as gone,
       (select coalesce(sum(qty), 0) from delivery_use where variant_id = $1 and place = 'waiting')::float as waiting`,
    [variantId],
  );
  return s;
}

describe('a sale and the lowering of the same last goods', () => {
  async function lastOne() {
    const i = await k.item('Cement', { price: '150', stock: null, variant: { costPrice: '100' } });
    ok(await stockIn(i.variant, '1'));
    const [d] = await q('select id from delivery');
    const t: StockTarget = { shopId: k.shop.shopId, branchId: k.shop.branchId, actor: { id: k.shop.ownerId, name: 'Owner' } };
    const lowerIt = () =>
      withShop(t.shopId, async (tx) => {
        const v = (await lockForStock(tx, t, [i.variant])).get(i.variant)!;
        await lower(tx, t, v, d!.id, 1000n);
        await setValue(tx, t, d!.id, 0n);
      });
    const lock: [string, unknown[]] = ['select 1 from stock where variant_id = $1 for update', [i.variant]];
    return { i, lowerIt, lock };
  }

  it('lowered first: the bill is still made, and waits', async () => {
    const { i, lowerIt, lock } = await lastOne();
    const [lowered, bill] = await inOrder(lock, lowerIt, () => sell([[i, '1']]));
    expect(lowered.status).toBe('fulfilled');
    ok((bill as PromiseFulfilledResult<Awaited<ReturnType<typeof sell>>>).value, 201);
    expect(await state(i.variant)).toEqual({ held: 0, short: 1, size: 0, gone: 0, waiting: 1 });
  });

  it('sold first: the lowering is refused', async () => {
    const { i, lowerIt, lock } = await lastOne();
    const [bill, lowered] = await inOrder(lock, () => sell([[i, '1']]), lowerIt);
    ok((bill as PromiseFulfilledResult<Awaited<ReturnType<typeof sell>>>).value, 201);
    expect(String((lowered as PromiseRejectedResult).reason?.message)).toBe('1 pcs already gone. Enter 1 or more.');
    expect(await state(i.variant)).toEqual({ held: 0, short: 0, size: 1, gone: 1, waiting: 0 });
  });
});

describe('two deliveries at once', () => {
  it('settle one waiting sale between them, once', async () => {
    const i = await k.item('Cement', { price: '150', stock: null });
    ok(await sell([[i, '10']]), 201);
    const both = await inOrder(['select 1 from stock where variant_id = $1 for update', [i.variant]], () => stockIn(i.variant, '6'), () => stockIn(i.variant, '6'));
    for (const r of both) ok((r as PromiseFulfilledResult<Awaited<ReturnType<typeof stockIn>>>).value);
    expect(await state(i.variant)).toEqual({ held: 2, short: 0, size: 12, gone: 10, waiting: 0 });
  });
});

describe('a bill of two sizes while their cost price is changed', () => {
  async function twoSizes() {
    const v = (size: string) => ({ optionValues: [size], price: '150', piecePrice: null, barcode: '' });
    const made = await k.item('Shirt', { stock: null, optionNames: ['Size'], variants: [v('S'), v('M')] });
    const ids = (await q('select id from variant where product_id = $1 order by id', [made.product])).map((r) => r.id as string);
    const items = ids.map((variant) => ({ ...made, variant, price: '150' }));
    for (const id of ids) ok(await stockIn(id, '5')); // no cost price yet: the price of these is unknown
    const edit = async () => {
      const p = ok(await k.owner.get(`/products/${made.product}`, k.at()));
      const variants = [...p.variants].sort((a, b) => (a.id < b.id ? 1 : -1)).map((x) => ({ id: x.id, optionValues: x.optionValues, price: '150', piecePrice: null, barcode: '', costPrice: '90' }));
      const body = { ...made.body, version: p.version, variants };
      return () => k.owner.put(`/products/${made.product}`, body, k.at());
    };
    // The higher id is held: whoever goes first takes the lower one and stops here, the other queues behind it.
    const lock: [string, unknown[]] = ['select 1 from variant where id = $1 for update', [ids[1]]];
    return { items, edit: await edit(), bill: () => sell(items.map((i) => [i, '1'] as [Item, string])), lock };
  }
  const done = async (items: Item[]) => {
    expect(await q('select value::float as value from delivery order by seq')).toEqual([{ value: 450 }, { value: 450 }]);
    for (const i of items) expect(await state(i.variant)).toEqual({ held: 4, short: 0, size: 5, gone: 1, waiting: 0 });
  };

  it('bill first: neither fails', async () => {
    const { items, edit, bill, lock } = await twoSizes();
    const [a, b] = await inOrder(lock, bill, edit);
    ok((a as PromiseFulfilledResult<Awaited<ReturnType<typeof bill>>>).value, 201);
    ok((b as PromiseFulfilledResult<Awaited<ReturnType<typeof edit>>>).value, 204);
    await done(items);
  });

  it('change first: neither fails', async () => {
    const { items, edit, bill, lock } = await twoSizes();
    const [a, b] = await inOrder(lock, edit, bill);
    ok((a as PromiseFulfilledResult<Awaited<ReturnType<typeof edit>>>).value, 204);
    ok((b as PromiseFulfilledResult<Awaited<ReturnType<typeof bill>>>).value, 201);
    await done(items);
  });
});
