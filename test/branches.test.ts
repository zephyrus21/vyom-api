import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { activityLog, branch } from '../src/db/schema.ts';
import { ERROR_MESSAGES } from '../src/shared/errors.ts';
import { financialYearStart, todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, clientFor, holdTransaction, loginAs, resetDb, seedShop, seedStaff, untilBlocked, type Client } from './helpers.ts';

const GST_MISMATCH = 'The GST state code must match the first two digits of the GSTIN.';
const GSTIN = '27AAAAA0000A1Z5';
const UUID = '00000000-0000-4000-8000-000000000000';

const built: App[] = [];

async function buildTestApp(): Promise<App> {
  const app = await buildApp({ logStream: new Writable({ write: (_chunk, _enc, cb) => cb() }) });
  built.push(app);
  return app;
}

beforeEach(resetDb);

afterEach(async () => {
  await Promise.all(built.splice(0).map((app) => app.close()));
});

afterAll(closeDb);

// Adds a branch with the platform role, which may insert branches for any shop.
async function addBranch(shopId: string, name: string, code: string, archived = false): Promise<string> {
  return withPlatform(async (tx) => {
    const [{ id }] = await tx
      .insert(branch)
      .values({ shopId, name, code, archivedAt: archived ? new Date() : null })
      .returning({ id: branch.id });
    return id;
  });
}

async function activity(shopId: string) {
  return withShop(shopId, (tx) =>
    tx.select({ type: activityLog.type, notes: activityLog.notes, branchId: activityLog.branchId }).from(activityLog),
  );
}

async function storedBranch(shopId: string, id: string) {
  const [row] = await withShop(shopId, (tx) => tx.select().from(branch).where(eq(branch.id, id)));
  return row;
}

async function activeCount(shopId: string): Promise<number> {
  const rows = await withShop(shopId, (tx) => tx.select({ id: branch.id, archivedAt: branch.archivedAt }).from(branch));
  return rows.filter((r) => r.archivedAt === null).length;
}

