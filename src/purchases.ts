// Purchases and goods made here: recording and reading them. Recording is two steps, so that paying at the door can lock
// drawers in between: preparePurchase checks and locks (request key and the branch before it, variants and stock, then
// the supplier), writePurchase takes the number, the last lock, and writes. Only deliveries.ts writes deliveries.
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch } from './bill-number.ts';
import { shopToday } from './cashbook.ts';
import { paise, searchPatterns } from './customers.ts';
import type { Tx } from './db/client.ts';
import { branch, delivery, product, purchase, purchaseChange, purchaseLine, unit, variant } from './db/schema.ts';
import { baseOf, comeIn, countedAsNow, lower, moveDay, raise, refuseRecounted, setValue } from './deliveries.ts';
import { ceilDiv, changeBatchExpiry, checkRange, lockForStock, movement, readBatches, writeMovements, type LockedVariant, type Movement, type StockTarget } from './stock.ts';
import { paymentsOf } from './supplier-payments.ts';
import { returnsOfPurchase, revalueReturns } from './supplier-returns.ts';
import { addSupplierEntry, lockSupplier, standingOfSupplier, standingsOf, type Standing, type Supplier } from './suppliers.ts';
import { kindsFor } from './shared/bill-schemas.ts';
import { divideRound, formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { hasPermission, type Access } from './shared/permissions.ts';
import { rightFor } from './own-use.ts';
import type { PurchaseBody, PurchaseCancelBody, PurchaseChangeBody, PurchaseSearchBody } from './shared/purchase-schemas.ts';
import { purchaseTotals } from './shared/purchases.ts';
import type { Actor } from './shared/staff-rules.ts';
import { financialYearStart, wholeUnits } from './shared/stock-rules.ts';

export type Who = { shopId: string; branchId: string; actor: Actor };

const PAGE = 50;
const MAX_MONEY = 999_999_999_999n; // numeric(12,2)
const refuse = (message: string) => new AppError('VALIDATION', message);
const money = (text: string) => formatMoney(parseMoney(text));
const labelOf = (name: string, options: string[]) => (options.length > 0 ? `${name} (${options.join(', ')})` : name);
/** A quantity from the database, which may carry more decimals than three. */
const amount = (text: string) => formatQty(parseQty(text));

// ─── Checking and pricing ──────────────────────────────────────────────────

/**
 * The variants of the lines, locked for stock. With `forCost` their products and then they are locked first, FOR NO KEY
 * UPDATE in id order, so that a cost price can be set: as a product edit locks them, and before any stock row, as bills do.
 * A product that is put away or whose stock isn't counted is refused by name, unless a saved purchase is being put right:
 * that takes them as they are.
 */
export async function lockForPurchase(tx: Tx, t: StockTarget, ids: string[], forCost: boolean, putRight = false): Promise<Map<string, LockedVariant>> {
  if (forCost) {
    const mine = and(eq(variant.shopId, t.shopId), inArray(variant.id, ids));
    const owners = await tx.select({ id: variant.productId }).from(variant).where(mine);
    if (owners.length > 0) {
      await tx
        .select({ id: product.id })
        .from(product)
        .where(and(eq(product.shopId, t.shopId), inArray(product.id, owners.map((o) => o.id))))
        .orderBy(asc(product.id))
        .for('no key update');
      await tx.select({ id: variant.id }).from(variant).where(mine).orderBy(asc(variant.id)).for('no key update');
    }
  }
  if (putRight) return lockForStock(tx, t, ids, { withArchived: true });
  const found = await lockForStock(tx, t, ids, { skipMissing: true });
  for (const id of ids) {
    const v = found.get(id);
    if (v && !v.countsStock) throw refuse(`Stock isn't counted for ${v.label}, so it can't be bought here.`);
    if (v) continue;
    const [gone] = await tx
      .select({ name: product.name, options: variant.optionValues, productGone: product.archivedAt })
      .from(variant)
      .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
      .where(and(eq(variant.shopId, t.shopId), eq(variant.id, id)));
    if (!gone) throw new AppError('NOT_FOUND');
    throw putAway(gone.name, gone.options, gone.productGone !== null);
  }
  return found;
}

// A size put away is not the product put away.
function putAway(name: string, options: string[], productToo: boolean): AppError {
  const size = !productToo && options.length > 0 ? ` (${options.join(', ')}) is a size that` : '';
  return refuse(`${name}${size} is put away, so it can't be bought here.`);
}

// The rules of Stock in (stock.ts).
// ponytail: the same checks as stock.ts's private checkAmount and checkDate; export those and use them here.
function checkLine(v: LockedVariant, qty: bigint, inPieces: boolean, expiryDate: string | null, today: string): void {
  checkQty(v, qty, inPieces);
  if (expiryDate === null) return;
  if (!v.tracksExpiry) throw refuse(`${v.label}: this product doesn't track expiry dates.`);
  if (expiryDate < today) throw refuse(`${v.label}: that date has passed. Enter today or a later date.`);
}

export function checkQty(v: LockedVariant, qty: bigint, inPieces: boolean): void {
  if (inPieces && (v.packSize === null || v.pieceUnit === null)) throw refuse(`${v.label}: this product isn't counted in pieces.`);
  const unit = inPieces ? v.pieceUnit! : v.packSize !== null ? { name: v.unit.name, allowsDecimals: false } : v.unit;
  if (!unit.allowsDecimals && !wholeUnits(qty)) throw refuse(`${v.label}: enter a whole number, such as 2. “${unit.name}” can't be split.`);
  checkRange(qty);
}

export type PriceLine = { price: string | null; qty: bigint; gstRate: string };
export type PriceTerms = { pricesWithGst: boolean; costWithGst: boolean; discount: string; charges: string; typedTotal: string | null };

/** What the lines cost and what is owed, refusing what can't be stored or doesn't agree with their bill. */
export function priceLines(lines: PriceLine[], o: PriceTerms, typedAnyway = false) {
  const input = lines.map((l) => ({ price: l.price === null ? null : parseMoney(l.price), qty: l.qty, gstRate: parseMoney(l.gstRate) }));
  const terms = {
    pricesWithGst: o.pricesWithGst,
    costWithGst: o.costWithGst,
    discount: parseMoney(o.discount),
    charges: parseMoney(o.charges),
    typedTotal: o.typedTotal === null ? null : parseMoney(o.typedTotal),
  };
  const out = purchaseTotals(input, terms);
  if (out.final && terms.discount > 0n) {
    const goods = purchaseTotals(input, { ...terms, discount: 0n }).lines.reduce((n, l) => n + l.net, 0n);
    if (terms.discount > goods) throw refuse("The discount can't be more than the goods.");
  }
  if (out.sum > MAX_MONEY || out.owed > MAX_MONEY) throw refuse('That is more money than one purchase can hold. Enter it as two.');
  if (!typedAnyway && out.final && terms.typedTotal !== null) {
    const off = terms.typedTotal - out.sum;
    if (off > 100n || off < -100n) {
      const [typed, sum] = [formatMoney(terms.typedTotal), formatMoney(out.sum)];
      throw new AppError('TOTAL_DIFFERS', `Their bill says ${typed}, but the lines add up to ${sum}. Save anyway?`, { typed, sum });
    }
  }
  return out;
}

// Another live purchase of this supplier with the bill number, in the financial year of the bill date.
export async function refuseSameBill(tx: Tx, who: Who, supplierId: string, billNo: string, billDate: string, self: string | null = null, kind: 'purchase' | 'assets' = 'purchase'): Promise<void> {
  const from = financialYearStart(billDate);
  const to = `${Number(from.slice(0, 4)) + 1}${from.slice(4)}`;
  const { rows } = await tx.execute<{ id: string; number: string; billDate: string; shown: string; branchId: string }>(sql`
    select id, number, bill_date::text as "billDate", to_char(bill_date, 'FMDD Mon YYYY') as shown, branch_id as "branchId" from purchase
    where shop_id = ${who.shopId}::uuid and supplier_id = ${supplierId}::uuid and state = 'live' and kind = ${kind}
      and bill_date >= ${from}::date and bill_date < ${to}::date and lower(btrim(bill_no)) = lower(${billNo}) and id is distinct from ${self}::uuid
    order by bill_date, number limit 1`);
  const other = rows[0];
  if (!other) return;
  throw new AppError('PURCHASE_SAME_BILL', `Bill ${billNo} of this supplier is already entered: ${other.number} of ${other.shown}. Save anyway?`, {
    purchaseId: other.id,
    number: other.number,
    billDate: other.billDate,
    opens: who.actor.branchIds.includes(other.branchId),
  });
}

const plusDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * The due date after a change. Left out, or sent back as it is, it follows the bill date and the days to pay, unless it was
 * set by hand: then it isn't what they give.
 */
export function followDueDate(sent: string | null | undefined, p: { dueDate: string | null; billDate: string }, billDate: string, fromDays: number | null, toDays: number | null): string | null {
  const auto = (day: string, days: number | null) => (days === null ? null : plusDays(day, days));
  if (sent !== undefined && sent !== p.dueDate) return sent;
  return p.dueDate === auto(p.billDate, fromDays) ? auto(billDate, toDays) : p.dueDate;
}

/** Everything checked and locked, nothing written. */
export async function preparePurchase(tx: Tx, who: Who, b: PurchaseBody) {
  const priceSent = b.discount != null || b.charges != null || b.typedTotal != null || b.lines.some((l) => l.price != null);
  if (priceSent && !hasPermission(who.actor, 'items.cost')) throw new AppError('FORBIDDEN');
  const t: StockTarget = { shopId: who.shopId, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name } };
  const numbering = await numberBranch(tx, who.shopId, who.branchId);
  // Read after that lock: the branch may have been archived while this waited for it.
  const [here] = await tx.select().from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  if (here!.archivedAt !== null) throw new AppError('BRANCH_NOT_ALLOWED');
  const today = await shopToday(tx, who.shopId);
  if (b.billDate > today) throw refuse(`The ${b.kind === 'made' ? 'day' : 'bill date'} can't be in the future.`);

  const forCost = b.lines.some((l) => l.price != null && parseMoney(l.price) > 0n);
  const variants = await lockForPurchase(tx, t, [...new Set(b.lines.map((l) => l.variantId))], forCost);
  const lines = b.lines.map((l, i) => {
    const v = variants.get(l.variantId)!;
    const line = {
      lineNo: i + 1,
      v,
      qty: parseQty(l.qty),
      inPieces: l.inPieces,
      price: l.price ?? null,
      gstRate: b.kind === 'made' ? '0.00' : (l.gstRate ?? formatMoney(v.gstRate)),
      expiryDate: l.expiryDate ?? null,
    };
    checkLine(v, line.qty, line.inPieces, line.expiryDate, today);
    return line;
  });
  // Without any price the switch says nothing, so the supplier's stays as it was.
  const noPrice = b.lines.every((l) => l.price == null);
  const terms: PriceTerms = {
    pricesWithGst: noPrice && b.kind === 'purchase' ? await lastPricesWithGst(tx, who.shopId, b.supplierId!) : b.pricesWithGst,
    costWithGst: !kindsFor(here!).includes('gst'),
    discount: b.discount ?? '0',
    charges: b.charges ?? '0',
    typedTotal: b.typedTotal ?? null,
  };
  const priced = priceLines(lines, terms, b.typedAnyway);

  let supplier: Supplier | null = null;
  if (b.kind === 'purchase') {
    supplier = await lockSupplier(tx, who.shopId, b.supplierId!);
    if (supplier.archivedAt !== null) throw refuse('This supplier is put away. Take them back first.');
    if (b.billNo !== '' && !b.sameBillAnyway) await refuseSameBill(tx, who, supplier.id, b.billNo, b.billDate);
  }
  const days = supplier?.daysToPay ?? null;
  const dueDate = supplier === null ? null : (b.dueDate ?? (days === null ? null : plusDays(b.billDate, days)));
  return { t, body: b, numbering, today, lines, terms, priced, supplier, dueDate };
}
export type Prepared = Awaited<ReturnType<typeof preparePurchase>>;

