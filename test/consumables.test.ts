// Using up what is for own use, putting it back, and counting many items at once.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { lossValues } from '../src/deliveries.ts';
import { reallyEarned } from '../src/profit.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import type { Client } from './helpers.ts';

let app: App;
let k: Kit;
let roll: Item; // for own use, cost 20.00
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
  roll = await own('Till roll');
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const own = (name: string, o: Body = {}) => k.item(name, { stock: '', ownUse: true, variant: { costPrice: '20' }, ...o });
const day = (days: number) => new Date(Date.parse(`${todayIn('Asia/Kolkata')}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const stockIn = async (i: Item, qty: string, o: Body = {}) =>
  ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, expiryDate: null, source: '', notes: '', ...o }, k.at()));
const use = (i: Item, qty: string, o: Body = {}, c: Client = k.owner, branch?: string) =>
  c.post('/consumables/use', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, notes: '', ...o }, k.at(branch));
const putBack = (useId: string, qty: string, o: Body = {}, c: Client = k.owner, branch?: string) =>
  c.post(`/stock/uses/${useId}/put-back`, { requestKey: randomUUID(), qty, notes: '', ...o }, k.at(branch));
const line = (i: Item, seen: [string, string?], found: [string, string?]) => ({
  variantId: i.variant,
  seen: { packs: seen[0], loose: seen[1] ?? '0' },
  found: { packs: found[0], loose: found[1] ?? '0' },
});
const count = async (lines: Body[], c: Client = k.owner) => ok(await c.post('/consumables/count', { requestKey: randomUUID(), lines }, k.at())).lines.map((l: Body) => l.state);
const usesList = async (query = '', c: Client = k.owner) => ok(await c.get(`/consumables/uses${query}`, k.at()));
const lastUse = async (i: Item) => (await q("select id from stock_movement where variant_id = $1 and type = 'used' order by created_at desc limit 1", [i.variant]))[0]!.id as string;

/** Every movement, oldest first, as [type, qty, in pieces, by count]. */
const moves = async (i: Item) =>
  (await q('select type, qty::float as qty, in_pieces, by_count from stock_movement where variant_id = $1 order by created_at', [i.variant])).map((m) => [m.type, m.qty, m.in_pieces, m.by_count]);
/** Piles, oldest delivery first, as [packs, loose, expiry date]. */
const piles = async (i: Item) =>
  (
    await q(
      'select b.qty::float as packs, b.loose_qty::float as loose, b.expiry_date::text as expiry from stock_batch b join delivery d on d.id = b.delivery_id where b.variant_id = $1 order by d.seq, b.expiry_date',
      [i.variant],
    )
  ).map((b) => [b.packs, b.loose, b.expiry]);
/** The delivery uses of each movement that has any, oldest movement first: [type, qty...]. */
const uses = async (i: Item) =>
  (
    await q(
      `select m.type, array_agg(u.qty::float order by u.seq) as qty from delivery_use u join stock_movement m on m.id = u.movement_id
       where u.variant_id = $1 group by m.id, m.type, m.created_at order by m.created_at`,
      [i.variant],
    )
  ).map((r) => [r.type, ...r.qty]);
/** What the uses of this variant cost, as profit will read them: paise, oldest first. */
async function worth(i: Item): Promise<(bigint | null)[]> {
  const rows = await q("select id, qty::text, in_pieces, loss_each::text from stock_movement where variant_id = $1 and type = 'used' order by created_at", [i.variant]);
  const values = await withShop(k.shop.shopId, (tx) => lossValues(tx, k.shop.shopId, rows.map((r) => ({ id: r.id, qty: r.qty, inPieces: r.in_pieces, lossEach: r.loss_each }))));
  return rows.map((r) => values.get(r.id) ?? null);
}

describe("the spec's till rolls", () => {
  it('20 in, 6 used, 1 put back, 11 counted', async () => {
    await stockIn(roll, '20');
    expect(ok(await use(roll, '6', { notes: 'for the counter' }))).toMatchObject({ variantId: roll.variant, stock: { packs: '14', loose: '0' } });
    expect(ok(await putBack(await lastUse(roll), '1')).stock).toEqual({ packs: '15', loose: '0' });
    expect(await count([line(roll, ['15'], ['11'])])).toEqual(['saved']);

    expect(await moves(roll)).toEqual([
      ['in', 20, false, false],
      ['used', 6, false, false],
      ['used_back', 1, false, false],
      ['used', 4, false, true],
    ]);
    expect(await piles(roll)).toEqual([[11, 0, null]]);
    expect(await uses(roll)).toEqual([
      ['used', 6],
      ['used_back', -1],
      ['used', 4],
    ]);
    expect(await worth(roll)).toEqual([12000n, 8000n]);
    // The put-back names its use and carries the same figure.
    expect(await q("select gives_back, loss_each::text from stock_movement where type = 'used_back'")).toEqual([
      { gives_back: (await q("select id from stock_movement where type = 'used' and not by_count"))[0]!.id, loss_each: '20.00' },
    ]);
    const list = await usesList();
    expect(list.items.map((u: Body) => [u.qty, u.left, u.byCount, u.notes, u.name, u.actorName])).toEqual([
      ['4', '4', true, '', 'Till roll', 'Owner'],
      ['6', '5', false, 'for the counter', 'Till roll', 'Owner'],
    ]);
    expect(list.next).toBeNull();
  });
});

describe('a use', () => {
  it('takes the soonest date first, and is put back last delivery first, into the date it came from', async () => {
    const ink = await own('Ink', { tracksExpiry: true });
    await stockIn(ink, '5', { expiryDate: day(30) });
    await stockIn(ink, '5', { expiryDate: day(90) });
    ok(await use(ink, '7'));
    expect(await piles(ink)).toEqual([[3, 0, day(90)]]);
    ok(await putBack(await lastUse(ink), '3'));
    expect(await piles(ink)).toEqual([
      [1, 0, day(30)],
      [5, 0, day(90)],
    ]);
  });

  it('of pieces opens packs, and goes back as pieces; of packs goes back as packs', async () => {
    const pins = await own('Pins', { unitId: k.box, packSize: '10', pieceUnitId: k.pcs, variant: { costPrice: '100' } });
    await stockIn(pins, '3');
    ok(await use(pins, '13', { inPieces: true }));
    expect(await piles(pins)).toEqual([[1, 7, null]]);
    ok(await putBack(await lastUse(pins), '5'));
    expect(await piles(pins)).toEqual([[1, 12, null]]);
    ok(await use(pins, '1'));
    const box = await lastUse(pins);
    expect(refused(await putBack(box, '2'), 'VALIDATION').message).toBe('Only 1 box of this use can still be put back.');
    ok(await putBack(box, '1'));
    expect(await piles(pins)).toEqual([[1, 12, null]]);
  });

  it('takes no more than is there', async () => {
    await stockIn(roll, '3');
    expect(refused(await use(roll, '4'), 'NOT_ENOUGH_STOCK').message).toBe('Only 3 pcs in stock. Count it first.');
    expect(refused(await use(roll, '0.5'), 'VALIDATION').message).toContain('whole number');
    expect(await moves(roll)).toEqual([['in', 3, false, false]]);
  });

  it('keeps no figure where the cost is not known', async () => {
    const tape = await own('Tape', { variant: {} });
    await stockIn(tape, '2');
    ok(await use(tape, '1'));
    expect((await q("select loss_each from stock_movement where type = 'used'"))[0]!.loss_each).toBeNull();
    expect(await worth(tape)).toEqual([null]);
  });

  it('cannot be put back more than once over, from another branch, or in another counting', async () => {
    await stockIn(roll, '5');
    ok(await use(roll, '3'));
    const id = await lastUse(roll);
    expect(refused(await putBack(id, '4'), 'VALIDATION').message).toBe('Only 3 pcs of this use can still be put back.');
    ok(await putBack(id, '2'));
    expect(refused(await putBack(id, '2'), 'VALIDATION').message).toBe('Only 1 pcs of this use can still be put back.');
    ok(await putBack(id, '1'));
    expect(refused(await putBack(id, '1'), 'VALIDATION').message).toBe('All of this use has been put back.');
    const second = await k.secondBranch();
    refused(await putBack(id, '1', {}, k.owner, second), 'NOT_FOUND');
    refused(await putBack(randomUUID(), '1'), 'NOT_FOUND');
    // A movement that is no use.
    refused(await putBack((await q("select id from stock_movement where type = 'in'"))[0]!.id, '1'), 'NOT_FOUND');

    // All of it taken out, and the unit changed: the old use can't go back.
    ok(await use(roll, '5'));
    await q('update product set unit_id = $1 where id = $2', [k.box, roll.product]);
    expect(refused(await putBack(await lastUse(roll), '1'), 'VALIDATION').message).toBe(
      "Till roll came in counted by pcs and is counted differently now, so it can't be put back. Set the product's unit and pack size back first.",
    );
  });

  it('is put back after its pile was emptied', async () => {
    await stockIn(roll, '2');
    ok(await use(roll, '2'));
    expect(await piles(roll)).toEqual([]);
    ok(await putBack(await lastUse(roll), '2'));
    expect(await piles(roll)).toEqual([[2, 0, null]]);
  });

  it('may name who took it: someone of the Staff list who works at this branch now', async () => {
    await stockIn(roll, '5');
    const second = await k.secondBranch();
    const person = async (name: string, branch: string, to: string | null) => {
      const [{ id }] = await q('insert into person (shop_id, branch_id, name) values ($1, $2, $3) returning id', [k.shop.shopId, branch, name]);
      await q('insert into person_stint (shop_id, person_id, from_day, to_day) values ($1, $2, $3, $4)', [k.shop.shopId, id, day(-30), to]);
      return id as string;
    };
    const here = await person('Ravi', k.shop.branchId, null);
    const lastDayToday = await person('Meena', k.shop.branchId, day(0));
    for (const bad of [await person('Away', second, null), await person('Gone', k.shop.branchId, day(-1)), randomUUID()]) {
      expect(refused(await use(roll, '1', { personId: bad }), 'VALIDATION').message).toBe('Choose someone from the Staff list who works at this branch now.');
    }
    ok(await use(roll, '1', { personId: here }));
    ok(await use(roll, '1', { personId: lastDayToday }));
    ok(await use(roll, '1', { personId: null }));
    expect((await usesList()).items.map((u: Body) => u.personName)).toEqual([null, 'Meena', 'Ravi']);
  });
});

describe('a count', () => {
  const countedAt = async (i: Item, branch = k.shop.branchId) =>
    (await q('select counted_at::text as at from stock where variant_id = $1 and branch_id = $2', [i.variant, branch]))[0]?.at ?? null;

  it('that finds what was expected writes no movement, but is noted as counted; a line that changed is not', async () => {
    await stockIn(roll, '10');
    ok(await use(roll, '2'));
    expect(await countedAt(roll)).toBeNull();
    expect(await count([line(roll, ['9'], ['9'])])).toEqual(['changed']);
    expect(await countedAt(roll)).toBeNull();
    expect(await count([line(roll, ['8'], ['8'])])).toEqual(['same']);
    const first = await countedAt(roll);
    expect(first).not.toBeNull();
    expect(await moves(roll)).toHaveLength(2);
    expect(await count([line(roll, ['8'], ['7'])])).toEqual(['saved']);
    expect(await countedAt(roll)).not.toBe(first);
  });

  it('typed wrong is put right by counting again', async () => {
    await stockIn(roll, '15');
    expect(await count([line(roll, ['15'], ['1'])])).toEqual(['saved']);
    expect(await count([line(roll, ['1'], ['15'])])).toEqual(['saved']);
    expect(await moves(roll)).toEqual([
      ['in', 15, false, false],
      ['used', 14, false, true],
      ['used_back', 14, false, true],
    ]);
    expect((await usesList()).items.map((u: Body) => u.left)).toEqual(['0']);
    const month = todayIn('Asia/Kolkata').slice(0, 7);
    const earned = await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId], { from: month, to: month }));
    expect(earned.get(`${month}|${k.shop.branchId}`)!.used).toBe(0n);
  });

  it('that agreed confirms what was used before it: more found afterwards is found stock', async () => {
    await stockIn(roll, '10');
    ok(await use(roll, '5'));
    expect(await count([line(roll, ['5'], ['5'])])).toEqual(['same']);
    expect(await count([line(roll, ['5'], ['10'])])).toEqual(['saved']);
    expect((await moves(roll)).at(-1)).toEqual(['count', 5, false, true]);
    expect(await worth(roll)).toEqual([10000n]);
    expect((await usesList()).items[0].left).toBe('5');
  });

  it('puts back only what was used since the count before, also when that one used something', async () => {
    await stockIn(roll, '10');
    expect(await count([line(roll, ['10'], ['8'])])).toEqual(['saved']);
    expect(await count([line(roll, ['8'], ['7'])])).toEqual(['saved']);
    expect(await count([line(roll, ['7'], ['10'])])).toEqual(['saved']);
    expect((await moves(roll)).slice(-2)).toEqual([
      ['used_back', 1, false, true],
      ['count', 2, false, true],
    ]);
  });

  it('puts back a use in pieces when whole packs more are found, and a use of packs when they are found loose', async () => {
    const box = (name: string) => own(name, { unitId: k.box, packSize: '10', pieceUnitId: k.pcs, variant: { costPrice: '100' } });
    const total = async (i: Item) => (await piles(i)).reduce((n, [packs, loose]) => n + packs! * 10 + loose!, 0);
    const [rolls, pins, tags] = [await box('Rolls'), await box('Pins'), await box('Tags')];
    for (const i of [rolls, pins, tags]) await stockIn(i, '3');

    ok(await use(rolls, '10', { inPieces: true }));
    expect(await count([line(rolls, ['2'], ['3'])])).toEqual(['saved']);
    expect((await moves(rolls)).slice(1)).toEqual([
      ['used', 10, true, false],
      ['used_back', 10, true, true],
    ]);
    expect(await total(rolls)).toBe(30);

    ok(await use(pins, '1'));
    expect(await count([line(pins, ['2'], ['2', '10'])])).toEqual(['saved']);
    expect((await moves(pins)).slice(1)).toEqual([
      ['used', 1, false, false],
      ['used_back', 1, false, true],
    ]);
    expect(await total(pins)).toBe(30);

    // Part of a box can't go back into a use of a box.
    ok(await use(tags, '1'));
    expect(await count([line(tags, ['2'], ['3', '3'])])).toEqual(['saved']);
    expect((await moves(tags)).slice(2)).toEqual([
      ['used_back', 1, false, true],
      ['count', 3, true, true],
    ]);
    ok(await use(tags, '1'));
    expect(await count([line(tags, ['2', '3'], ['2', '6'])])).toEqual(['saved']);
    expect((await moves(tags)).at(-1)).toEqual(['count', 3, true, true]);
    expect(await total(tags)).toBe(26);
  });

  it('that finds more puts back the uses since the last count, newest first, and takes in the rest', async () => {
    await stockIn(roll, '10');
    ok(await use(roll, '2')); // before the count: stays
    expect(await count([line(roll, ['8'], ['7'])])).toEqual(['saved']);
    ok(await use(roll, '2'));
    ok(await use(roll, '1'));
    // 4 there, 6 found: the last use whole, then 1 of the one before.
    expect(await count([line(roll, ['4'], ['6'])])).toEqual(['saved']);
    expect((await uses(roll)).slice(-2)).toEqual([
      ['used_back', -1],
      ['used_back', -1],
    ]);
    expect((await usesList()).items.map((u: Body) => u.left)).toEqual(['0', '1', '1', '2']);

    // 3 more than all uses since that count: nothing is left to put back, so it is found stock.
    ok(await use(roll, '2'));
    expect(await count([line(roll, ['4'], ['9'])])).toEqual(['saved']);
    expect((await moves(roll)).slice(-2)).toEqual([
      ['used_back', 2, false, true],
      ['count', 3, false, true],
    ]);
    expect((await q("select notes from stock_movement where type = 'count'"))[0]!.notes).toBe('Found while counting');
    expect((await q('select kind, size::float as size, value::text from delivery order by seq desc limit 1'))[0]).toEqual({ kind: 'in', size: 3, value: '60.00' });
    expect(await piles(roll)).toEqual([
      [6, 0, null],
      [3, 0, null],
    ]);
  });

  it('first puts back uses of the same kind, packs or pieces', async () => {
    const pins = await own('Pins', { unitId: k.box, packSize: '10', pieceUnitId: k.pcs, variant: { costPrice: '100' } });
    await stockIn(pins, '5');
    // Only a pack was opened: the same amount.
    expect(await count([line(pins, ['5'], ['4', '10'])])).toEqual(['same']);
    ok(await use(pins, '1'));
    ok(await use(pins, '3', { inPieces: true })); // 3 boxes + 7
    // One box more: the use of a box, not the newer use of pieces.
    expect(await count([line(pins, ['3', '7'], ['4', '7'])])).toEqual(['saved']);
    expect((await moves(pins)).at(-1)).toEqual(['used_back', 1, false, true]);
    // Pieces more than were used in pieces since the last count: all found.
    expect(await count([line(pins, ['4', '7'], ['4', '9'])])).toEqual(['saved']);
    expect((await moves(pins)).at(-1)).toEqual(['count', 2, true, true]);
    // Fewer: whole boxes are used as boxes, other amounts as pieces.
    // What was just found is confirmed first, or a lower count would take it back.
    expect(await count([line(pins, ['4', '9'], ['4', '9'])])).toEqual(['same']);
    expect(await count([line(pins, ['4', '9'], ['3', '9'])])).toEqual(['saved']);
    expect((await moves(pins)).at(-1)).toEqual(['used', 1, false, true]);
    expect(await count([line(pins, ['3', '9'], ['2', '15'])])).toEqual(['saved']);
    expect((await moves(pins)).at(-1)).toEqual(['used', 4, true, true]);
  });

  it('down to nothing takes every pile', async () => {
    const ink = await own('Ink', { tracksExpiry: true });
    await stockIn(ink, '2', { expiryDate: day(30) });
    await stockIn(ink, '3', { expiryDate: day(60) });
    expect(await count([line(ink, ['5'], ['0'])])).toEqual(['saved']);
    expect(await piles(ink)).toEqual([]);
    expect(await worth(ink)).toEqual([10000n]);
  });

  it('of 200 lines saves all but the one that changed meanwhile', async () => {
    const [{ id: product }] = await q(
      'insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry, own_use) values ($1, $2, $3, 0, false, true) returning id',
      [k.shop.shopId, 'Cups', k.pcs],
    );
    const ids = (await q('insert into variant (shop_id, product_id, price, sort_order) select $1, $2, 0, n from generate_series(1, 200) n returning id', [k.shop.shopId, product])).map((r) => r.id as string);
    const lines = ids.map((variantId, i) => ({ variantId, seen: { packs: i === 7 ? '1' : '0', loose: '0' }, found: { packs: '1', loose: '0' } }));
    const got = await count(lines);
    expect(got.filter((s: string) => s === 'saved')).toHaveLength(199);
    expect(got[7]).toBe('changed');
    expect((await q('select count(*)::int as n from stock_batch'))[0]!.n).toBe(199);
    refused(await k.owner.post('/consumables/count', { requestKey: randomUUID(), lines: [...lines, lines[0]] }, k.at()), 'VALIDATION');
  });

  it('never takes in a part of a pack as packs: what pieces uses leave of a pack is found as pieces', async () => {
    const pins = await own('Pins', { unitId: k.box, packSize: '10', pieceUnitId: k.pcs, variant: { costPrice: '100' } });
    await stockIn(pins, '3');
    ok(await use(pins, '4', { inPieces: true }));
    ok(await use(pins, '4', { inPieces: true })); // 2 boxes + 2
    expect(await count([line(pins, ['2', '2'], ['3', '2'])])).toEqual(['saved']);
    expect((await moves(pins)).slice(3)).toEqual([
      ['used_back', 4, true, true],
      ['used_back', 4, true, true],
      ['count', 2, true, true],
    ]);
    expect(await piles(pins)).toEqual([
      [3, 0, null],
      [0, 2, null],
    ]);
    expect((await q('select size::float as size, value::text from delivery order by seq desc limit 1'))[0]).toEqual({ size: 2, value: '20.00' });
  });

  const earnedNow = async () => {
    const month = todayIn('Asia/Kolkata').slice(0, 7);
    return (await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId], { from: month, to: month }))).get(`${month}|${k.shop.branchId}`)!;
  };
  const movementRows = async () => ok(await k.owner.get(`/reports/stock-movements?from=${day(0)}&to=${day(0)}`, k.at())).tables[0].rows[0].slice(3);

  it('typed too high takes back what it found when counted again: no use, no loss, no change of profit', async () => {
    await stockIn(roll, '10');
    const [was, wasPiles] = [await earnedNow(), await piles(roll)];
    expect(await count([line(roll, ['10'], ['100'])])).toEqual(['saved']);
    expect(await count([line(roll, ['100'], ['10'])])).toEqual(['saved']);
    expect((await moves(roll)).slice(1)).toEqual([
      ['count', 90, false, true],
      ['out', 90, false, true],
    ]);
    expect((await q("select is_loss, loss_each, notes from stock_movement where type = 'out'"))[0]).toEqual({ is_loss: false, loss_each: null, notes: 'Found by mistake in the count before' });
    expect(await piles(roll)).toEqual(wasPiles);
    expect(await earnedNow()).toEqual(was);
    expect((await usesList()).items).toEqual([]);
    expect(ok(await k.owner.get(`/reports/stock-used?from=${day(0)}&to=${day(0)}`, k.at())).tables[0].rows).toEqual([]);
    // Opening, came in, sold, taken out, used, corrections, closing: the 10 came in, and the count's mistake nets out.
    expect((await movementRows()).map(Number)).toEqual([0, 10, 0, 0, 0, 0, 10]);
  });

  it('typed too high, with some used since, takes back only what was found', async () => {
    await stockIn(roll, '10');
    await count([line(roll, ['10'], ['100'])]);
    ok(await use(roll, '3'));
    expect(await count([line(roll, ['97'], ['7'])])).toEqual(['saved']);
    expect((await moves(roll)).slice(2)).toEqual([
      ['used', 3, false, false],
      ['out', 90, false, true],
    ]);
    expect((await earnedNow()).used).toBe(6000n);
    // Lower than what there was before the mistake: the rest is a use.
    await count([line(roll, ['7'], ['100'])]);
    await count([line(roll, ['100'], ['5'])]);
    expect((await moves(roll)).slice(-2)).toEqual([
      ['out', 93, false, true],
      ['used', 2, false, true],
    ]);
  });

  it('typed too high and then confirmed by a count stays: less afterwards is used', async () => {
    await stockIn(roll, '10');
    await count([line(roll, ['10'], ['100'])]);
    expect(await count([line(roll, ['100'], ['100'])])).toEqual(['same']);
    await count([line(roll, ['100'], ['99'])]);
    expect((await moves(roll)).at(-1)).toEqual(['used', 1, false, true]);
  });

  /** Moves the counts so far to `at` (SQL): the movements and the mark together, so that their order stays. */
  const countedOn = async (at: string) => {
    await q(`update stock_movement set created_at = ${at} where by_count`);
    await q(`update stock set counted_at = (select min(created_at) from stock_movement where by_count) - interval '1 millisecond' where counted_at is not null`);
  };

  it('that found stock is a real find from the next day on: a lower count is a use', async () => {
    expect(await count([line(roll, ['0'], ['100'])])).toEqual(['saved']);
    await countedOn("created_at - interval '21 days'");
    expect(await count([line(roll, ['100'], ['40'])])).toEqual(['saved']);
    expect((await moves(roll)).at(-1)).toEqual(['used', 60, false, true]);
    expect((await earnedNow()).used).toBe(120000n);
  });

  it("goes by the shop's day, not by UTC's", async () => {
    // A zone in which it is just after midnight now (at midnight UTC: just after one). Etc/GMT-5 is five hours ahead of UTC.
    const hour = new Date().getUTCHours();
    const ahead = hour === 0 ? 1 : hour <= 12 ? -hour : 24 - hour;
    const zone = `Etc/GMT${ahead > 0 ? '-' : '+'}${Math.abs(ahead)}`;
    await q('update shop set timezone = $1', [zone]);
    const midnight = `(date_trunc('day', now() at time zone '${zone}') at time zone '${zone}')`;

    // Found just after midnight today, taken back now.
    await count([line(roll, ['0'], ['10'])]);
    await countedOn(`${midnight} + interval '1 second'`);
    await count([line(roll, ['10'], ['4'])]);
    expect((await moves(roll)).at(-1)).toEqual(['out', 6, false, true]);
    // Found just before midnight, counted lower just after: used.
    await count([line(roll, ['4'], ['20'])]);
    await countedOn(`${midnight} - interval '1 minute'`);
    await count([line(roll, ['20'], ['15'])]);
    expect((await moves(roll)).at(-1)).toEqual(['used', 5, false, true]);
  });

  it('does not take back a stock-in by hand made after it', async () => {
    await stockIn(roll, '10');
    await count([line(roll, ['10'], ['30'])]);
    await stockIn(roll, '5');
    await count([line(roll, ['35'], ['10'])]);
    expect((await moves(roll)).slice(-2)).toEqual([
      ['out', 20, false, true],
      ['used', 5, false, true],
    ]);
    // What came in by hand is still there; the use took the oldest.
    expect(await piles(roll)).toEqual([
      [5, 0, null],
      [5, 0, null],
    ]);
  });

  it('of packs holds loose pieces of one pile as packs again, as far as it says', async () => {
    const box = (name: string) => own(name, { unitId: k.box, packSize: '10', pieceUnitId: k.pcs, variant: { costPrice: '100' } });
    const rolls = await box('Rolls');
    await stockIn(rolls, '3');
    ok(await use(rolls, '10', { inPieces: true }));
    expect(await count([line(rolls, ['2'], ['3'])])).toEqual(['saved']);
    expect(await piles(rolls)).toEqual([[3, 0, null]]);
    ok(await use(rolls, '1'));
    // Put back by hand, a use in pieces stays pieces until a count says there is a box.
    ok(await use(rolls, '10', { inPieces: true }));
    ok(await putBack(await lastUse(rolls), '10'));
    expect(await piles(rolls)).toEqual([[1, 10, null]]);
    const before = await moves(rolls);
    expect(await count([line(rolls, ['1', '10'], ['1', '10'])])).toEqual(['same']);
    expect(await piles(rolls)).toEqual([[1, 10, null]]);
    expect(await count([line(rolls, ['1', '10'], ['2'])])).toEqual(['same']);
    expect(await piles(rolls)).toEqual([[2, 0, null]]);
    expect(await moves(rolls)).toEqual(before);

    // Two halves of a box from two deliveries stay two halves.
    const pins = await box('Pins');
    await stockIn(pins, '5', { inPieces: true });
    await stockIn(pins, '5', { inPieces: true });
    expect(await count([line(pins, ['0', '10'], ['1'])])).toEqual(['same']);
    expect(await piles(pins)).toEqual([
      [0, 5, null],
      [0, 5, null],
    ]);
  });

  it('saves the others when an item was put away or is no longer for own use', async () => {
    const [tape, glue] = [await own('Tape'), await own('Glue')];
    for (const i of [roll, tape, glue]) await stockIn(i, '2');
    await q('update variant set archived_at = now() where id = $1', [tape.variant]);
    await q('update product set own_use = false where id = $1', [glue.product]);
    expect(await count([line(tape, ['2'], ['1']), line(roll, ['2'], ['1']), line(glue, ['2'], ['1'])])).toEqual(['changed', 'saved', 'changed']);
    expect(await moves(tape)).toHaveLength(1);
    expect(await moves(glue)).toHaveLength(1);
    const lines = [line(roll, ['1'], ['0']), { ...line(roll, ['1'], ['0']), variantId: randomUUID() }];
    refused(await k.owner.post('/consumables/count', { requestKey: randomUUID(), lines }, k.at()), 'NOT_FOUND');
    expect(await moves(roll)).toHaveLength(2);
  });

  it('refuses the same item twice, and pieces where there are none', async () => {
    for (const lines of [[line(roll, ['0'], ['1']), line(roll, ['0'], ['2'])], [line(roll, ['0'], ['0', '1'])], []]) {
      refused(await k.owner.post('/consumables/count', { requestKey: randomUUID(), lines }, k.at()), 'VALIDATION');
    }
  });

  it('lists what is expected in this branch', async () => {
    await stockIn(roll, '4');
    const soap = await k.item('Soap');
    const got = ok(await k.owner.get('/consumables/count', k.at()));
    expect(got.items).toEqual([expect.objectContaining({ variantId: roll.variant, name: 'Till roll', unitName: 'pcs', pieceName: null, packs: '4', loose: '0' })]);
    expect(JSON.stringify(got)).not.toContain(soap.variant);
    expect(ok(await k.owner.get('/consumables/count', k.at(await k.secondBranch()))).items[0].packs).toBe('0');
  });
});

describe('waste with no known cost', () => {
  const reason = async (name: string) => (await q('select id from stock_reason where name = $1', [name]))[0]!.id as string;
  const damage = async (i: Item, qty: string) =>
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, reasonId: await reason('Damaged'), isLoss: true, notes: '' }, k.at()));
  const ownUse = async (i: Item) => {
    const p = ok(await k.owner.get(`/products/${i.product}`, k.at()));
    const variants = [{ id: i.variant, optionValues: [], price: i.price, piecePrice: null, barcode: '' }];
    ok(await k.owner.put(`/products/${i.product}`, { ...i.body, ownUse: true, version: p.version, variants }, k.at()), 204);
  };

  it('is never worth nothing, nor the selling price it once had', async () => {
    const bags = await own('Bags', { variant: {} });
    await stockIn(bags, '10');
    const sold = await k.item('Jute bag', { price: '50', stock: '10' });
    await ownUse(sold);
    const soap = await k.item('Soap', { price: '100' });
    await damage(bags, '4');
    await damage(sold, '4');
    await damage(soap, '1');
    const [batch] = await q('select id, version from stock_batch where variant_id = $1', [sold.variant]);
    ok(await k.owner.post(`/stock/batches/${batch!.id}/write-off`, { version: batch!.version }, k.at()), 204);

    expect((await q('select loss_each::text as each from stock_movement where is_loss order by created_at')).map((m) => m.each)).toEqual([null, null, '100.00', null]);
    const month = todayIn('Asia/Kolkata').slice(0, 7);
    const earned = (await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId], { from: month, to: month }))).get(`${month}|${k.shop.branchId}`)!;
    expect([earned.losses.stock, earned.open.lossesWithoutCost]).toEqual([10000n, 3]);
    const history = ok(await k.owner.get(`/products/${bags.product}/history`, k.at())).items as Body[];
    expect(history.filter((m) => m.isLoss).map((m) => m.lossValue ?? null)).toEqual([null]);
    const today = day(0);
    const [report] = ok(await k.owner.get(`/reports/stock-losses?from=${today}&to=${today}&branch=${k.shop.branchId}`, k.at())).tables;
    expect(report.total.at(-1)).toBe('100.00');
  });
});

describe('a count while sales wait for stock again', () => {
  const buy = async (i: Item, qty: string) => {
    const supplierId = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: `Sharma ${i.variant}`, daysToPay: 10 }, k.at()), 201).id;
    const lines = [{ variantId: i.variant, qty, price: '20' }];
    return ok(await k.owner.post('/purchases', { requestKey: randomUUID(), kind: 'purchase', supplierId, billState: 'later', billDate: day(0), lines }, k.at()), 201);
  };
  const cancel = async (p: Body) => ok(await k.owner.post(`/purchases/${p.id}/cancel`, { requestKey: randomUUID(), reason: 'Wrong entry', version: p.version }, k.at()));
  const lower = async (p: Body, qty: string) => {
    const l = p.lines[0];
    const lines = [{ lineNo: l.lineNo, variantId: l.variantId, qty, inPieces: false, price: l.price, gstRate: l.gstRate, expiryDate: null }];
    const { discount, charges, typedTotal } = p.amounts;
    const body = { requestKey: randomUUID(), version: p.version, kind: p.kind, supplierId: p.supplierId, billState: p.billState, billNo: p.billNo, billDate: p.billDate, pricesWithGst: p.pricesWithGst, discount, charges, typedTotal, note: p.note, lines };
    ok(await k.owner.put(`/purchases/${p.id}`, body, k.at()));
  };
  /** Sold 5 short, bought 10, marked for own use. */
  const settled = async (name: string) => {
    const i = await k.item(name, { stock: null, variant: { costPrice: '20' } });
    await k.make([k.line(i, { qty: '5' })]);
    const p = await buy(i, '10');
    const got = ok(await k.owner.get(`/products/${i.product}`, k.at()));
    const variants = [{ id: i.variant, optionValues: [], price: i.price, piecePrice: null, barcode: '', costPrice: '20' }];
    ok(await k.owner.put(`/products/${i.product}`, { ...i.body, ownUse: true, version: got.version, variants }, k.at()), 204);
    return { item: i, purchase: p };
  };
  const short = async (i: Item) => (await q('select short_qty::float as n from stock where variant_id = $1', [i.variant]))[0]!.n;
  const held = async (i: Item) => (await piles(i)).reduce((n, p) => n + p[0], 0);
  /** What the sale's cost is made of, row by row. */
  const sale = async (i: Item) =>
    (await q('select place, qty::float as qty from delivery_use where variant_id = $1 and bill_id is not null order by seq', [i.variant])).map((u) => [u.place, u.qty]);
  const earned = async () => {
    const month = todayIn('Asia/Kolkata').slice(0, 7);
    const e = (await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId], { from: month, to: month }))).get(`${month}|${k.shop.branchId}`)!;
    return { earned: e.earned, used: e.used, losses: e.losses.stock, notCounted: e.notCounted };
  };
  const minus = (a: Awaited<ReturnType<typeof earned>>, b: typeof a) => [a.earned - b.earned, a.used - b.used, a.losses - b.losses, a.notCounted - b.notCounted];

  it('stores what was counted, and clears the shortage as "Correct the count" does', async () => {
    const [counted, byHand] = [await settled('Cups'), await settled('Plates')];
    await cancel(counted.purchase);
    await cancel(byHand.purchase);
    expect([await short(counted.item), await held(counted.item)]).toEqual([5, 0]);

    const before = await earned();
    ok(await k.owner.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: byHand.item.variant, seen: { packs: '5', loose: '0' }, notes: '' }, k.at()));
    const between = await earned();
    const body = { requestKey: randomUUID(), lines: [line(counted.item, ['0'], ['8'])] };
    expect(ok(await k.owner.post('/consumables/count', body, k.at())).lines[0].state).toBe('saved');

    expect([await short(counted.item), await held(counted.item)]).toEqual([0, 8]);
    expect(minus(await earned(), between)).toEqual(minus(between, before));
    expect(await sale(counted.item)).toEqual(await sale(byHand.item));
    const done = await moves(counted.item);
    ok(await k.owner.post('/consumables/count', body, k.at()));
    expect(await moves(counted.item)).toEqual(done);
    expect(await held(counted.item)).toBe(8);
  });

  it('does so after a purchase was lowered, too', async () => {
    const { item, purchase } = await settled('Cups');
    await lower(purchase, '3');
    expect([await short(item), await held(item)]).toEqual([2, 0]);
    expect(await count([line(item, ['0'], ['8'])])).toEqual(['saved']);
    expect([await short(item), await held(item)]).toEqual([0, 8]);
  });

  it('clears the shortage when it agrees with the 0 shown, and not when the line changed', async () => {
    const { item, purchase } = await settled('Cups');
    await cancel(purchase);
    const done = await moves(item);
    expect(await count([line(item, ['1'], ['0'])])).toEqual(['changed']);
    expect([await short(item), await moves(item)]).toEqual([5, done]);
    expect(await count([line(item, ['0'], ['0'])])).toEqual(['same']);
    expect([await short(item), await held(item)]).toEqual([0, 0]);
    expect((await moves(item)).at(-1)).toEqual(['count', 5, false, false]);
  });
});

describe('a count of a product whose unit changed meanwhile', () => {
  it('answers changed for that line, and saves the others', async () => {
    const thread = await own('Thread', { unitId: (await q("select id from unit where shop_id = $1 and name = 'kg'", [k.shop.shopId]))[0]!.id });
    await stockIn(thread, '1.5');
    await stockIn(roll, '2');
    const lines = [line(thread, ['1.5'], ['1.2']), line(roll, ['2'], ['1'])];
    // Taken out, then counted in pieces of another unit, while the count was open.
    ok(await use(thread, '1.5'));
    const p = ok(await k.owner.get(`/products/${thread.product}`, k.at()));
    const variants = [{ id: thread.variant, optionValues: [], price: thread.price, piecePrice: null, barcode: '' }];
    ok(await k.owner.put(`/products/${thread.product}`, { ...thread.body, unitId: k.pcs, version: p.version, variants }, k.at()), 204);
    expect(await count(lines)).toEqual(['changed', 'saved']);
  });
});

describe('goods for sale', () => {
  let soap: Item;
  const reason = async (name: string) => (await q('select id from stock_reason where name = $1', [name]))[0]!.id as string;
  const takeOut = async (i: Item, name: string, qty: string, isLoss = false, c: Client = k.owner) =>
    c.post('/stock/out', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, reasonId: await reason(name), isLoss, notes: '' }, k.at());
  beforeEach(async () => {
    soap = await k.item('Soap', { stock: '5', variant: { costPrice: '60' } });
  });

  it('taken out as used in the shop is a use, and can be put back', async () => {
    ok(await takeOut(soap, 'Used in the shop', '2'));
    const id = await lastUse(soap);
    expect((await q('select type, reason, is_loss, loss_each::text from stock_movement where id = $1', [id]))[0]).toEqual({ type: 'used', reason: 'Used in the shop', is_loss: false, loss_each: '60.00' });
    expect(refused(await takeOut(soap, 'Used in the shop', '9'), 'NOT_ENOUGH_STOCK').message).toBe('Only 3 pcs in stock.');
    forbiddenFor(await putBack(id, '1', {}, await k.staff('issue', ['consumables.issue'])));
    ok(await putBack(id, '1', {}, await k.staff('outer', ['stock.out'])));
    expect(await piles(soap)).toEqual([[4, 0, null]]);
    // Marked a loss by hand, it stays a loss.
    ok(await takeOut(soap, 'Used in the shop', '1', true));
    expect((await moves(soap)).at(-1)).toEqual(['out', 1, false, false]);
  });

  it('takes out what is for own use as a use by the right to use it, and writes it in the log', async () => {
    await stockIn(roll, '5');
    const [issuer, counter] = [await k.staff('issuer', ['consumables.issue']), await k.staff('counter', ['consumables.adjust'])];
    forbiddenFor(await takeOut(roll, 'Used in the shop', '2', false, counter));
    forbiddenFor(await takeOut(roll, 'Damaged', '1', true, issuer));
    ok(await takeOut(roll, 'Used in the shop', '2', false, issuer));
    ok(await takeOut(roll, 'Damaged', '1', true, counter));
    ok(await takeOut(soap, 'Used in the shop', '1'));
    expect((await q("select notes from activity_log where type = 'consumable' order by created_at")).map((r) => r.notes).slice(1)).toEqual(['Used 2 pcs of Till roll.']);
  });

  it('is not used, counted or listed under consumables', async () => {
    ok(await takeOut(soap, 'Used in the shop', '1'));
    expect(refused(await use(soap, '1'), 'VALIDATION').message).toBe('That product is not for own use.');
    expect(await count([line(soap, ['4'], ['3'])])).toEqual(['changed']);
    expect(refused(await k.owner.get(`/consumables/uses?variantId=${soap.variant}`, k.at()), 'VALIDATION').message).toBe('That product is not for own use.');
    expect((await usesList()).items).toEqual([]);
  });
});

const forbiddenFor = (r: Awaited<ReturnType<Client['post']>>) => expect(refused(r, 'FORBIDDEN')).toBeTruthy();

describe('rights, the list of uses, and the log', () => {
  it('asks for the right of each act', async () => {
    await stockIn(roll, '5');
    const staff = (name: string, perms: PermissionKey[]) => k.staff(name, perms);
    const [viewer, issuer, counter] = [await staff('viewer', ['consumables.view']), await staff('issuer', ['consumables.issue']), await staff('counter', ['consumables.adjust'])];
    const clerk = await staff('clerk', ['stock.view', 'stock.in', 'stock.out']);
    for (const c of [viewer, counter, clerk]) forbiddenFor(await use(roll, '1', {}, c));
    ok(await use(roll, '1', {}, issuer));
    const id = await lastUse(roll);
    for (const c of [viewer, counter, clerk]) forbiddenFor(await putBack(id, '1', {}, c));
    ok(await putBack(id, '1', {}, issuer));
    for (const c of [viewer, issuer, clerk]) {
      forbiddenFor(await c.get('/consumables/count', k.at()));
      forbiddenFor(await c.post('/consumables/count', { requestKey: randomUUID(), lines: [line(roll, ['5'], ['4'])] }, k.at()));
    }
    expect(await count([line(roll, ['5'], ['4'])], counter)).toEqual(['saved']);
    for (const c of [issuer, counter, clerk]) forbiddenFor(await c.get('/consumables/uses', k.at()));
    expect((await usesList('', viewer)).items).toHaveLength(2);
  });

  it('pages the uses, by item and by day', async () => {
    const tape = await own('Tape', { optionNames: ['Colour'], variants: [{ optionValues: ['red'], price: '0', piecePrice: null, barcode: '' }] });
    await stockIn(tape, '2');
    await stockIn(roll, '60');
    for (let i = 0; i < 51; i++) ok(await use(roll, '1'));
    ok(await use(tape, '1'));
    const first = await usesList();
    expect(first.items).toHaveLength(50);
    expect(first.items[0].name).toBe('Tape (red)');
    const rest = await usesList(`?before=${first.next}`);
    expect([rest.items.length, rest.next]).toEqual([2, null]);
    expect((await usesList(`?variantId=${tape.variant}`)).items).toHaveLength(1);
    expect((await usesList(`?from=${day(0)}&to=${day(0)}`)).items).toHaveLength(50);
    expect((await usesList(`?to=${day(-1)}`)).items).toEqual([]);
    expect((await usesList(`?from=${day(1)}`)).items).toEqual([]);
  });

  it('says in the history what is left to put back of each use, also of goods for sale', async () => {
    const soap = await k.item('Soap', { stock: '5' });
    const reason = (await q("select id from stock_reason where is_use limit 1"))[0]!.id as string;
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: soap.variant, qty: '3', inPieces: false, reasonId: reason, isLoss: false, notes: '' }, k.at()));
    ok(await putBack(await lastUse(soap), '1'));
    const { items } = ok(await k.owner.get(`/products/${soap.product}/history`, k.at()));
    expect(items.map((m: Body) => [m.type, m.left])).toEqual([['used_back', null], ['used', '2'], ['opening', null]]);
  });

  it('writes what is done with them in the log, under consumables', async () => {
    await stockIn(roll, '5');
    ok(await use(roll, '2'));
    ok(await putBack(await lastUse(roll), '1'));
    await count([line(roll, ['4'], ['3'])]);
    expect((await q("select notes from activity_log where type = 'consumable' order by created_at")).map((r) => r.notes)).toEqual([
      'Added Till roll.',
      'Used 2 pcs of Till roll.',
      'Put back 1 pcs of Till roll.',
      'Counted Till roll: 4 pcs expected, 3 pcs found.',
    ]);
    const texts = async (kind: string) => (ok(await k.owner.get(`/activity?kind=${kind}`)).items as Body[]).map((i) => i.text as string);
    expect(await texts('consumables')).toHaveLength(4);
    expect((await texts('stock')).filter((t) => t.includes('Till roll'))).toEqual([]);
  });

  it('answers a repeat from the first time', async () => {
    await stockIn(roll, '5');
    const requestKey = randomUUID();
    const first = ok(await use(roll, '2', { requestKey }));
    expect(ok(await use(roll, '2', { requestKey }))).toEqual(first);
    const counted = { requestKey: randomUUID(), lines: [line(roll, ['3'], ['1'])] };
    for (let i = 0; i < 2; i++) expect(ok(await k.owner.post('/consumables/count', counted, k.at())).lines).toEqual([{ variantId: roll.variant, state: 'saved' }]);
    expect(await moves(roll)).toHaveLength(3);
  });
});