// Counts the queries a request sends. A per-branch lookup would make the count grow with the branch count.
async function queriesFor(client: Client, url: string): Promise<number> {
  const spy = vi.spyOn(pg.Client.prototype, 'query');
  try {
    const res = await client.get(url);
    if (res.statusCode !== 200) throw new Error(`expected 200 from ${url}, got ${res.statusCode}`);
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

const withBranch = (id: string) => ({ 'x-branch-id': id });

describe('GET /branches', () => {
  it('lists every branch for an Owner, archived ones included, with blank text where a field is empty', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const archived = await addBranch(shopId, 'Old Road', 'OR', true);
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.get('/branches');

    expect(res.statusCode).toBe(200);
    const rows = res.json();
    expect(rows).toHaveLength(2);
    expect(rows.find((r: { id: string }) => r.id === branchId)).toEqual({
      id: branchId,
      name: 'Main',
      code: 'MN',
      address: '',
      phone: '',
      gstin: '',
      gstStateCode: '',
      gstScheme: 'regular',
      isOpen: true,
      statusChangedAt: null,
      statusChangedByName: '',
      archivedAt: null,
    });
    expect(rows.find((r: { id: string }) => r.id === archived).archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('lists only the assigned, active branches to staff', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const second = await addBranch(shopId, 'Second', 'SC');
    const archived = await addBranch(shopId, 'Old', 'OL', true);
    const other = await addBranch(shopId, 'Other', 'OT');
    await seedStaff(shopId, { userId: 'asha', branchIds: [branchId, second, archived] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const res = await asha.get('/branches');

    expect(res.statusCode).toBe(200);
    expect(res.json().map((r: { id: string }) => r.id)).toEqual([branchId, second]);
    expect(res.json().map((r: { id: string }) => r.id)).not.toContain(other);
  });

  it('runs the same number of queries however many branches the shop has', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const one = await queriesFor(owner, '/branches');

    for (const code of ['SA', 'SB', 'SC', 'SD']) await addBranch(shopId, `Branch ${code}`, code);
    const five = await queriesFor(owner, '/branches');

    expect(five).toBe(one);
  });
});

describe('POST /branches', () => {
  it('creates an open branch for an Owner, returns 201 with its id, and logs it', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.post('/branches', { name: 'Second Road', code: 'sr', address: '12 Road', phone: '', gstin: '', gstStateCode: '' });

    expect(res.statusCode).toBe(201);
    const { id } = res.json();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const listed = (await owner.get('/branches')).json().find((r: { id: string }) => r.id === id);
    expect(listed).toMatchObject({ name: 'Second Road', code: 'SR', address: '12 Road', isOpen: true, statusChangedAt: null });
    expect(await activity(shopId)).toEqual([{ type: 'branch', notes: 'Added the branch Second Road (SR).', branchId: id }]);
  });

  it('refuses staff with every branch permission with FORBIDDEN, and creates nothing', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings', 'store.status', 'staff.manage'] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const res = await asha.post('/branches', { name: 'Second', code: 'SC', address: '', phone: '', gstin: '', gstStateCode: '' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(await activeCount(shopId)).toBe(1);
  });

  it('refuses a code the shop already uses, including an archived branch, and allows the same code in another shop', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    await addBranch(shopId, 'Old', 'OL', true);
    const owner = await loginAs(app, 'bakers', 'owner');
    const body = (code: string) => ({ name: 'Second', code, address: '', phone: '', gstin: '', gstStateCode: '' });

    const taken = await owner.post('/branches', body('mn'));
    const archivedTaken = await owner.post('/branches', body('OL'));
    await owner.post('/branches', body('CF'));
    await seedShop('cafe');
    const cafeOwner = await loginAs(app, 'cafe', 'owner');
    const otherShop = await cafeOwner.post('/branches', body('CF'));

    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toEqual({ code: 'BRANCH_CODE_TAKEN', message: ERROR_MESSAGES.BRANCH_CODE_TAKEN });
    expect(archivedTaken.json().error.code).toBe('BRANCH_CODE_TAKEN');
    expect(otherShop.statusCode).toBe(201);
  });

  it('refuses a GST state code that does not match the GSTIN', async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.post('/branches', { name: 'Second', code: 'SC', address: '', phone: '', gstin: GSTIN, gstStateCode: '29' });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain(GST_MISMATCH);
  });
});

