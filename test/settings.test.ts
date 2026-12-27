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
  returnMoney: true,
  returnExchange: true,
  returnCredit: true,
  returnDays: null,
  staffSeeOwn: true,
};
// What an answer also says of loyalty: the switch to anyone, its values (while it is off) only to who may change them.
const SEEN = { ...START, loyaltyEnabled: false };
const LOYALTY = { loyaltyEnabled: false, earnPoints: 1, earnPer: '100.00', pointsPerRupee: 10, minPoints: 100, offerPercent: '10.00', offerCap: '200.00' };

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
    expect(res.json()).toEqual(SEEN);
  });
});

describe('PATCH /shop/settings', () => {
  it('needs store.settings to switch off staff seeing their own pay, and logs it', async () => {
    const c = await setup();

    expect((await c.lister.patch('/shop/settings', { staffSeeOwn: false })).statusCode).toBe(403);
    const res = await c.manager.patch('/shop/settings', { staffSeeOwn: false });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().staffSeeOwn).toBe(false);
    expect(await activity(c.shopId)).toEqual(['Changed the settings: staff seeing their own pay.']);
  });

  it('saves every switch and level for an owner and returns them', async () => {
    const c = await setup();
    const next = {
      usesOptions: false, usesExpiry: true, usesPacks: false, pricesIncludeGst: false, lowStockLevel: '2.5', expiringSoonDays: 3,
      sellWithoutStock: false, showTiles: false, roundBills: false, receiptFooter: 'Thank you.\nNo exchange after 7 days.',
      returnMoney: false, returnExchange: false, returnCredit: false, returnDays: 30, staffSeeOwn: false,
    };

    const res = await c.owner.patch('/shop/settings', next);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ...next, ...LOYALTY });
    expect((await c.helper.get('/shop/settings')).json()).toEqual({ ...next, loyaltyEnabled: false });
  });

  it('refuses a member without store.settings with FORBIDDEN, and changes nothing', async () => {
    const c = await setup();

    // Holds store.lists, the neighbouring permission, so the refusal is for store.settings itself.
    const res = await c.lister.patch('/shop/settings', { ...START, usesOptions: false });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect((await c.owner.get('/shop/settings')).json()).toEqual({ ...START, ...LOYALTY });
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

    expect(res.json()).toEqual({ ...START, ...LOYALTY, usesPacks: false, ...SELLING });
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

describe('the return rules', () => {
  const RULES = { returnMoney: false, returnExchange: true, returnCredit: false, returnDays: 7 };

  it('are saved, kept when a save does not send them, and named in the log', async () => {
    const c = await setup();

    expect((await c.manager.patch('/shop/settings', { ...START, ...RULES })).json()).toEqual({ ...SEEN, ...RULES });
    const { returnMoney: _a, returnExchange: _b, returnCredit: _c, returnDays: _d, ...older } = START;
    expect((await c.owner.patch('/shop/settings', older)).json()).toEqual({ ...START, ...LOYALTY, ...RULES });
    expect((await c.helper.get('/shop/settings')).json()).toEqual({ ...SEEN, ...RULES });
    expect(await activity(c.shopId)).toEqual(['Changed the settings: money back for returns, credit for returns, return time limit.']);

    expect((await c.owner.patch('/shop/settings', { ...START, ...RULES, returnExchange: false })).statusCode).toBe(200);
    expect((await activity(c.shopId)).at(-1)).toBe('Changed the settings: exchanges.');
  });

  it('takes no limit, or 1 to 365 days', async () => {
    const c = await setup();
    for (const returnDays of [1, 365, null]) {
      expect((await c.owner.patch('/shop/settings', { ...START, returnDays })).json().returnDays, String(returnDays)).toBe(returnDays);
    }
    for (const returnDays of [0, 366, 1.5, '7']) {
      const res = await c.owner.patch('/shop/settings', { ...START, returnDays });
      expect(res.statusCode, String(returnDays)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
    }
  });

  it('are refused without store.settings', async () => {
    const c = await setup();
    expect((await c.lister.patch('/shop/settings', { ...START, ...RULES })).statusCode).toBe(403);
    expect((await c.owner.get('/shop/settings')).json()).toEqual({ ...START, ...LOYALTY });
  });
});

describe('each card sends its own', () => {
  it('saves only what is sent, checked and logged as ever', async () => {
    const c = await setup();
    expect((await c.owner.patch('/shop/settings', { returnDays: 7 })).json()).toEqual({ ...START, ...LOYALTY, returnDays: 7 });
    expect((await c.owner.patch('/shop/settings', { usesPacks: false })).json()).toEqual({ ...START, ...LOYALTY, usesPacks: false, returnDays: 7 });
    expect(await activity(c.shopId)).toEqual(['Changed the settings: return time limit.', 'Changed the settings: packs.']);
    for (const body of [{}, { returnDays: 0 }, { other: true }]) {
      expect((await c.owner.patch('/shop/settings', body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await c.lister.patch('/shop/settings', { usesPacks: true })).statusCode).toBe(403);
  });
});
