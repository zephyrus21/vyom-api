// The stock engine. Every stock change goes through here, inside the caller's transaction, after lockForStock.
// Quantities are bigint thousandths (a pack's count, or pieces); money is bigint paise.
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { ROW_LOCK } from './auth/credentials.ts';
import type { Tx } from './db/client.ts';
import { product, shop, stock, stockBatch, stockMovement, unit, variant } from './db/schema.ts';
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
};
// A stock_movement row not yet written. A bill writes its movements once it has its number, which is locked last.
export type Movement = typeof stockMovement.$inferInsert;

// The numeric(12,3) column's limit, 999999999.999, in thousandths.
const MAX_QTY = 999_999_999_999n;
const DATE_PASSED = 'That date has passed. Enter today or a later date.';
const NO_EXPIRY = "This product doesn't track expiry dates.";

type Batch = { id: string; expiryDate: string | null; packs: bigint; loose: bigint; version: number };
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

// Locks the variants FOR SHARE in id order, then the stock rows of this branch in id order, creating missing ones.
// Archived or unknown variants, and variants of an archived product, are NOT_FOUND, or left out of the map with
// skipMissing. The shop row is not locked.
export async function lockForStock(
  tx: Tx,
  t: StockTarget,
  variantIds: string[],
  o: { skipMissing?: boolean } = {},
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
    .innerJoin(unit, and(eq(unit.shopId, product.shopId), eq(unit.id, product.unitId)))
    .leftJoin(pieceUnit, and(eq(pieceUnit.shopId, product.shopId), eq(pieceUnit.id, product.pieceUnitId)))
    .where(and(eq(variant.shopId, t.shopId), inArray(variant.id, ids), isNull(variant.archivedAt), isNull(product.archivedAt)));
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
      unitId: r.unitId,
      pieceUnitId: r.pieceUnitId,
      unit: { name: r.unitName, allowsDecimals: r.unitDecimals },
      pieceUnit: r.pieceName === null || r.pieceDecimals === null ? null : { name: r.pieceName, allowsDecimals: r.pieceDecimals },
      tracksExpiry: r.tracksExpiry,
      hsn: r.hsn ?? '',
      gstRate: parseMoney(r.gstRate),
      countsStock: r.countsStock,
      asksPrice: r.asksPrice,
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
function checkAmount(v: LockedVariant, qty: bigint, inPieces: boolean, opening = false): void {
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

function checkRange(...quantities: bigint[]): void {
  if (quantities.some((q) => q > MAX_QTY)) throw new AppError('VALIDATION', 'That is more than the stock can hold. Enter a smaller amount.');
}

// The day in the shop's timezone, read inside the transaction.
async function today(tx: Tx, shopId: string): Promise<string> {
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
  expiryDate: stockBatch.expiryDate,
  qty: stockBatch.qty,
  looseQty: stockBatch.looseQty,
  version: stockBatch.version,
};

type BatchRow = { id: string; expiryDate: string | null; qty: string; looseQty: string; version: number };
const toBatch = (r: BatchRow): Batch => ({ id: r.id, expiryDate: r.expiryDate, packs: parseQty(r.qty), loose: parseQty(r.looseQty), version: r.version });

// The order stock leaves a variant's batches in, and the order a batch list shows them in: soonest date first, undated
// last, then oldest, when expiry is tracked; oldest first otherwise, so dates are ignored.
export function batchOrder(tracksExpiry: boolean): SQL[] {
  return tracksExpiry
    ? [sql`${stockBatch.expiryDate} asc nulls last`, asc(stockBatch.createdAt), asc(stockBatch.id)]
    : [asc(stockBatch.createdAt), asc(stockBatch.id)];
}

// Batches of this variant in the order stock leaves: soonest date first, undated last, then oldest. Dates are ignored
// when expiry is not tracked, so age alone decides. Expired batches are included.
async function readBatches(tx: Tx, t: StockTarget, v: LockedVariant): Promise<Batch[]> {
  const rows = await tx
    .select(batchFields)
    .from(stockBatch)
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
  type: 'opening' | 'in' | 'out' | 'write_off' | 'expiry_change' | 'sale' | 'sale_cancel' | 'sale_return' | 'count';
  qty: bigint;
  inPieces: boolean;
  reason?: string;
  isLoss?: boolean;
  lossValue?: string | null;
  source?: string;
  notes?: string;
};

function movement(t: StockTarget, v: LockedVariant, m: Move): Movement {
  // A movement's quantity is one column: a removal across batches, or pieces of many packs, can pass its limit.
  checkRange(m.qty);
  return {
    ...m,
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

const record = (tx: Tx, t: StockTarget, v: LockedVariant, m: Move): Promise<void> => writeMovements(tx, [movement(t, v, m)]);

// What was sold without stock and is not yet settled, on the stock row that lockForStock holds. Packs (or units) and
// loose pieces are kept apart.
type Short = { packs: bigint; loose: bigint };
const stockRow = (t: StockTarget, v: LockedVariant) => and(eq(stock.shopId, t.shopId), eq(stock.branchId, t.branchId), eq(stock.variantId, v.id));

async function readShort(tx: Tx, t: StockTarget, v: LockedVariant): Promise<Short> {
  const [row] = await tx.select({ packs: stock.shortQty, loose: stock.shortLoose }).from(stock).where(stockRow(t, v));
  return { packs: parseQty(row!.packs), loose: parseQty(row!.loose) };
}

async function writeShort(tx: Tx, t: StockTarget, v: LockedVariant, s: Short): Promise<void> {
  checkRange(s.packs, s.loose);
  await tx.update(stock).set({ shortQty: formatQty(s.packs), shortLoose: formatQty(s.loose) }).where(stockRow(t, v));
}

// Paise lost: qty times cost, or price when there is no cost. A piece is the pack's figure over the pack size, rounded once.
// The loss column is numeric(20,2): at most 10^20 paise, so a larger loss is refused here, not by the database.
function lossOf(v: LockedVariant, qty: bigint, inPieces: boolean): string {
  const figure = v.costPrice ?? v.price;
  const paise = inPieces ? divideRound(figure * qty, v.packSize!) : lineValue(figure, qty);
  if (paise >= 10n ** 20n) throw new AppError('VALIDATION', 'That loss is too large to record. Enter a smaller amount.');
  return formatMoney(paise);
}

// Writes the batches whose quantities changed. An emptied batch is deleted; every other change raises its version.
async function applyBatches(tx: Tx, before: Batch[], after: Batch[]): Promise<void> {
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

// Adds to the batch with this date, or starts one. Same date merges into one batch.
async function putInBatch(tx: Tx, t: StockTarget, v: LockedVariant, expiryDate: string | null, packs: bigint, loose: bigint): Promise<void> {
  if (packs === 0n && loose === 0n) return;
  const same = (await readBatches(tx, t, v)).find((b) => b.expiryDate === expiryDate);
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
      expiryDate,
      qty: formatQty(packs),
      looseQty: formatQty(loose),
    });
  }
}

// Stock in. Packs go to the batch with this date, pieces to its loose pieces. What was sold without stock is settled
// first: packs settle a pack shortage and are then opened for a piece shortage; loose pieces settle only pieces.
// Answers how much was settled. The movement keeps the whole amount that came in.
export async function addStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; expiryDate: string | null; type: 'opening' | 'in'; source: string; notes: string },
): Promise<{ packs: bigint; loose: bigint }> {
  if (!v.countsStock) throw new AppError('VALIDATION', "Stock isn't counted for this product.");
  checkAmount(v, o.qty, o.inPieces, o.type === 'opening');
  await checkDate(tx, t, v, o.expiryDate);
  const short = await readShort(tx, t, v);
  const settled = { packs: 0n, loose: 0n };
  let packs = o.inPieces ? 0n : o.qty;
  let loose = o.inPieces ? o.qty : 0n;
  if (o.inPieces) {
    settled.loose = min(short.loose, loose);
    loose -= settled.loose;
  } else {
    settled.packs = min(short.packs, packs);
    packs -= settled.packs;
    if (v.packSize !== null) {
      const open = min(packs / 1000n, ceilDiv(short.loose, v.packSize));
      settled.loose = min(open * v.packSize, short.loose);
      packs -= open * 1000n;
      loose = open * v.packSize - settled.loose;
    }
  }
  if (settled.packs > 0n || settled.loose > 0n) {
    await writeShort(tx, t, v, { packs: short.packs - settled.packs, loose: short.loose - settled.loose });
  }
  await putInBatch(tx, t, v, o.expiryDate, packs, loose);
  await record(tx, t, v, { type: o.type, qty: o.qty, inPieces: o.inPieces, source: o.source, notes: o.notes });
  return settled;
}