describe('PATCH /branches/:id', () => {
  it('lets an Owner change every field, logs the names changed, and logs nothing for a repeat', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const change = { name: 'Main Road', code: 'mr', address: '1 High St', phone: '9876543210', gstin: GSTIN, gstStateCode: '27' };

    const res = await owner.patch(`/branches/${branchId}`, change);
    const repeat = await owner.patch(`/branches/${branchId}`, change);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: branchId,
      name: 'Main Road',
      code: 'MR',
      address: '1 High St',
      phone: '9876543210',
      gstin: GSTIN,
      gstStateCode: '27',
      isOpen: true,
    });
    expect(repeat.statusCode).toBe(200);
    expect(await activity(shopId)).toEqual([
      { type: 'branch', notes: 'Changed the name, code, address, phone, GSTIN, GST state code.', branchId },
    ]);
  });

  it('checks the GST rule on the merged row, so a single field can break it', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.patch(`/branches/${branchId}`, { gstin: GSTIN, gstStateCode: '27' });

    const res = await owner.patch(`/branches/${branchId}`, { gstStateCode: '29' });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain(GST_MISMATCH);
    expect((await storedBranch(shopId, branchId)).gstStateCode).toBe('27');
  });

  it('refuses a GSTIN alone that disagrees with the stored state code, and stores nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.patch(`/branches/${branchId}`, { gstStateCode: '27' });

    const res = await owner.patch(`/branches/${branchId}`, { gstin: '29AAAAA0000A1Z5' });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain(GST_MISMATCH);
    const stored = await storedBranch(shopId, branchId);
    expect(stored.gstin).toBe('');
    expect(stored.gstStateCode).toBe('27');
  });

  it('refuses to empty the state code while a GSTIN is stored', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.patch(`/branches/${branchId}`, { gstin: GSTIN, gstStateCode: '27' });

    const res = await owner.patch(`/branches/${branchId}`, { gstStateCode: '' });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain(GST_MISMATCH);
    const stored = await storedBranch(shopId, branchId);
    expect(stored.gstin).toBe(GSTIN);
    expect(stored.gstStateCode).toBe('27');
  });

  it('allows emptying the GSTIN, and keeps the state code', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    await owner.patch(`/branches/${branchId}`, { gstin: GSTIN, gstStateCode: '27' });

    const res = await owner.patch(`/branches/${branchId}`, { gstin: '' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ gstin: '', gstStateCode: '27' });
    const stored = await storedBranch(shopId, branchId);
    expect(stored.gstin).toBe('');
    expect(stored.gstStateCode).toBe('27');
    expect((await activity(shopId)).map((a) => a.notes)).toContain('Changed the GSTIN.');
  });

  it('refuses a code already used in the shop, by an active or an archived branch', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await addBranch(shopId, 'Second', 'SC');
    await addBranch(shopId, 'Old', 'OL', true);
    const owner = await loginAs(app, 'bakers', 'owner');

    const active = await owner.patch(`/branches/${branchId}`, { code: 'SC' });
    const archived = await owner.patch(`/branches/${branchId}`, { code: 'OL' });

    expect(active.json().error).toEqual({ code: 'BRANCH_CODE_TAKEN', message: ERROR_MESSAGES.BRANCH_CODE_TAKEN });
    expect(archived.json().error.code).toBe('BRANCH_CODE_TAKEN');
    expect((await storedBranch(shopId, branchId)).code).toBe('MN');
  });

  it('lets staff with store.settings change the name, address and phone of an assigned branch', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings'], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const res = await asha.patch(`/branches/${branchId}`, { name: 'Main Road', address: '2 Lane', phone: '9876543210' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Main Road', address: '2 Lane', phone: '9876543210' });
  });

  it('refuses staff any field other than name, address and phone with FORBIDDEN, even when its value is unchanged', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings'], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const code = await asha.patch(`/branches/${branchId}`, { code: 'MN' });
    const gstin = await asha.patch(`/branches/${branchId}`, { gstin: '' });
    const state = await asha.patch(`/branches/${branchId}`, { gstStateCode: '' });

    for (const res of [code, gstin, state]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect(await activity(shopId)).toEqual([]);
  });

  it('refuses staff without store.settings with FORBIDDEN, even on an assigned branch', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: [], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const res = await asha.patch(`/branches/${branchId}`, { name: 'Nope' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('answers staff on an unassigned or archived branch with NOT_FOUND, before looking at the fields', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const unassigned = await addBranch(shopId, 'Second', 'SC');
    const archived = await addBranch(shopId, 'Old', 'OL', true);
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings'], branchIds: [branchId, archived] });
    const asha = await loginAs(app, 'bakers', 'asha');
    const assigned = await asha.patch(`/branches/${branchId}`, { name: 'Main Road' });
    expect(assigned.statusCode).toBe(200);

    const replies = [
      await asha.patch(`/branches/${unassigned}`, { name: 'Nope' }),
      await asha.patch(`/branches/${unassigned}`, { code: 'X1' }),
      await asha.patch(`/branches/${archived}`, { name: 'Nope' }),
    ];

    for (const res of replies) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toEqual({ code: 'NOT_FOUND', message: ERROR_MESSAGES.NOT_FOUND });
    }
  });

  it('lets an Owner edit an archived branch', async () => {
    const app = await buildTestApp();
    const { shopId } = await seedShop('bakers');
    const archived = await addBranch(shopId, 'Old', 'OL', true);
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.patch(`/branches/${archived}`, { name: 'Old Road' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: archived, name: 'Old Road' });
    expect(await activity(shopId)).toEqual([{ type: 'branch', notes: 'Changed the name.', branchId: archived }]);
  });

  it("answers another shop's branch, an unknown id and a malformed id with NOT_FOUND", async () => {
    const app = await buildTestApp();
    const { branchId } = await seedShop('bakers');
    const cafe = await seedShop('cafe');
    const cafeOwner = await loginAs(app, 'cafe', 'owner');
    const own = await cafeOwner.patch(`/branches/${cafe.branchId}`, { name: 'Cafe Main' });
    expect(own.statusCode).toBe(200);

    for (const id of [branchId, UUID, 'not-a-uuid']) {
      for (const [method, path, body] of [
        ['patch', `/branches/${id}`, { name: 'Nope' }],
        ['post', `/branches/${id}/archive`, { archived: true }],
      ] as const) {
        const res = await cafeOwner[method](path, body);
        expect(res.statusCode, path).toBe(404);
        expect(res.json().error, path).toEqual({ code: 'NOT_FOUND', message: ERROR_MESSAGES.NOT_FOUND });
      }
    }
  });
});