/**
 * The cost price of one pack or unit after a line of this delivery: its value per unit. Nothing when that is zero, or when
 * a purchase with a later bill date set the price. No delivery changes. The product's version goes up, as when the price is
 * typed, so that an open product form notices. The variant and its product are locked (lockForPurchase).
 */
export async function setCostPrice(
  tx: Tx,
  shopId: string,
  v: LockedVariant,
  from: { deliveryId: string; value: bigint; size: bigint; billDate: string },
): Promise<void> {
  const cost = divideRound(from.value * (v.packSize ?? 1000n), from.size);
  if (cost <= 0n || cost > MAX_MONEY) return;
  const [d] = await tx.select().from(delivery).where(and(eq(delivery.shopId, shopId), eq(delivery.id, from.deliveryId)));
  if (!countedAsNow(d!, v)) return;
  const { rows } = await tx.execute<{ billDate: string }>(sql`
    select p.bill_date::text as "billDate" from variant v
    join delivery d on d.shop_id = v.shop_id and d.id = v.cost_from
    join purchase p on p.shop_id = d.shop_id and p.id = d.purchase_id
    where v.shop_id = ${shopId}::uuid and v.id = ${v.id}::uuid`);
  if (rows[0] && rows[0].billDate > from.billDate) return;
  await tx
    .update(variant)
    .set({ costPrice: formatMoney(cost), costFrom: from.deliveryId })
    .where(and(eq(variant.shopId, shopId), eq(variant.id, v.id)));
  if (cost !== v.costPrice) {
    await tx
      .update(product)
      .set({ version: sql`${product.version} + 1` })
      .where(and(eq(product.shopId, shopId), eq(product.id, v.productId)));
  }
}

// The stock history names the document alone: no supplier and no price, as whoever sees stock reads it.
const documentName = (kind: string, number: string) => `${kind === 'made' ? 'Made here' : 'Purchase'} ${number}`;

// A purchase line's goods in the stock history: `by` in thousandths of the base, in (above zero) or out, counted in pieces
// or in packs or units.
function moved(t: StockTarget, v: LockedVariant, by: bigint, inPieces: boolean, notes: string): Movement {
  const base = by < 0n ? -by : by;
  const qty = inPieces || v.packSize === null ? base : (base * 1000n) / v.packSize;
  return movement(t, v, { type: by < 0n ? 'out' : 'in', qty, inPieces, notes });
}

/** Writes what preparePurchase checked. Answers the new purchase's id and number. */
export async function writePurchase(tx: Tx, who: Who, p: Prepared): Promise<{ id: string; number: string }> {
  const { t, body: b, lines, priced, supplier } = p;
  const number = await nextNumber(tx, p.numbering, 'purchase', p.today);
  const [made] = await tx
    .insert(purchase)
    .values({
      shopId: who.shopId,
      branchId: who.branchId,
      number,
      kind: b.kind,
      supplierId: supplier?.id ?? null,
      billNo: b.billNo,
      billState: b.billState ?? 'none',
      billDate: b.billDate,
      dueDate: p.dueDate,
      pricesWithGst: p.terms.pricesWithGst,
      costWithGst: p.terms.costWithGst,
      discount: p.terms.discount,
      charges: p.terms.charges,
      typedTotal: p.terms.typedTotal,
      note: b.note,
      actor: who.actor.id,
      actorName: who.actor.name,
    })
    .returning({ id: purchase.id });
  const id = made!.id;
  await tx.insert(purchaseLine).values(
    lines.map((l) => ({
      shopId: who.shopId,
      purchaseId: id,
      lineNo: l.lineNo,
      variantId: l.v.id,
      qty: formatQty(l.qty),
      inPieces: l.inPieces,
      price: l.price,
      gstRate: l.gstRate,
      expiryDate: l.expiryDate,
    })),
  );

  // Per variant, the last line with a price above zero.
  const costs = new Map<string, { v: LockedVariant; deliveryId: string; value: bigint; size: bigint; billDate: string }>();
  for (const [i, l] of lines.entries()) {
    const packs = l.inPieces ? 0n : l.qty;
    const loose = l.inPieces ? l.qty : 0n;
    const size = baseOf(l.v.packSize, packs, loose);
    const value = priced.lines[i]!.value;
    const came = { kind: b.kind, size, value, purchase: { id, lineNo: l.lineNo }, cameOn: b.billDate };
    const delivery = await comeIn(tx, t, l.v, came, [{ expiryDate: l.expiryDate, packs, loose }]);
    if (l.price !== null && parseMoney(l.price) > 0n) costs.set(l.v.id, { v: l.v, deliveryId: delivery.id, value: value!, size, billDate: b.billDate });
  }
  for (const { v, ...from } of costs.values()) await setCostPrice(tx, who.shopId, v, from);
  const said = documentName(b.kind, number);
  await writeMovements(tx, lines.map((l) => movement(t, l.v, { type: 'in', qty: l.qty, inPieces: l.inPieces, notes: said })));

  if (supplier && priced.owed > 0n) {
    const by = { id: who.actor.id, name: who.actor.name };
    await addSupplierEntry(tx, { shopId: who.shopId, supplierId: supplier.id, branchId: who.branchId, actor: by, onDate: p.today, kind: 'purchase', purchaseId: id, amount: priced.owed });
  }
  const notes = supplier ? `Recorded purchase ${number} from ${supplier.name}.` : `Recorded goods made here, ${number}.`;
  await logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'purchase', notes });
  return { id, number };
}

// ─── Putting a purchase right ──────────────────────────────────────────────
// The order of locks: request key, the purchase's row (the route), branch, the variants of old and new lines (their cost
// price), stock, the suppliers in id order. Payments share the purchase's row before the supplier, so they wait there.

