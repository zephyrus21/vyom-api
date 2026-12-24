// The cash book's lines. postLines is the only thing that writes them, always in the transaction of their source.
// A drawer is a branch. Whoever writes a cash line holds a shared lock on the drawer until commit, and a count takes it
// exclusively, so each line belongs to exactly one count. The lock order: ..., customer rows, drawers by branch id,
// number counters last. An advisory lock, because a waiting count must not be overtaken by later sales.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import type { Tx } from './db/client.ts';
import { bill, branch, cashLine, customerEntry } from './db/schema.ts';
import type { LineKind } from './shared/cashbook.ts';
import { formatSignedMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { paise } from './customers.ts';

export type Way = 'cash' | 'upi' | 'card' | 'transfer' | 'cheque';
/** What a line belongs to. To accountFor and coverOfUndo, `undoes` names a line itself (and its "already counted" one). */
export type Source = Partial<{ billId: string; returnId: string; entryId: string; expenseId: string; countNo: number; checkId: string; moveId: string; undoes: string }>;
export type NewLine = {
  branchId: string;
  accountId: string | null; // null: the branch's drawer
  amount: bigint; // signed, in paise
  way: Way | null;
  kind: LineKind;
  onDate: string;
  note?: string;
  source: Source;
  covered?: boolean; // cash that an earlier count already covered
};
export type Drawer = { counts: number; lastCountAt: string | null; archived: boolean };

// The drawers each transaction has locked, as they were once the lock was held.
const locked = new WeakMap<Tx, Map<string, Drawer>>();

/** The key of a drawer's advisory lock: a count takes it with pg_advisory_xact_lock, a writer the shared form. */
export const drawerKey = (branchId: string): SQL => sql`hashtextextended(${`drawer:${branchId}`}, 0)`;

// One format in UTC, so that text order is time order.
export const utc = (column: unknown): SQL => sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Shared lock on the drawers, by branch id. Before any number counter. Returns the counts so far. */
export async function lockDrawers(tx: Tx, shopId: string, branchIds: string[]): Promise<Map<string, Drawer>> {
  const held = locked.get(tx) ?? new Map<string, Drawer>();
  locked.set(tx, held);
  const ids = [...new Set(branchIds)].filter((id) => !held.has(id)).sort();
  if (ids.length > 0) {
    const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
    // The key share on the branch makes archiving it, which takes the row FOR UPDATE, wait for this transaction.
    for (const id of ids) {
      await tx.execute(sql`
        select pg_advisory_xact_lock_shared(${drawerKey(id)})
        from (select 1 from branch where shop_id = ${shopId}::uuid and id = ${id}::uuid for key share) b`);
    }
    // A statement of its own: its snapshot is taken with the lock held, so it sees a count that was waited for.
    const { rows } = await tx.execute(sql`
      select b.id, b.archived_at is not null as archived, count(c.no)::int as counts, ${utc(sql`max(c.created_at)`)} as last
      from branch b left join cash_count c on c.shop_id = b.shop_id and c.branch_id = b.id
      where b.shop_id = ${shopId}::uuid and b.id in (${list}) group by b.id`);
    for (const r of rows) held.set(r.id as string, { counts: r.counts as number, lastCountAt: r.last as string | null, archived: r.archived as boolean });
  }
  return new Map(branchIds.map((id) => [id, held.get(id)!]));
}

/** A drawer never counted has nothing that could cover; an archived one stays empty. */
export const isCovered = (drawer: Drawer, covered: boolean | undefined): boolean => drawer.archived || (covered === true && drawer.counts > 0);

/** What the activity log adds when something put right leaves the drawer's balance as it was. */
export const unchangedNote = (drawer: Drawer | null, covered: boolean | undefined): string =>
  drawer && isCovered(drawer, covered) ? ` ${drawer.archived ? 'The branch is archived' : 'Entered wrong'}: the drawer's balance is unchanged.` : '';

/** Writes the lines, in their order. Nothing of 0; a covered cash line gets its opposite, "already counted". */
export async function postLines(tx: Tx, a: { shopId: string; actor: { id: string; name: string } }, lines: NewLine[]): Promise<void> {
  const rows = lines
    .filter((l) => l.amount !== 0n)
    .flatMap((l) => {
      const drawer = l.accountId === null ? locked.get(tx)?.get(l.branchId) : null;
      if (drawer === undefined) throw new Error('a cash line needs its drawer locked (lockDrawers)');
      const id = randomUUID();
      const row = {
        id,
        shopId: a.shopId,
        branchId: l.branchId,
        accountId: l.accountId,
        period: drawer === null ? null : drawer.counts,
        amount: formatSignedMoney(l.amount),
        way: l.way,
        kind: l.kind,
        onDate: l.onDate,
        note: l.note ?? '',
        actor: a.actor.id,
        actorName: a.actor.name,
        ...l.source,
      };
      const covered = drawer !== null && isCovered(drawer, l.covered);
      // Not its `undoes`: a line is undone once.
      return covered
        ? [row, { ...row, id: randomUUID(), amount: formatSignedMoney(-l.amount), kind: 'already_counted', undoes: undefined, covers: id }]
        : [row];
    });
  if (rows.length > 0) await tx.insert(cashLine).values(rows);
}

function of(s: Source): SQL {
  const where = and(
    s.billId ? eq(cashLine.billId, s.billId) : undefined,
    s.returnId ? eq(cashLine.returnId, s.returnId) : undefined,
    s.entryId ? eq(cashLine.entryId, s.entryId) : undefined,
    s.expenseId ? eq(cashLine.expenseId, s.expenseId) : undefined,
    s.countNo ? eq(cashLine.countNo, s.countNo) : undefined,
    s.checkId ? eq(cashLine.checkId, s.checkId) : undefined,
    s.moveId ? eq(cashLine.moveId, s.moveId) : undefined,
    s.undoes ? or(eq(cashLine.id, s.undoes), eq(cashLine.covers, s.undoes)) : undefined,
  );
  // An empty source would match every line of the shop.
  if (!where) throw new Error('a source names at least one thing');
  return where;
}

/** UPI or card: the account the source's line of the same way went to, else the branch's account now. */
export async function accountFor(tx: Tx, shopId: string, branchId: string, way: 'upi' | 'card', source?: Source): Promise<string> {
  if (source) {
    const [line] = await tx
      .select({ accountId: cashLine.accountId })
      .from(cashLine)
      .where(and(eq(cashLine.shopId, shopId), eq(cashLine.way, way), isNotNull(cashLine.accountId), of(source)))
      .orderBy(asc(cashLine.seq))
      .limit(1);
    if (line) return line.accountId!;
  }
  const [b] = await tx.select({ upi: branch.upiAccountId, card: branch.cardAccountId }).from(branch).where(and(eq(branch.shopId, shopId), eq(branch.id, branchId)));
  return b![way];
}

// When the thing that moved money was recorded, for one with no lines: a bill or an udhaar payment.
async function madeAt(tx: Tx, s: Source): Promise<string | undefined> {
  const from = s.billId ? { table: bill, id: s.billId } : s.entryId ? { table: customerEntry, id: s.entryId } : null;
  if (!from) return undefined;
  const [row] = await tx.select({ at: sql<string>`${utc(from.table.createdAt)}` }).from(from.table).where(and(eq(from.table.shopId, sql`nullif(current_setting('app.shop_id', true), '')::uuid`), eq(from.table.id, from.id)));
  return row?.at;
}

/**
 * For something put right (a cancel, a reversal, an undo): whether the opposite cash line is to be taken back out of the
 * balance. Nothing is asked where the drawer was never counted or is archived (postLines covers every line there), where
 * the original's cash still moves the open period's balance, or where it has no cash and was recorded after the last
 * count. Otherwise a count covered it, or it was itself "already counted": the answer is needed.
 * Throws CASH_QUESTION { lastCountAt }.
 */
export async function coverOfUndo(tx: Tx, drawer: Drawer, original: Source | null, answer: 'now' | 'wrong' | undefined): Promise<boolean> {
  if (drawer.counts === 0 || drawer.archived) return false;
  if (original) {
    const lines = await tx
      .select({ accountId: cashLine.accountId, period: cashLine.period, amount: cashLine.amount, at: sql<string>`${utc(cashLine.createdAt)}` })
      .from(cashLine)
      .where(of(original));
    const cash = lines.filter((l) => l.accountId === null);
    if (cash.reduce((sum, l) => (l.period === drawer.counts ? sum + paise(l.amount) : sum), 0n) !== 0n) return false;
    if (cash.length === 0) {
      const at = lines[0]?.at ?? (await madeAt(tx, original));
      if (at !== undefined && at > drawer.lastCountAt!) return false;
    }
  }
  if (answer === undefined) throw new AppError('CASH_QUESTION', undefined, { lastCountAt: drawer.lastCountAt });
  return answer === 'wrong';
}