// Takes qty out of these batches in their order, changing them, and returns what they could not supply. In packs, only
// whole packs are taken. In pieces, loose pieces go first, then as many packs are opened as needed.
function take(v: LockedVariant, batches: Batch[], qty: bigint, inPieces: boolean): bigint {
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

const onHandText = (v: LockedVariant, batches: Batch[]) =>
  stockText(
    { packs: formatQty(batches.reduce((sum, b) => sum + b.packs, 0n)), loose: formatQty(batches.reduce((sum, b) => sum + b.loose, 0n)) },
    v.unit.name,
    v.pieceUnit?.name ?? null,
  );

// Stock out, one movement however many batches it touches. Each takes from the soonest batch first, expired ones
// included. Nothing is written until the whole amount is known to be on hand, so it never makes a shortage.
export async function removeStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; reason: string; isLoss: boolean; notes: string },
): Promise<void> {
  checkAmount(v, o.qty, o.inPieces);
  const before = await readBatches(tx, t, v);
  const after = before.map((b) => ({ ...b }));
  if (take(v, after, o.qty, o.inPieces) > 0n) throw new AppError('NOT_ENOUGH_STOCK', `Only ${onHandText(v, before)} in stock.`);
  await applyBatches(tx, before, after);
  await record(tx, t, v, {
    type: 'out',
    qty: o.qty,
    inPieces: o.inPieces,
    reason: o.reason,
    isLoss: o.isLoss,
    lossValue: o.isLoss ? lossOf(v, o.qty, o.inPieces) : null,
    notes: o.notes,
  });
}

