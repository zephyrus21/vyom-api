// Expenses: recording, paying, refusing, cancelling and reading them. Money moves only through postLines. The lock order
// is the request key, the expense's row, the branch (key share), the drawer, the number counter last.
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch } from './bill-number.ts';
import { belowZero, checkDay, checkSeenCount, coverOfUndo, isCovered, lockDrawers, postLines, shopToday, type NewLine, type Source } from './cashbook.ts';
import { paise, searchPatterns } from './customers.ts';
import type { Tx } from './db/client.ts';
import { branch, expense, expenseCategory, expensePayment, moneyAccount } from './db/schema.ts';
import { kindsFor } from './shared/bill-schemas.ts';
import { formatMoney, formatSignedMoney, parseMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { ExpenseBody, ExpenseMonthsBody, ExpensePatchBody, ExpensePayBody, ExpensePaymentBody, ExpenseSearchBody, ExpenseState, ExpenseUndoBody, ExpenseWay } from './shared/expense-schemas.ts';
import { hasPermission } from './shared/permissions.ts';
import type { Actor } from './shared/staff-rules.ts';

export type Who = { shopId: string; branchId: string; actor: Actor };
type Row = typeof expense.$inferSelect;
type Part = { way: ExpenseWay; accountId: string | null; amount: string };

const PAGE = 50;
const refuse = (message: string) => new AppError('VALIDATION', message);
const money = (text: string) => formatMoney(parseMoney(text));

export const logExpense = (tx: Tx, who: Who, notes: string) =>
  logActivity(tx, { shopId: who.shopId, branchId: who.branchId, actor: who.actor.id, type: 'expense', notes });

function checkCostDate(date: string, today: string): void {
  if (date > today) throw refuse("The date of the cost can't be in the future.");
}

function checkGst(gst: string | null, amount: string): void {
  if (gst !== null && parseMoney(gst) >= parseMoney(amount)) throw refuse('The GST must be less than the amount.');
}

// Whether the GST typed on an expense can be claimed: the branch charges GST.
const claimsGst = (b: typeof branch.$inferSelect) => kindsFor(b).includes('gst');

async function liveCategory(tx: Tx, shopId: string, id: string): Promise<string> {
  const [c] = await tx
    .select({ name: expenseCategory.name })
    .from(expenseCategory)
    .where(and(eq(expenseCategory.shopId, shopId), eq(expenseCategory.id, id), isNull(expenseCategory.archivedAt)));
  if (!c) throw refuse('Choose what it was for.');
  return c.name;
}

/** The parts as they are stored: the day and the sum checked, and an account for everything that isn't cash. */
export async function partsOf(tx: Tx, who: Who, pay: ExpensePaymentBody, amount: string, today: string): Promise<Part[]> {
  checkDay(today, pay.date);
  if (pay.parts.reduce((sum, p) => sum + parseMoney(p.amount), 0n) !== parseMoney(amount)) {
    throw refuse(`The parts must add up to the amount, ${money(amount)}.`);
  }
  const [b] = await tx
    .select({ upi: branch.upiAccountId, card: branch.cardAccountId })
    .from(branch)
    .where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  const parts = pay.parts.map((p) => ({ ...p, accountId: p.way === 'cash' ? null : (p.accountId ?? (p.way === 'card' ? b!.card : b!.upi)) }));
  if (new Set(parts.map((p) => `${p.way} ${p.accountId}`)).size !== parts.length) {
    throw refuse('The same way of paying is there twice. Put the two amounts together.');
  }
  // Only an account the person chose is checked: the branch's own is always usable.
  for (const p of pay.parts) {
    if (p.accountId === null) continue;
    const [a] = await tx
      .select({ id: moneyAccount.id })
      .from(moneyAccount)
      .where(and(eq(moneyAccount.shopId, who.shopId), eq(moneyAccount.id, p.accountId), isNull(moneyAccount.archivedAt)));
    if (!a) throw refuse("That account can't be used. Choose another.");
  }
  return parts;
}

/**
 * The lines of money paid out in parts, on the day it moved. Also for supplier and staff payments. Answers whether cash was recorded
 * as paid before the last count.
 */
export async function linesOut(tx: Tx, who: Who, parts: Part[], pay: ExpensePaymentBody, kind: 'expense' | 'supplier' | 'supplier_back' | 'staff_pay' | 'staff_advance' | 'staff_back' | 'asset_sold', source: Source): Promise<boolean> {
  const hasCash = parts.some((p) => p.way === 'cash');
  const drawer = hasCash ? (await lockDrawers(tx, who.shopId, [who.branchId])).get(who.branchId)! : null;
  if (drawer) checkSeenCount(drawer, pay.lastCountAt);
  const before = pay.cash === 'before';
  await postLines(
    tx,
    who,
    parts.map((p): NewLine => ({
      branchId: who.branchId,
      accountId: p.accountId,
      // 'supplier_back', 'staff_back' and 'asset_sold' are money coming in.
      amount: kind === 'supplier_back' || kind === 'staff_back' || kind === 'asset_sold' ? parseMoney(p.amount) : -parseMoney(p.amount),
      way: p.way,
      kind,
      onDate: pay.date,
      source,
      covered: p.way === 'cash' && before,
    })),
  );
  return drawer !== null && isCovered(drawer, before);
}

async function payOut(tx: Tx, who: Who, e: { id: string; number: string }, parts: Part[], pay: ExpensePaymentBody): Promise<void> {
  await tx.insert(expensePayment).values(parts.map((p) => ({ shopId: who.shopId, expenseId: e.id, ...p })));
  if (await linesOut(tx, who, parts, pay, 'expense', { expenseId: e.id })) {
    await logExpense(tx, who, `Recorded expense ${e.number} as paid in cash before the last count.`);
  }
}

/** Records an expense: paid, waiting, or waiting with the cash already taken. Returns its id. */
export async function createExpense(tx: Tx, who: Who, b: ExpenseBody, of?: { assetId: string; assetJobId: string }): Promise<string> {
  const mayPay = hasPermission(who.actor, 'expense.pay');
  if (b.pay && !mayPay) {
    const [only, ...more] = b.pay.parts;
    if (more.length > 0 || only!.way !== 'cash' || only!.amount !== b.amount) {
      throw new AppError('FORBIDDEN', 'You can record only cash already taken from the drawer, for the whole amount.');
    }
  }
  // A key share on the branch, also for a waiting one, so that archiving the branch can't miss it.
  const numbering = await numberBranch(tx, who.shopId, who.branchId);
  // Read after that lock: the branch may have been archived while this waited for it.
  const [at] = await tx.select().from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  if (at!.archivedAt !== null) throw new AppError('BRANCH_NOT_ALLOWED');
  const today = await shopToday(tx, who.shopId);
  checkCostDate(b.costDate, today);
  checkGst(b.gst, b.amount);
  await liveCategory(tx, who.shopId, b.categoryId);
  const parts = b.pay ? await partsOf(tx, who, b.pay, b.amount, today) : null;
  // The drawer before the number counter.
  if (parts?.some((p) => p.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId]);
  const number = await nextNumber(tx, numbering, 'expense', today);
  const paid = parts !== null && mayPay;
  const [made] = await tx
    .insert(expense)
    .values({
      shopId: who.shopId,
      branchId: who.branchId,
      number,
      ...of,
      categoryId: b.categoryId,
      costDate: b.costDate,
      paidDate: b.pay?.date ?? null,
      amount: b.amount,
      gst: b.gst,
      months: b.months,
      gstClaimed: claimsGst(at!),
      payee: b.payee,
      payeeBillNo: b.payeeBillNo,
      note: b.note,
      state: paid ? 'paid' : 'waiting',
      taken: parts !== null && !mayPay,
      actor: who.actor.id,
      actorName: who.actor.name,
      decidedBy: paid ? who.actor.id : null,
      decidedByName: paid ? who.actor.name : null,
    })
    .returning({ id: expense.id });
  if (parts) await payOut(tx, who, { id: made!.id, number }, parts, b.pay!);
  return made!.id;
}

/**
 * The expense, locked, in the branch acted in. Someone who may neither see the branch's expenses nor decide on them finds
 * only their own.
 */
export async function lockExpense(tx: Tx, who: Who, id: string, archivedToo = false): Promise<Row> {
  const [row] = await tx.select().from(expense).where(and(eq(expense.shopId, who.shopId), eq(expense.id, id))).for('update');
  const seesAll = (['expense.view', 'expense.pay', 'expense.cancel'] as const).some((key) => hasPermission(who.actor, key));
  const here = row && (row.branchId === who.branchId || (archivedToo && who.actor.archivedBranchIds.includes(row.branchId)));
  if (!row || !here || (!seesAll && row.actor !== who.actor.id)) throw new AppError('NOT_FOUND');
  return row;
}

/** A waiting expense is changed by its recorder or with expense.pay; a paid one with expense.pay; no other. */
export function checkMayChange(who: Who, e: Row): void {
  const allowed = hasPermission(who.actor, 'expense.pay') || (e.state === 'waiting' && e.actor === who.actor.id);
  if (!allowed) throw new AppError('FORBIDDEN');
  if (e.state === 'refused' || e.state === 'cancelled') throw refuse(`A ${e.state} expense can't be changed.`);
}

function checkDecidable(e: Row, version: number, state: ExpenseState, message: string): void {
  if (e.version !== version) throw new AppError('EXPENSE_CHANGED');
  if (e.state !== state) throw refuse(message);
}

async function change(tx: Tx, who: Who, e: Row, changes: Partial<Row>): Promise<void> {
  await tx.update(expense).set({ ...changes, version: e.version + 1 }).where(and(eq(expense.shopId, who.shopId), eq(expense.id, e.id)));
}

const decided = (who: Who) => ({ decidedBy: who.actor.id, decidedByName: who.actor.name });

const FIELD_NAMES = { categoryId: 'category', payee: 'payee', payeeBillNo: 'bill number', gst: 'GST', note: 'note' } as const;

export async function patchExpense(tx: Tx, who: Who, id: string, b: ExpensePatchBody): Promise<void> {
  const e = await lockExpense(tx, who, id);
  checkMayChange(who, e);
  const { version, ...sent } = b;
  if (e.version !== version) throw new AppError('EXPENSE_CHANGED');
  const changes: Partial<Row> = Object.fromEntries(
    Object.entries(sent).filter(([key, value]) => value !== undefined && value !== e[key as keyof typeof sent]),
  );
  if (Object.keys(changes).length === 0) return;
  if (e.state === 'paid' && ('amount' in changes || 'costDate' in changes)) {
    throw refuse("The amount and dates of a paid expense can't change. Cancel it and record it again.");
  }
  if (e.taken && 'amount' in changes) throw refuse("The cash is already out of the drawer, so the amount can't change. Refuse it and record it again.");
  const next = { ...e, ...changes };
  if ('costDate' in changes) checkCostDate(next.costDate, await shopToday(tx, who.shopId));
  checkGst(next.gst, next.amount);
  const newCategory = 'categoryId' in changes ? await liveCategory(tx, who.shopId, next.categoryId) : null;
  if ('amount' in changes || 'gst' in changes) {
    const [at] = await tx.select().from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, e.branchId)));
    await change(tx, who, e, { ...changes, gstClaimed: claimsGst(at!) });
  } else await change(tx, who, e, changes);
  if (e.state !== 'paid') return;
  // What was there and what is there now.
  const [old] = await tx
    .select({ name: expenseCategory.name })
    .from(expenseCategory)
    .where(and(eq(expenseCategory.shopId, who.shopId), eq(expenseCategory.id, e.categoryId)));
  const shown = (key: keyof typeof FIELD_NAMES, row: Row, categoryName: string) => {
    const value = key === 'categoryId' ? categoryName : row[key];
    return value === null ? 'none' : `"${value}"`;
  };
  const list = (Object.keys(changes) as (keyof typeof FIELD_NAMES)[]).map(
    (key) => `${FIELD_NAMES[key]} from ${shown(key, e, old!.name)} to ${shown(key, next, newCategory ?? old!.name)}`,
  );
  await logExpense(tx, who, `Changed paid expense ${e.number}: ${list.join(', ')}.`);
}

