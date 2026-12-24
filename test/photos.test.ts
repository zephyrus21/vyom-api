import { createHash, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { asSuperuser, holdTransaction, loginAs, resetDb, seedShop, seedStaff, untilBlocked, type Client } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp({ logStream: new Writable({ write: (_chunk, _enc, cb) => cb() }) });
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(resetDb);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(40, 2)]);
const MAX_PHOTO = 102_400;
const pngOfSize = (size: number) => Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(size - 8, 7)]);
const IMMUTABLE = 'private, max-age=31536000, immutable';
// The version the photo route stores: a positive 31-bit integer from the first four bytes of the SHA-256.
const versionOf = (bytes: Buffer) => (createHash('sha256').update(bytes).digest().readUInt32BE(0) % 0x7fffffff) + 1;

async function activity(shopId: string): Promise<string[]> {
  const rows = await asSuperuser('select notes from activity_log where shop_id = $1 order by created_at, id', [shopId]);
  return rows.map((r) => r.notes as string);
}

type Ctx = { shopId: string; branchId: string; pcs: string; owner: Client; manager: Client; helper: Client; reader: Client };

async function setup(slug = 'photos-a'): Promise<Ctx> {
  const seeded = await seedShop(slug);
  await seedStaff(seeded.shopId, { userId: 'manager', perms: ['stock.view', 'items.edit'], branchIds: [seeded.branchId] });
  await seedStaff(seeded.shopId, { userId: 'helper', branchIds: [seeded.branchId] });
  await seedStaff(seeded.shopId, { userId: 'reader', perms: ['stock.view'], branchIds: [seeded.branchId] });
  const [{ id: pcs }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [seeded.shopId]);
  return {
    shopId: seeded.shopId,
    branchId: seeded.branchId,
    pcs: pcs as string,
    owner: await loginAs(app, slug, 'owner'),
    manager: await loginAs(app, slug, 'manager'),
    helper: await loginAs(app, slug, 'helper'),
    reader: await loginAs(app, slug, 'reader'),
  };
}