describe('POST /branches/:id/archive', () => {
  it('archives and restores a branch for an Owner, returns the row, and logs only real changes', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const second = await addBranch(shopId, 'Second', 'SC');
    const owner = await loginAs(app, 'bakers', 'owner');

    const archived = await owner.post(`/branches/${second}/archive`, { archived: true });
    const again = await owner.post(`/branches/${second}/archive`, { archived: true });
    const restored = await owner.post(`/branches/${second}/archive`, { archived: false });
    const restoredAgain = await owner.post(`/branches/${second}/archive`, { archived: false });

    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ id: second, name: 'Second', code: 'SC' });
    expect(archived.json().archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(again.json().archivedAt).toBe(archived.json().archivedAt);
    expect(restored.json().archivedAt).toBeNull();
    expect(restoredAgain.statusCode).toBe(200);
    expect(await activity(shopId)).toEqual([
      { type: 'branch', notes: 'Archived the branch Second.', branchId: second },
      { type: 'branch', notes: 'Restored the branch Second.', branchId: second },
    ]);
    expect((await storedBranch(shopId, branchId)).archivedAt).toBeNull();
  });

  it('refuses to archive the last active branch with LAST_BRANCH, and changes nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await addBranch(shopId, 'Second', 'SC', true);
    const owner = await loginAs(app, 'bakers', 'owner');

    const res = await owner.post(`/branches/${branchId}/archive`, { archived: true });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'LAST_BRANCH', message: ERROR_MESSAGES.LAST_BRANCH });
    expect((await storedBranch(shopId, branchId)).archivedAt).toBeNull();
    expect(await activity(shopId)).toEqual([]);
  });

  it('never gives LAST_BRANCH for archiving an archived branch or restoring an active one', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const second = await addBranch(shopId, 'Second', 'SC', true);
    const owner = await loginAs(app, 'bakers', 'owner');

    const archivedAgain = await owner.post(`/branches/${second}/archive`, { archived: true });
    const activeRestore = await owner.post(`/branches/${branchId}/archive`, { archived: false });

    expect(archivedAgain.statusCode).toBe(200);
    expect(activeRestore.statusCode).toBe(200);
    expect(await activity(shopId)).toEqual([]);
  });

  it('lets one of two concurrent archives of the last two branches win, every time', async () => {
    const app = await buildTestApp();
    for (let i = 0; i < 5; i++) {
      const slug = `race${i}`;
      const { shopId, branchId } = await seedShop(slug);
      const second = await addBranch(shopId, 'Second', 'SC');
      const owner = await loginAs(app, slug, 'owner');

      const replies = await Promise.all([
        owner.post(`/branches/${branchId}/archive`, { archived: true }),
        owner.post(`/branches/${second}/archive`, { archived: true }),
      ]);

      expect(replies.map((r) => r.statusCode).sort(), slug).toEqual([200, 409]);
      expect(replies.find((r) => r.statusCode === 409)?.json().error.code, slug).toBe('LAST_BRANCH');
      expect(await activeCount(shopId), slug).toBe(1);
    }
  });

  it('ends an archive and a status change on the same branch in one consistent state, every time', async () => {
    const app = await buildTestApp();
    for (let i = 0; i < 5; i++) {
      const slug = `status${i}`;
      const { shopId, branchId } = await seedShop(slug);
      await addBranch(shopId, 'Second', 'SC');
      const owner = await loginAs(app, slug, 'owner');

      const [archive, status] = await Promise.all([
        owner.post(`/branches/${branchId}/archive`, { archived: true }),
        owner.post('/branch/status', { isOpen: false }, withBranch(branchId)),
      ]);

      expect(archive.statusCode, slug).toBe(200);
      expect([200, 403], slug).toContain(status.statusCode);
      if (status.statusCode !== 200) expect(status.json().error.code, slug).toBe('BRANCH_NOT_ALLOWED');
      const stored = await storedBranch(shopId, branchId);
      const notes = (await activity(shopId)).map((a) => a.notes);
      const closed = notes.includes('Closed the branch.');
      expect(stored.archivedAt, slug).not.toBeNull();
      expect(closed, slug).toBe(status.statusCode === 200);
      expect(stored.isOpen, slug).toBe(!closed);
      expect(notes, slug).toContain('Archived the branch Main.');
    }
  });

  it('restores staff assignments when a branch is restored', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const second = await addBranch(shopId, 'Second', 'SC');
    await seedStaff(shopId, { userId: 'asha', branchIds: [branchId, second] });
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await loginAs(app, 'bakers', 'asha');

    await owner.post(`/branches/${second}/archive`, { archived: true });
    const whileArchived = (await asha.get('/branches')).json().map((r: { id: string }) => r.id);
    await owner.post(`/branches/${second}/archive`, { archived: false });
    const afterRestore = (await asha.get('/branches')).json().map((r: { id: string }) => r.id);

    expect(whileArchived).toEqual([branchId]);
    expect(afterRestore).toEqual([branchId, second]);
  });

  it('refuses staff with FORBIDDEN, even with every permission', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings', 'store.status', 'staff.manage'], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const res = await asha.post(`/branches/${branchId}/archive`, { archived: true });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });
});

