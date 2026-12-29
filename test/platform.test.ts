import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { logPlatform } from '../src/audit.ts';
import { auth } from '../src/auth/better-auth.ts';
import { ROW_LOCK, changeLoginEmail, createLogin, hashPassword, setPassword, shopLoginEmail, withHashSlot } from '../src/auth/credentials.ts';
import { config } from '../src/config.ts';
import { authDb, closeDb, withPlatform } from '../src/db/client.ts';
import { appUser, authSession, authUser, branch, platformAdmin, platformLog, shop } from '../src/db/schema.ts';
import { DEFAULT_THEME } from '../src/shared/theme.ts';
import { ASSET_CATEGORIES, STARTER_KEYS, STARTER_LISTS, STARTER_REASONS, type StarterKey } from '../src/shared/starter-lists.ts';
import { AppError, ERROR_MESSAGES } from '../src/shared/errors.ts';
import {
  OWNER_PASSWORD,
  asSuperuser,
  loginAs,
  clientFor,
  loginPlatformAs,
  openReset,
  resetDb,
  seedPlatformAdmin,
  seedShop,
  seedStaff,
  sessionsFor,
  sleep,
  type Client,
  type Reply,
} from './helpers.ts';

// Passthrough wrappers. A test can make one call fail; every other call runs for real.
vi.mock('../src/auth/credentials.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/credentials.ts')>();
  return {
    ...actual,
    createLogin: vi.fn(actual.createLogin),
    changeLoginEmail: vi.fn(actual.changeLoginEmail),
  };
});

// Passthrough, so one test can make the platform log fail after the login rows are written.
vi.mock('../src/audit.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/audit.ts')>();
  return { ...actual, logPlatform: vi.fn(actual.logPlatform) };
});

const SECRET_HEADER = { 'x-proxy-secret': config.PROXY_SECRET };
const ADMIN_EMAIL = 'admin@ops.example';
const ADMIN_PASSWORD = 'admin-password-1';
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

async function buildTestApp(): Promise<App> {
  const app = await buildApp({ logStream: logSink() });
  built.push(app);
  return app;
}

beforeEach(resetDb);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(createLogin).mockReset();
  vi.mocked(changeLoginEmail).mockReset();
  vi.mocked(logPlatform).mockReset();
  await Promise.all(built.splice(0).map((app) => app.close()));
});

afterAll(closeDb);

const withoutRequestId = (body: Record<string, unknown>) => {
  const { requestId: _ignored, ...rest } = body;
  return rest;
};

const newShop = (slug = 'cafe-mocha', userId = 'mocha-owner') => ({
  name: 'Cafe Mocha',
  slug,
  branch: { name: 'Main', code: 'MN' },
  owner: { name: 'Mocha Owner', userId, password: 'create-pass-1' },
});

async function platformLogin(app: App, email: string, password: string, ip = '198.51.100.7'): Promise<Reply> {
  return app.inject({
    method: 'POST',
    url: '/platform/auth/login',
    headers: { ...SECRET_HEADER, 'x-client-ip': ip },
    payload: { email, password },
  });
}

async function counts() {
  const [shops, branches, appUsers, authUsers] = await Promise.all([
    withPlatform((tx) => tx.select({ id: shop.id }).from(shop)),
    withPlatform((tx) => tx.select({ id: branch.id }).from(branch)),
    withPlatform((tx) => tx.select({ id: appUser.id }).from(appUser)),
    authDb.select({ id: authUser.id }).from(authUser),
  ]);
  return { shops: shops.length, branches: branches.length, appUsers: appUsers.length, authUsers: authUsers.length };
}

async function sessionRowCount(): Promise<number> {
  return (await authDb.select().from(authSession)).length;
}

async function platformLogActions(shopId?: string): Promise<string[]> {
  const rows = await withPlatform((tx) =>
    tx.select({ shopId: platformLog.shopId, action: platformLog.action }).from(platformLog).orderBy(asc(platformLog.createdAt), asc(platformLog.id)),
  );
  return rows.filter((r) => shopId === undefined || r.shopId === shopId).map((r) => r.action);
}

async function shopRow(shopId: string) {
  const [row] = await withPlatform((tx) => tx.select().from(shop).where(eq(shop.id, shopId)));
  return row;
}

async function ownerRow(shopId: string) {
  const [row] = await withPlatform((tx) => tx.select().from(appUser).where(eq(appUser.shopId, shopId)));
  return row;
}

