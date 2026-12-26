// Goods going back to a supplier: for less to pay, money back or a replacement. The goods move through stock.ts and
// deliveries.ts. Locks: request key and the purchase's row (the route), then as a change of that purchase: branch,
// variants and stock, the supplier, the drawer, the number last. purchases.ts and this file import each other: only
// functions, so the cycle is harmless.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { nextNumber } from './bill-number.ts';
import { lockDrawers, shopToday, utc } from './cashbook.ts';
import { paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { cashLine, delivery, supplierReturn, supplierReturnLine } from './db/schema.ts';
import { baseOf, comeIn, refuseRecounted, setValue } from './deliveries.ts';
import { linesBack, linesOut, partsOf } from './expenses.ts';
import { checkQty, costChanged, lockBranch, lockLines, priceLines, refuseUnreachable, soldLine, type Effects, type PurchaseRow, type Who } from './purchases.ts';
import { movement, returnStock, unreturnStock, writeMovements, type LockedVariant, type StockTarget } from './stock.ts';
import { addSupplierEntry, lockSupplier } from './suppliers.ts';
import { divideRound, formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { ExpensePaymentBody, ExpenseWay } from './shared/expense-schemas.ts';
import { hasPermission } from './shared/permissions.ts';
import type { ReturnArrivedBody, ReturnGivenUpBody, ReturnSettle, ReturnUndoBody, SupplierReturnBody } from './shared/purchase-schemas.ts';
import { returnValue } from './shared/purchases.ts';
import type { Actor } from './shared/staff-rules.ts';

const refuse = (message: string) => new AppError('VALIDATION', message);
const UNDONE = 'This return was already undone. Reload the page to see it.';
const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
const stockTarget = (who: Who): StockTarget => ({ shopId: who.shopId, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name } });
const log = (tx: Tx, who: Who, notes: string) => logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'purchase', notes });
/** A base quantity in what a return line counts: pieces, or packs or units. */
const counted = (base: bigint, inPieces: boolean, packSize: bigint | null) => (inPieces || packSize === null ? base : (base * 1000n) / packSize);

type Line = { lineNo: number; deliveryId: string; qty: bigint; inPieces: boolean; value: bigint | null; arrived: bigint; givenUp: bigint };
export type Return = typeof supplierReturn.$inferSelect & { lines: Line[] };

/** Returns of one purchase, or one return, with their lines, oldest first. */
async function readReturns(tx: Tx, shopId: string, of: { purchaseId: string } | { id: string }): Promise<Return[]> {
  const rows = await tx
    .select()
    .from(supplierReturn)
    .where(and(eq(supplierReturn.shopId, shopId), 'id' in of ? eq(supplierReturn.id, of.id) : eq(supplierReturn.purchaseId, of.purchaseId)))
    .orderBy(asc(supplierReturn.createdAt), asc(supplierReturn.number));
  if (rows.length === 0) return [];
  const lines = await tx
    .select()
    .from(supplierReturnLine)
    .where(and(eq(supplierReturnLine.shopId, shopId), inArray(supplierReturnLine.returnId, rows.map((r) => r.id))))
    .orderBy(asc(supplierReturnLine.lineNo));
  return rows.map((r) => ({
    ...r,
    lines: lines
      .filter((l) => l.returnId === r.id)
      .map((l) => ({
        lineNo: l.lineNo,
        deliveryId: l.deliveryId,
        qty: parseQty(l.qty),
        inPieces: l.inPieces,
        value: l.value === null ? null : parseMoney(l.value),
        arrived: parseQty(l.arrived),
        givenUp: parseQty(l.givenUp),
      })),
  }));
}

export async function returnOf(tx: Tx, shopId: string, id: string): Promise<Return> {
  const [r] = await readReturns(tx, shopId, { id });
  if (!r) throw new AppError('NOT_FOUND');
  return r;
}

