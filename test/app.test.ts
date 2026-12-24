import { Writable } from 'node:stream';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError, buildApp } from '../src/app.ts';
import { logActivity, logPlatform } from '../src/audit.ts';
import { config } from '../src/config.ts';
import { appPool, closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { activityLog, platformLog } from '../src/db/schema.ts';
import { ERROR_MESSAGES } from '../src/shared/errors.ts';
import { createShopBody } from '../src/shared/schemas.ts';
import { resetDb, seedShop } from './helpers.ts';

const SECRET = config.PROXY_SECRET;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_HEADER = { 'x-proxy-secret': SECRET };

type Built = Awaited<ReturnType<typeof buildApp>>;

const built: Built[] = [];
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

// The parsed log lines captured by the current sink, one object per line.
function logRecords(): Record<string, any>[] {
  return logs.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// Each test gets its own app and log capture. Routes are added after buildApp, as later tasks will.
async function appWithRoutes(): Promise<Built> {
  const app = await buildApp({ logStream: logSink() });
  built.push(app);

  app.get('/ping', { config: { access: 'public' } }, async () => ({ ok: true }));
  app.get('/ip', { config: { access: 'public' } }, async (req) => ({ ip: req.clientIp }));
  app.get('/items/:id', { config: { access: 'public' } }, async () => ({ ok: true }));
  app.post('/shop', { config: { access: 'public' }, schema: { body: createShopBody } }, async () => ({ ok: true }));
  app.get('/boom', { config: { access: 'public' } }, async () => {
    throw new Error('db password is x');
  });
  app.get('/db-boom', { config: { access: 'public' } }, async () => {
    throw Object.assign(new Error('Failed query: select $1\nparams: secret-param-9876'), {
      cause: Object.assign(new Error('duplicate key value'), {
        code: '23505',
        constraint: 'app_user_pkey',
        table: 'app_user',
      }),
    });
  });
  // A message that looks like a stack frame, with a value after it, must not reach the log.
  app.get('/frame-boom', { config: { access: 'public' } }, async () => {
    throw new Error('Failed query\n    at secret-frame-5555 (fake:1:1)');
  });
  app.get('/status-boom', { config: { access: 'public' } }, async () => {
    throw Object.assign(new Error('Better Auth failed'), { statusCode: 401 });
  });
  app.get('/null-boom', { config: { access: 'public' } }, async () => {
    throw null;
  });
  app.get('/app-error', { config: { access: 'public' } }, async () => {
    throw new AppError('NOT_FOUND');
  });
  app.get('/app-error-details', { config: { access: 'public' } }, async () => {
    throw new AppError('HSN_MISSING', undefined, { products: ['Tea'] });
  });
  app.get('/bad-shape', {
    config: { access: 'public' },
    schema: { response: { 200: z.object({ id: z.uuid() }) } },
  }, async () => ({ id: 'not-a-uuid' }));

  return app;
}

beforeEach(resetDb);

afterEach(async () => {
  await Promise.all(built.splice(0).map((app) => app.close()));
});

afterAll(closeDb);

describe('proxy secret', () => {
  it('returns 401 UNAUTHENTICATED without the secret', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/ping' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toEqual({ code: 'UNAUTHENTICATED', message: ERROR_MESSAGES.UNAUTHENTICATED });
  });

  it('returns 403 BAD_PROXY_SECRET for a wrong secret, including one of a different length, without throwing', async () => {
    const app = await appWithRoutes();
    for (const value of ['wrong', SECRET + 'extra', SECRET.slice(1)]) {
      const res = await app.inject({ method: 'GET', url: '/ping', headers: { 'x-proxy-secret': value } });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('BAD_PROXY_SECRET');
    }
  });

  it('lets a request with the right secret through', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/ping', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('serves GET /health without the secret', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('exempts only the GET /health route, not other methods or paths under it', async () => {
    const app = await appWithRoutes();
    for (const [method, url] of [['POST', '/health'], ['GET', '/health/anything'], ['GET', '/healthz']] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode).toBe(401);
    }
  });

  it('requires the secret on unknown URLs, and returns NOT_FOUND once it is sent', async () => {
    const app = await appWithRoutes();
    const without = await app.inject({ method: 'GET', url: '/nope' });
    expect(without.statusCode).toBe(401);

    const withSecret = await app.inject({ method: 'GET', url: '/nope', headers: SECRET_HEADER });
    expect(withSecret.statusCode).toBe(404);
    expect(withSecret.json().error.code).toBe('NOT_FOUND');
  });

  it('checks the secret on a malformed URL, which Fastify rejects before routing', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/%' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: { code: 'UNAUTHENTICATED', message: ERROR_MESSAGES.UNAUTHENTICATED },
      requestId: expect.stringMatching(UUID),
    });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers a malformed or over-long URL with the secret in the standard body, without echoing the URL', async () => {
    const app = await appWithRoutes();
    const cases = [
      { url: '/%zz', status: 400 },
      { url: `/items/${'a'.repeat(120)}`, status: 414 },
    ];
    for (const { url, status } of cases) {
      const res = await app.inject({ method: 'GET', url, headers: SECRET_HEADER });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({
        error: { code: 'VALIDATION', message: 'We could not read that request. Please try again.' },
        requestId: expect.stringMatching(UUID),
      });
      expect(res.body).not.toContain('%zz');
      expect(res.body).not.toContain('aaaa');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('routes and headers', () => {
  it('throws when a route is registered without access', async () => {
    const app = await appWithRoutes();
    // @ts-expect-error access is required by the type, and must also fail at runtime
    expect(() => app.get('/no-access', { config: {} }, async () => ({}))).toThrow(/access/);
  });

  it('does not break on the automatic HEAD route for a GET route', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'HEAD', url: '/ping', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(200);
  });

  it('sets nosniff and no-store on every response, including errors', async () => {
    const app = await appWithRoutes();
    for (const headers of [{}, SECRET_HEADER]) {
      const res = await app.inject({ method: 'GET', url: '/ping', headers });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('keeps a cache-control a route sets itself, and gives no-store to the rest and to errors', async () => {
    const app = await appWithRoutes();
    app.get('/cached', { config: { access: 'public' } }, async (_req, reply) => {
      reply.header('cache-control', 'public, max-age=60');
      return { ok: true };
    });
    app.get('/cached-then-fail', { config: { access: 'public' } }, async (_req, reply) => {
      reply.header('cache-control', 'public, max-age=60');
      throw new AppError('NOT_FOUND');
    });

    const cached = await app.inject({ method: 'GET', url: '/cached', headers: SECRET_HEADER });
    const plain = await app.inject({ method: 'GET', url: '/ping', headers: SECRET_HEADER });
    const failed = await app.inject({ method: 'GET', url: '/cached-then-fail', headers: SECRET_HEADER });

    expect(cached.headers['cache-control']).toBe('public, max-age=60');
    expect(plain.headers['cache-control']).toBe('no-store');
    expect(failed.statusCode).toBe(404);
    expect(failed.headers['cache-control']).toBe('no-store');
  });
});

describe('client errors', () => {
  const shop = {
    name: 'Bakers',
    slug: 'bakers-theory',
    branch: { name: 'Main', code: 'MN' },
    owner: { name: 'Owner', userId: 'owner', password: 'long-enough-pw' },
  };

  it('returns 400 VALIDATION naming the field and using our plain message', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: SECRET_HEADER,
      payload: { ...shop, name: '' },
    });
    expect(res.statusCode).toBe(400);
    const { error } = res.json();
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toBe('name: Please enter a name.');
    expect(error.message).not.toMatch(/\^|\[|\\|ZodError|expected/);
  });

  it('names nested fields with a dotted path', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: SECRET_HEADER,
      payload: { ...shop, owner: { ...shop.owner, password: 'short' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('owner.password: Passwords need at least 8 characters.');
  });

  it('replaces Zod defaults for a missing value with plain text', async () => {
    const app = await appWithRoutes();
    const { name: _omitted, ...withoutName } = shop;
    const res = await app.inject({ method: 'POST', url: '/shop', headers: SECRET_HEADER, payload: withoutName });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('name: This is required.');
  });

  it('replaces Zod defaults for a wrong type with plain text', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: SECRET_HEADER,
      payload: { ...shop, name: 123 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('name: This value is not valid.');
  });

  it('does not echo an unknown key, and says the request has a field we do not recognise', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: SECRET_HEADER,
      payload: { ...shop, sneakyKey: 'value' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe("This request has a field we don't recognise.");
    expect(res.body).not.toContain('sneakyKey');
  });

  it('turns malformed JSON into a 400 VALIDATION response with a plain message', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: { ...SECRET_HEADER, 'content-type': 'application/json' },
      payload: '{"name":',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: { code: 'VALIDATION', message: 'We could not read that request. Please try again.' },
      requestId: expect.stringMatching(UUID),
    });
  });

  it('turns an unsupported content type into a 415 VALIDATION response', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: { ...SECRET_HEADER, 'content-type': 'application/xml' },
      payload: '<x/>',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().error).toEqual({
      code: 'VALIDATION',
      message: 'We could not read that request. Please try again.',
    });
  });

  it('turns an oversized body into a 413 VALIDATION response that says it is too large', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: { ...SECRET_HEADER, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'x'.repeat(2 * 1024 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toEqual({ code: 'VALIDATION', message: 'That is too large to upload.' });
  });

  it('sends an AppError with its own status and message', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/app-error', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: { code: 'NOT_FOUND', message: ERROR_MESSAGES.NOT_FOUND },
      requestId: expect.stringMatching(UUID),
    });
  });

  it("puts an AppError's details in the error body", async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/app-error-details', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({ code: 'HSN_MISSING', message: ERROR_MESSAGES.HSN_MISSING, details: { products: ['Tea'] } });
  });
});

