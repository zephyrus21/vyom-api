// The cash book's own routes: the drawer and its counts, money put in, taken out and moved by hand, and the bank
// accounts. Lines are written only by postLines (../cashbook.ts).
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { ROW_LOCK } from '../auth/credentials.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import {
  accountBalance, belowZero, checkDay, checkSeenCount, coverOfUndo, drawerKey, drawerNow, isCovered, lockDrawers, postLines, shopToday, utc,
  type Drawer, type NewLine,
} from '../cashbook.ts';
import { paise } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { bankCheck, branch, cashCount, cashLine, moneyAccount } from '../db/schema.ts';
import { once } from '../request-key.ts';
import { countResult, type LineKind } from '../shared/cashbook.ts';
import {
  banksResponse,
  cashHereResponse,
  checkBody,
  checkResponse,
  countBody,
  countDetailResponse,
  countResponse,
  countRow,
  countsQuery,
  countsResponse,
  differenceBody,
  drawerResponse,
  laterNoteBody,
  linesBody,
  linesResponse,
  moneyBody,
  MONEY_IN_KINDS,
  moveBody,
  undoBody,
  writtenResponse,
  type CashLineRow,
  type Place,
} from '../shared/cashbook-schemas.ts';
import { formatMoney, formatSignedMoney, parseMoney } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, type PermissionKey } from '../shared/permissions.ts';
import type { Actor } from '../shared/staff-rules.ts';
import { todayIn } from '../shared/stock-rules.ts';

const params = z.object({ id: z.string() });
const countParams = z.object({ no: z.string() });
const PAGE = 50;
// The most lines of one period that come with a count.
const PERIOD_LINES = 500;
const HERE_KEYS: PermissionKey[] = [
  'cashbook.view', 'cashbook.entry', 'cashbook.close', 'cashbook.bank', 'expense.view', 'expense.create', 'expense.pay', 'expense.cancel', 'credit.receive',
  // Paying staff or suppliers, and money back from a supplier: their forms need the accounts and the last count.
  'salary.pay', 'advance.approve', 'purchases.pay', 'purchases.return',
];
// The kinds written by hand, which are the ones that can be undone here. For the others: where to put them right.
const HAND: ReadonlySet<string> = new Set(['owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move']);
const PUT_RIGHT: Partial<Record<LineKind, string>> = {
  bill: 'This was written by its bill. Cancel or return the bill to put it right.',
  cancel: 'This was written by cancelling a bill, and stays with it.',
  return: 'This was written by a return, and stays with it.',
  payment: "This was written by a payment. Reverse it on the customer's account.",
  reversal: "This was written by reversing a payment. Record the payment again on the customer's account.",
  refund: 'This was written by handing credit back, and stays with it.',
  expense: 'This was written by an expense. Cancel the expense to put it right.',
  expense_undone: 'This was written by cancelling an expense. Record the expense again.',
  supplier: 'This was written by a payment to a supplier. Undo the payment to put it right.',
  supplier_undone: 'This was written by undoing a payment to a supplier. Record the payment again.',
  supplier_back: 'This was written by money a supplier gave back for returned goods. Undo it on the purchase to put it right.',
  supplier_back_undone: 'This was written by an undo on a return to a supplier. Record the money again on the purchase.',
  staff_pay: 'This was written by paying someone. Undo the payment to put it right.',
  staff_pay_undone: 'This was written by undoing a payment to someone. Record the payment again.',
  staff_advance: 'This was written by giving an advance. Undo the advance to put it right.',
  staff_advance_undone: 'This was written by undoing an advance. Give the advance again.',
  staff_back: 'This was written by an advance paid back. Undo it to put it right.',
  staff_back_undone: 'This was written by undoing an advance paid back. Record it again.',
  asset_sold: 'This was written by selling an asset. Undo the sale on the asset to put it right.',
  asset_sold_undone: 'This was written by undoing the sale of an asset. Record the sale again.',
  start: "A count can't be undone. Count the drawer again.",
  count: "A count can't be undone. Count the drawer again.",
  bank_difference: 'This came from a bank check. Check the account again to put it right.',
  undo: "An undo can't be undone. Record the money again.",
  already_counted: 'This belongs to the line above it. Undo that line.',
};

const invalid = (message: string) => new AppError('VALIDATION', message);
const UNDONE = 'This was already undone. Reload the page to see it.';

function requireAny(req: FastifyRequest, keys: PermissionKey[]): void {
  if (!keys.some((key) => hasPermission(req.shop.user, key))) throw new AppError('FORBIDDEN');
}
const idOr404 = (raw: string): string => {
  if (!z.uuid().safeParse(raw).success) throw new AppError('NOT_FOUND');
  return raw.toLowerCase();
};

// ─── Reading lines ──────────────────────────────────────────────────────────

/**
 * The lines with what each belongs to, as this person may see them: `where` is a condition on the cash_line `l`. The
 * reports read it too, so that whose pay a line is is decided in one place.
 */