/** Over how many months its cost is spread, also once paid. No money moves. */
export async function setMonths(tx: Tx, who: Who, id: string, b: ExpenseMonthsBody): Promise<void> {
  const e = await lockExpense(tx, who, id);
  checkMayChange(who, e);
  if (e.version !== b.version) throw new AppError('EXPENSE_CHANGED');
  if (e.months === b.months) return;
  await change(tx, who, e, { months: b.months });
  const over = (n: number | null) => `over ${n} months`;
  await logExpense(
    tx,
    who,
    e.months === null ? `Spread expense ${e.number} ${over(b.months)}.`
      : b.months === null ? `Stopped spreading expense ${e.number} ${over(e.months)}.`
        : `Changed expense ${e.number} from ${over(e.months)} to ${over(b.months)}.`,
  );
}

/** Approves a waiting expense. One whose cash was already taken has its line and gets no second one. */
export async function payExpense(tx: Tx, who: Who, id: string, b: ExpensePayBody): Promise<void> {
  const e = await lockExpense(tx, who, id);
  checkDecidable(e, b.version, 'waiting', 'Only a waiting expense can be paid.');
  if (e.taken) {
    if (b.pay) throw refuse('The cash for this was already taken from the drawer. Approve it without paying again.');
    return change(tx, who, e, { state: 'paid', ...decided(who) });
  }
  if (!b.pay) throw refuse('Say how it was paid.');
  const parts = await partsOf(tx, who, b.pay, e.amount, await shopToday(tx, who.shopId));
  await change(tx, who, e, { state: 'paid', paidDate: b.pay.date, ...decided(who) });
  await payOut(tx, who, e, parts, b.pay);
}

