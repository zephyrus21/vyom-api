import { Writable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { ROW_LOCK } from '../src/auth/credentials.ts';
import { appPool, authDb, authPool, busyReason, closeDb, isBusy, platformPool, withPlatform, withShop, type Tx } from '../src/db/client.ts';
import { AppError } from '../src/shared/errors.ts';
import { shop } from '../src/db/schema.ts';
import { config } from '../src/config.ts';
import {
  OWNER_PASSWORD,
  asSuperuser,
  loginAs,
  openReset,
  resetDb,
  seedShop,
  sessionsFor,
  sleep,
} from './helpers.ts';

// The 55P03 lock timeout, 57014 statement timeout and 25P03 idle-in-transaction end: the codes the pools can raise.
const LIMITS = { lock_timeout: '5s', statement_timeout: '15s', idle_in_transaction_session_timeout: '15s' };

async function buildTestApp(logs: string[] = []): Promise<App> {
  const logStream = new Writable({
    write(chunk, _enc, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  return buildApp({ logStream });
}

async function showLimits(tx: Tx): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(LIMITS)) {
    const rows = (await tx.execute(sql.raw(`show ${name}`))) as unknown as { rows: { [k: string]: string }[] };
    out[name] = Object.values(rows.rows[0])[0];
  }
  return out;
}

afterAll(async () => {
  await closeDb();
});

describe('time limits on every pool', () => {
  beforeEach(resetDb);

  it('sets lock, statement and idle-transaction limits on the shop, platform and auth pools', async () => {
    const { shopId } = await seedShop('limits');
    expect(await withShop(shopId, showLimits)).toEqual(LIMITS);
    expect(await withPlatform(showLimits)).toEqual(LIMITS);
    const auth = await authDb.transaction(showLimits);
    expect(auth).toEqual(LIMITS);
  });

  it('leaves the migration connection string without the limits', async () => {
    const client = new pg.Client({ connectionString: config.MIGRATION_DATABASE_URL });
    await client.connect();
    try {
      const { rows } = await client.query('show lock_timeout');
      expect(rows[0].lock_timeout).toBe('0');
    } finally {
      await client.end();
    }
  });

  it('keeps the process and the pool alive when Postgres ends a connection in the middle of a transaction', async () => {
    const { shopId } = await seedShop('terminated');
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', onUncaught);
    try {
      await expect(
        withShop(shopId, async (tx) => {
          const [{ pid }] = (await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as { pid: number }[];
          await asSuperuser('select pg_terminate_backend($1)', [pid]);
          await sleep(200);
          await tx.execute(sql`select 1`);
        }),
      ).rejects.toThrow();
      await sleep(100);
      // The pool hands out a fresh connection and still works.
      const [{ name }] = await withShop(shopId, (tx) => tx.select({ name: shop.name }).from(shop).where(eq(shop.id, shopId)));
      expect(name).toBe('terminated');
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(uncaught).toEqual([]);
  });
});

describe('BUSY: the time limits reach the caller as one busy answer', () => {
  beforeEach(resetDb);

  it('answers 503 BUSY when a write waits on a held shop lock for longer than the lock timeout', async () => {
    const logs: string[] = [];
    const app = await buildTestApp(logs);
    const { shopId } = await seedShop('stuck');
    const owner = await loginAs(app, 'stuck', 'owner');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const locked = new Promise<void>((resolve) => (held = resolve));
    const holder = withShop(shopId, async (tx) => {
      await tx.select({ id: shop.id }).from(shop).where(eq(shop.id, shopId)).for(ROW_LOCK);
      held();
      await gate;
    });
    try {
      await locked;
      const started = Date.now();
      const reply = await owner.patch('/shop', { name: 'Waiting' });
      expect(reply.statusCode).toBe(503);
      expect(reply.json().error).toEqual({ code: 'BUSY', message: 'Vyom is busy right now. Please try again in a moment.' });
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      release();
      await holder;
    }
    // Logged as a failure, with the code, and without the statement or its parameters.
    const line = logs.join('').split('\n').find((l) => l.includes('database busy'));
    expect(line, 'a busy failure is logged').toBeDefined();
    expect(line).not.toContain('Waiting');
    expect(line).not.toMatch(/update|select/i);
    // A database busy failure is not a share refusal, so the share warning is not logged for it.
    expect(logs.join('')).not.toContain('shop share full');
    await app.close();
  }, 30_000);

  it('recognises the statement and idle-transaction endings, and the pool connect timeout', async () => {
    const { shopId } = await seedShop('endings');
    const slow = await withShop(shopId, async (tx) => {
      await tx.execute(sql`set local statement_timeout = '1ms'`);
      await tx.execute(sql`select pg_sleep(0.2)`);
    }).catch((e: unknown) => e);
    expect(isBusy(slow), 'statement timeout').toBe(true);
    const idle = await withShop(shopId, async (tx) => {
      await tx.execute(sql`set local idle_in_transaction_session_timeout = '100ms'`);
      await sleep(400);
      await tx.execute(sql`select 1`);
    }).catch((e: unknown) => e);
    expect(isBusy(idle), 'idle in transaction').toBe(true);
    expect(isBusy(new Error('some other failure'))).toBe(false);
    expect(isBusy(Object.assign(new Error('unique'), { code: '23505' }))).toBe(false);
  });

  it('recognises the pool connect timeout that pg-pool really throws', async () => {
    const small = new pg.Pool({ connectionString: config.DATABASE_URL, max: 1, connectionTimeoutMillis: 100 });
    try {
      const held = await small.connect();
      const error = await small.connect().then(
        () => undefined,
        (e: unknown) => e,
      );
      held.release();
      expect(error).toBeInstanceOf(Error);
      expect(isBusy(error)).toBe(true);
    } finally {
      await small.end();
    }
  });

  it('answers BUSY at login and leaves no session behind', async () => {
    const app = await buildTestApp();
    const { shopId, authUserId } = await seedShop('busy-login');
    const before = await sessionsFor(authUserId);
    expect(before).toBe(0);
    const reset = openReset(authUserId, 'reset-while-busy-1');
    await reset.started;
    let reply;
    try {
      reply = await app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { 'x-proxy-secret': config.PROXY_SECRET, 'x-client-ip': '10.99.0.1' },
        payload: { slug: 'busy-login', userId: 'owner', password: OWNER_PASSWORD },
      });
    } finally {
      reset.release();
      await reset.done.catch(() => undefined);
    }
    expect(reply.statusCode).toBe(503);
    expect(reply.json().error.code).toBe('BUSY');
    expect(await sessionsFor(authUserId)).toBe(0);
    expect(shopId).toBeDefined();
    await app.close();
  }, 30_000);
});

type Query = (...args: unknown[]) => unknown;
const clientProto = pg.Client.prototype as unknown as { query: Query };

// Ends the connection that sends the first statement of `role` matching `when`, the way the server would: its
// backend is terminated, the client is given time to notice, and then the statement runs on the dead connection.
// Returns a function that restores the driver and reports how many cuts were not used.
function endConnectionBefore(role: string, when: (text: string) => boolean, times: number): () => number {
  const original = clientProto.query;
  let left = times;
  clientProto.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    const text = typeof first === 'string' ? first : (first?.text ?? '');
    if (left === 0 || this.user !== role || !when(text)) return original.apply(this, args);
    left -= 1;
    const pid = (this as unknown as { processID: number }).processID;
    return (async () => {
      await asSuperuser('select pg_terminate_backend($1)', [pid]);
      await sleep(100);
      return original.apply(this, args);
    })();
  };
  return () => {
    clientProto.query = original;
    return left;
  };
}

const checkedOut = (pool: pg.Pool): number => pool.totalCount - pool.idleCount;

// Makes the first matching statement of `role` fail with the error, as the server would for a refused start-up option.
function failBefore(role: string, when: (text: string) => boolean, make: () => Error): () => void {
  const original = clientProto.query;
  clientProto.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    const text = typeof first === 'string' ? first : (first?.text ?? '');
    if (this.user !== role || !when(text)) return original.apply(this, args);
    return Promise.reject(make());
  };
  return () => {
    clientProto.query = original;
  };
}
const roleOf = (url: string): string => new URL(url).username;

