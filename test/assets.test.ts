import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { ASSET_STATES, STEPS, type AssetState } from '../src/shared/asset-rules.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client, type Reply } from './helpers.ts';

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

function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply, status: number, code: string) => {
  expect([r.statusCode, JSON.parse(r.body).error?.code], r.body).toEqual([status, code]);
  return JSON.parse(r.body).error.message as string;
};
const today = () => todayIn('Asia/Kolkata');
const plus = (days: number) => new Date(Date.parse(today()) + days * 86_400_000).toISOString().slice(0, 10);
const login = async (userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) => {
  const id = await seedStaff(shop.shopId, { userId, perms, branchIds });
  return { id, c: await loginAs(app, 'acme', userId) };
};
const branch2 = async () =>
  (await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SD') returning id", [shop.shopId]))[0]!.id as string;
const seedPerson = async (name = 'Ravi', from = '2026-01-01', to: string | null = null, branchId = shop.branchId, login: string | null = null) => {
  const id = (await asSuperuser('insert into person (shop_id, branch_id, name, app_user_id) values ($1, $2, $3, $4) returning id', [shop.shopId, branchId, name, login]))[0]!.id as string;
  await asSuperuser('insert into person_stint (shop_id, person_id, from_day, to_day) values ($1, $2, $3, $4)', [shop.shopId, id, from, to]);
  return id;
};

const thing = (extra: Record<string, unknown> = {}) => ({ requestKey: randomUUID(), branchId: shop.branchId, name: 'Scooter', ...extra });
const add = async (extra: Record<string, unknown> = {}, c = owner) => body(await c.post('/assets', thing(extra)), 201).assets[0].id as string;
const get = async (id: string, c = owner) => body(await c.get(`/assets/${id}`), 200);
const stepBody = async (id: string, to: AssetState, extra: Record<string, unknown> = {}) => ({
  requestKey: randomUUID(),
  version: (await asSuperuser('select version from asset where id = $1', [id]))[0]!.version,
  to,
  onDay: today(),
  ...(to === 'gone' && { why: 'scrapped' }),
  ...extra,
});
const step = async (id: string, to: AssetState, extra: Record<string, unknown> = {}, c = owner) => c.post(`/assets/${id}/step`, await stepBody(id, to, extra));
const branchStep = (id: string, branchId: string, c = owner, extra: Record<string, unknown> = {}) =>
  c.post(`/assets/${id}/branch`, { requestKey: randomUUID(), branchId, place: 'back room', onDay: today(), ...extra });

describe('the states', () => {
  it('allows exactly the 19 of the 36 pairs that the table has', async () => {
    const [ravi, asha] = [await seedPerson(), await seedPerson('Asha')];
    const id = await add();
    const got: string[] = [];
    for (const from of ASSET_STATES) {
      for (const to of ASSET_STATES) {
        await asSuperuser('delete from asset_step where asset_id = $1', [id]);
        await asSuperuser('update asset set state = $2, person_id = $3 where id = $1', [id, from, from === 'person' ? ravi : null]);
        const r = await step(id, to, to === 'person' ? { personId: asha } : {});
        if (r.statusCode === 204) got.push(`${from}>${to}`);
        else error(r, 400, 'VALIDATION');
        expect((await get(id)).state).toBe(r.statusCode === 204 ? to : from);
      }
    }
    expect(got).toEqual(ASSET_STATES.flatMap((from) => ASSET_STATES.filter((to) => STEPS[from].includes(to)).map((to) => `${from}>${to}`)));
  });

  it('refuses a day in the future, or before the last step', async () => {
    const id = await add();
    error(await step(id, 'broken', { onDay: plus(1) }), 400, 'VALIDATION');
    body(await step(id, 'broken', { onDay: plus(-3) }), 204);
    expect(error(await step(id, 'shop', { onDay: plus(-4) }), 400, 'VALIDATION')).toMatch(/before/);
    error(await branchStep(id, await branch2(), owner, { onDay: plus(-4) }), 400, 'VALIDATION');
    body(await step(id, 'shop', { onDay: plus(-3) }), 204);
  });

  it('keeps the day it went for repair, the condition and the note', async () => {
    const id = await add({ condition: 'good' });
    body(await step(id, 'repair', { onDay: plus(-2), condition: 'poor', note: 'no light' }), 204);
    expect(await get(id)).toMatchObject({ state: 'repair', awaySince: plus(-2), condition: 'poor', version: 2, steps: [{ from: 'shop', to: 'repair', note: 'no light', condition: 'poor', actorName: 'Owner' }] });
    body(await step(id, 'shop'), 204);
    expect(await get(id)).toMatchObject({ awaySince: null, condition: 'poor' });
  });

  it('gives only to someone who works here that day', async () => {
    const id = await add();
    const late = await seedPerson('Late', plus(-1));
    const left = await seedPerson('Gone Gita', '2026-01-01', plus(-5));
    expect(error(await step(id, 'person', { personId: late, onDay: plus(-2) }), 400, 'VALIDATION')).toMatch(/Late doesn't work here/);
    error(await step(id, 'person', { personId: left }), 400, 'VALIDATION');
    error(await step(id, 'person'), 400, 'VALIDATION');
    error(await step(id, 'person', { personId: randomUUID() }), 404, 'NOT_FOUND');
    body(await step(id, 'person', { personId: left, onDay: plus(-5) }), 204);
  });

  it('passes on: one stretch closes and the next opens', async () => {
    const [ravi, asha] = [await seedPerson(), await seedPerson('Asha')];
    const id = await add();
    body(await step(id, 'person', { personId: ravi }), 204);
    error(await step(id, 'person', { personId: ravi }), 400, 'VALIDATION');
    body(await step(id, 'person', { personId: asha }), 204);
    body(await step(id, 'shop'), 204);
    const a = await get(id);
    expect([a.state, a.personId]).toEqual(['shop', null]);
    expect(a.steps.map((s: any) => [s.to, s.personName, s.fromName])).toEqual([
      ['shop', '', 'Asha'],
      ['person', 'Asha', 'Ravi'],
      ['person', 'Ravi', ''],
    ]);
  });

  it('refuses sold and cancelled here, also undoing them', async () => {
    const id = await add();
    for (const why of ['sold', 'cancelled']) error(await step(id, 'gone', { why }), 400, 'VALIDATION');
    error(await step(id, 'gone', { why: undefined }), 400, 'VALIDATION');
    for (const why of ['sold', 'cancelled']) {
      await asSuperuser('delete from asset_step where asset_id = $1', [id]);
      await asSuperuser("update asset set state = 'gone' where id = $1", [id]);
      await asSuperuser("insert into asset_step (shop_id, asset_id, seq, kind, on_day, from_state, to_state, why, actor_name) values ($1, $2, 1, 'state', $3, 'shop', 'gone', $4, 'x')", [shop.shopId, id, today(), why]);
      error(await step(id, 'shop'), 400, 'VALIDATION');
    }
  });

  it('asks each step for its right', async () => {
    const ravi = await seedPerson();
    const id = await add();
    const clerk = async (right: PermissionKey) => (await login(`only-${right.slice(7)}`, [right])).c;
    const [assign, maintain, edit, remove] = [await clerk('assets.assign'), await clerk('assets.maintain'), await clerk('assets.edit'), await clerk('assets.delete')];
    error(await step(id, 'repair', {}, assign), 403, 'FORBIDDEN');
    error(await step(id, 'person', { personId: ravi }, maintain), 403, 'FORBIDDEN');
    body(await step(id, 'person', { personId: ravi }, assign), 204);
    error(await step(id, 'shop', {}, edit), 403, 'FORBIDDEN');
    body(await step(id, 'shop', {}, assign), 204);
    body(await step(id, 'repair', {}, maintain), 204);
    body(await step(id, 'shop', {}, maintain), 204);
    body(await step(id, 'lost', {}, edit), 204);
    body(await step(id, 'shop', {}, edit), 204);
    error(await step(id, 'gone', {}, edit), 403, 'FORBIDDEN');
    body(await step(id, 'gone', {}, remove), 204);
    error(await step(id, 'shop', {}, edit), 403, 'FORBIDDEN');
    body(await step(id, 'shop', {}, remove), 204);
    error(await branchStep(id, await branch2(), maintain), 403, 'FORBIDDEN');
    error(await assign.get(`/assets/${id}`), 403, 'FORBIDDEN');
  });

  it('writes a repeated request once', async () => {
    const id = await add();
    const sent = await stepBody(id, 'broken');
    body(await owner.post(`/assets/${id}/step`, sent), 204);
    body(await owner.post(`/assets/${id}/step`, sent), 204);
    expect((await get(id)).steps).toHaveLength(1);
    error(await owner.post(`/assets/${id}/step`, { ...sent, requestKey: randomUUID() }), 409, 'ASSET_CHANGED');
  });
});

describe('names to choose from', () => {
  const names = (c: Client, branchId = shop.branchId) => c.get('/assets/people', { 'x-branch-id': branchId });

  it('gives who works at the branch today, id and name only, to who may give assets or use consumables up', async () => {
    const ravi = await seedPerson();
    await seedPerson('Left', '2026-01-01', plus(-1));
    await seedPerson('Coming', plus(1));
    const second = await branch2();
    await seedPerson('Far', '2026-01-01', null, second);
    for (const right of ['consumables.issue', 'assets.assign'] as const) {
      const c = (await login(`only-${right.slice(-5)}`, [right])).c;
      expect(body(await names(c), 200)).toEqual({ people: [{ id: ravi, name: 'Ravi' }] });
      error(await names(c, second), 403, 'BRANCH_NOT_ALLOWED');
      // And nothing else about the staff or the register.
      for (const url of ['/people', `/people/${ravi}`, '/assets']) error(await c.get(url), 403, 'FORBIDDEN');
    }
    error(await names((await login('viewer', ['assets.view', 'consumables.view'])).c), 403, 'FORBIDDEN');
  });
});

describe('another branch', () => {
  it('moves with the place, not while someone has it', async () => {
    const ravi = await seedPerson();
    const second = await branch2();
    const id = await add({ place: 'counter 2' });
    body(await step(id, 'person', { personId: ravi }), 204);
    expect(error(await branchStep(id, second), 400, 'VALIDATION')).toMatch(/[Tt]ake it back/);
    body(await step(id, 'shop'), 204);
    error(await branchStep(id, shop.branchId), 400, 'VALIDATION');
    body(await branchStep(id, second, owner, { note: 'by van' }), 204);
    expect(await get(id)).toMatchObject({ branchId: second, place: 'back room', state: 'shop', steps: [{ kind: 'branch', toBranchName: 'Second', note: 'by van' }, {}, {}] });
  });

  it('needs the right in both branches', async () => {
    const second = await branch2();
    const id = await add();
    const here = (await login('here', ['assets.assign'])).c;
    const there = (await login('there', ['assets.assign'], [second])).c;
    error(await branchStep(id, second, here), 403, 'BRANCH_NOT_ALLOWED');
    error(await branchStep(id, second, there), 404, 'NOT_FOUND');
    const both = (await login('both', ['assets.assign'], [shop.branchId, second])).c;
    body(await branchStep(id, second, both), 204);
  });

  it('keeps each person to their own branches', async () => {
    const second = await branch2();
    const far = await seedPerson('Far', '2026-01-01', null, second);
    const id = await add({ branchId: second });
    const mine = await add();
    const c = (await login('here', ['assets.view', 'assets.create', 'assets.assign', 'assets.edit'])).c;
    error(await c.get(`/assets/${id}`), 404, 'NOT_FOUND');
    error(await c.patch(`/assets/${id}`, { version: 1, name: 'x' }), 404, 'NOT_FOUND');
    error(await c.post('/assets', thing({ branchId: second })), 403, 'BRANCH_NOT_ALLOWED');
    error(await step(mine, 'person', { personId: far }, c), 404, 'NOT_FOUND');
    expect(body(await c.get('/assets'), 200).assets.map((a: any) => a.id)).toEqual([mine]);
    expect(body(await c.get(`/assets?branch=${second}`), 200).assets).toEqual([]);
    expect(body(await c.get('/assets/tiles'), 200).shop).toBe(1);
  });
});

describe('the register', () => {
  it('numbers 50 alike without a gap, once', async () => {
    await add({ name: 'First' });
    const sent = thing({ name: 'Chair', howMany: 50 });
    const made = body(await owner.post('/assets', sent), 201);
    expect(made.assets.map((a: any) => a.no)).toEqual(Array.from({ length: 50 }, (_, i) => i + 2));
    expect(body(await owner.post('/assets', sent), 201)).toEqual(made);
    body(await owner.post('/assets', thing({ howMany: 51 })), 400);
    const next = body(await owner.post('/assets', thing({ name: 'Last' })), 201);
    expect(next.assets[0].no).toBe(52);
    const first = body(await owner.get('/assets'), 200);
    expect([first.assets.length, first.assets[0].no, first.next]).toEqual([50, 52, 3]);
    expect(body(await owner.get(`/assets?before=${first.next}`), 200).assets.map((a: any) => a.no)).toEqual([2, 1]);
  });

  it('warns about a serial number already there, and saves', async () => {
    const first = await add({ serial: 'SN-9' });
    const made = body(await owner.post('/assets', thing({ name: 'Printer', serial: ' sn-9 ' })), 201);
    expect(made.serialUsedBy).toEqual({ no: 1, name: 'Scooter' });
    const id = await add({ name: 'Scale' });
    expect(body(await owner.patch(`/assets/${id}`, { version: 1, serial: 'SN-9' }), 200).serialUsedBy).toMatchObject({ no: 1 });
    expect((await get(id)).serial).toBe('SN-9');
    expect(body(await owner.patch(`/assets/${first}`, { version: 1, place: 'gate' }), 200)).toEqual({});
  });

  it('changes details under the version', async () => {
    const id = await add();
    const [{ id: category }] = await asSuperuser("select id from asset_category where shop_id = $1 and name = 'Vehicles'", [shop.shopId]);
    const changes = { categoryId: category, place: 'gate', make: 'Honda', serial: 'X1', condition: 'worn', warrantyUntil: plus(10), serviceMonths: 6, nextService: plus(20), note: 'n', price: '45000', boughtOn: plus(-9) };
    body(await owner.patch(`/assets/${id}`, { version: 1, ...changes }), 200);
    expect(await get(id)).toMatchObject({ ...changes, price: '45000.00', categoryName: 'Vehicles', version: 2 });
    error(await owner.patch(`/assets/${id}`, { version: 1, name: 'x' }), 409, 'ASSET_CHANGED');
    error(await owner.patch(`/assets/${id}`, { version: 2, boughtOn: plus(1) }), 400, 'VALIDATION');
    error(await owner.patch(`/assets/${id}`, { version: 2, categoryId: randomUUID() }), 400, 'VALIDATION');
  });

  it('leaves the price out without items.cost, and refuses one sent', async () => {
    const id = await add({ price: '45000' });
    const c = (await login('clerk', ['assets.view', 'assets.create', 'assets.edit'])).c;
    for (const r of [await c.get('/assets'), await c.get(`/assets/${id}`)]) expect(r.body).not.toMatch(/45000|price/);
    error(await c.post('/assets', thing({ price: '1' })), 403, 'FORBIDDEN');
    error(await c.patch(`/assets/${id}`, { version: 1, price: null }), 403, 'FORBIDDEN');
    expect((await get(id)).price).toBe('45000.00');
  });

  it('finds by words, number, state, category and person; gone ones only when asked', async () => {
    const ravi = await seedPerson();
    const [{ id: category }] = await asSuperuser("select id from asset_category where shop_id = $1 and name = 'Furniture'", [shop.shopId]);
    const chair = await add({ name: 'Chair', categoryId: category, serial: 'CH-1' });
    const van = await add({ name: 'Van', warrantyUntil: plus(30), nextService: plus(-1) });
    const old = await add({ name: 'Old chair', warrantyUntil: plus(31), nextService: plus(15) });
    body(await step(van, 'person', { personId: ravi }), 204);
    body(await step(old, 'gone'), 204);
    const found = async (query: string) => body(await owner.get(`/assets?${query}`), 200).assets.map((a: any) => a.id);
    expect(await found('')).toEqual([van, chair]);
    expect(await found('search=chair')).toEqual([chair]);
    expect(await found('search=ch-1')).toEqual([chair]);
    expect(await found('search=A-0003')).toEqual([old]);
    expect(await found('state=gone')).toEqual([old]);
    expect(await found('state=person')).toEqual([van]);
    expect(await found(`category=${category}`)).toEqual([chair]);
    expect(await found(`person=${ravi}`)).toEqual([van]);
    expect(body(await owner.get('/assets/tiles'), 200)).toEqual({ shop: 1, person: 1, repair: 0, serviceDue: 1, warrantyEnds: 1 });
  });

  it('deletes only what has no history', async () => {
    const [used, filed, fresh] = [await add(), await add(), await add()];
    body(await step(used, 'broken'), 204);
    body(await owner.put(`/assets/${filed}/files/1`, Buffer.from('%PDF-1.4 x'), { 'content-type': 'application/pdf' }), 204);
    error(await owner.del(`/assets/${used}`), 400, 'VALIDATION');
    error(await owner.del(`/assets/${filed}`), 400, 'VALIDATION');
    error(await (await login('editor', ['assets.edit'])).c.del(`/assets/${fresh}`), 403, 'FORBIDDEN');
    body(await owner.del(`/assets/${fresh}`), 204);
    error(await owner.get(`/assets/${fresh}`), 404, 'NOT_FOUND');
    // Its number is not given again.
    expect(body(await owner.post('/assets', thing()), 201).assets[0].no).toBe(4);
  });

  it('is logged, and the log hides it without assets.view', async () => {
    await add({ price: '45000' });
    const seen = async (c: Client) => body(await c.get('/activity'), 200).items.map((e: any) => e.text).join(' ');
    expect(await seen(owner)).toContain('A-0001');
    expect(await seen(owner)).not.toContain('45000');
    expect(await seen((await login('log', ['activity.view'])).c)).not.toContain('Scooter');
  });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20, 1)]);
const pdf = (size: number) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(size - 9, 32)]);
const octet = { 'content-type': 'application/octet-stream' };

