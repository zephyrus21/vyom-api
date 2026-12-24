import { and, asc, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logPlatform } from '../audit.ts';
import { enforceAccountLimit, type AccountLimit } from '../auth/account-limit.ts';
import { auth } from '../auth/better-auth.ts';
import { ROW_LOCK, changeLoginEmail, createLogin, endSessions, hashPassword, setPassword, shopLoginEmail } from '../auth/credentials.ts';
import { signInEmail, type LoginIpLimit } from '../auth/login.ts';
import { authDb, withPlatform, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { appUser, authSession, authUser, branch, platformAdmin, shop } from '../db/schema.ts';
import { seedStarter } from '../starter.ts';
import { AppError, type ErrorCode } from '../shared/errors.ts';
import {
  createShopBody,
  idResponse,
  ownerPasswordBody,
  ownerPatchBody,
  platformLoginBody,
  platformMeResponse,
  platformShopDetail,
  platformShopPatchBody,
  platformShopsResponse,
  type PlatformShopRow,
} from '../shared/schemas.ts';
import { DEFAULT_THEME } from '../shared/theme.ts';

const shopParams = z.object({ id: z.string() });

// A malformed id cannot name a shop, so it gets the same NOT_FOUND as an unknown one.
function shopIdParam(raw: string): string {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new AppError('NOT_FOUND');
  return parsed.data;
}

// Runs the work, and turns a violation of one of the named constraints into the given code.
// Any other error passes through unchanged, so it stays INTERNAL.
async function onUnique<T>(work: () => PromiseLike<T>, constraints: string[], code: ErrorCode): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const violated = uniqueViolation(error);
    if (violated !== undefined && constraints.includes(violated)) throw new AppError(code);
    throw error;
  }
}

