// The sales reports and the profit reports. Every figure of profit comes from src/profit.ts.
import { sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { goodsProfit, reallyEarned, type Goods } from '../profit.ts';
import { divideRound } from '../shared/decimal.ts';
import { hasPermission } from '../shared/permissions.ts';
import { addEarned, type Earned } from '../shared/profit.ts';
import type { Cell } from '../shared/report-schemas.ts';
import { addUp, col, money, paiseOf, rowsOf, timeText, uuids, type Ask, type Report, type Table } from './index.ts';
import { monthName } from './money.ts';
import { variantsOf } from './stock.ts';

const ROUND_OFF = 'Round-off'; // goodsProfit's key
const WITHOUT_GST = 'Sales are without the GST charged. Returns are taken off on their day.';
const salesSummary = (sales: bigint) => [{ label: 'Sales', value: money(sales), kind: 'money' as const }];

/** Goods sold of the period, and each key's row, biggest sales first. */
async function goodsOf(tx: Tx, a: Ask, by: 'day' | 'product' | 'category' | 'staff') {
  const map = await goodsProfit(tx, a.shopId, a.branchIds, a, by);
  return { map, sorted: [...map].sort(([, x], [, y]) => (x.sales === y.sales ? 0 : x.sales < y.sales ? 1 : -1)) };
}

/** Bills not cancelled, and returns, of the period. */
const billsIn = (a: Ask) => sql`b.shop_id = ${a.shopId}::uuid and b.branch_id = any(${uuids(a.branchIds)}) and b.cancelled_at is null
  and b.bill_date between ${a.from}::date and ${a.to}::date`;
const returnsIn = (a: Ask) => sql`r.shop_id = ${a.shopId}::uuid and r.branch_id = any(${uuids(a.branchIds)})
  and r.return_date between ${a.from}::date and ${a.to}::date`;

async function byDay(tx: Tx, a: Ask) {
  const { map } = await goodsOf(tx, a, 'day');
  const counts = async (day: 'bill' | 'return') => {
    const { rows } = await tx.execute<{ day: string; n: number }>(
      day === 'bill'
        ? sql`select b.bill_date::text as day, count(*)::int as n from bill b where ${billsIn(a)} group by 1`
        : sql`select r.return_date::text as day, count(*)::int as n from bill_return r where ${returnsIn(a)} group by 1`,
    );
    return new Map(rows.map((r) => [r.day, r.n]));
  };
  const [bills, returns] = [await counts('bill'), await counts('return')];
  const days = [...new Set([...map.keys(), ...bills.keys(), ...returns.keys()])].sort();
  const sales = addUp([...map.values()], (g) => g.sales);
  const sumOf = (m: Map<string, number>) => [...m.values()].reduce((n, x) => n + x, 0);
  return {
    summary: salesSummary(sales),
    tables: [{
      name: 'By day',
      columns: [col('day', 'Day', 'date'), col('bills', 'Bills', 'count'), col('returns', 'Returns', 'count'), col('sales', 'Sales', 'money')],
      rows: days.map((day) => [day, bills.get(day) ?? 0, returns.get(day) ?? 0, money(map.get(day)?.sales ?? 0n)]),
      total: ['Total', sumOf(bills), sumOf(returns), money(sales)],
      note: WITHOUT_GST,
    }],
  };
}

/** Names and units of products. */
async function productsOf(tx: Tx, a: Ask) {
  const products = new Map<string, { name: string; unit: string | null }>();
  // An archived product's unit is its deliveries', and not each of its variants had one.
  for (const v of (await variantsOf(tx, a.shopId)).values()) products.set(v.productId, { name: v.product, unit: products.get(v.productId)?.unit || v.unit });
  return products;
}
async function categoriesOf(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`select id, name from category where shop_id = ${a.shopId}::uuid`);
  const names = new Map(rows.map((r) => [r.id, r.name]));
  return (key: string) => (key === ROUND_OFF ? ROUND_OFF : (names.get(key) ?? 'No category'));
}

async function byProduct(tx: Tx, a: Ask) {
  const { sorted } = await goodsOf(tx, a, 'product');
  const products = await productsOf(tx, a);
  const sales = addUp(sorted, ([, g]) => g.sales);
  return {
    summary: salesSummary(sales),
    tables: [{
      name: 'By product',
      columns: [col('product', 'Product'), col('qty', 'Quantity', 'qty'), col('unit', 'Unit'), col('sales', 'Sales', 'money')],
      rows: sorted.map(([key, g]) =>
        key === ROUND_OFF ? [ROUND_OFF, null, null, money(g.sales)] : [products.get(key)!.name, g.qty, products.get(key)!.unit, money(g.sales)],
      ),
      total: ['Total', null, null, money(sales)],
      note: WITHOUT_GST,
    }],
  };
}

