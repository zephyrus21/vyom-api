import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { nextNumber, numberBranch, type NumberBranch } from '../bill-number.ts';
import { noCashBack, accountFor, checkSeenCount, coverOfUndo, isCovered, lockDrawers, postLines, shopToday, unchangedNote, type NewLine } from '../cashbook.ts';
import { accountsOf, addEntry, balanceOf, entriesOf, entryAt, findOrCreateCustomer, lockCustomer, paise, searchPatterns, type Customer, type NewEntry } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { dueOffer, dueOffers, loyaltyOf, pointsOf, type Loyalty } from '../loyalty.ts';
import { bill, billReturn, branch, customer, customerEntry, shop, shopSettings } from '../db/schema.ts';
import { once } from '../request-key.ts';
import {
  creditLimitBody,
  customerCreateBody,
  customerLookupBody,
  customerLookupResponse,
  customerPatchBody,
  customerPointsResponse,
  customerResponse,
  customerSearchBody,
  customerSearchResponse,
  pointsType,
  debtWriteOffBody,
  entriesQuery,
  entriesResponse,
  entryChangeResponse,
  openingBody,
  owingQuery,
  owingResponse,
  paymentBody,
  receiptCopyResponse,
  receiptResponse,
  refundBody,
  reverseBody,
} from '../shared/customer-schemas.ts';
import { formatMoney, formatSignedMoney, parseMoney } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, type PermissionKey } from '../shared/permissions.ts';
import { gstStateMismatch, GST_STATE_MESSAGE, idResponse } from '../shared/schemas.ts';
import { occasionDays, type Occasion } from '../shared/loyalty.ts';
import { accountOf, billsForgivenBy, type Entry, type EntryType } from '../shared/udhaar.ts';
import { productIdParam as idParam } from './products.ts';

const params = z.object({ id: z.string() });
const entryParams = z.object({ id: z.string(), entryId: z.string() });
const PAGE = 50;
const PHONE_CONSTRAINT = 'customer_shop_phone_key';
const LOOKUP_KEYS: PermissionKey[] = ['bill.create', 'customers.view', 'credit.receive'];
const REVERSIBLE: Partial<Record<EntryType, string>> = { opening: 'an opening balance', payment: 'a payment', write_off: 'a write-off' };

const phoneTakenOr = (error: unknown): unknown =>
  uniqueViolation(error) === PHONE_CONSTRAINT ? new AppError('CUSTOMER_PHONE_TAKEN') : error;

const refuse = (message: string) => new AppError('VALIDATION', message);
// What is left of an entry after its reversals, which carry the opposite sign. Signed like the entry.
const unreversed = (entries: Entry[], e: Entry): bigint =>
  entries.reduce((s, r) => (r.reverses === e.id ? s + r.amount : s), e.amount);

// Each live customer of the shop with balance, spend and visits. Bills count only while not cancelled.
export const customerStats = (shopId: string): SQL => sql`
  select c.id, c.name, c.phone, c.gstin, c.state_code, c.address, c.note, c.credit_limit::text as credit_limit, c.version,
    c.birthday, c.anniversary,
    c.birthday_set_on::text as birthday_set_on, c.anniversary_set_on::text as anniversary_set_on, coalesce(pt.points, 0)::int as points, coalesce(e.balance, 0.00) as balance, coalesce(b.spend, 0.00) - coalesce(x.value, 0.00) as spend, coalesce(b.visits, 0)::int as visits, b.last_visit
  from customer c
  left join (select customer_id, sum(points) as points from points_entry where shop_id = ${shopId}::uuid group by customer_id) pt
    on pt.customer_id = c.id
  left join (select customer_id, sum(amount) as balance from customer_entry where shop_id = ${shopId}::uuid group by customer_id) e
    on e.customer_id = c.id
  left join (select customer_id, sum(total) as spend, count(*) as visits, max(bill_date) as last_visit
    from bill where shop_id = ${shopId}::uuid and cancelled_at is null and customer_id is not null group by customer_id) b
    on b.customer_id = c.id
  -- What came back off their bills. A bill with a return is never cancelled.
  left join (select s.customer_id, sum(r.goods) as value from bill_return r join bill s on s.shop_id = r.shop_id and s.id = r.bill_id
    where r.shop_id = ${shopId}::uuid and s.customer_id is not null group by s.customer_id) x
    on x.customer_id = c.id
  where c.shop_id = ${shopId}::uuid and c.archived_at is null`;