export type PurchaseRow = typeof purchase.$inferSelect;
type SoldLines = { count: number; lines: { lineNo: number; name: string; qty: string; unitName: string }[] };
export type Effects = { updatedSales: SoldLines; waitingAgain: SoldLines };
type Change = { line?: number; field: string; old: unknown; new: unknown };
type Delivery = typeof delivery.$inferSelect;
type NewLine = {
  lineNo: number;
  v: LockedVariant;
  qty: bigint;
  inPieces: boolean;
  price: string | null;
  gstRate: string;
  expiryDate: string | null;
};

/** Whether one pack or unit of this delivery costs otherwise, to the paisa, with this value and size. */
export function costChanged(d: Delivery, value: bigint | null, size: bigint): boolean {
  const each = (worth: bigint | null, of: bigint) => (worth === null || of === 0n ? null : divideRound(worth * (d.packSize === null ? 1000n : parseQty(d.packSize)), of));
  return each(d.value === null ? null : parseMoney(d.value), parseQty(d.size)) !== each(value, size);
}

export const soldLine = (d: Delivery, name: string, qty: bigint): SoldLines['lines'][number] => ({
  lineNo: d.lineNo!,
  name,
  qty: formatQty(qty),
  unitName: d.pieceName !== null && d.packSize !== null ? d.pieceName : d.unitName,
});
const effects = (updated: SoldLines['lines'], waiting: SoldLines['lines']): Effects => ({
  updatedSales: { count: updated.length, lines: updated },
  waitingAgain: { count: waiting.length, lines: waiting },
});

// The stored lines, the deliveries they made and their variants, locked. A variant is as the product is counted now,
// except for a put away product, which has no unit any more: that is taken from the line's delivery.
export async function lockLines(tx: Tx, t: StockTarget, p: PurchaseRow, newIds: string[], forCost: (stored: (typeof purchaseLine.$inferSelect)[]) => boolean) {
  const all = await tx
    .select()
    .from(purchaseLine)
    .where(and(eq(purchaseLine.shopId, t.shopId), eq(purchaseLine.purchaseId, p.id)))
    .orderBy(asc(purchaseLine.lineNo));
  const stored = all.filter((l) => !l.removed);
  const ids = [...new Set([...stored.map((l) => l.variantId), ...newIds])];
  const variants = await lockForPurchase(tx, t, ids, forCost(stored), true);
  for (const id of ids) if (!variants.has(id)) throw new AppError('NOT_FOUND');
  const made = await tx
    .select()
    .from(delivery)
    .where(and(eq(delivery.shopId, t.shopId), eq(delivery.purchaseId, p.id), inArray(delivery.kind, ['purchase', 'made'])));
  const deliveries = new Map(made.map((d) => [d.lineNo!, d]));
  const asCounted = async (d: Delivery): Promise<LockedVariant> => {
    const v = variants.get(d.variantId)!;
    if (v.unitId !== '') return v;
    const names = [d.unitName, ...(d.pieceName === null ? [] : [d.pieceName])];
    const units = await tx.select().from(unit).where(and(eq(unit.shopId, t.shopId), inArray(unit.name, names)));
    const like = (name: string) => ({ name, allowsDecimals: units.find((u) => u.name === name)?.allowsDecimals ?? true });
    const ids = { unitId: d.unitId ?? '', pieceUnitId: d.pieceUnitId };
    return { ...v, ...ids, packSize: d.packSize === null ? null : parseQty(d.packSize), unit: like(d.unitName), pieceUnit: d.pieceName === null ? null : like(d.pieceName) };
  };
  const lines = new Map<number, LockedVariant>();
  for (const l of stored) lines.set(l.lineNo, await asCounted(deliveries.get(l.lineNo)!));
  return { all, stored, variants, deliveries, lines };
}

// A quantity of a saved line changes only while the product is still counted as it was then.
function refuseQtyChange(d: Delivery, v: LockedVariant): void {
  if (!v.countsStock) throw refuse(`Stock isn't counted for ${v.label} any more, so this quantity can't be changed. The price can still be corrected.`);
  refuseRecounted(d, v);
}

/** Goods only go into stock where they can be reached again: not into what is put away or no longer counted. */
export async function refuseUnreachable(tx: Tx, shopId: string, v: LockedVariant, then: string): Promise<void> {
  if (!v.countsStock) throw refuse(`Stock isn't counted for ${v.label} any more, ${then}`);
  const [its] = await tx
    .select({ gone: variant.archivedAt, productGone: product.archivedAt })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .where(and(eq(variant.shopId, shopId), eq(variant.id, v.id)));
  if (its!.gone !== null || its!.productGone !== null) throw refuse(`${v.label} is put away, ${then}`);
}

// lower(), with the refusal in the words of the line.
async function takeBack(
  tx: Tx,
  t: StockTarget,
  v: LockedVariant,
  d: Delivery,
  inPieces: boolean,
  by: bigint,
  why: (gone: string, name: string, min: string) => string,
): Promise<bigint> {
  try {
    return (await lower(tx, t, v, d.id, by)).waitingAgain;
  } catch (error) {
    if (!(error instanceof AppError) || typeof error.details?.gone !== 'string') throw error;
    const gone = parseQty(error.details.gone);
    const packs = v.packSize !== null && !inPieces;
    const min = packs ? ceilDiv(gone, v.packSize!) * 1000n : gone;
    const base = v.packSize === null ? v.unit.name : v.pieceUnit!.name;
    throw refuse(why(`${formatQty(gone)} ${base}`, v.label, `${formatQty(min)}${packs ? ` ${v.unit.name}` : ''}`));
  }
}

// Live payments picked for this purchase, and returns of its goods.
async function paidOrReturned(tx: Tx, shopId: string, id: string): Promise<{ paid: boolean; returned: boolean; arrived: boolean }> {
  const { rows } = await tx.execute<{ paid: boolean; returned: boolean; arrived: boolean }>(sql`
    select exists (select 1 from supplier_payment_pick k join supplier_payment p on p.shop_id = k.shop_id and p.id = k.payment_id
        where k.shop_id = ${shopId}::uuid and k.purchase_id = ${id}::uuid and p.undone_at is null) as paid,
      exists (select 1 from supplier_return where shop_id = ${shopId}::uuid and purchase_id = ${id}::uuid and undone_at is null) as returned,
      exists (select 1 from supplier_return r join supplier_return_line rl on rl.shop_id = r.shop_id and rl.return_id = r.id
        where r.shop_id = ${shopId}::uuid and r.purchase_id = ${id}::uuid and r.undone_at is null and rl.arrived > 0) as arrived`);
  return rows[0]!;
}

// One entry per supplier with what its entries for this purchase are short of or over what is owed now. A supplier the
// purchase was moved away from ends at zero. The suppliers are locked by the caller.
export async function settleDebt(tx: Tx, who: Who, id: string, supplierId: string, owed: bigint, onDate: string): Promise<void> {
  const { rows } = await tx.execute<{ supplierId: string; sum: string }>(sql`
    select supplier_id as "supplierId", sum(amount)::text as sum from supplier_entry
    where shop_id = ${who.shopId}::uuid and purchase_id = ${id}::uuid and kind = 'purchase' group by supplier_id`);
  const has = new Map(rows.map((r) => [r.supplierId, paise(r.sum)]));
  const by = { id: who.actor.id, name: who.actor.name };
  for (const s of new Set([...has.keys(), supplierId])) {
    const amount = (s === supplierId ? owed : 0n) - (has.get(s) ?? 0n);
    if (amount !== 0n) await addSupplierEntry(tx, { shopId: who.shopId, supplierId: s, branchId: who.branchId, actor: by, onDate, kind: 'purchase', purchaseId: id, amount });
  }
}

/**
 * The cost price of a variant whose price came from this purchase, taken again from the latest priced purchase or goods
 * made here of the whole shop, by bill date and then age. None left: it keeps its value, and counts as typed.
 */
async function retakeCostPrice(tx: Tx, shopId: string, v: LockedVariant): Promise<void> {
  // ponytail: reads every priced delivery of the variant; filter in SQL if one gets thousands.
  const { rows } = await tx.execute<{ id: string; value: string; size: string; packSize: string | null; unitName: string; pieceName: string | null; unitId: string | null; pieceUnitId: string | null }>(sql`
    select d.id, d.value::text as value, d.size::text as size, d.pack_size::text as "packSize", d.unit_name as "unitName", d.piece_name as "pieceName",
      d.unit_id as "unitId", d.piece_unit_id as "pieceUnitId" from delivery d
    join purchase p on p.shop_id = d.shop_id and p.id = d.purchase_id and p.state = 'live'
    join purchase_line l on l.shop_id = d.shop_id and l.purchase_id = d.purchase_id and l.line_no = d.line_no and not l.removed and l.price > 0
    where d.shop_id = ${shopId}::uuid and d.variant_id = ${v.id}::uuid and d.kind in ('purchase', 'made') and d.size > 0 and d.value > 0
    order by p.bill_date desc, d.seq desc`);
  const latest = rows.find((d) => countedAsNow(d, v));
  const cost = latest ? divideRound(parseMoney(latest.value) * (v.packSize ?? 1000n), parseQty(latest.size)) : 0n;
  const found = cost > 0n && cost <= MAX_MONEY;
  await tx
    .update(variant)
    .set(found ? { costPrice: formatMoney(cost), costFrom: latest!.id } : { costFrom: null })
    .where(and(eq(variant.shopId, shopId), eq(variant.id, v.id)));
  if (found && cost !== v.costPrice) {
    await tx.update(product).set({ version: sql`${product.version} + 1` }).where(and(eq(product.shopId, shopId), eq(product.id, v.productId)));
  }
}

