import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { logActivity } from '../src/audit.ts';
import { hashPassword, passwordMatches, setPassword, withHashSlot } from '../src/auth/credentials.ts';
import { config } from '../src/config.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { activityLog } from '../src/db/schema.ts';
import { ERROR_MESSAGES } from '../src/shared/errors.ts';
import { OWNER_PASSWORD, loginAs, resetDb, seedShop, seedStaff, type Client } from './helpers.ts';

// Passthrough wrappers. Each test can make one call fail or interleave a reset; all other calls run for real.
vi.mock('../src/audit.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/audit.ts')>();
  return { ...actual, logActivity: vi.fn(actual.logActivity) };
});
vi.mock('../src/auth/credentials.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/auth/credentials.ts')>();
  return { ...actual, passwordMatches: vi.fn(actual.passwordMatches) };
});

const SECRET_HEADER = { 'x-proxy-secret': config.PROXY_SECRET };
const NEXT = 'new-password-2';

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

async function newApp(): Promise<App> {
  const app = await buildApp({ logStream: logSink() });
  built.push(app);
  return app;
}

const change = (client: Client, current: string, next: string) =>
  client.post('/me/password', { current, next });

async function loginStatus(app: App, userId: string, password: string): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { ...SECRET_HEADER, 'x-client-ip': '198.51.100.7' },
    payload: { slug: 'bakers', userId, password },
  });
  return res.statusCode;
}

async function activityTypes(shopId: string): Promise<{ type: string; notes: string | null }[]> {
  return withShop(shopId, (tx) => tx.select({ type: activityLog.type, notes: activityLog.notes }).from(activityLog));
}

beforeEach(resetDb);

afterEach(async () => {
  await Promise.all(built.splice(0).map((app) => app.close()));
});

afterAll(closeDb);