describe('unexpected errors', () => {
  it('returns 500 INTERNAL with a request id and without the error text', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/boom', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'INTERNAL', message: ERROR_MESSAGES.INTERNAL },
      requestId: expect.stringMatching(UUID),
    });
    expect(res.body).not.toContain('db password is x');
  });

  it('logs the failing request id and error name at level 50', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/boom', headers: SECRET_HEADER });
    const failure = logRecords().find((record) => record.level === 50);
    expect(failure).toBeDefined();
    expect(failure!.reqId).toBe(res.json().requestId);
    expect(failure!.err.name).toBe('Error');
    expect(JSON.stringify(failure)).not.toContain('db password is x');
  });

  it('keeps database query parameters out of the log, but keeps the constraint, table and code', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/db-boom', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(500);
    const failure = logRecords().find((record) => record.level === 50);
    expect(failure).toBeDefined();
    expect(failure!.reqId).toBe(res.json().requestId);
    expect(failure!.err.cause).toMatchObject({ code: '23505', constraint: 'app_user_pkey', table: 'app_user' });
    expect(logs.join('')).not.toContain('secret-param-9876');
  });

  it('keeps a value hidden inside a stack-like line of the message out of the log', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/frame-boom', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(500);
    expect(logs.join('')).not.toContain('secret-frame-5555');
    expect(logRecords().find((record) => record.level === 50)!.reqId).toBe(res.json().requestId);
  });

  it('treats an error with a numeric statusCode but no Fastify code as an internal error', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/status-boom', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toEqual({ code: 'INTERNAL', message: ERROR_MESSAGES.INTERNAL });
    expect(logRecords().some((record) => record.level === 50)).toBe(true);
  });

  it('returns 500 INTERNAL when a route throws null', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/null-boom', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toEqual({ code: 'INTERNAL', message: ERROR_MESSAGES.INTERNAL });
  });

  it('returns 500 INTERNAL when a response does not match its schema', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({ method: 'GET', url: '/bad-shape', headers: SECRET_HEADER });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toEqual({ code: 'INTERNAL', message: ERROR_MESSAGES.INTERNAL });
  });
});