async function byCategory(tx: Tx, a: Ask) {
  const { sorted } = await goodsOf(tx, a, 'category');
  const name = await categoriesOf(tx, a);
  const sales = addUp(sorted, ([, g]) => g.sales);
  return {
    summary: salesSummary(sales),
    tables: [{
      name: 'By category',
      columns: [col('category', 'Category'), col('sales', 'Sales', 'money')],
      rows: sorted.map(([key, g]) => [name(key), money(g.sales)]),
      total: ['Total', money(sales)],
      note: WITHOUT_GST,
    }],
  };
}

// By who made the bill. goodsProfit takes a return off whoever took it, so that is added back to show the returns apart.
async function byStaff(tx: Tx, a: Ask) {
  const { map } = await goodsOf(tx, a, 'staff');
  const made = await tx.execute<{ key: string; n: number }>(sql`
    select coalesce(b.actor::text, b.actor_name) as key, count(*)::int as n from bill b where ${billsIn(a)} group by 1`);
  const taken = await tx.execute<{ key: string; n: number; goods: string }>(sql`
    with r as (select r.id, coalesce(r.actor::text, r.actor_name) as key, r.round_off from bill_return r where ${returnsIn(a)}),
    lines as (select l.return_id, sum(l.total - l.cgst - l.sgst - l.igst) as goods from bill_return_line l
      where l.shop_id = ${a.shopId}::uuid and l.return_id in (select id from r) group by 1)
    select r.key, count(*)::int as n, sum(coalesce(lines.goods, 0) + r.round_off)::text as goods
    from r left join lines on lines.return_id = r.id group by 1`);
  const users = await tx.execute<{ id: string; name: string }>(sql`select id::text as id, name from app_user where shop_id = ${a.shopId}::uuid`);
  const names = new Map(users.rows.map((u) => [u.id, u.name]));
  const bills = new Map(made.rows.map((r) => [r.key, r.n]));
  const returns = new Map(taken.rows.map((r) => [r.key, { n: r.n, goods: paiseOf(r.goods) }]));
  const staff = [...new Set([...map.keys(), ...bills.keys(), ...returns.keys()])].map((key) => {
    const sales = map.get(key)?.sales ?? 0n;
    const back = returns.get(key) ?? { n: 0, goods: 0n };
    return { name: names.get(key) ?? key, bills: bills.get(key) ?? 0, sold: sales + back.goods, returns: back.n, returned: back.goods, sales };
  });
  staff.sort((x, y) => x.name.localeCompare(y.name));
  const sales = addUp(staff, (s) => s.sales);
  return {
    summary: salesSummary(sales),
    tables: [{
      name: 'By staff member',
      columns: [col('staff', 'Staff member'), col('bills', 'Bills made', 'count'), col('sold', 'Sold on them', 'money'), col('returns', 'Returns taken', 'count'), col('returned', 'Taken back', 'money'), col('sales', 'Sales', 'money')],
      rows: staff.map((s) => [s.name, s.bills, money(s.sold), s.returns, money(s.returned), money(s.sales)]),
      total: ['Total', staff.reduce((n, s) => n + s.bills, 0), money(addUp(staff, (s) => s.sold)), staff.reduce((n, s) => n + s.returns, 0), money(addUp(staff, (s) => s.returned)), money(sales)],
      note: `Sold on them: the bills each person made. A return counts with whoever took it. ${WITHOUT_GST}`,
    }],
  };
}

// In the order the Bills page gives them.
const WAYS = { cash: 'Cash', upi: 'UPI', card: 'Card', udhaar: 'Udhaar', credit: "Customer's credit", exchange: 'Exchange' };
const waysOrder = sql.raw(`array[${Object.keys(WAYS).map((w) => `'${w}'`).join(', ')}]`);

