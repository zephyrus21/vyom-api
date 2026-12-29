import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { z } from 'zod';
import { buildApp, type App } from '../src/app.ts';
import { auth } from '../src/auth/better-auth.ts';
import { deleteLogin, hashPassword, setPassword, withHashSlot } from '../src/auth/credentials.ts';
import { requireOwner, requirePermission } from '../src/auth/guard.ts';
import { config } from '../src/config.ts';
import { authDb, closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { appUser, authSession, branch, shop } from '../src/db/schema.ts';
import { loadMe } from '../src/routes/me.ts';
import { ERROR_MESSAGES } from '../src/shared/errors.ts';
import { ALL_PERMISSIONS } from '../src/shared/permissions.ts';
import {
  OWNER_PASSWORD,
  loginAs,
  loginPlatformAs,
  openReset,
  resetDb,
  seedPlatformAdmin,
  seedShop,
  seedStaff,
  sessionsFor,
  sleep,
} from './helpers.ts';

// Lets one test make loadMe fail after a correct password. Every other call runs the real function.
vi.mock('../src/routes/me.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/routes/me.ts')>();
  return { ...actual, loadMe: vi.fn(actual.loadMe) };
});

const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET_HEADER = { 'x-proxy-secret': config.PROXY_SECRET };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const built: App[] = [];
let logs: string[] = [];

function logSink() {
  logs = [];
  return new Writable({
    write(chunk, _encoding, callback) {
      logs.push(chunk.toString());
      callback();
    },
  });
}

function logRecords(): Record<string, any>[] {
  return logs.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Each test builds its own app, so the in-memory rate limits start empty.
// The test-only routes are added after buildApp, as later tasks will add real ones.
async function appWithRoutes(): Promise<App> {
  const app = await buildApp({ logStream: logSink() });
  built.push(app);

  app.get('/test/shop', { config: { access: 'shop' } }, async (req) => ({
    shopId: req.shop.shopId,
    user: req.shop.user,
  }));
  app.post('/test/body', {
    config: { access: 'shop' },
    schema: { body: z.object({ name: z.string() }) },
  }, async () => ({ ok: true }));
  app.get('/test/perm', { config: { access: 'shop' } }, async (req) => {
    requirePermission(req, 'stock.view');
    return { ok: true };
  });
  app.get('/test/owner', { config: { access: 'shop' } }, async (req) => {
    requireOwner(req);
    return { ok: true };
  });
  app.get('/test/branch', { config: { access: 'shop', branch: true } }, async (req) => ({ branchId: req.branchId }));
  app.get('/test/allowed', { config: { access: 'shop', allowDuringPasswordChange: true } }, async () => ({ ok: true }));
  app.get('/test/platform', { config: { access: 'platform' } }, async (req) => ({
    adminId: req.platform.adminId,
    name: req.platform.name,
  }));

  return app;
}

beforeEach(resetDb);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(built.splice(0).map((app) => app.close()));
});

afterAll(closeDb);

// Everything in a login reply except the per-request id.
const withoutRequestId = (body: Record<string, unknown>) => {
  const { requestId: _ignored, ...rest } = body;
  return rest;
};

async function setShopStatus(shopId: string, status: 'active' | 'suspended'): Promise<void> {
  await withPlatform((tx) => tx.update(shop).set({ status }).where(eq(shop.id, shopId)));
}

async function archiveUser(shopId: string, userId: string): Promise<void> {
  await withShop(shopId, (tx) =>
    tx.update(appUser).set({ archivedAt: new Date() }).where(eq(appUser.userId, userId)),
  );
}

async function sessionRowCount(): Promise<number> {
  return (await authDb.select().from(authSession)).length;
}

function loginBody(slug: string, userId: string, password: string) {
  return { slug, userId, password };
}

