import { and, eq, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { shopToday } from '../cashbook.ts';
import { paise, searchPatterns } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { foreignKeyViolation } from '../db/constraints.ts';
import { branch, supplier, supplierPayment } from '../db/schema.ts';
import { paymentDetailOf, paymentsOf, paySupplier, theirBranches, undoSupplierPayment } from '../supplier-payments.ts';
import { once } from '../request-key.ts';
import {
  supplierPaymentAnswer,
  supplierPaymentBody,
  supplierPaymentDetail,
  supplierPaymentUndoBody,
} from '../shared/supplier-payment-schemas.ts';
import { paidBelowZero, type Who } from '../expenses.ts';
import { formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty } from '../shared/decimal.ts';
import type { Actor } from '../shared/staff-rules.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';
import { archiveBody, gstStateMismatch, GST_STATE_MESSAGE, idResponse } from '../shared/schemas.ts';
import {
  supplierCreateBody,
  supplierEntriesQuery,
  supplierEntriesResponse,
  supplierEntryKind,
  supplierListQuery,
  supplierListResponse,
  supplierOpeningPutBody,
  supplierPatchBody,
  supplierResponse,
} from '../shared/supplier-schemas.ts';
import { boughtFrom } from '../purchases.ts';
import { addSupplierEntry, balanceOfSupplier, lockSupplier, refuseUnpriced, standingOfSupplier, standingsOf } from '../suppliers.ts';
import { productIdParam as idParam } from './products.ts';

const params = z.object({ id: z.string() });
const PAGE = 50;
const CLOSED = 'This branch is closed. Ask the owner to do this, or to open the branch.';

// A repeat of the same request is answered without doing it again. Only the id is kept.
function keyedPayment(req: FastifyRequest, requestKey: string, write: (tx: Tx, who: Who) => Promise<string>) {
  const { shopId } = req.shop;
  return branchWrite(
    req,
    'purchases.pay',
    async (tx, actor, branchId) => {
      const who = { shopId, branchId, actor };
      const scope = `${req.method} ${req.routeOptions.url} ${actor.id} ${branchId} ${(req.params as { id: string }).id}`;
      const { id } = await once(tx, shopId, requestKey, scope, async () => ({ id: await write(tx, who) }));
      const made = await paymentDetailOf(tx, shopId, id, actor);
      return { ...made, belowZero: await paidBelowZero(tx, who, made) };
    },
    { closedMessage: CLOSED },
  );
}

const refuse = (message: string) => new AppError('VALIDATION', message);
const mine = (shopId: string, id: string) => and(eq(supplier.shopId, shopId), eq(supplier.id, id));
const log = (tx: Tx, shopId: string, actor: string, notes: string) => logActivity(tx, { shopId, actor, type: 'supplier', notes });

// Warns of another supplier with a name, phone or GSTIN that this request sets. The same request with `anyway` passes.
async function refuseLookalike(tx: Tx, shopId: string, next: { name?: string; phone?: string; gstin?: string }, self?: string) {
  const name = next.name?.toLowerCase();
  const matches: SQL[] = [];
  if (name) matches.push(sql`lower(btrim(${supplier.name})) = ${name}`);
  if (next.phone) matches.push(eq(supplier.phone, next.phone));
  if (next.gstin) matches.push(eq(supplier.gstin, next.gstin));
  if (matches.length === 0) return;
  const [other] = await tx
    .select({ id: supplier.id, name: supplier.name, phone: supplier.phone, gstin: supplier.gstin })
    .from(supplier)
    .where(and(eq(supplier.shopId, shopId), or(...matches), self === undefined ? undefined : ne(supplier.id, self)))
    .orderBy(supplier.createdAt, supplier.id)
    .limit(1);
  if (!other) return;
  const same = [
    ...(name && other.name.trim().toLowerCase() === name ? (['name'] as const) : []),
    ...(next.phone && other.phone === next.phone ? (['phone'] as const) : []),
    ...(next.gstin && other.gstin === next.gstin ? (['gstin'] as const) : []),
  ];
  const words = same.map((s) => ({ name: 'name', phone: 'phone number', gstin: 'GSTIN' })[s]).join(' and ');
  throw new AppError('SUPPLIER_LOOKS_SAME', `Another supplier, "${other.name}", has the same ${words}. Save anyway?`, {
    supplierId: other.id,
    name: other.name,
    same,
  });
}

// The amount owed before Vyom: an entry for what it differs from `was`, the one typed before. The caller holds the supplier's lock, or has just made it.
async function typeOpening(
  tx: Tx,
  o: { shopId: string; supplierId: string; branchId: string; actor: { id: string; name: string }; amount: string; date: string },
  was = 0n,
) {
  const today = await shopToday(tx, o.shopId);
  if (o.date > today) throw refuse("The date can't be in the future.");
  await tx.update(supplier).set({ opening: o.amount, openingDate: o.date }).where(mine(o.shopId, o.supplierId));
  const { shopId, supplierId, branchId } = o;
  const actor = { id: o.actor.id, name: o.actor.name };
  const amount = parseMoney(o.amount) - was;
  if (amount !== 0n) await addSupplierEntry(tx, { shopId, supplierId, branchId, actor, kind: 'opening', amount, onDate: o.date });
}

// The replacements this supplier still owes: goods, no money. Of other branches only with suppliers.financial.
async function stillToCome(tx: Tx, shopId: string, supplierId: string, user: Actor) {
  const { rows } = await tx.execute<{
    purchaseId: string; number: string; returnId: string; lineNo: number; productName: string; optionValues: string[]; left: string;
    inPieces: boolean; packSize: string | null; unitName: string; pieceName: string | null; branchId: string;
  }>(sql`
    select p.id as "purchaseId", p.number, r.id as "returnId", rl.line_no as "lineNo", pr.name as "productName", v.option_values as "optionValues",
      (rl.qty - rl.arrived - rl.given_up)::text as left, rl.in_pieces as "inPieces", d.pack_size::text as "packSize", d.unit_name as "unitName",
      d.piece_name as "pieceName", p.branch_id as "branchId"
    from purchase p
    join supplier_return r on r.shop_id = p.shop_id and r.purchase_id = p.id and r.settle = 'replacement' and r.undone_at is null
    join supplier_return_line rl on rl.shop_id = r.shop_id and rl.return_id = r.id and rl.qty > rl.arrived + rl.given_up
    join delivery d on d.shop_id = rl.shop_id and d.id = rl.delivery_id
    join variant v on v.shop_id = d.shop_id and v.id = d.variant_id
    join product pr on pr.shop_id = v.shop_id and pr.id = v.product_id
    where p.shop_id = ${shopId}::uuid and p.supplier_id = ${supplierId}::uuid
    order by r.created_at, r.number, rl.line_no`);
  const theirs = theirBranches(user);
  const all = hasPermission(user, 'suppliers.financial');
  return rows.filter((x) => all || theirs.has(x.branchId)).map((x) => ({
    purchaseId: x.purchaseId,
    number: x.number,
    returnId: x.returnId,
    lineNo: x.lineNo,
    name: x.optionValues.length > 0 ? `${x.productName} (${x.optionValues.join(', ')})` : x.productName,
    qty: formatQty(x.inPieces || x.packSize === null ? parseQty(x.left) : (parseQty(x.left) * 1000n) / parseQty(x.packSize)),
    unitName: x.inPieces ? x.pieceName! : x.unitName,
    opens: theirs.has(x.branchId),
  }));
}

export function supplierRoutes(app: App): void {
  app.get(
    '/suppliers',
    { config: { access: 'shop' }, schema: { querystring: supplierListQuery, response: { 200: supplierListResponse } } },
    async (req) => {
      requirePermission(req, 'suppliers.view');
      const { shopId, user } = req.shop;
      const { search, archived, sort, offset } = req.query;
      const money = hasPermission(user, 'suppliers.financial');
      if (sort !== 'name') requirePermission(req, 'suppliers.financial');
      return withShop(shopId, async (tx) => {
        let found: SQL | undefined;
        if (search) {
          const p = searchPatterns(search);
          found = sql`(${supplier.name} ilike ${p.text} or ${supplier.contact} ilike ${p.text} or ${supplier.gstin} ilike ${p.text}${p.phone === null ? sql`` : sql` or ${supplier.phone} like ${p.phone}`})`;
        }
        const rows = await tx
          .select({ id: supplier.id, name: supplier.name, contact: supplier.contact, phone: supplier.phone, archivedAt: supplier.archivedAt })
          .from(supplier)
          .where(and(eq(supplier.shopId, shopId), archived === 'true' ? isNotNull(supplier.archivedAt) : isNull(supplier.archivedAt), found))
          .orderBy(sql`lower(${supplier.name}) collate "und-x-icu"`, supplier.id);
        const standings = money ? await standingsOf(tx, shopId) : undefined;
        // A stable sort: equal amounts stay in name order.
        if (standings && sort !== 'name') {
          const key = sort === 'owed' ? 'balance' : 'overdue';
          const of = (id: string) => standings.get(id)?.[key] ?? 0n;
          rows.sort((a, b) => (of(a.id) === of(b.id) ? 0 : of(a.id) > of(b.id) ? -1 : 1));
        }
        return {
          total: rows.length,
          items: rows.slice(offset, offset + PAGE).map(({ archivedAt, ...r }) => {
            const s = standings?.get(r.id);
            return {
              ...r,
              archived: archivedAt !== null,
              ...(standings && {
                money: { balance: formatSignedMoney(s?.balance ?? 0n), overdue: formatMoney(s?.overdue ?? 0n), final: s?.final ?? true },
              }),
            };
          }),
        };
      });
    },
  );

  app.get('/suppliers/:id', { config: { access: 'shop' }, schema: { params, response: { 200: supplierResponse } } }, async (req) => {
    requirePermission(req, 'suppliers.view');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const [row] = await tx.select().from(supplier).where(mine(shopId, id));
      if (!row) throw new AppError('NOT_FOUND');
      const { shopId: _shop, createdAt: _made, archivedAt, opening, openingDate, ...details } = row;
      const owedGoods = await stillToCome(tx, shopId, id, user);
      const out = {
        ...details,
        archived: archivedAt !== null,
        products: await boughtFrom(tx, shopId, id, hasPermission(user, 'items.cost')),
        ...(owedGoods.length > 0 && { toCome: owedGoods }),
      };
      if (!hasPermission(user, 'suppliers.financial')) return out;
      const s = await standingOfSupplier(tx, shopId, id);
      const branches = await tx.select({ id: branch.id, name: branch.name }).from(branch).where(eq(branch.shopId, shopId));
      const names = new Map(branches.map((b) => [b.id, b.name]));
      const theirs = theirBranches(user);
      return {
        ...out,
        money: {
          payments: await paymentsOf(tx, shopId, user, { supplierId: id }),
          balance: formatSignedMoney(s.balance),
          overdue: formatMoney(s.overdue),
          advance: formatMoney(s.advance),
          final: s.final,
          opening: openingDate === null ? null : { amount: formatMoney(parseMoney(opening)), date: openingDate },
          bills: s.bills.reverse().map(({ branchId, amount, left, ...b }) => ({
            ...b,
            branchName: names.get(branchId)!,
            opens: b.purchaseId !== 'opening' && theirs.has(branchId),
            amount: formatMoney(amount),
            left: formatMoney(left),
          })),
        },
      };
    });
  });

  app.post(
    '/suppliers',
    { config: { access: 'shop', branch: true }, schema: { body: supplierCreateBody, response: { 201: idResponse } } },
    async (req, reply) => {
      const { shopId } = req.shop;
      const { requestKey, opening, anyway, ...details } = req.body;
      requirePermission(req, 'suppliers.create');
      if (opening) requirePermission(req, 'suppliers.financial');
      if (details.stateCode && gstStateMismatch(details.gstin ?? '', details.stateCode)) throw refuse(GST_STATE_MESSAGE);
      const id = await branchWrite(
        req,
        'suppliers.create',
        // A repeat answers the supplier that was made, not the warning that it looks like itself.
        (tx, actor, branchId) =>
          once(tx, shopId, requestKey, `POST /suppliers ${actor.id} ${branchId}`, async () => {
            if (!anyway) await refuseLookalike(tx, shopId, details);
            const [made] = await tx.insert(supplier).values({ shopId, ...details }).returning({ id: supplier.id });
            const by = { id: actor.id, name: req.shop.user.name };
            if (opening) await typeOpening(tx, { shopId, supplierId: made!.id, branchId, actor: by, ...opening });
            return made!.id;
          }),
        // A closed branch takes no money entry.
        { allowClosed: !opening },
      );
      return reply.code(201).send({ id });
    },
  );

  app.patch('/suppliers/:id', { config: { access: 'shop' }, schema: { params, body: supplierPatchBody } }, async (req, reply) => {
    requirePermission(req, 'suppliers.edit');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { version, anyway, ...changes } = req.body;
    await shopWrite(req, 'suppliers.edit', async (tx, actor) => {
      const current = await lockSupplier(tx, shopId, id);
      if (current.version !== version) throw new AppError('SUPPLIER_CHANGED');
      // The GST rule applies to the merged row, because a request may change only one of the two fields.
      const next = { ...current, ...changes };
      if (next.stateCode && gstStateMismatch(next.gstin, next.stateCode)) throw refuse(GST_STATE_MESSAGE);
      // Only what really changes is compared: a form sends every field back.
      const changed = <K extends 'name' | 'phone' | 'gstin'>(key: K) => (changes[key] === current[key] ? undefined : changes[key]);
      if (!anyway) await refuseLookalike(tx, shopId, { name: changed('name'), phone: changed('phone'), gstin: changed('gstin') }, id);
      await tx.update(supplier).set({ ...changes, version: version + 1 }).where(mine(shopId, id));
      await log(tx, shopId, actor.id, `Changed supplier ${next.name}.`);
    });
    return reply.code(204).send();
  });

  app.delete('/suppliers/:id', { config: { access: 'shop' }, schema: { params } }, async (req, reply) => {
    requirePermission(req, 'suppliers.edit');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    try {
      await shopWrite(req, 'suppliers.edit', async (tx, actor) => {
        // Entries, purchases and payments all reference the supplier, so the database refuses a used one.
        const [gone] = await tx.delete(supplier).where(mine(shopId, id)).returning({ name: supplier.name });
        if (!gone) throw new AppError('NOT_FOUND');
        await log(tx, shopId, actor.id, `Deleted supplier ${gone.name}.`);
      });
    } catch (error) {
      throw foreignKeyViolation(error) ? new AppError('SUPPLIER_IN_USE') : error;
    }
    return reply.code(204).send();
  });

  app.post('/suppliers/:id/archive', { config: { access: 'shop' }, schema: { params, body: archiveBody } }, async (req, reply) => {
    requirePermission(req, 'suppliers.status');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { archived } = req.body;
    await shopWrite(req, 'suppliers.status', async (tx, actor) => {
      const current = await lockSupplier(tx, shopId, id);
      if (archived === (current.archivedAt !== null)) return;
      if (archived) {
        if ((await balanceOfSupplier(tx, shopId, id)) !== 0n) throw new AppError('SUPPLIER_HAS_BALANCE');
        await refuseUnpriced(tx, shopId, id);
      }
      await tx.update(supplier).set({ archivedAt: archived ? new Date() : null, version: current.version + 1 }).where(mine(shopId, id));
      await log(tx, shopId, actor.id, `${archived ? 'Put away' : 'Took back'} supplier ${current.name}.`);
    });
    return reply.code(204).send();
  });

  app.post(
    '/suppliers/:id/opening',
    { config: { access: 'shop', branch: true }, schema: { params, body: supplierOpeningPutBody } },
    async (req, reply) => {
      const { shopId, user } = req.shop;
      const either = hasPermission(user, 'suppliers.edit') ? 'suppliers.edit' : 'suppliers.create';
      requirePermission(req, either);
      const id = idParam(req.params.id);
      await branchWrite(req, 'suppliers.financial', async (tx, actor, branchId) => {
        const current = await lockSupplier(tx, shopId, id);
        const { seen, ...opening } = req.body;
        const was = current.openingDate === null ? null : parseMoney(current.opening);
        if ((seen === null ? null : parseMoney(seen)) !== was) throw new AppError('SUPPLIER_CHANGED');
        if (was === null && parseMoney(opening.amount) === 0n) throw refuse('Enter an amount above zero, such as 500 or 499.50.');
        if (current.archivedAt !== null) throw refuse('This supplier is put away. Take it back first.');
        await typeOpening(tx, { shopId, supplierId: id, branchId, actor: { id: actor.id, name: user.name }, ...opening }, was ?? 0n);
        await log(tx, shopId, actor.id, `${was === null ? 'Typed' : 'Corrected'} what was owed before Vyom to supplier ${current.name}.`);
      });
      return reply.code(204).send();
    },
  );

  // Newest first, each with the balance just after it.
  app.get(
    '/suppliers/:id/entries',
    { config: { access: 'shop' }, schema: { params, querystring: supplierEntriesQuery, response: { 200: supplierEntriesResponse } } },
    async (req) => {
      requirePermission(req, 'suppliers.view');
      requirePermission(req, 'suppliers.financial');
      const id = idParam(req.params.id);
      const { shopId, user } = req.shop;
      const before = req.query.before;
      const theirs = theirBranches(user);
      return withShop(shopId, async (tx) => {
        const [found] = await tx.select({ id: supplier.id }).from(supplier).where(mine(shopId, id));
        if (!found) throw new AppError('NOT_FOUND');
        const own = sql`shop_id = ${shopId}::uuid and supplier_id = ${id}::uuid`;
        if (before !== undefined) {
          const { rows } = await tx.execute(sql`select 1 from supplier_entry where ${own} and id = ${before}::uuid`);
          if (rows.length === 0) throw refuse('That page is out of date. Reload the account and try again.');
        }
        // The running balance is summed over the whole account before the page is cut. One extra row shows a next page.
        // A purchase's branch is the purchase's own, whoever changed it from elsewhere.
        const { rows } = await tx.execute<Record<string, string | null>>(sql`
          with account as (select x.*, sum(x.amount) over (order by x.seq) as balance from supplier_entry x where ${own})
          select a.id, a.kind, a.amount::text as amount, a.balance::text as balance, a.on_date::text as "on",
            to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
            br.id as "branchId", br.name as "branchName", coalesce(pay.number, r.number, p.number, '') as number,
            a.purchase_id as "purchaseId", a.note, a.actor_name as "actorName"
          from account a
          left join purchase p on p.shop_id = a.shop_id and p.id = a.purchase_id
          left join supplier_payment pay on pay.shop_id = a.shop_id and pay.id = a.payment_id
          left join supplier_return r on r.shop_id = a.shop_id and r.id = a.supplier_return_id
          join branch br on br.shop_id = a.shop_id and br.id = coalesce(p.branch_id, a.branch_id)
          ${before === undefined ? sql`` : sql`where a.seq < (select seq from supplier_entry where ${own} and id = ${before}::uuid)`}
          order by a.seq desc
          limit ${PAGE + 1}`);
        const items = rows.slice(0, PAGE).map((r) => ({
          id: r.id!,
          kind: supplierEntryKind.parse(r.kind),
          amount: formatSignedMoney(paise(r.amount!)),
          balance: formatSignedMoney(paise(r.balance!)),
          on: r.on!,
          at: r.at!,
          branchName: r.branchName!,
          number: r.number!,
          purchaseId: r.purchaseId ?? null,
          opens: r.purchaseId != null && theirs.has(r.branchId!),
          note: r.note!,
          actorName: r.actorName!,
        }));
        return { items, next: rows.length > PAGE ? items[PAGE - 1]!.id : null };
      });
    },
  );

  // ─── Payments ────────────────────────────────────────────────────────────

  app.post(
    '/suppliers/:id/payments',
    { config: { access: 'shop', branch: true }, schema: { params, body: supplierPaymentBody, response: { 201: supplierPaymentAnswer } } },
    async (req, reply) => {
      requirePermission(req, 'purchases.pay');
      const supplierId = idParam(req.params.id);
      const { requestKey, picks, note, ...pay } = req.body;
      const made = await keyedPayment(req, requestKey, (tx, who) => {
        // Only they see the bills, so only they pick.
        if (picks.length > 0 && !hasPermission(who.actor, 'suppliers.financial')) throw new AppError('FORBIDDEN');
        return paySupplier(tx, who, { supplierId, picks, note, pay });
      });
      return reply.code(201).send(made);
    },
  );

  app.get('/supplier-payments/:id', { config: { access: 'shop' }, schema: { params, response: { 200: supplierPaymentDetail } } }, async (req) => {
    requirePermission(req, 'suppliers.financial');
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const [p] = await tx.select({ branchId: supplierPayment.branchId }).from(supplierPayment).where(and(eq(supplierPayment.shopId, shopId), eq(supplierPayment.id, id)));
      if (!p || !theirBranches(user).has(p.branchId)) throw new AppError('NOT_FOUND');
      return paymentDetailOf(tx, shopId, id, user);
    });
  });

  app.post(
    '/supplier-payments/:id/undo',
    { config: { access: 'shop', branch: true }, schema: { params, body: supplierPaymentUndoBody, response: { 200: supplierPaymentAnswer } } },
    async (req) => {
      requirePermission(req, 'purchases.pay');
      const id = idParam(req.params.id);
      const { requestKey, ...undo } = req.body;
      return keyedPayment(req, requestKey, async (tx, who) => {
        await undoSupplierPayment(tx, who, id, undo);
        return id;
      });
    },
  );
}
