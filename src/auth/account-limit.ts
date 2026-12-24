import type { FastifyRequest } from 'fastify';
import type { App } from '../app.ts';
import { AppError } from '../shared/errors.ts';

export type AccountLimit = ReturnType<App['createRateLimit']>;

// Each attempt's key is set here before the limiter runs. The key is shop id plus user id, which a handler
// only knows after it finds the user, so the limiter reads it from this map.
const accountKeys = new WeakMap<FastifyRequest, string>();

// One limiter for login and password change, so wrong guesses at either add up against the same account.
// ponytail: the store is process memory, so each API instance counts separately and keeps only the last 5,000 keys. Move it to the Redis store before running more than one instance.
export function accountLimit(app: App): AccountLimit {
  return app.createRateLimit({
    max: 10,
    timeWindow: 5 * 60 * 1000,
    keyGenerator: (req) => accountKeys.get(req) ?? '',
  });
}

export async function enforceAccountLimit(limit: AccountLimit, req: FastifyRequest, key: string): Promise<void> {
  accountKeys.set(req, key);
  const result = await limit(req);
  if (!result.isAllowed && result.isExceeded) throw new AppError('RATE_LIMITED');
}
