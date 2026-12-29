// One thing used up very often, as carry bags are: the figures of its uses must not slow down with the square of them.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok } from './bill-kit.ts';
import { asSuperuser } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

it('works out 20,000 uses of one item, some put back, in the report and on both cards', async () => {
  const k = await billShop(app);
  const bag = await k.item('Carry bag', { stock: '', ownUse: true, variant: { costPrice: '2' } });
  const body = { variantId: bag.variant, inPieces: false, notes: '' };
  ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), ...body, qty: '30000', expiryDate: null, source: '' }, k.at()));
  ok(await k.owner.post('/consumables/use', { requestKey: randomUUID(), ...body, qty: '1' }, k.at()));
  // 19,999 more like it, and one put back for every tenth of them.
  await asSuperuser(`
    with first as (select * from stock_movement where variant_id = '${bag.variant}' and type = 'used'),
      took as (select u.* from delivery_use u join first f on f.id = u.movement_id),
      more as (
        insert into stock_movement (shop_id, branch_id, variant_id, type, qty, unit_name, actor_name)
        select shop_id, branch_id, variant_id, type, qty, unit_name, actor_name from first, generate_series(1, 19999) returning id),
      back as (
        insert into stock_movement (shop_id, branch_id, variant_id, type, qty, unit_name, actor_name, gives_back)
        select f.shop_id, f.branch_id, f.variant_id, 'used_back', 1, f.unit_name, f.actor_name, m.id
        from first f, (select id, row_number() over () as n from more) m where m.n % 10 = 0 returning id)
    insert into delivery_use (shop_id, branch_id, variant_id, place, delivery_id, qty, movement_id)
      select shop_id, branch_id, variant_id, place, delivery_id, qty, m.id from took, more m
      union all select shop_id, branch_id, variant_id, place, delivery_id, -qty, b.id from took, back b`);
  await asSuperuser('analyze stock_movement, delivery_use');

  const today = todayIn('Asia/Kolkata');
  const month = `from=${today.slice(0, 7)}-01&to=${today}`;
  const started = Date.now();
  const report = ok(await k.owner.get(`/reports/stock-used?${month}`, k.at()));
  const card = ok(await k.owner.get(`/dashboard/consumables?${month}`, k.at()));
  const earned = ok(await k.owner.get(`/dashboard/earned?${month}`, k.at()));
  const took = Date.now() - started;

  // 20,000 used less 1,999 put back, at 2 each.
  expect(card.used).toBe('36002.00');
  expect(earned.used).toBe('36002.00');
  expect(JSON.stringify(report.summary)).toContain('36002.00');
  expect(took).toBeLessThan(10_000);
}, 180_000);