// Locked for changes (see ROW_LOCK), so a concurrent change waits and then logs the value it really replaces.
async function loadShop(tx: Tx, id: string): Promise<{ id: string; name: string; slug: string; status: string }> {
  const [row] = await tx
    .select({ id: shop.id, name: shop.name, slug: shop.slug, status: shop.status })
    .from(shop)
    .where(eq(shop.id, id))
    .limit(1)
    .for(ROW_LOCK);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

// Every shop gets an Owner in the same transaction that creates it, so a missing one is a data fault.
// Changes lock the row (see the lock order in credentials.ts); reads do not.
async function ownerOf(tx: Tx, shopId: string, lock = false) {
  const query = tx
    .select()
    .from(appUser)
    .where(and(eq(appUser.shopId, shopId), eq(appUser.role, 'Owner')))
    .limit(1);
  const [owner] = lock ? await query.for(ROW_LOCK) : await query;
  if (!owner) throw new Error(`shop ${shopId} has no Owner`);
  return owner;
}

const summaryFields = {
  id: shop.id,
  name: shop.name,
  slug: shop.slug,
  status: shop.status,
  createdAt: shop.createdAt,
  // Archived branches are not counted: the admin list shows the branches a shop is running.
  branchCount: sql<number>`count(${branch.id})::int`,
};

function shopSummaries(tx: Tx, where?: SQL) {
  return tx
    .select(summaryFields)
    .from(shop)
    .leftJoin(branch, and(eq(branch.shopId, shop.id), isNull(branch.archivedAt)))
    .where(where)
    .groupBy(shop.id)
    .orderBy(asc(shop.createdAt), asc(shop.id));
}

function summaryOut(row: Awaited<ReturnType<typeof shopSummaries>>[number]): PlatformShopRow {
  return { ...row, status: row.status as PlatformShopRow['status'], createdAt: row.createdAt.toISOString() };
}

export function platformRoutes(app: App, accountLimit: AccountLimit, ipLimit: LoginIpLimit): void {
  // Checked before the admin lookup, so an unknown address is limited like a known one. The shop login uses
  // a different key, so these attempts never count against a shop user's account.
  app.post(
    '/platform/auth/login',
    {
      config: { access: 'public' },
      onRequest: ipLimit,
      schema: { body: platformLoginBody, response: { 200: platformMeResponse } },
    },
    async (req, reply) => {
      const { email, password } = req.body;
      await enforceAccountLimit(accountLimit, req, `platform:${email}`);

      const [admin] = await authDb
        .select({ name: platformAdmin.name, email: authUser.email })
        .from(platformAdmin)
        .innerJoin(authUser, eq(authUser.id, platformAdmin.authUserId))
        .where(eq(authUser.email, email))
        .limit(1);
      if (!admin) {
        // Hashing costs what a wrong password costs, so refusing a non-admin takes as long as refusing an admin.
        await hashPassword(password, null);
        throw new AppError('BAD_LOGIN');
      }

      // Only an admin's password is tested. A shop user's address never reaches the sign-in.
      const { headers } = await signInEmail(admin.email, password);
      reply.header('set-cookie', headers.getSetCookie());
      return { name: admin.name, email: admin.email };
    },
  );

  app.post(
    '/platform/auth/logout',
    { config: { access: 'platform' } },
    async (req, reply) => {
      await authDb.delete(authSession).where(eq(authSession.token, req.platform.sessionToken));
      const headers = new Headers();
      if (req.headers.cookie) headers.set('cookie', req.headers.cookie);
      const { headers: cleared } = await auth.api.signOut({ headers, returnHeaders: true });
      reply.header('set-cookie', cleared.getSetCookie());
      return { ok: true };
    },
  );

  app.get(
    '/platform/me',
    { config: { access: 'platform' }, schema: { response: { 200: platformMeResponse } } },
    async (req) => {
      const [{ email }] = await authDb.select({ email: authUser.email }).from(authUser).where(eq(authUser.id, req.platform.authUserId)).limit(1);
      return { name: req.platform.name, email };
    },
  );

  app.get(
    '/platform/shops',
    { config: { access: 'platform' }, schema: { response: { 200: platformShopsResponse } } },
    async () => (await withPlatform((tx) => shopSummaries(tx))).map(summaryOut),
  );

  app.post(
    '/platform/shops',
    { config: { access: 'platform' }, schema: { body: createShopBody, response: { 201: idResponse } } },
    async (req, reply) => {
      const { name, slug, branch: first, owner, starter } = req.body;
      const ownerPassword = await hashPassword(owner.password, null);
      const id = await withPlatform(async (tx) => {
        const [{ id: shopId }] = await onUnique(
          () => tx.insert(shop).values({ name, slug, theme: DEFAULT_THEME }).returning({ id: shop.id }),
          ['shop_slug_unique'],
          'SLUG_TAKEN',
        );
        await seedStarter(tx, shopId, starter);
        await tx.insert(branch).values({ shopId, name: first.name, code: first.code });
        const authUserId = await createLogin(tx, {
          email: shopLoginEmail(shopId, owner.userId),
          name: owner.name,
          password: ownerPassword,
        });
        await tx.insert(appUser).values({
          shopId,
          authUserId,
          userId: owner.userId,
          name: owner.name,
          role: 'Owner',
          mustChangePassword: true,
        });
        await logPlatform(tx, {
          actor: req.platform.adminId,
          shopId,
          action: `created shop: slug ${slug}, branch ${first.code}, owner ${owner.userId}`,
        });
        return shopId;
      });
      return reply.code(201).send({ id });
    },
  );

  app.get(
    '/platform/shops/:id',
    { config: { access: 'platform' }, schema: { params: shopParams, response: { 200: platformShopDetail } } },
    async (req) => {
      const id = shopIdParam(req.params.id);
      return withPlatform(async (tx) => {
        const [row] = await shopSummaries(tx, eq(shop.id, id));
        if (!row) throw new AppError('NOT_FOUND');
        const owner = await ownerOf(tx, id);
        return { ...summaryOut(row), owner: { name: owner.name, userId: owner.userId } };
      });
    },
  );

  app.patch(
    '/platform/shops/:id',
    { config: { access: 'platform' }, schema: { params: shopParams, body: platformShopPatchBody } },
    async (req, reply) => {
      const id = shopIdParam(req.params.id);
      const { name, slug, status } = req.body;
      await withPlatform(async (tx) => {
        const current = await loadShop(tx, id);
        const changes: { name?: string; slug?: string; status?: 'active' | 'suspended' } = {};
        const notes: string[] = [];
        if (name !== undefined && name !== current.name) {
          changes.name = name;
          notes.push(`name: ${current.name} -> ${name}`);
        }
        if (slug !== undefined && slug !== current.slug) {
          changes.slug = slug;
          notes.push(`slug: ${current.slug} -> ${slug}`);
        }
        if (status !== undefined && status !== current.status) {
          changes.status = status;
          notes.push(`status: ${current.status} -> ${status}`);
        }
        if (notes.length === 0) return;

        await onUnique(() => tx.update(shop).set(changes).where(eq(shop.id, id)), ['shop_slug_unique'], 'SLUG_TAKEN');
        await logPlatform(tx, { actor: req.platform.adminId, shopId: id, action: notes.join('; ') });
      });
      return reply.code(204).send();
    },
  );

  app.patch(
    '/platform/shops/:id/owner',
    { config: { access: 'platform' }, schema: { params: shopParams, body: ownerPatchBody } },
    async (req, reply) => {
      const id = shopIdParam(req.params.id);
      const { name, userId } = req.body;
      await withPlatform(async (tx) => {
        await loadShop(tx, id);
        const owner = await ownerOf(tx, id, true);
        const changes: { name?: string; userId?: string } = {};
        const notes: string[] = [];
        if (name !== undefined && name !== owner.name) {
          changes.name = name;
          notes.push(`owner name: ${owner.name} -> ${name}`);
        }
        const renamesLogin = userId !== undefined && userId !== owner.userId;
        if (renamesLogin) {
          changes.userId = userId;
          notes.push(`owner user ID: ${owner.userId} -> ${userId}`);
        }
        if (notes.length === 0) return;

        // A new User ID changes the login address, so the Owner's sessions end and they log in again.
        await onUnique(
          async () => {
            await tx.update(appUser).set(changes).where(eq(appUser.id, owner.id));
            if (renamesLogin) {
              await changeLoginEmail(tx, owner.authUserId, shopLoginEmail(id, userId));
              await endSessions(tx, owner.authUserId);
            }
          },
          ['app_user_shop_id_user_id_key', 'auth_user_email_unique'],
          'USER_ID_TAKEN',
        );
        await logPlatform(tx, { actor: req.platform.adminId, shopId: id, action: notes.join('; ') });
      });
      return reply.code(204).send();
    },
  );

  app.post(
    '/platform/shops/:id/owner/password',
    { config: { access: 'platform' }, schema: { params: shopParams, body: ownerPasswordBody } },
    async (req, reply) => {
      const id = shopIdParam(req.params.id);
      const hashed = await hashPassword(req.body.password, null);
      await withPlatform(async (tx) => {
        await loadShop(tx, id);
        const owner = await ownerOf(tx, id, true);
        // setPassword ends every session the Owner has, and the forced change applies at their next login.
        await setPassword(tx, owner.authUserId, hashed);
        await tx.update(appUser).set({ mustChangePassword: true }).where(eq(appUser.id, owner.id));
        await logPlatform(tx, {
          actor: req.platform.adminId,
          shopId: id,
          action: 'owner password reset: sessions ended, change required at next login',
        });
      });
      return reply.code(204).send();
    },
  );
}
