import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { billLine, branch, category, product, purchaseLine, shop, shopSettings, stock, stockBatch, stockMovement, unit, variant } from '../db/schema.ts';
import { formatMoney, formatQty, parseMoney, parseQty } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, type Access, type PermissionKey } from '../shared/permissions.ts';
import {
  detailLabelsResponse,
  hsnBody,
  productCreateBody,
  productDetail,
  productFields,
  productListQuery,
  productListResponse,
  productSummaryQuery,
  productUpdateBody,
  summaryResponse,
  type ProductFields,
} from '../shared/product-schemas.ts';
import { idResponse } from '../shared/schemas.ts';
import type { Actor } from '../shared/staff-rules.ts';
import { sellable, stockStatus, todayIn, wholeUnits, type BatchQty } from '../shared/stock-rules.ts';
import { addStock, lockForStock, type StockTarget } from '../stock.ts';
import { once } from '../request-key.ts';
import { eitherRight, need, rightFor, seesProduct } from '../own-use.ts';
import { priceUnknown } from '../deliveries.ts';
import { PHOTO_BODY_LIMIT, deletePhoto, getPhoto, photoOf, photoVersionColumn, photoVersionOfListRow, putPhoto, removePhoto } from '../photos.ts';

type ProductUpdate = z.infer<typeof productUpdateBody>;
type ProductDetail = z.infer<typeof productDetail>;
type VariantInput = ProductFields['variants'][number];

const params = z.object({ id: z.string() });

// A malformed id cannot name a product, so it gets the same NOT_FOUND as an unknown one.
export function productIdParam(raw: string): string {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new AppError('NOT_FOUND');
  return parsed.data.toLowerCase();
}

const barcodeOf = (barcode: string): string | null => (barcode === '' ? null : barcode);
const hsnOf = (hsn: string): string | null => (hsn === '' ? null : hsn);
const qtyOf = (text: string | null): bigint | null => (text === null ? null : parseQty(text));
const labelOf = (name: string, values: string[]): string => (values.length > 0 ? `${name} (${values.join(', ')})` : name);

// A cost is any value sent for it, null included. Checked before any lock, so nothing is written for a refused request.
function checkCostAccess(access: Access, variants: VariantInput[]): void {
  if (variants.some((v) => v.costPrice !== undefined) && !hasPermission(access, 'items.cost')) throw new AppError('FORBIDDEN');
}

// Turns the database errors a write can raise into the answers the shop sees. Anything else is passed on unchanged.
// No foreign-key case: checkRefs share-locks the list rows a product names, and a list delete waits for those locks before it
// deletes, so a row the product names cannot vanish before the write commits.
function mapWriteError(error: unknown): unknown {
  const violated = uniqueViolation(error);
  if (violated === 'product_shop_name_key') return new AppError('PRODUCT_NAME_TAKEN');
  if (violated === 'variant_shop_barcode_key') return new AppError('BARCODE_TAKEN');
  return error;
}

// Names a barcode of the request that another product of this shop already has, before anything is written. The unique index
// still guards against two saves at once, without the number: under row-level security PostgreSQL leaves it out of its error.
async function checkBarcodes(tx: Tx, shopId: string, variants: VariantInput[], productId?: string): Promise<void> {
  const codes = variants.flatMap((v) => (v.barcode === '' ? [] : [v.barcode]));
  if (codes.length === 0) return;
  const rows = await tx
    .select({ barcode: variant.barcode })
    .from(variant)
    .where(
      and(eq(variant.shopId, shopId), inArray(variant.barcode, codes), isNull(variant.archivedAt), productId ? ne(variant.productId, productId) : undefined),
    );
  const taken = codes.find((code) => rows.some((r) => r.barcode === code));
  if (taken !== undefined) {
    throw new AppError('BARCODE_TAKEN', `The barcode ${taken} belongs to another product. Check it, or remove it from that product first.`);
  }
}

// Each list entry the product names must exist in this shop. Row-level security hides other shops' rows, so they count as missing.
async function checkRefs(tx: Tx, p: Pick<ProductFields, 'categoryId' | 'unitId' | 'pieceUnitId' | 'packSize'>): Promise<void> {
  // Share locks: a list delete or change waits for this save, and this save sees a list entry as it is when it commits.
  if (p.categoryId !== null) {
    const [found] = await tx.select({ id: category.id }).from(category).where(eq(category.id, p.categoryId)).limit(1).for('share');
    if (!found) throw new AppError('VALIDATION', 'Choose a category from the list. It may have been removed.');
  }
  const units = await tx
    .select({ id: unit.id, name: unit.name, allowsDecimals: unit.allowsDecimals })
    .from(unit)
    .where(inArray(unit.id, [p.unitId, ...(p.pieceUnitId === null ? [] : [p.pieceUnitId])]))
    .orderBy(asc(unit.id))
    .for('share');
  if (!units.some((u) => u.id === p.unitId)) throw new AppError('VALIDATION', 'Choose a unit from the list. It may have been removed.');
  if (p.pieceUnitId !== null) {
    const pieceUnit = units.find((u) => u.id === p.pieceUnitId);
    if (!pieceUnit) throw new AppError('VALIDATION', 'Choose a piece unit from the list. It may have been removed.');
    if (p.packSize !== null && !pieceUnit.allowsDecimals && !wholeUnits(parseQty(p.packSize))) {
      throw new AppError('VALIDATION', `The pack size must be a whole number of ${pieceUnit.name}.`);
    }
  }
}

// Branches holding packs or loose pieces of these variants. Expired stock counts, because it is still on hand.
async function branchesWithStock(tx: Tx, variantIds: string[]): Promise<string[]> {
  if (variantIds.length === 0) return [];
  const rows = await tx
    .selectDistinct({ branchId: stockBatch.branchId })
    .from(stockBatch)
    .where(and(inArray(stockBatch.variantId, variantIds), or(sql`${stockBatch.qty} > 0`, sql`${stockBatch.looseQty} > 0`)));
  return rows.map((r) => r.branchId);
}

// Branches where something of these variants was sold without stock and is not yet settled.
async function branchesShort(tx: Tx, variantIds: string[]): Promise<string[]> {
  if (variantIds.length === 0) return [];
  const rows = await tx
    .selectDistinct({ branchId: stock.branchId })
    .from(stock)
    .where(and(inArray(stock.variantId, variantIds), or(sql`${stock.shortQty} > 0`, sql`${stock.shortLoose} > 0`)));
  return rows.map((r) => r.branchId);
}

// Refuses while a branch has something of these sold without stock: the change would leave that figure meaning nothing.
async function refuseShort(tx: Tx, actor: Actor, variantIds: string[], cannot: string): Promise<void> {
  const short = await branchesShort(tx, variantIds);
  if (short.length === 0) return;
  throw new AppError(
    'HAS_STOCK',
    `${cannot} while something is sold without stock at ${await stockWhere(tx, actor, short)}. Choose “Correct the count” on the product's stock first.`,
  );
}

