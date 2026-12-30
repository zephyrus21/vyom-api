// What each card of the dashboard answers. Reading only; the route has checked the card's right and the branches.
import { sql, type SQL } from 'drizzle-orm';
import { assetCounts } from './assets.ts';
import { dayOf } from './attendance.ts';
import { accountBalance, drawerNow, shopToday } from './cashbook.ts';
import type { Tx } from './db/client.ts';
import { putBacks, usedValues } from './deliveries.ts';
import { goodsProfit, reallyEarned, type Goods } from './profit.ts';
import { unpricedCount } from './purchases.ts';
import { searchBills } from './routes/bills.ts';
import { byAmount, customerStats, owingNow } from './routes/customers.ts';
import { planWholeShop, summaryOf } from './routes/products.ts';
import type { ShopSession } from './auth/guard.ts';
import { billMethod } from './shared/bill-schemas.ts';
import type { Card, DashboardResponse } from './shared/dashboard-schemas.ts';
import { formatMoney, formatSignedMoney, parseMoney } from './shared/decimal.ts';
import { hasPermission } from './shared/permissions.ts';
import { addEarned, periodBefore, type Period } from './shared/profit.ts';
import { standingsOf } from './suppliers.ts';

export type Asked = {
  shopId: string;
  user: ShopSession['user'];
  period: Period;
  compare: 'days' | 'month';
  /** The branches asked for, archived ones too: what happened there still counts. */
  history: string[];
  /** Those of them that are not archived, for what is to be done or is there now. */
  now: string[];
};

const uuids = (ids: string[]): SQL => sql`${sql.param(ids)}::uuid[]`;
const signed = formatSignedMoney;
const NOTHING_SOLD: Goods = { sales: 0n, knownSales: 0n, cost: 0n, unknownSales: 0n, notFinal: 0n, qty: '0' };
const DAY = 86_400_000;
const dayAt = (time: number) => new Date(time).toISOString().slice(0, 10);

async function branchNames(tx: Tx, a: Asked): Promise<{ branchId: string; branchName: string }[]> {
  const { rows } = await tx.execute<{ branchId: string; branchName: string }>(sql`
    select id as "branchId", name as "branchName" from branch where shop_id = ${a.shopId}::uuid and id = any(${uuids(a.now)}) order by created_at, id`);
  return rows;
}

