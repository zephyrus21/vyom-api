// What is for own use: using it, putting it back (also a use of goods for sale), counting and the list of uses.
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { countStock, logUse, putBack } from '../consumables.ts';
import { withShop, type Tx } from '../db/client.ts';
import { category, person, product, shop, stockBatch, stockMovement, unit, variant } from '../db/schema.ts';
import { need } from '../own-use.ts';
import { once } from '../request-key.ts';
import { countBody, countListResponse, countResponse, putBackBody, useBody, usesQuery, usesResponse } from '../shared/consumable-schemas.ts';
import { formatQty, parseQty } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { stockChangeResponse } from '../shared/product-schemas.ts';
import { stockText } from '../shared/stock-rules.ts';
import { lockForStock, useStock, type LockedVariant, type StockTarget } from '../stock.ts';
import { productIdParam, variantStockOf } from './products.ts';

const params = z.object({ id: z.string() });
const USES_PAGE = 50;
const NOT_OWN = 'That product is not for own use.';
const refuseForSale = (ownUse: boolean) => {
  if (!ownUse) throw new AppError('VALIDATION', NOT_OWN);
};
const label = (name: string, options: string[]) => (options.length > 0 ? `${name} (${options.join(', ')})` : name);
const log = (tx: Tx, t: StockTarget, notes: string) => logActivity(tx, { shopId: t.shopId, branchId: t.branchId, actor: t.actor.id, type: 'consumable', notes });
const unitOf = (v: LockedVariant, inPieces: boolean) => (inPieces ? v.pieceUnit!.name : v.unit.name);