describe('platform login', () => {
  it('logs a platform admin in, sets one HttpOnly session cookie and returns name and email', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();

    const res = await platformLogin(app, '  Admin@Ops.example ', ADMIN_PASSWORD);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Admin', email: ADMIN_EMAIL });
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/HttpOnly/i);
    expect(cookies[0]).toMatch(/SameSite=Lax/i);
    expect(await sessionRowCount()).toBe(1);
  });

  it('gives one BAD_LOGIN for an unknown address, a wrong password and a shop user address, with no cookie and no session row', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();

    const replies = [
      await platformLogin(app, 'nobody@ops.example', ADMIN_PASSWORD),
      await platformLogin(app, ADMIN_EMAIL, 'wrong-password-9'),
      await platformLogin(app, shopLoginEmail(shopId, 'owner'), OWNER_PASSWORD),
    ];

    for (const res of replies) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toEqual({ code: 'BAD_LOGIN', message: ERROR_MESSAGES.BAD_LOGIN });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(withoutRequestId(replies[1].json())).toEqual(withoutRequestId(replies[0].json()));
    expect(withoutRequestId(replies[2].json())).toEqual(withoutRequestId(replies[0].json()));
    expect(await sessionRowCount()).toBe(0);
  });

  it('never tests the password of an address that is not a platform admin', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const signIn = vi.spyOn(auth.api, 'signInEmail');

    const shopUser = await platformLogin(app, shopLoginEmail(shopId, 'owner'), OWNER_PASSWORD);
    const unknown = await platformLogin(app, 'nobody@ops.example', OWNER_PASSWORD);

    expect(shopUser.json().error.code).toBe('BAD_LOGIN');
    expect(unknown.json().error.code).toBe('BAD_LOGIN');
    expect(signIn).not.toHaveBeenCalled();
  });

  it('spends about as long on a non-admin address as on a wrong password for an admin', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();

    const time = async (email: string, password: string) => {
      const start = performance.now();
      const res = await platformLogin(app, email, password);
      expect(res.statusCode).toBe(401);
      return performance.now() - start;
    };

    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const wrong: number[] = [];
    const shopUser: number[] = [];
    for (let i = 0; i < 3; i++) {
      wrong.push(await time(ADMIN_EMAIL, 'wrong-password-9'));
      shopUser.push(await time(shopLoginEmail(shopId, 'owner'), OWNER_PASSWORD));
    }

    // A skipped hash would take a few milliseconds; scrypt takes tens. The ratio is loose on purpose.
    expect(median(shopUser)).toBeGreaterThan(median(wrong) * 0.5);
  });

  it('limits attempts per normalised address, and a shop login for another account is not counted against it', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    await seedShop('bakers');
    const app = await buildTestApp();

    for (let i = 0; i < 10; i++) {
      expect((await platformLogin(app, ADMIN_EMAIL, 'wrong-password-9', `203.0.113.${i + 10}`)).statusCode).toBe(401);
    }
    const limited = await platformLogin(app, ' ADMIN@ops.example ', ADMIN_PASSWORD, '203.0.113.99');
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');

    const shopLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { ...SECRET_HEADER, 'x-client-ip': '203.0.113.99' },
      payload: { slug: 'bakers', userId: 'owner', password: OWNER_PASSWORD },
    });
    expect(shopLogin.statusCode).toBe(200);
  });

  it('shares the login IP limit with shop login', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const ip = '203.0.113.50';

    for (let i = 0; i < 70; i++) {
      const res = await app.inject({
        method: 'POST', url: '/auth/login', headers: { ...SECRET_HEADER, 'x-client-ip': ip },
        payload: { slug: 'no-such-shop', userId: 'owner', password: OWNER_PASSWORD },
      });
      expect(res.statusCode).toBe(404);
    }
    for (let i = 0; i < 30; i++) {
      expect((await platformLogin(app, `ghost${i}@ops.example`, OWNER_PASSWORD, ip)).statusCode).toBe(401);
    }

    const limited = await platformLogin(app, ADMIN_EMAIL, ADMIN_PASSWORD, ip);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
  }, 60_000);

  it('ends the session on logout, and the cookie stops working', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    expect((await admin.post('/platform/auth/logout')).statusCode).toBe(200);

    expect(await sessionRowCount()).toBe(0);
    expect((await admin.get('/platform/me')).statusCode).toBe(401);
  });

  it('returns the admin name and email from GET /platform/me', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const res = await admin.get('/platform/me');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Admin', email: ADMIN_EMAIL });
  });
});