// Only what isn't counted can have its price typed on the bill.
function checkAsksPrice(countsStock: boolean, asksPrice: boolean): void {
  if (countsStock && asksPrice) {
    throw new AppError('VALIDATION', "Turn on “Don't count stock” to use “Ask the price when billing”.");
  }
}

function checkOwnUse(countsStock: boolean, ownUse: boolean): void {
  if (ownUse && !countsStock) {
    throw new AppError('VALIDATION', "Only a product whose stock is counted can be for own use. Count its stock, or keep it for sale.");
  }
}

// Variants with stock movements, on a bill or on a purchase. Their history must stay, so they are archived, not deleted.
async function variantsWithHistory(tx: Tx, variantIds: string[]): Promise<Set<string>> {
  if (variantIds.length === 0) return new Set();
  const rows = await tx
    .selectDistinct({ variantId: stockMovement.variantId })
    .from(stockMovement)
    .where(inArray(stockMovement.variantId, variantIds))
    .union(tx.selectDistinct({ variantId: billLine.variantId }).from(billLine).where(inArray(billLine.variantId, variantIds)))
    .union(tx.selectDistinct({ variantId: purchaseLine.variantId }).from(purchaseLine).where(inArray(purchaseLine.variantId, variantIds)));
  return new Set(rows.map((r) => r.variantId));
}

// Names the branches of the person's own that hold stock, and says "another branch" when one they cannot see does too.
async function stockWhere(tx: Tx, actor: Actor, branchIds: string[]): Promise<string> {
  const assigned = new Set([...actor.branchIds, ...actor.archivedBranchIds]);
  const mine = branchIds.filter((id) => assigned.has(id));
  const names =
    mine.length === 0
      ? []
      : (await tx.select({ name: branch.name }).from(branch).where(inArray(branch.id, mine)).orderBy(asc(branch.createdAt), asc(branch.id))).map(
          (r) => r.name,
        );
  if (branchIds.some((id) => !assigned.has(id))) names.push('another branch');
  return names.join(', ');
}

// Removes variants with no stock left. A variant with history is archived; one without is deleted with its empty batch rows,
// which would otherwise block the delete.
async function removeVariants(tx: Tx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const history = await variantsWithHistory(tx, ids);
  const archive = ids.filter((id) => history.has(id));
  const drop = ids.filter((id) => !history.has(id));
  if (archive.length > 0) await tx.update(variant).set({ archivedAt: new Date() }).where(inArray(variant.id, archive));
  if (drop.length > 0) {
    await tx.delete(stockBatch).where(inArray(stockBatch.variantId, drop));
    await tx.delete(variant).where(inArray(variant.id, drop));
  }
}

// What is written about products for own use is read with consumables.view only (routes/activity.ts).
export const logType = (ownUse: boolean) => (ownUse ? 'consumable' : 'product');

// Creates the product, its variants and any opening stock, in the caller's transaction. The route has already checked the
// branch and the person's permissions. The import calls this for each product in one transaction, so it opens no transaction
// and reads no request. `access` says whether the person may set cost and opening stock.
export async function createProduct(tx: Tx, t: StockTarget, body: ProductFields, access: Access): Promise<string> {
  if (body.variants.some((v) => v.id !== undefined)) throw new AppError('VALIDATION', 'A new product cannot name existing variants.');
  checkCostAccess(access, body.variants);
  const countsStock = body.countsStock ?? true;
  const asksPrice = body.asksPrice ?? false;
  checkAsksPrice(countsStock, asksPrice);
  const ownUse = body.ownUse ?? false;
  checkOwnUse(countsStock, ownUse);
  const ids = body.variants.map(() => randomUUID());
  const openings = body.variants
    .map((v, i) => ({ id: ids[i]!, v }))
    .filter(({ v }) => v.openingQty !== undefined && parseQty(v.openingQty) > 0n);
  if (openings.length > 0) need(access, ownUse, 'in');
  if (openings.length > 0 && !countsStock) {
    throw new AppError('VALIDATION', "Stock isn't counted for this product. Leave the opening stock empty.");
  }
  await checkRefs(tx, body);

  try {
    const [{ id: productId }] = await tx
      .insert(product)
      .values({
        shopId: t.shopId,
        name: body.name,
        categoryId: body.categoryId,
        unitId: body.unitId,
        hsn: hsnOf(body.hsn),
        gstRate: body.gstRate,
        tracksExpiry: body.tracksExpiry,
        countsStock,
        asksPrice,
        returnable: body.returnable,
        ownUse,
        lowStockLevel: body.lowStockLevel,
        packSize: body.packSize,
        pieceUnitId: body.pieceUnitId,
        optionNames: body.optionNames,
        details: body.details,
      })
      .returning({ id: product.id });
    await tx.insert(variant).values(
      body.variants.map((v, i) => ({
        id: ids[i]!,
        shopId: t.shopId,
        productId,
        optionValues: v.optionValues,
        // What is for own use has no selling price.
        price: ownUse ? '0' : v.price,
        costPrice: v.costPrice ?? null,
        piecePrice: ownUse ? null : v.piecePrice,
        barcode: barcodeOf(v.barcode),
        sortOrder: i + 1,
      })),
    );
    if (openings.length > 0) {
      const locked = await lockForStock(tx, t, openings.map((o) => o.id));
      for (const { id, v } of openings) {
        await addStock(tx, t, locked.get(id)!, {
          qty: parseQty(v.openingQty!),
          inPieces: false,
          expiryDate: v.openingExpiry ?? null,
          type: 'opening',
          source: '',
          notes: '',
        });
      }
    }
    await logActivity(tx, { shopId: t.shopId, actor: t.actor.id, type: logType(ownUse), notes: `Added ${body.name}.` });
    return productId;
  } catch (error) {
    throw mapWriteError(error);
  }
}

