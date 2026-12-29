import { z } from 'zod';

const poolSize = (fallback: number) => z.coerce.number().int().positive().default(fallback);

const schema = z.object({
  DATABASE_URL: z.url(),
  AUTH_DATABASE_URL: z.url(),
  PLATFORM_DATABASE_URL: z.url(),
  MIGRATION_DATABASE_URL: z.url(),
  PROXY_SECRET: z.string().min(32),
  BETTER_AUTH_SECRET: z.string().min(32),
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_POOL_MAX: poolSize(20),
  AUTH_POOL_MAX: poolSize(10),
  PLATFORM_POOL_MAX: poolSize(5),
  SHOP_POOL_MAX: poolSize(5),
  ANTHROPIC_API_KEY: z.string().trim().optional(), // without it, Vyom AI is off
});

type Config = z.infer<typeof schema>;

// The development values .env.example publishes. Production refuses any secret that contains one.
// src/config.test.ts fails if this list and .env.example drift apart.
export const PUBLISHED_DEV_VALUES = [
  'local-dev-proxy-secret-not-for-production',
  'local-dev-better-auth-secret-not-for-production',
  'vyom_app_dev',
  'vyom_auth_dev',
  'vyom_platform_dev',
  'vyom_owner_dev',
];

const SECRET_NAMES = [
  'PROXY_SECRET',
  'BETTER_AUTH_SECRET',
  'DATABASE_URL',
  'AUTH_DATABASE_URL',
  'PLATFORM_DATABASE_URL',
  'MIGRATION_DATABASE_URL',
] as const;

// A value counts as published however it is written: a percent-encoded password in a URL decodes to the same text.
// Each %XX is decoded alone, so one malformed % elsewhere in the value cannot hide an encoded published password.
function spellings(value: string): string[] {
  const decoded = value.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
    try {
      return decodeURIComponent(escape);
    } catch {
      return escape;
    }
  });
  return [value, decoded];
}

// The pools get their time limits as startup options. A URL with one of these parameters would replace them.
const RUNTIME_URLS = ['DATABASE_URL', 'AUTH_DATABASE_URL', 'PLATFORM_DATABASE_URL'] as const;
const LIMIT_PARAMS = ['options', 'lock_timeout', 'statement_timeout', 'idle_in_transaction_session_timeout'];

// Names the variables that failed, never their values, which include secrets.
export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new Error(`Missing or invalid environment variables: ${names.join(', ')}`);
  }
  // Names the variable only: the parameter name is left out so a message never echoes the URL's own text.
  const withLimitParam = RUNTIME_URLS.filter((name) => {
    const params = new URL(String(env[name])).searchParams;
    return LIMIT_PARAMS.some((param) => params.has(param));
  });
  if (withLimitParam.length > 0) {
    throw new Error(`${withLimitParam.join(', ')} has a parameter that would replace the database time limits. Remove it.`);
  }
  if (result.data.SHOP_POOL_MAX >= result.data.APP_POOL_MAX) {
    throw new Error('SHOP_POOL_MAX must be below APP_POOL_MAX, so that one shop cannot hold every connection.');
  }
  if (result.data.NODE_ENV === 'production') {
    const published = SECRET_NAMES.filter((name) =>
      spellings(String(env[name])).some((form) => PUBLISHED_DEV_VALUES.some((value) => form.includes(value))),
    );
    if (published.length > 0) {
      throw new Error(`Development secrets from .env.example are set in production: ${published.join(', ')}. Set your own values.`);
    }
  }
  return result.data;
}

export const config = parseConfig(process.env);