describe('platform shops', () => {
  it("creates a shop whose Owner can log in and must change the password", async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const created = await admin.post('/platform/shops', newShop());

    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    expect(id).toMatch(UUID);
    const row = await shopRow(id);
    expect(row.theme).toEqual(DEFAULT_THEME);
    expect(row.currency).toBe('₹');
    expect(row.timezone).toBe('Asia/Kolkata');
    const [mainBranch] = await withPlatform((tx) => tx.select().from(branch).where(eq(branch.shopId, id)));
    expect(mainBranch.code).toBe('MN');

    const owner = await loginAs(app, 'cafe-mocha', 'mocha-owner', 'create-pass-1');
    const me = await owner.get('/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().user.mustChangePassword).toBe(true);
  });

  it('leaves nothing behind when creation fails midway', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const before = await counts();
    vi.mocked(createLogin).mockRejectedValueOnce(new Error('simulated failure'));

    const res = await admin.post('/platform/shops', newShop());

    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL');
    expect(await counts()).toEqual(before);
  });

  it('returns SLUG_TAKEN for a duplicate slug and leaves nothing behind', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    await seedShop('cafe-mocha');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const before = await counts();

    const res = await admin.post('/platform/shops', newShop('cafe-mocha', 'other-owner'));

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'SLUG_TAKEN', message: ERROR_MESSAGES.SLUG_TAKEN });
    expect(await counts()).toEqual(before);
  });

  it('lets one of two shops created at the same moment with the same code succeed, and the other gets SLUG_TAKEN with nothing left behind', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const before = await counts();
    const [a, b] = await Promise.all([
      admin.post('/platform/shops', newShop('same-code', 'owner-a')),
      admin.post('/platform/shops', newShop('same-code', 'owner-b')),
    ]);

    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(loser.json().error.code).toBe('SLUG_TAKEN');
    expect(await counts()).toEqual({
      shops: before.shops + 1,
      branches: before.branches + 1,
      appUsers: before.appUsers + 1,
      authUsers: before.authUsers + 1,
    });
  });

  it('keeps open sessions working after a slug change, and the old slug stops resolving', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const owner = await loginAs(app, 'bakers', 'owner');

    expect((await admin.patch(`/platform/shops/${shopId}`, { slug: 'bakers-theory' })).statusCode).toBe(204);

    expect((await owner.get('/me')).json().shop.slug).toBe('bakers-theory');
    const old = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: { slug: 'bakers', userId: 'owner', password: OWNER_PASSWORD },
    });
    expect(old.json().error.code).toBe('SHOP_NOT_FOUND');
  });

  it('returns SLUG_TAKEN when a slug change collides with another shop', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    await seedShop('taken');
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const res = await admin.patch(`/platform/shops/${shopId}`, { slug: 'taken' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('SLUG_TAKEN');
    expect((await shopRow(shopId)).slug).toBe('bakers');
  });

  it('suspends and reactivates a shop, blocking the next request without ending sessions', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const owner = await loginAs(app, 'bakers', 'owner');
    const sessionsBefore = await sessionRowCount();

    expect((await admin.patch(`/platform/shops/${shopId}`, { status: 'suspended' })).statusCode).toBe(204);

    expect((await owner.get('/me')).json().error.code).toBe('SHOP_SUSPENDED');
    expect(await sessionRowCount()).toBe(sessionsBefore);

    expect((await admin.patch(`/platform/shops/${shopId}`, { status: 'active' })).statusCode).toBe(204);
    expect((await owner.get('/me')).statusCode).toBe(200);
  });

  it('lets the Owner log in with a corrected User ID, not the old one, and ends their sessions', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const owner = await loginAs(app, 'bakers', 'owner');

    expect((await admin.patch(`/platform/shops/${shopId}/owner`, { userId: 'owner-two' })).statusCode).toBe(204);

    expect((await owner.get('/me')).statusCode).toBe(401);
    const fresh = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: { slug: 'bakers', userId: 'owner-two', password: OWNER_PASSWORD },
    });
    expect(fresh.statusCode).toBe(200);
    const old = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: { slug: 'bakers', userId: 'owner', password: OWNER_PASSWORD },
    });
    expect(old.json().error.code).toBe('BAD_LOGIN');
  });

  it('maps a taken User ID to USER_ID_TAKEN when another user in the shop has it', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const res = await admin.patch(`/platform/shops/${shopId}/owner`, { userId: 'asha' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'USER_ID_TAKEN', message: ERROR_MESSAGES.USER_ID_TAKEN });
    expect((await ownerRow(shopId)).userId).toBe('owner');
  });

  it('maps a taken login address to USER_ID_TAKEN, even when no user in the shop has the ID', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    await seedPlatformAdmin(shopLoginEmail(shopId, 'asha'), 'other-password-1');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const res = await admin.patch(`/platform/shops/${shopId}/owner`, { userId: 'asha' });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('USER_ID_TAKEN');
    expect((await ownerRow(shopId)).userId).toBe('owner');
  });

  it('turns another database error into INTERNAL, even when it names a login constraint', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const notNull = Object.assign(new Error('null value'), { code: '23502', constraint: 'auth_user_email_unique' });
    vi.mocked(changeLoginEmail).mockRejectedValueOnce(notNull);

    const res = await admin.patch(`/platform/shops/${shopId}/owner`, { userId: 'asha' });

    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL');
    expect((await ownerRow(shopId)).userId).toBe('owner');
  });

  it('resets the Owner password, ends their sessions and forces a change', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const owner = await loginAs(app, 'bakers', 'owner');
    const NEW = 'reset-password-2';

    const res = await admin.post(`/platform/shops/${shopId}/owner/password`, { password: NEW });

    expect(res.statusCode).toBe(204);
    expect((await owner.get('/me')).statusCode).toBe(401);
    const old = await app.inject({
      method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
      payload: { slug: 'bakers', userId: 'owner', password: OWNER_PASSWORD },
    });
    expect(old.json().error.code).toBe('BAD_LOGIN');
    const fresh = await loginAs(app, 'bakers', 'owner', NEW);
    expect((await fresh.get('/me')).json().user.mustChangePassword).toBe(true);
  });

  it('rejects a shop Owner session on every platform route', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const owner = await loginAs(app, 'bakers', 'owner');

    const replies = [
      await owner.get('/platform/me'),
      await owner.get('/platform/shops'),
      await owner.post('/platform/shops', newShop()),
      await owner.get(`/platform/shops/${shopId}`),
      await owner.patch(`/platform/shops/${shopId}`, { name: 'Hijack' }),
      await owner.patch(`/platform/shops/${shopId}/owner`, { name: 'Hijack' }),
      await owner.post(`/platform/shops/${shopId}/owner/password`, { password: 'hijack-pass-1' }),
      await owner.post('/platform/auth/logout'),
    ];

    for (const res of replies) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHENTICATED');
    }
    expect((await shopRow(shopId)).name).toBe('bakers');
  });

  it('returns NOT_FOUND for an unknown or malformed shop id, and still finds a real one', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    expect((await admin.get(`/platform/shops/${shopId}`)).statusCode).toBe(200);
    expect((await admin.patch(`/platform/shops/${shopId}/owner`, { name: 'Owner' })).statusCode).toBe(204);

    for (const id of [randomUUID(), 'not-a-uuid']) {
      const replies = [
        await admin.get(`/platform/shops/${id}`),
        await admin.patch(`/platform/shops/${id}`, { name: 'X' }),
        await admin.patch(`/platform/shops/${id}/owner`, { name: 'X' }),
        await admin.post(`/platform/shops/${id}/owner/password`, { password: 'reset-pass-1' }),
      ];
      for (const res of replies) {
        expect(res.statusCode).toBe(404);
        expect(res.json().error.code).toBe('NOT_FOUND');
      }
    }
  });

  it('lists shops with branch counts and detail with the Owner, and nothing else', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const list = await admin.get('/platform/shops');
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      { id: shopId, name: 'bakers', slug: 'bakers', status: 'active', branchCount: 1, createdAt: expect.any(String) },
    ]);

    const detail = await admin.get(`/platform/shops/${shopId}`);
    expect(detail.json()).toEqual({
      id: shopId, name: 'bakers', slug: 'bakers', status: 'active', branchCount: 1,
      createdAt: expect.any(String), owner: { name: 'Owner', userId: 'owner' },
    });
  });

  it('logs each action to platform_log without passwords, and logs what changed', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const CREATE_PASSWORD = 'create-pass-1';
    const RESET_PASSWORD = 'reset-pass-9876';

    const created = await admin.post('/platform/shops', newShop());
    const { id } = created.json();
    await admin.patch(`/platform/shops/${id}`, { name: 'Cafe Mocha Two' });
    await admin.patch(`/platform/shops/${id}`, { status: 'suspended' });
    await admin.patch(`/platform/shops/${id}/owner`, { name: 'Mocha Boss' });
    await admin.patch(`/platform/shops/${id}/owner`, { userId: 'mocha-boss' });
    await admin.post(`/platform/shops/${id}/owner/password`, { password: RESET_PASSWORD });

    const actions = await platformLogActions(id);
    expect(actions).toHaveLength(6);
    expect(actions[1]).toBe('name: Cafe Mocha -> Cafe Mocha Two');
    expect(actions[2]).toBe('status: active -> suspended');
    expect(actions[4]).toBe('owner user ID: mocha-owner -> mocha-boss');
    const everything = JSON.stringify(await withPlatform((tx) => tx.select().from(platformLog))) + logs.join('');
    expect(everything).not.toContain(CREATE_PASSWORD);
    expect(everything).not.toContain(RESET_PASSWORD);
    expect(everything).not.toContain(ADMIN_PASSWORD);
  });

  it('writes nothing and succeeds when a PATCH changes no value', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const before = (await platformLogActions()).length;

    expect((await admin.patch(`/platform/shops/${shopId}`, { name: 'bakers', status: 'active' })).statusCode).toBe(204);
    expect((await admin.patch(`/platform/shops/${shopId}/owner`, { name: 'Owner', userId: 'owner' })).statusCode).toBe(204);

    expect((await platformLogActions()).length).toBe(before);
  });
});


