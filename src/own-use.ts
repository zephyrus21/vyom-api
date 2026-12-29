// A product "for own use" is kept apart from goods for sale: the consumables rights replace the stock and item rights for
// it, and it is never sold.
import { sql, type SQL } from 'drizzle-orm';
import { AppError } from './shared/errors.ts';
import { hasPermission, type Access, type PermissionKey } from './shared/permissions.ts';

export type StockAct = 'view' | 'create' | 'edit' | 'delete' | 'in' | 'out' | 'expiry';

const RIGHTS: Record<StockAct, [sale: PermissionKey, own: PermissionKey]> = {
  view: ['stock.view', 'consumables.view'],
  create: ['items.create', 'consumables.create'],
  edit: ['items.edit', 'consumables.edit'],
  delete: ['items.delete', 'consumables.delete'],
  in: ['stock.in', 'consumables.issue'],
  out: ['stock.out', 'consumables.adjust'],
  expiry: ['stock.expiry', 'consumables.adjust'],
};

export const rightFor = (ownUse: boolean, act: StockAct): PermissionKey => RIGHTS[act][ownUse ? 1 : 0];

/** Both rights of an act: a route asks for one of them before it knows the product, then `need`s the product's own. */
export const eitherRight = (act: StockAct): PermissionKey[] => RIGHTS[act];

export function need(who: Access, ownUse: boolean, act: StockAct): void {
  if (!hasPermission(who, rightFor(ownUse, act))) throw new AppError('FORBIDDEN');
}

/** Which products this person may see: a condition on the product aliased `p`. */
export function seesProduct(who: Access): SQL {
  const [sale, own] = [false, true].map((ownUse) => hasPermission(who, rightFor(ownUse, 'view')));
  if (sale && own) return sql`true`;
  if (sale) return sql`not p.own_use`;
  return own ? sql`p.own_use` : sql`false`;
}

export function refuseSale(name: string, ownUse: boolean): void {
  if (ownUse) throw new AppError('VALIDATION', `${name} is for own use and can't be sold.`, { ownUse: true });
}
