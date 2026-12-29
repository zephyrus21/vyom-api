// The stock engine. Every stock change goes through here, inside the caller's transaction, after lockForStock.
// Quantities are bigint thousandths (a pack's count, or pieces); money is bigint paise. Stock is kept in piles of one
// delivery and date; deliveries.ts keeps the deliveries and what each sale and loss took from them.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { ROW_LOCK } from './auth/credentials.ts';
import type { Tx } from './db/client.ts';
import { delivery, person, personStint, product, shop, stock, stockBatch, stockMovement, unit, variant } from './db/schema.ts';
import { arrive, baseOf, comeIn, settleFromStock, usesOf, waitingOf, writeUses, type NewUse, type Use } from './deliveries.ts';
import { AppError } from './shared/errors.ts';
import { divideRound, formatMoney, formatQty, lineValue, parseMoney, parseQty } from './shared/decimal.ts';
import { stockText, todayIn, wholeUnits } from './shared/stock-rules.ts';

export type StockTarget = { shopId: string; branchId: string; actor: { id: string; name: string } };
export type LockedVariant = {
  id: string;
  productId: string;
  label: string;
  productName: string;
  price: bigint;
  costPrice: bigint | null;
  piecePrice: bigint | null;
  packSize: bigint | null;
  unitId: string;
  pieceUnitId: string | null;
  unit: { name: string; allowsDecimals: boolean };
  pieceUnit: { name: string; allowsDecimals: boolean } | null;
  tracksExpiry: boolean;
  hsn: string;
  gstRate: bigint; // percent in hundredths, as bill-math takes it
  countsStock: boolean;
  asksPrice: boolean;
  ownUse: boolean;
};
// A stock_movement row not yet written. A bill writes its movements once it has its number, which is locked last.
export type Movement = typeof stockMovement.$inferInsert & { id: string };

// The numeric(12,3) column's limit, 999999999.999, in thousandths.
const MAX_QTY = 999_999_999_999n;
const DATE_PASSED = 'That date has passed. Enter today or a later date.';
const NO_EXPIRY = "This product doesn't track expiry dates.";

export type Batch = { id: string; deliveryId: string; expiryDate: string | null; packs: bigint; loose: bigint; version: number };
export const min = (a: bigint, b: bigint) => (a < b ? a : b);
export const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// Locks the variants FOR SHARE in id order, then the stock rows of this branch in id order, creating missing ones.
// Archived or unknown variants, and variants of an archived product, are NOT_FOUND, or left out of the map with
// skipMissing. `withArchived` takes them too, for putting a purchase right: an archived product has no unit any more, its
// unit's name is then ''. The shop row is not locked.
export async function lockForStock(
  tx: Tx,
  t: StockTarget,
  variantIds: string[],
  o: { skipMissing?: boolean; withArchived?: boolean } = {},
): Promise<Map<string, LockedVariant>> {
  const ids = [...new Set(variantIds.map((id) => id.toLowerCase()))];
  if (ids.length === 0) return new Map();

  // The lock statement names no other table: a join could return product values from before a wait.
  await tx.select({ id: variant.id }).from(variant).where(and(eq(variant.shopId, t.shopId), inArray(variant.id, ids))).orderBy(asc(variant.id)).for('share');

  // Read only after the variant locks, so these values cannot change under the transaction.
  const pieceUnit = alias(unit, 'piece_unit');
  const rows = await tx
    .select({
      id: variant.id,
      productId: variant.productId,
      optionValues: variant.optionValues,
      price: variant.price,
      costPrice: variant.costPrice,
      piecePrice: variant.piecePrice,
      productName: product.name,
      ownUse: product.ownUse,
      packSize: product.packSize,
      tracksExpiry: product.tracksExpiry,
      unitId: unit.id,
      pieceUnitId: product.pieceUnitId,
      hsn: product.hsn,
      gstRate: product.gstRate,
      countsStock: product.countsStock,
      asksPrice: product.asksPrice,
      unitName: unit.name,
      unitDecimals: unit.allowsDecimals,
      pieceName: pieceUnit.name,
      pieceDecimals: pieceUnit.allowsDecimals,
    })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .leftJoin(unit, and(eq(unit.shopId, product.shopId), eq(unit.id, product.unitId)))
    .leftJoin(pieceUnit, and(eq(pieceUnit.shopId, product.shopId), eq(pieceUnit.id, product.pieceUnitId)))
    .where(and(eq(variant.shopId, t.shopId), inArray(variant.id, ids), o.withArchived ? undefined : and(isNull(variant.archivedAt), isNull(product.archivedAt))));
  if (rows.length !== ids.length && !o.skipMissing) throw new AppError('NOT_FOUND');
  if (rows.length === 0) return new Map();
  const found = rows.map((r) => r.id);

  const locked = new Map<string, LockedVariant>();
  for (const r of rows) {
    locked.set(r.id, {
      id: r.id,
      productId: r.productId,
      productName: r.productName,
      label: r.optionValues.length > 0 ? `${r.productName} (${r.optionValues.join(', ')})` : r.productName,
      price: parseMoney(r.price),
      costPrice: r.costPrice === null ? null : parseMoney(r.costPrice),
      piecePrice: r.piecePrice === null ? null : parseMoney(r.piecePrice),
      packSize: r.packSize === null ? null : parseQty(r.packSize),
      unitId: r.unitId ?? '',
      pieceUnitId: r.pieceUnitId,
      unit: { name: r.unitName ?? '', allowsDecimals: r.unitDecimals ?? true },
      pieceUnit: r.pieceName === null || r.pieceDecimals === null ? null : { name: r.pieceName, allowsDecimals: r.pieceDecimals },
      tracksExpiry: r.tracksExpiry,
      hsn: r.hsn ?? '',
      gstRate: parseMoney(r.gstRate),
      countsStock: r.countsStock,
      asksPrice: r.asksPrice,
      ownUse: r.ownUse,
    });
  }

  // Missing stock rows are created in id order. ON CONFLICT waits for a concurrent creator, then does nothing.
  const list = sql.join(found.map((id) => sql`${id}::uuid`), sql`, `);
  await tx.execute(sql`
    insert into stock (shop_id, branch_id, variant_id)
    select ${t.shopId}::uuid, ${t.branchId}::uuid, v.id from unnest(array[${list}]) as v(id) order by v.id
    on conflict do nothing`);
  await tx
    .select({ variantId: stock.variantId })
    .from(stock)
    .where(and(eq(stock.shopId, t.shopId), eq(stock.branchId, t.branchId), inArray(stock.variantId, found)))
    .orderBy(asc(stock.variantId))
    .for(ROW_LOCK);
  return locked;
}