// Every platform route, with what a caller sends to it. Used to check that none of them lets a stranger in.
const platformCalls = (shopId: string): [string, (c: Client) => Promise<Reply>][] => [
  ['GET /platform/me', (c) => c.get('/platform/me')],
  ['GET /platform/shops', (c) => c.get('/platform/shops')],
  ['POST /platform/shops', (c) => c.post('/platform/shops', newShop('other-shop', 'other-owner'))],
  ['GET /platform/shops/:id', (c) => c.get(`/platform/shops/${shopId}`)],
  ['PATCH /platform/shops/:id', (c) => c.patch(`/platform/shops/${shopId}`, { name: 'Hijack' })],
  ['PATCH /platform/shops/:id/owner', (c) => c.patch(`/platform/shops/${shopId}/owner`, { name: 'Hijack' })],
  ['POST /platform/shops/:id/owner/password', (c) => c.post(`/platform/shops/${shopId}/owner/password`, { password: 'hijack-pass-1' })],
  ['POST /platform/auth/logout', (c) => c.post('/platform/auth/logout')],
];

describe('platform route guard', () => {
  it('answers 401 on every platform route with no session, and with a login that is not a platform admin', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    await withPlatform(async (tx) => createLogin(tx, { email: 'unlinked@ops.example', name: 'Unlinked', password: await hashPassword('unlinked-pass-1', null) }));
    const unlinked = await loginPlatformAs(app, 'unlinked@ops.example', 'unlinked-pass-1');
    const anonymous = clientFor(app);

    for (const [label, call] of platformCalls(shopId)) {
      for (const [who, client] of [['anonymous', anonymous], ['unlinked', unlinked]] as const) {
        const res = await call(client);
        expect(res.statusCode, `${who} on ${label}`).toBe(401);
        expect(res.json().error.code, `${who} on ${label}`).toBe('UNAUTHENTICATED');
      }
    }
    expect((await shopRow(shopId)).name).toBe('bakers');
  });

  it('leaves nothing behind when a failure comes after the login rows are written', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const before = await counts();
    vi.mocked(logPlatform).mockRejectedValueOnce(new Error('simulated log failure'));

    const res = await admin.post('/platform/shops', newShop());

    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL');
    expect(await counts()).toEqual(before);
  });
});