export function lineQuery(user: Actor, shopId: string, where: SQL, order: SQL): SQL {
  // Whose pay a line is: with salary.view, an advance's also with advance.view, and only of one's own branches' people.
  const named = (['salary.view', 'advance.view'] as const).filter((key) => hasPermission(user, key));
  const reached = [...user.branchIds, ...user.archivedBranchIds];
  const whose =
    named.length === 0 || (user.role !== 'Owner' && reached.length === 0)
      ? sql`false`
      : sql.join(
          [
            named[0] === 'salary.view' ? sql`true` : sql`st.kind in ('advance', 'back')`,
            ...(user.role === 'Owner' ? [] : [sql`pe.branch_id in (${sql.join(reached.map((id) => sql`${id}::uuid`), sql`, `)})`]),
          ],
          sql` and `,
        );
  return sql`
    select l.seq, case when ${whose} then pe.id end as person_id, l.id, l.branch_id, br.name as branch_name, l.account_id, a.name as account_name, l.amount::text as amount, l.way, l.kind,
      l.on_date::text as on_date, ${utc(sql`l.created_at`)} as at, l.actor_name,
      -- An expense's lines carry no words of their own: the expense says what it was.
      coalesce(nullif(l.note, ''), nullif(x.payee, ''), x.note, s.name, case when ${whose} then pe.name end, ${hasPermission(user, 'assets.view') ? sql`ast.name` : sql`null`}, '') as note, coalesce(b.number, r.number, e.receipt_no, x.number, sp.number, sr.number, st.number, 'A-' || lpad(ast.no::text, greatest(4, length(ast.no::text)), '0')) as ref,
      l.bill_id, l.return_id, l.entry_id, e.customer_id, l.expense_id, l.supplier_payment_id, l.staff_payment_id, l.count_no, l.check_id, l.move_id, l.undoes, l.covers,
      exists (select 1 from cash_line u where u.shop_id = l.shop_id and u.undoes = l.id) as undone,
      -- The drawers a move touches: undoing it needs each of them.
      array(select m.branch_id from cash_line m where m.shop_id = l.shop_id and m.move_id = l.move_id and m.kind = 'move' and m.account_id is null) as move_drawers
    from cash_line l
    join branch br on br.shop_id = l.shop_id and br.id = l.branch_id
    left join money_account a on a.shop_id = l.shop_id and a.id = l.account_id
    left join bill b on b.shop_id = l.shop_id and b.id = l.bill_id
    left join bill_return r on r.shop_id = l.shop_id and r.id = l.return_id
    left join customer_entry e on e.shop_id = l.shop_id and e.id = l.entry_id
    left join expense x on x.shop_id = l.shop_id and x.id = l.expense_id
    left join asset_sale sale on sale.shop_id = l.shop_id and sale.id = l.asset_sale_id
    left join asset ast on ast.shop_id = sale.shop_id and ast.id = sale.asset_id
    left join supplier_payment sp on sp.shop_id = l.shop_id and sp.id = l.supplier_payment_id
    left join supplier_return sr on sr.shop_id = l.shop_id and sr.id = l.supplier_return_id
    left join staff_payment st on st.shop_id = l.shop_id and st.id = l.staff_payment_id
    left join person pe on pe.shop_id = l.shop_id and pe.id = st.person_id
    left join purchase pu on pu.shop_id = sr.shop_id and pu.id = sr.purchase_id
    left join supplier s on s.shop_id = l.shop_id and s.id = coalesce(sp.supplier_id, pu.supplier_id)
    where l.shop_id = ${shopId}::uuid and ${where}
    order by ${order}`;
}

// Newest day first.
async function lineRows(tx: Tx, user: Actor, shopId: string, where: SQL, limit: number): Promise<CashLineRow[]> {
  const { rows } = await tx.execute(sql`${lineQuery(user, shopId, where, sql`l.on_date desc, l.seq desc`)} limit ${limit}`);
  const mayUndo = hasPermission(user, 'cashbook.entry');
  const theirs = new Set([...user.branchIds, ...user.archivedBranchIds]);
  return (rows as Record<string, any>[]).map((r) => ({
    id: r.id,
    branchId: r.branch_id,
    branchName: r.branch_name,
    accountId: r.account_id,
    accountName: r.account_name,
    amount: r.amount,
    way: r.way,
    kind: r.kind,
    onDate: r.on_date,
    at: r.at,
    by: r.actor_name,
    note: r.note,
    ref: r.ref,
    billId: r.bill_id,
    returnId: r.return_id,
    entryId: r.entry_id,
    customerId: r.customer_id,
    expenseId: r.expense_id,
    supplierPaymentId: r.supplier_payment_id,
    staffPaymentId: r.staff_payment_id,
    personId: r.person_id,
    countNo: r.count_no,
    checkId: r.check_id,
    moveId: r.move_id,
    undoes: r.undoes,
    undone: r.undone,
    covers: r.covers,
    canUndo: mayUndo && HAND.has(r.kind) && !r.undone && (r.move_drawers as string[]).every((id) => theirs.has(id)),
  }));
}

const sumOf = (lines: { amount: string }[]): bigint => lines.reduce((s, l) => s + paise(l.amount), 0n);