/** What a bill can take of this variant as it stands, such as "5 pcs"; null when nothing. */
export async function sellableText(tx: Tx, t: StockTarget, v: LockedVariant): Promise<string | null> {
  const day = v.tracksExpiry ? await today(tx, t.shopId) : null;
  const batches = notExpired(await readBatches(tx, t, v), day);
  return batches.some((b) => b.packs + b.loose > 0n) ? onHandText(v, batches) : null;
}

// One bill line. Takes sellable stock, soonest first; expired stock is never sold. What is missing is recorded as sold
// without stock, or refused when allowShort is false, before anything is written. `taken` and `short` are in what was
// sold, pieces or packs, and are what returnSale needs. The movement is for writeMovements, once the bill has its
// number. Batches and shortage are read afresh, so a second line of the same variant sees the first. An uncounted
// product changes nothing.
export async function sellStock(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { qty: bigint; inPieces: boolean; allowShort: boolean },
): Promise<{ taken: { expiryDate: string | null; qty: bigint }[]; short: bigint; movements: Movement[] }> {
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
  const taken = before.flatMap((b, i) => {
    const qty = amount(b) - amount(after[i]!);
    return qty > 0n ? [{ expiryDate: b.expiryDate, qty }] : [];
  });
  await applyBatches(tx, before, after);
  if (short > 0n) {
    const now = await readShort(tx, t, v);
    await writeShort(tx, t, v, o.inPieces ? { ...now, loose: now.loose + short } : { ...now, packs: now.packs + short });
  }
  return { taken, short, movements: [movement(t, v, { type: 'sale', qty: o.qty, inPieces: o.inPieces })] };
}

// Undoes a sale. What was sold without stock first lowers the shortage, as far as one is left; the rest goes to stock
// without a date. What was taken goes back to the dates it came from, passed or not. Pieces go back as loose pieces.
// The caller decides whether the line can still go back at all (unit, pack size or counting changed).
export async function returnSale(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: { inPieces: boolean; taken: { expiryDate: string | null; qty: bigint }[]; short: bigint },
): Promise<Movement[]> {
  const total = o.taken.reduce((sum, x) => sum + x.qty, o.short);
  if (!v.countsStock || total === 0n) return [];
  const now = await readShort(tx, t, v);
  const settled = min(o.inPieces ? now.loose : now.packs, o.short);
  if (settled > 0n) await writeShort(tx, t, v, o.inPieces ? { ...now, loose: now.loose - settled } : { ...now, packs: now.packs - settled });
  for (const { expiryDate, qty } of [...o.taken, { expiryDate: null, qty: o.short - settled }]) {
    await putInBatch(tx, t, v, expiryDate, o.inPieces ? 0n : qty, o.inPieces ? qty : 0n);
  }
  return [movement(t, v, { type: 'sale_cancel', qty: total, inPieces: o.inPieces })];
}

