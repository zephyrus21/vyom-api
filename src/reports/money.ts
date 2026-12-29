// The money reports, from the cash book's own lines. A drawer is a branch; bank accounts are of the whole shop.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { lineQuery } from '../routes/cashbook.ts';
import type { LineKind } from '../shared/cashbook.ts';
import { hasPermission } from '../shared/permissions.ts';
import type { Cell } from '../shared/report-schemas.ts';
import { addUp, col, money, paiseOf, rowsOf, timeText, uuids, type Ask, type Report, type Table } from './index.ts';

const WHAT: Record<LineKind, string> = {
  bill: 'Bill', cancel: 'Bill cancelled', return: 'Return', payment: 'Udhaar received', reversal: 'Udhaar payment reversed', refund: 'Credit handed back',
  expense: 'Expense', expense_undone: 'Expense undone', supplier: 'Paid to supplier', supplier_undone: 'Supplier payment undone',
  supplier_back: 'Money back from supplier', supplier_back_undone: 'Money back undone', staff_pay: 'Pay', staff_pay_undone: 'Pay undone',
  staff_advance: 'Advance', staff_advance_undone: 'Advance undone', staff_back: 'Advance paid back', staff_back_undone: 'Advance paid back undone',
  asset_sold: 'Asset sold', asset_sold_undone: 'Asset sale undone',
  owner_in: 'Owner put in', loan_in: 'Loan received', other_in: 'Other money in', owner_out: 'Owner took out', loan_out: 'Loan paid back',
  move: 'Moved', undo: 'Undone', start: 'First count', count: 'Count difference', bank_difference: 'Bank difference', already_counted: 'Already counted',
};

const day = (d: string): SQL => sql`${d}::date`;
const drawers = (a: Ask): SQL => sql`l.shop_id = ${a.shopId}::uuid and l.account_id is null and l.branch_id = any(${uuids(a.branchIds)})`;

type Balance = { opening: bigint; in: bigint; out: bigint }; // out is positive
const closing = (b: Balance) => b.opening + b.in - b.out;
const balanceCells = (b: Balance): Cell[] => [money(b.opening), money(b.in), money(b.out), money(closing(b))];
const balanceColumns = [col('opening', 'Opening', 'money'), col('in', 'Money in', 'money'), col('out', 'Money out', 'money'), col('closing', 'Closing', 'money')];
const together = (list: Balance[]): Balance => ({ opening: addUp(list, (b) => b.opening), in: addUp(list, (b) => b.in), out: addUp(list, (b) => b.out) });

async function dayBook(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ branch: string; opening: string; in: string; out: string; lines: number }>(sql`
    select br.name as branch,
      coalesce(sum(l.amount) filter (where l.on_date < ${day(a.from)}), 0)::text as opening,
      coalesce(sum(l.amount) filter (where l.on_date >= ${day(a.from)} and l.amount > 0), 0)::text as in,
      coalesce(-sum(l.amount) filter (where l.on_date >= ${day(a.from)} and l.amount < 0), 0)::text as out,
      count(*) filter (where l.on_date >= ${day(a.from)})::int as lines
    from cash_line l join branch br on br.shop_id = l.shop_id and br.id = l.branch_id
    where ${drawers(a)} and l.on_date <= ${day(a.to)}
    group by br.id, br.name, br.created_at order by br.created_at, br.id`);
  const branches = rows.map((r) => ({ branch: r.branch, opening: paiseOf(r.opening), in: paiseOf(r.in), out: paiseOf(r.out) }));
  const all = together(branches);
  const lines = lineQuery(a.access, a.shopId, sql`${drawers(a)} and l.on_date between ${day(a.from)} and ${day(a.to)}`, sql`l.on_date, l.seq`);
  type Line = { on_date: string; time: string; branch_name: string; kind: LineKind; ref: string | null; note: string; amount: string; by: string };
  const list: Table = {
    name: 'Day book',
    columns: [col('day', 'Day', 'date'), col('time', 'Written', 'time'), col('branch', 'Branch'), col('what', 'What'), col('number', 'Number'), col('note', 'Note'), col('by', 'By'), col('in', 'Money in', 'money'), col('out', 'Money out', 'money')],
    rows: rowsOf<Line>(
      tx,
      sql`select q.on_date, ${timeText(a, sql`q.at::timestamptz`)} as time, q.branch_name, q.kind, q.ref, q.note, q.amount, q.actor_name as by from (${lines}) q order by q.on_date, q.seq`,
      (l) => {
        const out = l.amount.startsWith('-');
        return [l.on_date, l.time, l.branch_name, WHAT[l.kind], l.ref, l.note, l.by, out ? null : l.amount, out ? l.amount.slice(1) : null];
      },
    ),
    count: rows.reduce((n, r) => n + r.lines, 0),
    total: ['Total', null, null, null, null, null, null, money(all.in), money(all.out)],
  };
  return {
    summary: [
      { label: 'Opening', value: money(all.opening), kind: 'money' as const },
      { label: 'Money in', value: money(all.in), kind: 'money' as const },
      { label: 'Money out', value: money(all.out), kind: 'money' as const },
      { label: 'Closing', value: money(closing(all)), kind: 'money' as const },
    ],
    tables: [
      {
        name: 'Drawers',
        columns: [col('branch', 'Branch'), ...balanceColumns],
        rows: branches.map((b) => [b.branch, ...balanceCells(b)]),
        total: ['Total', ...balanceCells(all)],
        note: 'Cash in the drawers, as the cash book has it. Bank accounts are not in the day book.',
      },
      list,
    ],
  };
}