describe('POST /branch/status', () => {
  it('records who opened or closed the branch, and changes nothing when the state is already set', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', name: 'Asha Rao', perms: ['store.status'], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const closed = await asha.post('/branch/status', { isOpen: false }, withBranch(branchId));
    const closedAgain = await asha.post('/branch/status', { isOpen: false }, withBranch(branchId));

    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ id: branchId, isOpen: false, statusChangedByName: 'Asha Rao' });
    expect(closed.json().statusChangedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(closedAgain.statusCode).toBe(200);
    expect(closedAgain.json().statusChangedAt).toBe(closed.json().statusChangedAt);
    expect(await activity(shopId)).toEqual([{ type: 'branch', notes: 'Closed the branch.', branchId }]);
  });

  it('records the Owner as the person who reopened the branch', async () => {
    const app = await buildTestApp();
    const { branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    await owner.post('/branch/status', { isOpen: false }, withBranch(branchId));
    const res = await owner.post('/branch/status', { isOpen: true }, withBranch(branchId));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ isOpen: true, statusChangedByName: 'Owner' });
  });

  it('refuses without store.status with FORBIDDEN, and without a usable branch header with BRANCH_NOT_ALLOWED', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const unassigned = await addBranch(shopId, 'Second', 'SC');
    await seedStaff(shopId, { userId: 'asha', perms: [], branchIds: [branchId] });
    await seedStaff(shopId, { userId: 'ravi', perms: ['store.status'], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');
    const ravi = await loginAs(app, 'bakers', 'ravi');

    const noPermission = await asha.post('/branch/status', { isOpen: false }, withBranch(branchId));
    const noHeader = await ravi.post('/branch/status', { isOpen: false });
    const unassignedHeader = await ravi.post('/branch/status', { isOpen: false }, withBranch(unassigned));

    expect(noPermission.json().error.code).toBe('FORBIDDEN');
    expect(noHeader.statusCode).toBe(403);
    expect(noHeader.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    expect(unassignedHeader.json().error.code).toBe('BRANCH_NOT_ALLOWED');
  });

  it('refuses an archived branch in X-Branch-Id, for an Owner and for staff assigned to it', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const second = await addBranch(shopId, 'Second', 'SC');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.status'], branchIds: [branchId, second] });
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await loginAs(app, 'bakers', 'asha');
    await owner.post(`/branches/${second}/archive`, { archived: true });

    const byOwner = await owner.post('/branch/status', { isOpen: false }, withBranch(second));
    const byStaff = await asha.post('/branch/status', { isOpen: false }, withBranch(second));

    expect(byOwner.statusCode).toBe(403);
    expect(byOwner.json().error).toEqual({ code: 'BRANCH_NOT_ALLOWED', message: ERROR_MESSAGES.BRANCH_NOT_ALLOWED });
    expect(byStaff.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    expect((await storedBranch(shopId, second)).isOpen).toBe(true);
  });
});

