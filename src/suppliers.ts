import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { shopToday } from './cashbook.ts';
import { paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { supplier, supplierEntry } from './db/schema.ts';
import { formatSignedMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { dueState, settleSupplier, type SupplierEntryIn } from './shared/purchases.ts';

export type Supplier = typeof supplier.$inferSelect;

// Every entry of a supplier is written under this lock. Put away suppliers are returned too: what writes something new
// for one checks archivedAt. Not FOR UPDATE: a purchase or payment inserted meanwhile holds a key share on the row, and
// two of them asking for more would deadlock.
export async function lockSupplier(tx: Tx, shopId: string, id: string): Promise<Supplier> {
  const [row] = await tx.select().from(supplier).where(and(eq(supplier.shopId, shopId), eq(supplier.id, id))).for('no key update');
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

/** What is owed to a supplier: the sum of its entries. Below zero they owe the shop. */
export async function balanceOfSupplier(tx: Tx, shopId: string, supplierId: string): Promise<bigint> {
  const [row] = await tx
    .select({ sum: sql<string>`coalesce(sum(${supplierEntry.amount}), 0)::text` })
    .from(supplierEntry)
    .where(and(eq(supplierEntry.shopId, shopId), eq(supplierEntry.supplierId, supplierId)));
  return paise(row!.sum);
}

/** A supplier isn't put away while a live purchase of theirs misses a price. The caller holds the supplier's lock. */
export async function refuseUnpriced(tx: Tx, shopId: string, supplierId: string): Promise<void> {
  const { rows } = await tx.execute(sql`
    select 1 from purchase p join purchase_line l on l.shop_id = p.shop_id and l.purchase_id = p.id
    where p.shop_id = ${shopId}::uuid and p.supplier_id = ${supplierId}::uuid and p.state = 'live' and l.price is null and not l.removed
    limit 1`);
  if (rows.length > 0) throw new AppError('SUPPLIER_HAS_BALANCE', 'A purchase from this supplier still misses a price. Enter the prices first.');
}

export type NewSupplierEntry = {
  shopId: string;
  supplierId: string;
  branchId: string; // the branch the person works in
  amount: bigint; // signed, in paise: + is owed. Never zero: a caller with nothing to add writes no entry.
  actor: { id: string; name: string };
  onDate: string; // the shop's date
  note?: string;
} & (
  | { kind: 'opening' }
  | { kind: 'purchase'; purchaseId: string }
  | { kind: 'payment' | 'payment_undone'; paymentId: string }
  // A return for money back is two entries, 'return' and 'money_back'.
  | { kind: 'return' | 'return_undone' | 'money_back' | 'money_back_undone'; purchaseId: string; supplierReturnId: string }
);

// The only writer of supplier_entry. The caller holds the supplier's lock (lockSupplier).
// A put away supplier comes back: money is owed again, one way or the other.
export async function addSupplierEntry(tx: Tx, e: NewSupplierEntry): Promise<string> {
  const { actor, amount, ...row } = e;
  const [made] = await tx
    .insert(supplierEntry)
    .values({ ...row, amount: formatSignedMoney(amount), actor: actor.id, actorName: actor.name })
    .returning({ id: supplierEntry.id });
  await tx
    .update(supplier)
    .set({ archivedAt: null, version: sql`${supplier.version} + 1` })
    .where(and(eq(supplier.shopId, e.shopId), eq(supplier.id, e.supplierId), isNotNull(supplier.archivedAt)));
  return made!.id;
}

export type Standing = {
  purchaseId: string; // 'opening' for the amount owed before Vyom
  number: string;
  billNo: string;
  branchId: string;
  billDate: string;
  dueDate: string | null;
  amount: bigint;
  left: bigint;
  state: 'paid' | 'unpaid' | 'overdue';
  final: boolean; // false while a line has no price
};
export type SupplierStanding = { balance: bigint; overdue: bigint; advance: bigint; final: boolean; bills: Standing[] };

const NOTHING: SupplierStanding = { balance: 0n, overdue: 0n, advance: 0n, final: true, bills: [] };

function grouped<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(key(row));
    if (list) list.push(row);
    else out.set(key(row), [row]);
  }
  return out;
}

// What one supplier, or every supplier of the shop, is owed: three queries, whatever their number. Bills oldest first.
// A supplier without entries or purchases is not in the map.
// ponytail: reads every entry there ever was; keep settled balances apart if a shop's list gets slow.
export async function standingsOf(tx: Tx, shopId: string, supplierId?: string): Promise<Map<string, SupplierStanding>> {
  const only = (column: string) => (supplierId === undefined ? sql`` : sql` and ${sql.raw(column)} = ${supplierId}::uuid`);
  const entries = await tx.execute<SupplierEntryIn & { supplierId: string; branchId: string; amount: string; billDate: string | null }>(sql`
    select e.supplier_id as "supplierId", e.branch_id as "branchId", e.kind, e.amount::text as amount, e.seq::int as seq,
      
      case when e.kind = 'opening' then s.opening_date else e.on_date end::text as "onDate", e.purchase_id as "purchaseId", e.payment_id as "paymentId", p.bill_date::text as "billDate"
    from supplier_entry e join supplier s on s.shop_id = e.shop_id and s.id = e.supplier_id
    left join purchase p on p.shop_id = e.shop_id and p.id = e.purchase_id
    where e.shop_id = ${shopId}::uuid${only('e.supplier_id')}`);
  const purchases = await tx.execute<{
    id: string; supplierId: string; number: string; billNo: string; branchId: string; billDate: string; dueDate: string | null; live: boolean; final: boolean;
  }>(sql`
    select id, supplier_id as "supplierId", number, bill_no as "billNo", branch_id as "branchId", bill_date::text as "billDate",
      due_date::text as "dueDate", state = 'live' as live,
      id not in (select purchase_id from purchase_line where shop_id = ${shopId}::uuid and price is null and not removed) as final
    from purchase where shop_id = ${shopId}::uuid and supplier_id is not null${only('supplier_id')}`);
  const picks = await tx.execute<{ paymentId: string; purchaseId: string }>(sql`
    select k.payment_id as "paymentId", k.purchase_id as "purchaseId" from supplier_payment_pick k
    join supplier_payment p on p.shop_id = k.shop_id and p.id = k.payment_id
    where k.shop_id = ${shopId}::uuid${only('p.supplier_id')}`);
  const today = await shopToday(tx, shopId);

  const picked = new Map([...grouped(picks.rows, (k) => k.paymentId)].map(([id, rows]) => [id, rows.map((k) => k.purchaseId)]));
  const entriesBy = grouped(entries.rows, (e) => e.supplierId);
  const purchasesBy = grouped(purchases.rows, (p) => p.supplierId);
  const out = new Map<string, SupplierStanding>();
  for (const id of new Set([...entriesBy.keys(), ...purchasesBy.keys()])) {
    const mine = entriesBy.get(id) ?? [];
    const dates = new Map(mine.flatMap((e) => (e.billDate === null ? [] : [[e.purchaseId!, e.billDate] as const])));
    const paid = settleSupplier(mine.map((e) => ({ ...e, amount: paise(e.amount) })), dates, picked);
    const amounts = new Map(paid.bills.map((b) => [b.id, b]));

    const bills: (Standing & { seq: number })[] = [];
    const bill = (b: Omit<Standing, 'amount' | 'left' | 'state'>) => {
      const amount = amounts.get(b.purchaseId)?.amount ?? 0n;
      const left = paid.left.get(b.purchaseId) ?? 0n;
      // A purchase with no price yet owes nothing so far, which is not "paid".
      const state = amount === 0n && !b.final ? 'unpaid' : dueState(left, b.dueDate, today);
      bills.push({ ...b, amount, left, state, seq: amounts.get(b.purchaseId)?.seq ?? Number.MAX_SAFE_INTEGER });
    };
    const opening = mine.find((e) => e.kind === 'opening');
    if (opening) bill({ purchaseId: 'opening', number: '', billNo: '', branchId: opening.branchId, billDate: opening.onDate, dueDate: null, final: true });
    for (const p of purchasesBy.get(id) ?? []) {
      // A cancelled purchase is a bill only while something is still owed on it.
      if (!p.live && (amounts.get(p.id)?.amount ?? 0n) === 0n) continue;
      bill({ purchaseId: p.id, number: p.number, billNo: p.billNo, branchId: p.branchId, billDate: p.billDate, dueDate: p.dueDate, final: !p.live || p.final });
    }
    bills.sort((a, b) => (a.billDate < b.billDate ? -1 : a.billDate > b.billDate ? 1 : a.seq - b.seq));
    out.set(id, {
      balance: paid.balance,
      overdue: bills.reduce((s, b) => (b.state === 'overdue' ? s + b.left : s), 0n),
      advance: paid.advance,
      final: bills.every((b) => b.final),
      bills: bills.map(({ seq: _seq, ...b }) => b),
    });
  }
  return out;
}

export async function standingOfSupplier(tx: Tx, shopId: string, id: string): Promise<SupplierStanding> {
  return (await standingsOf(tx, shopId, id)).get(id) ?? NOTHING;
}
