import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp({ logStream: new Writable({ write: (_chunk, _enc, cb) => cb() }) });
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(resetDb);

// The 'any' starter: all three switches on, 7 days, low level 5 and prices including GST.
const START = {
  usesOptions: true,
  usesExpiry: true,
  usesPacks: true,
  pricesIncludeGst: true,
  lowStockLevel: '5',
  expiringSoonDays: 7,
  sellWithoutStock: true,
  showTiles: true,
  roundBills: true,
  receiptFooter: '',
};

async function setup(): Promise<{ shopId: string; owner: Client; manager: Client; helper: Client; lister: Client }> {
  const seeded = await seedShop('settings-a');
  await seedStaff(seeded.shopId, { userId: 'manager', perms: ['store.settings'], branchIds: [seeded.branchId] });
  await seedStaff(seeded.shopId, { userId: 'helper', branchIds: [seeded.branchId] });
  await seedStaff(seeded.shopId, { userId: 'lister', perms: ['store.lists'], branchIds: [seeded.branchId] });
  return {
    shopId: seeded.shopId,
    owner: await loginAs(app, 'settings-a', 'owner'),
    manager: await loginAs(app, 'settings-a', 'manager'),
    helper: await loginAs(app, 'settings-a', 'helper'),
    lister: await loginAs(app, 'settings-a', 'lister'),
  };
}

async function activity(shopId: string): Promise<string[]> {
  const rows = await asSuperuser('select notes from activity_log where shop_id = $1 order by created_at, id', [shopId]);
  return rows.map((r) => r.notes as string);
}

describe('GET /shop/settings', () => {
  it('returns the starter values to any signed-in member', async () => {
    const c = await setup();

    const res = await c.helper.get('/shop/settings');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(START);
  });
});

describe('PATCH /shop/settings', () => {
  it('saves every switch and level for an owner and returns them', async () => {
    const c = await setup();
    const next = {
      usesOptions: false, usesExpiry: true, usesPacks: false, pricesIncludeGst: false, lowStockLevel: '2.5', expiringSoonDays: 3,
      sellWithoutStock: false, showTiles: false, roundBills: false, receiptFooter: 'Thank you.\nNo exchange after 7 days.',
    };

    const res = await c.owner.patch('/shop/settings', next);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(next);
    expect((await c.helper.get('/shop/settings')).json()).toEqual(next);
  });

  it('refuses a member without store.settings with FORBIDDEN, and changes nothing', async () => {
    const c = await setup();

    // Holds store.lists, the neighbouring permission, so the refusal is for store.settings itself.
    const res = await c.lister.patch('/shop/settings', { ...START, usesOptions: false });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect((await c.owner.get('/shop/settings')).json()).toEqual(START);
  });

  it('accepts a level from 0 to 999999 and days from 0 to 365, and refuses anything outside', async () => {
    const c = await setup();
    const ok = (over: object) => c.owner.patch('/shop/settings', { ...START, ...over });

    expect((await ok({ lowStockLevel: '0' })).statusCode).toBe(200);
    expect((await ok({ lowStockLevel: '999999' })).statusCode).toBe(200);
    expect((await ok({ expiringSoonDays: 0 })).statusCode).toBe(200);
    expect((await ok({ expiringSoonDays: 365 })).statusCode).toBe(200);

    for (const over of [{ lowStockLevel: '1000000' }, { lowStockLevel: '-1' }, { expiringSoonDays: 366 }, { expiringSoonDays: -1 }]) {
      const res = await ok(over);
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
    }
  });

  it('logs one entry that names what changed, and none for a repeat', async () => {
    const c = await setup();

    await c.owner.patch('/shop/settings', { ...START, usesPacks: false, expiringSoonDays: 3 });
    await c.owner.patch('/shop/settings', { ...START, usesPacks: false, expiringSoonDays: 3 });

    expect(await activity(c.shopId)).toEqual([
      'Changed the settings: packs, expiry warning.',
    ]);
  });
});

describe('the settings for selling', () => {
  // What the screen of part 1 sends: none of the four new fields.
  const OLD_BODY = { usesOptions: true, usesExpiry: true, usesPacks: true, pricesIncludeGst: true, lowStockLevel: '5', expiringSoonDays: 7 };
  const SELLING = { sellWithoutStock: false, showTiles: false, roundBills: false, receiptFooter: 'Thank you' };

  it('keeps them when a save does not send them', async () => {
    const c = await setup();
    expect((await c.owner.patch('/shop/settings', { ...OLD_BODY, ...SELLING })).statusCode).toBe(200);

    const res = await c.owner.patch('/shop/settings', { ...OLD_BODY, usesPacks: false });

    expect(res.json()).toEqual({ ...OLD_BODY, usesPacks: false, ...SELLING });
    expect(await activity(c.shopId)).toEqual([
      'Changed the settings: selling without stock, product tiles, rounding, receipt footer.',
      'Changed the settings: packs.',
    ]);
  });

  it('trims the footer and refuses one over 200 characters', async () => {
    const c = await setup();

    expect((await c.owner.patch('/shop/settings', { ...OLD_BODY, receiptFooter: '  Thanks  ' })).json().receiptFooter).toBe('Thanks');
    expect((await c.owner.patch('/shop/settings', { ...OLD_BODY, receiptFooter: 'a'.repeat(200) })).statusCode).toBe(200);
    const res = await c.owner.patch('/shop/settings', { ...OLD_BODY, receiptFooter: 'a'.repeat(201) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
  });
});