// What came off the debt, or was due as money back: of a replacement, only what will not come.
function creditOf(settle: string, valueOff: bigint, lines: Line[]): bigint {
  const goods = sum(
    lines.map((l) => {
      const value = l.value ?? 0n;
      if (settle !== 'replacement') return value;
      return l.givenUp === 0n ? 0n : value - divideRound(value * l.arrived, l.qty);
    }),
  );
  return goods > valueOff ? goods - valueOff : 0n;
}

/** What already went back of each line in live returns, and what it was worth. */
function backBefore(returns: Return[]): (lineNo: number) => { qty: bigint; value: bigint } {
  const lines = returns.filter((r) => r.undoneAt === null).flatMap((r) => r.lines);
  return (lineNo) => {
    const own = lines.filter((l) => l.lineNo === lineNo);
    return { qty: sum(own.map((l) => l.qty)), value: sum(own.map((l) => l.value ?? 0n)) };
  };
}

// ─── Money ─────────────────────────────────────────────────────────────────

// The money of a return for money back: what comes in has the date limits and the count question of any money.
async function moneyParts(tx: Tx, who: Who, settle: ReturnSettle, money: ExpensePaymentBody | undefined, credit: bigint, today: string) {
  if (settle !== 'money') {
    if (money) throw refuse('Money comes back only when you choose money back.');
    return [];
  }
  if (!money) {
    if (credit > 0n) throw refuse('Say how the money came back.');
    return [];
  }
  const parts = await partsOf(tx, who, money, formatMoney(credit), today);
  // The drawer before the number counter.
  if (parts.some((p) => p.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId]);
  return parts;
}

// The entries of goods that count as money: less to pay, and for money back the money that settles it.
async function writeCredit(
  tx: Tx,
  who: Who,
  r: { id: string; purchaseId: string; number: string },
  supplierId: string,
  settle: ReturnSettle,
  credit: bigint,
  parts: Awaited<ReturnType<typeof moneyParts>>,
  money: ExpensePaymentBody | undefined,
  today: string,
): Promise<void> {
  if (credit === 0n) return;
  const entry = { shopId: who.shopId, supplierId, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name }, purchaseId: r.purchaseId, supplierReturnId: r.id };
  await addSupplierEntry(tx, { ...entry, onDate: today, kind: 'return', amount: -credit });
  if (settle !== 'money') return;
  await addSupplierEntry(tx, { ...entry, onDate: money!.date, kind: 'money_back', amount: credit });
  if (await linesOut(tx, who, parts, money!, 'supplier_back', { supplierReturnId: r.id })) {
    await log(tx, who, `Recorded the money of return ${r.number} as received in cash before the last count.`);
  }
}

function checkValueOff(valueOff: bigint, value: bigint): void {
  if (valueOff > value) throw refuse(`What they don't give can't be more than the goods are worth, ₹${formatMoney(value)}.`);
}

// ─── Returning ─────────────────────────────────────────────────────────────

const LEFT_COUNT = "Set the product's unit and pack size back first.";