describe('login', () => {
  it('logs in and returns the shop, user and branches', async () => {
    const { shopId, branchId } = await seedShop('bakers');
    const app = await appWithRoutes();

    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      user: {
        id: expect.stringMatching(UUID),
        userId: 'owner',
        name: 'Owner',
        role: 'Owner',
        permissions: ALL_PERMISSIONS,
        mustChangePassword: false,
      },
      shop: {
        id: shopId,
        slug: 'bakers',
        name: 'bakers',
        tagline: '',
        currency: '₹',
        timezone: 'Asia/Kolkata',
        theme: { primary: '#7c4a1e', background: '#ffffff' },
        logoUrl: null,
      },
      branches: [{ id: branchId, name: 'Main', code: 'MN', isOpen: true }],
      ownPay: false,
      linked: false,
      dashboard: null,
    });
    expect(res.json()).not.toHaveProperty('password');
  });

  it('sets one HttpOnly, SameSite=Lax, Path=/ session cookie', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();

    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
    });

    const cookies = res.headers['set-cookie'] as string[];
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^better-auth\.session_token=/);
    expect(cookies[0]).toMatch(/HttpOnly/i);
    expect(cookies[0]).toMatch(/SameSite=Lax/i);
    expect(cookies[0]).toMatch(/Path=\//);
    expect(cookies[0]).not.toMatch(/Secure/i);
  });

  it('accepts " Asha " for asha', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await appWithRoutes();

    const res = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: SECRET_HEADER,
      payload: loginBody('bakers', ' Asha ', OWNER_PASSWORD),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().user.userId).toBe('asha');
  });

  it('gives the same body for a wrong ID, a wrong password and a malformed ID', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    const attempts = [
      loginBody('bakers', 'ghost', OWNER_PASSWORD),
      loginBody('bakers', 'owner', 'wrong-password-9'),
      loginBody('bakers', 'not a valid id!', OWNER_PASSWORD),
    ];

    const replies = [];
    for (const payload of attempts) {
      replies.push(await app.inject({ method: 'POST', url: '/auth/login', headers: SECRET_HEADER, payload }));
    }

    for (const res of replies) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toEqual({ code: 'BAD_LOGIN', message: ERROR_MESSAGES.BAD_LOGIN });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(withoutRequestId(replies[0].json())).toEqual(withoutRequestId(replies[1].json()));
    expect(withoutRequestId(replies[0].json())).toEqual(withoutRequestId(replies[2].json()));
  });

  it('spends about as long on an unknown user, a malformed ID and a wrong password', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();

    const time = async (userId: string, password: string) => {
      const start = performance.now();
      const res = await app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: SECRET_HEADER,
        payload: loginBody('bakers', userId, password),
      });
      expect(res.statusCode).toBe(401);
      return performance.now() - start;
    };

    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const wrong: number[] = [];
    const unknown: number[] = [];
    const malformed: number[] = [];
    for (let i = 0; i < 3; i++) {
      wrong.push(await time('owner', 'wrong-password-9'));
      unknown.push(await time(`ghost${i}`, OWNER_PASSWORD));
      malformed.push(await time(`bad id ${i}!`, OWNER_PASSWORD));
    }

    // A missing hash would take a few milliseconds; scrypt takes tens. The ratio is loose on purpose.
    expect(median(unknown)).toBeGreaterThan(median(wrong) * 0.5);
    expect(median(malformed)).toBeGreaterThan(median(wrong) * 0.5);
  });

  it('logs the same user id into two shops with different passwords', async () => {
    await seedShop('shop-one', 'password-one');
    await seedShop('shop-two', 'password-two');
    const app = await appWithRoutes();

    const one = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('shop-one', 'owner', 'password-one'),
    });
    const two = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('shop-two', 'owner', 'password-two'),
    });
    const crossed = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('shop-one', 'owner', 'password-two'),
    });

    expect(one.statusCode).toBe(200);
    expect(one.json().shop.slug).toBe('shop-one');
    expect(two.statusCode).toBe(200);
    expect(two.json().shop.slug).toBe('shop-two');
    expect(crossed.statusCode).toBe(401);
    expect(crossed.json().error.code).toBe('BAD_LOGIN');
  });

  it('returns SHOP_NOT_FOUND for an unknown shop code', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('no-such-shop', 'owner', OWNER_PASSWORD),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('SHOP_NOT_FOUND');
  });

  it('names suspension only after a correct password, with no cookie and no session row', async () => {
    const { shopId } = await seedShop('bakers');
    await setShopStatus(shopId, 'suspended');
    const app = await appWithRoutes();

    const wrong = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', 'wrong-password-9'),
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('BAD_LOGIN');

    const right = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
    });
    expect(right.statusCode).toBe(403);
    expect(right.json().error).toEqual({ code: 'SHOP_SUSPENDED', message: ERROR_MESSAGES.SHOP_SUSPENDED });
    expect(right.headers['set-cookie']).toBeUndefined();
    expect(await sessionRowCount()).toBe(0);
  });

  it('names an archived user only after a correct password, with no cookie and no session row', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    await archiveUser(shopId, 'asha');
    const app = await appWithRoutes();

    const wrong = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'asha', 'wrong-password-9'),
    });
    expect(wrong.json().error.code).toBe('BAD_LOGIN');

    const right = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'asha', OWNER_PASSWORD),
    });
    expect(right.statusCode).toBe(403);
    expect(right.json().error.code).toBe('USER_ARCHIVED');
    expect(right.headers['set-cookie']).toBeUndefined();
    expect(await sessionRowCount()).toBe(0);
  });

  it('turns an unexpected Better Auth failure into INTERNAL, not BAD_LOGIN, and logs it without the password', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    vi.spyOn(auth.api, 'signInEmail').mockRejectedValue(new Error('connection refused'));

    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', 'secret-pass-7531'),
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toEqual({ code: 'INTERNAL', message: ERROR_MESSAGES.INTERNAL });
    expect(logRecords().some((r) => r.level === 50 && r.reqId === res.json().requestId)).toBe(true);
    expect(logs.join('')).not.toContain('secret-pass-7531');
  });

  it('answers a NUL byte in the shop code with a plain VALIDATION error and no error log', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();

    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bak\u0000ers', 'owner', OWNER_PASSWORD),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'VALIDATION', message: "Some text contains a character that can't be used. Remove it and try again." },
      requestId: expect.stringMatching(UUID),
    });
    expect(logRecords().some((r) => r.level >= 50)).toBe(false);
  });

  it('sets no cookie and keeps no session when the reply cannot load the user', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    vi.mocked(loadMe).mockRejectedValueOnce(new Error('connection refused'));

    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await sessionRowCount()).toBe(0);
  });

  it('adds Secure to the session cookie when NODE_ENV is production', async () => {
    await seedShop('bakers');
    // Production refuses the published development passwords, which the test database uses. So the config module
    // is replaced for this one import, with the same values and NODE_ENV production.
    vi.doMock('../src/config.ts', () => ({
      config: {
        DATABASE_URL: process.env.DATABASE_URL,
        AUTH_DATABASE_URL: process.env.AUTH_DATABASE_URL,
        PLATFORM_DATABASE_URL: process.env.PLATFORM_DATABASE_URL,
        MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
        PROXY_SECRET: process.env.PROXY_SECRET,
        BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
        PORT: 4000,
        NODE_ENV: 'production',
      },
    }));
    vi.resetModules();
    const fresh = await import('../src/app.ts');
    const freshDb = await import('../src/db/client.ts');
    const app = await fresh.buildApp({ logStream: logSink() });
    try {
      const res = await app.inject({
        method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
        payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['set-cookie']).toEqual([expect.stringMatching(/; Secure/)]);
    } finally {
      await app.close();
      await freshDb.closeDb();
      vi.doUnmock('../src/config.ts');
      vi.resetModules();
    }
  });

  it('shares one IP limit across an IPv6 /64, keeps other /64s apart, and keeps IPv4 per address', async () => {
    const app = await appWithRoutes();
    const attempt = (ip: string) =>
      app.inject({
        method: 'POST', url: '/auth/login', headers: { ...SECRET_HEADER, 'x-client-ip': ip },
        payload: loginBody('no-such-shop', 'owner', OWNER_PASSWORD),
      });

    for (let i = 1; i <= 100; i++) expect((await attempt(`2001:db8:1:1::${i.toString(16)}`)).statusCode).toBe(404);
    expect((await attempt('2001:db8:1:1:ffff::1')).json().error.code).toBe('RATE_LIMITED');
    expect((await attempt('2001:db8:1:2::1')).statusCode).toBe(404);

    for (let i = 0; i < 100; i++) expect((await attempt('203.0.113.30')).statusCode).toBe(404);
    expect((await attempt('203.0.113.30')).json().error.code).toBe('RATE_LIMITED');
    expect((await attempt('203.0.113.31')).statusCode).toBe(404);
  });

  it('never logs the password, even on a failed login', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', 'secret-pass-7531'),
    });
    expect(logs.join('')).not.toContain('secret-pass-7531');
  });

  it('limits the 11th attempt on one account, even with the right password', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await appWithRoutes();
    const attempt = (userId: string, password: string) =>
      app.inject({
        method: 'POST', url: '/auth/login', headers: { ...SECRET_HEADER, 'x-client-ip': '203.0.113.10' },
        payload: loginBody('bakers', userId, password),
      });

    for (let i = 0; i < 10; i++) {
      expect((await attempt('owner', 'wrong-password-9')).statusCode).toBe(401);
    }
    const limited = await attempt('owner', OWNER_PASSWORD);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({
      error: { code: 'RATE_LIMITED', message: ERROR_MESSAGES.RATE_LIMITED },
      requestId: expect.stringMatching(UUID),
    });

    // Another account from the same IP is unaffected.
    expect((await attempt('asha', OWNER_PASSWORD)).statusCode).toBe(200);
  });

  it('limits an IP after 100 attempts, including attempts at unknown shop codes', async () => {
    const app = await appWithRoutes();
    const attempt = () =>
      app.inject({
        method: 'POST', url: '/auth/login', headers: { ...SECRET_HEADER, 'x-client-ip': '203.0.113.20' },
        payload: loginBody('no-such-shop', 'owner', OWNER_PASSWORD),
      });

    for (let i = 0; i < 100; i++) {
      expect((await attempt()).statusCode).toBe(404);
    }
    expect((await attempt()).json().error.code).toBe('RATE_LIMITED');
  });

  it('logs out, and the old cookie stops working at once', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'owner');
    expect((await client.get('/test/shop')).statusCode).toBe(200);

    const out = await client.post('/auth/logout');
    expect(out.statusCode).toBe(200);
    expect(out.headers['set-cookie']).toBeDefined();

    const after = await client.get('/test/shop');
    expect(after.statusCode).toBe(401);
    expect(after.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('answers logout with no session as success', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'POST', url: '/auth/logout', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(200);
  });
});