describe('platform concurrency', () => {
  it('logs two simultaneous renames of one shop as a chain of old and new values', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    for (let i = 0; i < 10; i++) {
      const { shopId } = await seedShop(`chain-${i}`);
      const [a, b] = await Promise.all([
        admin.patch(`/platform/shops/${shopId}`, { name: `Alpha ${i}` }),
        admin.patch(`/platform/shops/${shopId}`, { name: `Beta ${i}` }),
      ]);
      expect(a.statusCode).toBe(204);
      expect(b.statusCode).toBe(204);

      const entries = (await platformLogActions(shopId))
        .map((action) => /^name: (.*) -> (.*)$/.exec(action))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => ({ from: m[1], to: m[2] }));
      expect(entries).toHaveLength(2);
      const first = entries.find((e) => e.from === `chain-${i}`);
      expect(first, 'one rename must start from the original name').toBeDefined();
      const second = entries.find((e) => e !== first)!;
      expect(second.from).toBe(first!.to);
      expect((await shopRow(shopId)).name).toBe(second.to);
    }
  });

  it('runs an Owner password change against an Owner rename at a random offset, with no 500', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    for (let i = 0; i < 15; i++) {
      const { shopId } = await seedShop(`rename-race-${i}`);
      const owner = await loginAs(app, `rename-race-${i}`, 'owner');
      const delay = Math.random() * 150;
      const [renamed, changed] = await Promise.all([
        sleep(delay).then(() => admin.patch(`/platform/shops/${shopId}/owner`, { userId: 'owner-two' })),
        owner.post('/me/password', { current: OWNER_PASSWORD, next: 'changed-pass-2' }),
      ]);
      expect(renamed.statusCode, `round ${i}`).toBe(204);
      expect(changed.statusCode, `round ${i}, delay ${delay.toFixed(1)}ms`).not.toBe(500);
    }
  }, 60_000);

  it('runs an Owner password change against an admin reset at a random offset, with no 500, and the reset password wins', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const RESET = 'reset-by-admin-3';

    for (let i = 0; i < 15; i++) {
      const { shopId } = await seedShop(`reset-race-${i}`);
      const owner = await loginAs(app, `reset-race-${i}`, 'owner');
      const OWNER_NEXT = 'owner-next-pass';
      const delay = Math.random() * 150;
      const [reset, changed] = await Promise.all([
        sleep(delay).then(() => admin.post(`/platform/shops/${shopId}/owner/password`, { password: RESET })),
        owner.post('/me/password', { current: OWNER_PASSWORD, next: OWNER_NEXT }),
      ]);
      expect(reset.statusCode, `round ${i}`).toBe(204);
      expect(changed.statusCode, `round ${i}, delay ${delay.toFixed(1)}ms`).not.toBe(500);

      // The reset is the last word: the owner's change is conditional on the hash it checked, so it cannot land after it.
      const withReset = await app.inject({
        method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
        payload: { slug: `reset-race-${i}`, userId: 'owner', password: RESET },
      });
      expect(withReset.statusCode, `round ${i}: the reset password must work`).toBe(200);
      const withOwnerNext = await app.inject({
        method: 'POST', url: '/auth/login', headers: SECRET_HEADER,
        payload: { slug: `reset-race-${i}`, userId: 'owner', password: OWNER_NEXT },
      });
      expect(withOwnerNext.statusCode, `round ${i}: the owner's change must not survive`).toBe(401);
    }
  }, 60_000);

  // Holds the admin path's first lock (the shop row), lets the Owner's request run, then takes the second lock
  // (the Owner row) that every admin route takes after the shop. Before the fix the Owner's request waits on the
  // shop while this waits on the Owner row: a deadlock, and one side fails. After the fix both finish.
  async function adminHoldsShopThen(shopId: string, ownerId: string, owner: () => Promise<Reply>) {
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => (markHeld = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const admin = withPlatform(async (tx) => {
      await tx.select({ id: shop.id }).from(shop).where(eq(shop.id, shopId)).for(ROW_LOCK);
      markHeld();
      await gate;
      await tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, ownerId)).for(ROW_LOCK);
    });
    await held;
    const request = owner();
    await sleep(300);
    release();
    const [adminSide, ownerSide] = await Promise.allSettled([admin, request]);
    return { adminSide, ownerSide };
  }

  // An admin rename and an admin reset both take the shop row, then the Owner row, so one held-lock test covers both.
  it('lets an Owner password change and an admin rename or reset meet at a held shop lock without a deadlock', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId, ownerId } = await seedShop('held-lock');
    const app = await buildTestApp();
    const owner = await loginAs(app, 'held-lock', 'owner');

    const { adminSide, ownerSide } = await adminHoldsShopThen(shopId, ownerId, () =>
      owner.post('/me/password', { current: OWNER_PASSWORD, next: 'changed-pass-2' }),
    );

    expect(adminSide.status, 'the admin side must not be the deadlock victim').toBe('fulfilled');
    expect(ownerSide.status === 'fulfilled' && ownerSide.value.statusCode).toBe(204);
  });

  it('refuses an admin login whose sign-in lands during a password reset, and leaves no session', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const [{ id: adminAuthId }] = await authDb.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, ADMIN_EMAIL));
    const reset = openReset(adminAuthId, 'reset-admin-2');
    await reset.started;

    let settled = false;
    const login = platformLogin(app, ADMIN_EMAIL, ADMIN_PASSWORD).then((res) => {
      settled = true;
      return res;
    });
    // The session row is written before the login's last read, so its appearance means the login reached that read.
    try {
      for (let n = 0; n < 400 && (await sessionsFor(adminAuthId)) === 0; n++) await sleep(5);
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
    expect(await sessionsFor(adminAuthId)).toBe(0);
  });

  it('never leaves a session for the old password, across many reset timings', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);

    for (let i = 0; i < 40; i++) {
      // A fresh app per round, so the account limit does not cut the rounds short.
      const app = await buildTestApp();
      const [{ id: adminAuthId }] = await authDb.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, ADMIN_EMAIL));
      const delay = Math.random() * 15;
      const [login] = await Promise.all([
        platformLogin(app, ADMIN_EMAIL, ADMIN_PASSWORD),
        sleep(delay).then(() => withPlatform(async (tx) => setPassword(tx, adminAuthId, await hashPassword(`reset-${i}-pass`, null)))),
      ]);
      expect([200, 401]).toContain(login.statusCode);
      expect(await sessionsFor(adminAuthId), `iteration ${i}, delay ${delay.toFixed(1)}ms`).toBe(0);
      // Reset the admin's password for the next round, as a plain write the test controls.
      await withPlatform(async (tx) => setPassword(tx, adminAuthId, await hashPassword(ADMIN_PASSWORD, null)));
    }
  }, 120_000);
});