// Saves an edit. Locks the product, then its live variants by id, and only then reads stock. A stock change holds the variant
// lock while it works, so this save waits for it and then sees its result.
async function updateProduct(tx: Tx, shopId: string, actor: Actor, id: string, body: ProductUpdate): Promise<void> {
  if (body.variants.some((v) => v.openingQty !== undefined && parseQty(v.openingQty) > 0n)) {
    throw new AppError('VALIDATION', 'Add opening stock with Stock in, not when editing a product.');
  }
  checkCostAccess(actor, body.variants);

  const [current] = await tx.select().from(product).where(eq(product.id, id)).for('update');
  if (!current || current.archivedAt !== null) throw new AppError('NOT_FOUND');
  // A change of the mark needs the right of both.
  const ownUse = body.ownUse ?? current.ownUse;
  need(actor, current.ownUse, 'edit');
  need(actor, ownUse, 'edit');
  if (current.version !== body.version) throw new AppError('PRODUCT_CHANGED');
  const live = await tx
    .select()
    .from(variant)
    .where(and(eq(variant.productId, id), isNull(variant.archivedAt)))
    .orderBy(asc(variant.id))
    .for('update');
  const stored = new Map(live.map((v) => [v.id, v]));
  if (body.variants.some((v) => v.id !== undefined && !stored.has(v.id))) {
    throw new AppError('VALIDATION', 'A variant in the form is no longer part of this product. Reload the product and try again.');
  }
  await checkRefs(tx, body);
  const countsStock = body.countsStock ?? current.countsStock;
  const asksPrice = body.asksPrice ?? current.asksPrice;
  checkAsksPrice(countsStock, asksPrice);
  const returnable = body.returnable ?? current.returnable;
  checkOwnUse(countsStock, ownUse);
  if (current.ownUse && !ownUse && body.variants.some((v) => parseMoney(v.price) === 0n)) {
    throw new AppError('VALIDATION', 'Enter a selling price, to sell this again.');
  }
  // While it is for own use, a selling price is not shown, so what is sent back is not it: the stored one stays.
  const priced = (v: VariantInput, old: (typeof live)[number] | undefined) =>
    ownUse ? { price: old?.price ?? '0', piecePrice: body.packSize === null ? null : (old?.piecePrice ?? null) } : { price: v.price, piecePrice: v.piecePrice };

  // Stock is read only now, after the locks above.
  const liveIds = live.map((v) => v.id);
  if (ownUse && !current.ownUse) {
    const short = await branchesShort(tx, liveIds);
    if (short.length > 0) {
      throw new AppError('HAS_STOCK', `Can't mark this for own use while something is sold without stock at ${await stockWhere(tx, actor, short)}. Correct the count first.`);
    }
  }
  const unitChanges: [string, boolean][] = [
    ['unit', current.unitId !== body.unitId],
    ['pack size', qtyOf(current.packSize) !== qtyOf(body.packSize)],
    ['piece unit', current.pieceUnitId !== body.pieceUnitId],
  ];
  const changedUnits = unitChanges.filter(([, changed]) => changed).map(([label]) => label);
  if (changedUnits.length > 0) {
    await refuseShort(tx, actor, liveIds, `Can't change the ${changedUnits.join(', ')}`);
    const held = await branchesWithStock(tx, liveIds);
    if (held.length > 0) {
      throw new AppError('HAS_STOCK', `Can't change the ${changedUnits.join(', ')} while there is stock at ${await stockWhere(tx, actor, held)}. Take it out with Stock out first.`);
    }
  }
  if (current.countsStock !== countsStock) {
    await refuseShort(tx, actor, liveIds, "Can't change “Don't count stock”");
    const held = await branchesWithStock(tx, liveIds);
    if (held.length > 0) {
      throw new AppError('HAS_STOCK', `Can't change “Don't count stock” while there is stock at ${await stockWhere(tx, actor, held)}. Take it out with Stock out first.`);
    }
  }
  const kept = new Set(body.variants.flatMap((v) => (v.id === undefined ? [] : [v.id])));
  const removed = live.filter((v) => !kept.has(v.id));
  const removedIds = removed.map((v) => v.id);
  if ((await branchesShort(tx, removedIds)).length > 0 || (await branchesWithStock(tx, removedIds)).length > 0) {
    // Only now, on the way to refusing: which of the removed options is in the way. The first is named.
    for (const v of removed) {
      const name = v.optionValues.length > 0 ? v.optionValues.join(' / ') : 'This product';
      await refuseShort(tx, actor, [v.id], `Can't remove ${name}`);
      const held = await branchesWithStock(tx, [v.id]);
      if (held.length === 0) continue;
      throw new AppError('HAS_STOCK', `${name} still has stock at ${await stockWhere(tx, actor, held)}. Take it out with Stock out first.`);
    }
  }

  const otherChanges: [string, boolean][] = [
    ['name', current.name !== body.name],
    ['category', current.categoryId !== body.categoryId],
    ['HSN', current.hsn !== hsnOf(body.hsn)],
    ['GST rate', formatMoney(parseMoney(current.gstRate)) !== body.gstRate],
    ['expiry tracking', current.tracksExpiry !== body.tracksExpiry],
    ['stock counting', current.countsStock !== countsStock],
    ['price on the bill', current.asksPrice !== asksPrice],
    ['can be returned', current.returnable !== returnable],
    ['for own use', current.ownUse !== ownUse],
    ['low stock level', qtyOf(current.lowStockLevel) !== qtyOf(body.lowStockLevel)],
    ['options', JSON.stringify(current.optionNames) !== JSON.stringify(body.optionNames)],
    ['extra details', JSON.stringify(current.details) !== JSON.stringify(body.details)],
  ];
  const changedFields = [...unitChanges, ...otherChanges].filter(([, changed]) => changed).map(([label]) => label);
  await checkBarcodes(tx, shopId, body.variants, id);

  try {
    await tx
      .update(product)
      .set({
        name: body.name,
        categoryId: body.categoryId,
        unitId: body.unitId,
        hsn: hsnOf(body.hsn),
        gstRate: body.gstRate,
        tracksExpiry: body.tracksExpiry,
        countsStock,
        asksPrice,
        returnable,
        ownUse,
        lowStockLevel: body.lowStockLevel,
        packSize: body.packSize,
        pieceUnitId: body.pieceUnitId,
        optionNames: body.optionNames,
        details: body.details,
        version: current.version + 1,
      })
      .where(eq(product.id, id));
    await removeVariants(tx, removed.map((v) => v.id));
    // Barcodes are cleared before any are set, so two variants can swap theirs in one save.
    const clear = body.variants.flatMap((v) => {
      const old = v.id === undefined ? undefined : stored.get(v.id);
      return old && old.barcode !== null && old.barcode !== barcodeOf(v.barcode) ? [old.id] : [];
    });
    if (clear.length > 0) await tx.update(variant).set({ barcode: null }).where(inArray(variant.id, clear));
    // One statement for every variant in the form: existing ones are updated in place, new ones are inserted.
    await tx
      .insert(variant)
      .values(
        body.variants.map((v, i) => {
          const old = v.id === undefined ? undefined : stored.get(v.id);
          return {
            id: v.id ?? randomUUID(),
            shopId,
            productId: id,
            optionValues: v.optionValues,
            ...priced(v, old),
            // Left out: the stored cost stays, read under this transaction's lock.
            costPrice: v.costPrice !== undefined ? v.costPrice : (old?.costPrice ?? null),
            barcode: barcodeOf(v.barcode),
            sortOrder: i + 1,
          };
        }),
      )
      .onConflictDoUpdate({
        target: variant.id,
        set: {
          optionValues: sql`excluded.option_values`,
          price: sql`excluded.price`,
          costPrice: sql`excluded.cost_price`,
          piecePrice: sql`excluded.piece_price`,
          barcode: sql`excluded.barcode`,
          sortOrder: sql`excluded.sort_order`,
        },
      });
  } catch (error) {
    throw mapWriteError(error);
  }

  // Barcodes and option values are not in the field list, so each change is named here, using the labels as they were and are.
  const barcodeParts = body.variants.flatMap((v) => {
    const old = v.id === undefined ? undefined : stored.get(v.id);
    return old && old.barcode !== barcodeOf(v.barcode) ? [`barcode of ${labelOf(body.name, v.optionValues)}`] : [];
  });
  const renameParts = body.variants.flatMap((v) => {
    const old = v.id === undefined ? undefined : stored.get(v.id);
    return old && JSON.stringify(old.optionValues) !== JSON.stringify(v.optionValues)
      ? [`renamed ${labelOf(current.name, old.optionValues)} to ${labelOf(body.name, v.optionValues)}`]
      : [];
  });

  // About own use when it is that now or was until now.
  const type = logType(ownUse || current.ownUse);
  // The log names prices and piece prices as they were and are. A cost change is recorded without its amounts.
  for (const v of body.variants) {
    const old = v.id === undefined ? undefined : stored.get(v.id);
    if (!old) continue;
    const label = labelOf(body.name, v.optionValues);
    const now = priced(v, old);
    if (parseMoney(old.price) !== parseMoney(now.price)) {
      await logActivity(tx, {
        shopId,
        actor: actor.id,
        type,
        notes: `Changed the price of ${label} from ${formatMoney(parseMoney(old.price))} to ${now.price}.`,
      });
    }
    const oldPiece = old.piecePrice === null ? null : parseMoney(old.piecePrice);
    const newPiece = now.piecePrice === null ? null : parseMoney(now.piecePrice);
    if (oldPiece !== newPiece) {
      const shown = (paise: bigint | null) => (paise === null ? 'none' : formatMoney(paise));
      await logActivity(tx, {
        shopId,
        actor: actor.id,
        type,
        notes: `Changed the piece price of ${label} from ${shown(oldPiece)} to ${shown(newPiece)}.`,
      });
    }
    const oldCost = old.costPrice === null ? null : parseMoney(old.costPrice);
    const newCost = v.costPrice === undefined ? oldCost : v.costPrice === null ? null : parseMoney(v.costPrice);
    if (oldCost !== newCost) {
      await logActivity(tx, { shopId, actor: actor.id, type, notes: `Cost changed for ${label}.` });
      // A figure typed by hand no longer follows a purchase.
      await tx.update(variant).set({ costFrom: null }).where(eq(variant.id, old.id));
    }
    // Typed by hand: deliveries whose price nobody knew take it. Also when the figure sent is the one a purchase set, which
    // can't be told from one sent back: a product with a cost price has no stock of unknown cost besides.
    if (v.costPrice != null && (oldCost !== newCost || old.costFrom !== null)) await priceUnknown(tx, shopId, old.id, v.costPrice);
  }
  const parts = [
    ...changedFields,
    ...barcodeParts,
    ...renameParts,
    ...body.variants.filter((v) => v.id === undefined).map((v) => `added ${labelOf(body.name, v.optionValues)}`),
    ...removed.map((v) => `removed ${labelOf(current.name, v.optionValues)}`),
  ];
  if (parts.length > 0) {
    await logActivity(tx, { shopId, actor: actor.id, type, notes: `Edited ${body.name}: ${parts.join(', ')}.` });
  }
}