describe('request guard', () => {
  it('blocks a shop route with no session before body validation', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST', url: '/test/body', headers: SECRET_HEADER, payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toEqual({ code: 'UNAUTHENTICATED', message: ERROR_MESSAGES.UNAUTHENTICATED });
  });

  it('blocks the very next request after the shop is suspended', async () => {
    const { shopId } = await seedShop('bakers');
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'owner');
    expect((await client.get('/test/shop')).statusCode).toBe(200);

    await setShopStatus(shopId, 'suspended');

    const res = await client.get('/test/shop');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SHOP_SUSPENDED');
  });

  it('blocks the very next request after the user is archived', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'asha');
    expect((await client.get('/test/shop')).statusCode).toBe(200);

    await archiveUser(shopId, 'asha');

    const res = await client.get('/test/shop');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('USER_ARCHIVED');
  });

  it('refreshes a session that is due, and sends the new cookie on a shop route', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'owner');
    // Refresh is due once expiry is less than a day beyond the 30-day lifetime, so 28 days left qualifies.
    await authDb.update(authSession).set({ expiresAt: new Date(Date.now() + 28 * DAY_MS) });

    const res = await client.get('/test/shop');

    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toEqual([expect.stringMatching(/^better-auth\.session_token=/)]);
  });

  it('applies a permission change on the next request', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', perms: [] });
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'asha');
    expect((await client.get('/test/perm')).statusCode).toBe(403);

    await withShop(shopId, (tx) =>
      tx.update(appUser).set({ perms: ['stock.view'] }).where(eq(appUser.userId, 'asha')),
    );

    expect((await client.get('/test/perm')).statusCode).toBe(200);
  });

  it('blocks everything but /me and the marked routes until the password changes', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', mustChangePassword: true });
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'asha');

    const blocked = await client.get('/test/perm');
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    const me = await client.get('/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().user.mustChangePassword).toBe(true);

    expect((await client.get('/test/allowed')).statusCode).toBe(200);
  });

  it('rejects a branch the user is not assigned to, an archived one, and a malformed one', async () => {
    const { shopId, branchId } = await seedShop('bakers');
    const [{ id: other }, { id: archived }] = await withPlatform(async (tx) => [
      (await tx.insert(branch).values({ shopId, name: 'Other', code: 'OT' }).returning({ id: branch.id }))[0],
      (await tx.insert(branch).values({ shopId, name: 'Old', code: 'OL', archivedAt: new Date() }).returning({ id: branch.id }))[0],
    ]);
    await seedStaff(shopId, { userId: 'asha', branchIds: [branchId, archived] });
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'asha');

    expect((await client.get('/test/branch', { 'x-branch-id': branchId })).json()).toEqual({ branchId });
    for (const id of [other, archived, 'not-a-uuid']) {
      const res = await client.get('/test/branch', { 'x-branch-id': id });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('BRANCH_NOT_ALLOWED');
    }
  });

  it('gives an Owner every active branch in branchIds and every archived branch in archivedBranchIds', async () => {
    const { shopId, branchId } = await seedShop('bakers');
    const [archived] = await withPlatform((tx) =>
      tx.insert(branch).values({ shopId, name: 'Old', code: 'OL', archivedAt: new Date() }).returning({ id: branch.id }),
    );
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'owner');

    const res = await client.get('/test/shop');
    expect(res.statusCode).toBe(200);
    expect(res.json().user.branchIds).toEqual([branchId]);
    expect(res.json().user.archivedBranchIds).toEqual([archived.id]);
    expect(res.json().user.role).toBe('Owner');
  });

  it('fills archivedBranchIds for staff with an archived branch assigned', async () => {
    const { shopId, branchId } = await seedShop('bakers');
    const [archived] = await withPlatform((tx) =>
      tx.insert(branch).values({ shopId, name: 'Old', code: 'OL', archivedAt: new Date() }).returning({ id: branch.id }),
    );
    await seedStaff(shopId, { userId: 'asha', branchIds: [branchId, archived.id] });
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'asha');

    const res = await client.get('/test/shop');
    expect(res.json().user.branchIds).toEqual([branchId]);
    expect(res.json().user.archivedBranchIds).toEqual([archived.id]);
  });

  it('rejects a branch id for an Owner when that branch is archived', async () => {
    const { shopId } = await seedShop('bakers');
    const [archived] = await withPlatform((tx) =>
      tx.insert(branch).values({ shopId, name: 'Old', code: 'OL', archivedAt: new Date() }).returning({ id: branch.id }),
    );
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'owner');
    const res = await client.get('/test/branch', { 'x-branch-id': archived.id });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('BRANCH_NOT_ALLOWED');
  });

  it('refuses requireOwner for a staff user', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await appWithRoutes();
    const client = await loginAs(app, 'bakers', 'asha');
    const res = await client.get('/test/owner');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('does not accept a shop session on a platform route, or a platform session on a shop route', async () => {
    await seedShop('bakers');
    await seedPlatformAdmin('admin@platform.example.test');
    const app = await appWithRoutes();

    const shopClient = await loginAs(app, 'bakers', 'owner');
    const onPlatform = await shopClient.get('/test/platform');
    expect(onPlatform.statusCode).toBe(401);
    expect(onPlatform.json().error.code).toBe('UNAUTHENTICATED');

    const adminClient = await loginPlatformAs(app, 'admin@platform.example.test');
    const onPlatformOk = await adminClient.get('/test/platform');
    expect(onPlatformOk.statusCode).toBe(200);
    expect(onPlatformOk.json().name).toBe('Admin');
    const onShop = await adminClient.get('/test/shop');
    expect(onShop.statusCode).toBe(401);
  });
});