/**
 * Puts every part back where it came from, today. Cash that a count covered needs the answer (CASH_QUESTION). Also for
 * supplier and staff payments. Answers whether the cash was said to be entered wrong.
 */
export async function linesBack(
  tx: Tx,
  who: Who,
  parts: { way: string; accountId: string | null; amount: string }[],
  cashBack: ExpenseUndoBody['cashBack'],
  kind: 'expense_undone' | 'supplier_undone' | 'supplier_back_undone' | 'staff_pay_undone' | 'staff_advance_undone' | 'staff_back_undone' | 'asset_sold_undone',
  source: Source,
): Promise<boolean> {
  // Cash first, as it was paid out.
  parts.sort((a, b) => Number(b.way === 'cash') - Number(a.way === 'cash'));
  const drawer = parts.some((p) => p.way === 'cash') ? (await lockDrawers(tx, who.shopId, [who.branchId])).get(who.branchId)! : null;
  const covered = drawer !== null && (await coverOfUndo(tx, drawer, source, cashBack));
  const onDate = await shopToday(tx, who.shopId);
  await postLines(
    tx,
    who,
    parts.map((p): NewLine => ({
      branchId: who.branchId,
      accountId: p.accountId,
      // What had come in, from a supplier, from staff or for an asset, goes out again.
      amount: kind === 'supplier_back_undone' || kind === 'staff_back_undone' || kind === 'asset_sold_undone' ? -parseMoney(p.amount) : parseMoney(p.amount),
      way: p.way as ExpenseWay,
      kind,
      onDate,
      source,
      covered: p.way === 'cash' && covered,
    })),
  );
  return covered;
}

