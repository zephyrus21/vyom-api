// The Bills page: the list, one bill, the day's totals and cancelling. Making a bill is in billing.ts.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { billDetailOf } from '../bills.ts';
import type { billMethod } from '../shared/bill-schemas.ts';
import { noCashBack } from '../cashbook.ts';
import { cancelBill, previewCancel } from '../cancel.ts';
import { searchPatterns } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { bill, shop } from '../db/schema.ts';
import {
  billCancelBody,
  billCancelResponse,
  billDetail,
  billSearchBody,
  billSearchResponse,
  cancelPreview,
  daySummaryQuery,
  daySummaryResponse,
  weekSummaryResponse,
  type BillSearchBody,
} from '../shared/billing-schemas.ts';
import { formatMoney, formatSignedMoney, parseMoney } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import { todayIn } from '../shared/stock-rules.ts';
import { planWholeShop, productIdParam as idParam } from './products.ts';

const PAGE = 50;
const CLOSED = 'This branch is closed. Ask the owner to cancel the bill, or to open the branch.';
const params = z.object({ id: z.string() });

// A page of bills, newest first. `branches` are the ones the person may see here.
export async function searchBills(tx: Tx, shopId: string, branches: string[], q: BillSearchBody) {
  const inBranches = sql`b.branch_id in (${sql.join(branches.map((id) => sql`${id}::uuid`), sql`, `)})`;
  const onUdhaar = sql`exists (select 1 from bill_payment p where p.shop_id = b.shop_id and p.bill_id = b.id and p.method = 'udhaar')`;
  const conds: SQL[] = [sql`b.shop_id = ${shopId}::uuid`, inBranches];
  if (q.search) {
    const p = searchPatterns(q.search);
    const byPhone = p.phone === null ? sql`` : sql` or b.customer_phone like ${p.phone}`;
    conds.push(sql`(b.number ilike ${p.text} or b.customer_name ilike ${p.text}${byPhone})`);
  }
  if (q.from) conds.push(sql`b.bill_date >= ${q.from}::date`);
  if (q.to) conds.push(sql`b.bill_date <= ${q.to}::date`);
  if (q.cancelled !== undefined) conds.push(q.cancelled ? sql`b.cancelled_at is not null` : sql`b.cancelled_at is null`);
  if (q.udhaar !== undefined) conds.push(q.udhaar ? onUdhaar : sql`not ${onUdhaar}`);
  if (q.returned !== undefined) {
    const has = sql`exists (select 1 from bill_return r where r.shop_id = b.shop_id and r.bill_id = b.id)`;
    conds.push(q.returned ? has : sql`not ${has}`);
  }
  if (q.kind) conds.push(sql`b.invoice_type = ${q.kind}`);
  if (q.staffId) conds.push(sql`b.actor = ${q.staffId}::uuid`);
  if (q.customerId) conds.push(sql`b.customer_id = ${q.customerId}::uuid`);
  if (q.before) {
    const { rows } = await tx.execute(sql`select 1 from bill b where b.shop_id = ${shopId}::uuid and ${inBranches} and b.id = ${q.before}::uuid`);
    if (rows.length === 0) throw new AppError('VALIDATION', 'That page is out of date. Search again.');
    conds.push(sql`(b.created_at, b.id) < (select created_at, id from bill where shop_id = ${shopId}::uuid and id = ${q.before}::uuid)`);
  }
  // One row past the page shows that there is a next one. Payments are joined after the page is cut.
  const { rows } = await tx.execute(sql`
    with page as (
      select b.id, b.shop_id, b.branch_id, b.number, b.invoice_type, b.bill_date, b.created_at, b.customer_name, b.customer_phone,
        b.total, b.cancelled_at, b.actor_name
      from bill b where ${sql.join(conds, sql` and `)}
      order by b.created_at desc, b.id desc limit ${PAGE + 1}
    )
    select page.id, page.number, page.invoice_type as kind, page.bill_date::text as date,
      to_char(page.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, page.branch_id, br.name as branch_name,
      page.customer_name, page.customer_phone, page.total::text as total, coalesce(p.amount, 0)::text as udhaar,
      page.cancelled_at is not null as cancelled, page.actor_name,
      array(select w.method::text from bill_payment w where w.shop_id = page.shop_id and w.bill_id = page.id
        order by array_position(array['cash', 'upi', 'card', 'udhaar', 'credit', 'exchange'], w.method::text)) as paid_by
    from page
    join branch br on br.shop_id = page.shop_id and br.id = page.branch_id
    left join bill_payment p on p.shop_id = page.shop_id and p.bill_id = page.id and p.method = 'udhaar'
    order by page.created_at desc, page.id desc`);
  const items = rows.slice(0, PAGE).map((r) => ({
    id: r.id as string,
    number: r.number as string,
    kind: r.kind as 'gst' | 'normal' | 'supply',
    date: r.date as string,
    at: r.at as string,
    branchId: r.branch_id as string,
    branchName: r.branch_name as string,
    customerName: r.customer_name as string,
    customerPhone: r.customer_phone as string,
    total: formatMoney(parseMoney(r.total as string)),
    udhaar: formatMoney(parseMoney(r.udhaar as string)),
    cancelled: r.cancelled as boolean,
    staffName: r.actor_name as string,
    paidBy: r.paid_by as z.infer<typeof billMethod>[],
  }));
  return { items, next: rows.length > PAGE ? items[PAGE - 1]!.id : null };
}