async function byPayment(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ method: keyof typeof WAYS; n: number; amount: string }>(sql`
    select p.method, count(distinct p.bill_id)::int as n, sum(p.amount)::text as amount
    from bill b join bill_payment p on p.shop_id = b.shop_id and p.bill_id = b.id
    where ${billsIn(a)} group by p.method order by array_position(${waysOrder}, p.method::text)`);
  const [short] = (await tx.execute<{ n: number; amount: string }>(sql`
    select count(*)::int as n, coalesce(sum(b.short), 0)::text as amount from bill b where ${billsIn(a)} and b.short <> 0`)).rows;
  const lines: [string, number, bigint][] = rows.map((r) => [WAYS[r.method], r.n, paiseOf(r.amount)]);
  if (short!.n > 0) lines.push(['Let go', short!.n, paiseOf(short!.amount)]);
  const total = addUp(lines, (l) => l[2]);
  return {
    summary: [{ label: 'Bill totals', value: money(total), kind: 'money' as const }],
    tables: [{
      name: 'By way of payment',
      columns: [col('way', 'Way'), col('bills', 'Bills', 'count'), col('amount', 'Amount', 'money')],
      rows: lines.map(([way, n, amount]) => [way, n, money(amount)]),
      // Bills have no total here: a split bill is in each of its ways.
      total: ['Total', null, money(total)],
      note: 'As on the bills, GST included; a split bill is counted in each way. Money received or given back later is in the cash book.',
    }],
  };
}

async function billList(tx: Tx, a: Ask) {
  const [all] = (await tx.execute<{ n: number; gst: string; total: string }>(sql`
    select count(*)::int as n, coalesce(sum(b.cgst + b.sgst + b.igst), 0)::text as gst, coalesce(sum(b.total), 0)::text as total
    from bill b where ${billsIn(a)}`)).rows;
  type Row = { number: string; time: string; branch: string; customer: string; actor: string; ways: string[]; gst: string; total: string };
  const rows = rowsOf<Row>(
    tx,
    sql`select b.number, ${timeText(a, sql`b.created_at`)} as time, br.name as branch, b.customer_name as customer, b.actor_name as actor,
      array(select p.method::text from bill_payment p where p.shop_id = b.shop_id and p.bill_id = b.id order by array_position(${waysOrder}, p.method::text)) as ways,
      (b.cgst + b.sgst + b.igst)::text as gst, b.total::text as total
      from bill b join branch br on br.shop_id = b.shop_id and br.id = b.branch_id
      where ${billsIn(a)} order by b.created_at, b.id`,
    (r) => [r.number, r.time, r.branch, r.customer, r.actor, r.ways.map((w) => WAYS[w as keyof typeof WAYS]).join(', '), r.gst, r.total],
  );
  const total = money(paiseOf(all!.total));
  return {
    summary: [{ label: 'Bills', value: String(all!.n), kind: 'count' as const }, { label: 'Bill totals', value: total, kind: 'money' as const }],
    tables: [{
      name: 'Bills',
      columns: [col('number', 'Bill'), col('time', 'Made', 'time'), col('branch', 'Branch'), col('customer', 'Customer'), col('by', 'Made by'), col('paidBy', 'Paid by'), col('gst', 'GST', 'money'), col('total', 'Total', 'money')],
      rows,
      count: all!.n,
      total: ['Total', null, null, null, null, null, money(paiseOf(all!.gst)), total],
      note: 'Cancelled bills are left out.',
    }],
  };
}

async function returnList(tx: Tx, a: Ask) {
  const [all] = (await tx.execute<{ n: number; value: string }>(sql`
    select count(*)::int as n, coalesce(sum(r.goods), 0)::text as value from bill_return r where ${returnsIn(a)}`)).rows;
  type Row = { number: string; time: string; branch: string; bill: string; customer: string; actor: string; reason: string; value: string };
  const rows = rowsOf<Row>(
    tx,
    sql`select r.number, ${timeText(a, sql`r.created_at`)} as time, br.name as branch, b.number as bill, b.customer_name as customer,
      r.actor_name as actor, r.reason, r.goods::text as value
      from bill_return r
      join bill b on b.shop_id = r.shop_id and b.id = r.bill_id
      join branch br on br.shop_id = r.shop_id and br.id = r.branch_id
      where ${returnsIn(a)} order by r.created_at, r.id`,
    (r) => [r.number, r.time, r.branch, r.bill, r.customer, r.actor, r.reason, r.value],
  );
  const value = money(paiseOf(all!.value));
  return {
    summary: [{ label: 'Returns', value: String(all!.n), kind: 'count' as const }, { label: 'Their value', value, kind: 'money' as const }],
    tables: [{
      name: 'Returns',
      columns: [col('number', 'Return'), col('time', 'Taken', 'time'), col('branch', 'Branch'), col('bill', 'Bill'), col('customer', 'Customer'), col('by', 'Taken by'), col('reason', 'Reason'), col('value', 'Value', 'money')],
      rows,
      count: all!.n,
      total: ['Total', null, null, null, null, null, null, value],
      note: 'The value is what the goods came to, GST included.',
    }],
  };
}