// Part of a sold line coming back. In the order it comes back, a line is what was sold without stock, then what was
// taken, earliest date first; `back` is how much of that came back into stock before. The first part lowers the
// shortage as far as one is left and otherwise goes to stock without a date. What can't be sold again comes in and
// goes straight out as a loss at `cost` (of one of what was sold), so stock on hand does not change.
// The caller decides whether the line can still go back at all, as for returnSale.
export async function returnPart(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  o: {
    inPieces: boolean;
    taken: { expiryDate: string | null; qty: bigint }[];
    short: bigint;
    back: bigint;
    qty: bigint;
    sellable: boolean;
    cost: bigint;
  },
): Promise<Movement[]> {
  if (!v.countsStock || o.qty === 0n) return [];
  const came = movement(t, v, { type: 'sale_return', qty: o.qty, inPieces: o.inPieces });
  if (!o.sellable) {
    const lossValue = formatMoney(lineValue(o.cost, o.qty));
    return [came, movement(t, v, { type: 'write_off', qty: o.qty, inPieces: o.inPieces, reason: 'Returned, not sellable', isLoss: true, lossValue })];
  }
  let skip = o.back;
  let left = o.qty;
  const part = (have: bigint) => {
    const skipped = min(skip, have);
    skip -= skipped;
    const used = min(have - skipped, left);
    left -= used;
    return used;
  };
  const put = (expiryDate: string | null, qty: bigint) => putInBatch(tx, t, v, expiryDate, o.inPieces ? 0n : qty, o.inPieces ? qty : 0n);

  const short = part(o.short);
  if (short > 0n) {
    const now = await readShort(tx, t, v);
    const settled = min(o.inPieces ? now.loose : now.packs, short);
    if (settled > 0n) await writeShort(tx, t, v, o.inPieces ? { ...now, loose: now.loose - settled } : { ...now, packs: now.packs - settled });
    await put(null, short - settled);
  }
  for (const x of byDate(o.taken)) await put(x.expiryDate, part(x.qty));
  return [came];
}

// Earliest date first, no date last.
export const byDate = <T extends { expiryDate: string | null }>(taken: T[]): T[] =>
  [...taken].sort((a, b) => (a.expiryDate ?? '9999').localeCompare(b.expiryDate ?? '9999'));

// "Correct the count": nothing is sold without stock any more, because the count was wrong. A movement for each of
// packs and pieces, so that movements still add up to the batches less the shortage. Nothing short changes nothing.
export async function clearShortage(tx: Tx, t: StockTarget, v: LockedVariant, notes: string, seen?: Short): Promise<void> {
  const short = await readShort(tx, t, v);
  if (seen && (seen.packs !== short.packs || seen.loose !== short.loose)) throw new AppError('STOCK_CHANGED');
  if (short.packs === 0n && short.loose === 0n) return;
  if (short.packs > 0n) await record(tx, t, v, { type: 'count', qty: short.packs, inPieces: false, notes });
  if (short.loose > 0n) await record(tx, t, v, { type: 'count', qty: short.loose, inPieces: true, notes });
  await writeShort(tx, t, v, { packs: 0n, loose: 0n });
}

// A write-off is always a loss. A batch with packs and loose pieces writes one movement for each.
export async function writeOffBatch(tx: Tx, t: StockTarget, v: LockedVariant, batchId: string, version: number): Promise<void> {
  const b = await findBatch(tx, t, v, batchId, version);
  if (b.packs > 0n) {
    await record(tx, t, v, { type: 'write_off', qty: b.packs, inPieces: false, isLoss: true, lossValue: lossOf(v, b.packs, false) });
  }
  if (b.loose > 0n) {
    await record(tx, t, v, { type: 'write_off', qty: b.loose, inPieces: true, isLoss: true, lossValue: lossOf(v, b.loose, true) });
  }
  await tx.delete(stockBatch).where(eq(stockBatch.id, b.id));
}

// Moves a batch to another date. A batch that already has that date absorbs it. Not part of the stock sum.
export async function changeBatchExpiry(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  batchId: string,
  version: number,
  date: string | null,
): Promise<void> {
  if (!v.tracksExpiry) throw new AppError('VALIDATION', NO_EXPIRY);
  const b = await findBatch(tx, t, v, batchId, version);
  if (date !== null && date < (await today(tx, t.shopId))) throw new AppError('VALIDATION', DATE_PASSED);
  if (date === b.expiryDate) return;

  const other = (await readBatches(tx, t, v)).find((x) => x.id !== b.id && x.expiryDate === date);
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
}