describe('forced password change on branch routes', () => {
  it('blocks the branch routes until the password is changed', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['store.settings', 'store.status'], branchIds: [branchId], mustChangePassword: true });
    const asha = await loginAs(app, 'bakers', 'asha');

    const replies = [
      await asha.get('/branches'),
      await asha.patch(`/branches/${branchId}`, { name: 'Nope' }),
      await asha.post('/branch/status', { isOpen: false }, withBranch(branchId)),
    ];

    for (const res of replies) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    }
  });
});

describe('the GST scheme of a branch', () => {
  async function setup() {
    const app = await buildTestApp();
    const seeded = await seedShop('bakers');
    return { ...seeded, app, owner: await loginAs(app, 'bakers', 'owner') };
  }
  const NEW = { name: 'Second', code: 'SE', address: '', phone: '' };
  const listed = async (c: Client, id: string) => (await c.get('/branches')).json().find((b: { id: string }) => b.id === id);

  it('is regular at first, and composition only with a GSTIN', async () => {
    const { owner, branchId } = await setup();
    expect((await listed(owner, branchId)).gstScheme).toBe('regular');

    for (const res of [
      await owner.patch(`/branches/${branchId}`, { gstScheme: 'composition' }),
      await owner.post('/branches', { ...NEW, gstScheme: 'composition' }),
    ]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toBe('Add the GSTIN before you choose the GST scheme.');
    }

    const made = await owner.post('/branches', { ...NEW, gstin: GSTIN, gstStateCode: '27', gstScheme: 'composition' });
    expect(made.statusCode).toBe(201);
    expect((await listed(owner, made.json().id)).gstScheme).toBe('composition');

    const set = await owner.patch(`/branches/${branchId}`, { gstin: GSTIN, gstStateCode: '27', gstScheme: 'composition' });
    expect(set.json().gstScheme).toBe('composition');
  });

  it('stays when a save does not send it, and its change is logged', async () => {
    const { owner, branchId, shopId } = await setup();
    await owner.patch(`/branches/${branchId}`, { gstin: GSTIN, gstStateCode: '27' });
    await owner.patch(`/branches/${branchId}`, { gstScheme: 'composition' });

    const res = await owner.patch(`/branches/${branchId}`, { gstin: '', gstStateCode: '', name: 'Renamed' });

    expect(res.json()).toMatchObject({ name: 'Renamed', gstin: '', gstScheme: 'composition' });
    expect((await activity(shopId)).map((a) => a.notes)).toContain('Changed the GST scheme.');
  });

  it('is for the Owner to change', async () => {
    const { app, shopId, branchId } = await setup();
    await seedStaff(shopId, { userId: 'manager', perms: ['store.settings'], branchIds: [branchId] });
    const manager = await loginAs(app, 'bakers', 'manager');

    expect((await manager.patch(`/branches/${branchId}`, { gstScheme: 'regular' })).statusCode).toBe(403);
  });
});