// The balance of each line's place (a drawer, or an account in the whole shop) up to and with the line, in the table's
// order. Null for a drawer line before its start, and for an account the person may not see the balance of.
// ponytail: reads the whole history of the page's places; keep a running balance per day if that gets slow.
async function balancesOf(tx: Tx, user: Actor, shopId: string, rows: CashLineRow[]): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  if (rows.length === 0) return found;
  const accounts = [...new Set(rows.flatMap((r) => (r.accountId !== null && hasPermission(user, 'cashbook.bank') ? [r.accountId] : [])))];
  const branches = [...new Set(rows.flatMap((r) => (r.accountId === null ? [r.branchId] : [])))];
  const places = [
    ...(accounts.length ? [sql`l.account_id in (${sql.join(accounts.map((id) => sql`${id}::uuid`), sql`, `)})`] : []),
    ...(branches.length ? [sql`(l.account_id is null and l.branch_id in (${sql.join(branches.map((id) => sql`${id}::uuid`), sql`, `)}))`] : []),
  ];
  if (places.length === 0) return found;
  const { rows: balances } = await tx.execute(sql`
    select b.id, case when b.account_id is not null or b.started then b.balance::text end as balance from (
      select l.id, l.account_id, sum(l.amount) over w as balance, bool_or(l.kind = 'start') over w as started
      from cash_line l
      where l.shop_id = ${shopId}::uuid and (${sql.join(places, sql` or `)})
      window w as (partition by l.account_id, case when l.account_id is null then l.branch_id end order by l.on_date, l.seq)
    ) b where b.id in (${sql.join(rows.map((r) => sql`${r.id}::uuid`), sql`, `)})`);
  for (const r of balances as { id: string; balance: string | null }[]) found.set(r.id, r.balance);
  return found;
}

// ─── Counts ─────────────────────────────────────────────────────────────────

// Without cashbook.view, a person sees only their own counts.
const ownOnly = (user: Actor, shopId: string, branchId: string): SQL =>
  and(eq(cashCount.shopId, shopId), eq(cashCount.branchId, branchId), hasPermission(user, 'cashbook.view') ? undefined : eq(cashCount.actor, user.id))!;

const countColumns = {
  no: cashCount.no,
  at: sql<string>`${utc(cashCount.createdAt)}`,
  by: cashCount.actorName,
  actor: cashCount.actor,
  expected: cashCount.expected,
  counted: cashCount.counted,
  difference: cashCount.difference,
  note: cashCount.note,
  laterNote: cashCount.laterNote,
};
type CountSelected = {
  no: number; at: string; by: string; actor: string | null; expected: string | null; counted: string; difference: string; note: string; laterNote: string | null;
};
const toCountRow = ({ actor, ...row }: CountSelected, userId: string) => ({ ...row, mine: actor === userId });

async function oneCount(tx: Tx, user: Actor, shopId: string, branchId: string, raw: string) {
  const no = /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : null;
  if (no === null) throw new AppError('NOT_FOUND');
  const [row] = await tx.select(countColumns).from(cashCount).where(and(ownOnly(user, shopId, branchId), eq(cashCount.no, no)));
  if (!row) throw new AppError('NOT_FOUND');
  return toCountRow(row, user.id);
}

// What the count before found, and what the book recorded from then to this count.
async function startOf(tx: Tx, shopId: string, branchId: string, no: number, expected: string | null) {
  if (expected === null) return { start: null, moved: null };
  const [before] = await tx
    .select({ counted: cashCount.counted })
    .from(cashCount)
    .where(and(eq(cashCount.shopId, shopId), eq(cashCount.branchId, branchId), eq(cashCount.no, no - 1)));
  return { start: before!.counted, moved: formatSignedMoney(paise(expected) - paise(before!.counted)) };
}

const drawerLines = (branchId: string, period: number): SQL => sql`l.branch_id = ${branchId}::uuid and l.account_id is null and l.period = ${period}`;

// ─── Writing by hand ────────────────────────────────────────────────────────

// The lines just written, in their order, and whether they left a balance below zero.
async function answerOf(tx: Tx, user: Actor, shopId: string, ids: string[]) {
  const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  const lines = (await lineRows(tx, user, shopId, sql`l.id in (${list})`, ids.length)).reverse();
  return { lines, belowZero: await belowZero(tx, user, shopId, lines) };
}

// An account money is put into or taken from by hand. One that was put away takes only what brings it back towards zero.
async function useAccount(tx: Tx, shopId: string, id: string, amount: bigint): Promise<void> {
  const [a] = await tx
    .select({ name: moneyAccount.name, archivedAt: moneyAccount.archivedAt })
    .from(moneyAccount)
    .where(and(eq(moneyAccount.shopId, shopId), eq(moneyAccount.id, id)));
  if (!a) throw new AppError('NOT_FOUND');
  if (a.archivedAt === null) return;
  const balance = await accountBalance(tx, shopId, id);
  if (balance === 0n || balance > 0n === amount > 0n) throw invalid(`${a.name} was put away. Choose another account.`);
}

// Another drawer must be of a branch the person works in; closed, only the Owner touches it.
async function checkDrawer(tx: Tx, actor: Actor, shopId: string, id: string, archivedToo = false): Promise<void> {
  const mine = actor.branchIds.includes(id) || (archivedToo && actor.archivedBranchIds.includes(id));
  const [b] = mine ? await tx.select({ isOpen: branch.isOpen, archivedAt: branch.archivedAt }).from(branch).where(and(eq(branch.shopId, shopId), eq(branch.id, id))) : [];
  if (!b) throw new AppError('NOT_FOUND');
  if (!b.isOpen && b.archivedAt === null && actor.role !== 'Owner') throw new AppError('BRANCH_CLOSED');
}