async function putBack(tx: Tx, who: Who, e: Row, cashBack: ExpenseUndoBody['cashBack']): Promise<void> {
  const parts = await tx.select().from(expensePayment).where(and(eq(expensePayment.shopId, who.shopId), eq(expensePayment.expenseId, e.id)));
  if (await linesBack(tx, who, parts, cashBack, 'expense_undone', { expenseId: e.id })) {
    await logExpense(tx, who, `Said that the cash of expense ${e.number} was entered wrong.`);
  }
}

/** Refused, or withdrawn by its recorder. */
export async function refuseExpense(tx: Tx, who: Who, id: string, b: ExpenseUndoBody): Promise<void> {
  const e = await lockExpense(tx, who, id);
  if (!hasPermission(who.actor, 'expense.pay') && e.actor !== who.actor.id) throw new AppError('FORBIDDEN');
  checkDecidable(e, b.version, 'waiting', 'Only a waiting expense can be refused or withdrawn.');
  await change(tx, who, e, { state: 'refused', reason: b.reason, ...decided(who) });
  if (e.taken) await putBack(tx, who, e, b.cashBack);
}

/** One of an archived branch is cancelled from any other: that branch can't be acted in, and its drawer stays as it is. */
export async function cancelExpense(tx: Tx, from: Who, id: string, b: ExpenseUndoBody): Promise<void> {
  const e = await lockExpense(tx, from, id, true);
  const who = { ...from, branchId: e.branchId };
  checkDecidable(e, b.version, 'paid', 'Only a paid expense can be cancelled.');
  await change(tx, who, e, { state: 'cancelled', reason: b.reason, ...decided(who) });
  await putBack(tx, who, e, b.cashBack);
  await logExpense(tx, who, `Cancelled expense ${e.number} of ${money(e.amount)}: ${b.reason}`);
}