describe('setPassword without a row', () => {
  it('throws a plain Error when an unconditional reset matches no credential row', async () => {
    const missing = randomUUID();

    const failure = withPlatform(async (tx) => setPassword(tx, missing, await hashPassword('reset-pass-1', null))).catch((e: unknown) => e);

    const error = await failure;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppError);
    expect((error as Error).message).toMatch(/No credential row/);
  });
});

describe('create-platform-admin script', () => {
  const SCRIPT = fileURLToPath(new URL('../scripts/create-platform-admin.ts', import.meta.url));

  function run(args: string[], stdin: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env });
      let output = '';
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      child.on('close', (code) => resolve({ code, output }));
      child.stdin.end(stdin);
    });
  }

  it('creates an admin from standard input who can then log in, and prints no password', async () => {
    const PASSWORD = 'script-password-1';
    const app = await buildTestApp();

    const result = await run(['Ops@Example.test', 'Ops Admin'], `${PASSWORD}\n`);

    expect(result.code).toBe(0);
    expect(result.output).not.toContain(PASSWORD);
    const res = await platformLogin(app, 'ops@example.test', PASSWORD);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Ops Admin', email: 'ops@example.test' });
    const [admin] = await withPlatform((tx) => tx.select({ id: platformAdmin.id }).from(platformAdmin));
    const logged = await withPlatform((tx) => tx.select({ actor: platformLog.actor, action: platformLog.action }).from(platformLog));
    expect(logged).toEqual([{ actor: admin.id, action: 'created platform admin' }]);
  });

  it('prints the database error code on an unexpected failure, never the connection string', async () => {
    const unreachableUrl = new URL(process.env.MIGRATION_DATABASE_URL!);
    unreachableUrl.host = '127.0.0.1:1';
    const unreachable = { ...process.env, MIGRATION_DATABASE_URL: unreachableUrl.toString() };

    const result = await run(['unreachable@ops.example', 'Nobody'], 'password-unreach-1\n', unreachable);

    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/database error ECONNREFUSED/);
    expect(result.output).not.toContain('vyom_owner_dev');
    expect(result.output).not.toContain('127.0.0.1:1');
  });

  it('refuses a duplicate address with a clear message and a non-zero exit', async () => {
    await seedPlatformAdmin('dup@ops.example', ADMIN_PASSWORD);

    const result = await run(['dup@ops.example', 'Again'], 'another-password-1\n');

    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/already exists/);
    expect(result.output).not.toContain('another-password-1');
    expect((await counts()).authUsers).toBe(1);
  });

  it('refuses a shop-style address and a short password, creating nothing', async () => {
    const shopStyle = await run(['someone@abc.vyom.local', 'Nope'], 'long-enough-1\n');
    const shortPassword = await run(['short@ops.example', 'Short'], 'abc\n');

    expect(shopStyle.code).not.toBe(0);
    expect(shopStyle.output).toMatch(/belong to shop users/);
    expect(shortPassword.code).not.toBe(0);
    expect(shortPassword.output).toMatch(/at least 8 characters/);
    expect(shortPassword.output).not.toContain('abc');
    expect(await counts()).toMatchObject({ authUsers: 0 });
  });
});