describe('a lost connection gives its pool slot back', () => {
  beforeEach(resetDb);

  it.each([
    ['at begin', (text: string) => text === 'begin'],
    ['in the middle of the work', (text: string) => /^select/i.test(text) && !text.includes('set_config')],
    ['at commit', (text: string) => text === 'commit'],
  ])('keeps the shop pool whole when the connection is lost %s, more times than it has connections', async (_label, when) => {
    const app = await buildTestApp();
    await seedShop('lost-conn');
    const owner = await loginAs(app, 'lost-conn', 'owner');
    const stop = endConnectionBefore(roleOf(config.DATABASE_URL), when, 12);
    let unused = -1;
    try {
      for (let i = 0; i < 12; i++) {
        const reply = await owner.patch('/shop', { name: 'Cut short' });
        expect(reply.statusCode, `request ${i}`).toBe(503);
        expect(reply.json().error.code).toBe('BUSY');
      }
    } finally {
      unused = stop();
    }
    expect(unused, 'cuts not used').toBe(0);
    expect(checkedOut(appPool), 'connections still checked out').toBe(0);
    const started = Date.now();
    const reply = await owner.patch('/shop', { name: 'Cut short' });
    expect(reply.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    await app.close();
  }, 60_000);

  it('keeps the platform and auth pools whole too, including transactions Better Auth starts', async () => {
    const { shopId } = await seedShop('three-pools');
    const cases = [
      { role: roleOf(config.DATABASE_URL), pool: appPool, run: () => withShop(shopId, async () => 1) },
      { role: roleOf(config.PLATFORM_DATABASE_URL), pool: platformPool, run: () => withPlatform(async () => 1) },
      { role: roleOf(config.AUTH_DATABASE_URL), pool: authPool, run: () => authDb.transaction(async () => 1) },
    ];
    for (const c of cases) {
      const stop = endConnectionBefore(c.role, (text) => text === 'begin', 12);
      let unused = -1;
      const errors: unknown[] = [];
      try {
        for (let i = 0; i < 12; i++) errors.push(await c.run().then(() => undefined, (e: unknown) => e));
      } finally {
        unused = stop();
      }
      expect(unused, `${c.role} cuts not used`).toBe(0);
      expect(errors.every((e) => isBusy(e)), `${c.role} errors are busy`).toBe(true);
      expect(checkedOut(c.pool), `${c.role} connections still checked out`).toBe(0);
      expect(await c.run(), `${c.role} works again`).toBe(1);
    }
  }, 60_000);

  it('answers BUSY, and drops the new session, when the shop user lookup loses its connection after a correct password', async () => {
    const app = await buildTestApp();
    const { authUserId } = await seedShop('lookup-lost');
    const stop = endConnectionBefore(roleOf(config.AUTH_DATABASE_URL), (text) => text.includes('"app_user"'), 1);
    let reply;
    try {
      reply = await app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: { 'x-proxy-secret': config.PROXY_SECRET, 'x-client-ip': '10.99.0.2' },
        payload: { slug: 'lookup-lost', userId: 'owner', password: OWNER_PASSWORD },
      });
    } finally {
      stop();
    }
    expect(reply.statusCode).toBe(503);
    expect(reply.json().error.code).toBe('BUSY');
    expect(await sessionsFor(authUserId)).toBe(0);
    await app.close();
  }, 30_000);
});