// ─── Reading ───────────────────────────────────────────────────────────────

/** `own`: only those this person recorded (no expense.view). */
export type Reader = { userId: string; own: boolean; assets: boolean }; // assets: may see an asset's name

const rowColumns = sql`e.id, e.number, e.branch_id, e.category_id, c.name as category_name, e.cost_date::text as cost_date,
  e.paid_date::text as paid_date, e.amount::text as amount, e.payee, e.payee_bill_no, e.note, e.state, e.taken, e.actor, e.actor_name,
  e.asset_id, s.no as asset_no, s.name as asset_name`;
const joined = sql`expense e join expense_category c on c.shop_id = e.shop_id and c.id = e.category_id
  left join asset s on s.shop_id = e.shop_id and s.id = e.asset_id`;

const rowOf = (r: Record<string, unknown>, userId: string, seesAssets: boolean) => ({
  id: r.id as string,
  ...(r.asset_id !== null && { asset: { id: r.asset_id as string, no: r.asset_no as number, ...(seesAssets && { name: r.asset_name as string }) } }),
  number: r.number as string,
  branchId: r.branch_id as string,
  categoryId: r.category_id as string,
  categoryName: r.category_name as string,
  costDate: r.cost_date as string,
  paidDate: r.paid_date as string | null,
  amount: money(r.amount as string),
  payee: r.payee as string,
  payeeBillNo: r.payee_bill_no as string,
  note: r.note as string,
  state: r.state as ExpenseState,
  taken: r.taken as boolean,
  recordedBy: r.actor_name as string,
  mine: r.actor === userId,
});

export async function expenseDetailOf(tx: Tx, shopId: string, id: string, user: Actor) {
  const { rows } = await tx.execute(sql`
    select ${rowColumns}, br.name as branch_name, e.gst::text as gst, e.months, e.reason, e.decided_by_name, e.version,
      to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
    from ${joined} join branch br on br.shop_id = e.shop_id and br.id = e.branch_id
    where e.shop_id = ${shopId}::uuid and e.id = ${id}::uuid`);
  const r = rows[0]!;
  const parts = await tx.execute(sql`
    select p.way, p.account_id, a.name, p.amount::text as amount
    from expense_payment p left join money_account a on a.shop_id = p.shop_id and a.id = p.account_id
    where p.shop_id = ${shopId}::uuid and p.expense_id = ${id}::uuid
    order by p.way <> 'cash', p.way, a.name`);
  const photos = await tx.execute(sql`select no, version from expense_photo where shop_id = ${shopId}::uuid and expense_id = ${id}::uuid order by no`);
  return {
    ...rowOf(r, user.id, hasPermission(user, 'assets.view')),
    branchName: r.branch_name as string,
    gst: r.gst === null ? null : money(r.gst as string),
    months: r.months as number | null,
    reason: r.reason as string,
    decidedBy: r.decided_by_name as string | null,
    at: r.at as string,
    version: r.version as number,
    parts: parts.rows.map((p) => ({
      way: p.way as ExpenseWay,
      accountId: p.account_id as string | null,
      accountName: p.name as string | null,
      amount: money(p.amount as string),
    })),
    photos: photos.rows.map((p) => ({ no: p.no as number, version: String(p.version) })),
  };
}

/** Whether what was just paid out left a drawer or account below zero, for who may see it. */
export async function paidBelowZero(tx: Tx, who: Who, paid: { branchId: string; parts: { accountId: string | null }[] }): Promise<boolean> {
  return belowZero(tx, who.actor, who.shopId, paid.parts.map((p) => ({ branchId: paid.branchId, accountId: p.accountId })));
}

