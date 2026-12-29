import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { delivery, product, stockBatch, stockMovement, stockReason, variant } from '../db/schema.ts';
import { lossValues } from '../deliveries.ts';
import { formatMoney, formatQty, parseQty } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import {
  batchExpiryBody,
  batchesResponse,
  historyQuery,
  historyResponse,
  shortageClearBody,
  stockChangeResponse,
  stockInBody,
  stockOutBody,
  writeOffBody,
  type MovementType,
} from '../shared/product-schemas.ts';
import { logUse } from '../consumables.ts';
import { eitherRight, need, rightFor } from '../own-use.ts';
import { once } from '../request-key.ts';
import { addStock, changeBatchExpiry, clearShortage, lockForStock, removeStock, useStock, writeOffBatch, type LockedVariant, batchOrder, type StockTarget } from '../stock.ts';
import { productIdParam, variantStockOf } from './products.ts';

const params = z.object({ id: z.string() });
const HISTORY_PAGE = 50;

// Stock changes go through the engine after lockForStock. The answer is the variant's stock in the branch after the change.
export function stockRoutes(app: App): void {
  app.post(
    '/stock/in',
    { config: { access: 'shop', branch: true }, schema: { body: stockInBody, response: { 200: stockChangeResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const b = req.body;
      return branchWrite(req, eitherRight('in'), (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /stock/in ${user.id} ${branchId}`, async () => {
          const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
          const v = (await lockForStock(tx, t, [b.variantId])).get(b.variantId)!;
          need(actor, v.ownUse, 'in');
          await addStock(tx, t, v, {
            qty: parseQty(b.qty),
            inPieces: b.inPieces,
            expiryDate: b.expiryDate,
            type: 'in',
            source: b.source,
            notes: b.notes,
          });
          return { variantId: b.variantId, ...(await variantStockOf(tx, shopId, branchId, b.variantId)) };
        }),
      );
    },
  );

  app.post(
    '/stock/out',
    { config: { access: 'shop', branch: true }, schema: { body: stockOutBody, response: { 200: stockChangeResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const b = req.body;
      // consumables.issue too: what is for own use is used by the right to use it.
      return branchWrite(req, [...eitherRight('out'), rightFor(true, 'in')], (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /stock/out ${user.id} ${branchId}`, async () => {
          const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
          const v = (await lockForStock(tx, t, [b.variantId])).get(b.variantId)!;
          // The reason's name is copied into the movement, so the history keeps it after a rename or delete.
          const [reason] = await tx.select({ name: stockReason.name, isUse: stockReason.isUse }).from(stockReason).where(eq(stockReason.id, b.reasonId)).limit(1);
          if (!reason) throw new AppError('VALIDATION', 'Choose a reason from the list. It may have been removed.');
          // A use-reason marked a loss by hand stays a loss.
          const use = reason.isUse && !b.isLoss;
          need(actor, v.ownUse, use && v.ownUse ? 'in' : 'out');
          const out = { qty: parseQty(b.qty), inPieces: b.inPieces, reason: reason.name, notes: b.notes };
          if (use) {
            await useStock(tx, t, v, { ...out, personId: null, byCount: false });
            if (v.ownUse) await logUse(tx, t, v, out.qty, out.inPieces);
          } else await removeStock(tx, t, v, { ...out, isLoss: b.isLoss });
          return { variantId: b.variantId, ...(await variantStockOf(tx, shopId, branchId, b.variantId)) };
        }),
      );
    },
  );

  // "Correct the count" of what was sold without stock.
  app.post(
    '/stock/shortage/clear',
    { config: { access: 'shop', branch: true }, schema: { body: shortageClearBody, response: { 200: stockChangeResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const b = req.body;
      return branchWrite(req, eitherRight('out'), (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /stock/shortage/clear ${user.id} ${branchId}`, async () => {
          const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
          const v = (await lockForStock(tx, t, [b.variantId])).get(b.variantId)!;
          need(actor, v.ownUse, 'out');
          await clearShortage(tx, t, v, b.notes, { packs: parseQty(b.seen.packs), loose: parseQty(b.seen.loose) });
          return { variantId: b.variantId, ...(await variantStockOf(tx, shopId, branchId, b.variantId)) };
        }),
      );
    },
  );

  app.get(
    '/products/:id/batches',
    { config: { access: 'shop', branch: true }, schema: { params, response: { 200: batchesResponse } } },
    async (req) => {
      requirePermission(req, eitherRight('view'));
      const id = productIdParam(req.params.id);
      const { shopId, user } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        const [p] = await tx.select({ archivedAt: product.archivedAt, tracksExpiry: product.tracksExpiry, ownUse: product.ownUse }).from(product).where(eq(product.id, id)).limit(1);
        if (!p || p.archivedAt !== null) throw new AppError('NOT_FOUND');
        need(user, p.ownUse, 'view');
        const rows = await tx
          .select({
            id: stockBatch.id,
            variantId: stockBatch.variantId,
            qty: stockBatch.qty,
            looseQty: stockBatch.looseQty,
            expiryDate: stockBatch.expiryDate,
            version: stockBatch.version,
            cameOn: delivery.cameOn,
          })
          .from(stockBatch)
          .innerJoin(delivery, and(eq(delivery.shopId, stockBatch.shopId), eq(delivery.id, stockBatch.deliveryId)))
          .innerJoin(variant, and(eq(variant.shopId, stockBatch.shopId), eq(variant.id, stockBatch.variantId)))
          .where(and(eq(stockBatch.shopId, shopId), eq(stockBatch.branchId, branchId), eq(variant.productId, id), isNull(variant.archivedAt)))
          .orderBy(
            asc(variant.sortOrder),
            asc(variant.id),
            ...batchOrder(p.tracksExpiry),
          );
        return {
          items: rows.map((r) => ({
            id: r.id,
            variantId: r.variantId,
            packs: formatQty(parseQty(r.qty)),
            loose: formatQty(parseQty(r.looseQty)),
            expiryDate: r.expiryDate,
            version: r.version,
            cameOn: r.cameOn,
          })),
        };
      });
    },
  );

  app.get(
    '/products/:id/history',
    { config: { access: 'shop', branch: true }, schema: { params, querystring: historyQuery, response: { 200: historyResponse } } },
    async (req) => {
      requirePermission(req, 'activity.view');
      const id = productIdParam(req.params.id);
      const { shopId, user } = req.shop;
      const branchId = req.branchId;
      const before = req.query.before;
      const showCost = hasPermission(user, 'items.cost');
      return withShop(shopId, async (tx) => {
        const [p] = await tx.select({ name: product.name, archivedAt: product.archivedAt, ownUse: product.ownUse }).from(product).where(eq(product.id, id)).limit(1);
        if (!p || p.archivedAt !== null) throw new AppError('NOT_FOUND');
        if (p.ownUse) need(user, true, 'view');
        // Every variant of the product, removed ones included: their movements stay in the history.
        const ofProduct = inArray(stockMovement.variantId, tx.select({ id: variant.id }).from(variant).where(eq(variant.productId, id)));
        const scope = and(eq(stockMovement.shopId, shopId), eq(stockMovement.branchId, branchId), ofProduct);
        if (before !== undefined) {
          const [cursor] = await tx.select({ id: stockMovement.id }).from(stockMovement).where(and(scope, eq(stockMovement.id, before))).limit(1);
          if (!cursor) throw new AppError('VALIDATION', 'That page is out of date. Reload the history and try again.');
        }
        // Compared with the cursor row inside the database, so microseconds are kept. Fetches one extra row to know whether a next page exists.
        const rows = await tx
          .select({
            id: stockMovement.id,
            optionValues: variant.optionValues,
            type: stockMovement.type,
            qty: stockMovement.qty,
            inPieces: stockMovement.inPieces,
            unitName: stockMovement.unitName,
            reason: stockMovement.reason,
            isLoss: stockMovement.isLoss,
            lossValue: stockMovement.lossValue,
            lossEach: stockMovement.lossEach,
            lossSaved: stockMovement.lossSaved,
            packSize: product.packSize,
            source: stockMovement.source,
            notes: stockMovement.notes,
            actorName: stockMovement.actorName,
            billNumber: stockMovement.billNumber,
            createdAt: stockMovement.createdAt,
            left: sql<string | null>`case when stock_movement.type = 'used' then (stock_movement.qty - coalesce((select sum(g.qty) from stock_movement g
              where g.shop_id = stock_movement.shop_id and g.variant_id = stock_movement.variant_id and g.gives_back = stock_movement.id), 0))::text end`,
          })
          .from(stockMovement)
          .innerJoin(variant, and(eq(variant.shopId, stockMovement.shopId), eq(variant.id, stockMovement.variantId)))
          .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
          .where(
            and(
              scope,
              before === undefined
                ? undefined
                : sql`(${stockMovement.createdAt}, ${stockMovement.id}) < (select created_at, id from stock_movement where id = ${before}::uuid)`,
            ),
          )
          .orderBy(desc(stockMovement.createdAt), desc(stockMovement.id))
          .limit(HISTORY_PAGE + 1);
        const page = rows.slice(0, HISTORY_PAGE);
        // The value of a loss is cost, so only someone who may see cost gets it. Worked out, except for losses from before.
        const worth = showCost ? await lossValues(tx, shopId, page.filter((r) => r.isLoss && !r.lossSaved)) : new Map<string, bigint | null>();
        const lossValueOf = (r: (typeof page)[number]) => {
          if (r.lossSaved) return r.lossValue;
          const paise = worth.get(r.id);
          return paise === undefined || paise === null ? null : formatMoney(paise);
        };
        return {
          items: page.map((r) => ({
            id: r.id,
            variantLabel: r.optionValues.length > 0 ? `${p.name} (${r.optionValues.join(', ')})` : p.name,
            type: r.type as MovementType,
            qty: formatQty(parseQty(r.qty)),
            inPieces: r.inPieces,
            unitName: r.unitName,
            reason: r.reason,
            isLoss: r.isLoss,
            ...(showCost && lossValueOf(r) !== null ? { lossValue: lossValueOf(r)! } : {}),
            left: r.left === null ? null : formatQty(parseQty(r.left)),
            source: r.source,
            notes: r.notes,
            actorName: r.actorName,
            billNumber: r.billNumber,
            createdAt: r.createdAt.toISOString(),
          })),
          next: rows.length > HISTORY_PAGE ? page[HISTORY_PAGE - 1]!.id : null,
        };
      });
    },
  );

  app.patch(
    '/stock/batches/:id',
    { config: { access: 'shop', branch: true }, schema: { params, body: batchExpiryBody } },
    async (req, reply) => {
      // A malformed id cannot name a batch, so it is NOT_FOUND, as in productIdParam.
      const id = productIdParam(req.params.id);
      const { shopId } = req.shop;
      const b = req.body;
      await branchWrite(req, eitherRight('expiry'), (tx, actor, branchId) => {
        const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
        return onBatch(tx, t, id, (v) => {
          need(actor, v.ownUse, 'expiry');
          return changeBatchExpiry(tx, t, v, id, b.version, b.expiryDate);
        });
      });
      return reply.code(204).send();
    },
  );

  app.post(
    '/stock/batches/:id/write-off',
    { config: { access: 'shop', branch: true }, schema: { params, body: writeOffBody } },
    async (req, reply) => {
      const id = productIdParam(req.params.id);
      const { shopId } = req.shop;
      const b = req.body;
      await branchWrite(req, eitherRight('expiry'), (tx, actor, branchId) => {
        const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
        return onBatch(tx, t, id, (v) => {
          need(actor, v.ownUse, 'expiry');
          return writeOffBatch(tx, t, v, id, b.version);
        });
      });
      return reply.code(204).send();
    },
  );
}

// Finds the batch in the active branch to learn its variant, locks that variant, then runs the engine on it. A batch
// that is not in this branch is NOT_FOUND; one that vanished or changed meanwhile is STOCK_CHANGED, from the engine.
async function onBatch(tx: Tx, t: StockTarget, batchId: string, run: (v: LockedVariant) => Promise<void>): Promise<void> {
  const [row] = await tx
    .select({ variantId: stockBatch.variantId })
    .from(stockBatch)
    .where(and(eq(stockBatch.shopId, t.shopId), eq(stockBatch.branchId, t.branchId), eq(stockBatch.id, batchId)))
    .limit(1);
  if (!row) throw new AppError('NOT_FOUND');
  const v = (await lockForStock(tx, t, [row.variantId])).get(row.variantId)!;
  await run(v);
}
