// Cancelling a bill: what it would do, and doing it. Stock and money go back in one transaction.
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import type { BillContext } from './bills.ts';
import { addEntry, entriesOf, paise, type Customer } from './customers.ts';
import type { Tx } from './db/client.ts';
import { bill, billLine, billPayment, customer, product, shop, variant } from './db/schema.ts';
import { once } from './request-key.ts';
import type { BillCancelBody, CancelPreview } from './shared/billing-schemas.ts';
import { formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { todayIn } from './shared/stock-rules.ts';
import { cancelEffect } from './shared/udhaar.ts';
import { lockForStock, returnSale, writeMovements, type Movement, type StockTarget } from './stock.ts';

type Bill = typeof bill.$inferSelect;
type Line = typeof billLine.$inferSelect;
// What decides whether a quantity still means what it meant when it was sold.
type Now = { countsStock: boolean; unitId: string | null; pieceUnitId: string | null; packSize: bigint | null };

// Why nothing goes back for this line, or null. The preview and the cancel both ask here, and the cancel asks before
// returnSale, which assumes the answer is null. `now` is missing when the product or its option was deleted.
function problemOf(l: Line, now: Now | undefined): string | null {
  if (!l.counted) return null; // no stock was taken
  if (!now) return 'This product or option was deleted.';
  if (!now.countsStock) return 'Its stock is no longer counted.';
  if (now.unitId !== l.unitId) return 'Its unit was changed.';
  if (now.pieceUnitId !== l.pieceUnitId) return 'The unit of its pieces was changed.';
  if (now.packSize !== (l.packSize === null ? null : parseQty(l.packSize))) return 'Its pack size was changed.';
  return null;
}

/** The bill, if it is this branch's and not cancelled. `lock` holds its row until commit. */
async function openBill(tx: Tx, a: BillContext, billId: string, lock: boolean): Promise<Bill> {
  const query = tx.select().from(bill).where(and(eq(bill.shopId, a.shopId), eq(bill.id, billId)));
  const [b] = lock ? await query.for('update') : await query;
  if (!b || !a.actor.branchIds.includes(b.branchId)) throw new AppError('NOT_FOUND');
  if (b.branchId !== a.branchId) throw new AppError('NOT_FOUND', 'This bill is from another branch. Switch to that branch, then cancel it.');
  if (b.cancelledAt !== null) throw new AppError('ALREADY_CANCELLED');
  return b;
}

const linesOf = (tx: Tx, shopId: string, billId: string) =>
  tx.select().from(billLine).where(and(eq(billLine.shopId, shopId), eq(billLine.billId, billId))).orderBy(asc(billLine.lineNo));

// Every figure of the preview, and the account entries a cancel would write. `account` is the bill's customer, deleted
// or not; `now` the products of its lines as they are.
async function figuresOf(tx: Tx, shopId: string, b: Bill, lines: Line[], now: Map<string, Now>, account: Customer | null) {
  const payments = await tx.select().from(billPayment).where(and(eq(billPayment.shopId, shopId), eq(billPayment.billId, b.id)));
  const paid = payments.reduce((sum, p) => (p.method === 'udhaar' ? sum : sum + parseMoney(p.amount)), 0n);
  const udhaar = payments.reduce((sum, p) => (p.method === 'udhaar' ? sum + parseMoney(p.amount) : sum), 0n);
  const entries = account ? await entriesOf(tx, shopId, account.id) : [];
  const effect = cancelEffect(entries, b.id, paid);
  const balance = entries.reduce((sum, e) => sum + e.amount, 0n);
  const live = account !== null && account.archivedAt === null;
  const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
  const shown = (value: bigint) => (live ? formatSignedMoney(value) : null);
  const preview: CancelPreview = {
    number: b.number,
    total: formatMoney(parseMoney(b.total)),
    paid: formatMoney(paid),
    udhaar: formatMoney(udhaar),
    reversedWriteOff: formatMoney(effect.reversedWriteOff),
    overpaid: formatMoney(effect.overpaid),
    giveBack: formatMoney(effect.giveBack),
    account: account === null ? null : live ? 'live' : 'deleted',
    balance: shown(balance),
    balanceIfGiven: shown(effect.balanceIfGiven),
    balanceIfKept: shown(effect.balanceIfKept),
    lines: lines.map((l) => ({
      name: l.name,
      unitName: l.unitName,
      inPieces: l.inPieces,
      qty: formatQty(parseQty(l.qty)),
      counted: l.counted,
      problem: problemOf(l, now.get(l.variantId)),
    })),
    earlierMonth: b.billDate.slice(0, 7) < todayIn(s!.timezone).slice(0, 7),
  };
  return { preview, effect, today: todayIn(s!.timezone) };
}

const customerOf = (shopId: string, id: string) => and(eq(customer.shopId, shopId), eq(customer.id, id));

/** What a cancel would do now. Takes no lock: the cancel compares the money and decides the lines again. */
export async function previewCancel(tx: Tx, a: BillContext, billId: string): Promise<CancelPreview> {
  const b = await openBill(tx, a, billId, false);
  const lines = await linesOf(tx, a.shopId, b.id);
  const rows = await tx
    .select({ id: variant.id, countsStock: product.countsStock, unitId: product.unitId, pieceUnitId: product.pieceUnitId, packSize: product.packSize })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .where(and(eq(variant.shopId, a.shopId), inArray(variant.id, lines.map((l) => l.variantId)), isNull(variant.archivedAt), isNull(product.archivedAt)));
  const now = new Map(rows.map((r) => [r.id, { ...r, packSize: r.packSize === null ? null : parseQty(r.packSize) }]));
  const [account] = b.customerId === null ? [] : await tx.select().from(customer).where(customerOf(a.shopId, b.customerId));
  return (await figuresOf(tx, a.shopId, b, lines, now, account ?? null)).preview;
}

type Kept = { line: number; problem: string };

/**
 * Cancels the bill, once per request key, and names the lines whose stock did not go back. Only ids, line numbers and
 * fixed words are kept for a lost answer.
 */
export async function cancelBill(tx: Tx, a: BillContext, billId: string, body: BillCancelBody): Promise<{ id: string; kept: Kept[] }> {
  return once(tx, a.shopId, body.requestKey, `POST /bills/:id/cancel ${a.actor.id} ${a.branchId} ${billId}`, () => writeCancel(tx, a, billId, body));
}

// The order of the locks: request key, bill, variants and stock, customer. No number is taken.
async function writeCancel(tx: Tx, a: BillContext, billId: string, body: BillCancelBody) {
  const { shopId, branchId } = a;
  const actor = { id: a.actor.id, name: a.actor.name };
  const b = await openBill(tx, a, billId, true);
  const lines = await linesOf(tx, shopId, b.id);
  const t: StockTarget = { shopId, branchId, actor };
  const variants = await lockForStock(tx, t, lines.map((l) => l.variantId), { skipMissing: true });

  const movements: Movement[] = [];
  const kept: Kept[] = [];
  for (const [index, l] of lines.entries()) {
    const v = variants.get(l.variantId);
    const problem = problemOf(l, v);
    if (problem !== null) kept.push({ line: index, problem });
    else if (l.counted) {
      const taken = l.taken.map((x) => ({ expiryDate: x.expiryDate, qty: parseQty(x.qty) }));
      movements.push(...(await returnSale(tx, t, v!, { inPieces: l.inPieces, taken, short: parseQty(l.shortQty) })));
    }
  }

  // Deleted customers too: their account is where this bill's entries are.
  const [account] = b.customerId === null ? [] : await tx.select().from(customer).where(customerOf(shopId, b.customerId)).for('update');
  const { preview, effect, today } = await figuresOf(tx, shopId, b, lines, variants, account ?? null);

  if (body.money === 'keep' && preview.account !== 'live') {
    throw new AppError(
      'VALIDATION',
      preview.account === null
        ? 'This bill has no customer account, so the money can only be given back. Choose to give it back.'
        : 'This customer was deleted, so the money can only be given back. Choose to give it back.',
    );
  }
  if (parseMoney(body.seenGiveBack) !== effect.giveBack) throw new AppError('CANCEL_CHANGED', undefined, preview);
  const returned = body.money === 'give_back' ? effect.giveBack : 0n;
  if (returned > 0n && !body.method) throw new AppError('VALIDATION', 'Choose how you give the money back: cash, UPI or card.');
  const method = returned > 0n ? body.method! : null;

  for (const e of account ? effect[body.money === 'keep' ? 'keep' : 'give'] : []) {
    await addEntry(tx, {
      shopId,
      customerId: account!.id,
      branchId,
      billId: b.id,
      actor,
      onDate: today,
      type: e.type,
      amount: e.amount,
      reverses: e.reverses,
      method: e.type === 'refund' ? method : null,
    });
  }
  await tx
    .update(bill)
    .set({
      cancelledAt: sql`now()`,
      cancelledBy: actor.id,
      cancelledByName: actor.name,
      cancelledReason: body.reason,
      returnedMethod: method,
      returnedAmount: formatMoney(returned),
    })
    .where(and(eq(bill.shopId, shopId), eq(bill.id, b.id)));
  await writeMovements(tx, movements, b.number);
  // Ids and amounts only: the reason is on the bill, and may name the customer.
  const gave = method === null ? '' : ` Gave back ${formatMoney(returned)} ${method === 'upi' ? 'by UPI' : method === 'card' ? 'by card' : 'in cash'}.`;
  await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'bill', notes: `Cancelled bill ${b.number} of ${formatMoney(paise(b.total))}.${gave}` });
  return { id: b.id, kept };
}