describe('a branch code once the branch has billed', () => {
  async function setup(billDate: string | null) {
    const app = await buildTestApp();
    const seeded = await seedShop('bakers');
    if (billDate !== null) {
      await asSuperuser(
        `insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount,
           taxable, cgst, sgst, igst, round_off, total, short, actor_name)
         values ($1, $2, 'MN/N2627/0001', 'normal', $3, '{}', true, 1, 0, 1, 0, 0, 0, 0, 1, 0, 'Owner')`,
        [seeded.shopId, seeded.branchId, billDate],
      );
    }
    return { ...seeded, owner: await loginAs(app, 'bakers', 'owner') };
  }
  // The first day of the shop's present financial year, and the last day of the one before.
  const start = financialYearStart(todayIn('Asia/Kolkata'));
  const before = `${Number(start.slice(0, 4))}-03-31`;

  it('cannot change after a bill of this financial year, while other fields can', async () => {
    const { owner, branchId } = await setup(start);

    const res = await owner.patch(`/branches/${branchId}`, { code: 'ZZ' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'BRANCH_CODE_LOCKED', message: ERROR_MESSAGES.BRANCH_CODE_LOCKED });
    // The stored code sent back with another change is not a change of code.
    expect((await owner.patch(`/branches/${branchId}`, { code: 'MN', name: 'Renamed' })).json()).toMatchObject({ code: 'MN', name: 'Renamed' });
  });

  it.each([['with no bill', null], ['with bills of earlier years only', before]])('can change %s', async (_, date) => {
    const { owner, branchId } = await setup(date);

    expect((await owner.patch(`/branches/${branchId}`, { code: 'ZZ' })).json().code).toBe('ZZ');
  });

  it('waits for a bill being saved, then sees it', async () => {
    const { owner, shopId, branchId } = await setup(null);
    const held = await holdTransaction([
      [
        `insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount,
           taxable, cgst, sgst, igst, round_off, total, short, actor_name)
         values ($1, $2, 'MN/N2627/0001', 'normal', $3, '{}', true, 1, 0, 1, 0, 0, 0, 0, 1, 0, 'Owner')`,
        [shopId, branchId, start],
      ],
    ]);
    const change = owner.patch(`/branches/${branchId}`, { code: 'ZZ' });
    const [res] = await Promise.all([change, untilBlocked(1).then(held.commit)]);

    expect(res.json().error?.code).toBe('BRANCH_CODE_LOCKED');
  });

  const year = Number(start.slice(0, 4));
  const counter = (shopId: string, branchId: string, series: string, forYear: number) =>
    asSuperuser('insert into bill_counter (shop_id, branch_id, series, year, next_no) values ($1, $2, $3, $4, 2)', [shopId, branchId, series, forYear]);

  it.each(['gst', 'normal', 'receipt', 'return_gst', 'return'])('cannot change once a %s number is given this financial year', async (series) => {
    const { owner, shopId, branchId } = await setup(null);
    await counter(shopId, branchId, series, year);

    expect((await owner.patch(`/branches/${branchId}`, { code: 'ZZ' })).json().error?.code).toBe('BRANCH_CODE_LOCKED');
  });

  it("can change when numbers were given only in earlier years, or by another branch", async () => {
    const { owner, shopId, branchId } = await setup(null);
    const made = await owner.post('/branches', { name: 'Second', code: 'SE', address: '', phone: '' });
    await counter(shopId, branchId, 'receipt', year - 1);
    await counter(shopId, made.json().id, 'receipt', year);

    expect((await owner.patch(`/branches/${branchId}`, { code: 'ZZ' })).json().code).toBe('ZZ');
  });

  it("looks only at this branch's bills", async () => {
    const { owner } = await setup(start);
    const made = await owner.post('/branches', { name: 'Second', code: 'SE', address: '', phone: '' });

    expect((await owner.patch(`/branches/${made.json().id}`, { code: 'ZZ' })).statusCode).toBe(200);
  });
});
