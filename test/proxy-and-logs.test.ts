import { Writable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { config } from '../src/config.ts';

async function appWithLogs(): Promise<{ app: App; lines: () => Record<string, unknown>[] }> {
  const chunks: string[] = [];
  const logStream = new Writable({
    write(chunk, _enc, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  const app = await buildApp({ logStream });
  return {
    app,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

afterAll(async () => {
  await closeDb();
});

describe('a call with the wrong proxy secret', () => {
  it('is refused with BAD_PROXY_SECRET and 403, and a neutral message', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/shop',
      headers: { 'x-proxy-secret': 'not-the-secret-at-all' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toEqual({ code: 'BAD_PROXY_SECRET', message: 'Something went wrong. Please try again.' });
    await app.close();
  });

  it('is refused with BAD_PROXY_SECRET when the header is present but empty', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/shop', headers: { 'x-proxy-secret': '' } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('BAD_PROXY_SECRET');
    await app.close();
  });

  it('keeps 401 UNAUTHENTICATED for a call that carries no secret at all', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/shop' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
    await app.close();
  });

  it('does not reveal the secret in any reply or log line', async () => {
    const { app, lines } = await appWithLogs();
    const res = await app.inject({ method: 'GET', url: '/shop', headers: { 'x-proxy-secret': 'wrong-value-here' } });
    expect(res.body).not.toContain(config.PROXY_SECRET);
    expect(JSON.stringify(lines())).not.toContain(config.PROXY_SECRET);
    await app.close();
  });
});

describe('the client address in request logs', () => {
  it('logs clientIp on the incoming and completed lines, and no query string', async () => {
    const { app, lines } = await appWithLogs();
    await app.inject({
      method: 'GET',
      url: '/health?token=abc123secret',
      headers: { 'x-proxy-secret': config.PROXY_SECRET, 'x-client-ip': '203.0.113.7' },
    });
    const logged = lines().filter((l) => l.msg === 'incoming request' || l.msg === 'request completed');
    expect(logged.map((l) => l.msg)).toEqual(['incoming request', 'request completed']);
    for (const line of logged) {
      expect(line.clientIp, String(line.msg)).toBe('203.0.113.7');
    }
    expect(JSON.stringify(lines())).not.toContain('abc123secret');
    expect(JSON.stringify(lines())).not.toContain('token=');
    await app.close();
  });
});

describe('a client address the caller claims', () => {
  it('is not logged unless the proxy secret is right; the socket address is logged instead', async () => {
    const { app, lines } = await appWithLogs();
    await app.inject({ method: 'GET', url: '/shop', headers: { 'x-client-ip': '8.8.8.8' } });
    await app.inject({
      method: 'GET',
      url: '/shop',
      headers: { 'x-proxy-secret': 'not-the-secret', 'x-client-ip': '8.8.8.8' },
    });
    expect(JSON.stringify(lines())).not.toContain('8.8.8.8');
    const logged = lines().filter((l) => l.msg === 'incoming request' || l.msg === 'request completed');
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line.clientIp, String(line.msg)).toBe('127.0.0.1');
    await app.close();
  });
});