type GotPrice = { v: LockedVariant; deliveryId: string; value: bigint; size: bigint; billDate: string; onlyIfFromPurchase: boolean };

// After a change or a cancel. `mine` are this purchase's deliveries; `priced` the lines that got a price, or a new bill date.
async function costPricesAfter(tx: Tx, shopId: string, variants: Map<string, LockedVariant>, mine: Set<string>, priced: GotPrice[]): Promise<void> {
  for (const v of variants.values()) {
    // A put away product has no unit to compare by.
    if (v.unitId === '') continue;
    const [row] = await tx.select({ costFrom: variant.costFrom }).from(variant).where(and(eq(variant.shopId, shopId), eq(variant.id, v.id)));
    if (row!.costFrom !== null && mine.has(row!.costFrom)) {
      await retakeCostPrice(tx, shopId, v);
      continue;
    }
    const last = priced.filter((x) => x.v.id === v.id && !(x.onlyIfFromPurchase && row!.costFrom === null)).at(-1);
    if (last) await setCostPrice(tx, shopId, last.v, last);
  }
}

// The branch acted in, key shared before stock as for a new purchase, and not archived.
export async function lockBranch(tx: Tx, who: Who) {
  const numbering = await numberBranch(tx, who.shopId, who.branchId);
  const [here] = await tx.select().from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  if (here!.archivedAt !== null) throw new AppError('BRANCH_NOT_ALLOWED');
  return numbering;
}

export async function writeHistory(tx: Tx, who: Who, p: PurchaseRow, what: Change[], notes: string): Promise<void> {
  await tx.insert(purchaseChange).values({ shopId: who.shopId, purchaseId: p.id, actor: who.actor.id, actorName: who.actor.name, what });
  await logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'purchase', notes });
}

/**
 * Saves the whole form over a purchase: stock, cost, debt and history follow. `p` is the purchase's row, locked. A form
 * that changes nothing writes nothing. Without items.cost the form has no prices, what is stored stays, and nothing is
 * changed once a price is there.
 */