/** Records the return of goods of purchase `p`, whose row is locked, and answers its id. */
export async function createSupplierReturn(tx: Tx, who: Who, p: PurchaseRow, b: Omit<SupplierReturnBody, 'requestKey'>): Promise<string> {
  if (p.supplierId === null) throw refuse('Goods made here have no supplier to return them to.');
  if (p.state !== 'live') throw refuse('This purchase is cancelled, so nothing of it can be returned.');
  if (new Set(b.lines.map((l) => l.lineNo)).size !== b.lines.length) throw refuse('A product is on this return twice. Enter it once with the whole quantity.');
  const numbering = await lockBranch(tx, who);
  const t = stockTarget(who);
  const today = await shopToday(tx, who.shopId);
  const { stored, deliveries, lines } = await lockLines(tx, t, p, [], () => false);
  const priced = priceLines(stored.map((l) => ({ price: l.price, qty: parseQty(l.qty), gstRate: l.gstRate })), p, true);
  const before = backBefore(await readReturns(tx, who.shopId, { purchaseId: p.id }));

  const going = b.lines.map((l) => {
    const i = stored.findIndex((x) => x.lineNo === l.lineNo);
    if (i < 0) throw refuse('A line in the form is no longer part of this purchase. Reload and try again.');
    const [v, d] = [lines.get(l.lineNo)!, deliveries.get(l.lineNo)!];
    if (!v.countsStock) throw refuse(`Stock isn't counted for ${v.label} any more, so it can't be returned.`);
    refuseRecounted(d, v, `so these goods can't be returned. ${LEFT_COUNT}`);
    const qty = parseQty(l.qty);
    checkQty(v, qty, l.inPieces);
    const base = baseOf(v.packSize, l.inPieces ? 0n : qty, l.inPieces ? qty : 0n);
    const value = stored[i]!.price === null ? null : returnValue(priced.lines[i]!.total, parseQty(d.size), before(l.lineNo), base);
    return { ...l, v, d, qty, base, value };
  });
  // Of any line: a discount or charge sits on the priced lines until all have a price.
  if (b.settle !== 'replacement' && stored.some((l) => l.price === null)) {
    throw refuse('Enter the prices of this purchase first. Until then the goods can only be replaced.');
  }
  const value = sum(going.map((l) => l.value ?? 0n));
  const valueOff = parseMoney(b.valueOff ?? '0');
  if (b.settle === 'replacement' && valueOff > 0n) throw refuse('A replacement changes no money.');
  checkValueOff(valueOff, value);
  const credit = b.settle === 'replacement' ? 0n : value - valueOff;

  const supplier = await lockSupplier(tx, who.shopId, p.supplierId);
  const parts = await moneyParts(tx, who, b.settle, b.money, credit, today);
  const number = await nextNumber(tx, numbering, 'supplier_return', today);
  const id = randomUUID();
  await tx.insert(supplierReturn).values({
    id,
    shopId: who.shopId,
    branchId: who.branchId,
    purchaseId: p.id,
    number,
    onDate: today,
    settle: b.settle,
    valueOff: formatMoney(valueOff),
    reason: b.reason,
    note: b.note,
    actor: who.actor.id,
    actorName: who.actor.name,
  });
  await tx.insert(supplierReturnLine).values(
    going.map((l) => ({
      shopId: who.shopId,
      returnId: id,
      lineNo: l.lineNo,
      deliveryId: l.d.id,
      qty: formatQty(l.base),
      inPieces: l.inPieces,
      value: l.value === null ? null : formatMoney(l.value),
    })),
  );
  for (const l of going) {
    // What came as replacement is goods of the same line.
    const all = await tx
      .select({ id: delivery.id })
      .from(delivery)
      .where(and(eq(delivery.shopId, who.shopId), eq(delivery.purchaseId, p.id), eq(delivery.lineNo, l.lineNo)))
      .orderBy(asc(delivery.seq));
    const ids = all.map((x) => x.id);
    const out = { deliveryIds: ids, expiryDate: l.expiryDate, qty: l.qty, inPieces: l.inPieces, returnId: id, lineNo: l.lineNo, number };
    const left = await returnStock(tx, t, l.v, out);
    if (left !== null) throw await notEnough(tx, who.shopId, l.v, ids, l.inPieces, left, l.expiryDate !== undefined);
  }
  await writeCredit(tx, who, { id, purchaseId: p.id, number }, supplier.id, b.settle, credit, parts, b.money, today);
  await log(tx, who, `Returned goods of purchase ${p.number} to ${supplier.name}, return ${number}.`);
  return id;
}