describe('platform shops with a starter list', () => {
  // Read past row-level security, since the platform role cannot read these tables back.
  async function startersOf(shopId: string) {
    const categories = await asSuperuser(
      'select name from category where shop_id = $1 order by sort_order', [shopId],
    );
    const units = await asSuperuser(
      'select name, allows_decimals from unit where shop_id = $1 order by sort_order', [shopId],
    );
    const reasons = await asSuperuser(
      'select name, is_loss, is_use from stock_reason where shop_id = $1 order by sort_order', [shopId],
    );
    const assets = await asSuperuser('select name from asset_category where shop_id = $1 order by sort_order', [shopId]);
    const [settings] = await asSuperuser(
      `select uses_options, uses_expiry, uses_packs, prices_include_gst, low_stock_level::text as low_stock_level,
              expiring_soon_days from shop_settings where shop_id = $1`,
      [shopId],
    );
    return {
      categories: categories.map((r) => r.name),
      assetCategories: assets.map((r) => r.name),
      units: units.map((r) => ({ name: r.name, allowsDecimals: r.allows_decimals })),
      reasons: reasons.map((r) => ({ name: r.name, isLoss: r.is_loss, isUse: r.is_use })),
      settings: {
        usesOptions: settings.uses_options,
        usesExpiry: settings.uses_expiry,
        usesPacks: settings.uses_packs,
        pricesIncludeGst: settings.prices_include_gst,
        lowStockLevel: settings.low_stock_level,
        expiringSoonDays: settings.expiring_soon_days,
      },
    };
  }

  function expectedStarter(key: StarterKey) {
    const list = STARTER_LISTS[key];
    return {
      categories: list.categories,
      assetCategories: ASSET_CATEGORIES,
      units: list.units,
      reasons: STARTER_REASONS.map((r) => ({ ...r, isUse: r.isUse ?? false })),
      settings: {
        usesOptions: list.usesOptions,
        usesExpiry: list.usesExpiry,
        usesPacks: list.usesPacks,
        pricesIncludeGst: true,
        lowStockLevel: '5.000',
        expiringSoonDays: list.expiringSoonDays,
      },
    };
  }

  it.each(STARTER_KEYS)('creates a shop from %s with its exact lists and switches', async (key) => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const created = await admin.post('/platform/shops', { ...newShop(`shop-${key}`, `${key}-owner`), starter: key });

    expect(created.statusCode).toBe(201);
    expect(await startersOf(created.json().id)).toEqual(expectedStarter(key));
  });

  it('uses Any shop when no starter list is sent', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const created = await admin.post('/platform/shops', newShop());

    expect(created.statusCode).toBe(201);
    expect(await startersOf(created.json().id)).toEqual(expectedStarter('any'));
  });

  it('keeps no record of the starter list', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);

    const created = await admin.post('/platform/shops', { ...newShop(), starter: 'hardware' });
    expect(created.statusCode).toBe(201);

    const columns = await asSuperuser(
      "select table_name, column_name from information_schema.columns where table_schema = 'public' and column_name ilike '%starter%'",
    );
    expect(columns).toEqual([]);

    for (const table of ['shop', 'shop_settings', 'category', 'unit', 'stock_reason', 'branch', 'app_user', 'platform_log']) {
      const rows = await asSuperuser(`select to_jsonb(t)::text as text from ${table} t`);
      for (const row of rows) expect(row.text.toLowerCase(), table).not.toContain('hardware');
    }
  });
});

