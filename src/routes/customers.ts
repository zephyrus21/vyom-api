import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { nextNumber, numberBranch, type NumberBranch } from '../bill-number.ts';
import { addEntry, balanceOf, entriesOf, entryAt, findOrCreateCustomer, lockCustomer, paise, searchPatterns, type NewEntry } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { bill, branch, customer, customerEntry, shop, shopSettings } from '../db/schema.ts';
import { once } from '../request-key.ts';
import {
  creditLimitBody,
  customerCreateBody,
  customerLookupBody,
  customerLookupResponse,
  customerPatchBody,
  customerResponse,
  customerSearchBody,
  customerSearchResponse,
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
import { todayIn } from '../shared/stock-rules.ts';
import { accountOf, type Entry, type EntryType } from '../shared/udhaar.ts';
import { productIdParam as idParam } from './products.ts';

const params = z.object({ id: z.string() });
const entryParams = z.object({ id: z.string(), entryId: z.string() });
const PAGE = 50;
const PHONE_CONSTRAINT = 'customer_shop_phone_key';
const LOOKUP_KEYS: PermissionKey[] = ['bill.create', 'customers.view', 'credit.receive'];
const REVERSIBLE: Partial<Record<EntryType, string>> = { opening: 'an opening balance', payment: 'a payment', write_off: 'a write-off' };

const phoneTakenOr = (error: unknown): unknown =>
  uniqueViolation(error) === PHONE_CONSTRAINT ? new AppError('CUSTOMER_PHONE_TAKEN') : error;

const shopToday = async (tx: Tx, shopId: string): Promise<string> => {
  const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
  return todayIn(s!.timezone);
};

const refuse = (message: string) => new AppError('VALIDATION', message);
// What is left of an entry after its reversals, which carry the opposite sign. Signed like the entry.
const unreversed = (entries: Entry[], e: Entry): bigint =>
  entries.reduce((s, r) => (r.reverses === e.id ? s + r.amount : s), e.amount);

// Each live customer of the shop with balance, spend and visits. Bills count only while not cancelled.
const customerStats = (shopId: string): SQL => sql`
  select c.id, c.name, c.phone, c.gstin, c.state_code, c.address, c.note, c.credit_limit::text as credit_limit, c.version,
    coalesce(e.balance, 0.00) as balance, coalesce(b.spend, 0.00) as spend, coalesce(b.visits, 0)::int as visits, b.last_visit
  from customer c
  left join (select customer_id, sum(amount) as balance from customer_entry where shop_id = ${shopId}::uuid group by customer_id) e
    on e.customer_id = c.id
  left join (select customer_id, sum(total) as spend, count(*) as visits, max(bill_date) as last_visit
    from bill where shop_id = ${shopId}::uuid and cancelled_at is null and customer_id is not null group by customer_id) b
    on b.customer_id = c.id
  where c.shop_id = ${shopId}::uuid and c.archived_at is null`;

const listRow = (r: Record<string, unknown>) => ({
  id: r.id as string,
  name: r.name as string,
  phone: r.phone as string,
  balance: formatSignedMoney(paise(r.balance as string)),
  spend: formatMoney(parseMoney(r.spend as string)),
  visits: r.visits as number,
  lastVisit: r.last_visit === null ? null : String(r.last_visit),
});

type Account = {
  tx: Tx;
  shopId: string;
  customerId: string;
  entries: Entry[];
  balance: bigint;
  today: string;
  // Set for a payment, which takes a receipt number.
  numbering?: NumberBranch;
  // Writes one entry of this customer, by this person, in this branch, dated today unless it says otherwise.
  add: (e: Pick<NewEntry, 'type' | 'amount'> & Partial<NewEntry>) => Promise<string>;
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
            customerId,
            entries,
            balance: balanceOf(entries),
            today,
            numbering,
            add: (e) => addEntry(tx, { shopId, customerId, branchId, actor: by, onDate: today, ...e }),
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
          .select({ id: customer.id, name: customer.name, limit: customer.creditLimit })
          .from(customer)
          .where(and(eq(customer.shopId, shopId), eq(customer.phone, req.body.phone), isNull(customer.archivedAt)));
        if (!c) return { customer: null };
        const balance = balanceOf(await entriesOf(tx, shopId, c.id));
        const left = c.limit === null ? null : parseMoney(c.limit) - balance;
        return {
          customer: {
            id: c.id,
            name: c.name,
            balance: formatSignedMoney(balance),
            limitLeft: left === null ? null : formatMoney(left > 0n ? left : 0n),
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
        return { total: total as number, items: rows.map(listRow) };
      });
    },
  );

  // ponytail: reads every entry of everyone who owes, to age the debts; store the oldest date if a shop's list gets slow.
  app.get(
    '/customers/owing',
    { config: { access: 'shop' }, schema: { querystring: owingQuery, response: { 200: owingResponse } } },
    async (req) => {
      requirePermission(req, 'customers.view');
      const { shopId } = req.shop;
      return withShop(shopId, async (tx) => {
        const today = await shopToday(tx, shopId);
        const { rows: people } = await tx.execute(sql`select id, name, phone from (${customerStats(shopId)}) s where balance > 0`);
        const ids = sql.join(people.map((p) => sql`${p.id}::uuid`), sql`, `);
        const { rows } = people.length === 0 ? { rows: [] } : await tx.execute(sql`
          select id, customer_id, type, amount::text as amount, bill_id as "billId", reverses, on_date::text as "on", ${entryAt} as at
          from customer_entry where shop_id = ${shopId}::uuid and customer_id in (${ids})`);
        const accounts = new Map<string, Entry[]>();
        for (const r of rows) {
          const list = accounts.get(r.customer_id as string) ?? [];
          list.push({ ...(r as unknown as Entry), amount: paise(r.amount as string) });
          accounts.set(r.customer_id as string, list);
        }
        const owing = people.map((p) => {
          const { balance, open } = accountOf(accounts.get(p.id as string)!);
          // accountOf lists refunds first, so the oldest debt is the smallest date, not the first.
          const since = open.reduce((min, d) => (d.since < min ? d.since : min), today);
          const days = (Date.parse(today) - Date.parse(since)) / 86_400_000;
          return { id: p.id as string, name: p.name as string, phone: p.phone as string, balance, since, days };
        });
        const byAmount = (a: (typeof owing)[number], b: (typeof owing)[number]) =>
          a.balance === b.balance ? a.id.localeCompare(b.id) : a.balance > b.balance ? -1 : 1;
        owing.sort(req.query.sort === 'amount' ? byAmount : (a, b) => a.since.localeCompare(b.since) || byAmount(a, b));
        return {
          total: owing.length,
          owed: formatMoney(owing.reduce((s, o) => s + o.balance, 0n)),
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
      return {
        ...listRow(r),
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
          const [made] = await tx.insert(customer).values({ shopId, ...b }).returning({ id: customer.id });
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
        await tx.update(customer).set({ ...changes, version: version + 1 }).where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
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
      await tx
        .update(customer)
        .set({ phone: '', name: '', gstin: '', stateCode: '', address: '', note: '', archivedAt: new Date() })
        .where(and(eq(customer.shopId, shopId), eq(customer.id, id)));
      await logActivity(tx, { shopId, actor: user.id, type: 'customer', notes: `Deleted customer ${id}.` });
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
            ${customerEntry.billId}, ${bill.number} as bill_number, ${bill.branchId} as bill_branch_id, ${customerEntry.reverses}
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
        // The number is the last lock of the transaction.
        const receiptNo = await nextNumber(a.tx, a.numbering!, 'receipt', a.today);
        return a.add({ type: 'payment', amount: -amount, method: b.method, receiptNo });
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
    return a.add({ type: 'refund', amount, method: b.method });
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
    // As it would be written: after every other entry.
    const planned: Entry = { id: 'planned', type: 'reversal', amount: -left, billId: null, reverses: target.id, on: a.today, at: '9999' };
    if (accountOf([...a.entries, planned]).unbacked > 0n) {
      throw refuse('The credit this would take away was already used on a bill. Cancel that bill first.');
    }
    await a.log(`Reversed ${kind} of ${formatMoney(left < 0n ? -left : left)} for customer ${a.customerId}.`);
    return a.add({ type: 'reversal', amount: -left, reverses: target.id, note: b.reason });
  });
}