async function billsIn(tx: Tx, a: Asked, p: Period): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from bill where shop_id = ${a.shopId}::uuid and branch_id = any(${uuids(a.history)})
      and cancelled_at is null and bill_date between ${p.from}::date and ${p.to}::date`);
  return rows[0]!.n;
}

async function soldIn(tx: Tx, a: Asked, p: Period) {
  const goods = (await goodsProfit(tx, a.shopId, a.history, p, 'all')).get('all');
  const bills = await billsIn(tx, a, p);
  return { goods: goods ?? NOTHING_SOLD, bills, nothing: !goods && bills === 0 };
}

async function figures(tx: Tx, a: Asked): Promise<DashboardResponse<'figures'>> {
  const sees = hasPermission(a.user, 'dashboard.profit');
  const is = await soldIn(tx, a, a.period);
  const was = await soldIn(tx, a, periodBefore(a.period, a.compare));
  const profit = (g: Goods) => signed(g.knownSales - g.cost);
  const of = (s: typeof is) => ({ sales: signed(s.goods.sales), bills: s.bills, items: s.goods.qty });
  const g = is.goods;
  return {
    ...of(is),
    // A profit that leaves out sales of unknown cost is nothing to compare with.
    before: was.nothing ? null : { ...of(was), ...(sees && was.goods.unknownSales === 0n && { profit: profit(was.goods) }) },
    ...(sees && {
      profit: { profit: profit(g), knownSales: signed(g.knownSales), cost: signed(g.cost), unknownSales: signed(g.unknownSales), notFinal: signed(g.notFinal) },
    }),
  };
}

// The day asked for beside the same weekday a week earlier.
async function today(tx: Tx, a: Asked): Promise<DashboardResponse<'today'>> {
  const day = a.period.to;
  const weekAgo = dayAt(Date.parse(day) - 7 * DAY);
  const is = await goodsProfit(tx, a.shopId, a.history, { from: day, to: day }, 'minute');
  const was = await goodsProfit(tx, a.shopId, a.history, { from: weekAgo, to: weekAgo }, 'minute');
  // By the database's clock, which stamps the bills.
  const { rows } = await tx.execute<{ date: string; time: string }>(sql`
    select to_char(now() at time zone timezone, 'YYYY-MM-DD') as date, to_char(now() at time zone timezone, 'HH24:MI') as time
    from shop where id = ${a.shopId}::uuid`);
  const now = rows[0]!;
  const sum = (sold: [string, Goods][]) => sold.reduce((n, [, g]) => n + g.sales, 0n);
  const before = [...was.values()].some((g) => g.sales > 0n) ? signed(sum([...was].filter(([time]) => day < now.date || time <= now.time))) : null;
  const hourOf = ([time]: [string, Goods]) => Number(time.slice(0, 2));
  const [sold, then] = [Map.groupBy(is, hourOf), Map.groupBy(was, hourOf)];
  const seen = [...sold.keys(), ...then.keys()];
  const first = Math.min(...seen);
  const hours = Array.from({ length: seen.length && Math.max(...seen) - first + 1 }, (_, i) => ({
    hour: first + i,
    sales: signed(sum(sold.get(first + i) ?? [])),
    before: signed(sum(then.get(first + i) ?? [])),
  }));
  return { sales: signed(sum([...is])), before, hours };
}

// The month in which the chosen period ends.
async function earned(tx: Tx, a: Asked): Promise<DashboardResponse<'earned'>> {
  const month = a.period.to.slice(0, 7);
  const e = addEarned([...(await reallyEarned(tx, a.shopId, a.history, { from: month, to: month })).values()]);
  const { stock, letGo, cash, suppliers, advances } = e.losses;
  return {
    month,
    earned: signed(e.earned),
    profit: signed(e.goods.knownSales - e.goods.cost),
    losses: signed(stock + letGo + cash + suppliers + advances),
    used: signed(e.used),
    expenses: signed(e.expenses.reduce((n, x) => n + x.amount, 0n)),
    charges: signed(e.charges),
    staff: signed(e.staff),
    otherIncome: signed(e.otherIncome),
    notCounted: signed(e.notCounted),
    unknownSales: signed(e.goods.unknownSales),
    notFinal: signed(e.goods.notFinal),
    open: e.open,
    ...(hasPermission(a.user, 'items.cost') && { assetsBought: signed(e.assetsBought), assetsSold: signed(e.assetsSold) }),
  };
}

// One line per branch, as the page it opens shows one branch. Supplier bills are the whole shop's.
async function attention(tx: Tx, a: Asked): Promise<DashboardResponse<'attention'>> {
  const may = (key: Parameters<typeof hasPermission>[1]) => hasPermission(a.user, key);
  const lines: DashboardResponse<'attention'>['lines'] = [];
  const today = await shopToday(tx, a.shopId);
  for (const b of await branchNames(tx, a)) {
    const add = (kind: (typeof lines)[number]['kind'], count: number, more?: { names?: string[]; amount?: string }) => {
      if (count > 0) lines.push({ kind, count, ...b, ...more });
    };
    // Goods for sale only: what is for own use is on the consumables card.
    if (may('stock.view')) {
      const stock = await summaryOf(tx, a.shopId, b.branchId, sql`not p.own_use`);
      add('low_stock', stock.lowOrOut, { names: stock.lowNames });
      add('expiry', stock.expiring);
    }
    if (may('consumables.view')) {
      // As the card: a product with an option out is out, else low.
      const own = await summaryOf(tx, a.shopId, b.branchId, sql`p.own_use`);
      add('consumablesLow', own.lowOrOut - own.out);
      add('consumablesOut', own.out);
    }
    if (may('assets.view')) {
      const assets = await assetCounts(tx, a.shopId, [b.branchId]);
      add('serviceDue', assets.serviceDue);
      add('warrantyEnds', assets.warrantyEnds);
      add('awayLong', assets.awayLong);
    }
    if (may('expense.view')) {
      const { rows } = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from expense where shop_id = ${a.shopId}::uuid and branch_id = ${b.branchId}::uuid and state = 'waiting'`);
      add('expenses_waiting', rows[0]!.n);
    }
    // As GET /purchases/unpriced.
    if (may('suppliers.view') && may('items.cost')) add('purchases_unpriced', await unpricedCount(tx, a.shopId, b.branchId));
    if (may('attendance.view')) add('attendance', (await dayOf(tx, a.shopId, b.branchId, today)).notMarked);
    if (may('cashbook.close')) {
      // By the database's clock, which stamps both. Never counted: only once cash has been in the drawer for more than a day.
      const { rows } = await tx.execute<{ due: boolean }>(sql`
        select coalesce(
          (select max(created_at) from cash_count where shop_id = ${a.shopId}::uuid and branch_id = ${b.branchId}::uuid),
          (select min(created_at) from cash_line where shop_id = ${a.shopId}::uuid and branch_id = ${b.branchId}::uuid and account_id is null)
        ) < now() - interval '1 day' as due`);
      // What it should hold is the cash book's to show, and unknown before the first count.
      const holds = rows[0]!.due && may('cashbook.view') ? await drawerNow(tx, a.shopId, b.branchId) : null;
      add('drawer', rows[0]!.due ? 1 : 0, holds ? { amount: holds.balance } : {});
    }
  }
  if (may('suppliers.financial') && a.now.length > 0) {
    const all = [...(await standingsOf(tx, a.shopId)).values()];
    const count = all.reduce((n, s) => n + s.bills.filter((x) => x.state === 'overdue').length, 0);
    const amount = formatMoney(all.reduce((n, s) => n + s.overdue, 0n));
    if (count > 0) lines.push({ kind: 'supplier_overdue', count, branchId: null, branchName: null, amount });
  }
  if (!may('customers.view')) return { lines };
  await planWholeShop(tx);
  const [most] = (await owingNow(tx, a.shopId)).filter((c) => c.days >= 30).sort(byAmount);
  return { lines, owing: most ? { customerId: most.id, name: most.name || most.phone, amount: formatMoney(most.balance), days: most.days } : null };
}