describe('platform login while every password-hash slot is busy', () => {
  it('answers 503 BUSY for an admin and for a non-admin address, and leaves no session', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    await seedShop('bakers');
    const app = await buildTestApp();
    const before = (await authDb.select().from(authSession)).length;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = Promise.all(Array.from({ length: 3 }, () => withHashSlot(() => gate)));
    try {
      for (const email of [ADMIN_EMAIL, 'nobody@ops.example']) {
        const res = await platformLogin(app, email, ADMIN_PASSWORD);
        expect(res.statusCode, email).toBe(503);
        expect(res.json().error.code, email).toBe('BUSY');
      }
      expect((await authDb.select().from(authSession)).length).toBe(before);
    } finally {
      release();
      await held;
    }
  }, 60_000);
});

describe('platform hashing while every hash slot is busy', () => {
  it('answers a new shop and an owner password reset with 503 BUSY, and creates or changes nothing', async () => {
    await seedPlatformAdmin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const { shopId } = await seedShop('bakers');
    const app = await buildTestApp();
    const admin = await loginPlatformAs(app, ADMIN_EMAIL, ADMIN_PASSWORD);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = Promise.all([0, 1, 2].map(() => withHashSlot(() => gate)));
    try {
      const created = await admin.post('/platform/shops', newShop());
      expect(created.statusCode).toBe(503);
      expect(created.json().error.code).toBe('BUSY');
      const reset = await admin.post(`/platform/shops/${shopId}/owner/password`, { password: 'reset-pass-busy-1' });
      expect(reset.statusCode).toBe(503);
      expect(reset.json().error.code).toBe('BUSY');
    } finally {
      release();
      await held;
    }
    expect(await withPlatform((tx) => tx.select({ slug: shop.slug }).from(shop))).toEqual([{ slug: 'bakers' }]);
    const owner = await app.inject({ method: 'POST', url: '/auth/login', headers: SECRET_HEADER, payload: { slug: 'bakers', userId: 'owner', password: OWNER_PASSWORD } });
    expect(owner.statusCode).toBe(200);
  }, 60_000);
});
