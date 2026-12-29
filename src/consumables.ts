// Putting a use back, and counting what is for own use. Every function runs after lockForStock for its variant.
import { and, eq, sql } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import type { Tx } from './db/client.ts';
import { stock, stockMovement } from './db/schema.ts';
import { arrive, baseOf, comeIn, countedAsNow, refuseRecounted, writeUses } from './deliveries.ts';
import { divideRound, formatQty, parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { applyBatches, checkAmount, clearShortage, min, readBatches, recordNow, take, today, usedFrom, useStock, type LockedVariant, type StockTarget } from './stock.ts';

/** Packs (or units) and loose pieces, in thousandths. */
export type Amount = { packs: bigint; loose: bigint };

/** What the log says of a use of a product for own use. */
export const logUse = (tx: Tx, t: StockTarget, v: LockedVariant, qty: bigint, inPieces: boolean) =>
  logActivity(tx, { shopId: t.shopId, branchId: t.branchId, actor: t.actor.id, type: 'consumable', notes: `Used ${formatQty(qty)} ${inPieces ? v.pieceUnit!.name : v.unit.name} of ${v.label}.` });

// What a use still has out of each delivery and date: its own rows less those of its put-backs. Last delivery first.
// Quantities in base units; the rest is how the delivery was counted.
async function leftOf(tx: Tx, t: StockTarget, v: LockedVariant, useId: string) {
  const { rows } = await tx.execute<{ deliveryId: string; expiryDate: string | null; qty: string; packSize: string | null; unitName: string; pieceName: string | null; unitId: string | null; pieceUnitId: string | null }>(sql`
    select u.delivery_id as "deliveryId", u.expiry_date::text as "expiryDate", sum(u.qty)::text as qty, d.pack_size::text as "packSize",
      d.unit_name as "unitName", d.piece_name as "pieceName", d.unit_id as "unitId", d.piece_unit_id as "pieceUnitId"
    from delivery_use u join delivery d on d.shop_id = u.shop_id and d.id = u.delivery_id
    where u.shop_id = ${t.shopId}::uuid and u.movement_id in (
      select id from stock_movement where shop_id = ${t.shopId}::uuid and variant_id = ${v.id}::uuid and (id = ${useId}::uuid or gives_back = ${useId}::uuid))
    group by u.delivery_id, u.expiry_date, d.id
    having sum(u.qty) > 0
    order by d.seq desc, u.expiry_date desc nulls first`);
  return rows.map((r) => ({ ...r, qty: parseQty(r.qty) }));
}

/**
 * Puts a use back, wholly or in part, into the deliveries and dates it came from. `qty` is in what was used, packs or
 * pieces. The new movement has its own uses, negated, and the use's figure for what has no price.
 */
export async function putBack(tx: Tx, t: StockTarget, v: LockedVariant, o: { useId: string; qty: bigint; notes: string; byCount: boolean }): Promise<void> {
  const [use] = await tx
    .select({ inPieces: stockMovement.inPieces, lossEach: stockMovement.lossEach })
    .from(stockMovement)
    .where(and(eq(stockMovement.shopId, t.shopId), eq(stockMovement.branchId, t.branchId), eq(stockMovement.variantId, v.id), eq(stockMovement.id, o.useId), eq(stockMovement.type, 'used')));
  if (!use) throw new AppError('NOT_FOUND');
  if (!v.countsStock) throw new AppError('VALIDATION', "Stock isn't counted for this product.");
  const parts = await leftOf(tx, t, v, o.useId);
  if (parts.length === 0) throw new AppError('VALIDATION', 'All of this use has been put back.');
  for (const p of parts) refuseRecounted(p, v, "so it can't be put back. Set the product's unit and pack size back first.");
  checkAmount(v, o.qty, use.inPieces);

  const inPacks = v.packSize !== null && !use.inPieces;
  const left = parts.reduce((n, p) => n + p.qty, 0n);
  let rest = inPacks ? baseOf(v.packSize, o.qty, 0n) : o.qty;
  if (rest > left) {
    const most = formatQty(inPacks ? (left * 1000n) / v.packSize! : left);
    throw new AppError('VALIDATION', `Only ${most} ${use.inPieces ? v.pieceUnit!.name : v.unit.name} of this use can still be put back.`);
  }
  const movementId = await recordNow(tx, t, v, { type: 'used_back', qty: o.qty, inPieces: use.inPieces, givesBack: o.useId, lossEach: use.lossEach, byCount: o.byCount, notes: o.notes });
  for (const p of parts) {
    const qty = min(p.qty, rest);
    if (qty === 0n) break;
    rest -= qty;
    await writeUses(tx, t, [{ variantId: v.id, place: 'delivery', deliveryId: p.deliveryId, expiryDate: p.expiryDate, qty: -qty, inPieces: use.inPieces, movementId }]);
    const packs = inPacks ? (qty * 1000n) / v.packSize! : use.inPieces ? 0n : qty;
    await arrive(tx, t, v, p.deliveryId, p.expiryDate, packs, use.inPieces ? qty : 0n);
  }
}

// Puts back uses made since the count before, newest first: first packs into uses of packs and pieces into uses of pieces,
// then what is left into the other kind. A use of packs takes whole packs only. Answers what nothing could take.
// ponytail: reads each use since that count, up to twice; one query over all of them if a count ever gets slow.
async function putBackSinceCount(tx: Tx, t: StockTarget, v: LockedVariant, since: string | null, over: Amount): Promise<Amount> {
  const { rows } = await tx.execute<{ id: string; inPieces: boolean }>(sql`
    select id, in_pieces as "inPieces" from stock_movement
    where shop_id = ${t.shopId}::uuid and branch_id = ${t.branchId}::uuid and variant_id = ${v.id}::uuid and type = 'used'
      and created_at > coalesce(${since}::timestamptz, '-infinity')
    order by created_at desc, id desc`);
  const rest = { ...over };
  for (const other of [false, true]) {
    for (const use of rows) {
      if (rest.packs === 0n && rest.loose === 0n) return rest;
      const kind = use.inPieces !== other ? 'loose' : 'packs';
      if (rest[kind] === 0n) continue;
      const parts = await leftOf(tx, t, v, use.id);
      // A use from before the product was counted another way stays.
      if (!parts.every((p) => countedAsNow(p, v))) continue;
      let back = min(rest[kind], parts.reduce((n, p) => n + p.qty, 0n));
      if (!use.inPieces && v.packSize !== null) back -= back % v.packSize;
      if (back === 0n) continue;
      rest[kind] -= back;
      const qty = use.inPieces || v.packSize === null ? back : (back * 1000n) / v.packSize;
      await putBack(tx, t, v, { useId: use.id, qty, notes: '', byCount: true });
    }
  }
  return rest;
}

// What the count before brought in as found, as far as it is still in its own piles, goes out again, up to `short` base
// units: it was never there, so it is no use and no loss. Only a count of the same day does this. Answers how much went. The found delivery is the one the count's
// movement names in its uses; a stock-in by hand has none.
async function takeBackFound(tx: Tx, t: StockTarget, v: LockedVariant, since: string | null, short: bigint): Promise<bigint> {
  const { rows } = await tx.execute<{ deliveryId: string }>(sql`
    select u.delivery_id as "deliveryId" from stock_movement m
    join delivery_use u on u.shop_id = m.shop_id and u.movement_id = m.id
    join shop s on s.id = m.shop_id
    where m.shop_id = ${t.shopId}::uuid and m.branch_id = ${t.branchId}::uuid and m.variant_id = ${v.id}::uuid and m.type = 'count' and m.by_count
      and m.created_at > ${since}::timestamptz
      -- Only the same day in the shop's days, by the database's clock as the movement's time is: later, the find was real.
      and (m.created_at at time zone s.timezone)::date = (clock_timestamp() at time zone s.timezone)::date`);
  const found = new Set(rows.map((r) => r.deliveryId));
  const before = (await readBatches(tx, t, v)).filter((b) => found.has(b.deliveryId));
  const back = min(short, before.reduce((n, b) => n + baseOf(v.packSize, b.packs, b.loose), 0n));
  if (back === 0n) return 0n;

  // Whole packs first, then pieces, which opens packs as needed.
  const after = before.map((b) => ({ ...b }));
  const size = v.packSize;
  let inPieces = false;
  if (size === null) take(v, after, back, false);
  else {
    const whole = (back / size) * 1000n;
    const rest = back - baseOf(size, whole - take(v, after, whole, false), 0n);
    inPieces = rest > 0n;
    if (inPieces) take(v, after, rest, true);
  }
  await applyBatches(tx, before, after);
  const qty = size === null || inPieces ? back : (back * 1000n) / size;
  const movementId = await recordNow(tx, t, v, { type: 'out', qty, inPieces, byCount: true, notes: 'Found by mistake in the count before' });
  await writeUses(tx, t, usedFrom(v, before, after, inPieces).map((u) => ({ ...u, movementId })));
  return back;
}

// Loose pieces of one pile are held as a pack again where the count says there are more whole packs than are held as
// packs. No amount changes, so there is no movement.
async function holdAsPacks(tx: Tx, t: StockTarget, v: LockedVariant, packs: bigint): Promise<void> {
  const size = v.packSize;
  if (size === null) return;
  const before = await readBatches(tx, t, v);
  let want = packs - before.reduce((n, b) => n + b.packs, 0n);
  const after = before.map((b) => {
    if (want <= 0n) return b;
    const more = min((b.loose / size) * 1000n, want);
    want -= more;
    return { ...b, packs: b.packs + more, loose: b.loose - baseOf(size, more, 0n) };
  });
  await applyBatches(tx, before, after);
}

/**
 * One counted line. `seen` is what the list showed: when that is no longer there, nothing is written. Less than there is
 * first takes back what the count before found, and the rest is used up; more puts uses back and takes the rest in as
 * found. Packs and pieces are compared together, in pieces.
 */
export async function countStock(tx: Tx, t: StockTarget, v: LockedVariant, o: { seen: Amount; found: Amount }): Promise<'saved' | 'same' | 'changed'> {
  if (!v.countsStock) throw new AppError('VALIDATION', "Stock isn't counted for this product.");
  const batches = await readBatches(tx, t, v);
  const now = { packs: batches.reduce((n, b) => n + b.packs, 0n), loose: batches.reduce((n, b) => n + b.loose, 0n) };
  if (now.packs !== o.seen.packs || now.loose !== o.seen.loose) return 'changed';
  // After the line is known to stand: what was typed for another unit must not refuse the whole count.
  if (o.found.packs > 0n) checkAmount(v, o.found.packs, false);
  if (o.found.loose > 0n) checkAmount(v, o.found.loose, true);
  // Sales can wait for stock again (their purchase cancelled or lowered). What is found would go to them first.
  await clearShortage(tx, t, v, 'Corrected by a count');

  // Every counted line is noted, also one that agrees. The time is taken before this count writes, so that what it uses up
  // comes after it, and counting again can put that back.
  const here = and(eq(stock.shopId, t.shopId), eq(stock.branchId, t.branchId), eq(stock.variantId, v.id));
  const [last] = await tx.select({ at: sql<string | null>`${stock.countedAt}::text` }).from(stock).where(here);
  await tx.update(stock).set({ countedAt: sql`clock_timestamp()` }).where(here);

  const size = v.packSize;
  const more = baseOf(size, o.found.packs, o.found.loose) - baseOf(size, now.packs, now.loose);
  if (more > 0n) await takeIn(tx, t, v, last!.at, now, o.found, more);
  else if (more < 0n) await takeOff(tx, t, v, last!.at, o.found, -more);
  await holdAsPacks(tx, t, v, o.found.packs);
  return more === 0n ? 'same' : 'saved';
}

async function takeOff(tx: Tx, t: StockTarget, v: LockedVariant, since: string | null, found: Amount, short: bigint): Promise<void> {
  const rest = short - (await takeBackFound(tx, t, v, since, short));
  if (rest === 0n) return;
  // Whole packs gone are used as packs; anything else in pieces, which opens packs as needed.
  const size = v.packSize;
  const loose = (await readBatches(tx, t, v)).reduce((n, b) => n + b.loose, 0n);
  const inPieces = size !== null && (rest % size !== 0n || found.loose !== loose);
  const qty = size === null || inPieces ? rest : (rest * 1000n) / size;
  await useStock(tx, t, v, { qty, inPieces, personId: null, reason: '', notes: '', byCount: true });
}

async function takeIn(tx: Tx, t: StockTarget, v: LockedVariant, since: string | null, now: Amount, counted: Amount, more: bigint): Promise<void> {
  const size = v.packSize;

  // How much of what is over is whole packs more than before; the rest is pieces.
  const morePacks = counted.packs > now.packs ? baseOf(size, counted.packs - now.packs, 0n) : 0n;
  const packs = size === null ? more : min(morePacks, (more / size) * size);
  const rest = await putBackSinceCount(tx, t, v, since, { packs, loose: more - packs });
  const found = rest.packs + rest.loose;
  if (found === 0n) return;
  // Uses in pieces can leave part of a pack of what was to come in as packs: only whole packs do, the rest is pieces.
  const part = size === null ? 0n : rest.packs % size;
  const inPacks = size === null ? rest.packs : ((rest.packs - part) * 1000n) / size;
  const loose = rest.loose + part;
  const value = v.costPrice === null ? null : divideRound(v.costPrice * found, size ?? 1000n);
  const { id: deliveryId } = await comeIn(tx, t, v, { kind: 'in', size: found, value, cameOn: await today(tx, t.shopId) }, [{ expiryDate: null, packs: inPacks, loose }]);
  const movements = [];
  for (const [qty, inPieces] of [[inPacks, false], [loose, true]] as const) {
    if (qty > 0n) movements.push(await recordNow(tx, t, v, { type: 'count', qty, inPieces, byCount: true, notes: 'Found while counting' }));
  }
  // The movement names its delivery, so that the next count can take back what was found by mistake: two uses that add up
  // to nothing, so nothing has gone from it.
  const link = { variantId: v.id, place: 'delivery' as const, deliveryId, inPieces: false, movementId: movements[0]! };
  await writeUses(tx, t, [{ ...link, qty: found }, { ...link, qty: -found }]);
}