// The amount must be above zero and whole where its unit does not allow decimals. Packs are always whole.
export function checkAmount(v: LockedVariant, qty: bigint, inPieces: boolean, opening = false): void {
  if (qty <= 0n) throw new AppError('VALIDATION', 'Enter an amount above zero.');
  // The same words as the stock form (lib/stock-form.ts in the UI).
  const cantSplit = (unitName: string) => new AppError('VALIDATION', `Enter a whole number, such as 2. “${unitName}” can't be split.`);
  if (inPieces) {
    if (v.packSize === null || v.pieceUnit === null) throw new AppError('VALIDATION', "This product isn't counted in pieces.");
    if (!v.pieceUnit.allowsDecimals && !wholeUnits(qty)) throw cantSplit(v.pieceUnit.name);
  } else if (v.packSize !== null) {
    const pieces = v.pieceUnit!.name;
    // The product form and the import have no choice between packs and pieces.
    if (!wholeUnits(qty) && opening) throw new AppError('VALIDATION', `Opening stock must be a whole number of packs. Add loose ${pieces} afterwards with Stock in.`);
    if (!wholeUnits(qty)) throw new AppError('VALIDATION', `Enter a whole number, such as 2. To count loose ${pieces}, choose ${pieces} above.`);
  } else if (!v.unit.allowsDecimals && !wholeUnits(qty)) {
    throw cantSplit(v.unit.name);
  }
}

export function checkRange(...quantities: bigint[]): void {
  if (quantities.some((q) => q > MAX_QTY)) throw new AppError('VALIDATION', 'That is more than the stock can hold. Enter a smaller amount.');
}

// The day in the shop's timezone, read inside the transaction.
export async function today(tx: Tx, shopId: string): Promise<string> {
  const [row] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
  return todayIn(row!.timezone);
}

async function checkDate(tx: Tx, t: StockTarget, v: LockedVariant, date: string | null): Promise<void> {
  if (date === null) return;
  if (!v.tracksExpiry) throw new AppError('VALIDATION', NO_EXPIRY);
  if (date < (await today(tx, t.shopId))) throw new AppError('VALIDATION', DATE_PASSED);
}

const batchFields = {
  id: stockBatch.id,
  deliveryId: stockBatch.deliveryId,
  expiryDate: stockBatch.expiryDate,
  qty: stockBatch.qty,
  looseQty: stockBatch.looseQty,
  version: stockBatch.version,
};

type BatchRow = { id: string; deliveryId: string; expiryDate: string | null; qty: string; looseQty: string; version: number };
const toBatch = (r: BatchRow): Batch => ({ id: r.id, deliveryId: r.deliveryId, expiryDate: r.expiryDate, packs: parseQty(r.qty), loose: parseQty(r.looseQty), version: r.version });

// The order stock leaves a variant's batches in, and the order a batch list shows them in: soonest date first, undated
// last, then oldest delivery, when expiry is tracked; oldest delivery otherwise, so dates are ignored. The query joins
// `delivery`.
export function batchOrder(tracksExpiry: boolean): SQL[] {
  const age = [asc(delivery.seq), asc(stockBatch.createdAt), asc(stockBatch.id)];
  return tracksExpiry ? [sql`${stockBatch.expiryDate} asc nulls last`, ...age] : age;
}

