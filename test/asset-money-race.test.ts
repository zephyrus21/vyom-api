// Two requests for the same asset at the same moment.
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
let id = '';
beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  id = JSON.parse((await owner.post('/assets', { requestKey: randomUUID(), branchId: shop.branchId, name: 'Scale' })).body).assets[0].id;
});

const at = () => ({ 'x-branch-id': shop.branchId });
const today = () => todayIn('Asia/Kolkata');
/** Both are sent while the asset is held, so that both are on their way before either writes. */
async function together(send: () => Promise<{ statusCode: number; body: string }>) {
  const held = await holdTransaction([['select 1 from asset where id = $1 for update', [id]]]);
  const both = [send(), send()];
  await untilBlocked(2);
  await held.commit();
  return (await Promise.all(both)).map((r) => [r.statusCode, r.statusCode < 300 ? '' : JSON.parse(r.body).error.code]).sort();
}

describe('two at once', () => {
  it('sells an asset once', async () => {
    const got = await together(() => owner.post(`/assets/${id}/sell`, { requestKey: randomUUID(), version: 1, onDay: today(), amount: '50', way: 'cash' }, at()));
    expect(got).toEqual([[201, ''], [409, 'ASSET_CHANGED']]);
    expect((await asSuperuser('select count(*)::int as n from cash_line'))[0]!.n).toBe(1);
  });

  it("adds a job's cost once", async () => {
    const job = JSON.parse((await owner.post(`/assets/${id}/jobs`, { requestKey: randomUUID(), kind: 'service', sentOn: today() }, at())).body).jobId;
    const categoryId = JSON.parse((await owner.get('/expense-categories')).body).items[0].id;
    const got = await together(() => owner.post(`/assets/jobs/${job}/expense`, { requestKey: randomUUID(), categoryId, costDate: today(), amount: '10', pay: null }, at()));
    expect(got).toEqual([[201, ''], [400, 'VALIDATION']]);
    expect((await asSuperuser('select count(*)::int as n from expense'))[0]!.n).toBe(1);
  });
});
