import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { requireOwner, requirePermission } from './guard.ts';
import { lockedActor } from './locked-actor.ts';
import { withShop, type Tx } from '../db/client.ts';
import { branch } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import type { PermissionKey } from '../shared/permissions.ts';
import type { Actor } from '../shared/staff-rules.ts';

// Each helper runs the guard's own permission check first, so a person without the permission still gets FORBIDDEN
// before any transaction opens. Inside the transaction, the shop, the person and any branch are read again.

// Administrative writes: shop lock first, as in stage 1.
export async function adminWrite<T>(
  req: FastifyRequest,
  required: PermissionKey | 'Owner',
  fn: (tx: Tx, actor: Actor) => Promise<T>,
): Promise<T> {
  if (required === 'Owner') requireOwner(req);
  else requirePermission(req, required);
  const { shopId, user } = req.shop;
  return withShop(shopId, async (tx) => fn(tx, await lockedActor(tx, shopId, user, required, true)));
}

// Catalogue writes: same checks, no shop lock.
export async function shopWrite<T>(
  req: FastifyRequest,
  required: PermissionKey | PermissionKey[],
  fn: (tx: Tx, actor: Actor) => Promise<T>,
): Promise<T> {
  requirePermission(req, required);
  const { shopId, user } = req.shop;
  return withShop(shopId, async (tx) => fn(tx, await lockedActor(tx, shopId, user, required, false)));
}

// Stock writes: shopWrite, plus the branch is assigned, not archived, and open unless the actor is the Owner or the
// write allows a closed branch (an udhaar payment).
export async function branchWrite<T>(
  req: FastifyRequest,
  required: PermissionKey | PermissionKey[],
  fn: (tx: Tx, actor: Actor, branchId: string) => Promise<T>,
  options: { allowClosed?: boolean; closedMessage?: string } = {},
): Promise<T> {
  requirePermission(req, required);
  const requested = req.branchId;
  const { shopId, user } = req.shop;
  return withShop(shopId, async (tx) => {
    const actor = await lockedActor(tx, shopId, user, required, false);
    const [row] = await tx
      .select({ isOpen: branch.isOpen, archivedAt: branch.archivedAt })
      .from(branch)
      .where(eq(branch.id, requested))
      .limit(1);
    if (!row || row.archivedAt !== null || !actor.branchIds.includes(requested)) throw new AppError('BRANCH_NOT_ALLOWED');
    if (!row.isOpen && actor.role !== 'Owner' && !options.allowClosed) throw new AppError('BRANCH_CLOSED', options.closedMessage);
    return fn(tx, actor, requested);
  });
}
