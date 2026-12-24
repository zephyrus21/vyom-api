import { and, eq } from 'drizzle-orm';
import { enforceAccountLimit, type AccountLimit } from '../auth/account-limit.ts';
import { signInEmail, type LoginIpLimit } from '../auth/login.ts';
import { auth } from '../auth/better-auth.ts';
import { hashPassword, shopLoginEmail } from '../auth/credentials.ts';
import type { App } from '../app.ts';
import { authDb } from '../db/client.ts';
import { appUser, authSession, shop } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { isPermissionKey } from '../shared/permissions.ts';
import { loginBody, meResponse, userId as userIdSchema } from '../shared/schemas.ts';
import { loadMe } from './me.ts';

export function authRoutes(app: App, accountLimit: AccountLimit, ipLimit: LoginIpLimit): void {
  app.post(
    '/auth/login',
    {
      config: { access: 'public' },
      onRequest: ipLimit,
      schema: { body: loginBody, response: { 200: meResponse } },
    },
    async (req, reply) => {
      const [found] = await authDb
        .select({ id: shop.id, status: shop.status })
        .from(shop)
        .where(eq(shop.slug, req.body.slug))
        .limit(1);
      if (!found) throw new AppError('SHOP_NOT_FOUND');

      // loginBody only checks length. A malformed ID cannot match anyone, but it must cost what a wrong password costs.
      const parsed = userIdSchema.safeParse(req.body.userId);
      if (!parsed.success) {
        await hashPassword(req.body.password, null);
        throw new AppError('BAD_LOGIN');
      }
      const userId = parsed.data;

      await enforceAccountLimit(accountLimit, req, `${found.id}:${userId}`);

      const { headers, response } = await signInEmail(shopLoginEmail(found.id, userId), req.body.password);

      // Only a correct password reaches these checks, so the reply names a suspension or archive only then.
      // A rejected login must not leave its session behind.
      const dropSession = () => authDb.delete(authSession).where(eq(authSession.token, response.token));
      const [user] = await authDb
        .select()
        .from(appUser)
        .where(and(eq(appUser.shopId, found.id), eq(appUser.userId, userId)))
        .limit(1)
        .catch(async (error: unknown) => {
          await dropSession();
          throw error;
        });
      if (!user || user.authUserId !== response.user.id) {
        await dropSession();
        throw new AppError('BAD_LOGIN');
      }
      if (found.status !== 'active') {
        await dropSession();
        throw new AppError('SHOP_SUSPENDED');
      }
      if (user.archivedAt) {
        await dropSession();
        throw new AppError('USER_ARCHIVED');
      }

      // The cookie is set only once the reply is built. If that fails, the new session is dropped with it.
      const me = await loadMe(found.id, {
        id: user.id,
        userId: user.userId,
        name: user.name,
        role: user.role as 'Owner' | 'Staff',
        permissions: user.perms.filter(isPermissionKey),
        mustChangePassword: user.mustChangePassword,
      }).catch(async (error: unknown) => {
        await dropSession();
        throw error;
      });
      reply.header('set-cookie', headers.getSetCookie());
      return me;
    },
  );

  // Public, so a caller with an expired cookie can still log out. Clears the session if there is one.
  app.post('/auth/logout', { config: { access: 'public' } }, async (req, reply) => {
    const headers = new Headers();
    if (req.headers.cookie) headers.set('cookie', req.headers.cookie);
    const session = await auth.api.getSession({ headers, query: { disableRefresh: true } });
    if (session) await authDb.delete(authSession).where(eq(authSession.token, session.session.token));
    const { headers: cleared } = await auth.api.signOut({ headers, returnHeaders: true });
    reply.header('set-cookie', cleared.getSetCookie());
    return { ok: true };
  });
}
