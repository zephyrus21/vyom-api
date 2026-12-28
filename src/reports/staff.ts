// The staff reports: attendance as the month view has it, pay as the Pay page has it, and advances.
import { sql } from 'drizzle-orm';
import { monthOfBranch } from '../attendance.ts';
import type { Tx } from '../db/client.ts';
import { payMonth } from '../payslips.ts';
import { figuresOf } from '../people.ts';
import { addUp, col, money, paiseOf, uuids, type Ask, type Report } from './index.ts';

const MARKS = ['present', 'half', 'off', 'holiday'] as const;

async function namesOfBranches(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ id: string; name: string }>(
    sql`select id, name from branch where shop_id = ${a.shopId}::uuid and id = any(${uuids(a.branchIds)}) order by created_at, id`,
  );
  return rows;
}
/** The ids of the people whose branch is one of the chosen. */
async function peopleOf(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ id: string; name: string; branch: string }>(sql`
    select p.id, p.name, br.name as branch from person p join branch br on br.shop_id = p.shop_id and br.id = p.branch_id
    where p.shop_id = ${a.shopId}::uuid and p.branch_id = any(${uuids(a.branchIds)}) order by lower(p.name), p.id`);
  return rows;
}

async function attendance(tx: Tx, a: Ask) {
  const people: { name: string; branch: string; totals: Record<(typeof MARKS)[number], number> }[] = [];
  for (const b of await namesOfBranches(tx, a)) {
    people.push(...(await monthOfBranch(tx, a.shopId, b.id, a.month)).people.map((p) => ({ name: p.name, branch: b.name, totals: p.totals })));
  }
  return {
    summary: [{ label: 'People', value: String(people.length), kind: 'count' as const }],
    tables: [{
      name: 'Attendance',
      columns: [col('name', 'Name'), col('branch', 'Branch'), col('present', 'Present', 'count'), col('half', 'Half days', 'count'), col('off', 'Days off', 'count'), col('holiday', 'Shop holidays', 'count')],
      rows: people.map((p) => [p.name, p.branch, ...MARKS.map((m) => p.totals[m])]),
      total: ['Total', null, ...MARKS.map((m) => people.reduce((n, p) => n + p.totals[m], 0))],
    }],
  };
}

const PAY = [['earned', 'Earned'], ['takenBack', 'Advance taken back'], ['paid', 'Paid this month'], ['due', 'Still to pay'], ['advance', 'Advance to get back'], ['difference', 'Differences']] as const;

async function pay(tx: Tx, a: Ask) {
  const month = await payMonth(tx, a.shopId, a.access, a.month);
  const theirs = new Set((await peopleOf(tx, a)).map((p) => p.id));
  const people = month.people.filter((p) => theirs.has(p.id));
  const totals = PAY.map(([key]) => money(addUp(people, (p) => paiseOf(p[key]))));
  return {
    summary: [{ label: 'Earned', value: totals[0]!, kind: 'money' as const }, { label: 'Paid this month', value: totals[2]!, kind: 'money' as const }],
    tables: [{
      name: 'Pay',
      columns: [col('name', 'Name'), col('branch', 'Branch'), col('kind', 'Paid by'), ...PAY.map(([key, label]) => col(key, label, 'money'))],
      rows: people.map((p) => [p.name, p.branchName, p.kind === 'monthly' ? 'Month' : 'Day', ...PAY.map(([key]) => p[key])]),
      total: ['Total', null, null, ...totals],
      note: 'What was still to pay, the advances and the differences are as of now.',
    }],
  };
}

async function advances(tx: Tx, a: Ask) {
  const people = await peopleOf(tx, a);
  // By the branch that gave or took the money, as in the cash book.
  const { rows } = await tx.execute<{ paidOn: string; number: string; name: string; branch: string; kind: 'advance' | 'back'; amount: string; note: string }>(sql`
    select st.paid_on::text as "paidOn", st.number, p.name, br.name as branch, st.kind, st.amount::text as amount, st.note
    from staff_payment st
    join person p on p.shop_id = st.shop_id and p.id = st.person_id
    join branch br on br.shop_id = st.shop_id and br.id = st.branch_id
    where st.shop_id = ${a.shopId}::uuid and st.branch_id = any(${uuids(a.branchIds)}) and p.branch_id = any(${uuids([...a.access.branchIds, ...a.access.archivedBranchIds])})
      and st.kind in ('advance', 'back') and st.undone_at is null and st.paid_on between ${a.from}::date and ${a.to}::date
    order by st.paid_on, st.created_at, st.id`);
  const figures = await figuresOf(tx, a.shopId, people.map((p) => p.id));
  const open = people.map((p) => ({ ...p, advance: figures.get(p.id)!.advance })).filter((p) => p.advance !== 0n);
  const of = (kind: 'advance' | 'back') => money(addUp(rows, (r) => (r.kind === kind ? paiseOf(r.amount) : 0n)));
  const owed = money(addUp(open, (p) => p.advance));
  return {
    summary: [{ label: 'To get back now', value: owed, kind: 'money' as const }],
    tables: [
      {
        name: 'Advances',
        columns: [col('paidOn', 'Date', 'date'), col('number', 'Number'), col('name', 'Name'), col('branch', 'Branch'), col('note', 'Note'), col('given', 'Given', 'money'), col('back', 'Paid back', 'money')],
        rows: rows.map((r) => [r.paidOn, r.number, r.name, r.branch, r.note, r.kind === 'advance' ? r.amount : null, r.kind === 'back' ? r.amount : null]),
        total: ['Total', null, null, null, null, of('advance'), of('back')],
        note: 'Advances given and paid back in money. Undone ones are left out.',
      },
      {
        name: 'To get back',
        columns: [col('name', 'Name'), col('branch', 'Branch'), col('advance', 'Advance', 'money')],
        rows: open.map((p) => [p.name, p.branch, money(p.advance)]),
        total: ['Total', null, owed],
        note: 'As of now, whatever dates are chosen.',
      },
    ],
  };
}

export const staffReports: Report[] = [
  { key: 'staff-attendance', group: 'Staff', title: 'Attendance', needs: ['reports.view', 'attendance.view'], choices: ['month', 'branch'], make: attendance },
  { key: 'staff-pay', group: 'Staff', title: 'Pay', needs: ['reports.view', 'salary.view'], choices: ['month', 'branch'], make: pay },
  { key: 'staff-advances', group: 'Staff', title: 'Advances', needs: ['reports.view', 'advance.view'], choices: ['period', 'branch'], make: advances },
];