describe('setPassword', () => {
  it('ends every other session when given one to keep, and every session when not', async () => {
    const { shopId } = await seedShop('bakers');
    const app = await appWithRoutes();
    await loginAs(app, 'bakers', 'owner');
    await loginAs(app, 'bakers', 'owner');

    const [owner] = await authDb.select().from(appUser).where(eq(appUser.userId, 'owner'));
    const sessions = await authDb.select().from(authSession).where(eq(authSession.userId, owner.authUserId));
    expect(sessions).toHaveLength(2);
    const keep = sessions[0].token;

    await withShop(shopId, async (tx) => setPassword(tx, owner.authUserId, await hashPassword('new-password-2', null), keep));

    const left = await authDb.select().from(authSession).where(eq(authSession.userId, owner.authUserId));
    expect(left.map((s) => s.token)).toEqual([keep]);
    expect((await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', 'new-password-2'),
    })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
    })).statusCode).toBe(401);

    await withShop(shopId, async (tx) => setPassword(tx, owner.authUserId, await hashPassword('newer-password-3', null)));
    expect(await authDb.select().from(authSession).where(eq(authSession.userId, owner.authUserId))).toHaveLength(0);
  });
});

describe('login during a password reset', () => {
  it('refuses a shop login whose sign-in lands during a reset, and leaves no session', async () => {
    const { authUserId } = await seedShop('bakers');
    const app = await appWithRoutes();
    const reset = openReset(authUserId, 'reset-owner-2');
    await reset.started;

    let settled = false;
    const login = app
      .inject({
        method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
        payload: loginBody('bakers', 'owner', OWNER_PASSWORD),
      })
      .then((res) => {
        settled = true;
        return res;
      });
    // The session row is written before the login's last read, so its appearance means the login reached that read.
    try {
      for (let n = 0; n < 400 && (await sessionsFor(authUserId)) === 0; n++) await sleep(5);
      await sleep(200);
      expect(settled, 'the login must wait for the reset to commit').toBe(false);
    } finally {
      // Released even when the check fails, so a held transaction cannot block the tests after it.
      reset.release();
      await reset.done;
    }
    const res = await login;
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('BAD_LOGIN');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await sessionsFor(authUserId)).toBe(0);
  });

  it('never leaves a session for the old password, across many reset timings', async () => {
    const app = await appWithRoutes();

    for (let i = 0; i < 40; i++) {
      const { authUserId } = await seedShop(`timing-${i}`);
      const delay = Math.random() * 15;
      const [login] = await Promise.all([
        app.inject({
          method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
          payload: loginBody(`timing-${i}`, 'owner', OWNER_PASSWORD),
        }),
        sleep(delay).then(() => withPlatform(async (tx) => setPassword(tx, authUserId, await hashPassword('reset-owner-2', null)))),
      ]);
      expect([200, 401]).toContain(login.statusCode);
      expect(await sessionsFor(authUserId), `iteration ${i}, delay ${delay.toFixed(1)}ms`).toBe(0);
    }
  }, 120_000);

  it('still lets a normal login through after a reset has committed, with the new password', async () => {
    const { authUserId } = await seedShop('bakers');
    const app = await appWithRoutes();
    await withPlatform(async (tx) => setPassword(tx, authUserId, await hashPassword('reset-owner-2', null)));

    const res = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: loginBody('bakers', 'owner', 'reset-owner-2'),
    });
    expect(res.statusCode).toBe(200);
    expect(await sessionsFor(authUserId)).toBe(1);
  });
});