// On-hand stock and status of one variant's batches, as the product detail shows them. Expired stock counts as stock, not as sellable.
function stockView(batches: BatchQty[], p: { tracksExpiry: boolean; packSize: string | null; lowStockLevel: string | null }, shopLevel: string, today: string) {
  const onHand = batches.reduce((sum, b) => ({ packs: sum.packs + b.packs, loose: sum.loose + b.loose }), { packs: 0n, loose: 0n });
  return {
    stock: { packs: formatQty(onHand.packs), loose: formatQty(onHand.loose) },
    status: stockStatus(sellable(batches, p.tracksExpiry, today), qtyOf(p.packSize), qtyOf(p.lowStockLevel) ?? parseQty(shopLevel)),
  };
}

// One variant's stock and status in one branch, read in the caller's transaction. The stock routes answer with it.
export async function variantStockOf(tx: Tx, shopId: string, branchId: string, variantId: string) {
  const [p] = await tx
    .select({
      tracksExpiry: product.tracksExpiry,
      packSize: product.packSize,
      lowStockLevel: product.lowStockLevel,
      timezone: shop.timezone,
      level: shopSettings.lowStockLevel,
    })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .innerJoin(shop, eq(shop.id, variant.shopId))
    .innerJoin(shopSettings, eq(shopSettings.shopId, variant.shopId))
    .where(and(eq(variant.shopId, shopId), eq(variant.id, variantId)))
    .limit(1);
  const rows = await tx
    .select({ expiryDate: stockBatch.expiryDate, qty: stockBatch.qty, looseQty: stockBatch.looseQty })
    .from(stockBatch)
    .where(and(eq(stockBatch.shopId, shopId), eq(stockBatch.branchId, branchId), eq(stockBatch.variantId, variantId)));
  const batches = rows.map((r) => ({ packs: parseQty(r.qty), loose: parseQty(r.looseQty), expiryDate: r.expiryDate }));
  return stockView(batches, p!, p!.level, todayIn(p!.timezone));
}