export async function changePurchase(tx: Tx, who: Who, p: PurchaseRow, b: PurchaseChangeBody): Promise<Effects> {
  if (b.version !== p.version) throw new AppError('PURCHASE_CHANGED');
  if (b.kind !== p.kind) throw refuse("A purchase can't be turned into goods made here, or back.");
  const canPrice = hasPermission(who.actor, 'items.cost');
  const moneySent = b.discount != null || b.charges != null || b.typedTotal != null || b.lines.some((l) => l.price != null);
  if (moneySent && !canPrice) throw new AppError('FORBIDDEN');
  const t: StockTarget = { shopId: who.shopId, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name } };
  await lockBranch(tx, who);
  const today = await shopToday(tx, who.shopId);
  if (b.billDate > today) throw refuse(`The ${p.kind === 'made' ? 'day' : 'bill date'} can't be in the future.`);

  const sent = b.lines.map((l) => ({ ...l, variantId: l.variantId.toLowerCase() }));
  const above0 = (price: string | null | undefined) => price != null && parseMoney(price) > 0n;
  const { all, stored, variants, deliveries, lines } = await lockLines(
    tx,
    t,
    p,
    sent.map((l) => l.variantId),
    (old) => old.some((l) => above0(l.price)) || sent.some((l) => above0(l.price)),
  );
  if (!canPrice && stored.some((l) => l.price !== null)) {
    throw new AppError('FORBIDDEN', 'Prices are entered on this purchase, so only someone who sees prices can change it.');
  }

  // ─── The lines, as they will be
  const history: Change[] = [];
  const note = (field: string, old: unknown, now: unknown, line?: number) => {
    if (old !== now) history.push({ ...(line !== undefined && { line }), field, old, new: now });
  };
  const byNo = new Map(stored.map((l) => [l.lineNo, l]));
  const kept: (NewLine & { d: Delivery; old: (typeof stored)[number]; by: bigint })[] = [];
  const added: NewLine[] = [];
  let lineNo = all.at(-1)?.lineNo ?? 0;
  for (const l of sent) {
    const qty = parseQty(l.qty);
    const expiryDate = l.expiryDate ?? null;
    if (l.lineNo === undefined) {
      const v = variants.get(l.variantId)!;
      const [its] = await tx
        .select({ options: variant.optionValues, gone: variant.archivedAt, productGone: product.archivedAt })
        .from(variant)
        .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
        .where(and(eq(variant.shopId, who.shopId), eq(variant.id, v.id)));
      if (its!.gone !== null || its!.productGone !== null) throw putAway(v.productName, its!.options, its!.productGone !== null);
      if (!v.countsStock) throw refuse(`Stock isn't counted for ${v.label}, so it can't be bought here.`);
      checkLine(v, qty, l.inPieces, expiryDate, today);
      const usual = p.kind === 'made' ? '0.00' : formatMoney(v.gstRate);
      const gstRate = p.kind === 'made' ? '0.00' : (l.gstRate ?? usual);
      if (!canPrice && parseMoney(gstRate) !== parseMoney(usual)) throw new AppError('FORBIDDEN');
      const line = { lineNo: ++lineNo, v, qty, inPieces: l.inPieces, price: l.price ?? null, gstRate, expiryDate };
      added.push(line);
      note('line', null, v.label, line.lineNo);
      note('qty', null, formatQty(qty), line.lineNo);
      note('price', null, line.price === null ? null : money(line.price), line.lineNo);
      note('expiryDate', null, expiryDate, line.lineNo);
      continue;
    }
    const old = byNo.get(l.lineNo);
    if (!old) throw refuse('A line in the form is no longer part of this purchase. Reload and try again.');
    byNo.delete(l.lineNo);
    if (old.variantId !== l.variantId) throw refuse("A line's product can't be changed. Remove the line and add a new line.");
    const v = lines.get(old.lineNo)!;
    const d = deliveries.get(old.lineNo)!;
    const price = canPrice ? (l.price ?? null) : old.price;
    const gstRate = p.kind === 'made' ? '0.00' : (l.gstRate ?? old.gstRate);
    if (!canPrice && parseMoney(gstRate) !== parseMoney(old.gstRate)) throw new AppError('FORBIDDEN');
    let by = 0n;
    if (qty !== parseQty(old.qty) || l.inPieces !== old.inPieces) {
      refuseQtyChange(d, v);
      checkQty(v, qty, l.inPieces);
      by = baseOf(v.packSize, l.inPieces ? 0n : qty, l.inPieces ? qty : 0n) - parseQty(d.size);
      if (by > 0n) await refuseUnreachable(tx, who.shopId, v, "so its quantity can't be raised. The price can still be corrected.");
    }
    if (expiryDate !== old.expiryDate && expiryDate !== null) {
      if (!v.tracksExpiry) throw refuse(`${v.label}: this product doesn't track expiry dates.`);
      // A date that was right when the goods came may be put in now.
      if (expiryDate < today && expiryDate < b.billDate) throw refuse(`${v.label}: that date is before the purchase. Enter a later date.`);
    }
    kept.push({ lineNo: old.lineNo, v, qty, inPieces: l.inPieces, price, gstRate, expiryDate, d, old, by });
    note('qty', amount(old.qty), formatQty(qty), old.lineNo);
    note('inPieces', old.inPieces, l.inPieces, old.lineNo);
    note('price', old.price === null ? null : money(old.price), price === null ? null : money(price), old.lineNo);
    note('gstRate', money(old.gstRate), money(gstRate), old.lineNo);
    note('expiryDate', old.expiryDate, expiryDate, old.lineNo);
  }
  const removed = [...byNo.values()].map((old) => ({ old, v: lines.get(old.lineNo)!, d: deliveries.get(old.lineNo)! }));
  for (const r of removed) {
    refuseQtyChange(r.d, r.v);
    note('line', r.v.label, null, r.old.lineNo);
  }

  // ─── What is owed
  const terms: PriceTerms = {
    pricesWithGst: canPrice ? b.pricesWithGst : p.pricesWithGst,
    costWithGst: p.costWithGst,
    discount: canPrice ? (b.discount ?? '0') : p.discount,
    charges: canPrice ? (b.charges ?? '0') : p.charges,
    typedTotal: canPrice ? (b.typedTotal ?? null) : p.typedTotal,
  };
  const next = [...kept, ...added].sort((x, y) => x.lineNo - y.lineNo);
  // Their total, sent again as it was, still counts while the lines add up to what they did.
  const before = priceLines(
    stored.map((l) => ({ price: l.price, qty: parseQty(l.qty), gstRate: l.gstRate })),
    { pricesWithGst: p.pricesWithGst, costWithGst: p.costWithGst, discount: p.discount, charges: p.charges, typedTotal: p.typedTotal },
    true,
  );
  const totalBefore = new Map(stored.map((l, i) => [l.lineNo, before.lines[i]!.value === null ? null : before.lines[i]!.total]));
  const same = terms.typedTotal !== null && p.typedTotal !== null && parseMoney(terms.typedTotal) === parseMoney(p.typedTotal);
  const priced = priceLines(next, terms, b.typedAnyway || (same && priceLines(next, terms, true).sum === before.sum));
  const valueOf = new Map(next.map((l, i) => [l.lineNo, priced.lines[i]!.value]));

  // ─── Supplier and bill
  const supplierId = p.kind === 'made' ? null : b.supplierId!.toLowerCase();
  let dueDate: string | null = null;
  if (supplierId !== null) {
    const locked = new Map<string, Supplier>();
    for (const id of [...new Set([p.supplierId!, supplierId])].sort()) locked.set(id, await lockSupplier(tx, who.shopId, id));
    const [from, to] = [locked.get(p.supplierId!)!, locked.get(supplierId)!];
    if (from.id !== to.id) {
      if (!canPrice) throw new AppError('FORBIDDEN');
      const used = await paidOrReturned(tx, who.shopId, p.id);
      if (used.paid) throw refuse("A payment was made for this bill, so its supplier can't be changed. Undo that payment first.");
      if (used.returned) throw refuse("Goods of this purchase were returned, so its supplier can't be changed.");
      if (to.archivedAt !== null) throw refuse('This supplier is put away. Take them back first.');
      note('supplier', from.name, to.name);
    }
    const another =
      from.id !== to.id || b.billNo.toLowerCase() !== p.billNo.toLowerCase() || financialYearStart(b.billDate) !== financialYearStart(p.billDate);
    if (another && b.billNo !== '' && !b.sameBillAnyway) await refuseSameBill(tx, who, to.id, b.billNo, b.billDate, p.id);
    dueDate = followDueDate(b.dueDate, p, b.billDate, from.daysToPay, to.daysToPay);
  }

  const header = {
    supplierId,
    billNo: b.billNo,
    billState: b.billState ?? 'none',
    billDate: b.billDate,
    dueDate,
    pricesWithGst: terms.pricesWithGst,
    discount: money(terms.discount),
    charges: money(terms.charges),
    typedTotal: terms.typedTotal === null ? null : money(terms.typedTotal),
    note: b.note,
  };
  for (const field of ['billNo', 'billState', 'billDate', 'dueDate', 'pricesWithGst', 'note'] as const) note(field, p[field], header[field]);
  note('discount', money(p.discount), header.discount);
  note('charges', money(p.charges), header.charges);
  note('typedTotal', p.typedTotal === null ? null : money(p.typedTotal), header.typedTotal);
  if (history.length === 0) return effects([], []);

  // ─── Writing: the lines first, raise() reads them
  await tx
    .update(purchase)
    .set({ ...header, version: p.version + 1 })
    .where(and(eq(purchase.shopId, who.shopId), eq(purchase.id, p.id)));
  const onLine = (n: number) => and(eq(purchaseLine.shopId, who.shopId), eq(purchaseLine.purchaseId, p.id), eq(purchaseLine.lineNo, n));
  const columns = (l: NewLine) => ({ qty: formatQty(l.qty), inPieces: l.inPieces, price: l.price, gstRate: l.gstRate, expiryDate: l.expiryDate });
  for (const l of kept) await tx.update(purchaseLine).set(columns(l)).where(onLine(l.lineNo));
  for (const r of removed) await tx.update(purchaseLine).set({ removed: true }).where(onLine(r.old.lineNo));
  if (added.length > 0) {
    await tx.insert(purchaseLine).values(added.map((l) => ({ shopId: who.shopId, purchaseId: p.id, lineNo: l.lineNo, variantId: l.v.id, ...columns(l) })));
  }

  // The pile that still has the old date moves; one given another date on the Stock page stays.
  for (const l of kept) {
    if (l.expiryDate === l.old.expiryDate || !l.v.tracksExpiry) continue;
    for (const pile of await readBatches(tx, t, l.v)) {
      if (pile.deliveryId === l.d.id && pile.expiryDate === l.old.expiryDate) await changeBatchExpiry(tx, t, l.v, pile.id, pile.version, l.expiryDate, true);
    }
  }
  const said = `${documentName(p.kind, p.number)} changed`;
  await writeMovements(tx, [
    ...removed.map((r) => moved(t, r.v, -parseQty(r.d.size), r.old.inPieces, said)),
    // Pieces on either side: the difference need not be whole packs.
    ...kept.filter((l) => l.by !== 0n).map((l) => moved(t, l.v, l.by, l.inPieces || l.old.inPieces, said)),
    ...added.map((l) => movement(t, l.v, { type: 'in', qty: l.qty, inPieces: l.inPieces, notes: said })),
  ]);
  // Less first, so that what waits again can be settled by what is added.
  const waiting: SoldLines['lines'] = [];
  const less = async (d: Delivery, v: LockedVariant, inPieces: boolean, by: bigint, why: Parameters<typeof takeBack>[6]) => {
    const again = await takeBack(tx, t, v, d, inPieces, by, why);
    if (again > 0n) waiting.push(soldLine(d, v.label, again));
  };
  for (const r of removed) await less(r.d, r.v, r.old.inPieces, parseQty(r.d.size), (gone, name) => `${name}: ${gone} already gone, so the line can't be removed.`);
  for (const l of kept) if (l.by < 0n) await less(l.d, l.v, l.inPieces, -l.by, (gone, name, min) => `${name}: ${gone} already gone. Enter ${min} or more.`);
  for (const l of kept) if (l.by > 0n) await raise(tx, t, l.v, l.d.id, l.by, l.expiryDate);

  const gotPrice: GotPrice[] = [];
  const mine = new Set([...deliveries.values()].map((d) => d.id));
  for (const l of added) {
    const packs = l.inPieces ? 0n : l.qty;
    const loose = l.inPieces ? l.qty : 0n;
    const size = baseOf(l.v.packSize, packs, loose);
    const value = valueOf.get(l.lineNo)!;
    const came = { kind: p.kind as 'purchase' | 'made', size, value, purchase: { id: p.id, lineNo: l.lineNo }, cameOn: b.billDate };
    const { id } = await comeIn(tx, t, l.v, came, [{ expiryDate: l.expiryDate, packs, loose }]);
    mine.add(id);
    if (above0(l.price)) gotPrice.push({ v: l.v, deliveryId: id, value: value!, size, billDate: b.billDate, onlyIfFromPurchase: false });
  }

  if (b.billDate !== p.billDate) await moveDay(tx, who.shopId, [...deliveries.values()].map((d) => d.id), b.billDate);

  // Values last: what is sold from each delivery is then as it stays.
  const updated: SoldLines['lines'] = [];
  // `d` is as it was before this change; `size` is what it is now.
  const revalue = async (d: Delivery, v: LockedVariant, value: bigint | null, size: bigint) => {
    if ((d.value === null ? null : parseMoney(d.value)) === value) return;
    const { sold } = await setValue(tx, t, d.id, value);
    if (sold > 0n && costChanged(d, value, size)) updated.push(soldLine(d, v.label, sold));
  };
  for (const r of removed) await revalue(r.d, r.v, 0n, 0n);
  for (const l of kept) {
    const value = valueOf.get(l.lineNo)!;
    await revalue(l.d, l.v, value, parseQty(l.d.size) + l.by);
    const first = !above0(l.old.price);
    if (above0(l.price) && (first || b.billDate !== p.billDate)) {
      gotPrice.push({ v: l.v, deliveryId: l.d.id, value: value!, size: parseQty(l.d.size) + l.by, billDate: b.billDate, onlyIfFromPurchase: !first });
    }
  }
  const sizeChanged = new Set(kept.filter((l) => l.by !== 0n).map((l) => l.lineNo));
  const totals = next.map((l, i) => {
    const total = priced.lines[i]!.value === null ? null : priced.lines[i]!.total;
    return { lineNo: l.lineNo, name: l.v.label, total, same: total === totalBefore.get(l.lineNo) && !sizeChanged.has(l.lineNo) };
  });
  await revalueReturns(tx, who, p, totals, updated);
  await costPricesAfter(tx, who.shopId, variants, mine, gotPrice);
  if (supplierId !== null) await settleDebt(tx, who, p.id, supplierId, priced.owed, today);
  await writeHistory(tx, who, p, history, `Changed purchase ${p.number}.`);
  return effects(updated, waiting);
}

