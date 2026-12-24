import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { activityLog, shop } from '../src/db/schema.ts';
import { ERROR_MESSAGES } from '../src/shared/errors.ts';
import { asSuperuser, clientFor, loginAs, resetDb, seedShop, seedStaff } from './helpers.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(40, 2)]);
const MAX_LOGO = 204_800;
const pngOfSize = (size: number) => Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(size - 8, 7)]);
const versionOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 12);
const CACHED = 'public, max-age=31536000, immutable';

const built: App[] = [];

async function buildTestApp(): Promise<App> {
  const app = await buildApp({ logStream: new Writable({ write: (_chunk, _enc, cb) => cb() }) });
  built.push(app);
  return app;
}

async function activity(shopId: string) {
  return withShop(shopId, (tx) => tx.select({ type: activityLog.type, notes: activityLog.notes }).from(activityLog));
}

beforeEach(resetDb);

afterEach(async () => {
  await Promise.all(built.splice(0).map((app) => app.close()));
});

afterAll(closeDb);

describe('the shop timezone in GET /me', () => {
  it('is shop.timezone, the value the shop stores', async () => {
    const app = await buildTestApp();
    await seedShop('tz-shop');
    await asSuperuser("update shop set timezone = 'Europe/Berlin' where slug = $1", ['tz-shop']);
    const owner = await loginAs(app, 'tz-shop', 'owner');

    const me = await owner.get('/me');

    expect(me.statusCode).toBe(200);
    expect(me.json().shop.timezone).toBe('Europe/Berlin');
    await app.close();
  });
});

describe('public branding', () => {
  it('returns exactly the five branding fields, with an empty tagline when none is set', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');

    const res = await clientFor(app).get('/public/shops/bakers');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      slug: 'bakers',
      name: 'bakers',
      tagline: '',
      theme: { primary: '#7c4a1e', background: '#ffffff' },
      logoUrl: null,
    });
  });

  it('gives SHOP_NOT_FOUND for an unknown or malformed code on both public routes', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');

    for (const slug of ['no-such-shop', 'Not%20A%20Slug', 'x%00y']) {
      for (const path of [`/public/shops/${slug}`, `/public/shops/${slug}/logo`]) {
        const res = await clientFor(app).get(path);
        expect(res.statusCode, path).toBe(404);
        expect(res.json().error, path).toEqual({ code: 'SHOP_NOT_FOUND', message: ERROR_MESSAGES.SHOP_NOT_FOUND });
      }
    }
  });

  it('keeps returning branding for a suspended shop', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    await withPlatform((tx) => tx.update(shop).set({ status: 'suspended' }).where(eq(shop.slug, 'bakers')));

    const res = await clientFor(app).get('/public/shops/bakers');

    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('bakers');
  });
});

describe('PATCH /shop', () => {
  it('updates the name, tagline and colours for an Owner and returns the shop', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.patch('/shop', {
      name: 'Bakers Theory',
      tagline: 'Fresh daily',
      theme: { primary: '#1f5f99', background: '#fdf6ee' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: shopId,
      slug: 'bakers',
      name: 'Bakers Theory',
      tagline: 'Fresh daily',
      currency: '₹',
      timezone: 'Asia/Kolkata',
      theme: { primary: '#1f5f99', background: '#fdf6ee' },
      logoUrl: null,
    });
    const branding = await clientFor(app).get('/public/shops/bakers');
    expect(branding.json()).toMatchObject({ name: 'Bakers Theory', tagline: 'Fresh daily' });
  });

  it('refuses a staff user without store.settings with 403, and allows one who has it', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: [] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const refused = await asha.patch('/shop', { name: 'Nope' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('FORBIDDEN');

    await seedStaff(shopId, { userId: 'ravi', perms: ['store.settings'] });
    const ravi = await loginAs(app, 'bakers', 'ravi');
    const allowed = await ravi.patch('/shop', { name: 'Bakers Theory' });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().name).toBe('Bakers Theory');
  });

  it('refuses an unreadable theme with THEME_UNREADABLE and the explanation', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const tooClose = await owner.patch('/shop', { theme: { primary: '#ffffff', background: '#fdf6ee' } });
    const tooDark = await owner.patch('/shop', { theme: { primary: '#7c4a1e', background: '#202020' } });

    expect(tooClose.statusCode).toBe(400);
    expect(tooClose.json().error).toEqual({ code: 'THEME_UNREADABLE', message: 'Main colour is too close to the background.' });
    expect(tooDark.json().error).toEqual({ code: 'THEME_UNREADABLE', message: 'Choose a lighter background.' });
    expect(await activity(shopId)).toEqual([]);
  });

  it('succeeds with no log entry when the change alters nothing', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.patch('/shop', { name: 'bakers', theme: { primary: '#7c4a1e', background: '#ffffff' } });

    expect(res.statusCode).toBe(200);
    expect(await activity(shopId)).toEqual([]);
  });

  it('writes one log entry that names what changed and holds no image data', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    await owner.patch('/shop', { name: 'Bakers Theory', tagline: 'Fresh daily' });
    await owner.patch('/shop', { theme: { primary: '#1f5f99', background: '#fdf6ee' } });

    expect(await activity(shopId)).toEqual([
      { type: 'shop', notes: 'Changed the name, tagline.' },
      { type: 'shop', notes: 'Changed the colours.' },
    ]);
  });
});