// ponytail: reads the branch's bills once for those who have made one; keep a list of them if that gets slow.
async function staffOf(tx: Tx, shopId: string, branchId: string) {
  const { rows } = await tx.execute(sql`
    select u.id, u.name from app_user u
    where u.shop_id = ${shopId}::uuid and (u.role = 'Owner'
      or exists (select 1 from user_branch ub where ub.shop_id = u.shop_id and ub.user_id = u.id and ub.branch_id = ${branchId}::uuid)
      or u.id in (select actor from bill where shop_id = ${shopId}::uuid and branch_id = ${branchId}::uuid and actor is not null))
    order by lower(u.name) collate "und-x-icu", u.id`);
  return rows.map((r) => ({ id: r.id as string, name: r.name as string }));
}

type Way = 'cash' | 'upi' | 'card';
const WAYS: Way[] = ['cash', 'upi', 'card'];

const mineIn = (shopId: string, branchId: string) => sql`b.shop_id = ${shopId}::uuid and b.branch_id = ${branchId}::uuid`;
const cancelDayIn = (timezone: string) => sql`(b.cancelled_at at time zone ${timezone})::date`;

// The money that moved in this branch from `from` to `to`, by the shop's date: the one rule of the day's totals and of
// the seven days. A payment reversed counts against the branch that took it.
// ponytail: reads the branch's bills and the shop's entries without a date index; add one if it gets slow.
async function moneyOf(tx: Tx, shopId: string, branchId: string, timezone: string, from: string, to: string) {
  const mine = mineIn(shopId, branchId);
  const cancelDay = cancelDayIn(timezone);
  const within = (day: SQL) => sql`${day} between ${from}::date and ${to}::date`;
  const { rows } = await tx.execute(sql`
    -- Udhaar of an exchange's bill is only newly given above what its return took off the old one.
    select 'bill' as what, p.method, b.bill_date::text as day,
        sum(case when p.method = 'udhaar' then greatest(p.amount - coalesce(t.lowered, 0), 0) else p.amount end)::text as amount
      from bill b join bill_payment p on p.shop_id = b.shop_id and p.bill_id = b.id
      left join bill_return t on t.shop_id = b.shop_id and t.id = b.exchange_return_id
      where ${mine} and ${within(sql`b.bill_date`)} group by p.method, b.bill_date
    union all
    select case when ${noCashBack(shopId, sql`b.id`)} then 'wrong' else 'returned' end, b.returned_method, ${cancelDay}::text, sum(b.returned_amount)::text
      from bill b where ${mine} and ${within(cancelDay)} and b.returned_method is not null group by 1, 2, 3
    union all
    -- Money of returns and exchanges is on their slips; their account entries name a bill, so 'handed' leaves them out.
    select 'slip', r.given_method, r.return_date::text, sum(r.given)::text from bill_return r
      where r.shop_id = ${shopId}::uuid and r.branch_id = ${branchId}::uuid and ${within(sql`r.return_date`)} and r.given_method is not null
      group by r.given_method, r.return_date
    union all
    select 'received', e.method, e.on_date::text, sum(-e.amount)::text from customer_entry e
      where e.shop_id = ${shopId}::uuid and e.branch_id = ${branchId}::uuid and ${within(sql`e.on_date`)} and e.type = 'payment' group by e.method, e.on_date
    union all
    select 'reversed', x.method, e.on_date::text, sum(e.amount)::text
      from customer_entry e join customer_entry x on x.shop_id = e.shop_id and x.id = e.reverses and x.type = 'payment'
      where e.shop_id = ${shopId}::uuid and x.branch_id = ${branchId}::uuid and ${within(sql`e.on_date`)} and e.type = 'reversal' group by x.method, e.on_date
    union all
    -- A refund with a bill is part of that bill's returned amount.
    select 'handed', e.method, e.on_date::text, sum(e.amount)::text from customer_entry e
      where e.shop_id = ${shopId}::uuid and e.branch_id = ${branchId}::uuid and ${within(sql`e.on_date`)} and e.type = 'refund' and e.bill_id is null
      group by e.method, e.on_date`);
  // One day's amount of a kind of movement; `net` is what came in less what went out, one way.
  return (day: string) => {
    const of = (what: string, method: string) => parseMoney((rows.find((r) => r.day === day && r.what === what && r.method === method)?.amount as string | undefined) ?? '0');
    const net = (w: Way) => of('bill', w) + of('received', w) - of('reversed', w) - of('returned', w) - of('wrong', w) - of('handed', w) - of('slip', w);
    return { of, net, taken: formatSignedMoney(WAYS.reduce((sum, w) => sum + net(w), 0n)) };
  };
}

