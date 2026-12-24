import { and, eq } from 'drizzle-orm';
import { normalizeIP } from '@fastify/rate-limit';
import { isAPIError } from 'better-auth/api';
import type { App } from '../app.ts';
import { authDb } from '../db/client.ts';
import { foreignKeyViolation } from '../db/constraints.ts';
import { authAccount, authSession, authUser } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { auth } from './better-auth.ts';

const FIVE_MINUTES_MS = 5 * 60 * 1000;
// The session row's link to its user. It fails when the user was deleted after the password was checked.
const SESSION_USER_FK = 'auth_session_user_id_auth_user_id_fk';

// Shared by the shop and platform login routes, so both count against one IP limit.
// ponytail: per-process store, same limit as account-limit.ts. Move both to Redis before a second instance.
export type LoginIpLimit = ReturnType<App['rateLimit']>;

export function loginIpLimit(app: App): LoginIpLimit {
  return app.rateLimit({
    max: 100,
    timeWindow: FIVE_MINUTES_MS,
    // A /64 is one host's share of IPv6, so rotating addresses inside it does not get more attempts.
    keyGenerator: (req) => normalizeIP(req.clientIp, 64),
    errorResponseBuilder: () => new AppError('RATE_LIMITED'),
  });
}

// The credential hash for an address, or null when there is none.
async function storedHash(email: string): Promise<string | null> {
  const [row] = await authDb
    .select({ hash: authAccount.password })
    .from(authUser)
    .innerJoin(authAccount, and(eq(authAccount.userId, authUser.id), eq(authAccount.providerId, 'credential')))
    .where(eq(authUser.email, email))
    .limit(1);
  return row?.hash ?? null;
}

// Signs in and returns Better Auth's headers and session. A wrong address or password becomes BAD_LOGIN;
// anything else is rethrown, so it stays INTERNAL. An account deleted after its password was checked is also a
// BAD_LOGIN: the session it was about to get has no user to point at.
//
// A reset writes the new hash and deletes sessions in one transaction. A sign-in that checked the old hash
// can still insert its session after that delete. So after sign-in, the credential row is read with FOR SHARE:
// that waits for a reset in progress. If the hash differs from the one read before sign-in, the new session is
// removed and the login refused. Better Auth does not write the credential row on a successful sign-in,
// so an unchanged hash means no reset happened.
export async function signInEmail(email: string, password: string) {
  const before = await storedHash(email);
  let signed;
  try {
    signed = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  } catch (error) {
    if (isAPIError(error) && error.body?.code === 'INVALID_EMAIL_OR_PASSWORD') throw new AppError('BAD_LOGIN');
    if (foreignKeyViolation(error) === SESSION_USER_FK) throw new AppError('BAD_LOGIN');
    throw error;
  }
  // The session is already written, so a failure here (a busy lock, for one) must remove it before the error goes out.
  const dropSession = () => authDb.delete(authSession).where(eq(authSession.token, signed.response.token));
  let after: { hash: string | null } | undefined;
  try {
    [after] = await authDb
      .select({ hash: authAccount.password })
      .from(authAccount)
      .where(and(eq(authAccount.userId, signed.response.user.id), eq(authAccount.providerId, 'credential')))
      .limit(1)
      .for('share');
  } catch (error) {
    await dropSession();
    throw error;
  }
  if ((after?.hash ?? null) !== before) {
    await dropSession();
    throw new AppError('BAD_LOGIN');
  }
  return signed;
}
