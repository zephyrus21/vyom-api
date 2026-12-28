import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Tx } from './db/client.ts';
import { customer, customerEntry } from './db/schema.ts';
import { formatSignedMoney, parseMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { Entry, EntryType } from './shared/udhaar.ts';

export type Customer = typeof customer.$inferSelect;

/** The LIKE patterns of a search box: its text, and the digits of a phone number typed any way, if it is one. */
export function searchPatterns(search: string): { text: string; phone: string | null } {
  const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
  let digits = search.replace(/[\s-]/g, '');
  if (/^(?:\+91|0)?[0-9]{10}$/.test(digits)) digits = digits.slice(-10);
  return { text: like(search), phone: /^[0-9]+$/.test(digits) ? like(digits) : null };
}

/** Database money text, which may be below zero, as paise. */
export const paise = (text: string): bigint => (text.startsWith('-') ? -parseMoney(text.slice(1)) : parseMoney(text));

const live = (shopId: string) => and(eq(customer.shopId, shopId), isNull(customer.archivedAt));

// Every entry of a customer is written under this lock, so two counters cannot pass a limit or a balance together.
export async function lockCustomer(tx: Tx, shopId: string, id: string): Promise<Customer> {
  const [row] = await tx.select().from(customer).where(and(live(shopId), eq(customer.id, id))).for('update');
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

// The live customer with this phone number (10 digits, as phoneInput leaves it), made if there is none, and locked.
// A stored name is never overwritten; an empty one is filled.
export async function findOrCreateCustomer(tx: Tx, shopId: string, phone: string, name: string): Promise<Customer> {
  for (;;) {
    // Waits for another transaction that is adding the same number, so the select below sees its row.
    await tx.insert(customer).values({ shopId, phone, name }).onConflictDoNothing();
    const [row] = await tx.select().from(customer).where(and(live(shopId), eq(customer.phone, phone))).for('update');
    if (!row) continue; // deleted in between: the number is free again
    if (row.name !== '' || name === '') return row;
    const [named] = await tx
      .update(customer)
      .set({ name, version: row.version + 1 })
      .where(and(eq(customer.shopId, shopId), eq(customer.id, row.id)))
      .returning();
    return named!;
  }
}

// One format in UTC, made by the database, so that text order is time order.
export const entryAt = sql<string>`to_char(${customerEntry.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The balance of a customer's entries: the sum. Below zero the shop holds the customer's money. */
export const balanceOf = (entries: Entry[]): bigint => entries.reduce((s, e) => s + e.amount, 0n);

/** The whole accounts of these customers, as shared/udhaar.ts takes them. */
export async function accountsOf(tx: Tx, shopId: string, customerIds: string[]): Promise<Map<string, Entry[]>> {
  const out = new Map<string, Entry[]>(customerIds.map((id) => [id, []]));
  if (customerIds.length === 0) return out;
  const rows = await tx
    .select({
      customerId: customerEntry.customerId,
      id: customerEntry.id,
      type: customerEntry.type,
      amount: customerEntry.amount,
      billId: customerEntry.billId,
      reverses: customerEntry.reverses,
      returnId: customerEntry.returnId,
      on: customerEntry.onDate,
      at: entryAt,
    })
    .from(customerEntry)
    .where(and(eq(customerEntry.shopId, shopId), inArray(customerEntry.customerId, customerIds)));
  for (const { customerId, ...r } of rows) out.get(customerId)!.push({ ...r, type: r.type as EntryType, amount: paise(r.amount) });
  return out;
}

/** The customer's whole account. */
export async function entriesOf(tx: Tx, shopId: string, customerId: string): Promise<Entry[]> {
  return (await accountsOf(tx, shopId, [customerId])).get(customerId)!;
}

export type NewEntry = {
  shopId: string;
  customerId: string;
  branchId: string;
  type: EntryType;
  amount: bigint; // signed, in paise
  actor: { id: string; name: string };
  onDate: string; // the shop's date
  billId?: string | null;
  reverses?: string | null;
  returnId?: string | null;
  method?: 'cash' | 'upi' | 'card' | null;
  note?: string;
  receiptNo?: string | null;
};

// The caller holds the customer's lock (lockCustomer or findOrCreateCustomer).
export async function addEntry(tx: Tx, e: NewEntry): Promise<string> {
  const { actor, amount, ...row } = e;
  const [made] = await tx
    .insert(customerEntry)
    .values({ ...row, amount: formatSignedMoney(amount), actor: actor.id, actorName: actor.name })
    .returning({ id: customerEntry.id });
  return made!.id;
}