describe('shop logo', () => {
  it('stores a PNG and serves the same bytes back with its type and the URL /me would use', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const put = await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });
    const get = await clientFor(app).get('/public/shops/bakers/logo');

    expect(put.statusCode).toBe(200);
    expect(put.json().logoUrl).toBe(`/api/public/shops/bakers/logo?v=${versionOf(PNG)}`);
    expect(get.statusCode).toBe(200);
    expect(get.headers['content-type']).toBe('image/png');
    expect(get.rawPayload.equals(PNG)).toBe(true);
  });

  it('serves the type found in the bytes, not the type the request claims', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    await owner.put('/shop/logo', JPEG, { 'content-type': 'image/png' });
    const jpeg = await clientFor(app).get('/public/shops/bakers/logo');
    await owner.put('/shop/logo', WEBP, { 'content-type': 'image/jpeg' });
    const webp = await clientFor(app).get('/public/shops/bakers/logo');

    expect(jpeg.headers['content-type']).toBe('image/jpeg');
    expect(webp.headers['content-type']).toBe('image/webp');
  });

  it('refuses an SVG, a text file sent as image/png, and a 204,801-byte PNG with LOGO_INVALID', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const text = Buffer.from('this is plain text, not an image');

    const results = [
      await owner.put('/shop/logo', svg, { 'content-type': 'image/svg+xml' }),
      await owner.put('/shop/logo', text, { 'content-type': 'image/png' }),
      await owner.put('/shop/logo', pngOfSize(MAX_LOGO + 1), { 'content-type': 'image/png' }),
    ];

    for (const res of results) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toEqual({ code: 'LOGO_INVALID', message: ERROR_MESSAGES.LOGO_INVALID });
    }
    expect((await clientFor(app).get('/public/shops/bakers/logo')).statusCode).toBe(404);
  });

  it('accepts a PNG of exactly 204,800 bytes', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.put('/shop/logo', pngOfSize(MAX_LOGO), { 'content-type': 'image/png' });

    expect(res.statusCode).toBe(200);
  });

  it('refuses an empty body with LOGO_INVALID', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.put('/shop/logo', Buffer.alloc(0), { 'content-type': 'image/png' });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('LOGO_INVALID');
  });

  it('answers a body far over the limit with the 413 message, not LOGO_INVALID', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.put('/shop/logo', pngOfSize(1024 * 1024), { 'content-type': 'image/png' });

    expect(res.statusCode).toBe(413);
    expect(res.json().error).toEqual({ code: 'VALIDATION', message: 'That is too large to upload.' });
  });

  it('stores PNG bytes sent as JSON or as text, because the bytes decide the type', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const asJson = await owner.put('/shop/logo', PNG, { 'content-type': 'application/json' });
    const asText = await owner.put('/shop/logo', PNG, { 'content-type': 'text/plain' });
    const image = await clientFor(app).get('/public/shops/bakers/logo');

    expect(asJson.statusCode).toBe(200);
    expect(asText.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.rawPayload.equals(PNG)).toBe(true);
  });

  it('takes raw bodies on the logo route only: PATCH /shop still refuses a non-JSON body', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.patch('/shop', PNG, { 'content-type': 'image/png' });

    expect(res.statusCode).toBe(415);
  });

  it('still parses a JSON body on PATCH /shop after the logo scope changed its parsers', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.patch('/shop', '{"name":"Bakers Theory"}', { 'content-type': 'application/json' });

    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('Bakers Theory');
  });

  it('removing the logo sets logoUrl to null and the image is then not found', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });

    const removed = await owner.del('/shop/logo');
    const image = await clientFor(app).get('/public/shops/bakers/logo');
    const branding = await clientFor(app).get('/public/shops/bakers');

    expect(removed.statusCode).toBe(200);
    expect(removed.json().logoUrl).toBeNull();
    expect(image.statusCode).toBe(404);
    expect(image.json().error.code).toBe('NOT_FOUND');
    expect(branding.json().logoUrl).toBeNull();
  });

  it('writes a log entry for each real logo change and none for a repeat', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });
    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });
    await owner.del('/shop/logo');
    await owner.del('/shop/logo');

    expect(await activity(shopId)).toEqual([
      { type: 'shop', notes: 'Changed the logo.' },
      { type: 'shop', notes: 'Removed the logo.' },
    ]);
  });

  it('refuses a staff user without store.settings on upload and removal', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: [] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const put = await asha.put('/shop/logo', PNG, { 'content-type': 'image/png' });
    const del = await asha.del('/shop/logo');

    expect(put.statusCode).toBe(403);
    expect(del.statusCode).toBe(403);
  });

  it('keeps one shop\'s logo away from another shop', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    await seedShop('cafe');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });

    const other = await clientFor(app).get('/public/shops/cafe/logo');
    const otherBranding = await clientFor(app).get('/public/shops/cafe');

    expect(other.statusCode).toBe(404);
    expect(otherBranding.json().logoUrl).toBeNull();
  });

  it('a shop without a logo gives NOT_FOUND on the logo route', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');

    const res = await clientFor(app).get('/public/shops/bakers/logo');

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toEqual({ code: 'NOT_FOUND', message: ERROR_MESSAGES.NOT_FOUND });
  });
});