// The product as the active branch sees it. Stock for every variant is read in one query, for this branch and the person's
// other assigned branches. Cost appears only for someone who may see it.
async function detailOf(tx: Tx, shopId: string, actor: Actor, branchId: string, id: string): Promise<ProductDetail> {
  const pieceUnit = alias(unit, 'piece_unit');
  const [p] = await tx
    .select({
      name: product.name,
      categoryId: product.categoryId,
      unitId: product.unitId,
      hsn: product.hsn,
      gstRate: product.gstRate,
      tracksExpiry: product.tracksExpiry,
      countsStock: product.countsStock,
      asksPrice: product.asksPrice,
      returnable: product.returnable,
      ownUse: product.ownUse,
      lowStockLevel: product.lowStockLevel,
      packSize: product.packSize,
      pieceUnitId: product.pieceUnitId,
      optionNames: product.optionNames,
      details: product.details,
      version: product.version,
      archivedAt: product.archivedAt,
      categoryName: category.name,
      unitName: unit.name,
      pieceUnitName: pieceUnit.name,
      photoVersion: photoVersionColumn,
    })
    .from(product)
    .leftJoin(category, and(eq(category.shopId, product.shopId), eq(category.id, product.categoryId)))
    .leftJoin(unit, and(eq(unit.shopId, product.shopId), eq(unit.id, product.unitId)))
    .leftJoin(pieceUnit, and(eq(pieceUnit.shopId, product.shopId), eq(pieceUnit.id, product.pieceUnitId)))
    .where(eq(product.id, id))
    .limit(1);
  if (!p || p.archivedAt !== null) throw new AppError('NOT_FOUND');
  need(actor, p.ownUse, 'view');

  const vs = await tx
    .select()
    .from(variant)
    .where(and(eq(variant.productId, id), isNull(variant.archivedAt)))
    .orderBy(asc(variant.sortOrder), asc(variant.id));
  const [settings] = await tx
    .select({ timezone: shop.timezone, level: shopSettings.lowStockLevel })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId))
    .limit(1);
  const elsewhere = actor.branchIds.filter((b) => b !== branchId);
  const rows = await tx
    .select({
      branchId: stockBatch.branchId,
      branchName: branch.name,
      variantId: stockBatch.variantId,
      expiryDate: stockBatch.expiryDate,
      qty: stockBatch.qty,
      looseQty: stockBatch.looseQty,
    })
    .from(stockBatch)
    .innerJoin(branch, and(eq(branch.shopId, stockBatch.shopId), eq(branch.id, stockBatch.branchId)))
    .where(and(inArray(stockBatch.branchId, [branchId, ...elsewhere]), inArray(stockBatch.variantId, vs.map((v) => v.id))))
    .orderBy(asc(branch.createdAt), asc(branch.id), asc(stockBatch.createdAt), asc(stockBatch.id));

  const shorts = await tx
    .select({ variantId: stock.variantId, packs: stock.shortQty, loose: stock.shortLoose })
    .from(stock)
    .where(and(eq(stock.shopId, shopId), eq(stock.branchId, branchId), inArray(stock.variantId, vs.map((v) => v.id))));

  const today = todayIn(settings!.timezone);
  const packSize = qtyOf(p.packSize);
  const showCost = hasPermission(actor, 'items.cost');
  const here = rows.filter((r) => r.branchId === branchId);
  const variants = vs.map((v) => {
    const batches = here
      .filter((r) => r.variantId === v.id)
      .map((r) => ({ packs: parseQty(r.qty), loose: parseQty(r.looseQty), expiryDate: r.expiryDate }));
    const short = shorts.find((s) => s.variantId === v.id);
    return {
      short: { packs: formatQty(parseQty(short?.packs ?? '0')), loose: formatQty(parseQty(short?.loose ?? '0')) },
      id: v.id,
      optionValues: v.optionValues,
      // What is for own use keeps the price it had, unshown.
      price: formatMoney(p.ownUse ? 0n : parseMoney(v.price)),
      piecePrice: p.ownUse || v.piecePrice === null ? null : formatMoney(parseMoney(v.piecePrice)),
      barcode: v.barcode ?? '',
      ...stockView(batches, p, settings!.level, today),
      ...(p.countsStock ? {} : { status: null }),
      ...(showCost ? { costPrice: v.costPrice === null ? null : formatMoney(parseMoney(v.costPrice)) } : {}),
    };
  });

  // This list sends a customer to another branch, so only sellable stock counts: expired batches are left out.
  const otherGroups = new Map<string, { branchName: string; variantId: string; batches: { packs: bigint; loose: bigint; expiryDate: string | null }[] }>();
  for (const r of rows) {
    if (r.branchId === branchId) continue;
    const key = `${r.branchId}\u0000${r.variantId}`;
    const group = otherGroups.get(key) ?? { branchName: r.branchName, variantId: r.variantId, batches: [] };
    group.batches.push({ packs: parseQty(r.qty), loose: parseQty(r.looseQty), expiryDate: r.expiryDate });
    otherGroups.set(key, group);
  }
  const otherBranches = [...otherGroups.values()].flatMap((g) => {
    const s = sellable(g.batches, p.tracksExpiry, today);
    return s.packs + s.loose > 0n
      ? [{ branchName: g.branchName, variantId: g.variantId, packs: formatQty(s.packs), loose: formatQty(s.loose) }]
      : [];
  });

  return {
    name: p.name,
    categoryId: p.categoryId,
    unitId: p.unitId!,
    hsn: p.hsn ?? '',
    gstRate: formatMoney(parseMoney(p.gstRate)),
    tracksExpiry: p.tracksExpiry,
    countsStock: p.countsStock,
    asksPrice: p.asksPrice,
    returnable: p.returnable,
    ownUse: p.ownUse,
    lowStockLevel: p.lowStockLevel === null ? null : formatQty(parseQty(p.lowStockLevel)),
    packSize: packSize === null ? null : formatQty(packSize),
    pieceUnitId: p.pieceUnitId,
    optionNames: p.optionNames,
    details: p.details as ProductDetail['details'],
    id,
    version: p.version,
    photoVersion: p.photoVersion === null ? null : String(p.photoVersion),
    categoryName: p.categoryName,
    unitName: p.unitName ?? '',
    pieceUnitName: p.pieceUnitName,
    variants,
    otherBranches,
  };
}

// ─── Product list, summary and labels ──────────────────────────────────────
// Everything is decided in SQL, with a fixed number of statements per request. Stock is read for this branch only, and
// only live products and variants count. The rules are those of stock-rules.ts and decimal.ts: expired stock is not
// sellable but is on hand; expiry and "today" use the shop's timezone; money is paise and quantities thousandths there,
// and numeric here. div() truncates, so each division adds half its divisor to the numerator first: that is what rounds
// halves up, as divideRound does for these non-negative values.

const PAGE = 50;

// These statements always read every row of one shop, so a nested loop is never the right join for them. Without statistics
// for a new shop's rows the planner expects one row and picks nested loops, which took 38 s for 2,000 products. Both settings
// are transaction-local, so they end with the transaction and reach no other request. jit is off because the disabled joins
// inflate the cost estimate, and compiling then takes seconds even for a small shop.
export async function planWholeShop(tx: Tx): Promise<void> {
  await tx.execute(sql`select set_config('enable_nestloop', 'off', true), set_config('jit', 'off', true)`);
}

export type ListContext = { today: string; soon: number; level: string };

export async function listContext(tx: Tx, shopId: string): Promise<ListContext> {
  const [s] = await tx
    .select({ timezone: shop.timezone, level: shopSettings.lowStockLevel, soon: shopSettings.expiringSoonDays })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId))
    .limit(1);
  return { today: todayIn(s!.timezone), soon: s!.soon, level: s!.level };
}