// ─── Profit ────────────────────────────────────────────────────────────────

/** Profit over sales with a known cost, two decimals; none where sales are 0 or below. */
const margin = (profit: bigint, sales: bigint): Cell => (sales <= 0n ? null : money(divideRound(profit * 10_000n, sales)));

function profitTable(name: string, label: string, list: [string, Goods][]): Table {
  const cells = (title: string, sales: bigint, unknown: bigint, known: bigint, cost: bigint): Cell[] =>
    [title, money(sales), money(unknown), money(cost), money(known - cost), margin(known - cost, known)];
  return {
    name,
    columns: [col('name', label), col('sales', 'Sales', 'money'), col('unknown', 'No known cost', 'money'), col('cost', 'Cost', 'money'), col('profit', 'Profit on goods', 'money'), col('margin', 'Margin %', 'percent')],
    rows: list.map(([title, g]) => cells(title, g.sales, g.unknownSales, g.knownSales, g.cost)),
    total: cells('Total', addUp(list, ([, g]) => g.sales), addUp(list, ([, g]) => g.unknownSales), addUp(list, ([, g]) => g.knownSales), addUp(list, ([, g]) => g.cost)),
    note: `Profit is the sales with a known cost less that cost; sales with no known cost are left out of it. ${WITHOUT_GST}`,
  };
}

async function profitByProduct(tx: Tx, a: Ask) {
  const product = await goodsOf(tx, a, 'product');
  const [categoryName, products] = [await categoriesOf(tx, a), await productsOf(tx, a)];
  const { rows } = await tx.execute<{ id: string; category: string }>(sql`select id, coalesce(category_id::text, '') as category from product where shop_id = ${a.shopId}::uuid`);
  const categoryOf = new Map(rows.map((r) => [r.id, r.category]));
  // The categories are the products added up: working the figures out twice takes twice as long.
  const categories = Map.groupBy(product.sorted, ([key]) => (key === ROUND_OFF ? ROUND_OFF : categoryOf.get(key)!));
  const category = [...categories].map(([key, list]): [string, Goods] => {
    const sum = (of: 'sales' | 'knownSales' | 'cost' | 'unknownSales' | 'notFinal') => addUp(list, ([, g]) => g[of]);
    return [categoryName(key), { sales: sum('sales'), knownSales: sum('knownSales'), cost: sum('cost'), unknownSales: sum('unknownSales'), notFinal: sum('notFinal'), qty: '0' }];
  }).sort(([, x], [, y]) => (x.sales === y.sales ? 0 : x.sales < y.sales ? 1 : -1));
  const all = [...product.map.values()];
  const known = addUp(all, (g) => g.knownSales);
  const cost = addUp(all, (g) => g.cost);
  const notFinal = addUp(all, (g) => g.notFinal);
  return {
    summary: [
      ...salesSummary(addUp(all, (g) => g.sales)),
      { label: 'Cost of the goods', value: money(cost), kind: 'money' as const },
      { label: 'Profit on goods', value: money(known - cost), kind: 'money' as const },
      { label: 'Sales with no known cost', value: money(addUp(all, (g) => g.unknownSales)), kind: 'money' as const },
      // Of the cost: what may still change, because a delivery hasn't come or has no price.
      ...(notFinal === 0n ? [] : [{ label: 'Cost not final', value: money(notFinal), kind: 'money' as const }]),
    ],
    tables: [
      profitTable('By category', 'Category', category),
      profitTable('By product', 'Product', product.sorted.map(([key, g]) => [key === ROUND_OFF ? ROUND_OFF : products.get(key)!.name, g])),
    ],
  };
}