describe('caching', () => {
  it('keeps the year-long cache only for the URL that names the current logo version', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });
    const oldUrl = `/public/shops/bakers/logo?v=${versionOf(PNG)}`;
    await owner.put('/shop/logo', JPEG, { 'content-type': 'image/jpeg' });
    const newUrl = `/public/shops/bakers/logo?v=${versionOf(JPEG)}`;

    const current = await clientFor(app).get(newUrl);
    const stale = await clientFor(app).get(oldUrl);
    const bare = await clientFor(app).get('/public/shops/bakers/logo');

    expect(current.headers['cache-control']).toBe(CACHED);
    expect(current.rawPayload.equals(JPEG)).toBe(true);
    for (const res of [stale, bare]) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.rawPayload.equals(JPEG)).toBe(true);
    }
  });

  it('serves the logo for a year as immutable, with nosniff', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });

    const res = await clientFor(app).get(`/public/shops/bakers/logo?v=${versionOf(PNG)}`);

    expect(res.headers['cache-control']).toBe(CACHED);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('keeps no-store on error responses from the logo route and the branding route', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const replies = [
      await clientFor(app).get('/public/shops/bakers/logo'),
      await clientFor(app).get('/public/shops/nobody/logo'),
      await owner.put('/shop/logo', Buffer.alloc(0), { 'content-type': 'image/png' }),
      await owner.put('/shop/logo', pngOfSize(1024 * 1024), { 'content-type': 'image/png' }),
      await clientFor(app).get('/public/shops/nobody'),
    ];

    for (const res of replies) {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });
});

describe('concurrent writes', () => {
  it('lets two simultaneous shop edits both land, with one log entry each', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const [name, tagline] = await Promise.all([
      owner.patch('/shop', { name: 'Bakers Theory' }),
      owner.patch('/shop', { tagline: 'Fresh daily' }),
    ]);

    expect(name.statusCode).toBe(200);
    expect(tagline.statusCode).toBe(200);
    expect((await activity(shopId)).map((a) => a.notes).sort()).toEqual([
      'Changed the name.',
      'Changed the tagline.',
    ]);
    expect((await clientFor(app).get('/public/shops/bakers')).json()).toMatchObject({
      name: 'Bakers Theory',
      tagline: 'Fresh daily',
    });
  });
});

describe('concurrent identical edits', () => {
  it('logs one change when two identical name edits land at once, every time', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    for (let i = 0; i < 5; i++) {
      const name = `Bakers ${i}`;
      const [first, second] = await Promise.all([owner.patch('/shop', { name }), owner.patch('/shop', { name })]);
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
    }

    expect((await activity(shopId)).map((a) => a.notes)).toEqual(Array(5).fill('Changed the name.'));
  });
});

describe('forced password change', () => {
  it('blocks the shop routes until the person sets a new password', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings'], mustChangePassword: true });
    const asha = await loginAs(app, 'bakers', 'asha');

    const replies = [
      await asha.patch('/shop', { name: 'Nope' }),
      await asha.put('/shop/logo', PNG, { 'content-type': 'image/png' }),
      await asha.del('/shop/logo'),
    ];

    for (const res of replies) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    }
    expect((await clientFor(app).get('/public/shops/bakers')).json().name).toBe('bakers');
    expect((await asha.get('/me')).json().user.mustChangePassword).toBe(true);
  });
});

describe('isolation and suspension', () => {
  it("lets another shop's Owner change only that shop, never this one", async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    await seedShop('cafe');
    const cafeOwner = await loginAs(app, 'cafe', 'owner');

    const renamed = await cafeOwner.patch('/shop', { name: 'Hijacked' });
    const logo = await cafeOwner.put('/shop/logo', PNG, { 'content-type': 'image/png' });

    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().slug).toBe('cafe');
    expect(logo.statusCode).toBe(200);
    expect((await clientFor(app).get('/public/shops/bakers')).json()).toMatchObject({ name: 'bakers', logoUrl: null });
    expect(await activity(shopId)).toEqual([]);
  });

  it("keeps serving a suspended shop's logo", async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.put('/shop/logo', PNG, { 'content-type': 'image/png' });
    await withPlatform((tx) => tx.update(shop).set({ status: 'suspended' }).where(eq(shop.slug, 'bakers')));

    const res = await clientFor(app).get('/public/shops/bakers/logo');

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.rawPayload.equals(PNG)).toBe(true);
  });
});