describe('the codes Postgres sends when it ends a connection', () => {
  it('recognises a deadlock (40P01) as busy', () => {
    expect(isBusy(Object.assign(new Error('deadlock detected'), { code: '40P01' }))).toBe(true);
  });

  it('recognises 57P01, 57P02, 57P03 and the 08 class as busy', () => {
    for (const code of ['57P01', '57P02', '57P03', '08000', '08003', '08006']) {
      expect(isBusy(Object.assign(new Error('terminated'), { code })), code).toBe(true);
    }
  });
});

describe('the connection timeout', () => {
  it('gives a checkout 5 seconds before the pool reports it busy, on every pool', () => {
    for (const pool of [appPool, platformPool, authPool]) {
      expect(pool.options.connectionTimeoutMillis).toBe(5000);
    }
  });
});

describe('pool sizes and the fair share per shop', () => {
  beforeEach(resetDb);

  it('sizes each pool from its variable', () => {
    expect(appPool.options.max).toBe(config.APP_POOL_MAX);
    expect(authPool.options.max).toBe(config.AUTH_POOL_MAX);
    expect(platformPool.options.max).toBe(config.PLATFORM_POOL_MAX);
  });

  it('answers 200 to a second shop while the first shop has filled its share, and tries to take every connection', async () => {
    const app = await buildTestApp();
    const { shopId: busyShop } = await seedShop('fair-a');
    await seedShop('fair-b');
    const other = await loginAs(app, 'fair-b', 'owner');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    let shareFilled!: () => void;
    const filled = new Promise<void>((resolve) => (shareFilled = resolve));
    // One call per pooled connection: only the shop's share runs, the rest wait for their turn.
    const holders = Array.from({ length: config.APP_POOL_MAX }, () =>
      withShop(busyShop, async () => {
        if (++started === config.SHOP_POOL_MAX) shareFilled();
        await gate;
      }),
    );
    try {
      // A holder that fails must fail the test, not leave it waiting for a share that never fills.
      await Promise.race([filled, Promise.all(holders)]);
      const reply = await other.get('/me');
      expect(reply.statusCode).toBe(200);
    } finally {
      release();
      await Promise.allSettled(holders);
    }
    await app.close();
  }, 30_000);

  it('answers BUSY, after about 5 seconds, to a request that waits for its shop\'s share', async () => {
    const logs: string[] = [];
    const app = await buildTestApp(logs);
    const { shopId } = await seedShop('share-full');
    const owner = await loginAs(app, 'share-full', 'owner');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    let shareFilled!: () => void;
    const filled = new Promise<void>((resolve) => (shareFilled = resolve));
    const holders = Array.from({ length: config.SHOP_POOL_MAX }, () =>
      withShop(shopId, async () => {
        if (++started === config.SHOP_POOL_MAX) shareFilled();
        await gate;
      }),
    );
    try {
      // A holder that fails must fail the test, not leave it waiting for a share that never fills.
      await Promise.race([filled, Promise.all(holders)]);
      const began = Date.now();
      const reply = await owner.get('/me');
      const waited = Date.now() - began;
      expect(reply.statusCode).toBe(503);
      expect(reply.json().error.code).toBe('BUSY');
      expect(waited).toBeGreaterThanOrEqual(4_900);
      expect(waited).toBeLessThan(10_000);
      const lines = logs.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      const warnings = lines.filter((line) => line.reason === 'shop share full');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].level).toBe(40);
      // Only the fields every request line already carries, plus the reason.
      expect(Object.keys(warnings[0]).sort()).toEqual(['clientIp', 'hostname', 'level', 'msg', 'pid', 'reason', 'reqId', 'time']);
    } finally {
      release();
      await Promise.all(holders);
    }
    await app.close();
  }, 30_000);
});

