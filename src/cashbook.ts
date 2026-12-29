// The cash book's lines. postLines is the only thing that writes them, always in the transaction of their source.
// A drawer is a branch. Whoever writes a cash line holds a shared lock on the drawer until commit, and a count takes it
// exclusively, so each line belongs to exactly one count. The lock order: ..., customer rows, drawers by branch id,
// number counters last. An advisory lock, because a waiting count must not be overtaken by later sales.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, gte, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import type { Tx } from './db/client.ts';
import { bill, branch, cashLine, customerEntry, shop } from './db/schema.ts';
import { balanceOfDrawer, DAYS_BACK, type LineKind } from './shared/cashbook.ts';
import { formatSignedMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { hasPermission, type Access } from './shared/permissions.ts';
import { todayIn } from './shared/stock-rules.ts';
import { paise } from './customers.ts';

export type Way = 'cash' | 'upi' | 'card' | 'transfer' | 'cheque';
/** What a line belongs to. To accountFor and coverOfUndo, `undoes` names a line itself (and its "already counted" one). */
export type Source = Partial<{ billId: string; returnId: string; entryId: string; expenseId: string; countNo: number; checkId: string; moveId: string; undoes: string; supplierPaymentId: string; supplierReturnId: string; staffPaymentId: string; assetSaleId: string; sinceSeq: bigint }>;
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
export type Drawer = { branchId: string; branchName: string; counts: number; lastCountAt: string | null; archived: boolean };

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
      select b.id, b.name, b.archived_at is not null as archived, count(c.no)::int as counts, ${utc(sql`max(c.created_at)`)} as last
      from branch b left join cash_count c on c.shop_id = b.shop_id and c.branch_id = b.id
      where b.shop_id = ${shopId}::uuid and b.id in (${list}) group by b.id`);
    for (const r of rows) held.set(r.id as string, { branchId: r.id as string, branchName: r.name as string, counts: r.counts as number, lastCountAt: r.last as string | null, archived: r.archived as boolean });
  }
  return new Map(branchIds.map((id) => [id, held.get(id)!]));
}

/** A drawer never counted has nothing that could cover; an archived one stays empty. */
export const isCovered = (drawer: Drawer, covered: boolean | undefined): boolean => drawer.archived || (covered === true && drawer.counts > 0);

/** What the activity log adds when something put right leaves the drawer's balance as it was. */
export const unchangedNote = (drawer: Drawer | null, covered: boolean | undefined): string =>
  drawer && isCovered(drawer, covered) ? ` ${drawer.archived ? 'The branch is archived' : 'Entered wrong'}: the drawer's balance is unchanged.` : '';

// The answer to when the cash moved is about one drawer, which need not be the active branch's: it is named.
const askCash = ({ lastCountAt, branchId, branchName }: Drawer) => new AppError('CASH_QUESTION', undefined, { lastCountAt, branchId, branchName });

/** A bill cancelled as "entered wrong": its cash was never handed back, as the line covering the cancel's cash line says. */
export const noCashBack = (shopId: string, billId: SQL): SQL<boolean> => sql<boolean>`exists (select 1 from cash_line c
  join cash_line l on l.shop_id = c.shop_id and l.id = c.covers where c.shop_id = ${shopId}::uuid and l.bill_id = ${billId} and l.kind = 'cancel')`;

/**
 * A form says which count it saw (`seen`: null for never counted; left out, nothing is asked). Once the drawer has been
 * counted again, when the cash moved has to be answered for that count. Throws CASH_QUESTION { lastCountAt, branchId, branchName }.
 */
export function checkSeenCount(drawer: Drawer, seen: string | null | undefined): void {
  if (seen === undefined || drawer.archived || seen === drawer.lastCountAt) return;
  throw askCash(drawer);
}

export async function shopToday(tx: Tx, shopId: string): Promise<string> {
  const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
  return todayIn(s!.timezone);
}

/** The day money moved, for an entry made by hand: today or up to DAYS_BACK days back. */
export function checkDay(today: string, day: string): void {
  const back = (Date.parse(today) - Date.parse(day)) / 86_400_000;
  if (back < 0 || back > DAYS_BACK) throw new AppError('VALIDATION', `For the day the money moved, choose today or a day in the last ${DAYS_BACK} days.`);
}

export async function accountBalance(tx: Tx, shopId: string, accountId: string): Promise<bigint> {
  const [row] = await tx
    .select({ sum: sql<string>`coalesce(sum(${cashLine.amount}), 0)::text` })
    .from(cashLine)
    .where(and(eq(cashLine.shopId, shopId), eq(cashLine.accountId, accountId)));
  return paise(row!.sum);
}

// The drawer by the book: what the last count found and the open period. Null before the first count. One statement, so
// that a count saved meanwhile cannot fall between its parts.
export async function drawerNow(tx: Tx, shopId: string, branchId: string) {
  const { rows } = await tx.execute(sql`
    with last as (select no, counted, created_at from cash_count where shop_id = ${shopId}::uuid and branch_id = ${branchId}::uuid order by no desc limit 1)
    select last.counted::text as start, ${utc(sql`last.created_at`)} as since, l.kind, sum(l.amount)::text as amount
    from last left join cash_line l on l.shop_id = ${shopId}::uuid and l.branch_id = ${branchId}::uuid and l.account_id is null and l.period = last.no
      -- A cancel entered wrong gave nothing back: it and its "already counted" line are not money moved.
      and not exists (select 1 from cash_line c where c.shop_id = l.shop_id and ((l.kind = 'cancel' and c.covers = l.id) or (c.id = l.covers and c.kind = 'cancel')))
    group by last.counted, last.created_at, l.kind, sign(l.amount)
    order by l.kind, sign(l.amount) desc`);
  if (rows.length === 0) return null;
  const sums = (rows as Record<string, any>[]).filter((r) => r.kind !== null).map((r) => ({ kind: r.kind as LineKind, amount: r.amount as string }));
  const start = rows[0]!.start as string;
  const moved = sums.reduce((sum, s) => sum + paise(s.amount), 0n);
  return { since: rows[0]!.since as string, start, sums, balance: formatSignedMoney(balanceOfDrawer(paise(start), moved)) };
}

/** Whether a drawer or account this person may see the balance of is now below zero. A drawer never counted has none. */
export async function belowZero(tx: Tx, user: Access, shopId: string, places: { branchId: string; accountId: string | null }[]): Promise<boolean> {
  for (const p of places) {
    if (p.accountId === null) {
      if (!hasPermission(user, 'cashbook.view')) continue;
      const drawer = await drawerNow(tx, shopId, p.branchId);
      if (drawer && paise(drawer.balance) < 0n) return true;
    } else if (hasPermission(user, 'cashbook.bank') && (await accountBalance(tx, shopId, p.accountId)) < 0n) return true;
  }
  return false;
}

/** Writes the lines, in their order, and returns their ids. Nothing of 0; a covered cash line gets its opposite, "already counted". */
export async function postLines(tx: Tx, a: { shopId: string; actor: { id: string; name: string } }, lines: NewLine[]): Promise<string[]> {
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
  return rows.map((r) => r.id);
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
    s.supplierPaymentId ? eq(cashLine.supplierPaymentId, s.supplierPaymentId) : undefined,
    s.supplierReturnId ? eq(cashLine.supplierReturnId, s.supplierReturnId) : undefined,
    s.assetSaleId ? eq(cashLine.assetSaleId, s.assetSaleId) : undefined,
    s.undoes ? or(eq(cashLine.id, s.undoes), eq(cashLine.covers, s.undoes)) : undefined,
    s.staffPaymentId ? eq(cashLine.staffPaymentId, s.staffPaymentId) : undefined,
    // Only narrows one of the above: lines from there on.
    s.sinceSeq ? gte(cashLine.seq, s.sinceSeq) : undefined,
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
 * Throws CASH_QUESTION { lastCountAt, branchId, branchName }.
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
  if (answer === undefined) throw askCash(drawer);
  return answer === 'wrong';
}