/** Takes a purchase's stock and debt back. Payments and the cash book stay. `p` is the purchase's row, locked. */
export async function cancelPurchase(tx: Tx, who: Who, p: PurchaseRow, b: Omit<PurchaseCancelBody, 'requestKey'>): Promise<Effects> {
  if (b.version !== p.version) throw new AppError('PURCHASE_CHANGED');
  const t: StockTarget = { shopId: who.shopId, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name } };
  await lockBranch(tx, who);
  const { stored, variants, deliveries, lines } = await lockLines(tx, t, p, [], (old) => old.some((l) => l.price !== null));
  const { returned, arrived } = await paidOrReturned(tx, who.shopId, p.id);
  if (returned) {
    const why = arrived ? " and a replacement arrived, so it can't be cancelled." : ", so it can't be cancelled. Undo the return first.";
    throw refuse(`Goods of this purchase were returned to the supplier${why}`);
  }
  if (p.supplierId !== null) await lockSupplier(tx, who.shopId, p.supplierId);

  const waiting: SoldLines['lines'] = [];
  const gone: Movement[] = [];
  const said = `${documentName(p.kind, p.number)} cancelled`;
  for (const l of stored) {
    const d = deliveries.get(l.lineNo)!;
    const v = lines.get(l.lineNo)!;
    const size = parseQty(d.size);
    if (size === 0n) continue;
    refuseQtyChange(d, v);
    const again = await takeBack(tx, t, v, d, l.inPieces, size, (gone, name) => `${name}: ${gone} already gone, so this purchase can't be cancelled.`);
    if (again > 0n) waiting.push(soldLine(d, v.label, again));
    gone.push(moved(t, v, -size, l.inPieces, said));
  }
  await writeMovements(tx, gone);
  for (const l of stored) await setValue(tx, t, deliveries.get(l.lineNo)!.id, 0n);
  await tx
    .update(purchase)
    .set({ state: 'cancelled', reason: b.reason, version: p.version + 1 })
    .where(and(eq(purchase.shopId, who.shopId), eq(purchase.id, p.id)));
  await costPricesAfter(tx, who.shopId, variants, new Set([...deliveries.values()].map((d) => d.id)), []);
  if (p.supplierId !== null) await settleDebt(tx, who, p.id, p.supplierId, 0n, await shopToday(tx, who.shopId));
  await writeHistory(tx, who, p, [{ field: 'cancelled', old: null, new: b.reason }], `Cancelled purchase ${p.number}.`);
  return effects([], waiting);
}

// ─── Reading ───────────────────────────────────────────────────────────────

// The flags of purchase `p`.
const unpriced = sql`exists (select 1 from purchase_line l where l.shop_id = p.shop_id and l.purchase_id = p.id and l.price is null and not l.removed)`;
const toCome = sql`exists (select 1 from supplier_return r join supplier_return_line rl on rl.shop_id = r.shop_id and rl.return_id = r.id
  where r.shop_id = p.shop_id and r.purchase_id = p.id and r.settle = 'replacement' and r.undone_at is null and rl.qty > rl.arrived + rl.given_up)`;
const headerColumns = sql`p.id, p.number, p.kind, p.supplier_id as "supplierId", coalesce(s.name, '') as "supplierName", p.bill_no as "billNo",
  p.bill_state as "billState", p.bill_date::text as "billDate", p.state = 'cancelled' as cancelled, ${unpriced} as "pricesMissing",
  p.kind <> 'made' and p.bill_state = 'later' as "billMissing", ${toCome} as "stillToCome"`;
const joined = sql`purchase p left join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id`;

type Header = {
  id: string;
  number: string;
  kind: 'purchase' | 'made' | 'assets';
  supplierId: string | null;
  supplierName: string;
  billNo: string;
  billState: 'has' | 'later' | 'none';
  billDate: string;
  cancelled: boolean;
  pricesMissing: boolean;
  billMissing: boolean;
  stillToCome: boolean;
};

const moneyOf = (s: Standing) => ({ owed: formatMoney(s.amount), left: formatMoney(s.left), dueDate: s.dueDate, state: s.state });