// Batches of this variant in the order stock leaves. Expired batches are included.
export async function readBatches(tx: Tx, t: StockTarget, v: LockedVariant): Promise<Batch[]> {
  const rows = await tx
    .select(batchFields)
    .from(stockBatch)
    .innerJoin(delivery, and(eq(delivery.shopId, stockBatch.shopId), eq(delivery.id, stockBatch.deliveryId)))
    .where(and(eq(stockBatch.shopId, t.shopId), eq(stockBatch.branchId, t.branchId), eq(stockBatch.variantId, v.id)))
    .orderBy(...batchOrder(v.tracksExpiry));
  return rows.map(toBatch);
}

// The batch as it is now, or STOCK_CHANGED when it is gone or its version is not the one the caller read.
async function findBatch(tx: Tx, t: StockTarget, v: LockedVariant, batchId: string, version: number): Promise<Batch> {
  const [row] = await tx
    .select(batchFields)
    .from(stockBatch)
    .where(and(eq(stockBatch.shopId, t.shopId), eq(stockBatch.branchId, t.branchId), eq(stockBatch.variantId, v.id), eq(stockBatch.id, batchId)))
    .limit(1);
  if (!row || row.version !== version) throw new AppError('STOCK_CHANGED');
  return toBatch(row);
}

type Move = {
  type: 'opening' | 'in' | 'out' | 'write_off' | 'expiry_change' | 'sale' | 'sale_cancel' | 'sale_return' | 'count' | 'used' | 'used_back';
  qty: bigint;
  inPieces: boolean;
  reason?: string | null;
  givesBack?: string;
  personId?: string | null;
  byCount?: boolean;
  isLoss?: boolean;
  lossEach?: string | null;
  source?: string;
  notes?: string;
};

export function movement(t: StockTarget, v: LockedVariant, m: Move): Movement {
  // A movement's quantity is one column: a removal across batches, or pieces of many packs, can pass its limit.
  checkRange(m.qty);
  return {
    ...m,
    id: randomUUID(),
    shopId: t.shopId,
    branchId: t.branchId,
    variantId: v.id,
    qty: formatQty(m.qty),
    unitName: m.inPieces ? v.pieceUnit!.name : v.unit.name,
    actor: t.actor.id,
    actorName: t.actor.name,
  };
}

// Writes movements that selling and returning collected, with the bill's number.
export async function writeMovements(tx: Tx, movements: Movement[], billNumber: string | null = null): Promise<void> {
  if (movements.length > 0) await tx.insert(stockMovement).values(movements.map((m) => ({ ...m, billNumber })));
}

async function record(tx: Tx, t: StockTarget, v: LockedVariant, m: Move): Promise<string> {
  const row = movement(t, v, m);
  await writeMovements(tx, [row]);
  return row.id;
}

// For what a count reads in order: uses, put-backs and found stock. The time is that of the write, after the locks, not of
// the transaction's start, so that "since the last count" holds when two transactions overlap.
export async function recordNow(tx: Tx, t: StockTarget, v: LockedVariant, m: Move): Promise<string> {
  const row = movement(t, v, m);
  await tx.insert(stockMovement).values({ ...row, createdAt: sql`clock_timestamp()` });
  return row.id;
}

// What was sold without stock and is not yet settled, on the stock row that lockForStock holds. Packs (or units) and
// loose pieces are kept apart.
export type Short = { packs: bigint; loose: bigint };
const stockRow = (t: StockTarget, v: LockedVariant) => and(eq(stock.shopId, t.shopId), eq(stock.branchId, t.branchId), eq(stock.variantId, v.id));

export async function readShort(tx: Tx, t: StockTarget, v: LockedVariant): Promise<Short> {
  const [row] = await tx.select({ packs: stock.shortQty, loose: stock.shortLoose }).from(stock).where(stockRow(t, v));
  return { packs: parseQty(row!.packs), loose: parseQty(row!.loose) };
}

export async function writeShort(tx: Tx, t: StockTarget, v: LockedVariant, s: Short): Promise<void> {
  checkRange(s.packs, s.loose);
  await tx.update(stock).set({ shortQty: formatQty(s.packs), shortLoose: formatQty(s.loose) }).where(stockRow(t, v));
}

// What a loss keeps: the figure of one pack or unit, cost or, without one, price. What is for own use has no price that
// counts, so without a cost its worth is unknown. Its worth is worked out from the
// deliveries whenever it is shown (deliveries.ts). Refused where that could never be written out: numeric(20,2) holds at
// most 10^20 paise.
function lossEach(v: LockedVariant, qty: bigint, inPieces: boolean): string | null {
  if (v.ownUse && v.costPrice === null) return null;
  const figure = v.costPrice ?? v.price;
  const paise = inPieces ? divideRound(figure * qty, v.packSize!) : lineValue(figure, qty);
  if (paise >= 10n ** 20n) throw new AppError('VALIDATION', 'That loss is too large to record. Enter a smaller amount.');
  return formatMoney(figure);
}

// Writes the batches whose quantities changed. An emptied batch is deleted; every other change raises its version.
export async function applyBatches(tx: Tx, before: Batch[], after: Batch[]): Promise<void> {
  for (let i = 0; i < after.length; i++) {
    const a = after[i]!;
    const b = before[i]!;
    if (a.packs === b.packs && a.loose === b.loose) continue;
    if (a.packs === 0n && a.loose === 0n) {
      await tx.delete(stockBatch).where(eq(stockBatch.id, a.id));
    } else {
      checkRange(a.packs, a.loose);
      await tx
        .update(stockBatch)
        .set({ qty: formatQty(a.packs), looseQty: formatQty(a.loose), version: a.version + 1 })
        .where(eq(stockBatch.id, a.id));
    }
  }
}