/** Why the figures of a month and branch may still change. */
function missing(e: Earned): string {
  const { monthOver, unpaidPeople: people, waitingExpenses: waiting, lossesWithoutCost: losses, usedWithoutCost: uses } = e.open;
  return [
    !monthOver && "The month isn't over",
    people > 0 && (people === 1 ? "1 person's pay isn't confirmed" : `${people} people's pay isn't confirmed`),
    waiting > 0 && (waiting === 1 ? '1 expense waits for approval' : `${waiting} expenses wait for approval`),
    e.goods.unknownSales !== 0n && 'Some sales have no known cost',
    losses > 0 && 'Some losses have no known cost',
    uses > 0 && (uses === 1 ? '1 use has no known cost' : `${uses} uses have no known cost`),
    e.goods.notFinal !== 0n && 'Some costs are not final',
  ].filter(Boolean).join('; ');
}

const EARNED_COLUMNS: [key: string, label: string, of: (e: Earned) => bigint][] = [
  ['sales', 'Sales', (e) => e.goods.sales],
  ['unknown', 'No known cost', (e) => e.goods.unknownSales],
  ['cost', 'Cost of goods', (e) => e.goods.cost],
  ['profit', 'Profit on goods', (e) => e.goods.knownSales - e.goods.cost],
  ['losses', 'Losses', (e) => e.losses.stock + e.losses.letGo + e.losses.cash + e.losses.suppliers + e.losses.advances],
  ['used', 'Used in the shop', (e) => e.used],
  ['expenses', 'Expenses', (e) => addUp(e.expenses, (x) => x.amount)],
  ['charges', 'Charges on purchases', (e) => e.charges],
  ['staff', 'Staff pay', (e) => e.staff],
  ['otherIncome', 'Other income', (e) => e.otherIncome],
  ['earned', 'Really earned', (e) => e.earned],
];
// Beside what was earned, never part of it. Only with items.cost.
const ASSET_COLUMNS: typeof EARNED_COLUMNS = [
  ['assetsBought', 'Assets bought', (e) => e.assetsBought],
  ['assetsSold', 'Assets sold', (e) => e.assetsSold],
];

async function earned(tx: Tx, a: Ask) {
  // A period of at most 366 days touches at most 13 months.
  const byKey = await reallyEarned(tx, a.shopId, a.branchIds, { from: a.from.slice(0, 7), to: a.to.slice(0, 7) });
  const { rows: branches } = await tx.execute<{ id: string; name: string }>(sql`
    select id, name from branch where shop_id = ${a.shopId}::uuid and id = any(${uuids(a.branchIds)}) order by created_at, id`);
  const names = new Map(branches.map((b) => [b.id, b.name]));
  const order = [...names.keys()];
  const list = [...byKey]
    .map(([key, e]) => ({ month: key.slice(0, 7), branch: key.slice(8), e }))
    .sort((x, y) => x.month.localeCompare(y.month) || order.indexOf(x.branch) - order.indexOf(y.branch));
  const all = addEarned(list.map((l) => l.e));
  const columns = hasPermission(a.access, 'items.cost') ? [...EARNED_COLUMNS, ...ASSET_COLUMNS] : EARNED_COLUMNS;
  const values = (e: Earned) => columns.map(([, , of]) => money(of(e)));
  return {
    summary: [{ label: 'Really earned', value: money(all.earned), kind: 'money' as const }],
    tables: [{
      name: 'By month and branch',
      columns: [col('month', 'Month'), col('branch', 'Branch'), ...columns.map(([key, label]) => col(key, label, 'money')), col('missing', 'Not complete')],
      rows: list.map((l) => [monthName(l.month), names.get(l.branch)!, ...values(l.e), missing(l.e)]),
      total: ['Total', null, ...values(all), null],
      note: 'For whole months, also where the dates chosen begin or end inside one.',
    }],
  };
}

const sales = (key: string, title: string, make: Report['make']): Report =>
  ({ key: `sales-${key}`, group: 'Sales', title, needs: ['reports.view'], choices: ['period', 'branch'], make });

export const salesReports: Report[] = [
  sales('day', 'Sales by day', byDay),
  sales('product', 'Sales by product', byProduct),
  sales('category', 'Sales by category', byCategory),
  sales('staff', 'Sales by staff member', byStaff),
  sales('payment', 'Sales by way of payment', byPayment),
  sales('bills', 'Bills', billList),
  sales('returns', 'Returns', returnList),
  { key: 'profit-product', group: 'Profit', title: 'Profit by product and category', needs: ['reports.view', 'dashboard.profit'], choices: ['period', 'branch'], make: profitByProduct },
  { key: 'profit-earned', group: 'Profit', title: 'What the shop really earned', needs: ['reports.view', 'dashboard.profit', 'salary.view', 'expense.view'], choices: ['period', 'branch'], make: earned },
];