/** The purchase, which must be of one of these branches. */
export async function purchaseDetailOf(tx: Tx, shopId: string, id: string, actor: Actor, paidNow?: string) {
  const showCost = hasPermission(actor, 'items.cost');
  const { rows } = await tx.execute<
    Header & {
      branchId: string; branchName: string; pricesWithGst: boolean; costWithGst: boolean; discount: string; charges: string; typedTotal: string | null;
      note: string; reason: string; actorName: string; at: string; version: number;
    }
  >(sql`
    select ${headerColumns}, p.branch_id as "branchId", br.name as "branchName", p.prices_with_gst as "pricesWithGst", p.cost_with_gst as "costWithGst",
      p.discount::text as discount, p.charges::text as charges, p.typed_total::text as "typedTotal", p.note, p.reason, p.actor_name as "actorName",
      to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, p.version
    from ${joined} join branch br on br.shop_id = p.shop_id and br.id = p.branch_id
    where p.shop_id = ${shopId}::uuid and p.id = ${id}::uuid`);
  const { discount, charges, typedTotal, ...head } = rows[0]!;

  // Removed lines are left out. Each line made one delivery, of its own kind: a replacement is another.
  const found = await tx.execute<{
    lineNo: number; variantId: string; productId: string; productName: string; optionValues: string[]; qty: string; inPieces: boolean; price: string | null;
    gstRate: string; expiryDate: string | null; packSize: string | null; unitName: string; pieceName: string | null; size: string; value: string | null;
    onHand: string; settled: string; replaced: string; toCome: string;
  }>(sql`
    select l.line_no as "lineNo", l.variant_id as "variantId", v.product_id as "productId", pr.name as "productName", v.option_values as "optionValues",
      l.qty::text as qty, l.in_pieces as "inPieces", l.price::text as price, l.gst_rate::text as "gstRate", l.expiry_date::text as "expiryDate",
      d.pack_size::text as "packSize", d.unit_name as "unitName", d.piece_name as "pieceName", d.size::text as size, d.value::text as value,
      (select coalesce(sum(round(b.qty * coalesce(d.pack_size, 1), 3) + b.loose_qty), 0)::text from stock_batch b
        where b.shop_id = d.shop_id and b.delivery_id = d.id) as "onHand",
      (select coalesce(sum(u.qty), 0)::text from delivery_use u
        where u.shop_id = d.shop_id and u.delivery_id = d.id and u.waited and u.movement_id is null and u.supplier_return_id is null) as settled,
      (select coalesce(sum(round(b.qty * coalesce(r.pack_size, 1), 3) + b.loose_qty), 0)::text from delivery r
        join stock_batch b on b.shop_id = r.shop_id and b.delivery_id = r.id
        where r.shop_id = l.shop_id and r.purchase_id = l.purchase_id and r.line_no = l.line_no and r.kind = 'replacement') as replaced,
      (select coalesce(sum(rl.qty - rl.arrived - rl.given_up), 0)::text from supplier_return r
        join supplier_return_line rl on rl.shop_id = r.shop_id and rl.return_id = r.id
        where r.shop_id = l.shop_id and r.purchase_id = l.purchase_id and rl.line_no = l.line_no and r.settle = 'replacement' and r.undone_at is null) as "toCome"
    from purchase_line l
    join delivery d on d.shop_id = l.shop_id and d.purchase_id = l.purchase_id and d.line_no = l.line_no and d.kind in ('purchase', 'made')
    join variant v on v.shop_id = l.shop_id and v.id = l.variant_id
    join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id
    where l.shop_id = ${shopId}::uuid and l.purchase_id = ${id}::uuid and not l.removed
    order by l.line_no`);

  // Assets bought have their own lines; their names and numbers are for who sees the register.
  const bought = head.kind === 'assets' ? await assetLinesOf(tx, shopId, id) : [];
  const seesAssets = hasPermission(actor, 'assets.view');
  const totals = purchaseTotals(
    head.kind === 'assets'
      ? bought.map((l) => ({ price: parseMoney(l.price), qty: BigInt(l.howMany) * 1000n, gstRate: parseMoney(l.gstRate) }))
      : found.rows.map((l) => ({ price: l.price === null ? null : parseMoney(l.price), qty: parseQty(l.qty), gstRate: parseMoney(l.gstRate) })),
    {
      pricesWithGst: head.pricesWithGst,
      costWithGst: head.costWithGst,
      discount: parseMoney(discount),
      charges: parseMoney(charges),
      typedTotal: typedTotal === null ? null : parseMoney(typedTotal),
    },
  );
  const lines = found.rows.map((l, i) => {
    const t = totals.lines[i]!;
    const size = parseQty(l.size);
    const onHand = parseQty(l.onHand);
    const settled = parseQty(l.settled);
    return {
      lineNo: l.lineNo,
      variantId: l.variantId,
      productId: l.productId,
      name: labelOf(l.productName, l.optionValues),
      qty: amount(l.qty),
      inPieces: l.inPieces,
      unitName: l.inPieces ? l.pieceName! : l.unitName,
      pieceName: l.pieceName,
      packSize: l.packSize === null ? null : amount(l.packSize),
      gstRate: money(l.gstRate),
      expiryDate: l.expiryDate,
      onHand: formatQty(onHand),
      gone: formatQty(size - onHand - settled),
      settled: formatQty(settled),
      ...(parseQty(l.replaced) > 0n && { replacementOnHand: amount(l.replaced) }),
      ...(parseQty(l.toCome) > 0n && { toCome: amount(l.toCome) }),
      ...(showCost && {
        price: l.price === null ? null : money(l.price),
        net: formatMoney(t.net),
        gst: formatMoney(t.gst),
        total: formatMoney(t.total),
        value: l.value === null ? null : money(l.value),
      }),
    };
  });

  const photos = await tx.execute<{ no: number; version: number }>(
    sql`select no, version from purchase_photo where shop_id = ${shopId}::uuid and purchase_id = ${id}::uuid order by no`,
  );
  // Without items.cost only the fields that can't hold an amount are shown.
  const SAFE = ['qty', 'inPieces', 'expiryDate', 'billNo', 'billState', 'billDate', 'note', 'supplier', 'gstRate', 'line', 'cancelled'];
  const changes = await tx.execute<{ at: string; actorName: string; what: { line?: number; field: string; old?: unknown; new?: unknown }[] }>(sql`
    select to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, actor_name as "actorName", what from purchase_change
    where shop_id = ${shopId}::uuid and purchase_id = ${id}::uuid order by purchase_change.at, id`);
  // Removed lines too: the history names them.
  const named = await tx.execute<{ lineNo: number; productName: string; optionValues: string[] }>(sql`
    select l.line_no as "lineNo", pr.name as "productName", v.option_values as "optionValues" from purchase_line l
    join variant v on v.shop_id = l.shop_id and v.id = l.variant_id
    join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id
    where l.shop_id = ${shopId}::uuid and l.purchase_id = ${id}::uuid`);
  const lineNames = new Map(named.rows.map((l) => [l.lineNo, labelOf(l.productName, l.optionValues)]));
  for (const l of bought) lineNames.set(l.lineNo, seesAssets ? l.name : 'Assets');
  const seesOwed = hasPermission(actor, 'suppliers.financial');
  // A due date is money's matter; the other fields that can hold an amount are the price right's.
  const shown = (field: string) => (field === 'dueDate' ? seesOwed : showCost || SAFE.includes(field));

  // What is owed: the supplier's bill of this purchase. A cancelled one with nothing owed has none.
  const bill =
    head.supplierId !== null && hasPermission(actor, 'suppliers.financial')
      ? (await standingOfSupplier(tx, shopId, head.supplierId)).bills.find((x) => x.purchaseId === head.id)
      : undefined;
  return {
    ...head,
    // Tells no amount: whether anyone without items.cost can still change it.
    somePriced: bought.length > 0 || found.rows.some((l) => l.price !== null),
    ...(showCost && {
      amounts: {
        discount: money(discount),
        charges: money(charges),
        typedTotal: typedTotal === null ? null : money(typedTotal),
        net: formatMoney(totals.lines.reduce((n, l) => n + l.net, 0n)),
        gst: formatMoney(totals.lines.reduce((n, l) => n + l.gst, 0n)),
        sum: formatMoney(totals.sum),
        rounding: formatSignedMoney(totals.rounding),
        total: formatMoney(totals.owed),
        final: totals.final,
      },
    }),
    ...(bill && { money: moneyOf(bill) }),
    lines,
    ...(head.kind === 'assets' && {
      assetLines: bought.map((l, i) => {
        const t = totals.lines[i]!;
        return {
          lineNo: l.lineNo,
          name: seesAssets ? l.name : 'Assets',
          howMany: l.howMany,
          gstRate: money(l.gstRate),
          assets: seesAssets ? l.assets : [],
          ...(showCost && { price: money(l.price), net: formatMoney(t.net), gst: formatMoney(t.gst), total: formatMoney(t.total) }),
        };
      }),
    }),
    photos: photos.rows.map((x) => ({ no: x.no, version: String(x.version) })),
    payments: hasPermission(actor, 'suppliers.financial')
      ? await paymentsOf(tx, shopId, actor, { purchaseId: id })
      : paidNow === undefined
        ? []
        : await paymentsOf(tx, shopId, actor, { paymentId: paidNow }),
    returns: await returnsOfPurchase(tx, shopId, id, showCost),
    // An entry with nothing left to show is left out.
    history: changes.rows.flatMap((c) => {
      const what = c.what.filter((w) => shown(w.field)).map((w) => (w.line === undefined ? w : { ...w, name: lineNames.get(w.line)! }));
      return what.length > 0 ? [{ ...c, what }] : [];
    }),
  };
}

// What one row is worth: what it owes, or for goods made here what they cost.
const rowTotal = sql`case when p.kind <> 'made'
  then coalesce((select sum(e.amount) from supplier_entry e where e.shop_id = p.shop_id and e.purchase_id = p.id and e.kind = 'purchase'), 0)
  else coalesce((select sum(d.value) from delivery d where d.shop_id = p.shop_id and d.purchase_id = p.id and d.kind = 'made'), 0) end`;

/** The lines of assets bought, each with the assets still there of it. */
export async function assetLinesOf(tx: Tx, shopId: string, purchaseId: string) {
  const { rows } = await tx.execute<{ lineNo: number; name: string; howMany: number; price: string; gstRate: string; assets: { id: string; no: number }[] }>(sql`
    select l.line_no as "lineNo", l.name, l.how_many as "howMany", l.price::text as price, l.gst_rate::text as "gstRate",
      coalesce((select json_agg(json_build_object('id', a.id, 'no', a.no) order by a.no) from asset a
        where a.shop_id = l.shop_id and a.purchase_id = l.purchase_id and a.line_no = l.line_no), '[]') as assets
    from purchase_asset l where l.shop_id = ${shopId}::uuid and l.purchase_id = ${purchaseId}::uuid order by l.line_no`);
  return rows;
}

// What cancelled purchases were worth before: their entries and costs are zero now, their lines stay.
async function totalsBefore(tx: Tx, shopId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const [p] = await tx.select().from(purchase).where(and(eq(purchase.shopId, shopId), eq(purchase.id, id)));
    const lines =
      p!.kind === 'assets'
        ? (await assetLinesOf(tx, shopId, id)).map((l) => ({ price: l.price, qty: String(l.howMany), gstRate: l.gstRate }))
        : await tx
            .select({ price: purchaseLine.price, qty: purchaseLine.qty, gstRate: purchaseLine.gstRate })
            .from(purchaseLine)
            .where(and(eq(purchaseLine.shopId, shopId), eq(purchaseLine.purchaseId, id), eq(purchaseLine.removed, false)));
    out.set(id, formatMoney(priceLines(lines.map((l) => ({ ...l, qty: parseQty(l.qty) })), p!, true).owed));
  }
  return out;
}