// One row per live variant of a live product that `which` (a condition on product p) takes, in this branch. `status` is judged on sellable stock, `stock_key` is the
// on-hand amount in packs in millionths (loose pieces counted as part of a pack), `value_p` the on-hand value in paise.
// Each variant's value is rounded once, as lineValue does. The CTEs end in `vcalc` and `prodagg`.
function stockCtes(shopId: string, branchId: string, ctx: ListContext, which: SQL): SQL {
  return sql`
    vagg as (
      select v.id as variant_id, p.id as pid, v.sort_order, v.option_values, v.barcode,
        case when p.own_use then 0.00 else v.price end as price, case when p.own_use then null else v.piece_price end as piece_price,
        coalesce(sum(b.qty), 0) as packs,
        coalesce(sum(b.loose_qty), 0) as loose,
        coalesce(sum(b.qty) filter (where not coalesce(p.tracks_expiry and b.expiry_date < ${ctx.today}::date, false)), 0) as s_packs,
        coalesce(sum(b.loose_qty) filter (where not coalesce(p.tracks_expiry and b.expiry_date < ${ctx.today}::date, false)), 0) as s_loose,
        min(b.expiry_date) filter (where p.tracks_expiry and (b.qty > 0 or b.loose_qty > 0)) as soonest,
        coalesce(p.pack_size, 1) as size,
        p.counts_stock,
        coalesce(p.low_stock_level, ${ctx.level}::numeric) as level,
        coalesce(max(s.short_qty), 0) as short_packs,
        coalesce(max(s.short_loose), 0) as short_loose
      from variant v
      join product p on p.id = v.product_id and p.shop_id = v.shop_id
      left join stock_batch b on b.variant_id = v.id and b.shop_id = v.shop_id and b.branch_id = ${branchId}::uuid
      left join stock s on s.variant_id = v.id and s.shop_id = v.shop_id and s.branch_id = ${branchId}::uuid
      where v.shop_id = ${shopId}::uuid and v.archived_at is null and p.archived_at is null and ${which}
      group by v.id, p.id
    ),
    vcalc as (
      select a.*,
        case when not a.counts_stock then null
             when a.s_packs + a.s_loose = 0 then 'out'
             when a.s_packs * a.size + a.s_loose <= a.level * a.size then 'low'
             else 'ok' end as status,
        case when a.counts_stock then a.packs * 1000000 + div(2 * a.loose * 1000000000 + a.size * 1000, 2 * a.size * 1000) end as stock_key,
        div(
          2 * (a.price * 100 * a.packs * 1000
               + coalesce(a.piece_price * 100, div(2 * (a.price * 100) * 1000 + a.size * 1000, 2 * a.size * 1000)) * a.loose * 1000)
            + 1000,
          2000
        ) as value_p
      from vagg a
    ),
    prodagg as (
      select pid, sum(stock_key) as stock_key, sum(value_p) as value_p,
        count(*) filter (where status = 'low') as low_count,
        count(*) filter (where status = 'out') as out_count,
        count(*) filter (where counts_stock and short_packs + short_loose > 0) as short_count,
        min(soonest) as earliest
      from vcalc group by pid
    )`;
}

type ListFilters = { categoryId: string | null; status: ProductListQuery['status'] | null; search: string | null; sort: ProductListQuery['sort']; which: SQL };
const ofUse = (use: ProductListQuery['use']) => (use === 'own' ? sql`p.own_use` : sql`not p.own_use`);
type ProductListQuery = z.infer<typeof productListQuery>;

// Every product that matches, numbered in the requested order. `rk` is the best kind of search match (0 exact barcode, 1 name with
// the text as typed, 2 name with every word, 3 every word in name or option, 4 barcode, 5 detail, mixed or none), so it sorts first when there is a search.
export function matchingCtes(shopId: string, branchId: string, ctx: ListContext, f: ListFilters): SQL {
  // ponytail: ilike scans one shop's products; add pg_trgm if a shop outgrows it.
  const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  const pat = f.search === null ? null : like(f.search);
  const exact = f.search;
  // Every word must match somewhere, in any order. ponytail: words after the eighth are not looked at, so one search stays cheap.
  const words = f.search === null ? [] : [...new Set(f.search.split(/\s+/))].slice(0, 8).map(like);
  const everyWord = (matches: (word: string) => SQL) => (words.length === 0 ? sql`false` : sql`(${sql.join(words.map(matches), sql` and `)})`);
  const conds: SQL[] = [sql`true`];
  if (f.categoryId !== null) conds.push(sql`p.category_id = ${f.categoryId}::uuid`);
  // For own use "low" and "out" are two, as on its tiles and cards; a product for sale that is out is low too.
  if (f.status === 'low') conds.push(sql`pa.low_count + pa.out_count > 0 and not (p.own_use and pa.out_count > 0)`);
  if (f.status === 'out') conds.push(sql`pa.out_count > 0`);
  if (f.status === 'short') conds.push(sql`pa.short_count > 0`);
  if (f.status === 'expiring') conds.push(sql`pa.earliest <= ${ctx.today}::date + ${ctx.soon}::int`);
  if (pat !== null) {
    conds.push(
      everyWord(
        (word) => sql`(
      p.name ilike ${word}
      or exists (select 1 from variant x where x.product_id = p.id and x.archived_at is null and x.barcode ilike ${word})
      or exists (select 1 from variant x, unnest(x.option_values) o where x.product_id = p.id and x.archived_at is null and o ilike ${word})
      or exists (select 1 from jsonb_array_elements(p.details) as d(elem) where d.elem->>'label' ilike ${word} or d.elem->>'value' ilike ${word})
    )`,
      ),
    );
  }
  const sortKey = {
    added: sql`created_at desc`,
    name: sql`lower(name) collate "und-x-icu"`,
    stock: sql`stock_key asc`,
    expiry: sql`earliest asc nulls last`,
  }[f.sort];
  return sql`
    ${stockCtes(shopId, branchId, ctx, f.which)},
    base as (
      select p.id, p.name, p.created_at, p.tracks_expiry, p.counts_stock, p.asks_price, trim_scale(p.pack_size)::text as pack_size, p.option_names,
        c.name as category_name, u.name as unit_name, pu.name as piece_unit_name, ${photoVersionOfListRow} as photo_version,
        pa.low_count::int as low_count, pa.out_count::int as out_count, pa.stock_key, pa.earliest,
        pa.earliest::text as earliest_expiry,
        case when pa.earliest is null then 'none'
             when pa.earliest < ${ctx.today}::date then 'expired'
             when pa.earliest <= ${ctx.today}::date + ${ctx.soon}::int then 'expiring'
             else 'fresh' end as expiry,
        exists (select 1 from variant x where x.product_id = p.id and x.archived_at is null and x.barcode = ${exact}) as matched_barcode,
        case
          when exists (select 1 from variant x where x.product_id = p.id and x.archived_at is null and x.barcode = ${exact}) then 0
          when p.name ilike ${pat} then 1
          when ${everyWord((word) => sql`p.name ilike ${word}`)} then 2
          when ${everyWord((word) => sql`(p.name ilike ${word} or exists (select 1 from variant x, unnest(x.option_values) o where x.product_id = p.id and x.archived_at is null and o ilike ${word}))`)} then 3
          when exists (select 1 from variant x where x.product_id = p.id and x.archived_at is null and x.barcode ilike ${pat}) then 4
          else 5
        end as rk
      from prodagg pa
      join product p on p.id = pa.pid
      left join category c on c.shop_id = p.shop_id and c.id = p.category_id
      left join unit u on u.shop_id = p.shop_id and u.id = p.unit_id
      left join unit pu on pu.shop_id = p.shop_id and pu.id = p.piece_unit_id
      where ${sql.join(conds, sql` and `)}
    ),
    ranked as (
      select base.*,
        row_number() over (order by base.rk, ${sortKey}, lower(base.name) collate "und-x-icu", base.id) as ord,
        count(*) over () as total
      from base
    )`;
}