// Over 31 days by week (seven days from the first), over 92 by calendar month.
async function days(tx: Tx, a: Asked): Promise<DashboardResponse<'days'>> {
  const { from, to } = a.period;
  const [start, end] = [Date.parse(from), Date.parse(to)];
  const length = (end - start) / DAY + 1;
  const unit = length > 92 ? 'month' : length > 31 ? 'week' : 'day';
  const sold = await goodsProfit(tx, a.shopId, a.history, a.period, 'day');
  const was = periodBefore(a.period, a.compare);
  const soldBefore = await goodsProfit(tx, a.shopId, a.history, was, 'day');
  const items: { from: string; to: string; sales: bigint; before: bigint | null }[] = [];
  for (let time = start; time <= end; time += DAY) {
    const day = dayAt(time);
    const starts = items.length === 0 || (unit === 'day' || (unit === 'week' ? (time - start) % (7 * DAY) === 0 : day.endsWith('-01')));
    if (starts) items.push({ from: day, to: day, sales: 0n, before: null });
    const bucket = items.at(-1)!;
    bucket.to = day;
    bucket.sales += sold.get(day)?.sales ?? 0n;
    const then = dayAt(Date.parse(was.from) + time - start);
    if (then <= was.to) bucket.before = (bucket.before ?? 0n) + (soldBefore.get(then)?.sales ?? 0n);
  }
  return { unit, items: items.map((i) => ({ ...i, sales: signed(i.sales), before: i.before === null ? null : signed(i.before) })) };
}

// How the bills were paid, as the report "Sales by way of payment" has it: what is paid or given back later is not in it.
async function paid(tx: Tx, a: Asked): Promise<DashboardResponse<'paid'>> {
  const { rows } = await tx.execute<{ method: (typeof billMethod.options)[number]; amount: string }>(sql`
    select p.method, sum(p.amount)::text as amount
    from bill b join bill_payment p on p.shop_id = b.shop_id and p.bill_id = b.id
    where b.shop_id = ${a.shopId}::uuid and b.branch_id = any(${uuids(a.history)})
      and b.cancelled_at is null and b.bill_date between ${a.period.from}::date and ${a.period.to}::date
    group by p.method`);
  const at = (r: (typeof rows)[number]) => billMethod.options.indexOf(r.method);
  return { bills: await billsIn(tx, a, a.period), ways: rows.sort((x, y) => at(x) - at(y)) };
}

