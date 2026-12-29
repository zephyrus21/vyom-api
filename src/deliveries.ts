// Deliveries: what came in, at what price, and where it went. Only this file writes `delivery` and `delivery_use`.
// Every function runs after lockForStock for its variant. Quantities here are base thousandths (pieces for a product with
// packs) unless a name says packs or loose; money is paise.
// stock.ts and this file import each other: only functions, so the cycle is harmless.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Tx } from './db/client.ts';
import { alias } from 'drizzle-orm/pg-core';
import { billLine, delivery, deliveryUse, product, purchaseLine, unit, variant } from './db/schema.ts';
import { costOf } from './shared/deliveries.ts';
import { divideRound, formatMoney, formatQty, parseMoney, parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import {
  applyBatches,
  ceilDiv,
  min,
  putInBatch,
  readBatches,
  readShort,
  sellableBatches,
  take,
  today,
  writeShort,
  type Batch,
  type LockedVariant,
  type Short,
  type StockTarget,
} from './stock.ts';

export type DeliveryKind = 'purchase' | 'made' | 'in' | 'opening' | 'before' | 'back' | 'replacement';
export type Came = { kind: DeliveryKind; size: bigint; value: bigint | null; purchase?: { id: string; lineNo: number }; cameOn: string };
export type Place = 'delivery' | 'waiting' | 'closed';

// What a use belongs to: a bill line, a movement or a supplier return line. None: a shortage no bill explains.
export type Owner = { billId?: string | null; lineNo?: number | null; movementId?: string | null; supplierReturnId?: string | null };
export type NewUse = Owner & {
  variantId: string;
  place: Place;
  deliveryId?: string | null;
  expiryDate?: string | null;
  qty: bigint; // signed
  inPieces: boolean;
  waited?: boolean;
};

export async function writeUses(tx: Tx, t: StockTarget, rows: NewUse[]): Promise<void> {
  const kept = rows.filter((r) => r.qty !== 0n);
  if (kept.length === 0) return;
  // formatQty takes no sign.
  const text = (qty: bigint) => (qty < 0n ? `-${formatQty(-qty)}` : formatQty(qty));
  await tx.insert(deliveryUse).values(kept.map((r) => ({ ...r, shopId: t.shopId, branchId: t.branchId, qty: text(r.qty) })));
}

const MAX_SIZE = 10n ** 18n; // delivery.size is numeric(18,3)
const MAX_VALUE = 10n ** 20n; // delivery.value is numeric(20,2)

const perPack = (packSize: bigint | null) => packSize ?? 1000n;
/** Base quantity of packs (or units) and loose pieces. */
export const baseOf = (packSize: bigint | null, packs: bigint, loose: bigint): bigint => (packSize === null ? packs : (packs * packSize) / 1000n + loose);
/** A signed quantity column, which parseQty refuses. */
const signed = (text: string): bigint => (text.startsWith('-') ? -parseQty(text.slice(1)) : parseQty(text));

// The delivery, which must be of this branch and variant: the database doesn't check that a pile's is.
async function ownDelivery(tx: Tx, t: StockTarget, v: LockedVariant, id: string) {
  const [d] = await tx
    .select()
    .from(delivery)
    .where(and(eq(delivery.shopId, t.shopId), eq(delivery.branchId, t.branchId), eq(delivery.variantId, v.id), eq(delivery.id, id)));
  if (!d) throw new AppError('NOT_FOUND');
  return d;
}

// ─── Waiting sales ─────────────────────────────────────────────────────────

type Waiting = Owner & { inPieces: boolean; qty: bigint; seq: bigint };

/** What waits of this variant in this branch, oldest first: the net of the waiting rows of each sale or loss. */
// ponytail: reads every waiting row the variant ever had; asked only while something is short.
export async function waitingOf(tx: Tx, t: StockTarget, v: LockedVariant): Promise<Waiting[]> {
  const { rows } = await tx.execute(sql`
    select bill_id, line_no, movement_id, supplier_return_id, in_pieces, sum(qty)::text as qty, min(seq)::text as seq
    from delivery_use
    where shop_id = ${t.shopId}::uuid and branch_id = ${t.branchId}::uuid and variant_id = ${v.id}::uuid and place = 'waiting'
    group by bill_id, line_no, movement_id, supplier_return_id, in_pieces
    order by min(seq)`);
  return rows.map((r) => ({
    billId: r.bill_id as string | null,
    lineNo: r.line_no as number | null,
    movementId: r.movement_id as string | null,
    supplierReturnId: r.supplier_return_id as string | null,
    inPieces: r.in_pieces as boolean,
    qty: signed(r.qty as string),
    seq: BigInt(r.seq as string),
  }));
}

// The rules of the two counters: loose pieces settle only pieces; packs settle packs and are then opened for pieces.
function settleSplit(packSize: bigint | null, short: Short, packs: bigint, loose: bigint) {
  const settled = { packs: 0n, loose: min(short.loose, loose) };
  loose -= settled.loose;
  settled.packs = min(short.packs, packs);
  packs -= settled.packs;
  if (packSize !== null) {
    const owed = short.loose - settled.loose;
    const open = min(packs / 1000n, ceilDiv(owed, packSize));
    const used = min(open * packSize, owed);
    settled.loose += used;
    packs -= open * 1000n;
    loose += open * packSize - used;
  }
  return { settled, packs, loose };
}

// Lets goods of one delivery and date settle what waits, oldest first, and answers what is left of them. Writes the rows
// and the counters, not the pile.
async function settle(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  to: { deliveryId: string; expiryDate: string | null },
  packs: bigint,
  loose: bigint,
  short: Short,
) {
  const out = settleSplit(v.packSize, short, packs, loose);
  if (out.settled.packs === 0n && out.settled.loose === 0n) return out;
  const want = [(out.settled.packs * perPack(v.packSize)) / 1000n, out.settled.loose] as const; // packs, pieces
  const left = [...want];
  const rows: NewUse[] = [];
  for (const w of await waitingOf(tx, t, v)) {
    const kind = w.inPieces ? 1 : 0;
    const used = min(w.qty > 0n ? w.qty : 0n, left[kind]!);
    if (used === 0n) continue;
    left[kind]! -= used;
    const owner = { variantId: v.id, billId: w.billId, lineNo: w.lineNo, movementId: w.movementId, supplierReturnId: w.supplierReturnId, inPieces: w.inPieces };
    rows.push({ ...owner, place: 'waiting', qty: -used }, { ...owner, place: 'delivery', ...to, qty: used, waited: true });
  }
  await writeUses(tx, t, rows);
  await writeShort(tx, t, v, { packs: short.packs - out.settled.packs, loose: short.loose - out.settled.loose });
  return out;
}

/**
 * Goods into a delivery's pile of this date: what waits is settled first. Expired goods settle nothing, so that they stay
 * to be seen and written off, unless `evenExpired` says the goods were there before. Answers how much was, in packs and pieces.
 */
export async function arrive(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  deliveryId: string,
  expiryDate: string | null,
  packs: bigint,
  loose: bigint,
  evenExpired = false,
): Promise<Short> {
  const short = await readShort(tx, t, v);
  const expired = !evenExpired && v.tracksExpiry && expiryDate !== null && expiryDate < (await today(tx, t.shopId));
  const out =
    expired || (short.packs === 0n && short.loose === 0n)
      ? { settled: { packs: 0n, loose: 0n }, packs, loose }
      : await settle(tx, t, v, { deliveryId, expiryDate }, packs, loose, short);
  await putInBatch(tx, t, v, deliveryId, expiryDate, out.packs, out.loose);
  return out.settled;
}

/** Stock that may be sold takes what waits, soonest first, so that a product never has both. */
export async function settleFromStock(tx: Tx, t: StockTarget, v: LockedVariant): Promise<void> {
  for (const b of await sellableBatches(tx, t, v)) {
    const short = await readShort(tx, t, v);
    if (short.packs === 0n && short.loose === 0n) return;
    const out = await settle(tx, t, v, { deliveryId: b.deliveryId, expiryDate: b.expiryDate }, b.packs, b.loose, short);
    await applyBatches(tx, [b], [{ ...b, packs: out.packs, loose: out.loose }]);
  }
}

// ─── Deliveries ────────────────────────────────────────────────────────────

/** A new delivery, with its piles. */
export async function comeIn(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  came: Came,
  piles: { expiryDate: string | null; packs: bigint; loose: bigint }[],
): Promise<{ id: string; settled: Short }> {
  if (came.size >= MAX_SIZE || (came.value ?? 0n) >= MAX_VALUE) throw new AppError('VALIDATION', 'That is more than the stock can hold. Enter a smaller amount.');
  const id = randomUUID();
  await tx.insert(delivery).values({
    id,
    shopId: t.shopId,
    branchId: t.branchId,
    variantId: v.id,
    kind: came.kind,
    size: formatQty(came.size),
    value: came.value === null ? null : formatMoney(came.value),
    packSize: v.packSize === null ? null : formatQty(v.packSize),
    unitName: v.unit.name,
    pieceName: v.pieceUnit?.name ?? null,
    unitId: v.unitId || null,
    pieceUnitId: v.pieceUnit ? v.pieceUnitId : null,
    purchaseId: came.purchase?.id ?? null,
    lineNo: came.purchase?.lineNo ?? null,
    cameOn: came.cameOn,
  });
  const settled = { packs: 0n, loose: 0n };
  for (const p of piles) {
    const s = await arrive(tx, t, v, id, p.expiryDate, p.packs, p.loose);
    settled.packs += s.packs;
    settled.loose += s.loose;
  }
  return { id, settled };
}

/** Adds to a delivery and settles, also with a passed date: a corrected quantity was there before. `value` is left to setValue. */
export async function raise(tx: Tx, t: StockTarget, v: LockedVariant, deliveryId: string, by: bigint, expiryDate: string | null): Promise<{ settled: bigint }> {
  const d = await ownDelivery(tx, t, v, deliveryId);
  const size = parseQty(d.size) + by;
  if (size >= MAX_SIZE) throw new AppError('VALIDATION', 'That is more than the stock can hold. Enter a smaller amount.');
  await tx.update(delivery).set({ size: formatQty(size) }).where(eq(delivery.id, d.id));
  // Pieces of a product with packs stay loose where the line was bought in pieces.
  let inPieces = false;
  if (v.packSize !== null && d.purchaseId !== null) {
    const [line] = await tx
      .select({ inPieces: purchaseLine.inPieces })
      .from(purchaseLine)
      .where(and(eq(purchaseLine.shopId, t.shopId), eq(purchaseLine.purchaseId, d.purchaseId), eq(purchaseLine.lineNo, d.lineNo!)));
    inPieces = line!.inPieces;
  }
  const packs = v.packSize === null ? by : inPieces ? 0n : (by / v.packSize) * 1000n;
  const loose = v.packSize === null ? 0n : inPieces ? by : by % v.packSize;
  const s = await arrive(tx, t, v, d.id, expiryDate, packs, loose, true);
  return { settled: baseOf(v.packSize, s.packs, s.loose) };
}

type CountedThen = { packSize: string | null; unitName: string; pieceName: string | null; unitId: string | null; pieceUnitId: string | null };
type CountedNow = Pick<LockedVariant, 'packSize' | 'unitId' | 'pieceUnitId' | 'unit' | 'pieceUnit'>;

/** Whether a delivery is counted as the product is now: pack size and unit ids, names where it kept no ids. */
export function countedAsNow(d: CountedThen, v: CountedNow): boolean {
  const pack = d.packSize === null ? null : parseQty(d.packSize);
  const sameUnits =
    d.unitId === null
      ? d.unitName === v.unit.name && d.pieceName === (v.pieceUnit?.name ?? null)
      : d.unitId === v.unitId && d.pieceUnitId === (v.pieceUnit ? v.pieceUnitId : null);
  return pack === v.packSize && sameUnits;
}

/**
 * Refused when the product is counted another way than when this delivery came: quantities and the shortage would be
 * in different pieces. `d` is the delivery's pack size and units; names count only where it kept no ids, so that a renamed
 * unit is still the same one. `then` ends the refusal.
 */
export function refuseRecounted(
  d: CountedThen,
  v: LockedVariant,
  then = "so this quantity can't be changed. Set the product's unit and pack size back first. A price can still be corrected.",
): void {
  if (countedAsNow(d, v)) return;
  const pack = d.packSize === null ? null : parseQty(d.packSize);
  const counted = pack === null ? d.unitName : `${d.unitName} of ${formatQty(pack)} ${d.pieceName}`;
  throw new AppError('VALIDATION', `${v.label} came in counted by ${counted} and is counted differently now, ${then}`);
}

/**
 * Takes from a delivery: stock on hand first, then sales that had waited for it, newest first, which wait again. Refuses
 * to go below what is gone. `value` is left to setValue.
 */
export async function lower(tx: Tx, t: StockTarget, v: LockedVariant, deliveryId: string, by: bigint): Promise<{ waitingAgain: bigint }> {
  const d = await ownDelivery(tx, t, v, deliveryId);
  if (by > 0n) refuseRecounted(d, v);
  const piles = (await readBatches(tx, t, v)).filter((b) => b.deliveryId === d.id);
  const onHand = piles.reduce((n, b) => n + baseOf(v.packSize, b.packs, b.loose), 0n);
  const { rows } = await tx.execute(sql`
    select bill_id, line_no, in_pieces, expiry_date::text as expiry_date, sum(qty)::text as qty
    from delivery_use
    where shop_id = ${t.shopId}::uuid and delivery_id = ${d.id}::uuid and waited and movement_id is null and supplier_return_id is null
    group by bill_id, line_no, in_pieces, expiry_date
    order by expiry_date desc nulls first, in_pieces`);
  const waited = rows.map((r) => ({
    billId: r.bill_id as string | null,
    lineNo: r.line_no as number | null,
    inPieces: r.in_pieces as boolean,
    expiryDate: r.expiry_date as string | null,
    qty: signed(r.qty as string),
  }));
  const available = waited.reduce((n, w) => n + w.qty, onHand);
  const size = parseQty(d.size);
  if (by > available) {
    const gone = formatQty(size - available);
    throw new AppError('VALIDATION', `${gone} ${v.pieceUnit?.name ?? v.unit.name} already gone. Enter ${gone} or more.`, { gone });
  }
  await tx.update(delivery).set({ size: formatQty(size - by) }).where(eq(delivery.id, d.id));

  // Whole packs first, then pieces, the last date first.
  const fromStock = min(by, onHand);
  const after = [...piles].reverse().map((b) => ({ ...b }));
  if (v.packSize === null) take(v, after, fromStock, false);
  else {
    const whole = (fromStock / v.packSize) * 1000n;
    const unmet = take(v, after, whole, false);
    take(v, after, fromStock - ((whole - unmet) * v.packSize) / 1000n, true);
  }
  await applyBatches(tx, [...piles].reverse(), after);

  let rest = by - fromStock;
  if (rest === 0n) return { waitingAgain: 0n };
  // The age of a sale is that of its first wait.
  const ages = new Map((await waitingOf(tx, t, v)).map((w) => [`${w.billId} ${w.lineNo} ${w.inPieces}`, w.seq]));
  const age = (w: (typeof waited)[number]) => ages.get(`${w.billId} ${w.lineNo} ${w.inPieces}`) ?? 0n;
  waited.sort((a, b) => (age(a) > age(b) ? -1 : age(a) < age(b) ? 1 : 0));
  const short = await readShort(tx, t, v);
  const again: NewUse[] = [];
  let waitingAgain = 0n;
  let surplus = 0n;
  let surplusDate: string | null = null;
  for (const w of waited) {
    if (rest === 0n) break;
    if (w.qty <= 0n) continue;
    const q = min(w.qty, rest);
    // A shortage of packs counts whole packs: what the pack holds beyond the need goes back into stock.
    const whole = v.packSize !== null && !w.inPieces;
    const give = whole ? min(ceilDiv(q, v.packSize!) * v.packSize!, w.qty) : q;
    const owner = { variantId: v.id, billId: w.billId, lineNo: w.lineNo, inPieces: w.inPieces };
    again.push(
      { ...owner, place: 'delivery', deliveryId: d.id, expiryDate: w.expiryDate, qty: -give, waited: true },
      { ...owner, place: 'waiting', qty: give },
    );
    if (w.inPieces) short.loose += give;
    else short.packs += v.packSize === null ? give : (give / v.packSize) * 1000n;
    waitingAgain += give;
    surplus += give - q;
    surplusDate = w.expiryDate;
    rest -= q;
  }
  await writeUses(tx, t, again);
  await writeShort(tx, t, v, short);
  if (surplus > 0n) await arrive(tx, t, v, d.id, surplusDate, 0n, surplus);
  await settleFromStock(tx, t, v);
  return { waitingAgain };
}

/** The price of a delivery, known or corrected. `sold` is what was already sold from it and costs this from now on. */
export async function setValue(tx: Tx, t: StockTarget, deliveryId: string, value: bigint | null): Promise<{ sold: bigint }> {
  if ((value ?? 0n) >= MAX_VALUE) throw new AppError('VALIDATION', 'That is more than the stock can hold. Enter a smaller amount.');
  const updated = await tx
    .update(delivery)
    .set({ value: value === null ? null : formatMoney(value) })
    .where(and(eq(delivery.shopId, t.shopId), eq(delivery.branchId, t.branchId), eq(delivery.id, deliveryId)))
    .returning({ id: delivery.id });
  if (updated.length === 0) throw new AppError('NOT_FOUND');
  // Lines from before the update keep their stored cost.
  const [row] = await tx
    .select({ sold: sql<string>`coalesce(sum(${deliveryUse.qty}), 0)::text` })
    .from(deliveryUse)
    .innerJoin(billLine, and(eq(billLine.shopId, deliveryUse.shopId), eq(billLine.billId, deliveryUse.billId), eq(billLine.lineNo, deliveryUse.lineNo)))
    .where(and(eq(deliveryUse.shopId, t.shopId), eq(deliveryUse.deliveryId, deliveryId), eq(billLine.costSaved, false)));
  return { sold: signed(row!.sold) };
}

/** The day a purchase's goods came is its bill date, so it moves with a corrected one. */
export async function moveDay(tx: Tx, shopId: string, deliveryIds: string[], cameOn: string): Promise<void> {
  if (deliveryIds.length === 0) return;
  await tx.update(delivery).set({ cameOn }).where(and(eq(delivery.shopId, shopId), inArray(delivery.id, deliveryIds)));
}

/** A cost price typed by hand: deliveries with no price that no purchase made take it, in every branch. */
export async function priceUnknown(tx: Tx, shopId: string, variantId: string, costPrice: string): Promise<void> {
  // The price is of one pack or unit as the product is counted now.
  const piece = alias(unit, 'piece_unit');
  const [now] = await tx
    .select({ packSize: product.packSize, unitId: product.unitId, pieceUnitId: product.pieceUnitId, unit: unit.name, piece: piece.name })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .innerJoin(unit, and(eq(unit.shopId, product.shopId), eq(unit.id, product.unitId)))
    .leftJoin(piece, and(eq(piece.shopId, product.shopId), eq(piece.id, product.pieceUnitId)))
    .where(and(eq(variant.shopId, shopId), eq(variant.id, variantId)));
  if (!now) return;
  const v: CountedNow = {
    packSize: now.packSize === null ? null : parseQty(now.packSize),
    unitId: now.unitId!,
    pieceUnitId: now.pieceUnitId,
    unit: { name: now.unit, allowsDecimals: true },
    pieceUnit: now.piece === null ? null : { name: now.piece, allowsDecimals: true },
  };
  const unpriced = await tx
    .select()
    .from(delivery)
    .where(
      and(
        eq(delivery.shopId, shopId),
        eq(delivery.variantId, variantId),
        sql`${delivery.value} is null and ${delivery.kind} not in ('purchase', 'made') and not (${delivery.kind} = 'replacement' and ${delivery.purchaseId} is not null)`,
      ),
    );
  const ids = unpriced.filter((d) => countedAsNow(d, v)).map((d) => d.id);
  if (ids.length === 0) return;
  await tx
    .update(delivery)
    .set({ value: sql`round(${costPrice}::numeric * ${delivery.size} / coalesce(${delivery.packSize}, 1), 2)` })
    .where(and(eq(delivery.shopId, shopId), inArray(delivery.id, ids)));
}

// ─── Reading ───────────────────────────────────────────────────────────────

export type Use = {
  billId: string | null;
  lineNo: number | null;
  movementId: string | null;
  place: Place;
  deliveryId: string | null;
  expiryDate: string | null;
  waited: boolean;
  inPieces: boolean;
  qty: bigint; // net
  delivery: { seq: bigint; size: bigint; value: bigint | null; packSize: bigint | null } | null;
};

/** Where the goods of a bill (or one of its lines) or of movements are now: the net of their rows. */
export async function usesOf(tx: Tx, shopId: string, of: { billId: string; lineNo?: number } | { movementIds: string[] }): Promise<Use[]> {
  if ('movementIds' in of && of.movementIds.length === 0) return [];
  const whose: SQL =
    'billId' in of
      ? and(eq(deliveryUse.billId, of.billId), of.lineNo === undefined ? undefined : eq(deliveryUse.lineNo, of.lineNo))!
      : // One parameter however many there are: a year of losses is thousands.
        sql`${deliveryUse.movementId} = any(${sql.param(of.movementIds)}::uuid[])`;
  const u = deliveryUse;
  const rows = await tx
    .select({
      billId: u.billId,
      lineNo: u.lineNo,
      movementId: u.movementId,
      place: u.place,
      deliveryId: u.deliveryId,
      expiryDate: u.expiryDate,
      waited: u.waited,
      inPieces: u.inPieces,
      qty: sql<string>`sum(${u.qty})::text`,
      seq: delivery.seq,
      size: delivery.size,
      value: delivery.value,
      packSize: delivery.packSize,
    })
    .from(u)
    .leftJoin(delivery, and(eq(delivery.shopId, u.shopId), eq(delivery.id, u.deliveryId)))
    .where(and(eq(u.shopId, shopId), whose))
    .groupBy(u.billId, u.lineNo, u.movementId, u.place, u.deliveryId, u.expiryDate, u.waited, u.inPieces, delivery.id)
    .having(sql`sum(${u.qty}) <> 0`)
    .orderBy(asc(u.lineNo), asc(delivery.seq), asc(u.expiryDate), asc(u.waited));
  return rows.map(({ seq, size, value, packSize, ...r }) => ({
    ...r,
    place: r.place as Place,
    qty: signed(r.qty),
    delivery:
      seq === null
        ? null
        : { seq, size: parseQty(size!), value: value === null ? null : parseMoney(value), packSize: packSize === null ? null : parseQty(packSize) },
  }));
}

/** Uses of movements, by movement. */
export function byMovement(uses: Use[]): Map<string, Use[]> {
  const out = new Map<string, Use[]>();
  for (const u of uses) {
    const list = out.get(u.movementId!);
    if (list) list.push(u);
    else out.set(u.movementId!, [u]);
  }
  return out;
}

type Valued = { id: string; qty: string; inPieces: boolean; lossEach: string | null; packSize?: string | null };

// What `m` is worth, given where its goods are.
function valueOf(m: Valued, own: Use[]): bigint | null {
  // The pack as it was: from a delivery it took from, else the product's now.
  // ponytail: a loss in pieces that never met a delivery is valued with today's pack size; a column would keep it.
  const size = own.find((u) => u.delivery)?.delivery!.packSize ?? (m.packSize ? parseQty(m.packSize) : null);
  const per = perPack(size);
  const qty = parseQty(m.qty);
  // A delivery of size 0 is one whose purchase was cancelled after these goods came back: it has no price any more.
  const priced = own
    .filter((u) => u.delivery?.value != null && u.delivery.size > 0n)
    .map((u) => ({ qty: u.qty, size: u.delivery!.size, value: u.delivery!.value, final: true }));
  const rest = (m.inPieces ? qty : divideRound(qty * per, 1000n)) - priced.reduce((n, p) => n + p.qty, 0n);
  const each = { figure: m.lossEach === null ? null : parseMoney(m.lossEach), per };
  return costOf([...priced, { qty: rest, size: per, value: null, final: false }], each).cost;
}

/**
 * What losses are worth now: what their deliveries cost, and `lossEach` (of one pack or unit) for what has no price or no
 * delivery. Not for rows with lossSaved. null: unknown.
 */
export async function lossValues(tx: Tx, shopId: string, losses: Valued[]): Promise<Map<string, bigint | null>> {
  const uses = byMovement(await usesOf(tx, shopId, { movementIds: losses.map((m) => m.id) }));
  return new Map(losses.map((m) => [m.id, valueOf(m, uses.get(m.id) ?? [])]));
}

/**
 * To join as `left join ... on b.use_id = m.id`: what has been put back of each use of the shop. Asked once, not once a
 * use, as the latter reads a much-used thing's movements as often as it was used.
 */
export const putBacks = (shopId: string) =>
  sql`(select gives_back as use_id, sum(qty) as qty from stock_movement where shop_id = ${shopId}::uuid and type = 'used_back' group by gives_back) as b`;

/**
 * What uses and put-backs are worth now; of a put-back below zero. A put-back is the difference of what is left of its use
 * before and after it, each rounded once, so that a use and its put-backs add up to what stayed used. null: no known cost,
 * then its put-backs have none either.
 */
export async function usedValues(tx: Tx, shopId: string, moves: Valued[]): Promise<Map<string, bigint | null>> {
  if (moves.length === 0) return new Map();
  // Each use named, or whose put-back is, with all its put-backs: the use first, then in the order they were made.
  const { rows } = await tx.execute<Valued & { useId: string; type: string }>(sql`
    with asked as (
      select distinct variant_id, coalesce(gives_back, id) as use_id from stock_movement
      where shop_id = ${shopId}::uuid and id = any(${sql.param(moves.map((m) => m.id))}::uuid[])
    )
    select m.id, a.use_id as "useId", m.type, m.qty::text as qty, m.in_pieces as "inPieces", m.loss_each::text as "lossEach",
      p.pack_size::text as "packSize"
    from asked a
    join stock_movement m on m.shop_id = ${shopId}::uuid and m.variant_id = a.variant_id
      -- One equality, so that it can be hashed: with an "or", one much-used thing was read once for each of its uses.
      and coalesce(m.gives_back, m.id) = a.use_id
    join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    order by a.use_id, m.type <> 'used', m.created_at, m.id`);
  const uses = byMovement(await usesOf(tx, shopId, { movementIds: rows.map((r) => r.id) }));
  const all = new Map<string, bigint | null>();
  for (const [use, ...backs] of Map.groupBy(rows, (r) => r.useId).values()) {
    let left = parseQty(use!.qty);
    let gone = [...(uses.get(use!.id) ?? [])];
    let value = valueOf(use!, gone);
    all.set(use!.id, value);
    for (const back of backs) {
      // A put-back's own rows are negative.
      gone = gone.concat(uses.get(back.id) ?? []);
      left -= parseQty(back.qty);
      const after = value === null ? null : valueOf({ ...use!, qty: formatQty(left) }, gone);
      all.set(back.id, value === null || after === null ? null : after - value);
      value = after;
    }
  }
  return new Map(moves.map((m) => [m.id, all.get(m.id) ?? null]));
}
