import { Writable } from 'node:stream';
import { and, asc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { ROW_LOCK, withHashSlot, withShopHashSlot } from '../src/auth/credentials.ts';
import { authDb, closeDb, withPlatform, withShop, type Tx } from '../src/db/client.ts';
import { activityLog, appUser, authAccount, authUser, branch, shop, userBranch } from '../src/db/schema.ts';
import { hashPassword, setPassword } from '../src/auth/credentials.ts';
import type { ErrorCode } from '../src/shared/errors.ts';
import { ROLE_PRESETS, permissionLabel, type PermissionKey } from '../src/shared/permissions.ts';

import {
  OWNER_PASSWORD,
  type Reply,
  asSuperuser,
  clientFor,
  loginAs,
  rawAppQuery,
  resetDb,
  seedShop,
  seedStaff,
  sessionsFor,
  sleep,
  type Client,
} from './helpers.ts';

const NEW_PASSWORD = 'brand-new-pass-1';
const MANAGER_PERMS: PermissionKey[] = ['staff.manage', ...ROLE_PRESETS.Manager];
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
const MINUS = '\u2212';
// Before hashing moved out of the transaction this took 2.1-2.3 s; after, 0.3-0.5 s.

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

async function addBranch(shopId: string, name: string, code: string, archived = false): Promise<string> {
  return withPlatform(async (tx) => {
    const [{ id }] = await tx
      .insert(branch)
      .values({ shopId, name, code, archivedAt: archived ? new Date() : null })
      .returning({ id: branch.id });
    return id;
  });
}

async function personRow(shopId: string, id: string) {
  const [row] = await withShop(shopId, (tx) => tx.select().from(appUser).where(eq(appUser.id, id)));
  return row;
}

async function branchIdsOf(shopId: string, id: string): Promise<string[]> {
  const rows = await withShop(shopId, (tx) =>
    tx.select({ branchId: userBranch.branchId }).from(userBranch).where(eq(userBranch.userId, id)),
  );
  return rows.map((r) => r.branchId).sort();
}

async function activity(shopId: string) {
  return withShop(shopId, (tx) =>
    tx.select({ type: activityLog.type, notes: activityLog.notes, actor: activityLog.actor }).from(activityLog),
  );
}

async function notesOf(shopId: string): Promise<string[]> {
  return (await activity(shopId)).map((a) => a.notes ?? '');
}

// The manager's permissions are the Manager preset plus staff.manage, which no preset grants.
async function managerIn(app: App, slug: string, shopId: string, branchIds: string[], userId = 'mgr'): Promise<Client> {
  await seedStaff(shopId, { userId, perms: MANAGER_PERMS, branchIds });
  return loginAs(app, slug, userId);
}

async function managerRow(shopId: string) {
  const rows = await withShop(shopId, (tx) => tx.select().from(appUser).where(eq(appUser.userId, 'mgr')));
  return rows[0];
}

async function loginStatus(app: App, slug: string, userId: string, password: string): Promise<number> {
  return (await clientFor(app).post('/auth/login', { slug, userId, password })).statusCode;
}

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

// Holds the shop lock while `change` runs, as an in-flight Owner write does, until `commit` is called. `platform`
// runs the change as the platform role, which is the only role that may suspend a shop.
function holdShopWrite(shopId: string, change: (tx: Tx) => Promise<void>, platform = false) {
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const work = async (tx: Tx) => {
    await tx.select({ id: shop.id }).from(shop).where(eq(shop.id, shopId)).for(ROW_LOCK);
    await change(tx);
    ready();
    await gate;
  };
  const done = platform ? withPlatform(work) : withShop(shopId, work);
  return { started, commit: () => (release(), done) };
}

// Fails unless some query is waiting on a lock, so a race test cannot pass because a request was simply slow.
async function waitForLockWait(count = 1): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [row] = await rawAppQuery(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if ((row.n as number) >= count) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${count} requests waited on the lock`);
}

describe('GET /staff', () => {
  it('lists everyone to the Owner, the Owner included, with canEdit set for each', async () => {
    const app = await buildTestApp();
    const { shopId, branchId, ownerId } = await seedShop('bakers');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });
    const owner = await loginAs(app, 'bakers', 'owner');

    const rows = (await owner.get('/staff')).json();

    expect(rows.map((r: { id: string }) => r.id).sort()).toEqual([ownerId, asha].sort());
    expect(rows.find((r: { id: string }) => r.id === ownerId)).toMatchObject({ role: 'Owner', canEdit: false, branchIds: [] });
    expect(rows.find((r: { id: string }) => r.id === asha)).toMatchObject({
      userId: 'asha',
      role: 'Staff',
      canEdit: true,
      branchIds: [branchId],
      archivedAt: null,
    });
  });

  it('hides staff outside the manager branches, including someone with an archived branch the manager never held', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const other = await addBranch(shopId, 'Other', 'OT');
    const archivedA = await addBranch(shopId, 'Old A', 'OA', true);
    const archivedB = await addBranch(shopId, 'Old B', 'OB', true);
    const manager = await managerIn(app, 'bakers', shopId, [branchId, archivedA]);
    const mgrId = (await managerRow(shopId))!.id;
    const inside = await seedStaff(shopId, { userId: 'ina', branchIds: [branchId] });
    const shared = await seedStaff(shopId, { userId: 'shared', branchIds: [branchId, archivedA] });
    const outsider = await seedStaff(shopId, { userId: 'out', branchIds: [other] });
    const mixed = await seedStaff(shopId, { userId: 'mix', branchIds: [branchId, archivedB] });

    const ids = (await manager.get('/staff')).json().map((r: { id: string }) => r.id);

    expect(ids.sort()).toEqual([mgrId, inside, shared].sort());
    expect(ids).not.toContain(outsider);
    expect(ids).not.toContain(mixed);
  });

  it('refuses a caller without staff.manage with FORBIDDEN', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: ['customers.view'], branchIds: [branchId] });
    const asha = await loginAs(app, 'bakers', 'asha');

    const res = await asha.get('/staff');

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('runs the same number of queries however many people the shop has', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const one = await queriesFor(owner, '/staff');
    for (let i = 0; i < 6; i++) await seedStaff(shopId, { userId: `p${i}`, branchIds: [branchId] });

    const many = await queriesFor(owner, '/staff');

    expect(many).toBe(one);
  });
});

describe('POST /staff', () => {
  const cashier = (branchIds: string[], extra: Record<string, unknown> = {}) => ({
    userId: 'cashier',
    name: 'Cashier',
    password: NEW_PASSWORD,
    permissions: ROLE_PRESETS.Cashier,
    branchIds,
    ...extra,
  });

  it('lets a branch manager add a cashier to their own branch, who can log in and must change the password', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);

    const res = await manager.post('/staff', cashier([branchId]));

    expect(res.statusCode).toBe(201);
    const { id } = res.json();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await loginStatus(app, 'bakers', 'cashier', NEW_PASSWORD)).toBe(200);
    const cashierClient = await loginAs(app, 'bakers', 'cashier', NEW_PASSWORD);
    expect((await cashierClient.get('/me')).json().user.mustChangePassword).toBe(true);
    expect(await branchIdsOf(shopId, id)).toEqual([branchId]);
  });

  it('refuses a manager granting salary.view, or assigning a branch they do not hold, and creates nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const other = await addBranch(shopId, 'Other', 'OT');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const before = (await withShop(shopId, (tx) => tx.select().from(appUser))).length;

    const salary = await manager.post('/staff', cashier([branchId], { permissions: ['salary.view'] }));
    const foreign = await manager.post('/staff', cashier([other]));

    expect(salary.statusCode).toBe(403);
    expect(salary.json().error.code).toBe('CANNOT_GRANT');
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    expect((await withShop(shopId, (tx) => tx.select().from(appUser))).length).toBe(before);
  });

  it('returns USER_ID_TAKEN for a duplicate ID, compared case-insensitively, and for an archived person', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });
    const owner = await loginAs(app, 'bakers', 'owner');

    const upper = await owner.post('/staff', cashier([branchId], { userId: 'ASHA' }));
    expect(upper.statusCode).toBe(409);
    expect(upper.json().error.code).toBe('USER_ID_TAKEN');

    await owner.post(`/staff/${asha}/archive`, { archived: true });
    const archived = await owner.post('/staff', cashier([branchId], { userId: 'asha' }));
    expect(archived.statusCode).toBe(409);
    expect(archived.json().error.code).toBe('USER_ID_TAKEN');
  });

  it('leaves no login behind when adding staff fails', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });
    const owner = await loginAs(app, 'bakers', 'owner');
    const logins = async () => (await authDb.select().from(authUser)).length;
    const before = await logins();

    const duplicate = await owner.post('/staff', cashier([branchId], { userId: 'asha' }));
    const unknownBranch = await owner.post('/staff', cashier([UNKNOWN]));

    expect(duplicate.statusCode).toBe(409);
    expect(unknownBranch.statusCode).toBe(403);
    expect(await logins()).toBe(before);
  });

  it('logs the permissions it grants by label, and never the password', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    await owner.post('/staff', cashier([branchId], { permissions: ['bill.create'] }));

    const notes = await notesOf(shopId);
    expect(notes).toContain(`Added Cashier (cashier): +${permissionLabel('bill.create')}.`);
    expect(notes.join(' ')).not.toContain(NEW_PASSWORD);
  });
});

describe('PATCH /staff/:id', () => {
  it('opens and saves a role that holds rights no longer offered, and keeps them', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const perms: PermissionKey[] = ['advance.request', 'advance.delete'];
    const asha = await seedStaff(shopId, { userId: 'asha', perms, branchIds: [branchId] });

    const listed = (await owner.get('/staff')).json().find((r: { id: string }) => r.id === asha);
    const res = await owner.patch(`/staff/${asha}`, { name: 'Asha K', permissions: listed.permissions, branchIds: [branchId] });

    expect(res.statusCode, res.body).toBe(200);
    expect(await asSuperuser('select perms from app_user where id = $1', [asha])).toEqual([{ perms }]);
  });

  it('refuses a manager resetting an Admin password, and the old password still works', async () => {
    const app = await buildTestApp();
    const slug = 'bakers';
    const { shopId, branchId } = await seedShop(slug);
    const manager = await managerIn(app, slug, shopId, [branchId]);
    const admin = await seedStaff(shopId, { userId: 'admin', perms: ROLE_PRESETS.Admin, branchIds: [branchId] });

    const res = await manager.patch(`/staff/${admin}`, { password: NEW_PASSWORD });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('STAFF_HAS_MORE_ACCESS');
    expect(await loginStatus(app, slug, 'admin', OWNER_PASSWORD)).toBe(200);
    expect(await loginStatus(app, slug, 'admin', NEW_PASSWORD)).toBe(401);
  });

  it('refuses a manager editing themselves or the Owner', async () => {
    const app = await buildTestApp();
    const { shopId, branchId, ownerId } = await seedShop('bakers');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const mgrId = (await managerRow(shopId))!.id;

    const self = await manager.patch(`/staff/${mgrId}`, { name: 'Me' });
    const owner = await manager.patch(`/staff/${ownerId}`, { name: 'Boss' });

    expect(self.json().error.code).toBe('CANNOT_EDIT_SELF');
    expect(owner.json().error.code).toBe('OWNER_PROTECTED');
    expect(self.statusCode).toBe(403);
    expect(owner.statusCode).toBe(403);
  });

  it('answers a manager editing someone outside their branches with NOT_FOUND', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const other = await addBranch(shopId, 'Other', 'OT');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const outsider = await seedStaff(shopId, { userId: 'out', branchIds: [other] });

    const res = await manager.patch(`/staff/${outsider}`, { name: 'Changed' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect((await personRow(shopId, outsider)).name).toBe('out');
  });

  it('lets a manager reset a cashier in their branch, ends that person sessions, and forces a change', async () => {
    const app = await buildTestApp();
    const slug = 'bakers';
    const { shopId, branchId } = await seedShop(slug);
    const manager = await managerIn(app, slug, shopId, [branchId]);
    const cashierId = await seedStaff(shopId, { userId: 'cash', perms: ROLE_PRESETS.Cashier, branchIds: [branchId] });
    const cashier = await loginAs(app, slug, 'cash');

    const res = await manager.patch(`/staff/${cashierId}`, { password: NEW_PASSWORD });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: cashierId, userId: 'cash', canEdit: true });
    expect(await sessionsFor((await personRow(shopId, cashierId)).authUserId)).toBe(0);
    expect((await cashier.get('/me')).statusCode).toBe(401);
    expect(await loginStatus(app, slug, 'cash', OWNER_PASSWORD)).toBe(401);
    const fresh = await loginAs(app, slug, 'cash', NEW_PASSWORD);
    expect((await fresh.get('/me')).json().user.mustChangePassword).toBe(true);
    expect((await notesOf(shopId)).join(' ')).not.toContain(NEW_PASSWORD);
  });

  it('logs a password reset as a reset, with no password in the entry', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });

    await owner.patch(`/staff/${asha}`, { password: NEW_PASSWORD });

    const rows = await activity(shopId);
    expect(rows.map((r) => r.notes)).toContain('Reset the password for asha.');
    expect(rows.find((r) => r.notes === 'Reset the password for asha.')?.type).toBe('password');
    expect(JSON.stringify(rows)).not.toContain(NEW_PASSWORD);
  });

  it('refuses a manager adding a permission they lack, and changes nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const cashierId = await seedStaff(shopId, { userId: 'cash', perms: ['bill.create'], branchIds: [branchId] });

    const res = await manager.patch(`/staff/${cashierId}`, { permissions: ['bill.create', 'salary.view'] });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('CANNOT_GRANT');
    expect((await personRow(shopId, cashierId)).perms).toEqual(['bill.create']);
  });

  it('logs a permission change as a diff by label, and logs nothing when the values repeat', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', perms: ['reports.view'], branchIds: [branchId] });

    await owner.patch(`/staff/${asha}`, { permissions: ['customers.view'] });
    const afterChange = (await notesOf(shopId)).length;
    await owner.patch(`/staff/${asha}`, { permissions: ['customers.view'] });

    const notes = await notesOf(shopId);
    expect(notes).toContain(`Updated asha: +${permissionLabel('customers.view')}, ${MINUS}${permissionLabel('reports.view')}.`);
    expect(notes.length).toBe(afterChange);
  });

  it('replaces only active-branch assignments, keeps archived ones, and refuses unknown or archived branch ids', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const other = await addBranch(shopId, 'Other', 'OT');
    const archived = await addBranch(shopId, 'Old', 'OL', true);
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId, archived] });

    const unknown = await owner.patch(`/staff/${asha}`, { branchIds: [UNKNOWN] });
    const gone = await owner.patch(`/staff/${asha}`, { branchIds: [archived] });
    expect(unknown.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    expect(gone.json().error.code).toBe('BRANCH_NOT_ALLOWED');

    const res = await owner.patch(`/staff/${asha}`, { branchIds: [other] });

    expect(res.statusCode).toBe(200);
    expect(res.json().branchIds).toEqual([other]);
    expect(await branchIdsOf(shopId, asha)).toEqual([other, archived].sort());
  });

  it('keeps an archived branch assignment through a rename', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const archived = await addBranch(shopId, 'Old', 'OL', true);
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId, archived] });

    const res = await owner.patch(`/staff/${asha}`, { name: 'Asha K' });

    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe('Asha K');
    expect(await branchIdsOf(shopId, asha)).toEqual([branchId, archived].sort());
  });

  it('sends the current values and logs nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', perms: ['customers.view'], branchIds: [branchId] });
    const before = (await notesOf(shopId)).length;

    const res = await owner.patch(`/staff/${asha}`, { name: 'asha', permissions: ['customers.view'], branchIds: [branchId] });

    expect(res.statusCode).toBe(200);
    expect((await notesOf(shopId)).length).toBe(before);
  });

  it("answers an unknown, malformed or another shop's id with NOT_FOUND", async () => {
    const app = await buildTestApp();
    await seedShop('bakers');
    const cafe = await seedShop('cafe');
    const cafeStaff = await seedStaff(cafe.shopId, { userId: 'cafeone' });
    const owner = await loginAs(app, 'bakers', 'owner');

    for (const id of [UNKNOWN, 'not-a-uuid', cafeStaff]) {
      const patch = await owner.patch(`/staff/${id}`, { name: 'Nope' });
      const archive = await owner.post(`/staff/${id}/archive`, { archived: true });
      const remove = await owner.del(`/staff/${id}`);
      for (const res of [patch, archive, remove]) {
        expect(res.statusCode, id).toBe(404);
        expect(res.json().error.code, id).toBe('NOT_FOUND');
      }
    }
    expect((await personRow(cafe.shopId, cafeStaff)).name).toBe('cafeone');
  });
});

describe('archive and delete', () => {
  it('lets only the Owner archive and delete, and delete only after archiving', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });

    const managerArchive = await manager.post(`/staff/${asha}/archive`, { archived: true });
    const managerDelete = await manager.del(`/staff/${asha}`);
    expect(managerArchive.json().error.code).toBe('FORBIDDEN');
    expect(managerDelete.json().error.code).toBe('FORBIDDEN');

    const early = await owner.del(`/staff/${asha}`);
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('ARCHIVE_FIRST');
    expect(await personRow(shopId, asha)).toBeDefined();

    const archived = await owner.post(`/staff/${asha}/archive`, { archived: true });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const deleted = await owner.del(`/staff/${asha}`);
    expect(deleted.statusCode).toBe(204);
    expect(await personRow(shopId, asha)).toBeUndefined();
    expect((await authDb.select().from(authUser)).map((u) => u.email)).not.toContain(
      `asha@${shopId}.vyom.local`,
    );
  });

  it('never archives or deletes the Owner, even when asked to restore them', async () => {
    const app = await buildTestApp();
    const { ownerId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');

    const archive = await owner.post(`/staff/${ownerId}/archive`, { archived: true });
    const restore = await owner.post(`/staff/${ownerId}/archive`, { archived: false });
    const remove = await owner.del(`/staff/${ownerId}`);

    expect(archive.json().error.code).toBe('OWNER_PROTECTED');
    expect(restore.json().error.code).toBe('OWNER_PROTECTED');
    expect(remove.json().error.code).toBe('OWNER_PROTECTED');
  });

  it('ends sessions on archive and on restore, and a repeated state changes and logs nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });
    const ashaClient = await loginAs(app, 'bakers', 'asha');
    const authId = (await personRow(shopId, asha)).authUserId;

    await owner.post(`/staff/${asha}/archive`, { archived: true });
    expect(await sessionsFor(authId)).toBe(0);
    expect((await ashaClient.get('/me')).statusCode).toBe(401);

    const again = await owner.post(`/staff/${asha}/archive`, { archived: true });
    expect(again.statusCode).toBe(200);
    const logged = (await notesOf(shopId)).length;
    expect(logged).toBe(1);

    const restored = await owner.post(`/staff/${asha}/archive`, { archived: false });
    expect(restored.json().archivedAt).toBeNull();
    expect(await sessionsFor(authId)).toBe(0);
    expect((await notesOf(shopId)).length).toBe(2);
  });

  it('keeps log entries after deleting their author, with no actor', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });
    const ashaClient = await loginAs(app, 'bakers', 'asha');
    await ashaClient.post('/me/password', { current: OWNER_PASSWORD, next: NEW_PASSWORD });

    await owner.post(`/staff/${asha}/archive`, { archived: true });
    await owner.del(`/staff/${asha}`);

    const rows = await activity(shopId);
    const own = rows.find((r) => r.notes === 'Changed their own password.');
    expect(own).toBeDefined();
    expect(own?.actor).toBeNull();
    expect(rows.map((r) => r.notes)).toContain('Deleted asha (asha).');
  });
});

describe('races', () => {
  it('makes a manager edit or reset that starts before an Owner grant see the grant, every time', async () => {
    const app = await buildTestApp();
    for (let i = 0; i < 5; i++) {
      const slug = `grant${i}`;
      const { shopId, branchId } = await seedShop(slug);
      const manager = await managerIn(app, slug, shopId, [branchId]);
      const tess = await seedStaff(shopId, { userId: 'tess', perms: ['customers.view'], branchIds: [branchId] });
      const body = i % 2 === 0 ? { password: NEW_PASSWORD } : { name: 'Renamed' };

      const grant = holdShopWrite(shopId, (tx) =>
        tx.update(appUser).set({ perms: ['customers.view', 'salary.view'] }).where(eq(appUser.id, tess)).then(() => undefined),
      );
      await grant.started;
      const pending = manager.patch(`/staff/${tess}`, body);
      try {
        await waitForLockWait();
      } finally {
        await grant.commit();
      }
      const reply = await pending;

      expect(reply.statusCode, slug).toBe(403);
      expect(reply.json().error.code, slug).toBe('STAFF_HAS_MORE_ACCESS');
      const row = await personRow(shopId, tess);
      expect(row.perms, slug).toEqual(['customers.view', 'salary.view']);
      expect(row.name, slug).toBe('tess');
      expect(await loginStatus(app, slug, 'tess', OWNER_PASSWORD), slug).toBe(200);
    }
  }, 30_000);

  it('ends an archive and a reset that run together in one consistent state, every time', async () => {
    const app = await buildTestApp();
    for (let i = 0; i < 5; i++) {
      const slug = `archive${i}`;
      const { shopId, branchId } = await seedShop(slug);
      const owner = await loginAs(app, slug, 'owner');
      const manager = await managerIn(app, slug, shopId, [branchId]);
      const tom = await seedStaff(shopId, { userId: 'tom', perms: ['customers.view'], branchIds: [branchId] });
      await loginAs(app, slug, 'tom');

      const [archive, reset] = await Promise.all([
        owner.post(`/staff/${tom}/archive`, { archived: true }),
        manager.patch(`/staff/${tom}`, { password: NEW_PASSWORD }),
      ]);

      expect(archive.statusCode, slug).toBe(200);
      expect(reset.statusCode, slug).toBe(200);
      const row = await personRow(shopId, tom);
      expect(row.archivedAt, slug).not.toBeNull();
      expect(await sessionsFor(row.authUserId), slug).toBe(0);
      expect(await loginStatus(app, slug, 'tom', OWNER_PASSWORD), slug).toBe(401);
      expect(await loginStatus(app, slug, 'tom', NEW_PASSWORD), slug).toBe(403);
      const notes = await notesOf(shopId);
      expect(notes, slug).toContain('Archived tom.');
      expect(notes, slug).toContain('Reset the password for tom.');
    }
  }, 30_000);
});

// ── Re-check under the lock ─────────────────────────────────────────────────
// Each case commits a change while the request waits on the shop lock. The request must be refused by the state
// after that change, and must change nothing.

type Setup = {
  app: App;
  shopId: string;
  branchId: string;
  ownerId: string;
  ownerAuthId: string;
  managerId: string;
  managerAuthId: string;
  target: string;
  targetAuthId: string;
  manager: Client;
  owner: Client;
};

async function setupShop(app: App, slug: string): Promise<Setup> {
  const seeded = await seedShop(slug);
  const managerId = await seedStaff(seeded.shopId, { userId: 'mgr', perms: MANAGER_PERMS, branchIds: [seeded.branchId] });
  const target = await seedStaff(seeded.shopId, { userId: 'tess', perms: ['customers.view'], branchIds: [seeded.branchId] });
  return {
    app,
    shopId: seeded.shopId,
    branchId: seeded.branchId,
    ownerId: seeded.ownerId,
    ownerAuthId: seeded.authUserId,
    managerId,
    managerAuthId: (await personRow(seeded.shopId, managerId)).authUserId,
    target,
    targetAuthId: (await personRow(seeded.shopId, target)).authUserId,
    manager: await loginAs(app, slug, 'mgr'),
    owner: await loginAs(app, slug, 'owner'),
  };
}

// The state a refused request must leave alone. Held changes touch only the manager or the Owner, never the target.
async function snapshot(c: Setup) {
  const people = await withShop(c.shopId, (tx) => tx.select({ id: appUser.id }).from(appUser));
  const target = await personRow(c.shopId, c.target);
  const [credential] = await authDb.select({ hash: authAccount.password }).from(authAccount).where(eq(authAccount.userId, c.targetAuthId));
  return {
    people: people.length,
    authUsers: (await authDb.select().from(authUser)).length,
    logs: (await activity(c.shopId)).length,
    target: { name: target.name, perms: target.perms, archivedAt: target.archivedAt, mustChangePassword: target.mustChangePassword },
    credential: credential?.hash,
  };
}

type Change = { name: string; platform?: boolean; apply: (tx: Tx, c: Setup) => Promise<void> };
type Send = { name: string; kind: 'create' | 'write'; send: (c: Setup) => Promise<Reply> };

const NEWBIE = { userId: 'newbie', name: 'Newbie', password: NEW_PASSWORD, permissions: ROLE_PRESETS.Cashier };
const setSuspended = { name: 'the shop is suspended', platform: true, apply: async (tx: Tx, c: Setup) => {
  await tx.update(shop).set({ status: 'suspended' }).where(eq(shop.id, c.shopId));
} };
const mustChange = (who: 'manager' | 'owner'): Change => ({
  name: `the ${who} has just had a password reset`,
  apply: async (tx, c) => {
    const id = who === 'manager' ? c.managerId : c.ownerId;
    const authId = who === 'manager' ? c.managerAuthId : c.ownerAuthId;
    await setPassword(tx, authId, await hashPassword('reset-by-platform-1', null));
    await tx.update(appUser).set({ mustChangePassword: true }).where(eq(appUser.id, id));
  },
});

const MANAGER_CHANGES: { change: Change; create: ErrorCode; write: ErrorCode }[] = [
  {
    change: { name: 'the manager loses staff.manage', apply: (tx, c) => tx.update(appUser).set({ perms: ROLE_PRESETS.Manager }).where(eq(appUser.id, c.managerId)).then(() => undefined) },
    create: 'FORBIDDEN',
    write: 'FORBIDDEN',
  },
  {
    change: { name: "the manager's branch is archived", apply: (tx, c) => tx.update(branch).set({ archivedAt: new Date() }).where(eq(branch.id, c.branchId)).then(() => undefined) },
    create: 'BRANCH_NOT_ALLOWED',
    write: 'NOT_FOUND',
  },
  {
    change: { name: 'the manager is unassigned from the branch', apply: (tx, c) => tx.delete(userBranch).where(and(eq(userBranch.userId, c.managerId), eq(userBranch.branchId, c.branchId))).then(() => undefined) },
    create: 'BRANCH_NOT_ALLOWED',
    write: 'NOT_FOUND',
  },
  {
    change: { name: 'the manager is archived', apply: (tx, c) => tx.update(appUser).set({ archivedAt: new Date(), archivedBy: c.ownerId }).where(eq(appUser.id, c.managerId)).then(() => undefined) },
    create: 'USER_ARCHIVED',
    write: 'USER_ARCHIVED',
  },
  { change: mustChange('manager'), create: 'PASSWORD_CHANGE_REQUIRED', write: 'PASSWORD_CHANGE_REQUIRED' },
  { change: setSuspended, create: 'SHOP_SUSPENDED', write: 'SHOP_SUSPENDED' },
];

const MANAGER_SENDS: Send[] = [
  { name: 'adds a cashier', kind: 'create', send: (c) => c.manager.post('/staff', { ...NEWBIE, branchIds: [c.branchId] }) },
  { name: 'resets a password', kind: 'write', send: (c) => c.manager.patch(`/staff/${c.target}`, { password: NEW_PASSWORD }) },
  { name: 'renames a person', kind: 'write', send: (c) => c.manager.patch(`/staff/${c.target}`, { name: 'Renamed' }) },
];

const OWNER_CHANGES: { change: Change; code: ErrorCode }[] = [
  { change: mustChange('owner'), code: 'PASSWORD_CHANGE_REQUIRED' },
  { change: setSuspended, code: 'SHOP_SUSPENDED' },
];

const OWNER_SENDS: Send[] = [
  { name: 'adds a person', kind: 'create', send: (c) => c.owner.post('/staff', { ...NEWBIE, branchIds: [c.branchId] }) },
  { name: 'resets a password', kind: 'write', send: (c) => c.owner.patch(`/staff/${c.target}`, { password: NEW_PASSWORD }) },
  { name: 'archives a person', kind: 'write', send: (c) => c.owner.post(`/staff/${c.target}/archive`, { archived: true }) },
  { name: 'deletes a person', kind: 'write', send: (c) => c.owner.del(`/staff/${c.target}`) },
];

async function refusedWhileWaiting(app: App, slug: string, change: Change, send: Send, expected: ErrorCode): Promise<void> {
  const c = await setupShop(app, slug);
  const before = await snapshot(c);
  const hold = holdShopWrite(c.shopId, (tx) => change.apply(tx, c), change.platform);
  await hold.started;
  const pending = send.send(c);
  try {
    await waitForLockWait();
  } finally {
    await hold.commit();
  }
  const reply = await pending;
  const label = `${change.name} / ${send.name}`;

  expect(reply.statusCode, label).toBeGreaterThanOrEqual(400);
  expect(reply.statusCode, label).toBeLessThan(500);
  expect(reply.json().error.code, label).toBe(expected);
  expect(await snapshot(c), label).toEqual(before);
}

describe('a request that waits behind a change is judged by the state after it', () => {
  let slug = 0;
  for (const { change, create, write } of MANAGER_CHANGES) {
    for (const send of MANAGER_SENDS) {
      it(`refuses a manager who ${send.name} after ${change.name}`, async () => {
        const app = await buildTestApp();
        await refusedWhileWaiting(app, `recheck${slug++}`, change, send, send.kind === 'create' ? create : write);
      }, 60_000);
    }
  }
  for (const { change, code } of OWNER_CHANGES) {
    for (const send of OWNER_SENDS) {
      it(`refuses the Owner who ${send.name} after ${change.name}`, async () => {
        const app = await buildTestApp();
        await refusedWhileWaiting(app, `recheck${slug++}`, change, send, code);
      }, 60_000);
    }
  }
});

describe('branch and assignment checks through PATCH', () => {
  it('answers a manager editing someone with an archived branch they do not share with NOT_FOUND', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const archivedB = await addBranch(shopId, 'Old B', 'OB', true);
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const mixed = await seedStaff(shopId, { userId: 'mix', branchIds: [branchId, archivedB] });

    const res = await manager.patch(`/staff/${mixed}`, { name: 'Changed' });

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect((await personRow(shopId, mixed)).name).toBe('mix');
  });

  it("refuses another shop's branch in PATCH with BRANCH_NOT_ALLOWED, for the Owner and for a manager", async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const cafe = await seedShop('cafe');
    const manager = await managerIn(app, 'bakers', shopId, [branchId]);
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });

    const byOwner = await owner.patch(`/staff/${asha}`, { branchIds: [cafe.branchId] });
    const byManager = await manager.patch(`/staff/${asha}`, { branchIds: [cafe.branchId] });

    expect(byOwner.statusCode).toBe(403);
    expect(byOwner.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    expect(byManager.statusCode).toBe(403);
    expect(byManager.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    expect(await branchIdsOf(shopId, asha)).toEqual([branchId]);
  });

  it('lists branchIds in branch creation order, whatever order they were assigned in', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const second = await addBranch(shopId, 'Second', 'SC');
    const owner = await loginAs(app, 'bakers', 'owner');
    await seedStaff(shopId, { userId: 'asha', branchIds: [second, branchId] });

    const row = (await owner.get('/staff')).json().find((r: { userId: string }) => r.userId === 'asha');

    expect(row.branchIds).toEqual([branchId, second]);
  });
});

describe('expected lists: a save is refused when the permissions or branches changed since it was read', () => {
  const PERMS: PermissionKey[] = ['customers.view', 'salary.view'];

  async function setup(slug: string) {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop(slug);
    const annex = await addBranch(shopId, 'Annex', 'AN');
    const owner = await loginAs(app, slug, 'owner');
    const tess = await seedStaff(shopId, { userId: 'tess', perms: PERMS, branchIds: [branchId, annex] });
    return { app, shopId, branchId, annex, owner, tess };
  }

  it('saves when the expected lists match the stored ones, in any order', async () => {
    const { shopId, branchId, annex, owner, tess } = await setup('expect-match');

    const res = await owner.patch(`/staff/${tess}`, {
      permissions: ['stock.view', 'customers.view', 'salary.view'],
      expectedPermissions: ['salary.view', 'customers.view'],
      branchIds: [branchId, annex],
      expectedBranchIds: [annex, branchId],
    });

    expect(res.statusCode).toBe(200);
    expect((await personRow(shopId, tess)).perms.sort()).toEqual(['customers.view', 'salary.view', 'stock.view']);
  });

  it('refuses a permission list that changed, and writes nothing', async () => {
    const { shopId, branchId, annex, owner, tess } = await setup('expect-perms');
    const before = (await notesOf(shopId)).length;

    const res = await owner.patch(`/staff/${tess}`, {
      permissions: ['stock.view'],
      expectedPermissions: ['customers.view'],
      branchIds: [branchId, annex],
      expectedBranchIds: [branchId, annex],
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('STAFF_CHANGED');
    expect((await personRow(shopId, tess)).perms.sort()).toEqual([...PERMS].sort());
    expect((await notesOf(shopId)).length).toBe(before);
  });

  it('refuses a branch list that changed, and writes nothing', async () => {
    const { shopId, branchId, annex, owner, tess } = await setup('expect-branches');
    const before = (await notesOf(shopId)).length;

    const res = await owner.patch(`/staff/${tess}`, {
      branchIds: [branchId],
      expectedBranchIds: [branchId],
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('STAFF_CHANGED');
    expect(await branchIdsOf(shopId, tess)).toEqual([branchId, annex].sort());
    expect((await notesOf(shopId)).length).toBe(before);
  });

  it('refuses a mismatch sent with a name change, and changes neither', async () => {
    const { shopId, branchId, annex, owner, tess } = await setup('expect-name');
    const before = (await notesOf(shopId)).length;

    const res = await owner.patch(`/staff/${tess}`, {
      name: 'Renamed',
      permissions: ['stock.view'],
      expectedPermissions: ['customers.view'],
      branchIds: [branchId, annex],
      expectedBranchIds: [branchId, annex],
    });

    expect(res.statusCode).toBe(409);
    const row = await personRow(shopId, tess);
    expect(row.name).toBe('tess');
    expect(row.perms.sort()).toEqual([...PERMS].sort());
    expect((await notesOf(shopId)).length).toBe(before);
  });

  it('refuses an expected list sent without the list it guards', async () => {
    const { branchId, owner, tess } = await setup('expect-alone');

    const alone = await owner.patch(`/staff/${tess}`, { expectedPermissions: PERMS });
    const mismatched = await owner.patch(`/staff/${tess}`, { name: 'Renamed', expectedBranchIds: [branchId] });

    expect(alone.statusCode).toBe(400);
    expect(alone.json().error.code).toBe('VALIDATION');
    expect(mismatched.statusCode).toBe(400);
    expect(mismatched.json().error.code).toBe('VALIDATION');
  });

  it("answers another shop's person, and a person a manager cannot see, with NOT_FOUND even when expected lists are sent", async () => {
    const { app, shopId, branchId, annex, tess } = await setup('expect-hidden');
    const cafe = await seedShop('expect-cafe');
    const cafeStaff = await seedStaff(cafe.shopId, { userId: 'cafeone', perms: ['customers.view'], branchIds: [cafe.branchId] });
    const body = { permissions: ['stock.view'], expectedPermissions: ['stock.in'], branchIds: [branchId], expectedBranchIds: [branchId] };
    const owner = await loginAs(app, 'expect-hidden', 'owner');
    const foreign = await owner.patch(`/staff/${cafeStaff}`, body);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('NOT_FOUND');

    const manager = await managerIn(app, 'expect-hidden', shopId, [annex], 'lonely');
    const res = await manager.patch(`/staff/${tess}`, { ...body, branchIds: [annex], expectedBranchIds: [annex] });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('lets exactly one of two simultaneous edits with the same expected list succeed', async () => {
    const { shopId, owner, tess } = await setup('expect-race');

    const [first, second] = await Promise.all([
      owner.patch(`/staff/${tess}`, { permissions: ['stock.view'], expectedPermissions: PERMS }),
      owner.patch(`/staff/${tess}`, { permissions: ['stock.in'], expectedPermissions: PERMS }),
    ]);

    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = first.statusCode === 200 ? 'stock.view' : 'stock.in';
    expect((await personRow(shopId, tess)).perms).toEqual([winner]);
  });
});

// Holds all three global hash slots until release() is called.
function holdAllSlots(): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { release, done: Promise.all([0, 1, 2].map(() => withHashSlot(() => gate))) };
}

describe('staff hashing while every hash slot is busy', () => {
  it('answers a new login and a reset with 503 BUSY, and changes nothing', async () => {
    const app = await buildTestApp();
    const { shopId, branchId } = await seedShop('bakers');
    const owner = await loginAs(app, 'bakers', 'owner');
    const asha = await seedStaff(shopId, { userId: 'asha', branchIds: [branchId] });
    const held = holdAllSlots();
    try {
      const created = await owner.post('/staff', { ...NEWBIE, branchIds: [branchId] });
      expect(created.statusCode).toBe(503);
      expect(created.json().error.code).toBe('BUSY');
      const reset = await owner.patch(`/staff/${asha}`, { password: NEW_PASSWORD });
      expect(reset.statusCode).toBe(503);
      expect(reset.json().error.code).toBe('BUSY');
    } finally {
      held.release();
      await held.done;
    }
    expect(await loginStatus(app, 'bakers', 'newbie', NEW_PASSWORD)).toBe(401);
    expect(await loginStatus(app, 'bakers', 'asha', OWNER_PASSWORD)).toBe(200);
  }, 60_000);
});

describe("a shop's own hash gate", () => {
  it("answers 503 BUSY on A's create, reset and own password change while only A's gate is held, and B's reset answers 200", async () => {
    const app = await buildTestApp();
    const a = await seedShop('gate-a');
    const b = await seedShop('gate-b');
    const ownerA = await loginAs(app, 'gate-a', 'owner');
    const ownerB = await loginAs(app, 'gate-b', 'owner');
    const ashaA = await seedStaff(a.shopId, { userId: 'asha', branchIds: [a.branchId] });
    const bertB = await seedStaff(b.shopId, { userId: 'bert', branchIds: [b.branchId] });

    // Only shop A's gate is held. The three global slots stay free, so a call that skips the gate gets a slot at once.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = withShopHashSlot(a.shopId, () => gate);
    try {
      const created = await ownerA.post('/staff', { ...NEWBIE, branchIds: [a.branchId] });
      expect(created.statusCode).toBe(503);
      expect(created.json().error.code).toBe('BUSY');

      const reset = await ownerA.patch(`/staff/${ashaA}`, { password: NEW_PASSWORD });
      expect(reset.statusCode).toBe(503);
      expect(reset.json().error.code).toBe('BUSY');

      // A wrong current password: BUSY here can only come from the check at the gate, not from a later hash.
      const own = await ownerA.post('/me/password', { current: 'wrong-password-9', next: NEW_PASSWORD });
      expect(own.statusCode).toBe(503);
      expect(own.json().error.code).toBe('BUSY');

      const other = await ownerB.patch(`/staff/${bertB}`, { password: NEW_PASSWORD });
      expect(other.statusCode).toBe(200);
    } finally {
      release();
      await held;
    }

    // Nothing changed for A, and A's session still works.
    expect((await ownerA.get('/me')).statusCode).toBe(200);
    expect(await loginStatus(app, 'gate-a', 'owner', OWNER_PASSWORD)).toBe(200);
    expect(await loginStatus(app, 'gate-a', 'asha', OWNER_PASSWORD)).toBe(200);
    expect(await loginStatus(app, 'gate-a', 'newbie', NEW_PASSWORD)).toBe(401);
    expect(await loginStatus(app, 'gate-b', 'bert', NEW_PASSWORD)).toBe(200);
  }, 60_000);
});