// Everyone who owes, with the day their oldest debt began: for the udhaar list and the dashboard.
// ponytail: reads every entry of everyone who owes, to age the debts, at every opening of the dashboard; store the oldest date if that gets slow.
export async function owingNow(tx: Tx, shopId: string) {
  const today = await shopToday(tx, shopId);
  const { rows: people } = await tx.execute(sql`select id, name, phone from (${customerStats(shopId)}) s where balance > 0`);
  const accounts = await accountsOf(tx, shopId, people.map((p) => p.id as string));
  return people.map((p) => {
    const { balance, open } = accountOf(accounts.get(p.id as string)!);
    // accountOf lists refunds first, so the oldest debt is the smallest date, not the first.
    const since = open.reduce((min, d) => (d.since < min ? d.since : min), today);
    const days = (Date.parse(today) - Date.parse(since)) / 86_400_000;
    return { id: p.id as string, name: p.name as string, phone: p.phone as string, balance, since, days };
  });
}

export type Owing = Awaited<ReturnType<typeof owingNow>>[number];
/** Who owes most first. */
export const byAmount = (a: Owing, b: Owing) => (a.balance === b.balance ? a.id.localeCompare(b.id) : a.balance > b.balance ? -1 : 1);

// The offers due to these rows, asked for all of them at once.
const offersTo = (tx: Tx, s: Loyalty, shopId: string, rows: Record<string, unknown>[]) =>
  dueOffers(tx, s, shopId, rows.map((r) => ({
    id: r.id as string,
    birthday: r.birthday as string | null,
    birthdaySetOn: r.birthday_set_on as string | null,
    anniversary: r.anniversary as string | null,
    anniversarySetOn: r.anniversary_set_on as string | null,
  })));

// `loyalty`: whether the shop's loyalty is on; off, a row says nothing of points, dates or offers.
const listRow = (r: Record<string, unknown>, loyalty: boolean, offers: Map<string, Occasion>) => ({
  id: r.id as string,
  name: r.name as string,
  phone: r.phone as string,
  balance: formatSignedMoney(paise(r.balance as string)),
  spend: formatMoney(parseMoney(r.spend as string)),
  visits: r.visits as number,
  lastVisit: r.last_visit === null ? null : String(r.last_visit),
  ...(loyalty
    ? {
        loyalty: {
          points: r.points as number,
          birthday: r.birthday as string | null,
          anniversary: r.anniversary as string | null,
          offer: offers.get(r.id as string) ?? null,
        },
      }
    : {}),
});

// The day a date was typed or changed goes with it: it counts from the day after.
function setOn(changes: { birthday?: string | null; anniversary?: string | null }, current: Partial<Customer>, today: string) {
  const out: { birthdaySetOn?: string | null; anniversarySetOn?: string | null } = {};
  for (const key of ['birthday', 'anniversary'] as const) {
    const next = changes[key];
    if (next !== undefined && next !== (current[key] ?? null)) out[`${key}SetOn`] = next === null ? null : today;
  }
  return out;
}

type Account = {
  tx: Tx;
  shopId: string;
  branchId: string;
  customerId: string;
  entries: Entry[];
  balance: bigint;
  today: string;
  // Set for a payment, which takes a receipt number.
  numbering?: NumberBranch;
  // Writes one entry of this customer, by this person, in this branch, dated today unless it says otherwise.
  add: (e: Pick<NewEntry, 'type' | 'amount'> & Partial<NewEntry>) => Promise<string>;
  // Writes the cash book line of an entry that moved money.
  post: (line: NewLine) => Promise<void>;
  // A change made with credit.manage. Ids and amounts only: no name or phone number outlives a deleted customer.
  log: (notes: string) => Promise<void>;
};

// Every route that writes an entry goes through here: the branch, the request key, the customer's lock, then the account
// as it is now. Only the entry's id is kept for a lost answer, and the answer is read from the entry, so no name or phone
// number sits in request_key.
function onAccount<T>(
  req: FastifyRequest,
  required: PermissionKey,
  requestKey: string,
  write: (a: Account) => Promise<string>,
  answer: (tx: Tx, shopId: string, customerId: string, entryId: string) => Promise<T>,
): Promise<T> {
  const { shopId, user } = req.shop;
  const params = req.params as { id: string; entryId?: string };
  const customerId = idParam(params.id);
  const payment = required === 'credit.receive';
  return branchWrite(
    req,
    required,
    async (tx, actor, branchId) => {
      const scope = `${req.method} ${req.routeOptions.url} ${user.id} ${branchId} ${customerId} ${params.entryId ?? ''}`;
      const { id } = await once(tx, shopId, requestKey, scope, async () => {
        // Before the customer's lock: the branch comes first in the lock order.
        const numbering = payment ? await numberBranch(tx, shopId, branchId) : undefined;
        await lockCustomer(tx, shopId, customerId);
        const entries = await entriesOf(tx, shopId, customerId);
        const today = await shopToday(tx, shopId);
        const by = { id: actor.id, name: actor.name };
        return {
          id: await write({
            tx,
            shopId,
            branchId,
            customerId,
            entries,
            balance: balanceOf(entries),
            today,
            numbering,
            add: (e) => addEntry(tx, { shopId, customerId, branchId, actor: by, onDate: today, ...e }),
            post: async (line) => void (await postLines(tx, { shopId, actor: by }, [line])),
            log: (notes) => logActivity(tx, { shopId, branchId, actor: actor.id, type: 'udhaar', notes }),
          }),
        };
      });
      return answer(tx, shopId, customerId, id);
    },
    // A closed branch can still receive udhaar.
    { allowClosed: payment },
  );
}