async function timezoneOf(tx: Tx, shopId: string) {
  const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
  return s!.timezone;
}

// The day's money and bills in this branch.
async function daySummary(tx: Tx, shopId: string, branchId: string, date: string) {
  const timezone = await timezoneOf(tx, shopId);
  const { of, net, taken } = (await moneyOf(tx, shopId, branchId, timezone, date, date))(date);
  const mine = mineIn(shopId, branchId);
  const cancelledThatDay = sql`${cancelDayIn(timezone)} = ${date}::date`;
  const [counts] = (
    await tx.execute(sql`
      select count(*) filter (where b.bill_date = ${date}::date)::int as bills,
        coalesce(sum(b.short) filter (where b.bill_date = ${date}::date), 0)::text as short,
        count(*) filter (where ${cancelledThatDay})::int as cancellations
      from bill b where ${mine}`)
  ).rows;

  const byWay = (value: (way: Way) => bigint) => Object.fromEntries(WAYS.map((w) => [w, formatSignedMoney(value(w))])) as Record<Way, string>;
  return {
    date,
    bills: counts!.bills as number,
    cancellations: counts!.cancellations as number,
    billPayments: { ...byWay((w) => of('bill', w)), udhaar: formatMoney(of('bill', 'udhaar')), credit: formatMoney(of('bill', 'credit')) },
    short: formatMoney(parseMoney(counts!.short as string)),
    udhaarReceived: byWay((w) => of('received', w)),
    udhaarReversed: byWay((w) => of('reversed', w)),
    cancelReturns: byWay((w) => of('returned', w)),
    cancelWrong: formatMoney(of('wrong', 'cash')),
    creditHandedBack: byWay((w) => of('handed', w)),
    returnsGiven: byWay((w) => of('slip', w)),
    net: byWay(net),
    taken,
  };
}

