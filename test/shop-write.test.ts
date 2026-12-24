import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { adminWrite, branchWrite, shopWrite } from '../src/auth/shop-write.ts';
import { closeDb } from '../src/db/client.ts';
import { ERROR_STATUS, type ErrorCode } from '../src/shared/errors.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, sleep, type Client, type Reply } from './helpers.ts';

// Test-only routes, one per helper, registered on a fresh app. Each route can first apply a change named in its URL,
// so the change lands after the guard has read the person and the shop: the state the write must re-read.

afterAll(async () => {
  await closeDb();
});

beforeEach(resetDb);

type Ids = { shopId: string; branchId: string; managerId: string };

const CHANGES: Record<string, (ids: Ids) => Promise<unknown>> = {
  none: async () => undefined,
  suspended: ({ shopId }) => asSuperuser("update shop set status = 'suspended' where id = $1", [shopId]),
  archived: ({ managerId }) => asSuperuser('update app_user set archived_at = now() where id = $1', [managerId]),
  permission: ({ managerId }) => asSuperuser("update app_user set perms = '{}' where id = $1", [managerId]),
  password: ({ managerId }) => asSuperuser('update app_user set must_change_password = true where id = $1', [managerId]),
  'branch-archived': ({ branchId }) => asSuperuser('update branch set archived_at = now() where id = $1', [branchId]),
  'branch-unassigned': ({ managerId, branchId }) =>
    asSuperuser('delete from user_branch where user_id = $1 and branch_id = $2', [managerId, branchId]),
  'branch-closed': ({ branchId }) => asSuperuser('update branch set is_open = false where id = $1', [branchId]),
};

// Registered after buildApp, as the isolation suite does, so these routes are added to the same app.
function testRoutes(app: App, ids: Ids): void {
  const apply = async (params: unknown) => CHANGES[(params as { change: string }).change](ids);

  app.post('/test/shop/:change', { config: { access: 'shop' } }, async (req) => {
    await apply(req.params);
    return shopWrite(req, 'store.settings', async (_tx, actor) => ({ role: actor.role }));
  });

  app.post('/test/admin/:change', { config: { access: 'shop' } }, async (req) => {
    await apply(req.params);
    return adminWrite(req, 'store.settings', async (_tx, actor) => ({ role: actor.role }));
  });

  app.post('/test/branch/:change', { config: { access: 'shop', branch: true } }, async (req) => {
    await apply(req.params);
    return branchWrite(req, 'store.status', async (_tx, actor, branchId) => ({ role: actor.role, branchId }));
  });

  // Declares branch: true and never reads req.branchId: the guard alone must refuse a bad header.
  app.get('/test/branch-unread', { config: { access: 'shop', branch: true } }, async () => ({ ok: true }));

  // Reads req.branchId on a route that did not declare branch: true.
  app.get('/test/plain', { config: { access: 'shop' } }, async (req) => {
    try {
      void req.branchId;
      return { read: 'ok' };
    } catch {
      return { read: 'threw' };
    }
  });
}

// Holds the shop row lock from a connection outside the app's pools, so no shop share is taken.
async function holdShopRow(shopId: string): Promise<() => Promise<void>> {
  const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
  url.username = 'postgres';
  url.password = 'postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  await client.query('begin');
  await client.query('select id from shop where id = $1 for update', [shopId]);
  return async () => {
    await client.query('commit');
    await client.end();
  };
}

