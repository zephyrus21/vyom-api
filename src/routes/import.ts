import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import type { Tx } from '../db/client.ts';
import { category, product, shop, unit, variant } from '../db/schema.ts';
import { IMPORT_TEMPLATE, key, planImport, type ImportContext } from '../import.ts';
import { eitherRight, rightFor } from '../own-use.ts';
import { once } from '../request-key.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import { importPreview } from '../shared/product-schemas.ts';
import type { Actor } from '../shared/staff-rules.ts';
import { todayIn } from '../shared/stock-rules.ts';
import { createProduct } from './products.ts';

// Above the file limit, so a file a little too large reaches the handler; anything bigger is refused by Fastify with 413.
const IMPORT_BODY_LIMIT = 1_000_000;

const importQuery = z.strictObject({ key: z.uuid().transform((id) => id.toLowerCase()) });
const importResult = z.object({ products: z.int().min(0), variants: z.int().min(0) });

function textOf(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new AppError('IMPORT_INVALID', "This file isn't UTF-8 text. In Excel, choose Save As, then CSV UTF-8, and upload it again.");
  }
}

// One short message for the whole file. The rows that need fixing come from the preview, which the screen runs again.
const changed = () => new AppError('IMPORT_INVALID', 'Nothing was imported. The shop changed since the file was checked.');

// What the plan needs, read inside the caller's transaction. Every category, then every unit, is share-locked in id order, the
// order checkRefs uses, so a list edit cannot deadlock with an import. Lists are small, so the whole list is locked.
async function importContext(tx: Tx, shopId: string, actor: Actor): Promise<ImportContext> {
  const categories = await tx
    .select({ id: category.id, name: category.name })
    .from(category)
    .where(eq(category.shopId, shopId))
    .orderBy(asc(category.id))
    .for('share');
  const units = await tx
    .select({ id: unit.id, name: unit.name, allowsDecimals: unit.allowsDecimals })
    .from(unit)
    .where(eq(unit.shopId, shopId))
    .orderBy(asc(unit.id))
    .for('share');
  const names = await tx
    .select({ name: product.name })
    .from(product)
    .where(and(eq(product.shopId, shopId), isNull(product.archivedAt)));
  const barcodes = await tx
    .select({ barcode: variant.barcode })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .where(and(eq(variant.shopId, shopId), isNull(variant.archivedAt), isNull(product.archivedAt), isNotNull(variant.barcode)));
  const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId)).limit(1);
  return {
    today: todayIn(s!.timezone),
    categories,
    units,
    takenNames: names.map((n) => n.name),
    takenBarcodes: barcodes.map((b) => b.barcode!),
    can: {
      lists: hasPermission(actor, 'store.lists'),
      cost: hasPermission(actor, 'items.cost'),
      create: hasPermission(actor, rightFor(false, 'create')),
      stockIn: hasPermission(actor, rightFor(false, 'in')),
      ownCreate: hasPermission(actor, rightFor(true, 'create')),
      ownStockIn: hasPermission(actor, rightFor(true, 'in')),
    },
  };
}

// Checks the file again against the shop as it is now, then creates everything in this transaction. Any problem, including a
// name or barcode another write took after the plan, refuses the whole file with its row.
async function importProducts(tx: Tx, shopId: string, actor: Actor, branchId: string, text: string) {
  const ctx = await importContext(tx, shopId, actor);
  const plan = planImport(text, ctx);
  if (plan.preview.errors.length > 0) throw changed();

  const ids = new Map(ctx.categories.map((c) => [key(c.name), c.id]));
  for (const name of plan.preview.newCategories) {
    // On conflict, someone else added it at the same moment: the read below then finds their row.
    await tx
      .insert(category)
      .values({ shopId, name, sortOrder: sql`(select coalesce(max(sort_order), 0) + 1 from category)` })
      .onConflictDoNothing();
    const [row] = await tx
      .select({ id: category.id })
      .from(category)
      .where(and(eq(category.shopId, shopId), sql`lower(${category.name}) = lower(${name})`))
      .limit(1);
    ids.set(key(name), row!.id);
  }

  const target = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
  for (const p of plan.products) {
    try {
      const categoryId = p.categoryName === null ? null : ids.get(key(p.categoryName))!;
      await createProduct(tx, target, { ...p.fields, categoryId }, actor);
    } catch (error) {
      if (error instanceof AppError && (error.code === 'PRODUCT_NAME_TAKEN' || error.code === 'BARCODE_TAKEN')) {
        throw changed();
      }
      throw error;
    }
  }
  return { products: plan.products.length, variants: plan.preview.variants };
}

export function importRoutes(app: App): void {
  app.get('/products/import/template', { config: { access: 'shop' } }, async (req, reply) => {
    requirePermission(req, eitherRight('create'));
    return reply.type('text/csv; charset=utf-8').send(IMPORT_TEMPLATE);
  });

  // The CSV body has its own parser, as the photo upload does, so the other routes still take JSON alone.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    const bytesOf = (body: unknown) => (Buffer.isBuffer(body) ? body : Buffer.alloc(0));

    scope.post(
      '/products/import/preview',
      { config: { access: 'shop', branch: true }, bodyLimit: IMPORT_BODY_LIMIT, schema: { response: { 200: importPreview } } },
      async (req) => {
        requirePermission(req, eitherRight('create'));
        const { shopId } = req.shop;
        const text = textOf(bytesOf(req.body));
        return shopWrite(req, eitherRight('create'), async (tx, actor) => planImport(text, await importContext(tx, shopId, actor)).preview);
      },
    );

    scope.post(
      '/products/import',
      { config: { access: 'shop', branch: true }, bodyLimit: IMPORT_BODY_LIMIT, schema: { querystring: importQuery, response: { 201: importResult } } },
      async (req, reply) => {
        requirePermission(req, eitherRight('create'));
        const { shopId, user } = req.shop;
        const text = textOf(bytesOf(req.body));
        const { key: requestKey } = req.query as z.infer<typeof importQuery>;
        const result = await branchWrite(req, eitherRight('create'), (tx, actor, branchId) =>
          once(tx, shopId, requestKey, `POST /products/import ${user.id} ${branchId}`, () => importProducts(tx, shopId, actor, branchId, text)),
        );
        return reply.code(201).send(result);
      },
    );
  });
}
