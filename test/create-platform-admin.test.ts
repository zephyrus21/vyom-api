import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { auth } from '../src/auth/better-auth.ts';
import { createLogin, hashPassword, passwordMatches } from '../src/auth/credentials.ts';
import { closeDb, withPlatform } from '../src/db/client.ts';
import { asSuperuser, resetDb, seedPlatformAdmin, sessionsFor } from './helpers.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/create-platform-admin.ts', import.meta.url));

// Runs the script as a child process against the test database, feeding it the given standard input.
function run(args: string[], stdin: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: process.env });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    child.stdin.end(stdin);
  });
}

async function signsIn(email: string, password: string): Promise<boolean> {
  try {
    await auth.api.signInEmail({ body: { email, password } });
    return true;
  } catch {
    return false;
  }
}

async function credentialRow(email: string): Promise<{ authUserId: string; hash: string } | undefined> {
  const [row] = await asSuperuser(
    "select u.id as auth_user_id, a.password as hash from auth_user u join auth_account a on a.user_id = u.id and a.provider_id = 'credential' where u.email = $1",
    [email],
  );
  return row ? { authUserId: row.auth_user_id as string, hash: row.hash as string } : undefined;
}

afterAll(async () => {
  await closeDb();
});

beforeEach(resetDb);

describe('pnpm create-platform-admin <email> <name>', () => {
  it('names the reset command when the address already exists', async () => {
    const first = await run(['ops@example.com', 'Ops'], 'First-Pass-1\n');
    expect(first.code, first.err).toBe(0);
    expect(first.out).toContain('Created platform admin ops@example.com.');

    const again = await run(['ops@example.com', 'Ops'], 'Second-Pass-2\n');
    expect(again.code).toBe(1);
    expect(again.err).toContain('pnpm create-platform-admin --reset ops@example.com');
    expect(again.out + again.err).not.toContain('Second-Pass-2');
  }, 30_000);
});

describe('pnpm create-platform-admin --reset <email>', () => {
  it('sets a new password, ends every session the admin has, and logs it', async () => {
    await seedPlatformAdmin('forgot@example.com', 'Old-Password-1');
    const { authUserId } = (await credentialRow('forgot@example.com'))!;
    expect(await signsIn('forgot@example.com', 'Old-Password-1')).toBe(true);
    expect(await sessionsFor(authUserId)).toBe(1);

    const reset = await run(['--reset', 'forgot@example.com'], 'New-Password-2\n');
    expect(reset.code, reset.err).toBe(0);
    expect(reset.out).toContain('Reset the password for platform admin forgot@example.com.');

    expect(await sessionsFor(authUserId)).toBe(0);
    expect(await signsIn('forgot@example.com', 'Old-Password-1')).toBe(false);
    expect(await passwordMatches(authUserId, 'New-Password-2', null)).not.toBeNull();
    const logs = await asSuperuser("select action from platform_log where action like 'reset platform admin%'");
    expect(logs.map((r) => r.action)).toEqual(['reset platform admin password and ended sessions']);
  }, 30_000);

  it('refuses an address that is not a platform admin, and changes nothing', async () => {
    await withPlatform(async (tx) =>
      createLogin(tx, { email: 'plain@example.com', name: 'Plain', password: await hashPassword('Plain-Pass-1', null) }),
    );
    const before = await credentialRow('plain@example.com');
    const reset = await run(['--reset', 'plain@example.com'], 'Takeover-Pass-9\n');
    expect(reset.code).toBe(1);
    expect(reset.err).toContain('is not a platform admin');
    expect(await credentialRow('plain@example.com')).toEqual(before);
    expect(await signsIn('plain@example.com', 'Takeover-Pass-9')).toBe(false);
    expect(await signsIn('plain@example.com', 'Plain-Pass-1')).toBe(true);
  }, 30_000);

  it('refuses an unknown address without creating a login', async () => {
    const reset = await run(['--reset', 'nobody@example.com'], 'Any-Pass-123\n');
    expect(reset.code).toBe(1);
    expect(reset.err).toContain('is not a platform admin');
    expect(await credentialRow('nobody@example.com')).toBeUndefined();
  }, 30_000);

  it('refuses a new password that is too short, and changes nothing', async () => {
    await seedPlatformAdmin('short@example.com', 'Keep-This-Pass-1');
    const before = await credentialRow('short@example.com');
    const reset = await run(['--reset', 'short@example.com'], 'short\n');
    expect(reset.code).toBe(1);
    expect(await credentialRow('short@example.com')).toEqual(before);
  }, 30_000);
});

describe('the hidden password prompt', () => {
  it('switches echo off before it writes the prompt, so a key typed at once cannot show', async () => {
    // No pseudo-terminal here: a preload makes standard input look like one and records the echo switch.
    const dir = mkdtempSync(join(tmpdir(), 'vyom-tty-'));
    const preload = join(dir, 'fake-tty.mjs');
    writeFileSync(
      preload,
      "Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });\n" +
        "process.stdin.setRawMode = (on) => { process.stderr.write('[echo off=' + on + ']'); };\n",
    );
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, SCRIPT, 'hidden@example.test', 'Hidden'], {
      env: process.env,
    });
    let err = '';
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.stdout.on('data', () => undefined);
    const waitFor = async (text: string) => {
      for (let i = 0; i < 1000 && !err.includes(text); i++) await new Promise((r) => setTimeout(r, 10));
      expect(err, `prompt ${text}`).toContain(text);
    };
    const closed = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? -1)));
    await waitFor('Password (typing is hidden)');
    child.stdin.write('a-long-enough-password\n');
    await waitFor('Type the password again');
    child.stdin.end('a-long-enough-password\n');
    expect(await closed).toBe(0);
    expect(err.indexOf('[echo off=true]'), 'echo switched off').toBeGreaterThanOrEqual(0);
    expect(err.indexOf('[echo off=true]')).toBeLessThan(err.indexOf('Password (typing is hidden)'));
  }, 30_000);
});