// Adds to this delivery's batch of this date, or starts one. Two deliveries are never merged.
export async function putInBatch(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  deliveryId: string,
  expiryDate: string | null,
  packs: bigint,
  loose: bigint,
): Promise<void> {
  if (packs === 0n && loose === 0n) return;
  const same = (await readBatches(tx, t, v)).find((b) => b.deliveryId === deliveryId && b.expiryDate === expiryDate);
  if (same) {
    checkRange(same.packs + packs, same.loose + loose);
    await tx
      .update(stockBatch)
      .set({ qty: formatQty(same.packs + packs), looseQty: formatQty(same.loose + loose), version: same.version + 1 })
      .where(eq(stockBatch.id, same.id));
  } else {
    checkRange(packs, loose);
    await tx.insert(stockBatch).values({
      shopId: t.shopId,
      branchId: t.branchId,
      variantId: v.id,
      deliveryId,
      expiryDate,
      qty: formatQty(packs),
      looseQty: formatQty(loose),
    });
  }
}

// Stock in: a delivery of its own, at the cost price if there is one. Packs go to the batch with this date, pieces to its
// loose pieces. What was sold without stock is settled first. Answers how much was settled. The movement keeps the whole
// amount that came in.
export async function addStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; expiryDate: string | null; type: 'opening' | 'in'; source: string; notes: string },
): Promise<Short> {
  if (!v.countsStock) throw new AppError('VALIDATION', "Stock isn't counted for this product.");
  checkAmount(v, o.qty, o.inPieces, o.type === 'opening');
  await checkDate(tx, t, v, o.expiryDate);
  const packs = o.inPieces ? 0n : o.qty;
  const loose = o.inPieces ? o.qty : 0n;
  const size = baseOf(v.packSize, packs, loose);
  const value = v.costPrice === null ? null : divideRound(v.costPrice * size, v.packSize ?? 1000n);
  const { settled } = await comeIn(tx, t, v, { kind: o.type, size, value, cameOn: await today(tx, t.shopId) }, [{ expiryDate: o.expiryDate, packs, loose }]);
  await record(tx, t, v, { type: o.type, qty: o.qty, inPieces: o.inPieces, source: o.source, notes: o.notes });
  return settled;
}

// Takes qty out of these batches in their order, changing them, and returns what they could not supply. In packs, only
// whole packs are taken. In pieces, loose pieces go first, then as many packs are opened as needed.
export function take(v: LockedVariant, batches: Batch[], qty: bigint, inPieces: boolean): bigint {
  let remaining = qty;
  if (inPieces) {
    const packSize = v.packSize!;
    for (const b of batches) {
      const used = min(b.loose, remaining);
      b.loose -= used;
      remaining -= used;
    }
    for (const b of batches) {
      if (remaining === 0n) break;
      const open = min(b.packs / 1000n, ceilDiv(remaining, packSize));
      if (open === 0n) continue;
      b.packs -= open * 1000n;
      const used = min(open * packSize, remaining);
      b.loose += open * packSize - used;
      remaining -= used;
    }
  } else {
    for (const b of batches) {
      const used = min(b.packs, remaining);
      b.packs -= used;
      remaining -= used;
    }
  }
  return remaining;
}

// What may be sold: expired stock never. `day` is null when expiry is not tracked.
const notExpired = (batches: Batch[], day: string | null) => batches.filter((b) => day === null || b.expiryDate === null || b.expiryDate >= day);

export async function sellableBatches(tx: Tx, t: StockTarget, v: LockedVariant): Promise<Batch[]> {
  const day = v.tracksExpiry ? await today(tx, t.shopId) : null;
  return notExpired(await readBatches(tx, t, v), day);
}

// What each batch gave, as uses of its delivery.
export const usedFrom = (v: LockedVariant, before: Batch[], after: Batch[], inPieces: boolean): NewUse[] =>
  before.flatMap((b, i) => {
    const qty = baseOf(v.packSize, b.packs, b.loose) - baseOf(v.packSize, after[i]!.packs, after[i]!.loose);
    return qty > 0n ? [{ variantId: v.id, place: 'delivery' as const, deliveryId: b.deliveryId, expiryDate: b.expiryDate, qty, inPieces }] : [];
  });

const onHandText = (v: LockedVariant, batches: Batch[]) =>
  stockText(
    { packs: formatQty(batches.reduce((sum, b) => sum + b.packs, 0n)), loose: formatQty(batches.reduce((sum, b) => sum + b.loose, 0n)) },
    v.unit.name,
    v.pieceUnit?.name ?? null,
  );