describe('photos and papers', () => {
  it('takes photos up to 100 KB and PDF up to 1 MB, ten of them', async () => {
    const id = await add();
    const put = (no: number, bytes: Buffer, name = '') => owner.put(`/assets/${id}/files/${no}${name}`, bytes, octet);
    body(await put(1, PNG), 204);
    body(await put(2, pdf(1_048_576), '?name=Warranty%20card.pdf'), 204);
    for (const bad of [Buffer.from('GIF89a'), Buffer.from('plain text'), pdf(1_048_577), Buffer.concat([PNG, Buffer.alloc(102_400)])]) error(await put(3, bad), 400, 'VALIDATION');
    for (let no = 3; no <= 10; no++) body(await put(no, PNG), 204);
    expect(error(await put(11, PNG), 400, 'VALIDATION')).toMatch(/10/);
    expect((await get(id)).files.slice(0, 2)).toEqual([
      { no: 1, name: 'Photo 1', type: 'image/png', size: PNG.length },
      { no: 2, name: 'Warranty card.pdf', type: 'application/pdf', size: 1_048_576 },
    ]);
    const paper = await owner.get(`/assets/${id}/files/2`);
    expect([paper.statusCode, paper.headers['content-type'], paper.headers['x-content-type-options']]).toEqual([200, 'application/pdf', 'nosniff']);
    expect(paper.headers['content-disposition']).toBe("attachment; filename*=UTF-8''Warranty%20card.pdf");
    const photo = await owner.get(`/assets/${id}/files/1`);
    expect([photo.rawPayload.equals(PNG), photo.headers['content-disposition']]).toEqual([true, undefined]);
    body(await owner.del(`/assets/${id}/files/1`), 204);
    error(await owner.get(`/assets/${id}/files/1`), 404, 'NOT_FOUND');
  });
});

