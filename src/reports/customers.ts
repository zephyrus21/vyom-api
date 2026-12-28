// The customer reports. Spending and balances follow the rules of the Customers page.
import { sql } from 'drizzle-orm';
import { accountsOf } from '../customers.ts';
import type { Tx } from '../db/client.ts';
import { accountOf } from '../shared/udhaar.ts';
import { addUp, col, money, paiseOf, uuids, type Ask, type Report } from './index.ts';

async function spending(tx: Tx, a: Ask) {
  const branches = uuids(a.branchIds);
  const { rows } = await tx.execute<{ name: string; phone: string; visits: number; spent: string; last: string | null }>(sql`
    with s as (
      select customer_id, count(*)::int as visits, sum(total) as spend, max(bill_date) as last from bill
      where shop_id = ${a.shopId}::uuid and branch_id = any(${branches}) and cancelled_at is null and customer_id is not null
        and bill_date between ${a.from}::date and ${a.to}::date
      group by customer_id
    ), x as (
      select b.customer_id, sum(r.goods) as value from bill_return r join bill b on b.shop_id = r.shop_id and b.id = r.bill_id
      where r.shop_id = ${a.shopId}::uuid and r.branch_id = any(${branches}) and b.customer_id is not null
        and r.return_date between ${a.from}::date and ${a.to}::date
      group by b.customer_id
    )
    select c.name, c.phone, coalesce(s.visits, 0) as visits, (coalesce(s.spend, 0) - coalesce(x.value, 0))::numeric(20,2)::text as spent, s.last::text as last
    from customer c left join s on s.customer_id = c.id left join x on x.customer_id = c.id
    where c.shop_id = ${a.shopId}::uuid and c.archived_at is null and (s.customer_id is not null or x.customer_id is not null)
    order by coalesce(s.spend, 0) - coalesce(x.value, 0) desc, c.name, c.id`);
  const spent = money(addUp(rows, (r) => paiseOf(r.spent)));
  return {
    summary: [{ label: 'Customers', value: String(rows.length), kind: 'count' as const }, { label: 'Spent', value: spent, kind: 'money' as const }],
    tables: [{
      name: 'Spending',
      columns: [col('customer', 'Customer'), col('phone', 'Phone'), col('visits', 'Bills', 'count'), col('spent', 'Spent', 'money'), col('last', 'Last bill', 'date')],
      rows: rows.map((r) => [r.name, r.phone, r.visits, r.spent, r.last]),
      total: ['Total', null, rows.reduce((n, r) => n + r.visits, 0), spent, null],
      note: 'Bills with a customer, less what came back. Cancelled bills and deleted customers are left out.',
    }],
  };
}

const AGES: [key: string, label: string, upTo: number][] = [['d30', 'Up to 30 days', 30], ['d60', '31 to 60 days', 60], ['d90', '61 to 90 days', 90], ['older', 'Over 90 days', Infinity]];

// What is owed, by how old each open debt is: the account as it is now, the oldest debts paid first.
async function byAge(tx: Tx, a: Ask) {
  const { rows: owing } = await tx.execute<{ id: string; name: string; phone: string }>(sql`
    select c.id, c.name, c.phone from customer c join customer_entry e on e.shop_id = c.shop_id and e.customer_id = c.id
    where c.shop_id = ${a.shopId}::uuid and c.archived_at is null group by c.id having sum(e.amount) > 0`);
  const accounts = await accountsOf(tx, a.shopId, owing.map((c) => c.id));
  const list = owing.map((c) => {
    const { balance, open } = accountOf(accounts.get(c.id)!);
    const ages = AGES.map(() => 0n);
    for (const debt of open) {
      const days = (Date.parse(a.today) - Date.parse(debt.since)) / 86_400_000;
      ages[AGES.findIndex(([, , upTo]) => days <= upTo)]! += debt.left;
    }
    return { ...c, ages, owed: balance };
  });
  list.sort((x, y) => (x.owed === y.owed ? x.name.localeCompare(y.name) : x.owed < y.owed ? 1 : -1));
  const owed = money(addUp(list, (c) => c.owed));
  return {
    summary: [{ label: 'Customers who owe', value: String(list.length), kind: 'count' as const }, { label: 'Owed', value: owed, kind: 'money' as const }],
    tables: [{
      name: 'Udhaar by age',
      columns: [col('customer', 'Customer'), col('phone', 'Phone'), ...AGES.map(([key, label]) => col(key, label, 'money')), col('owed', 'Owed', 'money')],
      rows: list.map((c) => [c.name, c.phone, ...c.ages.map(money), money(c.owed)]),
      total: ['Total', null, ...AGES.map((_, i) => money(addUp(list, (c) => c.ages[i]!))), owed],
      note: 'As of now, for all branches. Payments clear the oldest debts first.',
    }],
  };
}

export const customerReports: Report[] = [
  { key: 'customers-spending', group: 'Customers', title: 'Customer spending', needs: ['reports.view', 'customers.view'], choices: ['period', 'branch'], make: spending },
  // No choice of branch: an account is of the whole shop.
  { key: 'customers-udhaar', group: 'Customers', title: 'Udhaar by age', needs: ['reports.view', 'customers.view'], choices: [], make: byAge },
];