// The balance just after an entry, so that a repeated request is answered as the first was.
async function balanceAfter(tx: Tx, shopId: string, customerId: string, entryId: string): Promise<string> {
  const { rows } = await tx.execute(sql`
    select sum(amount)::text as balance from customer_entry
    where shop_id = ${shopId}::uuid and customer_id = ${customerId}::uuid
      and (created_at, id) <= (select created_at, id from customer_entry where id = ${entryId}::uuid)`);
  return formatSignedMoney(paise(rows[0]!.balance as string));
}

// Everything a printed receipt needs, as the shop and branch are now.
async function receipt(tx: Tx, shopId: string, customerId: string, entryId: string) {
  const [r] = await tx
    .select({
      receiptNo: customerEntry.receiptNo,
      date: customerEntry.onDate,
      at: entryAt,
      amount: customerEntry.amount,
      method: customerEntry.method,
      staffName: customerEntry.actorName,
      customer: { name: customer.name, phone: customer.phone },
      shop: { name: shop.name, tagline: shop.tagline, currency: shop.currency, receiptFooter: shopSettings.receiptFooter },
      branch: { name: branch.name, code: branch.code, address: branch.address, phone: branch.phone, gstin: branch.gstin },
    })
    .from(customerEntry)
    .innerJoin(customer, and(eq(customer.shopId, customerEntry.shopId), eq(customer.id, customerEntry.customerId)))
    .innerJoin(branch, and(eq(branch.shopId, customerEntry.shopId), eq(branch.id, customerEntry.branchId)))
    .innerJoin(shop, eq(shop.id, customerEntry.shopId))
    .innerJoin(shopSettings, eq(shopSettings.shopId, customerEntry.shopId))
    .where(and(eq(customerEntry.shopId, shopId), eq(customerEntry.id, entryId)));
  return {
    ...r!,
    id: entryId,
    receiptNo: r!.receiptNo!,
    amount: formatMoney(-paise(r!.amount)),
    method: r!.method as 'cash' | 'upi' | 'card',
    balanceAfter: await balanceAfter(tx, shopId, customerId, entryId),
    shop: { ...r!.shop, tagline: r!.shop.tagline ?? '' },
    branch: { ...r!.branch, address: r!.branch.address ?? '', phone: r!.branch.phone ?? '', gstin: r!.branch.gstin ?? '' },
  };
}

