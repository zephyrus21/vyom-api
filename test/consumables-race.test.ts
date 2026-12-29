// Two things at the same consumable at the same moment. The test holds the stock row, sends both, waits until both queue,
// then lets go: the one sent first goes first.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billShop, ok, q, refused, type Item, type Kit } from './bill-kit.ts';
import { holdTransaction, untilBlocked, type Reply } from './helpers.ts';

let app: App;
let k: Kit;
let roll: Item;
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
  roll = await k.item('Till roll', { stock: '1', ownUse: true, variant: { costPrice: '20' } });
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const use = (requestKey: string = randomUUID()) => k.owner.post('/consumables/use', { requestKey, variantId: roll.variant, qty: '1', inPieces: false, notes: '' }, k.at());
const count = (found: string) =>
  k.owner.post('/consumables/count', { requestKey: randomUUID(), lines: [{ variantId: roll.variant, seen: { packs: '1', loose: '0' }, found: { packs: found, loose: '0' } }] }, k.at());

async function inOrder(first: () => Promise<Reply>, second: () => Promise<Reply>): Promise<[Reply, Reply]> {
  const held = await holdTransaction([['select 1 from stock where variant_id = $1 for update', [roll.variant]]]);
  const a = first();
  await untilBlocked(1);
  const b = second();
  await untilBlocked(2);
  await held.commit();
  return Promise.all([a, b]);
}
const moves = async () => (await q("select type, qty::float as qty from stock_movement where type <> 'opening' order by created_at")).map((m) => [m.type, m.qty]);
const onHand = async () => (await q('select coalesce(sum(qty), 0)::float as n from stock_batch'))[0]!.n;

describe('at the same moment', () => {
  it('two uses of the last roll: one gets it', async () => {
    const [a, b] = await inOrder(() => use(), () => use());
    ok(a);
    refused(b, 'NOT_ENOUGH_STOCK');
    expect(await moves()).toEqual([['used', 1]]);
    expect(await onHand()).toBe(0);
  });

  it('a use, then a count of what was seen before it: the line is not saved', async () => {
    const [a, b] = await inOrder(() => use(), () => count('0'));
    ok(a);
    expect(ok(b).lines[0].state).toBe('changed');
    expect(await moves()).toEqual([['used', 1]]);
  });

  it('a count, then a use: the use finds what the count left', async () => {
    const [a, b] = await inOrder(() => count('0'), () => use());
    expect(ok(a).lines[0].state).toBe('saved');
    refused(b, 'NOT_ENOUGH_STOCK');
    expect(await moves()).toEqual([['used', 1]]);
  });

  it('two counts: the second saw what is no longer there', async () => {
    const [a, b] = await inOrder(() => count('3'), () => count('3'));
    expect([ok(a).lines[0].state, ok(b).lines[0].state]).toEqual(['saved', 'changed']);
    expect(await onHand()).toBe(3);
  });

  it('the same key twice: used once', async () => {
    const key = randomUUID();
    const [a, b] = await inOrder(() => use(key), () => use(key));
    expect(ok(b)).toEqual(ok(a));
    expect(await moves()).toEqual([['used', 1]]);
  });
});
