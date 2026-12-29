// Purchases, goods made here, their photos and a product's deliveries. The work is in purchases.ts.
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { product, purchase, purchasePhoto, supplier } from '../db/schema.ts';
import { PHOTO_BODY_LIMIT, photoOf } from '../photos.ts';
import {
  boughtFrom,
  cancelPurchase,
  changePurchase,
  deliveriesOf,
  lastPricesWithGst,
  preparePurchase,
  purchaseDetailOf,
  searchPurchases,
  unpricedCount,
  writePurchase,
  type Effects,
  type PurchaseRow,
  type Who,
} from '../purchases.ts';
import { eitherRight, need } from '../own-use.ts';
import { once } from '../request-key.ts';
import { createSupplierReturn, replacementArrived, replacementGivenUp, returnOf, supplierReturnDetailOf, undoSupplierReturn } from '../supplier-returns.ts';
import { belowZero, lockDrawers } from '../cashbook.ts';
import { paidBelowZero } from '../expenses.ts';
import { paymentDetailOf, paySupplier } from '../supplier-payments.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import {
  MAX_PURCHASE_PHOTOS,
  productDeliveriesQuery,
  productDeliveriesResponse,
  purchaseBody,
  purchaseCancelBody,
  purchaseChangeBody,
  purchaseChanged,
  purchaseDetail,
  purchaseFormQuery,
  purchaseFormResponse,
  purchaseSaved,
  purchaseSearchBody,
  purchaseSearchResponse,
  returnArrivedBody,
  returnGivenUpBody,
  returnUndoBody,
  supplierReturnAnswer,
  supplierReturnBody,
  supplierReturnDetail,
  supplierReturnSaved,
  unpricedResponse,
} from '../shared/purchase-schemas.ts';
import { productIdParam as idParam } from './products.ts';

const params = z.object({ id: z.string() });
const photoParams = z.object({ id: z.string(), no: z.string() });
const CLOSED = 'This branch is closed. Ask the owner to do this, or to open the branch.';

// The screens a purchase is recorded on read the suppliers and the purchases, so recording takes both rights.
function needsSuppliers(actor: Who['actor']): void {
  if (!hasPermission(actor, 'suppliers.view')) throw new AppError('FORBIDDEN', 'Recording purchases also needs the right to view suppliers. Ask the owner.');
}

export function inBranch<T>(req: FastifyRequest, fn: (tx: Tx, who: Who) => Promise<T>): Promise<T> {
  const { shopId } = req.shop;
  const record = (tx: Tx, actor: Who['actor'], branchId: string) => {
    needsSuppliers(actor);
    return fn(tx, { shopId, branchId, actor });
  };
  return branchWrite(req, 'purchases.create', record, { closedMessage: CLOSED });
}

// The purchase must be of a branch the person works in or once worked in; anything else is not there.
async function checkVisible(tx: Tx, req: FastifyRequest, id: string): Promise<void> {
  const { shopId, user } = req.shop;
  const [p] = await tx.select({ branchId: purchase.branchId }).from(purchase).where(and(eq(purchase.shopId, shopId), eq(purchase.id, id)));
  if (!p || ![...user.branchIds, ...user.archivedBranchIds].includes(p.branchId)) throw new AppError('NOT_FOUND');
}

// The purchase of the branch acted in, locked whatever its state.
async function lockPurchase(tx: Tx, who: Who, id: string): Promise<PurchaseRow> {
  const [p] = await tx.select().from(purchase).where(and(eq(purchase.shopId, who.shopId), eq(purchase.id, id))).for('update');
  if (!p || p.branchId !== who.branchId) throw new AppError('NOT_FOUND');
  return p;
}

// Assets bought are changed, cancelled and returned from Assets, or not at all.
function refuseAssets(p: PurchaseRow): PurchaseRow {
  if (p.kind === 'assets') throw new AppError('VALIDATION', 'Open it from Assets.');
  return p;
}

// The same, for a change: not of a cancelled one.
export async function lockOwn(tx: Tx, who: Who, id: string) {
  const p = await lockPurchase(tx, who, id);
  if (p.state === 'cancelled') throw new AppError('VALIDATION', "A cancelled purchase can't be changed.");
  return p;
}

const logPhoto = (tx: Tx, who: Who, notes: string) =>
  logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'purchase', notes });

function photoNo(raw: string): number {
  const no = Number(raw);
  if (!/^[0-9]$/.test(raw) || no < 1 || no > MAX_PURCHASE_PHOTOS) throw new AppError('NOT_FOUND');
  return no;
}