// The date `days` days from a YYYY-MM-DD date, in UTC: the date has no time of day to shift.
const shiftDate = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export function billRoutes(app: App): void {
  // The active branch; a customer's bills, those of every branch the person is assigned to.
  app.post(
    '/bills/search',
    { config: { access: 'shop', branch: true }, schema: { body: billSearchBody, response: { 200: billSearchResponse } } },
    async (req) => {
      requirePermission(req, 'bill.history');
      const { shopId, user } = req.shop;
      const branchId = req.branchId;
      const q = req.body;
      return withShop(shopId, async (tx) => {
        await planWholeShop(tx);
        const found = await searchBills(tx, shopId, q.customerId ? user.branchIds : [branchId], q);
        return { ...found, staff: await staffOf(tx, shopId, branchId) };
      });
    },
  );

  app.get(
    '/bills/summary',
    { config: { access: 'shop', branch: true }, schema: { querystring: daySummaryQuery, response: { 200: daySummaryResponse } } },
    async (req) => {
      requirePermission(req, 'bill.history');
      const { shopId } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        await planWholeShop(tx);
        return daySummary(tx, shopId, branchId, req.query.date);
      });
    },
  );

  app.get(
    '/bills/week',
    { config: { access: 'shop', branch: true }, schema: { querystring: daySummaryQuery, response: { 200: weekSummaryResponse } } },
    async (req) => {
      requirePermission(req, 'bill.history');
      const { shopId } = req.shop;
      const branchId = req.branchId;
      const end = req.query.date;
      return withShop(shopId, async (tx) => {
        await planWholeShop(tx);
        const dates = [6, 5, 4, 3, 2, 1, 0].map((back) => shiftDate(end, -back));
        const money = await moneyOf(tx, shopId, branchId, await timezoneOf(tx, shopId), dates[0]!, end);
        const days = dates.map((date) => ({ date, taken: money(date).taken }));
        return { days };
      });
    },
  );

  // With bill.history, a bill of any assigned branch. With bill.return, any of the active branch, to take it back.
  // With bill.create only, one's own of today in the active branch, to print it again.
  app.get(
    '/bills/:id',
    { config: { access: 'shop', branch: true }, schema: { params, response: { 200: billDetail } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const history = hasPermission(user, 'bill.history');
      const returns = hasPermission(user, 'bill.return');
      if (!history && !returns) requirePermission(req, 'bill.create');
      const id = idParam(req.params.id);
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        const [b] = await tx
          .select({ branchId: bill.branchId, actor: bill.actor, date: bill.billDate, timezone: shop.timezone })
          .from(bill)
          .innerJoin(shop, eq(shop.id, bill.shopId))
          .where(and(eq(bill.shopId, shopId), eq(bill.id, id)));
        const seen =
          b !== undefined &&
          (history
            ? user.branchIds.includes(b.branchId)
            : b.branchId === branchId && (returns || (b.actor === user.id && b.date === todayIn(b.timezone))));
        if (!seen) throw new AppError('NOT_FOUND');
        return billDetailOf(tx, shopId, id);
      });
    },
  );

  app.get(
    '/bills/:id/cancel',
    { config: { access: 'shop', branch: true }, schema: { params, response: { 200: cancelPreview } } },
    async (req) => {
      const id = idParam(req.params.id);
      const { shopId } = req.shop;
      // Refused here as the cancel would be, closed branch and all.
      return branchWrite(req, 'bill.cancel', (tx, actor, branchId) => previewCancel(tx, { shopId, branchId, actor }, id), {
        closedMessage: CLOSED,
      });
    },
  );

  app.post(
    '/bills/:id/cancel',
    { config: { access: 'shop', branch: true }, schema: { params, body: billCancelBody, response: { 200: billCancelResponse } } },
    async (req) => {
      const id = idParam(req.params.id);
      const { shopId } = req.shop;
      return branchWrite(
        req,
        'bill.cancel',
        async (tx, actor, branchId) => {
          const done = await cancelBill(tx, { shopId, branchId, actor }, id, req.body);
          const detail = await billDetailOf(tx, shopId, done.id);
          return { ...detail, notReturned: done.kept.map((k) => ({ ...k, name: detail.lines[k.line]!.name })) };
        },
        { closedMessage: CLOSED },
      );
    },
  );
}