/** The detail after a save, with the warning: another expense with this bill number for this payee. */
export async function savedExpense(tx: Tx, who: Who, id: string) {
  const made = await expenseDetailOf(tx, who.shopId, id, who.actor);
  if (made.payee === '' || made.payeeBillNo === '') return { ...made, sameBill: null };
  const own = hasPermission(who.actor, 'expense.view') ? sql`` : sql` and actor = ${who.actor.id}::uuid`;
  const { rows } = await tx.execute(sql`
    select id, number from expense
    where shop_id = ${who.shopId}::uuid and branch_id = ${who.branchId}::uuid and id <> ${id}::uuid and state in ('waiting', 'paid')
      and lower(payee) = lower(${made.payee}) and lower(payee_bill_no) = lower(${made.payeeBillNo})${own}
    order by created_at limit 1`);
  return { ...made, sameBill: rows[0] ? { id: rows[0].id as string, number: rows[0].number as string } : null };
}

const readable = (shopId: string, branchId: string, r: Reader): SQL =>
  sql`e.shop_id = ${shopId}::uuid and e.branch_id = ${branchId}::uuid${r.own ? sql` and e.actor = ${r.userId}::uuid` : sql``}`;

export async function searchExpenses(tx: Tx, shopId: string, branchId: string, reader: Reader, q: ExpenseSearchBody) {
  const conds: SQL[] = [readable(shopId, branchId, reader)];
  if (q.search) {
    const { text } = searchPatterns(q.search);
    conds.push(sql`(e.number ilike ${text} or e.payee ilike ${text} or e.payee_bill_no ilike ${text} or e.note ilike ${text})`);
  }
  if (q.from) conds.push(sql`e.cost_date >= ${q.from}::date`);
  if (q.to) conds.push(sql`e.cost_date <= ${q.to}::date`);
  if (q.categoryId) conds.push(sql`e.category_id = ${q.categoryId}::uuid`);
  if (q.state) conds.push(sql`e.state = ${q.state}`);
  if (q.payee) conds.push(sql`lower(e.payee) = lower(${q.payee})`);
  if (q.way) conds.push(sql`exists (select 1 from expense_payment p where p.shop_id = e.shop_id and p.expense_id = e.id and p.way = ${q.way})`);
  const where = sql.join(conds, sql` and `);

  const totals = await tx.execute(sql`
    select c.id, c.name, sum(e.amount)::text as total from ${joined}
    where ${where} and e.state not in ('refused', 'cancelled')
    group by c.id, c.name order by lower(c.name), c.id`);

  let after = sql``;
  if (q.before) {
    const { rows } = await tx.execute(sql`select 1 from expense e where ${readable(shopId, branchId, reader)} and e.id = ${q.before}::uuid`);
    if (rows.length === 0) throw refuse('That page is out of date. Search again.');
    after = sql` and (e.cost_date, e.created_at, e.id) < (select cost_date, created_at, id from expense where shop_id = ${shopId}::uuid and id = ${q.before}::uuid)`;
  }
  const { rows } = await tx.execute(sql`
    select ${rowColumns} from ${joined} where ${where}${after}
    order by e.cost_date desc, e.created_at desc, e.id desc limit ${PAGE + 1}`);
  const items = rows.slice(0, PAGE).map((r) => rowOf(r, reader.userId, reader.assets));
  return {
    items,
    next: rows.length > PAGE ? items[PAGE - 1]!.id : null,
    total: formatSignedMoney(totals.rows.reduce((sum, r) => sum + paise(r.total as string), 0n)),
    categories: totals.rows.map((r) => ({ id: r.id as string, name: r.name as string, total: money(r.total as string) })),
  };
}

/** The names paid before in this branch, latest first. */
export async function payeesOf(tx: Tx, shopId: string, branchId: string, reader: Reader): Promise<string[]> {
  const { rows } = await tx.execute(sql`
    select (array_agg(e.payee order by e.created_at desc))[1] as payee from expense e
    where ${readable(shopId, branchId, reader)} and e.payee <> ''
    group by lower(e.payee) order by max(e.created_at) desc limit 100`);
  return rows.map((r) => r.payee as string);
}
