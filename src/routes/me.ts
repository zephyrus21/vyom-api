import { eq, sql } from 'drizzle-orm';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { enforceAccountLimit, type AccountLimit } from '../auth/account-limit.ts';
import { ROW_LOCK, hashPassword, passwordMatches, setPassword } from '../auth/credentials.ts';
import { withShop, type Tx } from '../db/client.ts';
import { appUser, shop } from '../db/schema.ts';
import { branchesFor } from '../auth/guard.ts';
import { AppError } from '../shared/errors.ts';
import { changePasswordBody, meResponse, type Me } from '../shared/schemas.ts';
import { ALL_PERMISSIONS, type PermissionKey } from '../shared/permissions.ts';

export type MeUser = {
  id: string;
  userId: string;
  name: string;
  role: 'Owner' | 'Staff';
  permissions: PermissionKey[];
  mustChangePassword: boolean;
};

// The logo URL the browser uses through the proxy. /me and public branding both call it, so they cannot differ.
export const logoUrlFor = (slug: string, hasLogo: boolean, logoVersion: string | null): string | null =>
  hasLogo ? `/api/public/shops/${slug}/logo?v=${logoVersion}` : null;

// The shop part of Me. Login, GET /me and the shop routes all build it here.
export async function shopView(tx: Tx, shopId: string): Promise<Me['shop']> {
  const [s] = await tx
    .select({
      slug: shop.slug,
      name: shop.name,
      tagline: shop.tagline,
      currency: shop.currency,
      timezone: shop.timezone,
      theme: shop.theme,
      logoVersion: shop.logoVersion,
      hasLogo: sql<boolean>`${shop.logo} is not null`,
    })
    .from(shop)
    .where(eq(shop.id, shopId))
    .limit(1);
  return {
    id: shopId,
    slug: s.slug,
    name: s.name,
    tagline: s.tagline ?? '',
    currency: s.currency,
    timezone: s.timezone,
    theme: s.theme as Me['shop']['theme'],
    logoUrl: logoUrlFor(s.slug, s.hasLogo, s.logoVersion),
  };
}

// The one place that builds Me, so login and GET /me cannot disagree.
export async function loadMe(shopId: string, user: MeUser): Promise<Me> {
  return withShop(shopId, async (tx: Tx) => {
    const shopInfo = await shopView(tx, shopId);
    const branches = await branchesFor(tx, user);
    return {
      user: {
        id: user.id,
        userId: user.userId,
        name: user.name,
        role: user.role,
        permissions: user.role === 'Owner' ? ALL_PERMISSIONS : user.permissions,
        mustChangePassword: user.mustChangePassword,
      },
      shop: shopInfo,
      branches: branches
        .filter((b) => b.archivedAt === null)
        .map(({ id, name, code, isOpen }) => ({ id, name, code, isOpen })),
    };
  });
}

// Allowed during a forced password change, so the person can see who they are and set a new password.
export function meRoutes(app: App, accountLimit: AccountLimit): void {
  app.get(
    '/me',
    { config: { access: 'shop', allowDuringPasswordChange: true }, schema: { response: { 200: meResponse } } },
    async (req) => loadMe(req.shop.shopId, req.shop.user),
  );

  // Every attempt counts toward the login limit, so a session thief gets no more guesses than a login would.
  // The current password is checked before the write transaction, because hashing is slow. The write then
  // applies only to the hash that was checked, so two changes at once cannot both succeed.
  app.post(
    '/me/password',
    { config: { access: 'shop', allowDuringPasswordChange: true }, schema: { body: changePasswordBody } },
    async (req, reply) => {
      const { shopId, sessionToken, user } = req.shop;
      await enforceAccountLimit(accountLimit, req, `${shopId}:${user.userId}`);
      const verifiedHash = await passwordMatches(user.authUserId, req.body.current, shopId);
      if (verifiedHash === null) throw new AppError('WRONG_CURRENT_PASSWORD');
      // Hashed before the transaction, so the shop lock is not held while scrypt runs.
      const next = await hashPassword(req.body.next, shopId);

      await withShop(shopId, async (tx) => {
        // Locks the user's row before the login rows, the order credentials.ts requires.
        await tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, user.id)).for(ROW_LOCK);
        await setPassword(tx, user.authUserId, next, sessionToken, verifiedHash);
        await tx.update(appUser).set({ mustChangePassword: false }).where(eq(appUser.id, user.id));
        await logActivity(tx, { shopId, actor: user.id, type: 'password', notes: 'Changed their own password.' });
      });
      return reply.code(204).send();
    },
  );
}