describe('POST /me/password', () => {
  it('refuses a wrong current password with WRONG_CURRENT_PASSWORD and changes nothing', async () => {
    const { shopId } = await seedShop('bakers');
    const app = await newApp();
    const client = await loginAs(app, 'bakers', 'owner');

    const res = await change(client, 'wrong-password-9', NEXT);

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({
      code: 'WRONG_CURRENT_PASSWORD',
      message: ERROR_MESSAGES.WRONG_CURRENT_PASSWORD,
    });
    expect(await loginStatus(app, 'owner', OWNER_PASSWORD)).toBe(200);
    expect(await loginStatus(app, 'owner', NEXT)).toBe(401);
    expect(await activityTypes(shopId)).toEqual([]);
  });

  it('keeps this session, ends the others, clears the forced change and retires the old password', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', mustChangePassword: true });
    const app = await newApp();
    const first = await loginAs(app, 'bakers', 'asha');
    const second = await loginAs(app, 'bakers', 'asha');

    const res = await change(first, OWNER_PASSWORD, NEXT);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const me = await first.get('/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().user.mustChangePassword).toBe(false);
    expect((await second.get('/me')).statusCode).toBe(401);
    expect(await loginStatus(app, 'asha', OWNER_PASSWORD)).toBe(401);
    expect(await loginStatus(app, 'asha', NEXT)).toBe(200);
  });

  it('writes one password entry that holds neither password', async () => {
    const { shopId } = await seedShop('bakers');
    const app = await newApp();
    const client = await loginAs(app, 'bakers', 'owner');

    expect((await change(client, OWNER_PASSWORD, NEXT)).statusCode).toBe(204);

    const entries = await activityTypes(shopId);
    expect(entries).toHaveLength(1);
    expect(entries[0].type).toBe('password');
    expect(JSON.stringify(entries)).not.toContain(OWNER_PASSWORD);
    expect(JSON.stringify(entries)).not.toContain(NEXT);
    expect(logs.join('')).not.toContain(OWNER_PASSWORD);
    expect(logs.join('')).not.toContain(NEXT);
  });

  it('refuses a 7-character new password', async () => {
    await seedShop('bakers');
    const app = await newApp();
    const client = await loginAs(app, 'bakers', 'owner');

    const res = await change(client, OWNER_PASSWORD, 'short-7');

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({ code: 'VALIDATION', message: 'next: Passwords need at least 8 characters.' });
  });

  it('refuses a new password equal to the current one', async () => {
    await seedShop('bakers');
    const app = await newApp();
    const client = await loginAs(app, 'bakers', 'owner');

    const res = await change(client, OWNER_PASSWORD, OWNER_PASSWORD);

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(res.json().error.message).toContain('different from your current one');
  });

  it('leaves another user’s sessions alone', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await newApp();
    const asha = await loginAs(app, 'bakers', 'asha');
    const owner = await loginAs(app, 'bakers', 'owner');

    expect((await change(owner, OWNER_PASSWORD, NEXT)).statusCode).toBe(204);

    expect((await asha.get('/me')).statusCode).toBe(200);
  });

  it('counts wrong current passwords against the same account limit as login', async () => {
    await seedShop('bakers');
    const app = await newApp();
    const client = await loginAs(app, 'bakers', 'owner'); // one attempt already counted

    for (let i = 0; i < 5; i++) expect(await loginStatus(app, 'owner', 'wrong-password-9')).toBe(401);
    for (let i = 0; i < 4; i++) expect((await change(client, 'wrong-password-9', NEXT)).statusCode).toBe(400);

    const limited = await change(client, OWNER_PASSWORD, NEXT);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(await loginStatus(app, 'owner', OWNER_PASSWORD)).toBe(429);
  });

  it('lets only one of two concurrent changes from the same user succeed, and the other gets WRONG_CURRENT_PASSWORD', async () => {
    const { shopId } = await seedShop('bakers');
    const app = await newApp();
    // Repeated on fresh users so a pass by luck is unlikely. Each user gets its own account limit.
    for (let round = 0; round < 5; round++) {
      const userId = `staff${round}`;
      await seedStaff(shopId, { userId });
      const first = await loginAs(app, 'bakers', userId);
      const second = await loginAs(app, 'bakers', userId);
      const nextA = `winner-pass-${round}`;
      const nextB = `loser-pass-${round}`;

      const [a, b] = await Promise.all([change(first, OWNER_PASSWORD, nextA), change(second, OWNER_PASSWORD, nextB)]);

      const [won, lost, winnerNext, loserNext, winner, loser] =
        a.statusCode === 204 ? [a, b, nextA, nextB, first, second] : [b, a, nextB, nextA, second, first];
      expect(won.statusCode).toBe(204);
      expect(lost.statusCode).toBe(400);
      expect(lost.json().error.code).toBe('WRONG_CURRENT_PASSWORD');
      expect((await winner.get('/me')).statusCode).toBe(200);
      expect((await loser.get('/me')).statusCode).toBe(401);
      expect(await loginStatus(app, userId, winnerNext)).toBe(200);
      expect(await loginStatus(app, userId, loserNext)).toBe(401);
      expect(await loginStatus(app, userId, OWNER_PASSWORD)).toBe(401);
    }
    expect((await activityTypes(shopId)).filter((e) => e.type === 'password')).toHaveLength(5);
  }, 30_000);

  it('lets a reset that lands between verification and write win, and refuses the change', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha' });
    const app = await newApp();
    const asha = await loginAs(app, 'bakers', 'asha');
    const verify = vi.mocked(passwordMatches).getMockImplementation()!;
    vi.mocked(passwordMatches).mockImplementationOnce(async (authUserId, password) => {
      const verified = await verify(authUserId, password, null);
      // An Owner's or admin's reset: unconditional, ends every session of the user.
      await withShop(shopId, async (tx) => setPassword(tx, authUserId, await hashPassword('reset-pass-9', null)));
      return verified;
    });

    const res = await change(asha, OWNER_PASSWORD, NEXT);

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('WRONG_CURRENT_PASSWORD');
    expect(await loginStatus(app, 'asha', 'reset-pass-9')).toBe(200);
    expect(await loginStatus(app, 'asha', NEXT)).toBe(401);
    expect((await asha.get('/me')).statusCode).toBe(401);
    expect(await activityTypes(shopId)).toEqual([]);
  });

  it('commits nothing when the log entry fails: old password, other sessions and the forced flag are unchanged', async () => {
    const { shopId } = await seedShop('bakers');
    await seedStaff(shopId, { userId: 'asha', mustChangePassword: true });
    const app = await newApp();
    const first = await loginAs(app, 'bakers', 'asha');
    const second = await loginAs(app, 'bakers', 'asha');
    vi.mocked(logActivity).mockRejectedValueOnce(new Error('insert failed'));

    const res = await change(first, OWNER_PASSWORD, NEXT);

    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL');
    expect(await loginStatus(app, 'asha', OWNER_PASSWORD)).toBe(200);
    expect(await loginStatus(app, 'asha', NEXT)).toBe(401);
    expect((await second.get('/me')).statusCode).toBe(200);
    expect((await first.get('/me')).json().user.mustChangePassword).toBe(true);
    expect(await activityTypes(shopId)).toEqual([]);
  });
});

// Holds all three global hash slots until release() is called.
function holdAllSlots(): { release: () => void; done: Promise<unknown> } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { release, done: Promise.all([0, 1, 2].map(() => withHashSlot(() => gate))) };
}

describe('POST /me/password while every hash slot is busy', () => {
  it('checks the current password in a slot: a wrong one gets 503 BUSY, not WRONG_CURRENT_PASSWORD, and a right one gets 503 and changes nothing', async () => {
    await seedShop('bakers');
    const app = await newApp();
    const client = await loginAs(app, 'bakers', 'owner');
    const held = holdAllSlots();
    try {
      const wrong = await change(client, 'wrong-password-9', NEXT);
      expect(wrong.statusCode).toBe(503);
      expect(wrong.json().error.code).toBe('BUSY');
      const right = await change(client, OWNER_PASSWORD, NEXT);
      expect(right.statusCode).toBe(503);
      expect(right.json().error.code).toBe('BUSY');
    } finally {
      held.release();
      await held.done;
    }
    expect(await loginStatus(app, 'owner', OWNER_PASSWORD)).toBe(200);
  }, 60_000);
});
