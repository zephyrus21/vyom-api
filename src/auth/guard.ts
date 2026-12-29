import type { FastifyReply, FastifyRequest } from 'fastify';
import { asc, eq, inArray } from 'drizzle-orm';
import { auth } from './better-auth.ts';
import { authDb, withShop, type Tx } from '../db/client.ts';
import { appUser, branch, platformAdmin, shop, userBranch } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, isPermissionKey, type PermissionKey } from '../shared/permissions.ts';
import type { Actor } from '../shared/staff-rules.ts';

export type ShopSession = {
  shopId: string;
  user: Actor & { name: string; userId: string; authUserId: string; mustChangePassword: boolean };
  sessionToken: string;
};

export type PlatformSession = { adminId: string; name: string; authUserId: string; sessionToken: string };

// The value a request starts with. Typed never so it fits both fields; no route with the matching access reads it.
export const UNSET: never = null as never;

declare module 'fastify' {
  interface FastifyRequest {
    shop: ShopSession;
    platform: PlatformSession;
    // Set by the guard on routes with config.branch: true, after it has checked the header. Reading it on any other route throws.
    branchId: string;
  }
}

type BranchRow = { id: string; name: string; code: string; isOpen: boolean; archivedAt: Date | null };

// An Owner is assigned every branch, including archived ones, so the lists are complete for them too.
export function branchesFor(tx: Tx, user: { id: string; role: string }): Promise<BranchRow[]> {
  return tx
    .select({ id: branch.id, name: branch.name, code: branch.code, isOpen: branch.isOpen, archivedAt: branch.archivedAt })
    .from(branch)
    .where(
      user.role === 'Owner'
        ? undefined
        : inArray(branch.id, tx.select({ id: userBranch.branchId }).from(userBranch).where(eq(userBranch.userId, user.id))),
    )
    .orderBy(asc(branch.createdAt), asc(branch.id));
}

// Copies every set-cookie line, so a refreshed or cleared session reaches the browser.
async function sessionFor(req: FastifyRequest, reply: FastifyReply) {
  const headers = new Headers();
  if (req.headers.cookie) headers.set('cookie', req.headers.cookie);
  const { headers: out, response } = await auth.api.getSession({ headers, returnHeaders: true });
  const lines = out.getSetCookie();
  if (lines.length > 0) reply.header('set-cookie', lines);
  return response;
}

async function shopSession(req: FastifyRequest, reply: FastifyReply): Promise<ShopSession> {
  const session = await sessionFor(req, reply);
  if (!session) throw new AppError('UNAUTHENTICATED');

  // A platform admin's session matches no app user, so it is refused here.
  const [user] = await authDb.select().from(appUser).where(eq(appUser.authUserId, session.user.id)).limit(1);
  if (!user) throw new AppError('UNAUTHENTICATED');

  const [{ status }] = await authDb.select({ status: shop.status }).from(shop).where(eq(shop.id, user.shopId)).limit(1);
  if (status !== 'active') throw new AppError('SHOP_SUSPENDED');
  if (user.archivedAt) throw new AppError('USER_ARCHIVED');

  const allowed = req.routeOptions.config.allowDuringPasswordChange === true;
  if (user.mustChangePassword && !allowed) throw new AppError('PASSWORD_CHANGE_REQUIRED');

  const branches = await withShop(user.shopId, (tx) => branchesFor(tx, user));
  return {
    shopId: user.shopId,
    sessionToken: session.session.token,
    user: {
      id: user.id,
      role: user.role as Actor['role'],
      permissions: user.perms.filter(isPermissionKey),
      branchIds: branches.filter((b) => b.archivedAt === null).map((b) => b.id),
      archivedBranchIds: branches.filter((b) => b.archivedAt !== null).map((b) => b.id),
      name: user.name,
      userId: user.userId,
      authUserId: user.authUserId,
      mustChangePassword: user.mustChangePassword,
    },
  };
}

async function platformSession(req: FastifyRequest, reply: FastifyReply): Promise<PlatformSession> {
  const session = await sessionFor(req, reply);
  if (!session) throw new AppError('UNAUTHENTICATED');

  const [admin] = await authDb.select().from(platformAdmin).where(eq(platformAdmin.authUserId, session.user.id)).limit(1);
  if (!admin) throw new AppError('UNAUTHENTICATED');
  return { adminId: admin.id, name: admin.name, authUserId: admin.authUserId, sessionToken: session.session.token };
}

// Runs on every request, before parsing and validation, so a caller without a session learns nothing from either.
export async function guard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  // Reset on every request, so nothing set by an earlier request can leak through.
  req.shop = UNSET;
  req.platform = UNSET;
  const access = req.routeOptions.config.access;
  if (access === 'shop') req.shop = await shopSession(req, reply);
  else if (access === 'platform') req.platform = await platformSession(req, reply);
  if (access === 'shop' && req.routeOptions.config.branch === true) checkBranch(req);
}

// For a route with branch: true, the header is trusted only when it names one of the user's active branches. It is
// checked here, before the handler and before validation, so a route cannot skip the check by not reading the branch.
// A route that acts on a branch only for some bodies (confirm and pay) calls it itself before reading req.branchId.
export function checkBranch(req: FastifyRequest): void {
  const header = req.headers['x-branch-id'];
  if (typeof header !== 'string' || !req.shop.user.branchIds.includes(header)) throw new AppError('BRANCH_NOT_ALLOWED');
  // An own data property shadows the decorator's getter, which throws on every other route.
  Object.defineProperty(req, 'branchId', { value: header, enumerable: true });
}

// A list: any one of them will do.
export function requirePermission(req: FastifyRequest, key: PermissionKey | PermissionKey[]): void {
  if (![key].flat().some((k) => hasPermission(req.shop.user, k))) throw new AppError('FORBIDDEN');
}

export function requireOwner(req: FastifyRequest): void {
  if (req.shop.user.role !== 'Owner') throw new AppError('FORBIDDEN');
}