async function makeProduct(c: Ctx, name = 'Tea'): Promise<string> {
  const res = await c.owner.post(
    '/products',
    {
      name,
      categoryId: null,
      unitId: c.pcs,
      hsn: '',
      gstRate: '5',
      tracksExpiry: false,
      lowStockLevel: null,
      packSize: null,
      pieceUnitId: null,
      optionNames: [],
      details: [],
      variants: [{ optionValues: [], price: '1', piecePrice: null, barcode: '' }],
      requestKey: randomUUID(),
    },
    { 'x-branch-id': c.branchId },
  );
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

const photoUrl = (id: string, v?: number) => `/products/${id}/photo${v === undefined ? '' : `?v=${v}`}`;

describe('PUT and GET /products/:id/photo', () => {
  it('stores PNG, JPEG and WebP by their bytes, and serves each with the type its bytes give', async () => {
    const c = await setup();
    const id = await makeProduct(c);

    for (const [bytes, type] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [WEBP, 'image/webp']] as const) {
      // The request claims the wrong type on purpose: the bytes decide.
      expect((await c.owner.put(photoUrl(id), bytes, { 'content-type': 'image/gif' })).statusCode).toBe(204);
      const got = await c.owner.get(photoUrl(id, versionOf(bytes)));
      expect(got.statusCode).toBe(200);
      expect(got.headers['content-type']).toBe(type);
      expect(got.rawPayload.equals(bytes)).toBe(true);
    }
  });

  it('refuses other bytes, an empty body and a photo over 102,400 bytes with PHOTO_INVALID, and takes exactly 102,400', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const refused = [
      await c.owner.put(photoUrl(id), svg, { 'content-type': 'image/png' }),
      await c.owner.put(photoUrl(id), Buffer.alloc(0), { 'content-type': 'image/png' }),
      await c.owner.put(photoUrl(id), pngOfSize(MAX_PHOTO + 1), { 'content-type': 'image/png' }),
    ];
    for (const res of refused) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('PHOTO_INVALID');
    }
    expect((await c.owner.put(photoUrl(id), pngOfSize(MAX_PHOTO), { 'content-type': 'image/png' })).statusCode).toBe(204);
  });

  it('answers a body far over the limit with the too-large message', async () => {
    const c = await setup();
    const id = await makeProduct(c);

    const res = await c.owner.put(photoUrl(id), pngOfSize(1024 * 1024), { 'content-type': 'image/png' });

    expect(res.statusCode).toBe(413);
    expect(res.json().error.message).toBe('That is too large to upload.');
  });

  it('serves the photo as immutable only for a URL naming the current version, and always with nosniff', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    const current = versionOf(PNG);

    const withVersion = await c.owner.get(photoUrl(id, current));
    const noVersion = await c.owner.get(photoUrl(id));
    const oldVersion = await c.owner.get(photoUrl(id, current + 1));

    expect(withVersion.headers['cache-control']).toBe(IMMUTABLE);
    expect(noVersion.headers['cache-control']).toBe('no-store');
    expect(oldVersion.headers['cache-control']).toBe('no-store');
    for (const res of [withVersion, noVersion, oldVersion]) {
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.rawPayload.equals(PNG)).toBe(true);
    }
  });

  it('after a delete and a new upload, the old version is no longer cached as current', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    const old = versionOf(PNG);
    await c.owner.del(photoUrl(id));
    await c.owner.put(photoUrl(id), JPEG, { 'content-type': 'image/jpeg' });

    const stale = await c.owner.get(photoUrl(id, old));

    expect(stale.headers['cache-control']).toBe('no-store');
    expect(stale.rawPayload.equals(JPEG)).toBe(true);
    expect((await c.owner.get(photoUrl(id, versionOf(JPEG)))).headers['cache-control']).toBe(IMMUTABLE);
  });

  it('gives the product detail and the list the same version as text, and null with no photo', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    const other = await makeProduct(c, 'Coffee');
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });

    const detail = await c.owner.get(`/products/${id}`, { 'x-branch-id': c.branchId });
    const none = await c.owner.get(`/products/${other}`, { 'x-branch-id': c.branchId });
    const list = await c.owner.get('/products?sort=name&offset=0', { 'x-branch-id': c.branchId });

    expect(detail.json().photoVersion).toBe(String(versionOf(PNG)));
    expect(none.json().photoVersion).toBeNull();
    const row = list.json().items.find((i: { id: string }) => i.id === id);
    expect(row.photoVersion).toBe(String(versionOf(PNG)));
  });

  it('does not change the product version when the photo changes', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    const before = (await c.owner.get(`/products/${id}`, { 'x-branch-id': c.branchId })).json().version;

    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    await c.owner.del(photoUrl(id));

    expect((await c.owner.get(`/products/${id}`, { 'x-branch-id': c.branchId })).json().version).toBe(before);
  });

  it('logs the photo added, replaced and removed with the product name, and logs nothing for the same photo again', async () => {
    const c = await setup();
    const id = await makeProduct(c, 'Tea');

    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    await c.owner.put(photoUrl(id), JPEG, { 'content-type': 'image/jpeg' });
    await c.owner.del(photoUrl(id));
    await c.owner.del(photoUrl(id));

    expect(await activity(c.shopId)).toEqual([
      'Added Tea.',
      'Added a photo to Tea.',
      'Replaced the photo of Tea.',
      'Removed the photo of Tea.',
    ]);
  });

  it('gives NOT_FOUND for an unknown, malformed or other shop\'s product, on every photo route', async () => {
    const c = await setup();
    const other = await setup('photos-b');
    const foreign = await makeProduct(other, 'Foreign tea');
    await other.owner.put(photoUrl(foreign), PNG, { 'content-type': 'image/png' });

    for (const id of [randomUUID(), 'not-a-uuid', foreign]) {
      const results = [
        await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' }),
        await c.owner.del(photoUrl(id)),
        await c.owner.get(photoUrl(id, versionOf(PNG))),
      ];
      for (const res of results) {
        expect(res.statusCode).toBe(404);
        expect(res.json().error.code).toBe('NOT_FOUND');
      }
    }
  });

  it('gives NOT_FOUND on an archived product, and an archive removes its photo', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    // A stock movement makes the product keep its history, so deleting it archives it rather than removing it.
    const [{ id: variant }] = await asSuperuser('select id from variant where product_id = $1', [id]);
    await asSuperuser(
      "insert into stock_movement (shop_id, branch_id, variant_id, type, qty, is_loss, actor_name) values ($1, $2, $3, 'in', 1, false, 'Owner')",
      [c.shopId, c.branchId, variant],
    );

    expect((await c.owner.del(`/products/${id}`, { 'x-branch-id': c.branchId })).statusCode).toBe(204);

    expect(await asSuperuser('select count(*)::int as n from product_photo where product_id = $1', [id])).toEqual([{ n: 0 }]);
    expect((await c.owner.get(photoUrl(id, versionOf(PNG)))).statusCode).toBe(404);
    expect((await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' })).json().error.code).toBe('NOT_FOUND');
    expect((await c.owner.del(photoUrl(id))).json().error.code).toBe('NOT_FOUND');
  });

  it('deletes the photo with a product that has no history', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });

    expect((await c.owner.del(`/products/${id}`, { 'x-branch-id': c.branchId })).statusCode).toBe(204);

    expect(await asSuperuser('select count(*)::int as n from product_photo where product_id = $1', [id])).toEqual([{ n: 0 }]);
  });

  it('removes a photo, and removing one that is not there is not an error', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });

    expect((await c.owner.del(photoUrl(id))).statusCode).toBe(204);
    expect((await c.owner.del(photoUrl(id))).statusCode).toBe(204);
    expect((await c.owner.get(photoUrl(id, versionOf(PNG)))).statusCode).toBe(404);
  });

  it('refuses a member without items.edit on write, and without stock.view on read, with FORBIDDEN', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });

    const write = await c.helper.put(photoUrl(id), JPEG, { 'content-type': 'image/jpeg' });
    const remove = await c.helper.del(photoUrl(id));
    const read = await c.helper.get(photoUrl(id, versionOf(PNG)));

    for (const res of [write, remove, read]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect((await c.owner.get(photoUrl(id, versionOf(PNG)))).rawPayload.equals(PNG)).toBe(true);
  });

  it('lets a member with stock.view alone read the photo, and refuses that member a write', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });

    const read = await c.reader.get(photoUrl(id, versionOf(PNG)));
    const write = await c.reader.put(photoUrl(id), JPEG, { 'content-type': 'image/jpeg' });
    const remove = await c.reader.del(photoUrl(id));

    expect(read.statusCode).toBe(200);
    expect(read.rawPayload.equals(PNG)).toBe(true);
    expect(write.json().error.code).toBe('FORBIDDEN');
    expect(remove.json().error.code).toBe('FORBIDDEN');
  });

  it('lets a member with bill.create alone read the photo for the billing tiles, and refuses one with neither right', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    await c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    await seedStaff(c.shopId, { userId: 'biller', perms: ['bill.create'], branchIds: [c.branchId] });
    await seedStaff(c.shopId, { userId: 'nobody', perms: ['bill.history'], branchIds: [c.branchId] });
    const biller = await loginAs(app, 'photos-a', 'biller');
    const nobody = await loginAs(app, 'photos-a', 'nobody');

    const read = await biller.get(photoUrl(id, versionOf(PNG)));
    const refused = await nobody.get(photoUrl(id, versionOf(PNG)));

    expect(read.statusCode).toBe(200);
    expect(read.rawPayload.equals(PNG)).toBe(true);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('FORBIDDEN');
  });

  it('lets a manager with stock.view and items.edit read and write the photo', async () => {
    const c = await setup();
    const id = await makeProduct(c);

    expect((await c.manager.put(photoUrl(id), PNG, { 'content-type': 'image/png' })).statusCode).toBe(204);
    expect((await c.manager.get(photoUrl(id, versionOf(PNG)))).statusCode).toBe(200);
  });

  it('keeps a photo off an archived product when an upload and an archive run together', async () => {
    const c = await setup();
    const id = await makeProduct(c);
    // The archive holds the product row. The upload must wait for it, then see the product archived.
    const archive = await holdTransaction([
      ['select id from product where id = $1 for update', [id]],
      ['update product set archived_at = now(), unit_id = null where id = $1', [id]],
    ]);
    const upload = c.owner.put(photoUrl(id), PNG, { 'content-type': 'image/png' });
    await untilBlocked(1);
    await archive.commit();

    expect((await upload).json().error.code).toBe('NOT_FOUND');
    expect(await asSuperuser('select count(*)::int as n from product_photo where product_id = $1', [id])).toEqual([{ n: 0 }]);
  });
});
