// Paying suppliers and undoing a payment. The money is written as an expense's is (expenses.ts). The lock order is the
// request key, the payment's or the picked purchases' rows, the branch (key share), the supplier, the drawer, the number
// counter last.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch } from './bill-number.ts';
import { lockDrawers, shopToday, utc } from './cashbook.ts';
import type { Tx } from './db/client.ts';
import { branch, purchase, supplierPayment, supplierPaymentPart, supplierPaymentPick } from './db/schema.ts';
import { linesBack, linesOut, partsOf, type Who } from './expenses.ts';
import { formatMoney, parseMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { ExpenseWay } from './shared/expense-schemas.ts';
import { hasPermission } from './shared/permissions.ts';
import type { Actor } from './shared/staff-rules.ts';
import type { DoorPayment, SupplierPaymentUndoBody } from './shared/supplier-payment-schemas.ts';
import { addSupplierEntry, balanceOfSupplier, lockSupplier } from './suppliers.ts';

const refuse = (message: string) => new AppError('VALIDATION', message);
const money = (text: string) => formatMoney(parseMoney(text));
const log = (tx: Tx, who: Who, notes: string) =>
  logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'supplier', notes });

/**
 * Pays a supplier out of the branch acted in and returns the payment's id. The caller checks purchases.pay, and who may
 * pick bills. Also at the door, after the purchase is written: the balance then includes it.
 */
export async function paySupplier(
  tx: Tx,
  who: Who,
  b: { supplierId: string; picks: string[]; note: string; pay: DoorPayment },
): Promise<string> {
  const { pay } = b;
  const picks = [...new Set(b.picks)];
  if (picks.length > 0) {
    // Held, so that none is cancelled meanwhile.
    const found = await tx
      .select({ supplierId: purchase.supplierId, state: purchase.state })
      .from(purchase)
      .where(and(eq(purchase.shopId, who.shopId), inArray(purchase.id, picks)))
      .orderBy(asc(purchase.id))
      .for('share');
    if (found.length !== picks.length || found.some((p) => p.supplierId !== b.supplierId || p.state !== 'live')) {
      throw refuse('Choose bills of this supplier that are not cancelled. Reload and try again.');
    }
  }
  const numbering = await numberBranch(tx, who.shopId, who.branchId);
  // Read after that lock: the branch may have been archived while this waited for it.
  const [here] = await tx.select({ archivedAt: branch.archivedAt }).from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  if (here!.archivedAt !== null) throw new AppError('BRANCH_NOT_ALLOWED');
  const s = await lockSupplier(tx, who.shopId, b.supplierId);
  if (s.archivedAt !== null) throw refuse('This supplier is put away. Take them back first.');
  const today = await shopToday(tx, who.shopId);
  const parts = await partsOf(tx, who, pay, pay.amount, today);
  const amount = parseMoney(pay.amount);
  // Only who sees what is owed is asked: the question tells it.
  if (!pay.anyway && hasPermission(who.actor, 'suppliers.financial')) {
    const balance = await balanceOfSupplier(tx, who.shopId, s.id);
    const owed = balance > 0n ? balance : 0n;
    if (amount > owed) {
      const details = { owed: formatMoney(owed), advance: formatMoney(amount - owed) };
      throw new AppError('MORE_THAN_OWED', `So far you owe them ${details.owed}, so ${details.advance} would be an advance. Pay anyway?`, details);
    }
  }
  // The drawer before the number counter.
  if (parts.some((p) => p.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId]);
  const number = await nextNumber(tx, numbering, 'supplier_payment', today);
  const [made] = await tx
    .insert(supplierPayment)
    .values({
      shopId: who.shopId,
      branchId: who.branchId,
      supplierId: s.id,
      number,
      paidOn: pay.date,
      amount: pay.amount,
      note: b.note,
      actor: who.actor.id,
      actorName: who.actor.name,
    })
    .returning({ id: supplierPayment.id });
  const id = made!.id;
  await tx.insert(supplierPaymentPart).values(parts.map((p) => ({ shopId: who.shopId, paymentId: id, ...p })));
  if (picks.length > 0) await tx.insert(supplierPaymentPick).values(picks.map((purchaseId) => ({ shopId: who.shopId, paymentId: id, purchaseId })));
  const by = { id: who.actor.id, name: who.actor.name };
  await addSupplierEntry(tx, { shopId: who.shopId, supplierId: s.id, branchId: who.branchId, actor: by, onDate: pay.date, kind: 'payment', paymentId: id, amount: -amount });
  if (await linesOut(tx, who, parts, pay, 'supplier', { supplierPaymentId: id })) {
    await log(tx, who, `Recorded supplier payment ${number} as paid in cash before the last count.`);
  }
  return id;
}

