import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, holdTransaction, loginAs, resetDb, seedShop, untilBlocked, type Client } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let shop: Awaited<ReturnType<typeof seedShop>>;
let owner: Client;
beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
});

describe('two at once', () => {
  it('gives the same phone to one of two people; the other is told it changed', async () => {
    const people: string[] = [];
    for (const name of ['Ravi', 'Asha']) {
      const [{ id }] = await asSuperuser('insert into person (shop_id, branch_id, name) values ($1, $2, $3) returning id', [shop.shopId, shop.branchId, name]);
      await asSuperuser("insert into person_stint (shop_id, person_id, from_day) values ($1, $2, '2026-01-01')", [shop.shopId, id]);
      people.push(id as string);
    }
    const made = await owner.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Phone' });
    const { id } = JSON.parse(made.body).assets[0];

    const held = await holdTransaction([['select 1 from asset where id = $1 for update', [id]]]);
    const sent = people.map((personId) =>
      owner.post(`/assets/${id}/step`, { requestKey: randomUUID(), version: 1, to: 'person', personId, onDay: todayIn('Asia/Kolkata') }).then((r) => r),
    );
    await untilBlocked(2);
    await held.commit();
    const replies = await Promise.all(sent);

    expect(replies.map((r) => r.statusCode).sort()).toEqual([204, 409]);
    expect(JSON.parse(replies.find((r) => r.statusCode === 409)!.body).error.code).toBe('ASSET_CHANGED');
    expect(await asSuperuser("select count(*)::int as n from asset_step where asset_id = $1 and to_state = 'person'", [id])).toEqual([{ n: 1 }]);
  });
});
