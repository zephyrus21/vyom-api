import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import { config } from '../config.ts';
import { authDb } from '../db/client.ts';
import { withHashSlot } from './credentials.ts';
import { authAccount, authSession, authUser, authVerification } from '../db/schema.ts';

const DAY = 60 * 60 * 24;

// No HTTP handler is mounted: routes call auth.api and copy the set-cookie headers themselves.
// The logger is off because Better Auth logs raw database errors, and those can carry a session token.
export const auth = betterAuth({
  secret: config.BETTER_AUTH_SECRET,
  database: drizzleAdapter(authDb, {
    provider: 'pg',
    schema: { user: authUser, session: authSession, account: authAccount, verification: authVerification },
  }),
  advanced: {
    database: { generateId: 'uuid' },
    useSecureCookies: config.NODE_ENV === 'production',
  },
  // Sign-in checks through the same hash slots as every other password operation (credentials.ts).
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    password: {
      hash: (password) => withHashSlot(() => hashPassword(password)),
      verify: (data) => withHashSlot(() => verifyPassword(data)),
    },
  },
  // The cookie cache would let a revoked session keep working, so every request reads the database.
  session: { expiresIn: 30 * DAY, updateAge: DAY, cookieCache: { enabled: false } },
  // The limits live in the routes, with @fastify/rate-limit.
  rateLimit: { enabled: false },
  telemetry: { enabled: false },
  logger: { disabled: true },
});
