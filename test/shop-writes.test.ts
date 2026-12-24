import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { ROW_LOCK } from '../src/auth/credentials.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { shop } from '../src/db/schema.ts';
import { ERROR_STATUS, type ErrorCode } from '../src/shared/errors.ts';
import {
  asSuperuser,
  loginAs,
  loginPlatformAs,
  resetDb,
  seedPlatformAdmin,
  seedShop,
  seedStaff,
  sleep,
  type Client,
  type Reply,
} from './helpers.ts';

// Shop and branch writes re-read the person, the shop, the permission and the branch after they take the shop lock.
// Each case queues a change behind a held shop lock, then queues a write, then releases the lock. The change must
// commit first, and the write must be refused with nothing changed.

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);

afterAll(async () => {
  await closeDb();
});

beforeEach(resetDb);

// Holds the shop row lock, the same lock every shop write takes first, until `release` is called.
function holdShop(shopId: string) {
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const done = withShop(shopId, async (tx) => {
    await tx.select({ id: shop.id }).from(shop).where(eq(shop.id, shopId)).for(ROW_LOCK);
    ready();
    await gate;
  });
  return { started, release, done };
}

// Fails unless the given number of queries is waiting on a lock, so a passing test cannot be a request that was just slow.
// The superuser's view: the platform role cannot see the waits of the shop role's sessions, and the reverse.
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

type Ctx = {
  app: App;
  shopId: string;
  branchId: string;
  managerId: string;
  owner: Client;
  manager: Client;
  admin: Client;
};

async function setup(app: App, slug: string): Promise<Ctx> {
  const seeded = await seedShop(slug);
  const managerId = await seedStaff(seeded.shopId, {
    userId: 'mgr',
    perms: ['store.settings', 'store.status'],
    branchIds: [seeded.branchId],
  });
  const adminEmail = `admin-${slug}@example.com`;
  await seedPlatformAdmin(adminEmail);
  return {
    app,
    shopId: seeded.shopId,
    branchId: seeded.branchId,
    managerId,
    owner: await loginAs(app, slug, 'owner'),
    manager: await loginAs(app, slug, 'mgr'),
    admin: await loginPlatformAs(app, adminEmail),
  };
}

// What the write could change, and the shop's activity for shop and branch writes. The changes under test touch
// status, staff and their logs, so this state is the same before and after a correct refusal.
async function snapshot(c: Ctx) {
  const [s] = await asSuperuser('select name, logo_version from shop where id = $1', [c.shopId]);
  const [b] = await asSuperuser('select name, is_open, archived_at from branch where id = $1', [c.branchId]);
  const [{ n }] = await asSuperuser(
    "select count(*)::int as n from activity_log where shop_id = $1 and type in ('shop', 'branch')",
    [c.shopId],
  );
  return { shop: s, branch: { ...b, archived_at: b.archived_at === null }, logs: n };
}

type Change = { name: string; send: (c: Ctx) => Promise<Reply>; ok: number };
type Write = { name: string; send: (c: Ctx) => Promise<Reply>; branch?: boolean };

const CHANGES: Record<'archive' | 'suspend' | 'permissions' | 'branch', Change> = {
  archive: {
    name: 'the manager is archived',
    send: (c) => c.owner.post(`/staff/${c.managerId}/archive`, { archived: true }),
    ok: 200,
  },
  suspend: {
    name: 'the shop is suspended',
    send: (c) => c.admin.patch(`/platform/shops/${c.shopId}`, { status: 'suspended' }),
    ok: 204,
  },
  permissions: {
    name: 'the manager loses store.settings and store.status',
    send: (c) => c.owner.patch(`/staff/${c.managerId}`, { permissions: [] }),
    ok: 200,
  },
  branch: {
    name: 'the manager is unassigned from the branch',
    send: (c) => c.owner.patch(`/staff/${c.managerId}`, { branchIds: [] }),
    ok: 200,
  },
};