// Out of the batches, soonest first, expired ones included. Nothing is written until the whole amount is known to be on
// hand, so it never makes a shortage. Answers what each delivery gave.
async function takeOut(tx: Tx, t: StockTarget, v: LockedVariant, qty: bigint, inPieces: boolean, hint = ''): Promise<NewUse[]> {
  checkAmount(v, qty, inPieces);
  const before = await readBatches(tx, t, v);
  const after = before.map((b) => ({ ...b }));
  if (take(v, after, qty, inPieces) > 0n) throw new AppError('NOT_ENOUGH_STOCK', `Only ${onHandText(v, before)} in stock.${hint}`);
  await applyBatches(tx, before, after);
  return usedFrom(v, before, after, inPieces);
}

// Stock out, one movement however many batches it touches.
export async function removeStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; reason: string; isLoss: boolean; notes: string },
): Promise<void> {
  const uses = await takeOut(tx, t, v, o.qty, o.inPieces);
  const movementId = await record(tx, t, v, {
    type: 'out',
    qty: o.qty,
    inPieces: o.inPieces,
    reason: o.reason,
    isLoss: o.isLoss,
    lossEach: o.isLoss ? lossEach(v, o.qty, o.inPieces) : null,
    notes: o.notes,
  });
  await writeUses(tx, t, uses.map((u) => ({ ...u, movementId })));
}

/**
 * Used in the shop: like stock out, but no loss. Answers the movement's id. The figure kept for what has no price is the
 * cost price only: a use with no known cost is named, never valued at the selling price.
 */
export async function useStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; personId: string | null; reason: string; notes: string; byCount: boolean },
): Promise<string> {
  if (o.personId !== null) {
    const day = await today(tx, t.shopId);
    const [there] = await tx
      .select({ id: person.id })
      .from(person)
      .innerJoin(personStint, and(eq(personStint.shopId, person.shopId), eq(personStint.personId, person.id)))
      .where(and(eq(person.shopId, t.shopId), eq(person.id, o.personId), eq(person.branchId, t.branchId), lte(personStint.fromDay, day), or(isNull(personStint.toDay), gte(personStint.toDay, day))))
      .limit(1);
    if (!there) throw new AppError('VALIDATION', 'Choose someone from the Staff list who works at this branch now.');
  }
  const uses = await takeOut(tx, t, v, o.qty, o.inPieces, v.ownUse ? ' Count it first.' : '');
  const movementId = await recordNow(tx, t, v, {
    type: 'used',
    qty: o.qty,
    inPieces: o.inPieces,
    reason: o.reason || null,
    lossEach: v.costPrice === null ? null : lossEach(v, o.qty, o.inPieces),
    personId: o.personId,
    byCount: o.byCount,
    notes: o.notes,
  });
  await writeUses(tx, t, uses.map((u) => ({ ...u, movementId })));
  return movementId;
}

/**
 * Goods going back to a supplier: out of the piles of these deliveries (and of one date, if given), by the rules above.
 * The deliveries keep their size: what left is a use of the return's line. A movement is written, no loss. Answers how much
 * is there when that is not enough, in what is asked for, and nothing is written then.
 */
export async function returnStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { deliveryIds: string[]; expiryDate: string | null | undefined; qty: bigint; inPieces: boolean; returnId: string; lineNo: number; number: string },
): Promise<bigint | null> {
  // In the order of the deliveries given, then as stock leaves.
  const before = (await readBatches(tx, t, v))
    .filter((b) => o.deliveryIds.includes(b.deliveryId) && (o.expiryDate === undefined || b.expiryDate === o.expiryDate))
    .sort((a, b) => o.deliveryIds.indexOf(a.deliveryId) - o.deliveryIds.indexOf(b.deliveryId));
  const after = before.map((b) => ({ ...b }));
  const unmet = take(v, after, o.qty, o.inPieces);
  if (unmet > 0n) return o.qty - unmet;
  await applyBatches(tx, before, after);
  await record(tx, t, v, { type: 'out', qty: o.qty, inPieces: o.inPieces, reason: 'Returned to supplier', notes: o.number });
  await writeUses(tx, t, usedFrom(v, before, after, o.inPieces).map((u) => ({ ...u, supplierReturnId: o.returnId, lineNo: o.lineNo })));
  return null;
}

/** A return undone: the goods go back into the piles they left, where they settle what waits. */
export async function unreturnStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { returnId: string; lineNo: number; qty: bigint; inPieces: boolean; number: string },
): Promise<void> {
  const { rows } = await tx.execute<{ deliveryId: string; expiryDate: string | null; qty: string }>(sql`
    select delivery_id as "deliveryId", expiry_date::text as "expiryDate", sum(qty)::text as qty from delivery_use
    where shop_id = ${t.shopId}::uuid and supplier_return_id = ${o.returnId}::uuid and line_no = ${o.lineNo}
    group by delivery_id, expiry_date having sum(qty) > 0`);
  for (const r of rows) {
    const qty = parseQty(r.qty);
    await writeUses(tx, t, [
      { variantId: v.id, place: 'delivery', deliveryId: r.deliveryId, expiryDate: r.expiryDate, qty: -qty, inPieces: o.inPieces, supplierReturnId: o.returnId, lineNo: o.lineNo },
    ]);
    const packs = o.inPieces ? 0n : v.packSize === null ? qty : (qty / v.packSize) * 1000n;
    await arrive(tx, t, v, r.deliveryId, r.expiryDate, packs, o.inPieces ? qty : 0n);
  }
  await record(tx, t, v, { type: 'in', qty: o.qty, inPieces: o.inPieces, source: '', notes: `${o.number} undone` });
}