const coveredNote = 'as cash from before the last count: the balance of that drawer is unchanged';

export function cashbookRoutes(app: App): void {
  const read = { access: 'shop', branch: true } as const;

  app.get('/cashbook/here', { config: read, schema: { response: { 200: cashHereResponse } } }, async (req) => {
    requireAny(req, HERE_KEYS);
    const { shopId, user } = req.shop;
    const branchId = req.branchId;
    return withShop(shopId, async (tx) => {
      // Live accounts, and ones put away that a late line reached.
      const { rows } = await tx.execute(sql`
        select a.id, a.name, a.archived_at is not null as archived from money_account a
        where a.shop_id = ${shopId}::uuid and (a.archived_at is null
          or coalesce((select sum(l.amount) from cash_line l where l.shop_id = a.shop_id and l.account_id = a.id), 0) <> 0)
        order by a.created_at, a.id`);
      const [b] = await tx.select({ upi: branch.upiAccountId, card: branch.cardAccountId }).from(branch).where(and(eq(branch.shopId, shopId), eq(branch.id, branchId)));
      const [last] = await tx
        .select({ at: sql<string>`${utc(cashCount.createdAt)}` })
        .from(cashCount)
        .where(and(eq(cashCount.shopId, shopId), eq(cashCount.branchId, branchId)))
        .orderBy(desc(cashCount.no))
        .limit(1);
      const waiting = hasPermission(user, 'expense.pay')
        ? await tx.execute(sql`select count(*)::int as n from expense where shop_id = ${shopId}::uuid and branch_id = ${branchId}::uuid and state = 'waiting'`)
        : null;
      return {
        // The database's clock, which is the one that stamps the lines a count is compared with.
        now: (await tx.execute(sql`select ${utc(sql`clock_timestamp()`)} as now`)).rows[0]!.now as string,
        today: await shopToday(tx, shopId),
        lastCountAt: last?.at ?? null,
        accounts: rows as { id: string; name: string; archived: boolean }[],
        upiAccountId: b!.upi,
        cardAccountId: b!.card,
        ...(waiting ? { waitingExpenses: waiting.rows[0]!.n as number } : {}),
      };
    });
  });

  app.get('/cashbook/drawer', { config: read, schema: { response: { 200: drawerResponse } } }, async (req) => {
    requirePermission(req, 'cashbook.view');
    const { shopId } = req.shop;
    const drawer = await withShop(shopId, (tx) => drawerNow(tx, shopId, req.branchId));
    return drawer ? { counted: true as const, ...drawer } : { counted: false as const };
  });

  app.post('/cashbook/counts', { config: read, schema: { body: countBody, response: { 201: countResponse } } }, async (req, reply) => {
    const { shopId, user } = req.shop;
    const b = req.body;
    const result = await branchWrite(req, 'cashbook.close', (tx, actor, branchId) =>
      once(tx, shopId, b.requestKey, `POST /cashbook/counts ${user.id} ${branchId}`, async () => {
        // Alone on the drawer: waits for whoever is writing cash, and holds up later writers until this is saved.
        await tx.execute(sql`select pg_advisory_xact_lock(${drawerKey(branchId)})`);
        const { counts: period, archived } = (await lockDrawers(tx, shopId, [branchId])).get(branchId)!;
        // Archived while this waited for the drawer.
        if (archived) throw new AppError('BRANCH_NOT_ALLOWED');
        const { rows } = await tx.execute(sql`
          select (select counted from cash_count where shop_id = ${shopId}::uuid and branch_id = ${branchId}::uuid and no = ${period})::text as start,
            (select coalesce(sum(amount), 0) from cash_line where shop_id = ${shopId}::uuid and branch_id = ${branchId}::uuid and account_id is null and period = ${period})::text as moved`);
        const start = rows[0]!.start === null ? null : paise(rows[0]!.start as string);
        const counted = parseMoney(b.counted);
        const r = countResult(start, paise(rows[0]!.moved as string), counted);
        const no = period + 1;
        await tx.insert(cashCount).values({
          shopId,
          branchId,
          no,
          expected: r.expected === null ? null : formatSignedMoney(r.expected),
          counted: b.counted,
          difference: formatSignedMoney(r.difference),
          note: b.note,
          openedAt: new Date(b.openedAt),
          actor: actor.id,
          actorName: actor.name,
        });
        await postLines(tx, { shopId, actor: { id: actor.id, name: actor.name } }, [
          { branchId, accountId: null, amount: r.line, way: 'cash', kind: start === null ? 'start' : 'count', onDate: await shopToday(tx, shopId), note: b.note, source: { countNo: no } },
        ]);
        if (r.difference !== 0n) {
          const size = formatMoney(r.difference < 0n ? -r.difference : r.difference);
          await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'cashbook', notes: `Count ${no} of the drawer: ${size} ${r.difference < 0n ? 'missing' : 'extra'}.` });
        }
        const late = sql`${drawerLines(branchId, period)} and l.created_at > ${b.openedAt}::timestamptz and l.kind not in ('start', 'count')`;
        const after = await lineRows(tx, actor, shopId, late, PERIOD_LINES);
        const { rows: total } = await tx.execute(sql`select coalesce(sum(l.amount), 0)::text as n from cash_line l where l.shop_id = ${shopId}::uuid and ${late}`);
        const row = await oneCount(tx, actor, shopId, branchId, String(no));
        return {
          ...row,
          start: start === null ? null : formatSignedMoney(start),
          moved: start === null ? null : (rows[0]!.moved as string),
          after,
          afterSum: formatSignedMoney(paise(total[0]!.n as string)),
        };
      }),
    );
    return reply.code(201).send(result);
  });

  app.get('/cashbook/counts', { config: read, schema: { querystring: countsQuery, response: { 200: countsResponse } } }, async (req) => {
    requireAny(req, ['cashbook.view', 'cashbook.close']);
    const { shopId, user } = req.shop;
    const { before } = req.query;
    const rows = await withShop(shopId, (tx) =>
      tx
        .select(countColumns)
        .from(cashCount)
        .where(and(ownOnly(user, shopId, req.branchId), before === undefined ? undefined : sql`${cashCount.no} < ${before}`))
        .orderBy(desc(cashCount.no))
        .limit(PAGE + 1),
    );
    return { counts: rows.slice(0, PAGE).map((r) => toCountRow(r, user.id)), more: rows.length > PAGE };
  });

  app.get('/cashbook/counts/:no', { config: read, schema: { params: countParams, response: { 200: countDetailResponse } } }, async (req) => {
    requireAny(req, ['cashbook.view', 'cashbook.close']);
    const { shopId, user } = req.shop;
    const branchId = req.branchId;
    return withShop(shopId, async (tx) => {
      const row = await oneCount(tx, user, shopId, branchId, req.params.no);
      // Recorded after this count for the time before it: the lines an "already counted" line of its period takes back.
      const later = sql`${drawerLines(branchId, row.no)} and exists (select 1 from cash_line c where c.shop_id = l.shop_id and c.covers = l.id)`;
      const view = hasPermission(user, 'cashbook.view');
      const lines = view ? await lineRows(tx, user, shopId, drawerLines(branchId, row.no - 1), PERIOD_LINES + 1) : undefined;
      return {
        ...row,
        ...(await startOf(tx, shopId, branchId, row.no, row.expected)),
        later: await lineRows(tx, user, shopId, later, PERIOD_LINES),
        ...(lines ? { lines: lines.slice(0, PERIOD_LINES), moreLines: lines.length > PERIOD_LINES } : {}),
      };
    });
  });

  app.post('/cashbook/counts/:no/note', { config: read, schema: { params: countParams, body: laterNoteBody, response: { 200: countRow } } }, async (req) => {
    requireAny(req, ['cashbook.view', 'cashbook.close']);
    const { shopId } = req.shop;
    const right = hasPermission(req.shop.user, 'cashbook.close') ? 'cashbook.close' : 'cashbook.view';
    return branchWrite(req, right, async (tx, actor, branchId) => {
      const row = await oneCount(tx, actor, shopId, branchId, req.params.no);
      // Row-level security lets a count be updated only while it has no later note.
      const changed = await tx
        .update(cashCount)
        .set({ laterNote: req.body.note })
        .where(and(eq(cashCount.shopId, shopId), eq(cashCount.branchId, branchId), eq(cashCount.no, row.no)))
        .returning({ no: cashCount.no });
      if (changed.length === 0) throw invalid('This count already has its later note.');
      return { ...row, laterNote: req.body.note };
    });
  });

  app.post('/cashbook/lines/search', { config: read, schema: { body: linesBody, response: { 200: linesResponse } } }, async (req) => {
    requireAny(req, ['cashbook.view', 'cashbook.bank']);
    const { shopId, user } = req.shop;
    const branchId = req.branchId;
    const b = req.body;
    // One's own branch with cashbook.view; every bank line with cashbook.bank. A bank check's lines tell the account's
    // balance, so they are only for the latter.
    const visible = sql.join(
      [
        ...(hasPermission(user, 'cashbook.view') ? [sql`(l.branch_id = ${branchId}::uuid and l.check_id is null)`] : []),
        ...(hasPermission(user, 'cashbook.bank') ? [sql`l.account_id is not null`] : []),
      ],
      sql` or `,
    );
    const filters = [sql`(${visible})`];
    if (b.from) filters.push(sql`l.on_date >= ${b.from}`);
    if (b.to) filters.push(sql`l.on_date <= ${b.to}`);
    if (b.place === 'drawer') filters.push(sql`l.account_id is null and l.branch_id = ${branchId}::uuid`);
    else if (b.place === 'bank') filters.push(sql`l.account_id is not null`);
    else if (b.place) filters.push(sql`l.account_id = ${b.place}::uuid`);
    if (b.direction) filters.push(b.direction === 'in' ? sql`l.amount > 0` : sql`l.amount < 0`);
    if (b.kinds?.length) filters.push(sql`l.kind in (${sql.join(b.kinds.map((x) => sql`${x}`), sql`, `)})`);
    const where = sql.join(filters, sql` and `);
    return withShop(shopId, async (tx) => {
      let page = where;
      if (b.before) {
        const [cursor] = await lineRows(tx, user, shopId, sql`l.id = ${b.before}::uuid and (${visible})`, 1);
        if (!cursor) throw invalid('That page is out of date. Search again.');
        page = sql`${where} and (l.on_date, l.seq) < (select on_date, seq from cash_line where id = ${b.before}::uuid)`;
      }
      const rows = await lineRows(tx, user, shopId, page, PAGE + 1);
      const shown = rows.slice(0, PAGE);
      const balances = await balancesOf(tx, user, shopId, shown);
      const { rows: totals } = await tx.execute(sql`
        select coalesce(sum(l.amount) filter (where l.amount > 0), 0.00)::text as in, coalesce(sum(l.amount) filter (where l.amount < 0), 0.00)::text as out
        from cash_line l where l.shop_id = ${shopId}::uuid and ${where}`);
      // This branch's sales and expenses, of the dates only.
      let sales: string | null = null;
      let expenses: string | null = null;
      if (hasPermission(user, 'cashbook.view')) {
        const period = sql.join(
          [sql`l.shop_id = ${shopId}::uuid`, sql`l.branch_id = ${branchId}::uuid`, ...(b.from ? [sql`l.on_date >= ${b.from}`] : []), ...(b.to ? [sql`l.on_date <= ${b.to}`] : [])],
          sql` and `,
        );
        const { rows: sums } = await tx.execute(sql`
          select coalesce(sum(l.amount) filter (where l.kind in ('bill', 'cancel', 'return')), 0.00)::text as sales,
            (-coalesce(sum(l.amount) filter (where l.kind in ('expense', 'expense_undone')), 0.00))::text as expenses
          from cash_line l where ${period}`);
        sales = formatSignedMoney(paise(sums[0]!.sales as string));
        expenses = formatSignedMoney(paise(sums[0]!.expenses as string));
      }
      return {
        lines: shown.map((r) => ({ ...r, balance: balances.get(r.id) ?? null })),
        more: rows.length > PAGE,
        totalIn: formatSignedMoney(paise(totals[0]!.in as string)),
        totalOut: formatSignedMoney(paise(totals[0]!.out as string)),
        sales,
        expenses,
      };
    });
  });

  app.post('/cashbook/money', { config: read, schema: { body: moneyBody, response: { 201: writtenResponse } } }, async (req, reply) => {
    const { shopId, user } = req.shop;
    const b = req.body;
    const result = await branchWrite(req, 'cashbook.entry', (tx, actor, branchId) =>
      once(tx, shopId, b.requestKey, `POST /cashbook/money ${user.id} ${branchId}`, async () => {
        if (b.kind === 'other_in' && b.note === '') throw invalid('Say in the note what this money is.');
        checkDay(await shopToday(tx, shopId), b.date);
        const amount = MONEY_IN_KINDS.includes(b.kind) ? parseMoney(b.amount) : -parseMoney(b.amount);
        let drawer: Drawer | null = null;
        if (b.accountId === null) {
          drawer = (await lockDrawers(tx, shopId, [branchId])).get(branchId)!;
          checkSeenCount(drawer, b.lastCountAt);
        } else await useAccount(tx, shopId, b.accountId, amount);
        const covered = b.cash === 'before';
        const ids = await postLines(tx, { shopId, actor: { id: actor.id, name: actor.name } }, [
          { branchId, accountId: b.accountId, amount, way: drawer ? 'cash' : 'transfer', kind: b.kind, onDate: b.date, note: b.note, source: {}, covered },
        ]);
        if (drawer && isCovered(drawer, covered)) {
          await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'cashbook', notes: `Recorded ${b.amount} ${amount > 0n ? 'put in' : 'taken out'} ${coveredNote}.` });
        }
        return answerOf(tx, actor, shopId, ids);
      }),
    );
    return reply.code(201).send(result);
  });

  app.post('/cashbook/moves', { config: read, schema: { body: moveBody, response: { 201: writtenResponse } } }, async (req, reply) => {
    const { shopId, user } = req.shop;
    const b = req.body;
    const result = await branchWrite(req, 'cashbook.entry', (tx, actor, branchId) =>
      once(tx, shopId, b.requestKey, `POST /cashbook/moves ${user.id} ${branchId}`, async () => {
        const key = (p: Place) => ('branchId' in p ? `b ${p.branchId}` : `a ${p.accountId}`).toLowerCase();
        if (key(b.from) === key(b.to)) throw invalid('Choose two different places to move the money between.');
        checkDay(await shopToday(tx, shopId), b.date);
        const amount = parseMoney(b.amount);
        const ends = [
          { place: b.from, amount: -amount, covered: b.cashFrom === 'before' },
          { place: b.to, amount, covered: b.cashTo === 'before' },
        ];
        for (const end of ends) {
          if ('branchId' in end.place) await checkDrawer(tx, actor, shopId, end.place.branchId.toLowerCase());
          else await useAccount(tx, shopId, end.place.accountId, end.amount);
        }
        const drawers = await lockDrawers(tx, shopId, ends.flatMap((e) => ('branchId' in e.place ? [e.place.branchId.toLowerCase()] : [])));
        // The form saw this branch's count only.
        const here = drawers.get(branchId);
        if (here) checkSeenCount(here, b.lastCountAt);
        const moveId = randomUUID();
        const lines: NewLine[] = ends.map((e) => ({
          branchId: 'branchId' in e.place ? e.place.branchId.toLowerCase() : branchId,
          accountId: 'accountId' in e.place ? e.place.accountId : null,
          amount: e.amount,
          way: 'branchId' in e.place ? 'cash' : 'transfer',
          kind: 'move',
          onDate: b.date,
          note: b.note,
          source: { moveId },
          covered: e.covered,
        }));
        const ids = await postLines(tx, { shopId, actor: { id: actor.id, name: actor.name } }, lines);
        if (lines.some((l) => l.accountId === null && isCovered(drawers.get(l.branchId)!, l.covered))) {
          await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'cashbook', notes: `Recorded a move of ${b.amount} ${coveredNote}.` });
        }
        return answerOf(tx, actor, shopId, ids);
      }),
    );
    return reply.code(201).send(result);
  });

  app.post('/cashbook/lines/:id/undo', { config: read, schema: { params, body: undoBody, response: { 201: writtenResponse } } }, async (req, reply) => {
    requirePermission(req, 'cashbook.entry');
    const { shopId, user } = req.shop;
    const id = idOr404(req.params.id);
    const b = req.body;
    const run = () =>
      branchWrite(req, 'cashbook.entry', (tx, actor, branchId) =>
        once(tx, shopId, b.requestKey, `POST /cashbook/lines/undo ${user.id} ${branchId} ${id}`, async () => {
          const [line] = await tx.select().from(cashLine).where(and(eq(cashLine.shopId, shopId), eq(cashLine.id, id)));
          // This branch's, or a bank line for whoever sees those.
          if (!line || (line.branchId !== branchId && !(line.accountId !== null && hasPermission(actor, 'cashbook.bank')))) throw new AppError('NOT_FOUND');
          if (!HAND.has(line.kind)) throw invalid(PUT_RIGHT[line.kind as LineKind]!);
          const both = line.moveId
            ? await tx.select().from(cashLine).where(and(eq(cashLine.shopId, shopId), eq(cashLine.moveId, line.moveId), eq(cashLine.kind, 'move'))).orderBy(cashLine.seq)
            : [line];
          const inDrawer = both.filter((l) => l.accountId === null);
          for (const l of inDrawer) if (l.branchId !== branchId) await checkDrawer(tx, actor, shopId, l.branchId, true);
          const drawers = await lockDrawers(tx, shopId, inDrawer.map((l) => l.branchId));
          const undone = await tx.execute(
            sql`select 1 from cash_line where shop_id = ${shopId}::uuid and undoes in (${sql.join(both.map((l) => sql`${l.id}::uuid`), sql`, `)}) limit 1`,
          );
          if (undone.rows.length > 0) throw invalid(UNDONE);
          const today = await shopToday(tx, shopId);
          const lines: NewLine[] = [];
          let unchanged = false;
          for (const l of both) {
            const drawer = l.accountId === null ? drawers.get(l.branchId)! : null;
            const covered = drawer !== null && (await coverOfUndo(tx, drawer, { undoes: l.id }, b.cashBack));
            unchanged ||= drawer !== null && isCovered(drawer, covered);
            lines.push({
              branchId: l.accountId === null ? l.branchId : branchId,
              accountId: l.accountId,
              amount: -paise(l.amount),
              way: l.way as NewLine['way'],
              kind: 'undo',
              onDate: today,
              note: b.reason,
              source: { undoes: l.id, ...(l.moveId ? { moveId: l.moveId } : {}) },
              covered,
            });
          }
          const ids = await postLines(tx, { shopId, actor: { id: actor.id, name: actor.name } }, lines);
          const amount = paise(line.amount);
          // The reason may name a person, so it stays on the line.
          const tail = unchanged ? " The drawer's balance is unchanged." : '';
          await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'cashbook', notes: `Undid a cash book entry of ${formatMoney(amount < 0n ? -amount : amount)}.${tail}` });
          return answerOf(tx, actor, shopId, ids);
        }),
      );
    try {
      return reply.code(201).send(await run());
    } catch (error) {
      // Two at the same moment: the index lets one through.
      throw uniqueViolation(error) === 'cash_line_shop_undoes_key' ? invalid(UNDONE) : error;
    }
  });

  // ─── Bank accounts ────────────────────────────────────────────────────────

  const checkColumns = {
    id: bankCheck.id,
    at: sql<string>`${utc(bankCheck.createdAt)}`,
    by: bankCheck.actorName,
    shown: bankCheck.shown,
    book: bankCheck.book,
    recorded: sql<boolean>`exists (select 1 from cash_line l where l.shop_id = "bank_check"."shop_id" and l.check_id = "bank_check"."id" and l.kind = 'bank_difference')`,
  };
  const toCheckRow = (r: { id: string; at: string; by: string; shown: string; book: string | null; recorded: boolean }) => ({
    ...r,
    difference: r.book === null ? null : formatSignedMoney(paise(r.shown) - paise(r.book)),
  });
  const checksOf = (tx: Tx, shopId: string, accountId: string) =>
    tx
      .select(checkColumns)
      .from(bankCheck)
      .where(and(eq(bankCheck.shopId, shopId), eq(bankCheck.accountId, accountId)))
      .orderBy(desc(bankCheck.createdAt), desc(bankCheck.id))
      .limit(1);
  // One check or difference at a time on an account. Lines of bills take a weaker lock on it, and are not held up.
  async function lockAccount(tx: Tx, shopId: string, id: string): Promise<void> {
    const [row] = await tx.select({ id: moneyAccount.id }).from(moneyAccount).where(and(eq(moneyAccount.shopId, shopId), eq(moneyAccount.id, id))).for(ROW_LOCK);
    if (!row) throw new AppError('NOT_FOUND');
  }

  app.get('/cashbook/banks', { config: { access: 'shop' }, schema: { response: { 200: banksResponse } } }, async (req) => {
    requirePermission(req, 'cashbook.bank');
    const { shopId } = req.shop;
    return withShop(shopId, async (tx) => {
      const { rows } = await tx.execute(sql`
        select a.id, a.name, a.archived_at is not null as archived, coalesce(l.sum, 0.00)::text as balance
        from money_account a
        left join (select account_id, sum(amount) as sum from cash_line where shop_id = ${shopId}::uuid and account_id is not null group by account_id) l
          on l.account_id = a.id
        where a.shop_id = ${shopId}::uuid and (a.archived_at is null or coalesce(l.sum, 0) <> 0)
        order by a.created_at, a.id`);
      const accounts = [];
      for (const a of rows as { id: string; name: string; archived: boolean; balance: string }[]) {
        const [last] = await checksOf(tx, shopId, a.id);
        accounts.push({ ...a, balance: formatSignedMoney(paise(a.balance)), lastCheck: last ? toCheckRow(last) : null });
      }
      return { accounts };
    });
  });

  app.post('/cashbook/banks/:id/checks', { config: read, schema: { params, body: checkBody, response: { 201: checkResponse } } }, async (req, reply) => {
    requirePermission(req, 'cashbook.bank');
    const { shopId, user } = req.shop;
    const accountId = idOr404(req.params.id);
    const b = req.body;
    const result = await branchWrite(req, 'cashbook.bank', (tx, actor, branchId) =>
      once(tx, shopId, b.requestKey, `POST /cashbook/banks/checks ${user.id} ${branchId} ${accountId}`, async () => {
        await lockAccount(tx, shopId, accountId);
        const book = await accountBalance(tx, shopId, accountId);
        const first = (await checksOf(tx, shopId, accountId)).length === 0;
        const by = { id: actor.id, name: actor.name };
        const [{ id }] = await tx
          .insert(bankCheck)
          .values({ shopId, accountId, branchId, shown: b.shown, book: first ? null : formatSignedMoney(book), actor: by.id, actorName: by.name, createdAt: sql`clock_timestamp()` })
          .returning({ id: bankCheck.id });
        // The first check says what the account starts with.
        if (first) {
          const amount = paise(b.shown) - book;
          await postLines(tx, { shopId, actor: by }, [{ branchId, accountId, amount, way: null, kind: 'start', onDate: await shopToday(tx, shopId), source: { checkId: id } }]);
        }
        const [check] = await checksOf(tx, shopId, accountId);
        return { check: toCheckRow(check!), balance: formatSignedMoney(await accountBalance(tx, shopId, accountId)) };
      }),
    );
    return reply.code(201).send(result);
  });

  app.post('/cashbook/checks/:id/difference', { config: read, schema: { params, body: differenceBody, response: { 201: checkResponse } } }, async (req, reply) => {
    requirePermission(req, 'cashbook.bank');
    const { shopId, user } = req.shop;
    const id = idOr404(req.params.id);
    const b = req.body;
    const result = await branchWrite(req, 'cashbook.bank', (tx, actor, branchId) =>
      once(tx, shopId, b.requestKey, `POST /cashbook/checks/difference ${user.id} ${branchId} ${id}`, async () => {
        const [found] = await tx.select({ accountId: bankCheck.accountId }).from(bankCheck).where(and(eq(bankCheck.shopId, shopId), eq(bankCheck.id, id)));
        if (!found) throw new AppError('NOT_FOUND');
        await lockAccount(tx, shopId, found.accountId);
        const [latest] = await checksOf(tx, shopId, found.accountId);
        if (latest!.id !== id) throw invalid('There is a newer check of this account. Record the difference of that one.');
        const check = toCheckRow(latest!);
        if (check.difference === null) throw invalid('The first check sets what the account starts with, so there is no difference to record.');
        if (check.recorded) throw invalid('This difference is already recorded.');
        const amount = paise(check.difference);
        if (amount === 0n) throw invalid('The bank and the cash book agree, so there is nothing to record.');
        await postLines(tx, { shopId, actor: { id: actor.id, name: actor.name } }, [
          { branchId, accountId: found.accountId, amount, way: null, kind: 'bank_difference', onDate: await shopToday(tx, shopId), note: b.note, source: { checkId: id } },
        ]);
        await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'cashbook', notes: 'Recorded a bank difference.' });
        return { check: { ...check, recorded: true }, balance: formatSignedMoney(await accountBalance(tx, shopId, found.accountId)) };
      }),
    );
    return reply.code(201).send(result);
  });
}