describe('client ip', () => {
  it('uses a valid x-client-ip header', async () => {
    const app = await appWithRoutes();
    for (const ip of ['203.0.113.7', '2001:db8::1']) {
      const res = await app.inject({ method: 'GET', url: '/ip', headers: { ...SECRET_HEADER, 'x-client-ip': ip } });
      expect(res.json()).toEqual({ ip });
    }
  });

  it('falls back to the socket address for a missing or invalid header', async () => {
    const app = await appWithRoutes();
    for (const ip of [undefined, 'not-an-ip', '203.0.113.7, 10.0.0.1', '999.1.1.1']) {
      const res = await app.inject({
        method: 'GET',
        url: '/ip',
        headers: ip === undefined ? SECRET_HEADER : { ...SECRET_HEADER, 'x-client-ip': ip },
      });
      expect(res.json()).toEqual({ ip: '127.0.0.1' });
    }
  });
});

describe('logging', () => {
  it('does not log a request body, so a password in it never reaches the log', async () => {
    const app = await appWithRoutes();
    const res = await app.inject({
      method: 'POST',
      url: '/shop',
      headers: SECRET_HEADER,
      payload: {
        name: 'Bakers',
        slug: 'bakers-theory',
        branch: { name: 'Main', code: 'MN' },
        owner: { name: 'Owner', userId: 'owner', password: 'correct-horse-9' },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(logRecords().some((record) => record.msg === 'incoming request')).toBe(true);
    expect(logs.join('')).not.toContain('correct-horse-9');
  });

  it('does not log cookies, the proxy secret or the authorization header', async () => {
    const app = await appWithRoutes();
    await app.inject({
      method: 'GET',
      url: '/ping',
      headers: {
        'x-proxy-secret': SECRET,
        cookie: 'session=cookie-value-4411',
        authorization: 'Bearer auth-value-7722',
      },
    });
    expect(logRecords().some((record) => record.msg === 'incoming request')).toBe(true);
    const output = logs.join('');
    expect(output).not.toContain('cookie-value-4411');
    expect(output).not.toContain('auth-value-7722');
    expect(output).not.toContain(SECRET);
  });
});

describe('database pools', () => {
  it('listens for pool errors, so a dropped idle connection does not stop the process', () => {
    expect(appPool.listenerCount('error')).toBeGreaterThan(0);
  });
});

describe('audit helpers', () => {
  it('logActivity inserts inside the given transaction and disappears with it', async () => {
    const { shopId, branchId, ownerId } = await seedShop('audit-shop');
    const entry = { shopId, branchId, actor: ownerId, type: 'branch.created', notes: 'Main' };

    await expect(
      withShop(shopId, async (tx) => {
        await logActivity(tx, entry);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await withShop(shopId, (tx) => tx.select().from(activityLog))).toHaveLength(0);

    await withShop(shopId, (tx) => logActivity(tx, entry));
    const rows = await withShop(shopId, (tx) => tx.select().from(activityLog));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'branch.created', notes: 'Main', actor: ownerId });
  });

  it('logPlatform inserts inside the given transaction and disappears with it', async () => {
    const { shopId } = await seedShop('platform-audit-shop');
    // Platform admins are provisioned by the owner role, not the platform role, so create one the same way.
    const owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await owner.connect();
    const adminId = await owner
      .query<{ id: string }>(
        `with u as (insert into auth_user (name, email) values ('Admin', 'admin@example.test') returning id)
         insert into platform_admin (auth_user_id, name) select id, 'Admin' from u returning id`,
      )
      .then((r) => r.rows[0].id)
      .finally(() => owner.end());
    const entry = { actor: adminId, shopId, action: 'shop.suspended' };

    await expect(
      withPlatform(async (tx) => {
        await logPlatform(tx, entry);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await withPlatform((tx) => tx.select().from(platformLog))).toHaveLength(0);

    await withPlatform((tx) => logPlatform(tx, entry));
    const rows = await withPlatform((tx) => tx.select().from(platformLog));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'shop.suspended', shopId, actor: adminId });
  });
});
