// Profit on goods, and what the shop really earned. Reading only, no locks.
import { sql, type SQL } from 'drizzle-orm';
import { paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { byMovement, lossValues, putBacks, usedValues, usesOf } from './deliveries.ts';
import { factsOf } from './people.ts';
import { costOf } from './shared/deliveries.ts';
import { divideRound, formatQty, parseMoney, parseQty } from './shared/decimal.ts';
import { nextPeriod } from './shared/pay.ts';
import { spread, type Earned, type Goods, type Period } from './shared/profit.ts';
import { purchaseTotals } from './shared/purchases.ts';
import { todayIn } from './shared/stock-rules.ts';

export type { Earned, Goods };

const ROUND_OFF = 'Round-off';
const KEYS = {
  all: sql`'all'`,
  day: sql`e.day::text`,
  month: sql`to_char(e.day, 'YYYY-MM')`,
  monthBranch: sql`to_char(e.day, 'YYYY-MM') || '|' || e.branch_id::text`,
  branch: sql`e.branch_id::text`,
  product: sql`case when e.variant_id is null then ${ROUND_OFF} else v.product_id::text end`,
  category: sql`case when e.variant_id is null then ${ROUND_OFF} else coalesce(p.category_id::text, '') end`,
  staff: sql`e.staff`,
  minute: sql`to_char(e.moment at time zone z.timezone, 'HH24:MI')`, // of the shop's clock, whatever the day
} satisfies Record<string, SQL>;

// numeric(90,40): a division then keeps 40 places, so that a line's parts sum to the same paisa as costOf's fraction.
// 1e-30 lifts an exact half that the division left just below.
const exact = (value: SQL) => sql`(${value})::numeric(90,40)`;
const rounded = (value: SQL) => sql`floor(${value} + 0.5 + 1e-30::numeric)`;

/**
 * Sales and what their goods cost, per `by`. A bill counts on its day, a return on the day of the return; cancelled bills
 * not at all. Keys: the day, month, branch, product or category id ('' for none), 'all', or the id of who made the bill
 * or took the return, or the local time 'HH:MM' the bill or return was made. By product and category the round-off is the
 * key "Round-off". Nothing sold: an empty map.
 *
 * A line's cost is costOf of what it took. A return's part is the difference of that, rounded, before and after it, so the
 * parts add up to costOf of what is left. `branchIds` must have been checked by the caller.
 */
export async function goodsProfit(
  tx: Tx,
  shopId: string,
  branchIds: string[],
  p: Period,
  by: keyof typeof KEYS,
): Promise<Map<string, Goods>> {
  if (branchIds.length === 0) return new Map();
  const shop = sql`${shopId}::uuid`;
  const branches = sql`array[${sql.join(branchIds.map((id) => sql`${id}::uuid`), sql`, `)}]`;
  const within = (day: SQL) => sql`${day} between ${p.from}::date and ${p.to}::date`;
  // The planner can't tell how many rows the steps below have and picks nested loops, seconds on a busy month (ruling S22).
  await tx.execute(sql`select set_config('enable_nestloop', 'off', true), set_config('jit', 'off', true), set_config('work_mem', '32MB', true)`);
  // Only the touched bills' rows, by index: not a join, which without nested loops reads the shop's whole history.
  const touched = sql`any(array(select id from touched))`;
  const { rows } = await tx.execute<Record<'key' | keyof Goods, string>>(sql`
    with touched as materialized (
      select id from bill where shop_id = ${shop} and branch_id = any(${branches}) and cancelled_at is null and ${within(sql`bill_date`)}
      union
      select r.bill_id from bill_return r join bill b on b.shop_id = r.shop_id and b.id = r.bill_id and b.cancelled_at is null
      where r.shop_id = ${shop} and r.branch_id = any(${branches}) and ${within(sql`r.return_date`)}
    ),
    bills as materialized (
      select b.id, b.branch_id, b.bill_date, b.created_at, b.round_off, coalesce(b.actor::text, b.actor_name) as staff
      from bill b where b.shop_id = ${shop} and b.id = ${touched}
    ),
    returns as materialized (
      select r.id, r.bill_id, r.branch_id, r.return_date, r.created_at, r.round_off, coalesce(r.actor::text, r.actor_name) as staff
      from bill_return r where r.shop_id = ${shop} and r.bill_id = ${touched}
    ),
    lines as materialized (
      select l.bill_id, l.line_no, l.branch_id, l.variant_id, l.cost as each, l.qty, l.counted,
        -- Flat: the cost saved on the line is all there is. From before deliveries, or stock not counted.
        l.cost_saved or not l.counted as flat,
        case when l.in_pieces or l.pack_size is null then 1 else l.pack_size end as per,
        (l.total - l.cgst - l.sgst - l.igst) * 100 as sales
      from bill_line l where l.shop_id = ${shop} and l.bill_id = ${touched}
    ),
    -- Each line's returns, numbered in their order. took: what came off a flat line's cost.
    back as materialized (
      select l.bill_id, l.line_no, r.return_date, r.created_at, r.staff, r.branch_id, rl.qty,
        (rl.total - rl.cgst - rl.sgst - rl.igst) * 100 as sales,
        case when (l.counted and rl.stock_problem = '') or (not l.counted and rl.sellable) then rl.qty else 0 end as took,
        row_number() over (partition by l.bill_id, l.line_no order by r.created_at, r.id) as k
      from returns r
      join bill_return_line rl on rl.shop_id = ${shop} and rl.return_id = r.id
      join lines l on l.bill_id = r.bill_id and l.line_no = rl.line_no
    ),
    returned as materialized (select bill_id, line_no, max(k)::int as n from back group by bill_id, line_no),
    uses as materialized (
      select u.bill_id, u.line_no, u.delivery_id, u.place, u.qty, u.created_at
      from delivery_use u join lines l on l.bill_id = u.bill_id and l.line_no = u.line_no and not l.flat
      where u.shop_id = ${shop} and u.bill_id = ${touched}
    ),
    -- What a return wrote, found by its transaction's time. What settled then (waiting to delivery, a net of nothing)
    -- is no part of it: a delivery row it took is negative, and of the waiting rows the settled amount is netted off.
    wrote as materialized (
      select u.*, b.k from uses u join back b on b.bill_id = u.bill_id and b.line_no = u.line_no and b.created_at = u.created_at
    ),
    -- State j of a line: as it was after its first j returns; 0 is all that was sold. State n, after all n returns, is the
    -- uses as they are now, and is the only one of most lines.
    now as materialized (
      select bill_id, line_no, delivery_id, place, sum(qty) as qty from uses group by bill_id, line_no, delivery_id, place
    ),
    -- What return k took, back in: part of the states before it.
    took as (
      select bill_id, line_no, delivery_id, place, -qty as qty, k from wrote where qty < 0 and place <> 'waiting'
      union all
      select bill_id, line_no, null, 'waiting', -sum(qty), k from wrote where place = 'waiting' or qty > 0 group by bill_id, line_no, k
    ),
    earlier as (
      select x.bill_id, x.line_no, j.j, x.delivery_id, x.place, sum(x.qty) as qty
      from returned n
      cross join lateral generate_series(0, n.n - 1) as j(j)
      join (select bill_id, line_no, delivery_id, place, qty, 2147483647 as k from now union all select bill_id, line_no, delivery_id, place, qty, k from took) x
        on x.bill_id = n.bill_id and x.line_no = n.line_no and x.k > j.j
      group by x.bill_id, x.line_no, j.j, x.delivery_id, x.place
    ),
    parts as (
      select x.bill_id, x.line_no, coalesce(n.n, 0) as j, x.delivery_id, x.place, x.qty
      from now x left join returned n on n.bill_id = x.bill_id and n.line_no = x.line_no
      where x.qty <> 0
      union all
      select * from earlier where qty <> 0
    ),
    -- A state that holds nothing has no row: it cost nothing. A delivery of size 0 is one whose purchase was cancelled, or
    -- its line removed, after these goods came back: it has no price and won't get one, so the line's own counts for good.
    costed as materialized (
      select x.bill_id, x.line_no, x.j,
        bool_and((d.value is not null and d.size > 0) or l.each is not null) as known,
        bool_and(x.place = 'closed' or d.value is not null or coalesce(d.size = 0, false)) as final,
        ${rounded(sql`sum(case when d.value is not null and d.size > 0 then ${exact(sql`d.value * 100 * x.qty`)} / d.size
          else ${exact(sql`coalesce(l.each, 0) * 100 * x.qty`)} / l.per end)`)} as cost
      from parts x
      join lines l on l.bill_id = x.bill_id and l.line_no = x.line_no
      left join delivery d on d.shop_id = ${shop} and d.id = x.delivery_id
      group by x.bill_id, x.line_no, x.j
      union all
      select l.bill_id, l.line_no, j.j, l.each is not null, true,
        ${rounded(sql`coalesce(l.each, 0) * 100 * (l.qty - coalesce((select sum(b.took) from back b where b.bill_id = l.bill_id and b.line_no = l.line_no and b.k <= j.j), 0))`)}
      from lines l
      left join returned n on n.bill_id = l.bill_id and n.line_no = l.line_no
      cross join lateral generate_series(0, coalesce(n.n, 0)) as j(j)
      where l.flat
    ),
    -- known is of all that was sold (state 0), for the line and all its returns.
    entries as (
      select b.bill_date as day, b.created_at as moment, b.branch_id, b.staff, l.variant_id, l.sales, coalesce(c.known, true) as known,
        coalesce(c.cost, 0) as cost, case when c.final then 0 else coalesce(c.cost, 0) end as open, l.qty * l.per as qty
      from lines l
      join bills b on b.id = l.bill_id
      left join costed c on c.bill_id = l.bill_id and c.line_no = l.line_no and c.j = 0
      union all
      select r.return_date, r.created_at, r.branch_id, r.staff, l.variant_id, -r.sales, coalesce(c0.known, true),
        coalesce(c.cost, 0) - coalesce(was.cost, 0),
        case when c.final then 0 else coalesce(c.cost, 0) end - case when was.final then 0 else coalesce(was.cost, 0) end,
        -r.qty * l.per
      from back r
      join lines l on l.bill_id = r.bill_id and l.line_no = r.line_no
      left join costed c on c.bill_id = r.bill_id and c.line_no = r.line_no and c.j = r.k
      left join costed was on was.bill_id = r.bill_id and was.line_no = r.line_no and was.j = r.k - 1
      left join costed c0 on c0.bill_id = r.bill_id and c0.line_no = r.line_no and c0.j = 0
      union all
      select bill_date, created_at, branch_id, staff, null::uuid, round_off * 100, true, 0, 0, 0 from bills where round_off <> 0
      union all
      -- A return's goods are its lines and its round-off.
      select return_date, created_at, branch_id, staff, null::uuid, -round_off * 100, true, 0, 0, 0 from returns where round_off <> 0
    )
    select ${KEYS[by]} as key,
      sum(e.sales)::numeric(40,0)::text as sales,
      coalesce(sum(e.sales) filter (where e.known), 0)::numeric(40,0)::text as "knownSales",
      coalesce(sum(e.cost) filter (where e.known), 0)::numeric(40,0)::text as cost,
      coalesce(sum(e.sales) filter (where not e.known), 0)::numeric(40,0)::text as "unknownSales",
      coalesce(sum(e.open) filter (where e.known), 0)::numeric(40,0)::text as "notFinal",
      sum(e.qty)::numeric(40,3)::text as qty
    from entries e
    ${by === 'product' || by === 'category'
      ? sql`left join variant v on v.shop_id = ${shop} and v.id = e.variant_id left join product p on p.shop_id = ${shop} and p.id = v.product_id`
      : by === 'minute'
        ? sql`cross join (select timezone from shop where id = ${shop}) z`
        : sql``}
    where ${within(sql`e.day`)}
    group by 1`);
  // formatQty takes no sign, and pads nothing.
  const qty = (text: string) => {
    const n = BigInt(text.replace('.', ''));
    return n < 0n ? `-${formatQty(-n)}` : formatQty(n);
  };
  return new Map(
    rows.map((r) => [
      r.key,
      {
        sales: BigInt(r.sales),
        knownSales: BigInt(r.knownSales),
        cost: BigInt(r.cost),
        unknownSales: BigInt(r.unknownSales),
        notFinal: BigInt(r.notFinal),
        qty: qty(r.qty),
      },
    ]),
  );
}

const MAX_MONTHS = 13; // a year, and one more to compare with
const monthNo = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const monthAt = (n: number) => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
const lastDayOf = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

const nothing = (monthOver: boolean): Earned => ({
  goods: { sales: 0n, knownSales: 0n, cost: 0n, unknownSales: 0n, notFinal: 0n, qty: '0' },
  losses: { stock: 0n, letGo: 0n, cash: 0n, suppliers: 0n, advances: 0n },
  used: 0n,
  expenses: [],
  charges: 0n,
  staff: 0n,
  otherIncome: 0n,
  earned: 0n,
  notCounted: 0n,
  assetsBought: 0n,
  assetsSold: 0n,
  open: { monthOver, unpaidPeople: 0, waitingExpenses: 0, lossesWithoutCost: 0, usedWithoutCost: 0 },
});

/**
 * What the shop really earned in whole months ('YYYY-MM', at most 13), keyed `month|branch`: an entry for every month
 * and branch asked for. `branchIds` must have been checked by the caller.
 */
export async function reallyEarned(tx: Tx, shopId: string, branchIds: string[], months: { from: string; to: string }): Promise<Map<string, Earned>> {
  const [first, last] = [monthNo(months.from), monthNo(months.to)];
  if (!(last >= first && last - first < MAX_MONTHS)) throw new RangeError(`reallyEarned: 1 to ${MAX_MONTHS} months`);
  const out = new Map<string, Earned>();
  if (branchIds.length === 0) return out;
  const list = Array.from({ length: last - first + 1 }, (_, i) => monthAt(first + i));
  const [from, to] = [`${months.from}-01`, lastDayOf(months.to)];

  const shop = sql`${shopId}::uuid`;
  const branches = sql`array[${sql.join(branchIds.map((id) => sql`${id}::uuid`), sql`, `)}]`;
  const within = (day: SQL) => sql`${day} between ${from}::date and ${to}::date`;
  const rows = async <T extends Record<string, unknown>>(query: SQL) => (await tx.execute<T>(query)).rows;
  const [{ timezone }] = (await rows<{ timezone: string }>(sql`select timezone from shop where id = ${shop}`)) as [{ timezone: string }];
  const today = todayIn(timezone);
  for (const month of list) for (const branch of branchIds) out.set(`${month}|${branch}`, nothing(lastDayOf(month) < today));
  const at = (month: string, branch: string) => out.get(`${month}|${branch}`)!;
  /** The day a moment falls on where the shop is. */
  const dayOf = (moment: SQL) => sql`(${moment} at time zone ${timezone})::date`;
  const monthOf = (day: SQL) => sql`to_char(${day}, 'YYYY-MM')`;

  // ─── Goods
  // First: it also sets how the planner reads the rest.
  for (const [key, goods] of await goodsProfit(tx, shopId, branchIds, { from, to }, 'monthBranch')) out.get(key)!.goods = goods;

  // ─── Stock that left without being sold: a loss, or taken out for another reason
  const moved = await rows<{ id: string; month: string; branch: string; isLoss: boolean; qty: string; inPieces: boolean; lossEach: string | null; lossSaved: boolean; lossValue: string | null; packSize: string | null }>(sql`
    select m.id, ${monthOf(dayOf(sql`m.created_at`))} as month, m.branch_id as branch, m.is_loss as "isLoss", m.qty::text as qty, m.in_pieces as "inPieces",
      m.loss_each::text as "lossEach", m.loss_saved as "lossSaved", m.loss_value::text as "lossValue", p.pack_size::text as "packSize"
    from stock_movement m
    join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    where m.shop_id = ${shop} and m.branch_id = any(${branches}) and m.type in ('out', 'write_off') and ${within(dayOf(sql`m.created_at`))}
      -- By count, 'out' is what a count found by mistake, going again: it never was stock that left.
      and not (m.type = 'out' and m.by_count)`);
  const losses = moved.filter((m) => m.isLoss);
  const worth = await lossValues(tx, shopId, losses.filter((m) => !m.lossSaved));
  for (const m of losses) {
    const value = m.lossSaved ? (m.lossValue === null ? null : parseMoney(m.lossValue)) : (worth.get(m.id) ?? null);
    if (value === null) at(m.month, m.branch).open.lossesWithoutCost++;
    else at(m.month, m.branch).losses.stock += value;
  }
  // Other reasons: only what has a price. A movement of a purchase or a return to a supplier took no uses of its own.
  const others = moved.filter((m) => !m.isLoss);
  const taken = byMovement(await usesOf(tx, shopId, { movementIds: others.map((m) => m.id) }));
  for (const m of others) {
    const priced = (taken.get(m.id) ?? []).flatMap((u) =>
      u.delivery?.value == null ? [] : [{ qty: u.qty, size: u.delivery.size, value: u.delivery.value, final: true }],
    );
    at(m.month, m.branch).notCounted += costOf(priced, { figure: null, per: 1000n }).cost!;
  }

  // ─── Used in the shop: uses less what was put back, each in the month of its own day
  const uses = await rows<{ id: string; month: string; branch: string; type: string; qty: string; inPieces: boolean; lossEach: string | null; packSize: string | null; stillOut: boolean }>(sql`
    select m.id, ${monthOf(dayOf(sql`m.created_at`))} as month, m.branch_id as branch, m.type, m.qty::text as qty, m.in_pieces as "inPieces",
      m.loss_each::text as "lossEach", p.pack_size::text as "packSize",
      -- A use with something still out: one put back whole has no cost to know.
      m.type = 'used' and m.qty > coalesce(b.qty, 0) as "stillOut"
    from stock_movement m
    join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    left join ${putBacks(shopId)} on b.use_id = m.id
    where m.shop_id = ${shop} and m.branch_id = any(${branches}) and m.type in ('used', 'used_back') and ${within(dayOf(sql`m.created_at`))}`);
  const cost = await usedValues(tx, shopId, uses);
  for (const m of uses) {
    const value = cost.get(m.id) ?? null;
    if (value !== null) at(m.month, m.branch).used += value;
    else if (m.stillOut) at(m.month, m.branch).open.usedWithoutCost++;
  }

  // ─── Let go: on bills, and udhaar written off; less what was reversed and what returns gave back
  const letGo = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`day`)} as month, branch, sum(amount)::text as amount from (
      select bill_date as day, branch_id as branch, short as amount from bill
      where shop_id = ${shop} and branch_id = any(${branches}) and cancelled_at is null and short <> 0 and ${within(sql`bill_date`)}
      union all
      -- A reversal comes off where the write-off was, also when another branch made it.
      select e.on_date, coalesce(w.branch_id, e.branch_id), -e.amount from customer_entry e
      left join customer_entry w on w.shop_id = e.shop_id and w.id = e.reverses
      where e.shop_id = ${shop} and (e.type = 'write_off' or (e.type = 'reversal' and w.type = 'write_off'))
        and coalesce(w.branch_id, e.branch_id) = any(${branches}) and ${within(sql`e.on_date`)}
      union all
      -- Of what comes back, goods - value was let go on the bill and lost was written off or let go since.
      select return_date, branch_id, -(goods - value + lost) from bill_return
      where shop_id = ${shop} and branch_id = any(${branches}) and ${within(sql`return_date`)}
    ) x group by 1, 2`);
  for (const r of letGo) at(r.month, r.branch).losses.letGo += paise(r.amount);

  // ─── The cash book
  // A difference explained later counts when it was explained, so that it meets the count that found it.
  const cash = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`day`)} as month, branch_id as branch, (-sum(amount))::text as amount from (
      select case when kind = 'already_counted' then ${dayOf(sql`created_at`)} else on_date end as day, branch_id, amount from cash_line
      where shop_id = ${shop} and branch_id = any(${branches}) and kind in ('count', 'bank_difference', 'already_counted')
        -- A cover meets what a count booked. The first count of a drawer books nothing, so there the cover of an asset sale
        -- or of its undo would stand alone, and an asset is never part of profit. Which count: the one the sale's money
        -- first met, the last one before it where it was entered as from before that.
        and not (kind = 'already_counted' and asset_sale_id is not null and exists (
          select 1 from cash_line s where s.shop_id = cash_line.shop_id and s.asset_sale_id = cash_line.asset_sale_id and s.kind = 'asset_sold'
            and s.period + (not exists (select 1 from cash_line v where v.shop_id = s.shop_id and v.covers = s.id))::int = 1))
    ) x where ${within(sql`day`)} group by 1, 2`);
  for (const r of cash) at(r.month, r.branch).losses.cash += paise(r.amount);
  const income = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`day`)} as month, branch, sum(amount)::text as amount from (
      select on_date as day, branch_id as branch, amount from cash_line
      where shop_id = ${shop} and branch_id = any(${branches}) and kind = 'other_in' and ${within(sql`on_date`)}
      union all
      -- An undo of a bank line may be made in another branch.
      select u.on_date, l.branch_id, u.amount from cash_line u
      join cash_line l on l.shop_id = u.shop_id and l.id = u.undoes and l.kind = 'other_in'
      where u.shop_id = ${shop} and u.kind = 'undo' and l.branch_id = any(${branches}) and ${within(sql`u.on_date`)}
    ) x group by 1, 2`);
  for (const r of income) at(r.month, r.branch).otherIncome += paise(r.amount);

  await purchaseCharges();
  await supplierLosses();

  // ─── Staff: confirmed payslips; less what of them was turned into an advance. Advances let go are a loss.
  const staff = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`day`)} as month, branch_id as branch, sum(amount)::text as amount from (
      -- The month of slipMonth.
      select coalesce(to_day, ${dayOf(sql`created_at`)}) as day, branch_id, total as amount from payslip
      where shop_id = ${shop} and branch_id = any(${branches}) and undone_at is null
      union all
      select on_date, branch_id, -advance from person_entry
      where shop_id = ${shop} and branch_id = any(${branches}) and kind in ('overpaid', 'overpaid_undone')
    ) x where ${within(sql`day`)} group by 1, 2`);
  for (const r of staff) at(r.month, r.branch).staff += paise(r.amount);
  const advances = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`on_date`)} as month, branch_id as branch, (-sum(advance))::text as amount from person_entry
    where shop_id = ${shop} and branch_id = any(${branches}) and kind in ('let_go', 'let_go_undone') and ${within(sql`on_date`)}
    group by 1, 2`);
  for (const r of advances) at(r.month, r.branch).losses.advances += paise(r.amount);

  await expenses();
  await unpaidPeople();

  // ─── Assets bought and sold: beside the figures, not in them
  // What the shop owes for a purchase, which is its prices times how many: they are with GST, with nothing beside them.
  const bought = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`p.bill_date`)} as month, p.branch_id as branch, sum(l.price * l.how_many)::text as amount
    from purchase p join purchase_asset l on l.shop_id = p.shop_id and l.purchase_id = p.id
    where p.shop_id = ${shop} and p.branch_id = any(${branches}) and p.kind = 'assets' and p.state = 'live' and ${within(sql`p.bill_date`)}
    group by 1, 2`);
  for (const r of bought) at(r.month, r.branch).assetsBought += paise(r.amount);
  const sold = await rows<{ month: string; branch: string; amount: string }>(sql`
    select ${monthOf(sql`on_day`)} as month, branch_id as branch, sum(amount)::text as amount from asset_sale
    where shop_id = ${shop} and branch_id = any(${branches}) and undone_at is null and ${within(sql`on_day`)}
    group by 1, 2`);
  for (const r of sold) at(r.month, r.branch).assetsSold += paise(r.amount);

  for (const e of out.values()) {
    const { stock, letGo, cash, suppliers, advances } = e.losses;
    e.expenses.sort((a, b) => a.name.localeCompare(b.name));
    e.earned =
      e.goods.knownSales - e.goods.cost - (stock + letGo + cash + suppliers + advances) - e.used -
      e.expenses.reduce((n, x) => n + x.amount, 0n) - e.charges - e.staff + e.otherIncome;
  }
  return out;

  // Other charges of a purchase, and how far the supplier's total is from the lines', on the bill date.
  async function purchaseCharges() {
    const bought = await rows<PurchaseTerms & { month: string; branch: string; charges: string }>(sql`
      select id, ${monthOf(sql`bill_date`)} as month, branch_id as branch, prices_with_gst as "pricesWithGst", cost_with_gst as "costWithGst",
        discount::text as discount, charges::text as charges, typed_total::text as "typedTotal"
      from purchase where shop_id = ${shop} and branch_id = any(${branches}) and state = 'live' and ${within(sql`bill_date`)}
        and (charges <> 0 or typed_total is not null)`);
    const totals = await totalsOf(bought.filter((p) => p.typedTotal !== null));
    // Of a purchase with a price missing only what is known: its rounding is 0.
    for (const p of bought) at(p.month, p.branch).charges += parseMoney(p.charges) + (totals.get(p.id)?.rounding ?? 0n);
  }

  async function totalsOf(purchases: PurchaseTerms[]) {
    if (purchases.length === 0) return new Map<string, ReturnType<typeof purchaseTotals> & { lineNos: number[] }>();
    const lines = await rows<{ id: string; lineNo: number; qty: string; price: string | null; gstRate: string }>(sql`
      select purchase_id as id, line_no as "lineNo", qty::text as qty, price::text as price, gst_rate::text as "gstRate" from purchase_line
      where shop_id = ${shop} and purchase_id = any(${sql.param(purchases.map((p) => p.id))}::uuid[]) and not removed
      order by purchase_id, line_no`);
    const by = Map.groupBy(lines, (l) => l.id);
    return new Map(
      purchases.map((p) => {
        const own = by.get(p.id) ?? [];
        const totals = purchaseTotals(
          own.map((l) => ({ price: l.price === null ? null : parseMoney(l.price), qty: parseQty(l.qty), gstRate: parseMoney(l.gstRate) })),
          {
            pricesWithGst: p.pricesWithGst,
            costWithGst: p.costWithGst,
            discount: parseMoney(p.discount),
            charges: parseMoney(p.charges),
            typedTotal: p.typedTotal === null ? null : parseMoney(p.typedTotal),
          },
        );
        return [p.id, { ...totals, lineNos: own.map((l) => l.lineNo) }];
      }),
    );
  }

  // What a supplier didn't give for goods that went back. It was typed with GST; where the GST is claimed back (the
  // cost is without it), that part of it is no cost.
  async function supplierLosses() {
    const returned = await rows<PurchaseTerms & { returnId: string; month: string; branch: string; settle: string; valueOff: string; lineNo: number; qty: string; value: string | null; arrived: string; givenUp: string }>(sql`
      select r.id as "returnId", ${monthOf(sql`r.on_date`)} as month, r.branch_id as branch, r.settle, r.value_off::text as "valueOff",
        l.line_no as "lineNo", l.qty::text as qty, l.value::text as value, l.arrived::text as arrived, l.given_up::text as "givenUp",
        p.id, p.prices_with_gst as "pricesWithGst", p.cost_with_gst as "costWithGst", p.discount::text as discount, p.charges::text as charges,
        p.typed_total::text as "typedTotal"
      from supplier_return r
      join supplier_return_line l on l.shop_id = r.shop_id and l.return_id = r.id
      join purchase p on p.shop_id = r.shop_id and p.id = r.purchase_id
      where r.shop_id = ${shop} and r.branch_id = any(${branches}) and r.undone_at is null and r.value_off <> 0 and ${within(sql`r.on_date`)}`);
    const totals = await totalsOf([...new Map(returned.filter((r) => !r.costWithGst).map((r) => [r.id, r])).values()]);
    const SCALE = 10n ** 12n;
    for (const lines of Map.groupBy(returned, (r) => r.returnId).values()) {
      // What of the goods counts as money, and of that what is cost.
      let worth = 0n;
      let cost = 0n; // times SCALE
      for (const l of lines) {
        const value = l.value === null ? 0n : parseMoney(l.value);
        // Of a replacement only what will not come.
        const counts =
          l.settle !== 'replacement' ? value : parseQty(l.givenUp) === 0n ? 0n : value - divideRound(value * parseQty(l.arrived), parseQty(l.qty));
        const t = totals.get(l.id);
        const line = t?.lines[t.lineNos.indexOf(l.lineNo)];
        worth += counts;
        cost += !line || line.total === 0n ? counts * SCALE : (counts * line.value! * SCALE) / line.total;
      }
      if (worth === 0n) continue;
      const { valueOff, month, branch } = lines[0]!;
      // A price corrected downwards can leave the goods worth less than what was typed.
      const off = parseMoney(valueOff) < worth ? parseMoney(valueOff) : worth;
      at(month, branch).losses.suppliers += divideRound(off * cost, worth * SCALE);
    }
  }

  // Paid expenses, in the month each belongs to, or evenly over its months. Waiting ones are only counted.
  async function expenses() {
    const found = await rows<{ branch: string; categoryId: string; name: string; state: string; amount: string; months: number; start: string }>(sql`
      select e.branch_id as branch, e.category_id as "categoryId", c.name, e.state,
        (e.amount - case when e.gst_claimed then coalesce(e.gst, 0) else 0 end)::text as amount,
        coalesce(e.months, 1) as months, ${monthOf(sql`e.cost_date`)} as start
      from expense e join expense_category c on c.shop_id = e.shop_id and c.id = e.category_id
      where e.shop_id = ${shop} and e.branch_id = any(${branches}) and e.state in ('paid', 'waiting')
        and e.cost_date <= ${to}::date and e.cost_date >= ${from}::date - interval '119 months'`);
    for (const x of found) {
      for (const month of list) {
        const n = monthNo(month) - monthNo(x.start);
        if (n < 0 || n >= x.months) continue;
        const e = at(month, x.branch);
        if (x.state === 'waiting') {
          e.open.waitingExpenses++;
          continue;
        }
        const amount = spread(parseMoney(x.amount), x.months, x.start, month);
        const same = e.expenses.find((c) => c.categoryId === x.categoryId);
        if (same) same.amount += amount;
        else e.expenses.push({ categoryId: x.categoryId, name: x.name, amount });
      }
    }
  }

  // Who worked in a month and has days of it on no payslip: what payMonth offers next (nextPeriod), month by month.
  async function unpaidPeople() {
    const people = await rows<{ id: string; branch: string }>(sql`
      select id, branch_id as branch from person where shop_id = ${shop} and branch_id = any(${branches})`);
    if (people.length === 0) return;
    const ids = people.map((p) => p.id);
    // Without marks: whether a day is on a payslip doesn't depend on them.
    const facts = await factsOf(tx, shopId, ids, to, from);
    const slips = await rows<{ personId: string; kind: 'monthly' | 'daily'; from: string; to: string }>(sql`
      select person_id as "personId", kind, from_day::text as from, to_day::text as to from payslip
      where shop_id = ${shop} and person_id = any(${sql.param(ids)}::uuid[]) and undone_at is null and from_day is not null and to_day >= ${from}::date`);
    const paid = Map.groupBy(slips, (s) => s.personId);
    for (const p of people) {
      const f = facts.get(p.id)!;
      for (const month of list) {
        const [start, end] = [`${month}-01`, lastDayOf(month)];
        const stretches = f.stretches
          .filter((s) => s.from <= end && (s.to === null || s.to >= start))
          .map((s) => ({ from: s.from > start ? s.from : start, to: s.to !== null && s.to < end ? s.to : end }));
        if (nextPeriod({ ...f, stretches }, paid.get(p.id) ?? [], end < today ? end : today)) at(month, p.branch).open.unpaidPeople++;
      }
    }
  }
}

type PurchaseTerms = { id: string; pricesWithGst: boolean; costWithGst: boolean; discount: string; charges: string; typedTotal: string | null };