/** What a bill can take of this variant as it stands, such as "5 pcs"; null when nothing. */
export async function sellableText(tx: Tx, t: StockTarget, v: LockedVariant): Promise<string | null> {
  const batches = await sellableBatches(tx, t, v);
  return batches.some((b) => b.packs + b.loose > 0n) ? onHandText(v, batches) : null;
}

// One bill line. Takes sellable stock, soonest first; expired stock is never sold. What is missing is recorded as sold
// without stock, or refused when allowShort is false, before anything is written. `taken` and `short` are in what was
// sold, pieces or packs, and are kept on the line. `uses` are for writeUses once the line is written, and the movement for
// writeMovements once the bill has its number. Batches and shortage are read afresh, so a second line of the same variant
// sees the first. An uncounted product changes nothing.
export async function sellStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; allowShort: boolean },
): Promise<{ taken: { expiryDate: string | null; qty: bigint }[]; short: bigint; movements: Movement[]; uses?: NewUse[] }> {
  checkAmount(v, o.qty, o.inPieces);
  if (!v.countsStock) return { taken: [], short: 0n, movements: [] };
  const all = await readBatches(tx, t, v);
  const day = v.tracksExpiry ? await today(tx, t.shopId) : null;
  const before = notExpired(all, day);
  const after = before.map((b) => ({ ...b }));
  const short = take(v, after, o.qty, o.inPieces);
  if (short > 0n && !o.allowShort) {
    if (before.some((b) => b.packs + b.loose > 0n)) {
      throw new AppError('NOT_ENOUGH_STOCK', `Only ${onHandText(v, before)} of ${v.label} can be sold from stock.`);
    }
    const expired = all.length > before.length ? ' The stock in Vyom has expired. Check the date.' : '';
    throw new AppError('NOT_ENOUGH_STOCK', `${v.label} has no stock that can be sold.${expired}`);
  }

  // What each batch holds, in what is being sold: pieces count the packs' pieces too.
  const amount = (b: Batch) => (o.inPieces ? (b.packs / 1000n) * v.packSize! + b.loose : b.packs);
  // By date: two deliveries may hold the same one.
  const byDay = new Map<string | null, bigint>();
  before.forEach((b, i) => {
    const qty = amount(b) - amount(after[i]!);
    if (qty > 0n) byDay.set(b.expiryDate, (byDay.get(b.expiryDate) ?? 0n) + qty);
  });
  const taken = [...byDay].map(([expiryDate, qty]) => ({ expiryDate, qty }));
  const uses = usedFrom(v, before, after, o.inPieces);
  await applyBatches(tx, before, after);
  if (short > 0n) {
    const now = await readShort(tx, t, v);
    await writeShort(tx, t, v, o.inPieces ? { ...now, loose: now.loose + short } : { ...now, packs: now.packs + short });
    uses.push({ variantId: v.id, place: 'waiting', qty: o.inPieces ? short : baseOf(v.packSize, short, 0n), inPieces: o.inPieces });
  }
  return { taken, short, movements: [movement(t, v, { type: 'sale', qty: o.qty, inPieces: o.inPieces })], uses };
}

// A sold line that goes back. Without billId it has no rows, and `taken` and `short` alone tell what it took.
export type SoldLine = {
  billId?: string;
  lineNo?: number;
  inPieces: boolean;
  taken: { expiryDate: string | null; qty: bigint }[];
  short: bigint;
  costSaved?: boolean; // from before the update: what its rows don't show comes from `taken` and `short`
  cost?: bigint | null; // saved on the line, of one of what was sold
  price?: bigint;
};

export type Step = { from: Use['place'] | 'stored'; qty: bigint; expiryDate: string | null; deliveryId?: string; waited?: boolean };

/**
 * What is left of a sold line, in the order it comes back: what still waits; then what it took from deliveries, earliest
 * date first, then oldest delivery; then what a corrected count closed; then, of a line from before the update, what has
 * no row. `back` is how much of it went back into stock before. Quantities in base units.
 */