describe('who has what', () => {
  it('names what someone leaving still has', async () => {
    const ravi = await seedPerson();
    const van = await add({ name: 'Van' });
    body(await step(van, 'person', { personId: ravi }), 204);
    expect(body(await owner.post(`/people/${ravi}/left`, { lastDay: today() }), 200)).toEqual({ stillHas: [{ no: 1, name: 'Van' }] });
    body(await step(van, 'shop'), 204);
    body(await owner.post(`/people/${ravi}/left`, { lastDay: plus(-1) }), 204);
    // Their history keeps them.
    expect(error(await owner.del(`/people/${ravi}`), 400, 'VALIDATION')).toMatch(/assets/);
  });

  it("shows one's own, without a right", async () => {
    const mine = await login('ravi', []);
    const ravi = await seedPerson('Ravi', '2026-01-01', null, shop.branchId, mine.id);
    const asha = await seedPerson('Asha');
    const [van, chair] = [await add({ name: 'Van' }), await add({ name: 'Chair', condition: 'good' })];
    body(await step(van, 'person', { personId: asha }), 204);
    body(await step(chair, 'person', { personId: ravi, onDay: plus(-2) }), 204);
    expect(body(await mine.c.get('/me/assets'), 200).assets).toEqual([{ no: 2, name: 'Chair', since: plus(-2), condition: 'good' }]);
    error(await owner.get('/me/assets'), 403, 'FORBIDDEN');
    error(await (await login('nobody', [])).c.get('/me/assets'), 403, 'FORBIDDEN');
    // Also in a shop that doesn't show staff their own attendance and pay.
    await asSuperuser('update shop_settings set staff_see_own = false where shop_id = $1', [shop.shopId]);
    body(await mine.c.get('/me/assets'), 200);
  });
});

describe('asset categories', () => {
  it('start with six, are kept in the lists, and stay while used', async () => {
    const lists = () => owner.get('/lists').then((r) => body(r, 200).assetCategories);
    expect((await lists()).map((c: any) => c.name)).toEqual(['Machines', 'Furniture', 'Devices', 'Vehicles', 'Tools', 'Other']);
    const made = body(await owner.post('/lists/asset-categories', { name: 'Signs' }), 201).id;
    error(await owner.post('/lists/asset-categories', { name: 'signs' }), 409, 'LIST_NAME_TAKEN');
    body(await owner.patch(`/lists/asset-categories/${made}`, { name: 'Boards' }), 204);
    const ids = (await lists()).map((c: any) => c.id);
    body(await owner.put('/lists/asset-categories/order', { ids: [...ids].reverse() }), 204);
    await add({ categoryId: made });
    expect((await lists())[0]).toEqual({ id: made, name: 'Boards', assetCount: 1 });
    expect(error(await owner.del(`/lists/asset-categories/${made}`), 409, 'IN_USE')).toMatch(/1 asset uses/);
    body(await owner.del(`/lists/asset-categories/${ids[0]}`), 204);
  });
});