async function notEnough(tx: Tx, shopId: string, v: LockedVariant, deliveryIds: string[], inPieces: boolean, left: bigint, ofDate: boolean): Promise<AppError> {
  const { rows } = await tx.execute<{ qty: string }>(sql`
    select coalesce(sum(u.qty), 0)::text as qty from delivery_use u
    join stock_movement m on m.shop_id = u.shop_id and m.id = u.movement_id and m.is_loss
    where u.shop_id = ${shopId}::uuid and u.delivery_id in (${sql.join(deliveryIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
  const lost = parseQty(rows[0]!.qty);
  const unit = inPieces ? v.pieceUnit!.name : v.unit.name;
  const base = v.packSize === null ? v.unit.name : v.pieceUnit!.name;
  const written = lost === 0n ? '' : ` ${formatQty(lost)} ${base} were written off, and written-off goods can't be returned.`;
  return refuse(`${v.label}: only ${formatQty(left)} ${unit} of this purchase${ofDate ? ' with that date' : ''} are left.${written}`);
}

// ─── A replacement ─────────────────────────────────────────────────────────

// The return, live and for a replacement, with the lines of its purchase locked.
async function lockReplacement(tx: Tx, who: Who, p: PurchaseRow, id: string) {
  const r = await returnOf(tx, who.shopId, id);
  if (r.undoneAt !== null) throw refuse(UNDONE);
  if (r.settle !== 'replacement') throw refuse('No replacement is expected for this return.');
  await lockBranch(tx, who);
  const t = stockTarget(who);
  return { r, t, ...(await lockLines(tx, t, p, [], () => false)) };
}

/** Some or all of a replacement came: a delivery per line, at the same price as what went back. */
export async function replacementArrived(tx: Tx, who: Who, p: PurchaseRow, id: string, b: Omit<ReturnArrivedBody, 'requestKey'>): Promise<void> {
  const { r, t, deliveries, lines } = await lockReplacement(tx, who, p, id);
  if (new Set(b.lines.map((l) => l.lineNo)).size !== b.lines.length) throw refuse('A product is here twice. Enter it once with the whole quantity.');
  const today = await shopToday(tx, who.shopId);
  for (const l of b.lines) {
    const rl = r.lines.find((x) => x.lineNo === l.lineNo);
    if (!rl) throw refuse('A line in the form is not part of this return. Reload and try again.');
    const [v, d] = [lines.get(l.lineNo)!, deliveries.get(l.lineNo)!];
    await refuseUnreachable(tx, who.shopId, v, "so the replacement can't be taken in.");
    refuseRecounted(d, v, `so the replacement can't be taken in. ${LEFT_COUNT}`);
    const qty = parseQty(l.qty);
    checkQty(v, qty, l.inPieces);
    if (l.inPieces && !rl.inPieces) throw refuse(`${v.label} went back in whole ${v.unit.name}. Enter ${v.unit.name}.`);
    const packs = l.inPieces ? 0n : qty;
    const loose = l.inPieces ? qty : 0n;
    const size = baseOf(v.packSize, packs, loose);
    const toCome = rl.qty - rl.arrived - rl.givenUp;
    if (size > toCome) {
      const unit = rl.inPieces ? v.pieceUnit!.name : v.unit.name;
      throw refuse(`${v.label}: only ${formatQty(counted(toCome, rl.inPieces, v.packSize))} ${unit} still to come.`);
    }
    const expiryDate = l.expiryDate ?? null;
    if (expiryDate !== null) {
      if (!v.tracksExpiry) throw refuse(`${v.label}: this product doesn't track expiry dates.`);
      if (expiryDate < today) throw refuse(`${v.label}: that date has passed. Enter today or a later date.`);
    }
    const value = d.value === null ? null : divideRound(parseMoney(d.value) * size, parseQty(d.size));
    const came = { kind: 'replacement' as const, size, value, purchase: { id: p.id, lineNo: l.lineNo }, cameOn: today };
    await comeIn(tx, t, v, came, [{ expiryDate, packs, loose }]);
    await writeMovements(tx, [movement(t, v, { type: 'in', qty, inPieces: l.inPieces, notes: `Replacement ${r.number}` })]);
    await tx
      .update(supplierReturnLine)
      .set({ arrived: formatQty(rl.arrived + size) })
      .where(and(eq(supplierReturnLine.shopId, who.shopId), eq(supplierReturnLine.returnId, r.id), eq(supplierReturnLine.lineNo, l.lineNo)));
  }
  await log(tx, who, `A replacement for return ${r.number} arrived.`);
}

/** All that is still to come will not: it becomes less to pay or money back. */
export async function replacementGivenUp(tx: Tx, who: Who, p: PurchaseRow, id: string, b: Omit<ReturnGivenUpBody, 'requestKey'>): Promise<void> {
  const { r, stored } = await lockReplacement(tx, who, p, id);
  if (!r.lines.some((l) => l.qty > l.arrived + l.givenUp)) throw refuse('Nothing is still to come.');
  const given = r.lines.map((l) => ({ ...l, givenUp: l.qty - l.arrived }));
  if (stored.some((l) => l.price === null)) throw refuse('Enter the prices of this purchase first.');
  const value = creditOf('replacement', 0n, given);
  const valueOff = parseMoney(b.valueOff ?? '0');
  checkValueOff(valueOff, value);
  const credit = value - valueOff;
  const today = await shopToday(tx, who.shopId);
  const supplier = await lockSupplier(tx, who.shopId, p.supplierId!);
  const parts = await moneyParts(tx, who, b.settle, b.money, credit, today);
  await tx
    .update(supplierReturn)
    .set({ valueOff: formatMoney(valueOff) })
    .where(and(eq(supplierReturn.shopId, who.shopId), eq(supplierReturn.id, r.id)));
  for (const l of given) {
    await tx
      .update(supplierReturnLine)
      .set({ givenUp: formatQty(l.givenUp) })
      .where(and(eq(supplierReturnLine.shopId, who.shopId), eq(supplierReturnLine.returnId, r.id), eq(supplierReturnLine.lineNo, l.lineNo)));
  }
  await writeCredit(tx, who, r, supplier.id, b.settle, credit, parts, b.money, today);
  await log(tx, who, `The replacement still to come for return ${r.number} will not come.`);
}

// ─── Undoing ───────────────────────────────────────────────────────────────

/** What Undo takes back: the whole return, or after a part of a replacement arrived only “It won't come”. */
function undoes(r: Return): 'return' | 'wontCome' | undefined {
  if (r.undoneAt !== null) return undefined;
  if (r.lines.every((l) => l.arrived === 0n)) return 'return';
  return r.lines.some((l) => l.givenUp > 0n) ? 'wontCome' : undefined;
}

// The entries and cash of a return, taken back by opposite ones. Answers whether its cash was entered wrong.
async function reverseMoney(tx: Tx, who: Who, p: PurchaseRow, r: Return, cashBack: ReturnUndoBody['cashBack'], note = ''): Promise<boolean> {
  const { rows } = await tx.execute<{ kind: 'return' | 'money_back'; amount: string }>(sql`
    select case when kind in ('return', 'return_undone') then 'return' else 'money_back' end as kind, sum(amount)::text as amount
    from supplier_entry where shop_id = ${who.shopId}::uuid and supplier_return_id = ${r.id}::uuid group by 1 having sum(amount) <> 0 order by 1 desc`);
  const entry = { shopId: who.shopId, supplierId: p.supplierId!, branchId: who.branchId, actor: { id: who.actor.id, name: who.actor.name }, purchaseId: p.id, supplierReturnId: r.id };
  const today = await shopToday(tx, who.shopId);
  for (const x of rows) await addSupplierEntry(tx, { ...entry, onDate: today, note, kind: `${x.kind}_undone`, amount: -paise(x.amount) });

  const lines = await tx
    .select({ kind: cashLine.kind, seq: cashLine.seq, way: cashLine.way, accountId: cashLine.accountId, amount: cashLine.amount })
    .from(cashLine)
    .where(and(eq(cashLine.shopId, who.shopId), eq(cashLine.supplierReturnId, r.id), inArray(cashLine.kind, ['supplier_back', 'supplier_back_undone'])))
    .orderBy(asc(cashLine.seq));
  // Money taken back before stays as it is.
  const parts = lines.slice(lines.findLastIndex((l) => l.kind === 'supplier_back_undone') + 1);
  if (parts.length === 0) return false;
  const source = { supplierReturnId: r.id, sinceSeq: parts[0]!.seq };
  return linesBack(tx, who, parts.map((x) => ({ ...x, way: x.way! })), cashBack, 'supplier_back_undone', source);
}

/**
 * Goods, debt and money go back. After a part of a replacement arrived only “It won't come” can be undone: its debt and
 * money go back and the rest is still to come. The cost price stays.
 */
export async function undoSupplierReturn(tx: Tx, who: Who, p: PurchaseRow, id: string, b: Omit<ReturnUndoBody, 'requestKey'>): Promise<void> {
  const r = await returnOf(tx, who.shopId, id);
  if (r.undoneAt !== null) throw refuse(UNDONE);
  const what = undoes(r);
  if (what === undefined) throw refuse("Some of the replacement has arrived, so this return can't be undone.");
  await lockBranch(tx, who);
  const t = stockTarget(who);
  // No stock moves for “It won't come”.
  const lines = what === 'return' ? await lockUndone(tx, who, t, p, r) : null;
  const supplier = await lockSupplier(tx, who.shopId, p.supplierId!);
  const onReturn = and(eq(supplierReturn.shopId, who.shopId), eq(supplierReturn.id, r.id));
  if (lines === null) {
    await tx.update(supplierReturn).set({ valueOff: '0' }).where(onReturn);
    await tx.update(supplierReturnLine).set({ givenUp: '0' }).where(and(eq(supplierReturnLine.shopId, who.shopId), eq(supplierReturnLine.returnId, r.id)));
  } else {
    await tx.update(supplierReturn).set({ undoneAt: sql`now()`, undoneReason: b.reason }).where(onReturn);
    for (const l of r.lines) {
      const v = lines.get(l.lineNo)!;
      const qty = counted(l.qty, l.inPieces, v.packSize);
      await unreturnStock(tx, t, v, { returnId: r.id, lineNo: l.lineNo, qty, inPieces: l.inPieces, number: r.number });
    }
  }
  // The return keeps the reason of its own undoing; that of “It won't come” stays on the supplier's account.
  const wrong = await reverseMoney(tx, who, p, r, b.cashBack, what === 'return' ? '' : b.reason);
  const did = what === 'return' ? `Undid return ${r.number} to ${supplier.name}.` : `Undid “It won't come” of return ${r.number} to ${supplier.name}.`;
  await log(tx, who, `${did}${wrong ? ' Its cash was entered wrong.' : ''}`);
}

// The variants of a return to be undone, locked, each able to take its goods back.
async function lockUndone(tx: Tx, who: Who, t: StockTarget, p: PurchaseRow, r: Return) {
  const { deliveries, lines } = await lockLines(tx, t, p, [], () => false);
  for (const l of r.lines) {
    const v = lines.get(l.lineNo)!;
    await refuseUnreachable(tx, who.shopId, v, "so this return can't be undone.");
    refuseRecounted(deliveries.get(l.lineNo)!, v, `so this return can't be undone. ${LEFT_COUNT}`);
  }
  return lines;
}

// ─── A corrected purchase ──────────────────────────────────────────────────

/**
 * After a purchase was changed: what went back is worth its share of the lines as they are now. What came off the debt
 * follows by one entry per return (`valueOff` and money received stay), and replacements cost what the line costs.
 * `lines` has the line's total now, null without a price; `updated` is what was sold and now costs otherwise.
 */
export async function revalueReturns(
  tx: Tx,
  who: Who,
  p: PurchaseRow,
  lines: { lineNo: number; name: string; total: bigint | null; same: boolean }[],
  updated: Effects['updatedSales']['lines'],
): Promise<void> {
  const returns = (await readReturns(tx, who.shopId, { purchaseId: p.id })).filter((r) => r.undoneAt === null);
  if (returns.length === 0) return;
  // While money has come off for goods, every line stays priced: as when they went back.
  const bare = lines.find((l) => l.total === null);
  if (bare && returns.some((r) => r.settle !== 'replacement' || r.lines.some((l) => l.givenUp > 0n))) {
    throw refuse(`${bare.name}: goods of this purchase were returned for money off, so every product on it needs a price.`);
  }
  const made = await tx.select().from(delivery).where(and(eq(delivery.shopId, who.shopId), eq(delivery.purchaseId, p.id)));
  const originals = new Map(made.filter((d) => d.kind !== 'replacement').map((d) => [d.lineNo!, d]));
  const before = new Map<number, { qty: bigint; value: bigint }>();
  const today = await shopToday(tx, who.shopId);
  for (const r of returns) {
    for (const l of r.lines) {
      const line = lines.find((x) => x.lineNo === l.lineNo)!;
      const had = before.get(l.lineNo) ?? { qty: 0n, value: 0n };
      // Rounded again only when the line changed, so that an untouched one keeps its paisa.
      const value = line.same ? l.value : line.total === null ? null : returnValue(line.total, parseQty(originals.get(l.lineNo)!.size), had, l.qty);
      before.set(l.lineNo, { qty: had.qty + l.qty, value: had.value + (value ?? 0n) });
      if (value === l.value) continue;
      l.value = value;
      await tx
        .update(supplierReturnLine)
        .set({ value: value === null ? null : formatMoney(value) })
        .where(and(eq(supplierReturnLine.shopId, who.shopId), eq(supplierReturnLine.returnId, r.id), eq(supplierReturnLine.lineNo, l.lineNo)));
    }
    const [row] = await tx.execute<{ sum: string }>(sql`
      select coalesce(sum(amount), 0)::text as sum from supplier_entry
      where shop_id = ${who.shopId}::uuid and supplier_return_id = ${r.id}::uuid and kind in ('return', 'return_undone')`).then((x) => x.rows);
    const amount = -paise(row!.sum) - creditOf(r.settle, parseMoney(r.valueOff), r.lines);
    if (amount === 0n) continue;
    const by = { id: who.actor.id, name: who.actor.name };
    await addSupplierEntry(tx, { shopId: who.shopId, supplierId: p.supplierId!, branchId: who.branchId, actor: by, onDate: today, kind: 'return', purchaseId: p.id, supplierReturnId: r.id, amount });
  }

  const t = stockTarget(who);
  for (const d of made.filter((x) => x.kind === 'replacement')) {
    const original = originals.get(d.lineNo!)!;
    const value = original.value === null ? null : divideRound(parseMoney(original.value) * parseQty(d.size), parseQty(original.size));
    if ((d.value === null ? null : parseMoney(d.value)) === value) continue;
    const { sold } = await setValue(tx, t, d.id, value);
    if (sold === 0n || !costChanged(d, value, parseQty(d.size))) continue;
    const same = updated.find((x) => x.lineNo === d.lineNo);
    if (same) same.qty = formatQty(parseQty(same.qty) + sold);
    else updated.push(soldLine(d, lines.find((x) => x.lineNo === d.lineNo)!.name, sold));
  }
}

// ─── Reading ───────────────────────────────────────────────────────────────

type GoodsRow = { returnId: string; lineNo: number; variantId: string; productName: string; optionValues: string[]; packSize: string | null; unitName: string; pieceName: string | null };

async function summaries(tx: Tx, shopId: string, returns: Return[], showCost: boolean) {
  if (returns.length === 0) return [];
  const ids = sql.join(returns.map((r) => sql`${r.id}::uuid`), sql`, `);
  const goods = await tx.execute<GoodsRow>(sql`
    select rl.return_id as "returnId", rl.line_no as "lineNo", d.variant_id as "variantId", pr.name as "productName", v.option_values as "optionValues",
      d.pack_size::text as "packSize", d.unit_name as "unitName", d.piece_name as "pieceName"
    from supplier_return_line rl
    join delivery d on d.shop_id = rl.shop_id and d.id = rl.delivery_id
    join variant v on v.shop_id = d.shop_id and v.id = d.variant_id
    join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id
    where rl.shop_id = ${shopId}::uuid and rl.return_id in (${ids})`);
  const branches = await tx.execute<{ id: string; name: string }>(sql`select id, name from branch where shop_id = ${shopId}::uuid`);
  const names = new Map(branches.rows.map((b) => [b.id, b.name]));
  return returns.map((r) => {
    const lines = r.lines.map((l) => {
      const g = goods.rows.find((x) => x.returnId === r.id && x.lineNo === l.lineNo)!;
      const pack = g.packSize === null ? null : parseQty(g.packSize);
      const as = (base: bigint) => formatQty(counted(base, l.inPieces, pack));
      return {
        lineNo: l.lineNo,
        variantId: g.variantId,
        name: g.optionValues.length > 0 ? `${g.productName} (${g.optionValues.join(', ')})` : g.productName,
        qty: as(l.qty),
        inPieces: l.inPieces,
        unitName: l.inPieces ? g.pieceName! : g.unitName,
        arrived: as(l.arrived),
        givenUp: as(l.givenUp),
        toCome: as(r.settle === 'replacement' && r.undoneAt === null ? l.qty - l.arrived - l.givenUp : 0n),
        ...(showCost && l.value !== null && { value: formatMoney(l.value) }),
      };
    });
    const priced = r.lines.every((l) => l.value !== null);
    return {
      id: r.id,
      number: r.number,
      onDate: r.onDate,
      branchName: names.get(r.branchId)!,
      settle: r.settle as ReturnSettle,
      ...(showCost && priced && { value: formatMoney(sum(r.lines.map((l) => l.value!))) }),
      ...(showCost && { less: formatSignedMoney(creditOf(r.settle, parseMoney(r.valueOff), r.lines)) }),
      undone: r.undoneAt !== null,
      undoneReason: r.undoneReason,
      undoes: undoes(r),
      lines,
    };
  });
}

/** The returns of a purchase, as its detail lists them. */
export async function returnsOfPurchase(tx: Tx, shopId: string, purchaseId: string, showCost: boolean) {
  return summaries(tx, shopId, await readReturns(tx, shopId, { purchaseId }), showCost);
}

export async function supplierReturnDetailOf(tx: Tx, shopId: string, id: string, actor: Actor) {
  const showCost = hasPermission(actor, 'items.cost');
  const r = await returnOf(tx, shopId, id);
  const [head] = await tx
    .execute<{ purchaseNumber: string; billNo: string; supplierId: string; supplierName: string; at: string }>(sql`
      select p.number as "purchaseNumber", p.bill_no as "billNo", p.supplier_id as "supplierId", s.name as "supplierName", ${utc(sql`r.created_at`)} as at
      from supplier_return r
      join purchase p on p.shop_id = r.shop_id and p.id = r.purchase_id
      join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
      where r.shop_id = ${shopId}::uuid and r.id = ${id}::uuid`)
    .then((x) => x.rows);
  const [summary] = await summaries(tx, shopId, [r], showCost);
  const money = await tx.execute<{ date: string; way: ExpenseWay; accountName: string | null; amount: string }>(sql`
    select c.on_date::text as date, c.way, a.name as "accountName", c.amount::text as amount
    from cash_line c left join money_account a on a.shop_id = c.shop_id and a.id = c.account_id
    where c.shop_id = ${shopId}::uuid and c.supplier_return_id = ${id}::uuid and c.kind = 'supplier_back'
      -- Money of an “It won't come” that was undone is no longer part of a live return.
      and (${r.undoneAt !== null}::boolean or c.seq > coalesce((select max(u.seq) from cash_line u
        where u.shop_id = c.shop_id and u.supplier_return_id = c.supplier_return_id and u.kind = 'supplier_back_undone'), 0))
    order by c.seq`);
  return {
    ...summary!,
    ...head!,
    purchaseId: r.purchaseId,
    branchId: r.branchId,
    reason: r.reason,
    note: r.note,
    actorName: r.actorName,
    ...(showCost && {
      valueOff: formatMoney(parseMoney(r.valueOff)),
      moneyBack: money.rows.map((m) => ({ ...m, amount: formatMoney(parseMoney(m.amount)) })),
    }),
  };
}