/** Undone by an opposite entry and opposite lines, once. One of an archived branch is undone from any other. */
export async function undoSupplierPayment(tx: Tx, from: Who, id: string, b: Omit<SupplierPaymentUndoBody, 'requestKey'>): Promise<void> {
  const [p] = await tx
    .select()
    .from(supplierPayment)
    .where(and(eq(supplierPayment.shopId, from.shopId), eq(supplierPayment.id, id)))
    .for('no key update');
  if (!p || (p.branchId !== from.branchId && !from.actor.archivedBranchIds.includes(p.branchId))) throw new AppError('NOT_FOUND');
  if (p.undoneAt !== null) throw refuse('This payment was already undone. Reload the page to see it.');
  const who = { ...from, branchId: p.branchId };
  await numberBranch(tx, who.shopId, who.branchId); // the branch before the supplier
  const s = await lockSupplier(tx, who.shopId, p.supplierId);
  await tx
    .update(supplierPayment)
    .set({ undoneAt: sql`now()`, undoneReason: b.reason })
    .where(and(eq(supplierPayment.shopId, who.shopId), eq(supplierPayment.id, id)));
  const by = { id: who.actor.id, name: who.actor.name };
  const today = await shopToday(tx, who.shopId);
  await addSupplierEntry(tx, { shopId: who.shopId, supplierId: s.id, branchId: who.branchId, actor: by, onDate: today, kind: 'payment_undone', paymentId: id, amount: parseMoney(p.amount) });
  const parts = await tx.select().from(supplierPaymentPart).where(and(eq(supplierPaymentPart.shopId, who.shopId), eq(supplierPaymentPart.paymentId, id)));
  const wrong = await linesBack(tx, who, parts, b.cashBack, 'supplier_undone', { supplierPaymentId: id });
  // No amount and no reason: the log is read without suppliers.financial.
  await log(tx, who, `Undid supplier payment ${p.number} to ${s.name}.${wrong ? ' Its cash was entered wrong.' : ''}`);
}

// ─── Reading ───────────────────────────────────────────────────────────────

export const theirBranches = (actor: Actor) => new Set([...actor.branchIds, ...actor.archivedBranchIds]);

/** Payments of a supplier, the ones picked for a purchase, or one: newest first. The caller checks who may see them. */
export async function paymentsOf(tx: Tx, shopId: string, actor: Actor, of: { supplierId: string } | { purchaseId: string } | { paymentId: string }) {
  const which =
    'supplierId' in of
      ? sql`p.supplier_id = ${of.supplierId}::uuid`
      : 'paymentId' in of
        ? sql`p.id = ${of.paymentId}::uuid`
        : sql`p.id in (select payment_id from supplier_payment_pick where shop_id = ${shopId}::uuid and purchase_id = ${of.purchaseId}::uuid)`;
  // ponytail: all of them; page them if a supplier's list gets long.
  const { rows } = await tx.execute<{ id: string; number: string; paidOn: string; amount: string; branchId: string; branchName: string; undone: boolean }>(sql`
    select p.id, p.number, p.paid_on::text as "paidOn", p.amount::text as amount, p.branch_id as "branchId", br.name as "branchName",
      p.undone_at is not null as undone
    from supplier_payment p join branch br on br.shop_id = p.shop_id and br.id = p.branch_id
    where p.shop_id = ${shopId}::uuid and ${which}
    order by p.paid_on desc, p.created_at desc, p.id`);
  const theirs = theirBranches(actor);
  return rows.map(({ branchId, amount, ...r }) => ({ ...r, amount: money(amount), opens: theirs.has(branchId) }));
}

export async function paymentDetailOf(tx: Tx, shopId: string, id: string, actor: Actor) {
  const { rows } = await tx.execute<{
    id: string; number: string; supplierId: string; supplierName: string; branchId: string; branchName: string; paidOn: string; amount: string;
    note: string; actorName: string; at: string; undoneAt: string | null; reason: string; undoneBy: string | null;
  }>(sql`
    select p.id, p.number, p.supplier_id as "supplierId", s.name as "supplierName", p.branch_id as "branchId", br.name as "branchName",
      p.paid_on::text as "paidOn", p.amount::text as amount, p.note, p.actor_name as "actorName", ${utc(sql`p.created_at`)} as at,
      ${utc(sql`p.undone_at`)} as "undoneAt", p.undone_reason as reason,
      (select e.actor_name from supplier_entry e where e.shop_id = p.shop_id and e.payment_id = p.id and e.kind = 'payment_undone') as "undoneBy"
    from supplier_payment p
    join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    join branch br on br.shop_id = p.shop_id and br.id = p.branch_id
    where p.shop_id = ${shopId}::uuid and p.id = ${id}::uuid`);
  const { undoneAt, reason, undoneBy, amount, ...head } = rows[0]!;
  const parts = await tx.execute<{ way: ExpenseWay; accountId: string | null; accountName: string | null; amount: string }>(sql`
    select p.way, p.account_id as "accountId", a.name as "accountName", p.amount::text as amount
    from supplier_payment_part p left join money_account a on a.shop_id = p.shop_id and a.id = p.account_id
    where p.shop_id = ${shopId}::uuid and p.payment_id = ${id}::uuid
    order by p.way <> 'cash', p.way, a.name`);
  const bills = hasPermission(actor, 'suppliers.financial')
    ? (
        await tx.execute<{ purchaseId: string; number: string; billNo: string }>(sql`
          select p.id as "purchaseId", p.number, p.bill_no as "billNo" from supplier_payment_pick k
          join purchase p on p.shop_id = k.shop_id and p.id = k.purchase_id
          where k.shop_id = ${shopId}::uuid and k.payment_id = ${id}::uuid order by p.bill_date, p.number`)
      ).rows
    : [];
  return {
    ...head,
    amount: money(amount),
    parts: parts.rows.map((p) => ({ ...p, amount: money(p.amount) })),
    bills,
    undone: undoneAt === null ? null : { at: undoneAt, reason, by: undoneBy! },
  };
}