export const monthName = (month: string) => new Date(`${month}-01`).toLocaleDateString('en-GB', { timeZone: 'UTC', month: 'short', year: 'numeric' });

/** Month by month of the lines that `where` picks, each month opening with what the one before closed with. */
async function flowOf(tx: Tx, a: Ask, name: string, where: SQL, note: string): Promise<Table> {
  const { rows } = await tx.execute<{ month: string; in: string; out: string; before: string }>(sql`
    with m as (
      select to_char(s, 'YYYY-MM') as month, s::date as first, (s + interval '1 month')::date as next
      from generate_series(date_trunc('month', ${a.from}::timestamp), ${a.to}::timestamp, interval '1 month') s
    ), l as (
      select l.on_date, l.amount from cash_line l where ${where}
    )
    select m.month,
      coalesce(sum(l.amount) filter (where l.on_date >= m.first and l.amount > 0), 0)::text as in,
      coalesce(-sum(l.amount) filter (where l.on_date >= m.first and l.amount < 0), 0)::text as out,
      coalesce(sum(l.amount) filter (where l.on_date < m.first), 0)::text as before
    from m left join l on l.on_date < m.next group by m.month order by m.month`);
  const months = rows.map((r) => ({ month: r.month, opening: paiseOf(r.before), in: paiseOf(r.in), out: paiseOf(r.out) }));
  return {
    name,
    columns: [col('month', 'Month'), ...balanceColumns],
    rows: months.map((m) => [monthName(m.month), ...balanceCells(m)]),
    total: ['Total', null, money(addUp(months, (m) => m.in)), money(addUp(months, (m) => m.out)), null],
    note,
  };
}

async function cashFlow(tx: Tx, a: Ask) {
  const tables = [await flowOf(tx, a, 'Drawers', drawers(a), 'Whole months. A first count is in the money in of its month.')];
  if (hasPermission(a.access, 'cashbook.bank')) {
    tables.push(await flowOf(tx, a, 'Bank accounts', sql`l.shop_id = ${a.shopId}::uuid and l.account_id is not null`, 'All bank accounts of the shop, for all branches.'));
  }
  return { summary: [], tables };
}

