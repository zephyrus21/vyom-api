import { eq } from 'drizzle-orm';
import { ROW_LOCK } from './credentials.ts';
import { branchesFor, type ShopSession } from './guard.ts';
import type { Tx } from '../db/client.ts';
import { appUser, shop } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, isPermissionKey, type PermissionKey } from '../shared/permissions.ts';
import type { Actor } from '../shared/staff-rules.ts';

// Every shop write starts here, inside its transaction, before it reads or changes anything. With lock, it takes the shop
// lock first; shopWrite and branchWrite pass false. Then it checks the shop's status and the signed-in person as they are
// now. The guard read the same things before, so they may be out of date by now. The permission check is the guard's own
// (hasPermission, or the Owner role). Called only from shop-write.ts.
export async function lockedActor(
  tx: Tx,
  shopId: string,
  user: ShopSession['user'],
  required: PermissionKey | PermissionKey[] | 'Owner',
  lock: boolean,
): Promise<Actor> {
  const shopQuery = tx.select({ status: shop.status }).from(shop).where(eq(shop.id, shopId));
  const [shopRow] = lock ? await shopQuery.for(ROW_LOCK) : await shopQuery;
  if (shopRow?.status !== 'active') throw new AppError('SHOP_SUSPENDED');
  const [row] = await tx.select().from(appUser).where(eq(appUser.id, user.id)).limit(1);
  if (!row) throw new AppError('UNAUTHENTICATED');
  if (row.archivedAt) throw new AppError('USER_ARCHIVED');
  if (row.mustChangePassword) throw new AppError('PASSWORD_CHANGE_REQUIRED');
  const branches = await branchesFor(tx, row);
  const actor: Actor = {
    id: row.id,
    name: row.name,
    role: row.role as Actor['role'],
    permissions: row.perms.filter(isPermissionKey),
    branchIds: branches.filter((b) => b.archivedAt === null).map((b) => b.id),
    archivedBranchIds: branches.filter((b) => b.archivedAt !== null).map((b) => b.id),
  };
  // assignDenial does not check this key, so it is checked here, after the lock.
  const allowed = required === 'Owner' ? actor.role === 'Owner' : [required].flat().some((key) => hasPermission(actor, key));
  if (!allowed) throw new AppError('FORBIDDEN');
  return actor;
}