const onPhoto = (shopId: string, id: string, no: number) => and(eq(purchasePhoto.shopId, shopId), eq(purchasePhoto.purchaseId, id), eq(purchasePhoto.no, no));

export function purchaseRoutes(app: App): void {
  app.post(
    '/purchases',
    { config: { access: 'shop', branch: true }, schema: { body: purchaseBody, response: { 201: purchaseSaved } } },
    async (req, reply) => {
      const made = await inBranch(req, async (tx, who) => {
        const { pay, supplierId } = req.body;
        if (pay && !hasPermission(who.actor, 'purchases.pay')) throw new AppError('FORBIDDEN');
        // Only the ids are kept, so a repeat answers the purchase as it is now.
        const { id, paymentId } = await once(tx, who.shopId, req.body.requestKey, `POST /purchases ${who.actor.id} ${who.branchId}`, async () => {
          const prepared = await preparePurchase(tx, who, req.body);
          // The drawer before the purchase takes its number, the last lock.
          if (pay?.parts.some((p) => p.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId]);
          const { id } = await writePurchase(tx, who, prepared);
          return { id, paymentId: pay ? await paySupplier(tx, who, { supplierId: supplierId!, picks: [id], note: '', pay }) : undefined };
        });
        const saved = await purchaseDetailOf(tx, who.shopId, id, who.actor, paymentId);
        if (paymentId === undefined) return saved;
        return { ...saved, belowZero: await paidBelowZero(tx, who, await paymentDetailOf(tx, who.shopId, paymentId, who.actor)) };
      });
      return reply.code(201).send(made);
    },
  );

  // Changing and cancelling. A repeat answers what the first did, with the purchase as it is now.
  async function putRight(req: FastifyRequest, rawId: string, key: string, what: string, fn: (tx: Tx, who: Who, p: PurchaseRow) => Promise<Effects>) {
    const id = idParam(rawId);
    return inBranch(req, async (tx, who) => {
      const effects = await once(tx, who.shopId, key, `${what} ${who.actor.id} ${who.branchId} ${id}`, async () => fn(tx, who, refuseAssets(await lockOwn(tx, who, id))));
      return { purchase: await purchaseDetailOf(tx, who.shopId, id, who.actor), ...effects };
    });
  }

  app.put(
    '/purchases/:id',
    { config: { access: 'shop', branch: true }, schema: { params, body: purchaseChangeBody, response: { 200: purchaseChanged } } },
    async (req) => putRight(req, req.params.id, req.body.requestKey, 'PUT /purchases/:id', (tx, who, p) => changePurchase(tx, who, p, req.body)),
  );

  app.post(
    '/purchases/:id/cancel',
    { config: { access: 'shop', branch: true }, schema: { params, body: purchaseCancelBody, response: { 200: purchaseChanged } } },
    async (req) => putRight(req, req.params.id, req.body.requestKey, 'POST /purchases/:id/cancel', (tx, who, p) => cancelPurchase(tx, who, p, req.body)),
  );

  // ─── Returns to the supplier ─────────────────────────────────────────────

  // purchases.return and items.cost, from the branch of the purchase.
  function returning<T>(req: FastifyRequest, fn: (tx: Tx, who: Who) => Promise<T>): Promise<T> {
    const { shopId } = req.shop;
    requirePermission(req, 'items.cost');
    return branchWrite(req, 'purchases.return', (tx, actor, branchId) => fn(tx, { shopId, branchId, actor }), { closedMessage: CLOSED });
  }

  const answer = async (tx: Tx, who: Who, id: string) => {
    const made = await supplierReturnDetailOf(tx, who.shopId, id, who.actor);
    return { return: made, purchase: await purchaseDetailOf(tx, who.shopId, made.purchaseId, who.actor) };
  };

  // Whether a drawer or account that a return's money touched is now below zero.
  async function returnBelowZero(tx: Tx, who: Who, returnId: string) {
    const places = await tx.execute<{ branchId: string; accountId: string | null }>(
      sql`select branch_id as "branchId", account_id as "accountId" from cash_line where shop_id = ${who.shopId}::uuid and supplier_return_id = ${returnId}::uuid`,
    );
    return belowZero(tx, who.actor, who.shopId, places.rows);
  }

  app.post(
    '/purchases/:id/returns',
    { config: { access: 'shop', branch: true }, schema: { params, body: supplierReturnBody, response: { 201: supplierReturnSaved } } },
    async (req, reply) => {
      const id = idParam(req.params.id);
      const made = await returning(req, async (tx, who) => {
        const returnId = await once(tx, who.shopId, req.body.requestKey, `POST /purchases/:id/returns ${who.actor.id} ${who.branchId} ${id}`, async () =>
          createSupplierReturn(tx, who, refuseAssets(await lockPurchase(tx, who, id)), req.body),
        );
        const saved = await answer(tx, who, returnId);
        if (req.body.money === undefined) return saved;
        return { ...saved, belowZero: await returnBelowZero(tx, who, returnId) };
      });
      return reply.code(201).send(made);
    },
  );

  app.get('/supplier-returns/:id', { config: { access: 'shop' }, schema: { params, response: { 200: supplierReturnDetail } } }, async (req) => {
    requirePermission(req, 'suppliers.view');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      await checkVisible(tx, req, (await returnOf(tx, shopId, id)).purchaseId);
      return supplierReturnDetailOf(tx, shopId, id, user);
    });
  });

  // What happens to a return afterwards. Its purchase's row is locked first.
  function onReturn(req: FastifyRequest, rawId: string, key: string, what: string, fn: (tx: Tx, who: Who, p: PurchaseRow, id: string) => Promise<void>) {
    const id = idParam(rawId);
    return returning(req, async (tx, who) => {
      await once(tx, who.shopId, key, `${what} ${who.actor.id} ${who.branchId} ${id}`, async () => {
        const { purchaseId } = await returnOf(tx, who.shopId, id);
        await fn(tx, who, await lockPurchase(tx, who, purchaseId), id);
        return id;
      });
      const saved = await answer(tx, who, id);
      // Taking money out again warns as undoing a payment does.
      if (what !== 'POST /supplier-returns/:id/undo' || saved.return.moneyBack === undefined) return saved;
      return { ...saved, belowZero: await returnBelowZero(tx, who, id) };
    });
  }

  app.post(
    '/supplier-returns/:id/arrived',
    { config: { access: 'shop', branch: true }, schema: { params, body: returnArrivedBody, response: { 200: supplierReturnAnswer } } },
    async (req) => onReturn(req, req.params.id, req.body.requestKey, 'POST /supplier-returns/:id/arrived', (tx, who, p, id) => replacementArrived(tx, who, p, id, req.body)),
  );

  app.post(
    '/supplier-returns/:id/given-up',
    { config: { access: 'shop', branch: true }, schema: { params, body: returnGivenUpBody, response: { 200: supplierReturnAnswer } } },
    async (req) => onReturn(req, req.params.id, req.body.requestKey, 'POST /supplier-returns/:id/given-up', (tx, who, p, id) => replacementGivenUp(tx, who, p, id, req.body)),
  );

  app.post(
    '/supplier-returns/:id/undo',
    { config: { access: 'shop', branch: true }, schema: { params, body: returnUndoBody, response: { 200: supplierReturnSaved } } },
    async (req) => onReturn(req, req.params.id, req.body.requestKey, 'POST /supplier-returns/:id/undo', (tx, who, p, id) => undoSupplierReturn(tx, who, p, id, req.body)),
  );

  // A body, not a query string: the search text can be a name.
  app.post(
    '/purchases/search',
    { config: { access: 'shop', branch: true }, schema: { body: purchaseSearchBody, response: { 200: purchaseSearchResponse } } },
    async (req) => {
      requirePermission(req, 'suppliers.view');
      if (req.body.state === 'unpaid' || req.body.state === 'overdue') requirePermission(req, 'suppliers.financial');
      const { shopId, user } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, (tx) => searchPurchases(tx, { shopId, branchId, actor: user }, req.body));
    },
  );

  app.get('/purchases/unpriced', { config: { access: 'shop', branch: true }, schema: { response: { 200: unpricedResponse } } }, async (req) => {
    requirePermission(req, 'suppliers.view');
    requirePermission(req, 'items.cost');
    const { shopId } = req.shop;
    const branchId = req.branchId;
    return { count: await withShop(shopId, (tx) => unpricedCount(tx, shopId, branchId)) };
  });

  app.get(
    '/purchases/form',
    { config: { access: 'shop' }, schema: { querystring: purchaseFormQuery, response: { 200: purchaseFormResponse } } },
    async (req) => {
      requirePermission(req, 'purchases.create');
      const { shopId, user } = req.shop;
      needsSuppliers(user);
      const { supplierId } = req.query;
      return withShop(shopId, async (tx) => {
        const [found] = await tx.select({ id: supplier.id }).from(supplier).where(and(eq(supplier.shopId, shopId), eq(supplier.id, supplierId)));
        if (!found) throw new AppError('NOT_FOUND');
        return {
          pricesWithGst: await lastPricesWithGst(tx, shopId, supplierId),
          products: await boughtFrom(tx, shopId, supplierId, user),
        };
      });
    },
  );

  app.get('/purchases/:id', { config: { access: 'shop' }, schema: { params, response: { 200: purchaseDetail } } }, async (req) => {
    requirePermission(req, 'suppliers.view');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      await checkVisible(tx, req, id);
      return purchaseDetailOf(tx, shopId, id, user);
    });
  });

  app.get(
    '/products/:id/deliveries',
    { config: { access: 'shop', branch: true }, schema: { params, querystring: productDeliveriesQuery, response: { 200: productDeliveriesResponse } } },
    async (req) => {
      requirePermission(req, eitherRight('view'));
      const id = idParam(req.params.id);
      const { shopId, user } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        const [p] = await tx.select({ archivedAt: product.archivedAt, ownUse: product.ownUse }).from(product).where(and(eq(product.shopId, shopId), eq(product.id, id)));
        if (!p || p.archivedAt !== null) throw new AppError('NOT_FOUND');
        need(user, p.ownUse, 'view');
        return deliveriesOf(tx, shopId, branchId, id, user, req.query.before);
      });
    },
  );

  // ─── Photos of the supplier's bill ───────────────────────────────────────

  // The raw body parser sits in its own scope, as the product photo's does, so other routes still take JSON alone.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.put(
      '/purchases/:id/photos/:no',
      { config: { access: 'shop', branch: true }, bodyLimit: PHOTO_BODY_LIMIT, schema: { params: photoParams } },
      async (req, reply) => {
        requirePermission(req, 'purchases.create');
        const p = req.params as { id: string; no: string };
        const [id, no] = [idParam(p.id), photoNo(p.no)];
        const photo = photoOf(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        await inBranch(req, async (tx, who) => {
          const { number } = await lockOwn(tx, who, id);
          const [old] = await tx.select({ bytes: purchasePhoto.bytes }).from(purchasePhoto).where(onPhoto(who.shopId, id, no));
          if (old?.bytes.equals(photo.bytes)) return;
          // Without the price right, what is there stays: only an empty place is filled.
          if (old && !hasPermission(who.actor, 'items.cost')) throw new AppError('FORBIDDEN');
          await tx
            .insert(purchasePhoto)
            .values({ shopId: who.shopId, purchaseId: id, no, ...photo })
            .onConflictDoUpdate({ target: [purchasePhoto.shopId, purchasePhoto.purchaseId, purchasePhoto.no], set: photo });
          await logPhoto(tx, who, `${old ? 'Replaced' : 'Added'} a photo on purchase ${number}.`);
        });
        return reply.code(204).send();
      },
    );
  });

  app.delete('/purchases/:id/photos/:no', { config: { access: 'shop', branch: true }, schema: { params: photoParams } }, async (req, reply) => {
    const [id, no] = [idParam(req.params.id), photoNo(req.params.no)];
    await inBranch(req, async (tx, who) => {
      const { number } = await lockOwn(tx, who, id);
      const [there] = await tx.select({ no: purchasePhoto.no }).from(purchasePhoto).where(onPhoto(who.shopId, id, no));
      if (there && !hasPermission(who.actor, 'items.cost')) throw new AppError('FORBIDDEN');
      const gone = await tx.delete(purchasePhoto).where(onPhoto(who.shopId, id, no)).returning({ no: purchasePhoto.no });
      if (gone.length > 0) await logPhoto(tx, who, `Removed a photo from purchase ${number}.`);
    });
    return reply.code(204).send();
  });

  app.get('/purchases/:id/photos/:no', { config: { access: 'shop' }, schema: { params: photoParams } }, async (req, reply) => {
    requirePermission(req, 'items.cost');
    const [id, no] = [idParam(req.params.id), photoNo(req.params.no)];
    const { shopId } = req.shop;
    const photo = await withShop(shopId, async (tx) => {
      await checkVisible(tx, req, id);
      const [row] = await tx.select().from(purchasePhoto).where(onPhoto(shopId, id, no));
      return row;
    });
    if (!photo) throw new AppError('NOT_FOUND');
    const { v } = req.query as { v?: unknown };
    if (v === String(photo.version)) reply.header('cache-control', 'private, max-age=31536000, immutable');
    return reply.type(photo.type).send(photo.bytes);
  });
}