const MANAGER_WRITES: Write[] = [
  { name: 'renames the shop', send: (c) => c.manager.patch('/shop', { name: 'Renamed' }) },
  { name: 'uploads a logo', send: (c) => c.manager.put('/shop/logo', PNG, { 'content-type': 'image/png' }) },
  { name: 'removes the logo', send: (c) => c.manager.del('/shop/logo') },
  { name: 'renames the branch', send: (c) => c.manager.patch(`/branches/${c.branchId}`, { name: 'Renamed branch' }), branch: true },
  {
    name: 'closes the branch',
    send: (c) => c.manager.post('/branch/status', { isOpen: false }, { 'x-branch-id': c.branchId }),
    branch: true,
  },
];

// The write's refusal once the change has committed. A removed branch refuses branch writes only: a shop write
// needs no branch, so it is not part of that case.
function expectedFor(change: keyof typeof CHANGES, write: Write): ErrorCode {
  if (change === 'archive') return 'USER_ARCHIVED';
  if (change === 'suspend') return 'SHOP_SUSPENDED';
  if (change === 'permissions') return 'FORBIDDEN';
  return write.name === 'renames the branch' ? 'NOT_FOUND' : 'BRANCH_NOT_ALLOWED';
}

async function queueBehindLock(c: Ctx, change: Change, write: Write, expected: ErrorCode, label: string) {
  const before = await snapshot(c);
  const hold = holdShop(c.shopId);
  await hold.started;
  const pendingChange = change.send(c);
  let pendingWrite: Promise<Reply> | undefined;
  try {
    await waitForLockWait(1);
    pendingWrite = write.send(c);
    await waitForLockWait(2);
  } finally {
    hold.release();
  }
  await hold.done;
  const changed = await pendingChange;
  const refused = await pendingWrite!;

  expect(changed.statusCode, `${label}: the change commits first`).toBe(change.ok);
  expect(refused.statusCode, label).toBe(ERROR_STATUS[expected]);
  expect(refused.json().error.code, label).toBe(expected);
  expect(await snapshot(c), `${label}: nothing changed`).toEqual(before);
}

describe('a shop or branch write queued behind a change is judged by the state after it', () => {
  let n = 0;
  for (const key of ['archive', 'suspend', 'permissions'] as const) {
    for (const write of MANAGER_WRITES) {
      it(`refuses a manager who ${write.name} after ${CHANGES[key].name}`, async () => {
        const c = await setup(await buildApp(), `writes${n++}`);
        await queueBehindLock(c, CHANGES[key], write, expectedFor(key, write), `${key} / ${write.name}`);
        await c.app.close();
      }, 60_000);
    }
  }

  for (const write of MANAGER_WRITES.filter((w) => w.branch)) {
    it(`refuses a manager who ${write.name} after ${CHANGES.branch.name}`, async () => {
      const c = await setup(await buildApp(), `writes${n++}`);
      await queueBehindLock(c, CHANGES.branch, write, expectedFor('branch', write), `branch / ${write.name}`);
      await c.app.close();
    }, 60_000);
  }

  // The Owner is never archived or limited, so the suspension is the change that reaches the Owner's writes.
  const OWNER_WRITES: Write[] = [
    { name: 'renames the shop', send: (c) => c.owner.patch('/shop', { name: 'Renamed' }) },
    { name: 'adds a branch', send: (c) => c.owner.post('/branches', { name: 'Second', code: 'SC', address: '', phone: '' }) },
    { name: 'archives the branch', send: (c) => c.owner.post(`/branches/${c.branchId}/archive`, { archived: true }) },
  ];
  for (const write of OWNER_WRITES) {
    it(`refuses the Owner who ${write.name} after ${CHANGES.suspend.name}`, async () => {
      const c = await setup(await buildApp(), `writes${n++}`);
      await queueBehindLock(c, CHANGES.suspend, write, 'SHOP_SUSPENDED', `suspend / owner ${write.name}`);
      await c.app.close();
    }, 60_000);
  }
});