export function comingBack(line: SoldLine, packSize: bigint | null, rows: Use[], back: bigint): Step[] {
  const base = (qty: bigint) => (line.inPieces ? qty : baseOf(packSize, qty, 0n));
  const of = (place: Use['place']) => rows.filter((r) => r.place === place && r.qty > 0n);
  const sum = (some: { qty: bigint }[]) => some.reduce((n, r) => n + r.qty, 0n);
  const took = of('delivery').sort(
    (a, b) => (a.expiryDate ?? '9999').localeCompare(b.expiryDate ?? '9999') || (a.delivery!.seq < b.delivery!.seq ? -1 : a.delivery!.seq > b.delivery!.seq ? 1 : 0),
  );
  const steps: Step[] = [
    ...(sum(of('waiting')) > 0n ? [{ from: 'waiting' as const, qty: sum(of('waiting')), expiryDate: null }] : []),
    ...took.map((r) => ({ from: 'delivery' as const, qty: r.qty, expiryDate: r.expiryDate, deliveryId: r.deliveryId!, waited: r.waited })),
    ...(sum(of('closed')) > 0n ? [{ from: 'closed' as const, qty: sum(of('closed')), expiryDate: null }] : []),
  ];
  if (line.billId !== undefined && !line.costSaved) return steps;
  // The rows are the front of "without stock, then by date"; what has none is the end of it.
  const stored = [{ expiryDate: null, qty: line.short }, ...byDate(line.taken)].map((x) => ({ expiryDate: x.expiryDate, qty: base(x.qty) }));
  let skip = base(back) + sum(steps);
  for (const x of stored) {
    const skipped = min(skip, x.qty);
    skip -= skipped;
    if (x.qty > skipped) steps.push({ from: 'stored', qty: x.qty - skipped, expiryDate: x.expiryDate });
  }
  return steps;
}

// Takes `qty` (in what was sold) off a line, in the order above. Sellable goods go back into stock, where they settle what
// waits: into the delivery they came from, or, where there is none, into one of their own at the saved cost. Goods that
// can't be sold again move from the line to the loss, `lossId`, and stock stays as it is.
async function unsell(tx: Tx, t: StockTarget, v: LockedVariant, line: SoldLine, o: { qty: bigint; back: bigint; lossId?: string }): Promise<void> {
  const rows = line.billId === undefined ? [] : await usesOf(tx, t.shopId, { billId: line.billId, lineNo: line.lineNo });
  const owner = { variantId: v.id, billId: line.billId, lineNo: line.lineNo, inPieces: line.inPieces };
  const uses: NewUse[] = [];
  const goods: (Step & { from: 'delivery' })[] = [];
  const homeless: Step[] = [];
  let waited = 0n;
  let left = line.inPieces ? o.qty : baseOf(v.packSize, o.qty, 0n);
  for (const step of comingBack(line, v.packSize, rows, o.back)) {
    const qty = min(step.qty, left);
    if (qty === 0n) break;
    left -= qty;
    if (step.from !== 'stored') {
      const at = { place: step.from, deliveryId: step.deliveryId, expiryDate: step.from === 'delivery' ? step.expiryDate : null, waited: step.waited };
      uses.push({ ...owner, ...at, qty: -qty });
      if (o.lossId !== undefined) uses.push({ variantId: v.id, inPieces: line.inPieces, movementId: o.lossId, ...at, qty });
    }
    if (o.lossId !== undefined) continue;
    if (step.from === 'waiting') waited = qty;
    else if (step.from === 'delivery') goods.push({ ...step, from: 'delivery', qty });
    else homeless.push({ ...step, qty });
  }
  await writeUses(tx, t, uses);

  // Packs go back as packs, pieces as loose pieces.
  const sold = (qty: bigint) => (line.inPieces || v.packSize === null ? qty : (qty * 1000n) / v.packSize);
  const pile = (expiryDate: string | null, qty: bigint) => ({ expiryDate, packs: line.inPieces ? 0n : sold(qty), loose: line.inPieces ? qty : 0n });
  if (waited > 0n) {
    const now = await readShort(tx, t, v);
    await writeShort(tx, t, v, line.inPieces ? { ...now, loose: now.loose - min(now.loose, waited) } : { ...now, packs: now.packs - min(now.packs, sold(waited)) });
  }
  for (const g of goods) {
    const p = pile(g.expiryDate, g.qty);
    await arrive(tx, t, v, g.deliveryId!, p.expiryDate, p.packs, p.loose);
  }
  if (homeless.length > 0) {
    const size = homeless.reduce((n, s) => n + s.qty, 0n);
    const cost = line.cost ?? null;
    await comeIn(
      tx,
      t,
      v,
      { kind: 'back', size, value: cost === null ? null : lineValue(cost, sold(size)), cameOn: await today(tx, t.shopId) },
      homeless.map((s) => pile(s.expiryDate, s.qty)),
    );
  }
}

// Undoes a whole sale, for a cancelled bill. The caller decides whether the line can still go back at all (unit, pack size
// or counting changed).
export async function returnSale(tx: Tx, t: StockTarget, v: LockedVariant, line: SoldLine): Promise<Movement[]> {
  const total = line.taken.reduce((sum, x) => sum + x.qty, line.short);
  if (!v.countsStock || total === 0n) return [];
  await unsell(tx, t, v, line, { qty: total, back: 0n });
  return [movement(t, v, { type: 'sale_cancel', qty: total, inPieces: line.inPieces })];
}