// The profit beside a name. With no cost known there is none to show, which is not a profit of 0 or of all of it.
const profitOf = (a: Asked, g: Goods) =>
  hasPermission(a.user, 'dashboard.profit')
    ? { profit: g.knownSales === 0n && g.unknownSales !== 0n ? null : signed(g.knownSales - g.cost), unknownSales: signed(g.unknownSales) }
    : {};

const bySales = <T extends { g: Goods; name: string }>(x: T, y: T) => (x.g.sales === y.g.sales ? x.name.localeCompare(y.name) : x.g.sales > y.g.sales ? -1 : 1);

const BEST = 10;
async function best(tx: Tx, a: Asked): Promise<DashboardResponse<'best'>> {
  const sold = await goodsProfit(tx, a.shopId, a.history, a.period, 'product');
  sold.delete('Round-off');
  const { rows } = await tx.execute<{ id: string; name: string; unit: string }>(sql`
    -- An archived product has no unit of its own any more: its last delivery's.
    select p.id, p.name, coalesce(u.name, (
        select case when d.pack_size is null then d.unit_name else coalesce(d.piece_name, d.unit_name) end
        from variant v join delivery d on d.shop_id = v.shop_id and d.variant_id = v.id
        where v.shop_id = p.shop_id and v.product_id = p.id order by d.seq desc limit 1), '') as unit
    from product p
    left join unit u on u.shop_id = p.shop_id and u.id = case when p.pack_size is null then p.unit_id else p.piece_unit_id end
    where p.shop_id = ${a.shopId}::uuid and p.id = any(${uuids([...sold.keys()])})`);
  const top = rows
    .map((r) => ({ ...r, g: sold.get(r.id)! }))
    .filter((r) => r.g.sales > 0n)
    .sort(bySales)
    .slice(0, BEST);
  return { items: top.map(({ id, name, unit, g }) => ({ productId: id, name, unit, qty: g.qty, sales: signed(g.sales), ...profitOf(a, g) })) };
}

async function categories(tx: Tx, a: Asked): Promise<DashboardResponse<'categories'>> {
  const sold = await goodsProfit(tx, a.shopId, a.history, a.period, 'category');
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`select id, name from category where shop_id = ${a.shopId}::uuid`);
  const names = new Map(rows.map((r) => [r.id, r.name]));
  const items = [...sold].map(([key, g]) => ({
    categoryId: names.has(key) ? key : null,
    name: names.get(key) ?? (key === '' ? 'No category' : key),
    g,
  }));
  // The round-off last: it is no category.
  items.sort((x, y) => Number(x.name === 'Round-off') - Number(y.name === 'Round-off') || bySales(x, y));
  return { items: items.map(({ g, ...i }) => ({ ...i, sales: signed(g.sales), ...profitOf(a, g) })) };
}

const RECENT = 8;
async function bills(tx: Tx, a: Asked): Promise<DashboardResponse<'bills'>> {
  if (a.history.length === 0) return { items: [] };
  await planWholeShop(tx);
  return { items: (await searchBills(tx, a.shopId, a.history, {})).items.slice(0, RECENT) };
}

async function money(tx: Tx, a: Asked): Promise<DashboardResponse<'money'>> {
  const drawers: DashboardResponse<'money'>['drawers'] = [];
  for (const b of await branchNames(tx, a)) drawers.push({ ...b, balance: (await drawerNow(tx, a.shopId, b.branchId))?.balance ?? null });
  if (!hasPermission(a.user, 'cashbook.bank')) return { drawers };
  // The accounts of GET /cashbook/here: live ones, and ones put away that still hold something.
  const { rows } = await tx.execute<{ id: string; name: string; archived: boolean }>(sql`
    select id, name, archived_at is not null as archived from money_account where shop_id = ${a.shopId}::uuid order by created_at, id`);
  const banks: { id: string; name: string; balance: string }[] = [];
  for (const r of rows) {
    const balance = await accountBalance(tx, a.shopId, r.id);
    if (!r.archived || balance !== 0n) banks.push({ id: r.id, name: r.name, balance: signed(balance) });
  }
  return { drawers, banks };
}