// Fails unless a query is waiting on a lock, so a passing wait test cannot be a request that was just slow.
async function waitForLockWait(count: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [row] = await asSuperuser(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if ((row.n as number) >= count) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${count} requests waited on the lock`);
}

async function setup(slug: string): Promise<{ app: App; ids: Ids; manager: Client; owner: Client; helper: Client }> {
  const app = await buildApp();
  const seeded = await seedShop(slug);
  const managerId = await seedStaff(seeded.shopId, {
    userId: 'mgr',
    perms: ['store.settings', 'store.status'],
    branchIds: [seeded.branchId],
  });
  await seedStaff(seeded.shopId, { userId: 'helper', branchIds: [seeded.branchId] });
  const ids = { shopId: seeded.shopId, branchId: seeded.branchId, managerId };
  testRoutes(app, ids);
  return {
    app,
    ids,
    manager: await loginAs(app, slug, 'mgr'),
    owner: await loginAs(app, slug, 'owner'),
    helper: await loginAs(app, slug, 'helper'),
  };
}

const BRANCH_HEADER = (id: string) => ({ 'x-branch-id': id });

describe('shopWrite and adminWrite take the shop row lock differently', () => {
  it('shopWrite does not wait for the shop row lock', async () => {
    const { app, ids, manager } = await setup('lock-free');
    const release = await holdShopRow(ids.shopId);
    let reply: Reply;
    try {
      reply = await manager.post('/test/shop/none', {});
    } finally {
      await release();
    }
    expect(reply.statusCode).toBe(200);
    await app.close();
  }, 30_000);

  it('adminWrite waits for the shop row lock', async () => {
    const { app, ids, manager } = await setup('lock-wait');
    const release = await holdShopRow(ids.shopId);
    const pending = manager.post('/test/admin/none', {});
    try {
      await waitForLockWait(1);
    } finally {
      await release();
    }
    expect((await pending).statusCode).toBe(200);
    await app.close();
  }, 30_000);
});

// Each change lands after the guard and before the write's own re-read. The write must refuse with what the change made true.
const AFTER_GUARD: [change: string, code: ErrorCode][] = [
  ['suspended', 'SHOP_SUSPENDED'],
  ['archived', 'USER_ARCHIVED'],
  ['permission', 'FORBIDDEN'],
  ['password', 'PASSWORD_CHANGE_REQUIRED'],
];

describe('the write re-reads the shop, person and permission after the guard ran', () => {
  for (const [change, code] of AFTER_GUARD) {
    it(`shopWrite refuses with ${code} when the ${change} change lands after the guard`, async () => {
      const { app, manager } = await setup(`after-shop-${change}`);
      const reply = await manager.post(`/test/shop/${change}`, {});
      expect(reply.statusCode).toBe(ERROR_STATUS[code]);
      expect(reply.json().error.code).toBe(code);
      await app.close();
    });

    it(`adminWrite refuses with ${code} when the ${change} change lands after the guard`, async () => {
      const { app, manager } = await setup(`after-admin-${change}`);
      const reply = await manager.post(`/test/admin/${change}`, {});
      expect(reply.statusCode).toBe(ERROR_STATUS[code]);
      expect(reply.json().error.code).toBe(code);
      await app.close();
    });
  }
});

describe('branchWrite checks the branch after the guard ran', () => {
  for (const change of ['branch-archived', 'branch-unassigned']) {
    it(`answers BRANCH_NOT_ALLOWED when the ${change} change lands after the guard`, async () => {
      const { app, ids, manager } = await setup(`branch-${change}`);
      const reply = await manager.post(`/test/branch/${change}`, {}, BRANCH_HEADER(ids.branchId));
      expect(reply.statusCode).toBe(ERROR_STATUS.BRANCH_NOT_ALLOWED);
      expect(reply.json().error.code).toBe('BRANCH_NOT_ALLOWED');
      await app.close();
    });
  }

  it('refuses staff on a closed branch with BRANCH_CLOSED and lets the Owner write to it', async () => {
    const { app, ids, manager, owner } = await setup('closed');
    const refused = await manager.post('/test/branch/branch-closed', {}, BRANCH_HEADER(ids.branchId));
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toEqual({
      code: 'BRANCH_CLOSED',
      message: 'This branch is closed. Open it to change its stock.',
    });
    const allowed = await owner.post('/test/branch/none', {}, BRANCH_HEADER(ids.branchId));
    expect(allowed.statusCode).toBe(200);
    await app.close();
  });

  // The guard checks the header before the handler, so a bad header wins over a missing permission.
  it('answers BRANCH_NOT_ALLOWED, before FORBIDDEN, to an actor who lacks the permission and sends a bad header', async () => {
    const { app, helper } = await setup('permission-first');
    const reply = await helper.post('/test/branch/none', {}, BRANCH_HEADER('not-a-branch'));
    expect(reply.statusCode).toBe(403);
    expect(reply.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    await app.close();
  });

  it('refuses a branch route in the guard when the handler never reads the branch', async () => {
    const { app, ids, manager } = await setup('unread');
    const other = await seedShop('unread-other');
    const [{ id: archived }] = await asSuperuser(
      "insert into branch (shop_id, name, code, archived_at) values ($1, 'Old', 'OL', now()) returning id",
      [ids.shopId],
    );
    const [{ id: unassigned }] = await asSuperuser(
      "insert into branch (shop_id, name, code) values ($1, 'Spare', 'SP') returning id",
      [ids.shopId],
    );
    const cases: [string, Record<string, string>][] = [
      ['no header', {}],
      ['a malformed id', BRANCH_HEADER('not-a-uuid')],
      ["another shop's branch", BRANCH_HEADER(other.branchId)],
      ['an archived branch', BRANCH_HEADER(archived)],
      ['an unassigned branch', BRANCH_HEADER(unassigned)],
    ];
    for (const [label, headers] of cases) {
      const reply = await manager.get('/test/branch-unread', headers);
      expect(reply.statusCode, label).toBe(403);
      expect(reply.json().error.code, label).toBe('BRANCH_NOT_ALLOWED');
    }
    const allowed = await manager.get('/test/branch-unread', BRANCH_HEADER(ids.branchId));
    expect(allowed.statusCode).toBe(200);
    await app.close();
  });
});

describe('req.branchId', () => {
  it('throws on a route without branch: true', async () => {
    const { app, manager } = await setup('plain-route');
    const reply = await manager.get('/test/plain');
    expect(reply.json()).toEqual({ read: 'threw' });
    await app.close();
  });
});