// Part of a sold line coming back, after `back` of it went into stock before. What can't be sold again comes in and goes
// straight out as a loss. Writes its movements, under the return's number, because the loss's rows name one of them.
export async function returnPart(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  line: SoldLine,
  o: { back: bigint; qty: bigint; sellable: boolean; billNumber: string },
): Promise<void> {
  if (!v.countsStock || o.qty === 0n) return;
  const came = movement(t, v, { type: 'sale_return', qty: o.qty, inPieces: line.inPieces });
  if (o.sellable) {
    await writeMovements(tx, [came], o.billNumber);
    await unsell(tx, t, v, line, { qty: o.qty, back: o.back });
    return;
  }
  // Of one pack or unit, from the figure saved on the line.
  const each = line.cost ?? line.price!;
  const lost = movement(t, v, {
    type: 'write_off',
    qty: o.qty,
    inPieces: line.inPieces,
    reason: 'Returned, not sellable',
    isLoss: true,
    lossEach: formatMoney(line.inPieces ? divideRound(each * v.packSize!, 1000n) : each),
  });
  await writeMovements(tx, [came, lost], o.billNumber);
  await unsell(tx, t, v, line, { qty: o.qty, back: o.back, lossId: lost.id });
}

// Earliest date first, no date last.
const byDate = <T extends { expiryDate: string | null }>(taken: T[]): T[] =>
  [...taken].sort((a, b) => (a.expiryDate ?? '9999').localeCompare(b.expiryDate ?? '9999'));

// "Correct the count": nothing is sold without stock any more, because the count was wrong. A movement for each of
// packs and pieces, so that movements still add up to the batches less the shortage. Nothing short changes nothing.
export async function clearShortage(tx: Tx, t: StockTarget, v: LockedVariant, notes: string, seen?: Short): Promise<void> {
  const short = await readShort(tx, t, v);
  if (seen && (seen.packs !== short.packs || seen.loose !== short.loose)) throw new AppError('STOCK_CHANGED');
  if (short.packs === 0n && short.loose === 0n) return;
  const closed = (await waitingOf(tx, t, v)).flatMap(({ seq: _seq, qty, ...owner }) =>
    qty > 0n
      ? [
          { ...owner, variantId: v.id, place: 'waiting' as const, qty: -qty },
          { ...owner, variantId: v.id, place: 'closed' as const, qty },
        ]
      : [],
  );
  await writeUses(tx, t, closed);
  if (short.packs > 0n) await record(tx, t, v, { type: 'count', qty: short.packs, inPieces: false, notes });
  if (short.loose > 0n) await record(tx, t, v, { type: 'count', qty: short.loose, inPieces: true, notes });
  await writeShort(tx, t, v, { packs: 0n, loose: 0n });
}

// A write-off is always a loss. A batch with packs and loose pieces writes one movement for each.
export async function writeOffBatch(tx: Tx, t: StockTarget, v: LockedVariant, batchId: string, version: number): Promise<void> {
  const b = await findBatch(tx, t, v, batchId, version);
  for (const [qty, inPieces] of [[b.packs, false], [b.loose, true]] as const) {
    if (qty === 0n) continue;
    const movementId = await record(tx, t, v, { type: 'write_off', qty, inPieces, isLoss: true, lossEach: lossEach(v, qty, inPieces) });
    const used = inPieces ? qty : baseOf(v.packSize, qty, 0n);
    await writeUses(tx, t, [{ variantId: v.id, place: 'delivery', deliveryId: b.deliveryId, expiryDate: b.expiryDate, qty: used, inPieces, movementId }]);
  }
  await tx.delete(stockBatch).where(eq(stockBatch.id, b.id));
}

// Moves a batch to another date, within its delivery. A batch of the delivery that already has that date absorbs it. Not
// part of the stock sum.
export async function changeBatchExpiry(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  batchId: string,
  version: number,
  date: string | null,
  passedAllowed = false, // a purchase being put right, which checks the date itself
): Promise<void> {
  if (!v.tracksExpiry) throw new AppError('VALIDATION', NO_EXPIRY);
  const b = await findBatch(tx, t, v, batchId, version);
  if (date !== null && !passedAllowed && date < (await today(tx, t.shopId))) throw new AppError('VALIDATION', DATE_PASSED);
  if (date === b.expiryDate) return;

  const other = (await readBatches(tx, t, v)).find((x) => x.id !== b.id && x.deliveryId === b.deliveryId && x.expiryDate === date);
  if (other) {
    checkRange(other.packs + b.packs, other.loose + b.loose);
    await tx
      .update(stockBatch)
      .set({ qty: formatQty(other.packs + b.packs), looseQty: formatQty(other.loose + b.loose), version: other.version + 1 })
      .where(eq(stockBatch.id, other.id));
    await tx.delete(stockBatch).where(eq(stockBatch.id, b.id));
  } else {
    await tx.update(stockBatch).set({ expiryDate: date, version: b.version + 1 }).where(eq(stockBatch.id, b.id));
  }
  await record(tx, t, v, {
    // A batch with packs and loose pieces is recorded as its total in pieces; otherwise in whichever it holds.
    type: 'expiry_change',
    qty: b.packs > 0n && b.loose > 0n ? (b.packs / 1000n) * v.packSize! + b.loose : b.packs > 0n ? b.packs : b.loose,
    inPieces: b.packs === 0n || b.loose > 0n,
    notes: `${b.expiryDate ?? 'no date'} to ${date ?? 'no date'}`,
  });
  // A date put right can make expired stock sellable while sales wait.
  await settleFromStock(tx, t, v);
}