describe('leftover points from stage 1', () => {
  beforeEach(resetDb);

  it('answers 500 INTERNAL, not BUSY, when the server refuses the start-up options (08P01), and logs the code', async () => {
    const logs: string[] = [];
    const app = await buildTestApp(logs);
    await seedShop('options-refused');
    const owner = await loginAs(app, 'options-refused', 'owner');
    const stop = failBefore(roleOf(config.DATABASE_URL), (text) => text.includes('set_config'), () =>
      Object.assign(new Error('unrecognized configuration parameter'), { code: '08P01' }),
    );
    let reply;
    try {
      reply = await owner.get('/me');
    } finally {
      stop();
    }
    expect(reply.statusCode).toBe(500);
    expect(reply.json().error.code).toBe('INTERNAL');
    const output = logs.join('');
    const line = output.split('\n').find((l) => l.includes('request failed'));
    expect(line).toContain('08P01');
    expect(output).not.toContain('database busy');
    await app.close();
  });

  it('logs the reason for a busy failure: the code, or the matched message when there is no code', async () => {
    const logs: string[] = [];
    const app = await buildTestApp(logs);
    await seedShop('reasons');
    const owner = await loginAs(app, 'reasons', 'owner');
    const stop = failBefore(roleOf(config.DATABASE_URL), (text) => text.includes('set_config'), () =>
      Object.assign(new Error('the server ended the connection'), { code: '57P01' }),
    );
    try {
      expect((await owner.get('/me')).statusCode).toBe(503);
    } finally {
      stop();
    }
    const stopMessage = failBefore(roleOf(config.DATABASE_URL), (text) => text.includes('set_config'), () =>
      new Error('Connection terminated unexpectedly'),
    );
    try {
      expect((await owner.get('/me')).statusCode).toBe(503);
    } finally {
      stopMessage();
    }
    const output = logs.join('');
    expect(output).toContain('"reason":"57P01"');
    expect(output).toContain('"reason":"Connection terminated unexpectedly"');
    await app.close();
  });

  it('answers BUSY when the database refuses connections, and the log reason is the code', async () => {
    const refused = new pg.Pool({ connectionString: 'postgres://vyom_app:x@127.0.0.1:1/vyom', connectionTimeoutMillis: 1000 });
    const error = await refused.query('select 1').then(
      () => undefined,
      (e: unknown) => e,
    );
    await refused.end();
    expect(busyReason(error)).toBe('ECONNREFUSED');
  });

  it('answers BUSY when the database host cannot be found', () => {
    expect(isBusy(Object.assign(new Error('getaddrinfo ENOTFOUND db'), { code: 'ENOTFOUND' }))).toBe(true);
  });

  it('destroys a connection whose transaction fails with an error that is not an AppError, and keeps one after an AppError', async () => {
    const { shopId } = await seedShop('destroy');
    let inside = 0;
    const plain = await withShop(shopId, async () => {
      inside = appPool.totalCount;
      throw new Error('plain failure');
    }).catch((e: unknown) => e);
    expect((plain as Error).message).toBe('plain failure');
    expect(appPool.totalCount).toBe(inside - 1);

    let insideApp = 0;
    await withShop(shopId, async () => {
      insideApp = appPool.totalCount;
      throw new AppError('NOT_FOUND');
    }).catch(() => undefined);
    expect(appPool.totalCount).toBe(insideApp);
  });
});