async function productList(tx: Tx, shopId: string, branchId: string, input: ProductListQuery) {
  await planWholeShop(tx);
  const ctx = await listContext(tx, shopId);
  const ctes = matchingCtes(shopId, branchId, ctx, {
    categoryId: input.categoryId ?? null,
    status: input.status ?? null,
    search: input.search || null,
    sort: input.sort,
    which: ofUse(input.use),
  });
  // The page and its variants come back in one statement: variants are aggregated for the page's products only.
  const { rows } = await tx.execute(sql`
    with ${ctes},
    page as (select * from ranked order by ord limit ${PAGE} offset ${input.offset}),
    vj as (
      select x.pid, json_agg(json_build_object(
        'id', x.variant_id,
        'optionValues', x.option_values,
        'price', x.price::text,
        'piecePrice', x.piece_price::text,
        'barcode', coalesce(x.barcode, ''),
        'stock', json_build_object('packs', trim_scale(x.packs)::text, 'loose', trim_scale(x.loose)::text),
        'status', x.status,
        'short', json_build_object('packs', trim_scale(x.short_packs)::text, 'loose', trim_scale(x.short_loose)::text)
      ) order by x.sort_order, x.variant_id) as variants
      from vcalc x
      where x.pid in (select id from page)
      group by x.pid
    )
    select page.*, coalesce(vj.variants, '[]'::json) as variants_json
    from page left join vj on vj.pid = page.id
    order by page.ord`);
  // An offset past the last page returns no rows, so the total is counted then.
  const total = rows.length > 0 ? Number(rows[0].total) : await countMatching(tx, ctes);
  return {
    total,
    items: rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      categoryName: (r.category_name as string | null) ?? null,
      unitName: (r.unit_name as string | null) ?? '',
      pieceUnitName: (r.piece_unit_name as string | null) ?? null,
      packSize: (r.pack_size as string | null) ?? null,
      tracksExpiry: r.tracks_expiry as boolean,
      countsStock: r.counts_stock as boolean,
      asksPrice: r.asks_price as boolean,
      ownUse: input.use === 'own',
      photoVersion: r.photo_version === null ? null : String(r.photo_version),
      optionNames: r.option_names as string[],
      lowCount: r.low_count as number,
      outCount: r.out_count as number,
      earliestExpiry: (r.earliest_expiry as string | null) ?? null,
      expiry: r.expiry as 'none' | 'fresh' | 'expiring' | 'expired',
      matchedBarcode: r.matched_barcode as boolean,
      variants: r.variants_json as ProductDetail['variants'],
    })),
  };
}

async function countMatching(tx: Tx, ctes: SQL): Promise<number> {
  const { rows } = await tx.execute(sql`with ${ctes} select count(*)::int as total from ranked`);
  return rows[0]!.total as number;
}

export async function summaryOf(tx: Tx, shopId: string, branchId: string, which: SQL) {
  await planWholeShop(tx);
  const ctx = await listContext(tx, shopId);
  const { rows } = await tx.execute(sql`
    with ${stockCtes(shopId, branchId, ctx, which)}
    select
      (select count(*)::int from product p where p.shop_id = ${shopId}::uuid and p.archived_at is null and ${which}) as products,
      (select coalesce(sum(value_p), 0) from vcalc) as value_p,
      (select count(*) filter (where low_count + out_count > 0)::int from prodagg) as low_or_out,
      (select count(*) filter (where out_count > 0)::int from prodagg) as out,
      (select count(*) filter (where earliest <= ${ctx.today}::date + ${ctx.soon}::int)::int from prodagg) as expiring,
      (select count(*) filter (where short_count > 0)::int from prodagg) as short,
      -- Up to three of the low or out, those out first.
      array(select p.name from prodagg a join product p on p.shop_id = ${shopId}::uuid and p.id = a.pid
        where a.low_count + a.out_count > 0 order by a.out_count > 0 desc, p.name, p.id limit 3) as low_names`);
  const row = rows[0]!;
  return {
    products: row.products as number,
    stockValue: formatMoney(BigInt(row.value_p as string)),
    lowOrOut: row.low_or_out as number,
    out: row.out as number,
    expiring: row.expiring as number,
    short: row.short as number,
    lowNames: row.low_names as string[],
  };
}

// Labels in use on live products: grouped ignoring case, spelled as most often, most used first, ties by name.
async function detailLabels(tx: Tx, shopId: string, who: Access): Promise<{ items: string[] }> {
  await planWholeShop(tx);
  const { rows } = await tx.execute(sql`
    with raw as (
      select d.elem->>'label' as label
      from product p, jsonb_array_elements(p.details) as d(elem)
      where p.shop_id = ${shopId}::uuid and p.archived_at is null and ${seesProduct(who)}
    ),
    spelled as (select lower(label) as key, label, count(*) as n from raw group by lower(label), label),
    totals as (select lower(label) as key, count(*) as total from raw group by lower(label)),
    best as (
      select distinct on (s.key) s.key, s.label, t.total
      from spelled s join totals t on t.key = s.key
      order by s.key, s.n desc, s.label collate "und-x-icu"
    )
    select label from best order by total desc, label collate "und-x-icu" limit 200`);
  return { items: rows.map((r) => r.label as string) };
}