// Lock waits show up only in a superuser's view of pg_stat_activity.
async function waitForLockWait(): Promise<void> {
  const db = new URL(process.env.DATABASE_URL!).pathname.slice(1);
  const admin = new pg.Client({ connectionString: 'postgres://postgres:postgres@127.0.0.1:54329/postgres' });
  await admin.connect();
  try {
    for (let i = 0; i < 400; i++) {
      const { rows } = await admin.query<{ n: number }>(
        "select count(*)::int as n from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'",
        [db],
      );
      if (rows[0].n > 0) return;
      await sleep(25);
    }
    throw new Error('the login never waited on the delete');
  } finally {
    await admin.end();
  }
}

describe('login during an account delete', () => {
  it('answers BAD_LOGIN, not 500, when the account is deleted after its password was checked', async () => {
    const app = await appWithRoutes();
    const { shopId } = await seedShop('bakers');
    const asha = await seedStaff(shopId, { userId: 'asha' });
    const authUserId = (await withShop(shopId, (tx) => tx.select().from(appUser).where(eq(appUser.id, asha))))[0].authUserId;

    // The delete stays uncommitted until the login has checked the password and reached the session insert, which
    // waits on the user row the delete holds.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const deleting = withShop(shopId, async (tx) => {
      await tx.delete(appUser).where(eq(appUser.id, asha));
      await deleteLogin(tx, authUserId);
      await gate;
    });
    await sleep(100);
    const login = app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: SECRET_HEADER,
      payload: loginBody('bakers', 'asha', OWNER_PASSWORD),
    });
    await waitForLockWait();
    release();
    await deleting;
    const res = await login;

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('BAD_LOGIN');
    expect(await sessionsFor(authUserId)).toBe(0);
  }, 30_000);
});

// Holds every password-hash slot until release() is called, so any hash or check has to wait for one.
function holdAllHashSlots(): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const done = Promise.all(Array.from({ length: 3 }, () => withHashSlot(() => gate)));
  return { release, done };
}

describe('login while every password-hash slot is busy', () => {
  it('answers 503 BUSY and leaves no session, for a real user, an unknown user and a malformed ID', async () => {
    await seedShop('bakers');
    const app = await appWithRoutes();
    const before = await sessionRowCount();
    const held = holdAllHashSlots();
    try {
      for (const userId of ['owner', 'ghost-user', 'bad id!']) {
        const res = await app.inject({
          method: 'POST',
          url: '/auth/login',
          headers: SECRET_HEADER,
          payload: loginBody('bakers', userId, OWNER_PASSWORD),
        });
        expect(res.statusCode, userId).toBe(503);
        expect(res.json().error.code, userId).toBe('BUSY');
      }
      expect(await sessionRowCount()).toBe(before);
    } finally {
      held.release();
      await held.done;
    }
  }, 60_000);
});