export async function searchPurchases(tx: Tx, who: Who, q: PurchaseSearchBody) {
  const showCost = hasPermission(who.actor, 'items.cost');
  const showMoney = hasPermission(who.actor, 'suppliers.financial');
  // ponytail: reads every supplier entry of the shop; keep settled balances apart if a list gets slow.
  const bills = new Map<string, Standing>();
  if (showMoney) for (const s of (await standingsOf(tx, who.shopId)).values()) for (const b of s.bills) bills.set(b.purchaseId, b);

  const here = sql`p.shop_id = ${who.shopId}::uuid and p.branch_id = ${who.branchId}::uuid`;
  const conds: SQL[] = [here];
  if (q.from) conds.push(sql`p.bill_date >= ${q.from}::date`);
  if (q.to) conds.push(sql`p.bill_date <= ${q.to}::date`);
  if (q.supplierId) conds.push(sql`p.supplier_id = ${q.supplierId}::uuid`);
  if (q.show === 'goods') conds.push(sql`p.kind <> 'assets'`);
  else if (q.show === 'assets') conds.push(sql`p.kind = 'assets'`);
  if (q.search) {
    const { text } = searchPatterns(q.search);
    const byAsset = hasPermission(who.actor, 'assets.view')
      ? sql` or p.id in (select purchase_id from purchase_asset where shop_id = ${who.shopId}::uuid and name ilike ${text})`
      : sql``;
    conds.push(sql`(p.number ilike ${text} or p.bill_no ilike ${text} or s.name ilike ${text} or p.id in (
      select l.purchase_id from purchase_line l
      join variant v on v.shop_id = l.shop_id and v.id = l.variant_id
      join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id
      where l.shop_id = ${who.shopId}::uuid and not l.removed and pr.name ilike ${text})${byAsset})`);
  }
  if (q.state === 'cancelled') conds.push(sql`p.state = 'cancelled'`);
  else if (q.state) {
    conds.push(sql`p.state = 'live'`);
    if (q.state === 'prices_missing') conds.push(unpriced);
    else if (q.state === 'bill_missing') conds.push(sql`p.kind <> 'made' and p.bill_state = 'later'`);
    else if (q.state === 'still_to_come') conds.push(toCome);
    else {
      const ids = [...bills.values()].filter((b) => b.purchaseId !== 'opening' && (q.state === 'overdue' ? b.state === 'overdue' : b.state !== 'paid'));
      conds.push(sql`p.id in (select value::uuid from json_array_elements_text(${JSON.stringify(ids.map((b) => b.purchaseId))}::json))`);
    }
  }
  const where = sql.join(conds, sql` and `);

  let after = sql``;
  if (q.before) {
    const { rows } = await tx.execute(sql`select 1 from purchase p where ${here} and p.id = ${q.before}::uuid`);
    if (rows.length === 0) throw refuse('That page is out of date. Search again.');
    after = sql` and (p.bill_date, length(p.number), p.number) <
      (select bill_date, length(number), number from purchase where shop_id = ${who.shopId}::uuid and id = ${q.before}::uuid)`;
  }
  const { rows } = await tx.execute<Header & { total: string }>(sql`
    select ${headerColumns}, (${rowTotal})::text as total from ${joined} where ${where}${after}
    order by p.bill_date desc, length(p.number) desc, p.number desc limit ${PAGE + 1}`);
  const before = showCost ? await totalsBefore(tx, who.shopId, rows.slice(0, PAGE).filter((r) => r.cancelled).map((r) => r.id)) : new Map<string, string>();
  const items = rows.slice(0, PAGE).map(({ total, ...r }) => {
    const bill = bills.get(r.id);
    return { ...r, ...(showCost && { total: before.get(r.id) ?? formatMoney(paise(total)) }), ...(bill && { money: moneyOf(bill) }) };
  });
  const out = { rows: items, more: rows.length > PAGE };
  if (!showCost) return out;
  const sum = await tx.execute<{ total: string }>(sql`
    select coalesce(sum(${rowTotal}), 0)::text as total from ${joined} where ${where} and p.state = 'live'`);
  return { ...out, total: formatMoney(paise(sum.rows[0]!.total)) };
}

/** Live purchases of the branch with a price missing, for the menu. */
export async function unpricedCount(tx: Tx, shopId: string, branchId: string): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from purchase p
    where p.shop_id = ${shopId}::uuid and p.branch_id = ${branchId}::uuid and p.state = 'live' and ${unpriced}`);
  return rows[0]!.n;
}

/** The products bought from a supplier that can be bought again, newest first, each with the last price typed. */
export async function boughtFrom(tx: Tx, shopId: string, supplierId: string, who: Access) {
  const withPrice = hasPermission(who, 'items.cost');
  // Goods for sale as before; what is for own use only to someone who may see it.
  const theirs = hasPermission(who, rightFor(true, 'view')) ? sql`` : sql` and not pr.own_use`;
  const { rows } = await tx.execute<{
    variantId: string; productId: string; productName: string; optionValues: string[]; inPieces: boolean; unitName: string; on: string; price: string | null;
  }>(sql`
    select "variantId", "productId", "productName", "optionValues", "inPieces", "unitName", "on", price from (
      select distinct on (l.variant_id) l.variant_id as "variantId", v.product_id as "productId", pr.name as "productName",
        v.option_values as "optionValues", l.in_pieces as "inPieces", case when l.in_pieces then pu.name else u.name end as "unitName",
        p.bill_date::text as "on", l.price::text as price, p.created_at, l.line_no
      from purchase p
      join purchase_line l on l.shop_id = p.shop_id and l.purchase_id = p.id and not l.removed
      join variant v on v.shop_id = l.shop_id and v.id = l.variant_id and v.archived_at is null
      join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id and pr.archived_at is null and pr.counts_stock${theirs}
      join unit u on u.shop_id = pr.shop_id and u.id = pr.unit_id
      left join unit pu on pu.shop_id = pr.shop_id and pu.id = pr.piece_unit_id
      where p.shop_id = ${shopId}::uuid and p.supplier_id = ${supplierId}::uuid and p.state = 'live'
      order by l.variant_id, (l.price is null), p.bill_date desc, p.created_at desc, l.line_no desc
    ) x order by "on" desc, created_at desc, line_no desc limit ${PAGE}`);
  return rows.map(({ productName, optionValues, price, ...r }) => ({
    ...r,
    name: optionValues.length > 0 ? `${productName} (${optionValues.join(', ')})` : productName,
    ...(withPrice && { price: price === null ? null : money(price) }),
  }));
}

/** The supplier's last "prices with GST" switch: of a purchase that had a price. */
export async function lastPricesWithGst(tx: Tx, shopId: string, supplierId: string): Promise<boolean> {
  const [last] = await tx
    .select({ pricesWithGst: purchase.pricesWithGst })
    .from(purchase)
    .where(
      and(
        eq(purchase.shopId, shopId),
        eq(purchase.supplierId, supplierId),
        eq(purchase.state, 'live'),
        sql`exists (select 1 from purchase_line l where l.shop_id = ${purchase.shopId} and l.purchase_id = ${purchase.id} and l.price is not null and not l.removed)`,
      ),
    )
    .orderBy(sql`${purchase.createdAt} desc`)
    .limit(1);
  return last?.pricesWithGst ?? false;
}

/** What came in of a product into a branch, newest first. */
export async function deliveriesOf(tx: Tx, shopId: string, branchId: string, productId: string, actor: Actor, before?: string) {
  let after = sql``;
  if (before !== undefined) {
    const { rows } = await tx.execute(sql`select 1 from delivery where shop_id = ${shopId}::uuid and branch_id = ${branchId}::uuid and id = ${before}::uuid`);
    if (rows.length === 0) throw refuse('That page is out of date. Reload the product and try again.');
    after = sql` and d.seq < (select seq from delivery where shop_id = ${shopId}::uuid and id = ${before}::uuid)`;
  }
  const { rows } = await tx.execute<{
    id: string; day: string; kind: 'purchase' | 'made' | 'in' | 'opening' | 'before' | 'back' | 'replacement'; variantId: string; productName: string;
    optionValues: string[]; supplierName: string; purchaseId: string | null; number: string; qty: string; left: string; unitName: string;
    pieceName: string | null; packSize: string | null; value: string | null; expiryDates: string[];
  }>(sql`
    select d.id, (case when d.kind in ('purchase', 'made') then coalesce(p.bill_date, d.came_on) else d.came_on end)::text as day, d.kind, d.variant_id as "variantId", pr.name as "productName", v.option_values as "optionValues",
      coalesce(s.name, '') as "supplierName", d.purchase_id as "purchaseId", coalesce(p.number, '') as number, d.size::text as qty,
      (select coalesce(sum(round(b.qty * coalesce(d.pack_size, 1), 3) + b.loose_qty), 0)::text from stock_batch b
        where b.shop_id = d.shop_id and b.delivery_id = d.id) as left,
      d.unit_name as "unitName", d.piece_name as "pieceName", d.pack_size::text as "packSize", d.value::text as value,
      array(select b.expiry_date::text from stock_batch b
        where b.shop_id = d.shop_id and b.delivery_id = d.id and b.expiry_date is not null order by b.expiry_date) as "expiryDates"
    from delivery d
    join variant v on v.shop_id = d.shop_id and v.id = d.variant_id and v.archived_at is null
    join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id
    left join purchase p on p.shop_id = d.shop_id and p.id = d.purchase_id
    left join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    where d.shop_id = ${shopId}::uuid and d.branch_id = ${branchId}::uuid and v.product_id = ${productId}::uuid and d.size > 0${after}
    order by d.seq desc limit ${PAGE + 1}`);
  const showCost = hasPermission(actor, 'items.cost');
  const showSupplier = hasPermission(actor, 'suppliers.view');
  return {
    items: rows.slice(0, PAGE).map(({ productName, optionValues, supplierName, value, qty, left, packSize, ...r }) => ({
      ...r,
      name: optionValues.length > 0 ? `${productName} (${optionValues.join(', ')})` : productName,
      ...(showSupplier && { supplierName }),
      qty: amount(qty),
      left: amount(left),
      packSize: packSize === null ? null : amount(packSize),
      ...(showCost && {
        cost: value === null ? null : formatMoney(divideRound(parseMoney(value) * (packSize === null ? 1000n : parseQty(packSize)), parseQty(qty))),
      }),
    })),
    more: rows.length > PAGE,
  };
}