export function productRoutes(app: App): void {
  app.get(
    '/products',
    { config: { access: 'shop', branch: true }, schema: { querystring: productListQuery, response: { 200: productListResponse } } },
    async (req) => {
      requirePermission(req, rightFor(req.query.use === 'own', 'view'));
      const { shopId } = req.shop;
      return withShop(shopId, (tx) => productList(tx, shopId, req.branchId, req.query));
    },
  );

  app.get(
    '/products/summary',
    { config: { access: 'shop', branch: true }, schema: { querystring: productSummaryQuery, response: { 200: summaryResponse } } },
    async (req) => {
      requirePermission(req, rightFor(req.query.use === 'own', 'view'));
      const { shopId } = req.shop;
      const { out, lowNames, ...summary } = await withShop(shopId, (tx) => summaryOf(tx, shopId, req.branchId, ofUse(req.query.use)));
      return req.query.use === 'own' ? { ...summary, out } : summary;
    },
  );

  app.get(
    '/product-details/labels',
    { config: { access: 'shop', branch: true }, schema: { response: { 200: detailLabelsResponse } } },
    async (req) => {
      requirePermission(req, eitherRight('view'));
      const { shopId, user } = req.shop;
      return withShop(shopId, (tx) => detailLabels(tx, shopId, user));
    },
  );

  app.post(
    '/products',
    { config: { access: 'shop', branch: true }, schema: { body: productCreateBody, response: { 201: idResponse } } },
    async (req, reply) => {
      const { shopId, user } = req.shop;
      const { requestKey, ...fields } = req.body;
      const hasOpening = fields.variants.some((v) => v.openingQty !== undefined && parseQty(v.openingQty) > 0n);
      // Opening stock writes to the branch, so it needs an open branch and stock.in. Without it, the shop's catalogue works while the branch is closed.
      const ownUse = fields.ownUse ?? false;
      if (hasOpening) requirePermission(req, rightFor(ownUse, 'in'));
      const create = (tx: Tx, branchId: string, actor: Actor) =>
        once(tx, shopId, requestKey, `POST /products ${user.id} ${branchId}`, async () => {
          // Inside `once`: a repeated request must not find its own barcodes. The import checks its own, so this stays out of createProduct.
          await checkBarcodes(tx, shopId, fields.variants);
          return { id: await createProduct(tx, { shopId, branchId, actor: { id: actor.id, name: actor.name } }, fields, actor) };
        });
      const right = rightFor(ownUse, 'create');
      const result = hasOpening
        ? await branchWrite(req, right, (tx, actor, branchId) => create(tx, branchId, actor))
        : await shopWrite(req, right, (tx, actor) => create(tx, req.branchId, actor));
      return reply.code(201).send(result);
    },
  );

  app.get(
    '/products/:id',
    { config: { access: 'shop', branch: true }, schema: { params, response: { 200: productDetail } } },
    async (req) => {
      requirePermission(req, eitherRight('view'));
      const id = productIdParam(req.params.id);
      const { shopId, user } = req.shop;
      return withShop(shopId, (tx) => detailOf(tx, shopId, user, req.branchId, id));
    },
  );

  // Answers 204 rather than the product, so someone who may edit but not see stock gets no stock back. The client reads the product again.
  app.put(
    '/products/:id',
    { config: { access: 'shop', branch: true }, schema: { params, body: productUpdateBody } },
    async (req, reply) => {
      const id = productIdParam(req.params.id);
      const { shopId } = req.shop;
      await shopWrite(req, eitherRight('edit'), (tx, actor) => updateProduct(tx, shopId, actor, id, req.body));
      return reply.code(204).send();
    },
  );

  // Added from the billing screen, when a GST invoice needs it.
  app.patch('/products/:id/hsn', { config: { access: 'shop' }, schema: { params, body: hsnBody } }, async (req, reply) => {
    const id = productIdParam(req.params.id);
    const { shopId } = req.shop;
    await shopWrite(req, eitherRight('edit'), async (tx, actor) => {
      const [current] = await tx.select().from(product).where(eq(product.id, id)).for('update');
      if (!current || current.archivedAt !== null) throw new AppError('NOT_FOUND');
      need(actor, current.ownUse, 'edit');
      if (current.hsn === req.body.hsn) return;
      await tx.update(product).set({ hsn: req.body.hsn, version: current.version + 1 }).where(eq(product.id, id));
      await logActivity(tx, { shopId, actor: actor.id, type: logType(current.ownUse), notes: `Edited ${current.name}: HSN.` });
    });
    return reply.code(204).send();
  });

  app.delete('/products/:id', { config: { access: 'shop', branch: true }, schema: { params } }, async (req, reply) => {
    const id = productIdParam(req.params.id);
    const { shopId, user } = req.shop;
    await shopWrite(req, eitherRight('delete'), async (tx, actor) => {
      const [current] = await tx.select().from(product).where(eq(product.id, id)).for('update');
      if (!current || current.archivedAt !== null) throw new AppError('NOT_FOUND');
      need(actor, current.ownUse, 'delete');
      const all = await tx.select({ id: variant.id }).from(variant).where(eq(variant.productId, id)).orderBy(asc(variant.id)).for('update');
      const ids = all.map((v) => v.id);
      await refuseShort(tx, actor, ids, "Can't delete this product");
      const held = await branchesWithStock(tx, ids);
      if (held.length > 0) {
        throw new AppError('HAS_STOCK', `This product still has stock at ${await stockWhere(tx, actor, held)}. Take it out with Stock out first.`);
      }
      if ((await variantsWithHistory(tx, ids)).size > 0) {
        // Archived with its history: hidden, and its name, barcodes, category, unit, pack and photo are released.
        await tx.update(variant).set({ archivedAt: new Date() }).where(and(eq(variant.productId, id), isNull(variant.archivedAt)));
        await tx
          .update(product)
          .set({ archivedAt: new Date(), categoryId: null, unitId: null, packSize: null, pieceUnitId: null, version: current.version + 1 })
          .where(eq(product.id, id));
        await deletePhoto(tx, id);
        await logActivity(tx, { shopId, actor: user.id, type: logType(current.ownUse), notes: `Archived ${current.name}.` });
      } else {
        await tx.delete(stockBatch).where(inArray(stockBatch.variantId, ids));
        await tx.delete(product).where(eq(product.id, id));
        await logActivity(tx, { shopId, actor: user.id, type: logType(current.ownUse), notes: `Deleted ${current.name}.` });
      }
    });
    return reply.code(204).send();
  });

  // Photos are read with stock.view and written with items.edit, and only the product's own shop is ever reached.
  // The raw body parser sits in its own scope, as the logo upload's does, so other routes still take JSON alone.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.put('/products/:id/photo', { config: { access: 'shop' }, bodyLimit: PHOTO_BODY_LIMIT, schema: { params } }, async (req, reply) => {
      requirePermission(req, eitherRight('edit'));
      const id = productIdParam((req.params as { id: string }).id);
      const { shopId } = req.shop;
      const photo = photoOf(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      await shopWrite(req, eitherRight('edit'), (tx, actor) => putPhoto(tx, shopId, actor, id, photo));
      return reply.code(204).send();
    });
  });

  app.delete('/products/:id/photo', { config: { access: 'shop' }, schema: { params } }, async (req, reply) => {
    const id = productIdParam(req.params.id);
    const { shopId } = req.shop;
    await shopWrite(req, eitherRight('edit'), (tx, actor) => removePhoto(tx, shopId, actor, id));
    return reply.code(204).send();
  });

  // Only a URL naming the current version may be kept for a year. Any other URL gets the default no-store.
  // The billing tiles show the photo too, so bill.create reads it as well: of goods for sale, which are all they show.
  const PHOTO_READ: PermissionKey[] = [...eitherRight('view'), 'bill.create'];
  app.get('/products/:id/photo', { config: { access: 'shop' }, schema: { params } }, async (req, reply) => {
    requirePermission(req, PHOTO_READ);
    const id = productIdParam(req.params.id);
    const { shopId, user } = req.shop;
    const photo = await withShop(shopId, async (tx) => {
      const [p] = await tx.select({ ownUse: product.ownUse }).from(product).where(eq(product.id, id));
      if (p?.ownUse) need(user, true, 'view');
      else if (p && !hasPermission(user, 'bill.create')) need(user, false, 'view');
      return getPhoto(tx, id);
    });
    if (!photo) throw new AppError('NOT_FOUND');
    const { v } = req.query as { v?: unknown };
    if (v === String(photo.version)) reply.header('cache-control', 'private, max-age=31536000, immutable');
    return reply.type(photo.type).send(photo.bytes);
  });
}
