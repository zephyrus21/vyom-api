// Returns: finding the bill, the return form, taking the return, its slip and the list. The work is in returns.ts.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { searchPatterns } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { bill, billReturn, branch } from '../db/schema.ts';
import { createExchange, createReturn, returnDetailOf, returnState } from '../returns.ts';
import {
  billNumberQuery,
  billNumberResponse,
  exchangeAnswer,
  exchangeBody,
  returnBody,
  returnDetail,
  returnSearchBody,
  returnSearchResponse,
  returnState as returnStateResponse,
  type ReturnSearchBody,
} from '../shared/return-schemas.ts';
import { formatMoney, parseMoney } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import { planWholeShop, productIdParam as idParam } from './products.ts';

const PAGE = 50;
const CLOSED = 'This branch is closed. Ask the owner to take the return, or to open the branch.';
const params = z.object({ id: z.string() });

// The number as stored: in capitals, and with the last slash that a receipt's barcode leaves out (MN/N26270042).
const storedNumber = (typed: string) => typed.toUpperCase().replace(/^([^/]+\/N?[0-9]{4})([0-9]{4,})$/, '$1/$2');

// A page of the branch's returns, newest first.
async function searchReturns(tx: Tx, shopId: string, branchId: string, q: ReturnSearchBody) {
  const mine = sql`r.shop_id = ${shopId}::uuid and r.branch_id = ${branchId}::uuid`;
  const conds: SQL[] = [mine];
  if (q.search) {
    const p = searchPatterns(q.search);
    const byPhone = p.phone === null ? sql`` : sql` or s.phone like ${p.phone}`;
    const byKept = p.phone === null ? sql`` : sql` or r.kept_phone like ${p.phone}`;
    conds.push(sql`(s.number ilike ${p.text} or s.bill_number ilike ${p.text} or s.name ilike ${p.text}${byPhone} or r.kept_name ilike ${p.text}${byKept})`);
  }
  if (q.from) conds.push(sql`r.return_date >= ${q.from}::date`);
  if (q.to) conds.push(sql`r.return_date <= ${q.to}::date`);
  if (q.before) {
    const { rows } = await tx.execute(sql`select 1 from bill_return r where ${mine} and r.id = ${q.before}::uuid`);
    if (rows.length === 0) throw new AppError('VALIDATION', 'That page is out of date. Search again.');
    conds.push(sql`(r.created_at, r.id) < (select created_at, id from bill_return where shop_id = ${shopId}::uuid and id = ${q.before}::uuid)`);
  }
  // The customer is the bill's copy; who keeps the credit is found too.
  const { rows } = await tx.execute(sql`
    select r.id, s.number, r.kind, r.return_date::text as date,
      to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at, r.bill_id, s.bill_number,
      s.name, s.phone, r.value::text as value, r.given::text as given, r.actor_name
    from bill_return r
    join bill b on b.shop_id = r.shop_id and b.id = r.bill_id
    cross join lateral (select r.number, b.number as bill_number, b.customer_name as name, b.customer_phone as phone) s
    where ${sql.join(conds, sql` and `)}
    order by r.created_at desc, r.id desc limit ${PAGE + 1}`);
  const items = rows.slice(0, PAGE).map((r) => ({
    id: r.id as string,
    number: r.number as string,
    kind: r.kind as 'gst' | 'normal' | 'supply',
    date: r.date as string,
    at: r.at as string,
    billId: r.bill_id as string,
    billNumber: r.bill_number as string,
    customerName: r.name as string,
    customerPhone: r.phone as string,
    value: formatMoney(parseMoney(r.value as string)),
    given: formatMoney(parseMoney(r.given as string)),
    staffName: r.actor_name as string,
  }));
  return { items, next: rows.length > PAGE ? items[PAGE - 1]!.id : null };
}

export function returnRoutes(app: App): void {
  // Exactly one bill by its number, for someone who returns from it without the Bills page.
  app.get(
    '/bills/by-number',
    { config: { access: 'shop', branch: true }, schema: { querystring: billNumberQuery, response: { 200: billNumberResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      if (!hasPermission(user, 'bill.history')) requirePermission(req, 'bill.return');
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        const [b] = await tx
          .select({ id: bill.id, branchId: bill.branchId, branchName: branch.name })
          .from(bill)
          .innerJoin(branch, and(eq(branch.shopId, bill.shopId), eq(branch.id, bill.branchId)))
          .where(and(eq(bill.shopId, shopId), eq(bill.number, storedNumber(req.query.number))));
        if (!b || !user.branchIds.includes(b.branchId)) throw new AppError('NOT_FOUND', "We couldn't find a bill with that number. Check the number and try again.");
        if (b.branchId !== branchId) {
          throw new AppError('NOT_FOUND', `This bill is from the ${b.branchName} branch. Switch to that branch to open it.`, { branchId: b.branchId });
        }
        return { id: b.id };
      });
    },
  );

  app.get(
    '/bills/:id/return',
    { config: { access: 'shop', branch: true }, schema: { params, response: { 200: returnStateResponse } } },
    async (req) => {
      const id = idParam(req.params.id);
      const { shopId } = req.shop;
      // Refused here as the return would be, closed branch and all.
      return branchWrite(req, 'bill.return', (tx, actor, branchId) => returnState(tx, { shopId, branchId, actor }, id), { closedMessage: CLOSED });
    },
  );

  app.post(
    '/bills/:id/returns',
    { config: { access: 'shop', branch: true }, schema: { params, body: returnBody, response: { 201: returnDetail } } },
    async (req, reply) => {
      const id = idParam(req.params.id);
      const { shopId } = req.shop;
      const made = await branchWrite(req, 'bill.return', (tx, actor, branchId) => createReturn(tx, { shopId, branchId, actor }, id, req.body), {
        closedMessage: CLOSED,
      });
      return reply.code(201).send(made);
    },
  );

  app.post(
    '/bills/:id/exchange',
    { config: { access: 'shop', branch: true }, schema: { params, body: exchangeBody, response: { 201: exchangeAnswer } } },
    async (req, reply) => {
      requirePermission(req, 'bill.create');
      const id = idParam(req.params.id);
      const { shopId } = req.shop;
      const made = await branchWrite(req, 'bill.return', (tx, actor, branchId) => createExchange(tx, { shopId, branchId, actor }, id, req.body), {
        closedMessage: CLOSED,
      });
      return reply.code(201).send(made);
    },
  );

  // With bill.history, a return of any assigned branch. With bill.return only, one of the active branch, to print it.
  app.get(
    '/returns/:id',
    { config: { access: 'shop', branch: true }, schema: { params, response: { 200: returnDetail } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const history = hasPermission(user, 'bill.history');
      if (!history) requirePermission(req, 'bill.return');
      const id = idParam(req.params.id);
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        const [r] = await tx.select({ branchId: billReturn.branchId }).from(billReturn).where(and(eq(billReturn.shopId, shopId), eq(billReturn.id, id)));
        if (!r || !(history ? user.branchIds.includes(r.branchId) : r.branchId === branchId)) throw new AppError('NOT_FOUND');
        return returnDetailOf(tx, shopId, id);
      });
    },
  );

  // A body, not a query string: the search text can be a phone number or a name.
  app.post(
    '/returns/search',
    { config: { access: 'shop', branch: true }, schema: { body: returnSearchBody, response: { 200: returnSearchResponse } } },
    async (req) => {
      requirePermission(req, 'bill.history');
      const { shopId } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        await planWholeShop(tx);
        return searchReturns(tx, shopId, branchId, req.body);
      });
    },
  );
}