export function consumableRoutes(app: App): void {
  app.post(
    '/consumables/use',
    { config: { access: 'shop', branch: true }, schema: { body: useBody, response: { 200: stockChangeResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const b = req.body;
      return branchWrite(req, 'consumables.issue', (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /consumables/use ${user.id} ${branchId}`, async () => {
          const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
          const v = (await lockForStock(tx, t, [b.variantId])).get(b.variantId)!;
          refuseForSale(v.ownUse);
          need(actor, v.ownUse, 'in');
          const qty = parseQty(b.qty);
          await useStock(tx, t, v, { qty, inPieces: b.inPieces, personId: b.personId ?? null, reason: '', notes: b.notes, byCount: false });
          await logUse(tx, t, v, qty, b.inPieces);
          return { variantId: b.variantId, ...(await variantStockOf(tx, shopId, branchId, b.variantId)) };
        }),
      );
    },
  );

  // Own use by consumables.issue, goods for sale by stock.out: the product of the use decides.
  app.post(
    '/stock/uses/:id/put-back',
    { config: { access: 'shop', branch: true }, schema: { params, body: putBackBody, response: { 200: stockChangeResponse } } },
    async (req) => {
      const id = productIdParam(req.params.id);
      const { shopId, user } = req.shop;
      const b = req.body;
      return branchWrite(req, ['consumables.issue', 'stock.out'], (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /stock/uses/${id}/put-back ${user.id} ${branchId}`, async () => {
          const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
          const [use] = await tx
            .select({ variantId: stockMovement.variantId, inPieces: stockMovement.inPieces })
            .from(stockMovement)
            .where(and(eq(stockMovement.shopId, shopId), eq(stockMovement.branchId, branchId), eq(stockMovement.id, id), eq(stockMovement.type, 'used')));
          if (!use) throw new AppError('NOT_FOUND');
          const v = (await lockForStock(tx, t, [use.variantId])).get(use.variantId)!;
          need(actor, v.ownUse, v.ownUse ? 'in' : 'out');
          const qty = parseQty(b.qty);
          await putBack(tx, t, v, { useId: id, qty, notes: b.notes, byCount: false });
          if (v.ownUse) await log(tx, t, `Put back ${formatQty(qty)} ${unitOf(v, use.inPieces)} of ${v.label}.`);
          return { variantId: v.id, ...(await variantStockOf(tx, shopId, branchId, v.id)) };
        }),
      );
    },
  );

  app.get('/consumables/count', { config: { access: 'shop', branch: true }, schema: { response: { 200: countListResponse } } }, async (req) => {
    requirePermission(req, 'consumables.adjust');
    const { shopId } = req.shop;
    const branchId = req.branchId;
    return withShop(shopId, async (tx) => {
      const piece = alias(unit, 'piece_unit');
      const rows = await tx
        .select({
          variantId: variant.id,
          productId: product.id,
          productName: product.name,
          optionValues: variant.optionValues,
          categoryName: category.name,
          barcode: variant.barcode,
          unitName: unit.name,
          unitDecimals: unit.allowsDecimals,
          pieceName: piece.name,
          pieceDecimals: piece.allowsDecimals,
          packSize: product.packSize,
          packs: sql<string>`coalesce(sum(${stockBatch.qty}), 0)::text`,
          loose: sql<string>`coalesce(sum(${stockBatch.looseQty}), 0)::text`,
        })
        .from(variant)
        .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
        .innerJoin(unit, and(eq(unit.shopId, product.shopId), eq(unit.id, product.unitId)))
        .leftJoin(piece, and(eq(piece.shopId, product.shopId), eq(piece.id, product.pieceUnitId)))
        .leftJoin(category, and(eq(category.shopId, product.shopId), eq(category.id, product.categoryId)))
        .leftJoin(stockBatch, and(eq(stockBatch.shopId, variant.shopId), eq(stockBatch.variantId, variant.id), eq(stockBatch.branchId, branchId)))
        .where(and(eq(variant.shopId, shopId), product.ownUse, isNull(variant.archivedAt), isNull(product.archivedAt)))
        .groupBy(variant.id, product.id, unit.id, piece.id, category.id)
        .orderBy(asc(sql`lower(${product.name})`), asc(product.id), asc(variant.sortOrder), asc(variant.id));
      return {
        items: rows.map(({ productName, optionValues, ...r }) => ({
          ...r,
          name: label(productName, optionValues),
          pieceDecimals: r.pieceDecimals ?? false,
          packSize: r.packSize === null ? null : formatQty(parseQty(r.packSize)),
          packs: formatQty(parseQty(r.packs)),
          loose: formatQty(parseQty(r.loose)),
        })),
      };
    });
  });

  // All variants are locked up front, in id order. A line whose stock is no longer as seen, or whose item was put away or is
  // no longer for own use, is left and the others are saved.
  app.post(
    '/consumables/count',
    { config: { access: 'shop', branch: true }, schema: { body: countBody, response: { 200: countResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const b = req.body;
      return branchWrite(req, 'consumables.adjust', (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /consumables/count ${user.id} ${branchId}`, async () => {
          const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
          const ids = b.lines.map((l) => l.variantId);
          const locked = await lockForStock(tx, t, ids, { skipMissing: true });
          // Put away is told from unknown: an id that is no variant of this shop refuses the whole count.
          const known = await tx.select({ id: variant.id }).from(variant).where(and(eq(variant.shopId, shopId), inArray(variant.id, ids)));
          if (known.length !== ids.length) throw new AppError('NOT_FOUND');
          const lines = [];
          for (const l of b.lines) {
            const v = locked.get(l.variantId);
            if (!v?.ownUse) {
              lines.push({ variantId: l.variantId, state: 'changed' as const });
              continue;
            }
            need(actor, v.ownUse, 'out');
            const seen = { packs: parseQty(l.seen.packs), loose: parseQty(l.seen.loose) };
            const found = { packs: parseQty(l.found.packs), loose: parseQty(l.found.loose) };
            const state = await countStock(tx, t, v, { seen, found });
            if (state === 'saved') {
              const text = (a: { packs: bigint; loose: bigint }) => stockText({ packs: formatQty(a.packs), loose: formatQty(a.loose) }, v.unit.name, v.pieceUnit?.name ?? null);
              await log(tx, t, `Counted ${v.label}: ${text(seen)} expected, ${text(found)} found.`);
            }
            lines.push({ variantId: l.variantId, state });
          }
          return { lines };
        }),
      );
    },
  );

  app.get('/consumables/uses', { config: { access: 'shop', branch: true }, schema: { querystring: usesQuery, response: { 200: usesResponse } } }, async (req) => {
    requirePermission(req, 'consumables.view');
    const { shopId } = req.shop;
    const branchId = req.branchId;
    const { variantId, from, to, before } = req.query;
    return withShop(shopId, async (tx) => {
      if (variantId) {
        const [p] = await tx
          .select({ ownUse: product.ownUse })
          .from(variant)
          .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
          .where(and(eq(variant.shopId, shopId), eq(variant.id, variantId)));
        if (!p) throw new AppError('NOT_FOUND');
        refuseForSale(p.ownUse);
      }
      const [s] = from || to ? await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId)) : [];
      const scope = and(
        eq(stockMovement.shopId, shopId),
        eq(stockMovement.branchId, branchId),
        eq(stockMovement.type, 'used'),
        variantId ? eq(stockMovement.variantId, variantId) : undefined,
      );
      if (before) {
        const [cursor] = await tx.select({ id: stockMovement.id }).from(stockMovement).where(and(scope, eq(stockMovement.id, before)));
        if (!cursor) throw new AppError('VALIDATION', 'That page is out of date. Reload the list and try again.');
      }
      const rows = await tx
        .select({
          id: stockMovement.id,
          variantId: stockMovement.variantId,
          productName: product.name,
          optionValues: variant.optionValues,
          qty: stockMovement.qty,
          left: sql<string>`(${stockMovement.qty} - coalesce((select sum(g.qty) from stock_movement g
            where g.shop_id = stock_movement.shop_id and g.variant_id = stock_movement.variant_id and g.gives_back = stock_movement.id), 0))::text`,
          inPieces: stockMovement.inPieces,
          unitName: stockMovement.unitName,
          byCount: stockMovement.byCount,
          reason: stockMovement.reason,
          notes: stockMovement.notes,
          personName: person.name,
          actorName: stockMovement.actorName,
          createdAt: stockMovement.createdAt,
        })
        .from(stockMovement)
        .innerJoin(variant, and(eq(variant.shopId, stockMovement.shopId), eq(variant.id, stockMovement.variantId)))
        .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
        .leftJoin(person, and(eq(person.shopId, stockMovement.shopId), eq(person.id, stockMovement.personId)))
        .where(
          and(
            scope,
            product.ownUse,
            from ? sql`${stockMovement.createdAt} >= (${from}::date::timestamp at time zone ${s!.timezone})` : undefined,
            to ? sql`${stockMovement.createdAt} < ((${to}::date + 1)::timestamp at time zone ${s!.timezone})` : undefined,
            before ? sql`(${stockMovement.createdAt}, ${stockMovement.id}) < (select created_at, id from stock_movement where id = ${before}::uuid)` : undefined,
          ),
        )
        .orderBy(desc(stockMovement.createdAt), desc(stockMovement.id))
        .limit(USES_PAGE + 1);
      const page = rows.slice(0, USES_PAGE);
      return {
        items: page.map(({ productName, optionValues, ...r }) => ({
          ...r,
          name: label(productName, optionValues),
          qty: formatQty(parseQty(r.qty)),
          left: formatQty(parseQty(r.left)),
          unitName: r.unitName!,
          createdAt: r.createdAt.toISOString(),
        })),
        next: rows.length > USES_PAGE ? page[USES_PAGE - 1]!.id : null,
      };
    });
  });
}