export function customerRoutes(app: App): void {
  // The credit.manage routes that write an entry answer with its id and the balance after it.
  function change<B extends z.ZodType<{ requestKey: string }>>(url: string, body: B, write: (a: Account, b: z.output<B>, req: FastifyRequest) => Promise<string>) {
    app.post(
      url,
      {
        config: { access: 'shop', branch: true },
        schema: { params: url.includes(':entryId') ? entryParams : params, body, response: { 200: entryChangeResponse } },
      },
      async (req) => {
        const b = req.body as z.output<B>;
        return onAccount(req, 'credit.manage', b.requestKey, (a) => write(a, b, req), async (tx, shopId, customerId, id) => ({
          id,
          balance: await balanceAfter(tx, shopId, customerId, id),
        }));
      },
    );
  }

  app.post(
    '/customers/lookup',
    { config: { access: 'shop' }, schema: { body: customerLookupBody, response: { 200: customerLookupResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      if (!LOOKUP_KEYS.some((key) => hasPermission(user, key))) throw new AppError('FORBIDDEN');
      return withShop(shopId, async (tx) => {
        const [c] = await tx
          .select()
          .from(customer)
          .where(and(eq(customer.shopId, shopId), eq(customer.phone, req.body.phone), isNull(customer.archivedAt)));
        if (!c) return { customer: null };
        const balance = balanceOf(await entriesOf(tx, shopId, c.id));
        const left = c.creditLimit === null ? null : parseMoney(c.creditLimit) - balance;
        const loyalty = await loyaltyOf(tx, shopId);
        const seesPoints = loyalty.enabled && (hasPermission(user, 'bill.create') || hasPermission(user, 'customers.view'));
        return {
          customer: {
            id: c.id,
            name: c.name,
            balance: formatSignedMoney(balance),
            limitLeft: left === null ? null : formatMoney(left > 0n ? left : 0n),
            ...(seesPoints ? { loyalty: { points: await pointsOf(tx, shopId, c.id), offer: await dueOffer(tx, loyalty, shopId, c) } } : {}),
          },
        };
      });
    },
  );

  app.post(
    '/customers/search',
    { config: { access: 'shop' }, schema: { body: customerSearchBody, response: { 200: customerSearchResponse } } },
    async (req) => {
      requirePermission(req, 'customers.view');
      const { shopId } = req.shop;
      const q = req.body;
      return withShop(shopId, async (tx) => {
        const conds: SQL[] = [sql`true`];
        if (q.search) {
          const p = searchPatterns(q.search);
          conds.push(sql`(name ilike ${p.text}${p.phone === null ? sql`` : sql` or phone like ${p.phone}`})`);
        }
        // Lapsed: has bought before, and not in the last N days.
        if (q.lapsed) conds.push(sql`last_visit <= ${await shopToday(tx, shopId)}::date - ${q.lapsed}::int`);
        if (q.owing) conds.push(sql`balance > 0`);
        const loyalty = await loyaltyOf(tx, shopId);
        const { enabled, today } = loyalty;
        if (q.occasion) {
          if (!enabled) throw refuse("That filter isn't available. Reload the page.");
          const days = sql.join(occasionDays(today, q.occasion === 'today' ? 1 : 7).map((md) => sql`${md}`), sql`, `);
          conds.push(sql`(birthday in (${days}) or anniversary in (${days}))`);
        }
        const order = {
          name: sql``,
          spend: sql`spend desc,`,
          visits: sql`visits desc,`,
          lastVisit: sql`last_visit desc nulls last,`,
        }[q.sort];
        const matched = sql`(${customerStats(shopId)}) s where ${sql.join(conds, sql` and `)}`;
        const { rows } = await tx.execute(sql`
          select s.*, count(*) over ()::int as total from ${matched}
          order by ${order} lower(name) collate "und-x-icu", id limit ${PAGE} offset ${q.offset}`);
        // An offset past the last page returns no rows, so the total is counted then.
        const total = rows[0]?.total ?? (await tx.execute(sql`select count(*)::int as total from ${matched}`)).rows[0]!.total;
        const offers = await offersTo(tx, loyalty, shopId, rows);
        return { total: total as number, items: rows.map((r) => listRow(r, enabled, offers)) };
      });
    },
  );

  app.get(
    '/customers/owing',
    { config: { access: 'shop' }, schema: { querystring: owingQuery, response: { 200: owingResponse } } },
    async (req) => {
      requirePermission(req, 'customers.view');
      const { shopId } = req.shop;
      return withShop(shopId, async (tx) => {
        const owing = await owingNow(tx, shopId);
        owing.sort(req.query.sort === 'amount' ? byAmount : (a, b) => a.since.localeCompare(b.since) || byAmount(a, b));
        const month = `${(await shopToday(tx, shopId)).slice(0, 7)}-01`;
        // A payment is below zero, and what undoes it above: their sum is what was not paid.
        const [paid] = (await tx.execute(sql`
          select coalesce(-sum(e.amount), 0.00)::text as amount from customer_entry e
          left join customer_entry p on p.shop_id = e.shop_id and p.customer_id = e.customer_id and p.id = e.reverses
          where e.shop_id = ${shopId}::uuid and coalesce(p.type, e.type) = 'payment' and coalesce(p.on_date, e.on_date) >= ${month}::date`)).rows;
        return {
          total: owing.length,
          owed: formatMoney(owing.reduce((s, o) => s + o.balance, 0n)),
          paidBack: formatMoney(parseMoney(paid!.amount as string)),
          items: owing.slice(req.query.offset, req.query.offset + PAGE).map((o) => ({ ...o, balance: formatMoney(o.balance) })),
        };
      });
    },
  );

  app.get('/customers/:id', { config: { access: 'shop' }, schema: { params, response: { 200: customerResponse } } }, async (req) => {
    requirePermission(req, 'customers.view');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    return withShop(shopId, async (tx) => {
      const [r] = (await tx.execute(sql`select * from (${customerStats(shopId)}) s where id = ${id}::uuid`)).rows;
      if (!r) throw new AppError('NOT_FOUND');
      const loyalty = await loyaltyOf(tx, shopId);
      const today = await shopToday(tx, shopId);
      // Counted as `spend` is: a return comes off the month of its bill.
      const { rows: months } = await tx.execute<{ month: string; spent: string }>(sql`
        select to_char(m, 'YYYY-MM') as month, coalesce(sum(b.total - coalesce(x.value, 0)), 0.00)::text as spent
        from generate_series(date_trunc('month', ${today}::timestamp) - interval '11 months', ${today}::timestamp, interval '1 month') m
        left join bill b on b.shop_id = ${shopId}::uuid and b.customer_id = ${id}::uuid and b.cancelled_at is null
          and b.bill_date >= m::date and b.bill_date < (m + interval '1 month')::date
        left join lateral (select sum(r.goods) as value from bill_return r where r.shop_id = b.shop_id and r.bill_id = b.id) x on true
        group by m order by m`);
      return {
        ...listRow(r, loyalty.enabled, await offersTo(tx, loyalty, shopId, [r])),
        months,
        gstin: r.gstin as string,
        stateCode: r.state_code as string,
        address: r.address as string,
        note: r.note as string,
        creditLimit: r.credit_limit === null ? null : formatMoney(parseMoney(r.credit_limit as string)),
        version: r.version as number,
      };
    });
  });

  app.post(
    '/customers',
    { config: { access: 'shop' }, schema: { body: customerCreateBody, response: { 201: idResponse } } },
    async (req, reply) => {
      const { shopId } = req.shop;
      const b = req.body;
      if (b.stateCode && gstStateMismatch(b.gstin ?? '', b.stateCode)) throw refuse(GST_STATE_MESSAGE);
      try {
        const id = await shopWrite(req, 'customers.edit', async (tx) => {
          const dated = setOn(b, {}, await shopToday(tx, shopId));
          const [made] = await tx.insert(customer).values({ shopId, ...b, ...dated }).returning({ id: customer.id });
          return made!.id;
        });
        return reply.code(201).send({ id });
      } catch (error) {
        throw phoneTakenOr(error);
      }
    },
  );

  app.patch('/customers/:id', { config: { access: 'shop' }, schema: { params, body: customerPatchBody } }, async (req, reply) => {
    requirePermission(req, 'customers.edit');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { version, ...changes } = req.body;
    try {
      await shopWrite(req, 'customers.edit', async (tx) => {
        const current = await lockCustomer(tx, shopId, id);
        if (current.version !== version) throw new AppError('CUSTOMER_CHANGED');
        // The GST rule applies to the merged row, because a request may change only one of the two fields.
        const next = { ...current, ...changes };
        if (next.stateCode && gstStateMismatch(next.gstin, next.stateCode)) throw refuse(GST_STATE_MESSAGE);
        const dated = setOn(changes, current, await shopToday(tx, shopId));
        await tx.update(customer).set({ ...changes, ...dated, version: version + 1 }).where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
      });
    } catch (error) {
      throw phoneTakenOr(error);
    }
    return reply.code(204).send();
  });

  // Archived with the personal details blanked. Bills keep their copies, and the entries stay.
  app.delete('/customers/:id', { config: { access: 'shop' }, schema: { params } }, async (req, reply) => {
    requirePermission(req, 'customers.edit');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    await shopWrite(req, 'customers.edit', async (tx) => {
      await lockCustomer(tx, shopId, id);
      if (balanceOf(await entriesOf(tx, shopId, id)) !== 0n) throw new AppError('HAS_BALANCE');
      // Points do not stop a deletion, also below zero.
      const points = (await loyaltyOf(tx, shopId)).enabled ? await pointsOf(tx, shopId, id) : 0;
      const dates = { birthday: null, birthdaySetOn: null, anniversary: null, anniversarySetOn: null };
      await tx
        .update(customer)
        .set({ phone: '', name: '', gstin: '', stateCode: '', address: '', note: '', ...dates, archivedAt: new Date() })
        .where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
      const lost = points > 0 ? ` ${points} points were lost.` : '';
      await logActivity(tx, { shopId, actor: user.id, type: 'customer', notes: `Deleted customer ${id}.${lost}` });
    });
    return reply.code(204).send();
  });

  app.put('/customers/:id/limit', { config: { access: 'shop' }, schema: { params, body: creditLimitBody } }, async (req, reply) => {
    requirePermission(req, 'credit.manage');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    const { limit } = req.body;
    await shopWrite(req, 'credit.manage', async (tx) => {
      const current = await lockCustomer(tx, shopId, id);
      const shown = (value: string | null) => (value === null ? 'none' : formatMoney(parseMoney(value)));
      if (shown(current.creditLimit) === shown(limit)) return;
      await tx.update(customer).set({ creditLimit: limit }).where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
      const notes = `Changed the udhaar limit of customer ${id} from ${shown(current.creditLimit)} to ${shown(limit)}.`;
      await logActivity(tx, { shopId, actor: user.id, type: 'udhaar', notes });
    });
    return reply.code(204).send();
  });

  // The points account. It is not there while loyalty is off.
  app.get(
    '/customers/:id/points',
    { config: { access: 'shop' }, schema: { params, querystring: entriesQuery, response: { 200: customerPointsResponse } } },
    async (req) => {
      requirePermission(req, 'customers.view');
      const id = idParam(req.params.id);
      const { shopId, user } = req.shop;
      const before = req.query.before;
      const opens = (branchId: string) => hasPermission(user, 'bill.history') && user.branchIds.includes(branchId);
      return withShop(shopId, async (tx) => {
        const [c] = await tx.select({ archivedAt: customer.archivedAt }).from(customer).where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
        if (!c || c.archivedAt !== null || !(await loyaltyOf(tx, shopId)).enabled) throw new AppError('NOT_FOUND');
        const mine = sql`shop_id = ${shopId}::uuid and customer_id = ${id}::uuid`;
        if (before !== undefined) {
          const { rows } = await tx.execute(sql`select 1 from points_entry where ${mine} and id = ${before}::uuid`);
          if (rows.length === 0) throw refuse('That page is out of date. Reload the account and try again.');
        }
        // The running balance is summed over the whole account before the page is cut. One extra row shows a next page.
        const { rows } = await tx.execute(sql`
          with account as (
            select x.*, sum(x.points) over (order by x.created_at, x.id)::int as balance from points_entry x where ${mine}
          )
          select a.id, a.type, a.points, a.balance, to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
            br.name as branch_name, a.actor_name, a.bill_id, a.branch_id, b.number as bill_number, r.number as return_number
          from account a
          join branch br on br.shop_id = a.shop_id and br.id = a.branch_id
          join bill b on b.shop_id = a.shop_id and b.id = a.bill_id
          left join bill_return r on r.shop_id = a.shop_id and r.id = a.return_id
          ${before === undefined ? sql`` : sql`where (a.created_at, a.id) < (select created_at, id from points_entry where id = ${before}::uuid)`}
          order by a.created_at desc, a.id desc
          limit ${PAGE + 1}`);
        const items = rows.slice(0, PAGE).map((r) => ({
          id: r.id as string,
          type: pointsType.parse(r.type),
          points: r.points as number,
          balance: r.balance as number,
          at: r.at as string,
          branchName: r.branch_name as string,
          actorName: r.actor_name as string,
          billId: opens(r.branch_id as string) ? (r.bill_id as string) : null,
          billNumber: r.bill_number as string,
          returnNumber: (r.return_number as string | null) ?? null,
        }));
        return { points: await pointsOf(tx, shopId, id), items, next: rows.length > PAGE ? items[PAGE - 1]!.id : null };
      });
    },
  );

  app.get(
    '/customers/:id/entries',
    { config: { access: 'shop' }, schema: { params, querystring: entriesQuery, response: { 200: entriesResponse } } },
    async (req) => {
      requirePermission(req, 'customers.view');
      const id = idParam(req.params.id);
      const { shopId, user } = req.shop;
      const before = req.query.before;
      const opens = (branchId: string) => hasPermission(user, 'bill.history') && user.branchIds.includes(branchId);
      const manages = hasPermission(user, 'credit.manage');
      return withShop(shopId, async (tx) => {
        const [c] = await tx.select({ archivedAt: customer.archivedAt }).from(customer).where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
        if (!c || c.archivedAt !== null) throw new AppError('NOT_FOUND');
        if (before !== undefined) {
          const [cursor] = await tx
            .select({ id: customerEntry.id })
            .from(customerEntry)
            .where(and(eq(customerEntry.shopId, shopId), eq(customerEntry.customerId, id), eq(customerEntry.id, before)));
          if (!cursor) throw refuse('That page is out of date. Reload the account and try again.');
        }
        // The running balance is summed over the whole account before the page is cut. One extra row shows a next page.
        const { rows } = await tx.execute(sql`
          with account as (
            select x.*, sum(x.amount) over (order by x.created_at, x.id) as balance,
              x.amount + coalesce(r.amount, 0) as unreversed
            from customer_entry x
            -- The reversals are summed once: looking them up per row reads the whole account again for each.
            left join (select reverses, sum(amount) as amount from customer_entry
              where shop_id = ${shopId}::uuid and customer_id = ${id}::uuid and reverses is not null group by reverses) r on r.reverses = x.id
            where x.shop_id = ${shopId}::uuid and x.customer_id = ${id}::uuid
          )
          select ${customerEntry.id}, ${customerEntry.type}, ${customerEntry.amount}::text as amount, a.balance::text as balance,
            a.unreversed::text as unreversed, ${customerEntry.onDate}::text as "on", ${entryAt} as at, ${branch.name} as branch_name,
            ${customerEntry.method}, ${customerEntry.note}, ${customerEntry.receiptNo}, ${customerEntry.actorName},
            ${customerEntry.billId}, ${bill.number} as bill_number, ${bill.branchId} as bill_branch_id, ${customerEntry.reverses},
            ${customerEntry.type} = 'refund' and ${customerEntry.method} = 'cash' and ${noCashBack(shopId, sql`a.bill_id`)} as no_cash
          from account a
          join ${customerEntry} on ${customerEntry.id} = a.id
          join ${branch} on ${branch.shopId} = a.shop_id and ${branch.id} = a.branch_id
          left join ${bill} on ${bill.shopId} = a.shop_id and ${bill.id} = a.bill_id
          ${before === undefined ? sql`` : sql`where (a.created_at, a.id) < (select created_at, id from customer_entry where id = ${before}::uuid)`}
          order by a.created_at desc, a.id desc
          limit ${PAGE + 1}`);
        const page = rows.slice(0, PAGE) as Record<string, string | null>[];
        return {
          items: page.map((r) => {
            const left = paise(r.unreversed!);
            return {
              id: r.id!,
              type: r.type as EntryType,
              amount: formatSignedMoney(paise(r.amount!)),
              balance: formatSignedMoney(paise(r.balance!)),
              on: r.on!,
              at: r.at!,
              branchName: r.branch_name!,
              method: r.method as 'cash' | 'upi' | 'card' | null,
              note: r.note!,
              receiptNo: r.receipt_no!,
              actorName: r.actor_name!,
              billId: r.bill_id !== null && opens(r.bill_branch_id!) ? r.bill_id! : null,
              billNumber: r.bill_number!,
              reverses: r.reverses!,
              noCash: (r.no_cash as unknown as boolean | null) === true,
              reversible: manages && REVERSIBLE[r.type as EntryType] && left !== 0n ? formatMoney(left < 0n ? -left : left) : null,
            };
          }),
          next: rows.length > PAGE ? page[PAGE - 1]!.id! : null,
        };
      });
    },
  );

  // A payment's receipt again, as it was, for one that was lost or never printed.
  app.get(
    '/customers/:id/entries/:entryId/receipt',
    { config: { access: 'shop' }, schema: { params: entryParams, response: { 200: receiptCopyResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      if (!hasPermission(user, 'credit.receive') && !hasPermission(user, 'bill.print')) throw new AppError('FORBIDDEN');
      const customerId = idParam(req.params.id);
      const entryId = idParam(req.params.entryId);
      return withShop(shopId, async (tx) => {
        const [c] = await tx.select({ archivedAt: customer.archivedAt }).from(customer).where(and(eq(customer.shopId, shopId), eq(customer.id, customerId)));
        if (!c || c.archivedAt !== null) throw new AppError('NOT_FOUND');
        const entries = await entriesOf(tx, shopId, customerId);
        const payment = entries.find((e) => e.id === entryId && e.type === 'payment');
        if (!payment) throw new AppError('NOT_FOUND');
        const made = await receipt(tx, shopId, customerId, entryId);
        return { ...made, copy: true as const, reversed: unreversed(entries, payment) !== payment.amount };
      });
    },
  );

  app.post(
    '/customers/:id/payments',
    { config: { access: 'shop', branch: true }, schema: { params, body: paymentBody, response: { 200: receiptResponse } } },
    async (req) => {
      const b = req.body;
      const write = async (a: Account) => {
        const amount = parseMoney(b.amount);
        if (a.balance <= 0n) throw refuse('Nothing is owed on this account.');
        if (amount > a.balance) throw refuse(`Only ${formatMoney(a.balance)} is owed. Enter that or less.`);
        const drawer = b.method === 'cash' ? (await lockDrawers(a.tx, a.shopId, [a.branchId])).get(a.branchId)! : null;
        if (drawer) checkSeenCount(drawer, b.lastCountAt);
        if (drawer && b.cash === 'before' && isCovered(drawer, true)) {
          await a.log(`Recorded a payment of ${formatMoney(amount)} for customer ${a.customerId} as cash from before the last count: the drawer's balance is unchanged.`);
        }
        const accountId = b.method === 'cash' ? null : await accountFor(a.tx, a.shopId, a.branchId, b.method);
        // The number is the last lock of the transaction.
        const receiptNo = await nextNumber(a.tx, a.numbering!, 'receipt', a.today);
        const id = await a.add({ type: 'payment', amount: -amount, method: b.method, receiptNo });
        await a.post({ branchId: a.branchId, accountId, amount, way: b.method, kind: 'payment', onDate: a.today, source: { entryId: id }, covered: b.cash === 'before' });
        return id;
      };
      return onAccount(req, 'credit.receive', b.requestKey, write, receipt);
    },
  );

  change('/customers/:id/opening', openingBody, async (a, b) => {
    if (b.date > a.today) throw refuse("The date can't be in the future.");
    if (a.entries.some((e) => e.type === 'opening' && unreversed(a.entries, e) !== 0n)) {
      throw refuse('An opening balance is already entered. Reverse it before you enter another.');
    }
    const amount = parseMoney(b.amount);
    await a.log(`Entered an opening balance of ${formatMoney(amount)} for customer ${a.customerId}.`);
    return a.add({ type: 'opening', amount, onDate: b.date });
  });

  change('/customers/:id/write-offs', debtWriteOffBody, async (a, b) => {
    const amount = parseMoney(b.amount);
    if (a.balance <= 0n) throw refuse('Nothing is owed on this account.');
    if (amount > a.balance) throw refuse(`Only ${formatMoney(a.balance)} is owed. Enter that or less.`);
    await a.log(`Wrote off ${formatMoney(amount)} for customer ${a.customerId}.`);
    return a.add({ type: 'write_off', amount: -amount, note: b.reason });
  });

  change('/customers/:id/refunds', refundBody, async (a, b) => {
    const amount = parseMoney(b.amount);
    const credit = -a.balance;
    if (credit <= 0n) throw refuse("The shop holds none of this customer's money.");
    if (amount > credit) throw refuse(`The shop holds only ${formatMoney(credit)} of this customer's money.`);
    await a.log(`Handed back ${formatMoney(amount)} to customer ${a.customerId}.`);
    if (b.method === 'cash') await lockDrawers(a.tx, a.shopId, [a.branchId]);
    const accountId = b.method === 'cash' ? null : await accountFor(a.tx, a.shopId, a.branchId, b.method);
    const id = await a.add({ type: 'refund', amount, method: b.method });
    await a.post({ branchId: a.branchId, accountId, amount: -amount, way: b.method, kind: 'refund', onDate: a.today, source: { entryId: id } });
    return id;
  });

  change('/customers/:id/entries/:entryId/reverse', reverseBody, async (a, b, req) => {
    const entryId = idParam((req.params as { entryId: string }).entryId);
    const target = a.entries.find((e) => e.id === entryId);
    if (!target) throw new AppError('NOT_FOUND');
    const kind = REVERSIBLE[target.type];
    if (!kind) throw refuse('Only an opening balance, a payment or a write-off can be reversed.');
    const left = unreversed(a.entries, target);
    if (left === 0n) throw refuse('That entry has already been reversed.');
    if (target.type === 'opening' && accountOf(a.entries).writtenOff.has(target.id)) {
      throw refuse('Part of this opening balance was written off. Reverse the write-off first.');
    }
    // Goods that came back would be owed for again. Returns write their entries under this customer's lock, and a
    // return of written-off goods writes none, so the returns themselves are asked.
    if (target.type === 'write_off') {
      const forgiven = billsForgivenBy(a.entries, target.id);
      const [returned] =
        forgiven.length === 0
          ? []
          : await a.tx.select({ id: billReturn.id }).from(billReturn).where(and(eq(billReturn.shopId, a.shopId), inArray(billReturn.billId, forgiven))).limit(1);
      if (returned) throw refuse("Goods on a bill this write-off forgave were returned, so it can't be reversed.");
    }
    // As it would be written: after every other entry.
    const planned: Entry = { id: 'planned', type: 'reversal', amount: -left, billId: null, reverses: target.id, on: a.today, at: '9999' };
    if (accountOf([...a.entries, planned]).unbacked > 0n) {
      // A bill with a return can't be cancelled, so it is not told to be.
      const spent = a.entries.flatMap((e) => (e.type === 'credit_used' || e.type === 'return_used' ? [e.billId!] : []));
      const bills = await a.tx
        .select({ returned: sql<boolean>`exists (select 1 from bill_return r where r.shop_id = bill.shop_id and r.bill_id = bill.id)` })
        .from(bill)
        .where(and(eq(bill.shopId, a.shopId), inArray(bill.id, spent), isNull(bill.cancelledAt)));
      const kept = bills.filter((x) => x.returned).length;
      const one = bills.length <= 1;
      if (kept > 0 && kept === bills.length) {
        throw refuse(
          one
            ? "The credit this would take away paid for a bill that has a return. That bill can't be cancelled, so this can't be reversed."
            : "The credit this would take away paid for bills that have returns. Those bills can't be cancelled, so this can't be reversed.",
        );
      }
      const which = one ? 'that bill' : kept > 0 ? 'one of them' : 'those bills';
      const only = kept > 0 ? ', if nothing on it was returned' : '';
      throw refuse(`The credit this would take away was already used on ${one ? 'a bill' : 'bills'}. Cancel ${which} first${only}.`);
    }
    // A payment's money goes out of the drawer or account it went into, in the branch that took it.
    let line: Omit<NewLine, 'source'> | null = null;
    let unchanged = '';
    if (target.type === 'payment') {
      const [p] = await a.tx
        .select({ method: customerEntry.method, branchId: customerEntry.branchId })
        .from(customerEntry)
        .where(and(eq(customerEntry.shopId, a.shopId), eq(customerEntry.id, target.id)));
      const way = p!.method as 'cash' | 'upi' | 'card';
      const drawer = way === 'cash' ? (await lockDrawers(a.tx, a.shopId, [p!.branchId])).get(p!.branchId)! : null;
      line = {
        branchId: p!.branchId,
        accountId: way === 'cash' ? null : await accountFor(a.tx, a.shopId, p!.branchId, way, { entryId: target.id }),
        amount: left, // below zero, as the payment is
        way,
        kind: 'reversal',
        onDate: a.today,
        covered: drawer !== null && (await coverOfUndo(a.tx, drawer, { entryId: target.id }, b.cashBack)),
      };
      unchanged = unchangedNote(drawer, line.covered);
    }
    await a.log(`Reversed ${kind} of ${formatMoney(left < 0n ? -left : left)} for customer ${a.customerId}.${unchanged}`);
    const id = await a.add({ type: 'reversal', amount: -left, reverses: target.id, note: b.reason });
    if (line) await a.post({ ...line, source: { entryId: id } });
    return id;
  });
}
