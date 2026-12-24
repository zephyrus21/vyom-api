import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PUBLISHED_DEV_VALUES, parseConfig } from './config.ts';

// The values as .env.example publishes them. Reading the file keeps this test honest about what is published.
const example: Record<string, string> = Object.fromEntries(
  readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }),
);

const SECRET_NAMES = [
  'PROXY_SECRET',
  'BETTER_AUTH_SECRET',
  'DATABASE_URL',
  'AUTH_DATABASE_URL',
  'PLATFORM_DATABASE_URL',
  'MIGRATION_DATABASE_URL',
];

const OWN: Record<string, string> = {
  PROXY_SECRET: 'x'.repeat(40),
  BETTER_AUTH_SECRET: 'y'.repeat(40),
  DATABASE_URL: 'postgres://vyom_app:k7Qp2mZ9vR4tL8wN@db.internal:5432/vyom',
  AUTH_DATABASE_URL: 'postgres://vyom_auth:Hw3sN8xT1cB6yE0u@db.internal:5432/vyom',
  PLATFORM_DATABASE_URL: 'postgres://vyom_platform:Jd5rF2gA9lM7qP4s@db.internal:5432/vyom',
  MIGRATION_DATABASE_URL: 'postgres://vyom_owner:Zb8nV3kE6wQ1hX5c@db.internal:5432/vyom',
};

const production = (overrides: Record<string, string>) => ({ ...example, NODE_ENV: 'production', ...overrides });

describe('published development secrets in production', () => {
  it('refuses the example values, names the variables and never prints a value', () => {
    let message = '';
    try {
      parseConfig(production({}));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    for (const name of SECRET_NAMES) expect(message, name).toContain(name);
    for (const name of SECRET_NAMES) expect(message, `${name} value`).not.toContain(example[name]);
  });

  it('refuses a published value inside a database URL', () => {
    const url = 'postgres://vyom_app:vyom_app_dev@db.internal:5432/vyom';
    expect(() => parseConfig(production({ DATABASE_URL: url }))).toThrow(/DATABASE_URL/);
    expect(() => parseConfig(production({ DATABASE_URL: url }))).not.toThrow(/vyom_app_dev/);
  });

  it('accepts production values that are not published', () => {
    expect(parseConfig({ ...OWN, NODE_ENV: 'production' }).NODE_ENV).toBe('production');
  });

  it('still accepts the example values outside production', () => {
    expect(parseConfig({ ...example, NODE_ENV: 'development' }).NODE_ENV).toBe('development');
  });

  it('refuses each published example value on its own, so a value missing from the list fails here', () => {
    for (const name of SECRET_NAMES) {
      expect(() => parseConfig({ ...OWN, NODE_ENV: 'production', [name]: example[name] }), name).toThrow(name);
    }
  });

  it('keeps the refused list equal to what .env.example publishes', () => {
    // A listed value that the example file no longer contains is stale.
    const text = Object.values(example).join('\n');
    for (const value of PUBLISHED_DEV_VALUES) expect(text, value).toContain(value);
  });
});

describe('published values written another way, and the options parameter', () => {
  it('refuses a published password that is percent-encoded in a database URL', () => {
    const url = 'postgres://vyom_app:vyom%5Fapp%5Fdev@db.internal:5432/vyom';
    expect(() => parseConfig({ ...OWN, NODE_ENV: 'production', DATABASE_URL: url })).toThrow(/DATABASE_URL/);
  });

  it('refuses a runtime database URL with an options parameter, without printing the URL', () => {
    const url = 'postgres://vyom_app:k7Qp2mZ9vR4tL8wN@db.internal:5432/vyom?options=-c%20lock_timeout%3D0';
    let message = '';
    try {
      parseConfig({ ...OWN, DATABASE_URL: url });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('k7Qp2mZ9vR4tL8wN');
    expect(message).not.toContain('lock_timeout');
  });

  it('accepts an options parameter on the migration URL, which has no time limits to lose', () => {
    const url = 'postgres://vyom_owner:Zb8nV3kE6wQ1hX5c@db.internal:5432/vyom?options=-c%20search_path%3Dvyom';
    expect(parseConfig({ ...OWN, MIGRATION_DATABASE_URL: url }).MIGRATION_DATABASE_URL).toBe(url);
  });
});

describe('pool sizes', () => {
  it('defaults to 20 for the app, 10 for auth, 5 for platform and 5 for each shop', () => {
    const config = parseConfig({ ...OWN });
    expect(config.APP_POOL_MAX).toBe(20);
    expect(config.AUTH_POOL_MAX).toBe(10);
    expect(config.PLATFORM_POOL_MAX).toBe(5);
    expect(config.SHOP_POOL_MAX).toBe(5);
  });

  it('reads each size from its variable', () => {
    const config = parseConfig({ ...OWN, APP_POOL_MAX: '30', AUTH_POOL_MAX: '4', PLATFORM_POOL_MAX: '3', SHOP_POOL_MAX: '6' });
    expect([config.APP_POOL_MAX, config.AUTH_POOL_MAX, config.PLATFORM_POOL_MAX, config.SHOP_POOL_MAX]).toEqual([30, 4, 3, 6]);
  });

  it('refuses a shop limit equal to or above the app pool, and names both variables', () => {
    expect(() => parseConfig({ ...OWN, APP_POOL_MAX: '5', SHOP_POOL_MAX: '5' })).toThrow(/SHOP_POOL_MAX.*APP_POOL_MAX|APP_POOL_MAX.*SHOP_POOL_MAX/);
    expect(() => parseConfig({ ...OWN, APP_POOL_MAX: '5', SHOP_POOL_MAX: '9' })).toThrow(/SHOP_POOL_MAX/);
  });
});

describe('time-limit parameters in a runtime database URL', () => {
  it.each(['lock_timeout=0', 'statement_timeout=0', 'idle_in_transaction_session_timeout=0'])('refuses %s, without printing the URL or the parameter', (param) => {
    const url = `postgres://vyom_app:k7Qp2mZ9vR4tL8wN@db.internal:5432/vyom?${param}`;
    let message = '';
    try {
      parseConfig({ ...OWN, DATABASE_URL: url });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('k7Qp2mZ9vR4tL8wN');
    expect(message).not.toContain(param.split('=')[0]);
  });

  it('accepts the same parameters on the migration URL', () => {
    const url = 'postgres://vyom_owner:Zb8nV3kE6wQ1hX5c@db.internal:5432/vyom?lock_timeout=0';
    expect(parseConfig({ ...OWN, MIGRATION_DATABASE_URL: url }).MIGRATION_DATABASE_URL).toBe(url);
  });
});

describe('a published password next to a malformed percent sign', () => {
  it('still refuses the published password, encoded, when the URL also holds a lone %', () => {
    const url = 'postgres://vyom_app:vyom%5Fapp%5Fdev@db.internal:5432/vyom?application_name=100%';
    expect(() => parseConfig({ ...OWN, NODE_ENV: 'production', DATABASE_URL: url })).toThrow(/DATABASE_URL/);
  });
});