async function expenses(tx: Tx, a: Ask) {
  const by = async (name: string, key: string, label: string, what: SQL): Promise<Table & { sum: bigint }> => {
    const { rows } = await tx.execute<{ name: string; n: number; amount: string }>(sql`
      select ${what} as name, count(*)::int as n, sum(x.amount)::text as amount
      from expense x join expense_category c on c.shop_id = x.shop_id and c.id = x.category_id
      where x.shop_id = ${a.shopId}::uuid and x.branch_id = any(${uuids(a.branchIds)}) and x.state = 'paid'
        and x.cost_date between ${day(a.from)} and ${day(a.to)}
      group by 1 order by sum(x.amount) desc, 1`);
    const sum = addUp(rows, (r) => paiseOf(r.amount));
    return {
      name,
      sum,
      columns: [col(key, label), col('count', 'Expenses', 'count'), col('amount', 'Amount', 'money')],
      rows: rows.map((r) => [r.name, r.n, r.amount]),
      total: ['Total', rows.reduce((n, r) => n + r.n, 0), money(sum)],
      note: 'Paid expenses by the date they are for, in full: GST included, and not spread over months. Waiting, refused and cancelled ones are left out.',
    };
  };
  const categories = await by('By category', 'category', 'Category', sql`c.name`);
  const payees = await by('By payee', 'payee', 'Payee', sql`coalesce(nullif(btrim(x.payee), ''), 'No payee named')`);
  return { summary: [{ label: 'Paid', value: money(categories.sum), kind: 'money' as const }], tables: [categories, payees] };
}

async function counts(tx: Tx, a: Ask) {
  const inPeriod = (at: SQL) => sql`${at} >= (${day(a.from)}::timestamp at time zone ${a.timezone}) and ${at} < ((${day(a.to)} + 1)::timestamp at time zone ${a.timezone})`;
  const { rows } = await tx.execute<{ time: string; branch: string; expected: string | null; counted: string; difference: string; note: string; by: string }>(sql`
    select ${timeText(a, sql`c.created_at`)} as time, br.name as branch, c.expected::text as expected, c.counted::text as counted, c.difference::text as difference,
      concat_ws(' · ', nullif(c.note, ''), c.later_note) as note, c.actor_name as by
    from cash_count c join branch br on br.shop_id = c.shop_id and br.id = c.branch_id
    where c.shop_id = ${a.shopId}::uuid and c.branch_id = any(${uuids(a.branchIds)}) and ${inPeriod(sql`c.created_at`)}
    order by c.created_at, br.id, c.no`);
  const difference = money(addUp(rows, (r) => paiseOf(r.difference)));
  const tables: Table[] = [{
    name: 'Drawer counts',
    columns: [col('time', 'When', 'time'), col('branch', 'Branch'), col('expected', 'Expected', 'money'), col('counted', 'Counted', 'money'), col('difference', 'Difference', 'money'), col('note', 'Note'), col('by', 'By')],
    rows: rows.map((r) => [r.time, r.branch, r.expected, r.counted, r.difference, r.note, r.by]),
    total: ['Total', null, null, null, difference, null, null],
    note: 'Below zero: money missing. A first count has nothing to be compared with.',
  }];
  if (hasPermission(a.access, 'cashbook.bank')) {
    const checks = await tx.execute<{ time: string; account: string; shown: string; book: string | null; difference: string | null; by: string }>(sql`
      select ${timeText(a, sql`c.created_at`)} as time, m.name as account, c.shown::text as shown, c.book::text as book, (c.shown - c.book)::text as difference, c.actor_name as by
      from bank_check c join money_account m on m.shop_id = c.shop_id and m.id = c.account_id
      where c.shop_id = ${a.shopId}::uuid and ${inPeriod(sql`c.created_at`)}
      order by c.created_at, c.id`);
    tables.push({
      name: 'Bank checks',
      columns: [col('time', 'When', 'time'), col('account', 'Account'), col('shown', 'Bank shows', 'money'), col('book', 'Cash book', 'money'), col('difference', 'Difference', 'money'), col('by', 'By')],
      rows: checks.rows.map((r) => [r.time, r.account, r.shown, r.book, r.difference, r.by]),
      total: ['Total', null, null, null, money(addUp(checks.rows, (r) => paiseOf(r.difference))), null],
      note: 'All bank accounts of the shop, for all branches.',
    });
  }
  return { summary: [{ label: 'Drawer differences', value: difference, kind: 'money' as const }], tables };
}

const report = (key: string, title: string, make: Report['make']): Report =>
  ({ key: `money-${key}`, group: 'Money', title, needs: ['cashbook.reports'], choices: ['period', 'branch'], make });

export const moneyReports: Report[] = [
  report('day', 'Day book', dayBook),
  report('flow', 'Cash flow by month', cashFlow),
  report('expenses', 'Expenses by category and payee', expenses),
  report('counts', 'Counts and differences', counts),
];