// Customers and suppliers are the shop's, so neither card has branches.
async function udhaar(tx: Tx, a: Asked): Promise<DashboardResponse<'udhaar'>> {
  await planWholeShop(tx);
  const { rows } = await tx.execute<{ n: number; owed: string }>(sql`
    select count(*)::int as n, coalesce(sum(balance), 0)::text as owed from (${customerStats(a.shopId)}) s where balance > 0`);
  return { customers: rows[0]!.n, owed: formatMoney(parseMoney(rows[0]!.owed)) };
}

async function dues(tx: Tx, a: Asked): Promise<DashboardResponse<'dues'>> {
  const all = [...(await standingsOf(tx, a.shopId)).values()];
  const owing = all.filter((s) => s.balance > 0n);
  return {
    suppliers: owing.length,
    owed: formatMoney(owing.reduce((n, s) => n + s.balance, 0n)),
    overdue: formatMoney(all.reduce((n, s) => n + s.overdue, 0n)),
    final: all.every((s) => s.final),
  };
}

// Today's, whatever the period. Only counts: the kind of pay and the days off stay on the Attendance page.
async function attendance(tx: Tx, a: Asked): Promise<DashboardResponse<'attendance'>> {
  const date = await shopToday(tx, a.shopId);
  const out = { date, present: 0, half: 0, off: 0, holiday: 0, notMarked: 0 };
  for (const branchId of a.now) {
    for (const p of (await dayOf(tx, a.shopId, branchId, date)).people) {
      if (p.home.branchId === branchId) out[p.mark ?? 'notMarked']++;
    }
  }
  return out;
}

// Of products for own use. A product with an option out is out, else low; counted in each branch, and added up.
async function consumables(tx: Tx, a: Asked): Promise<DashboardResponse<'consumables'>> {
  const out = { low: 0, out: 0, soon: 0 };
  for (const branchId of a.now) {
    const s = await summaryOf(tx, a.shopId, branchId, sql`p.own_use`);
    out.low += s.lowOrOut - s.out;
    out.out += s.out;
    out.soon += s.expiring;
  }
  if (!hasPermission(a.user, 'items.cost')) return out;
  // Used this month, less what was put back. What has no known cost is left out of the worth and counted, as in profit.ts.
  const month = (await shopToday(tx, a.shopId)).slice(0, 7);
  const { rows } = await tx.execute<{ id: string; qty: string; inPieces: boolean; lossEach: string | null; packSize: string | null; stillOut: boolean }>(sql`
    select m.id, m.qty::text as qty, m.in_pieces as "inPieces", m.loss_each::text as "lossEach", p.pack_size::text as "packSize",
      m.type = 'used' and m.qty > coalesce(b.qty, 0) as "stillOut"
    from stock_movement m
    join shop s on s.id = m.shop_id
    join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    left join ${putBacks(a.shopId)} on b.use_id = m.id
    where m.shop_id = ${a.shopId}::uuid and m.branch_id = any(${uuids(a.history)}) and m.type in ('used', 'used_back') and p.own_use
      and to_char(m.created_at at time zone s.timezone, 'YYYY-MM') = ${month}`);
  const cost = await usedValues(tx, a.shopId, rows);
  const used = [...cost.values()].reduce<bigint>((n, v) => n + (v ?? 0n), 0n);
  return { ...out, used: signed(used), usedWithoutCost: rows.filter((r) => r.stillOut && (cost.get(r.id) ?? null) === null).length };
}

// Over archived branches too, as the list it opens.
async function assets(tx: Tx, a: Asked): Promise<DashboardResponse<'assets'>> {
  const n = await assetCounts(tx, a.shopId, a.history);
  return { withPeople: n.person, away: n.repair, serviceDue: n.serviceDue };
}

export const ANSWERS: { [C in Card | 'today']: (tx: Tx, a: Asked) => Promise<DashboardResponse<C>> } = {
  today, figures, earned, attention, days, paid, best, categories, bills, money, udhaar, dues, attendance, consumables, assets,
};
