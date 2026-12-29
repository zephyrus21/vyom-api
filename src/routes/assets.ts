// The asset register, its steps and its photos and papers. The state of an asset changes only in assets.ts.
import { and, asc, desc, eq, ilike, inArray, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { addJob, addJobExpense, buyAssets, cancelAssetPurchase, changeJob, correctAssetPurchase, sellAsset, undoSale } from '../asset-money.ts';
import { paidBelowZero, savedExpense } from '../expenses.ts';
import { purchaseDetailOf } from '../purchases.ts';
import { once } from '../request-key.ts';
import { paymentDetailOf } from '../supplier-payments.ts';
import { formatMoney, parseMoney } from '../shared/decimal.ts';
import { expenseBody, type ExpenseWay } from '../shared/expense-schemas.ts';
import { assetBought, assetBuyBody, assetPurchaseBody, purchaseCancelBody, purchaseDetail } from '../shared/purchase-schemas.ts';
import { addAssets, assetCounts, checkDetails, dueWhere, lastStep, lockAsset, logAsset, move, moveBranch, openBranch, priceOf, reach, serialUsedBy, tagOf, type Who } from '../assets.ts';
import { shopToday } from '../cashbook.ts';
import { searchPatterns } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { asset, assetCategory, assetFile, assetJob, assetStep, branch, person, purchase } from '../db/schema.ts';
import { imageType } from '../image-type.ts';
import { PHOTO_MAX_BYTES } from '../photos.ts';
import { assetNo, MAX_ASSET_FILES, parseAssetNo, PDF_MAX_BYTES, stepRight } from '../shared/asset-rules.ts';
import {
  assetBranchBody,
  assetCreateBody,
  assetCreated,
  assetDetail,
  assetFileQuery,
  assetJobBody,
  assetJobPatchBody,
  assetJobSaved,
  assetSaleUndoBody,
  assetSaleUndone,
  assetSellBody,
  assetSold,
  assetListQuery,
  assetListResponse,
  assetPatchBody,
  assetPeople,
  assetSaved,
  assetStepBody,
  assetTiles,
  assetTilesQuery,
  type AssetCreateBody,
  type AssetListQuery,
  type AssetPatchBody,
} from '../shared/asset-schemas.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, type PermissionKey } from '../shared/permissions.ts';
import type { Actor } from '../shared/staff-rules.ts';
import { productIdParam as idParam } from './products.ts';
import { inBranch, lockOwn } from './purchases.ts';

const PAGE = 50;
// Above the PDF limit, so a slightly large file reaches the handler and gets its own words. Anything bigger is a 413.
const FILE_BODY_LIMIT = PDF_MAX_BYTES + 51_200;
const params = z.object({ id: z.string() });
const fileParams = z.object({ id: z.string(), no: z.string() });

const refuse = (message: string) => new AppError('VALIDATION', message);
const mine = (shopId: string, id: string) => and(eq(asset.shopId, shopId), eq(asset.id, id));
const onFile = (shopId: string, id: string, no: number) => and(eq(assetFile.shopId, shopId), eq(assetFile.assetId, id), eq(assetFile.no, no));

function write<T>(req: FastifyRequest, required: PermissionKey | PermissionKey[], fn: (tx: Tx, who: Who) => Promise<T>): Promise<T> {
  const { shopId } = req.shop;
  return shopWrite(req, required, (tx, actor) => fn(tx, { shopId, actor }));
}

function read<T>(req: FastifyRequest, required: PermissionKey, fn: (tx: Tx, shopId: string, user: Actor) => Promise<T>): Promise<T> {
  requirePermission(req, required);
  const { shopId, user } = req.shop;
  return withShop(shopId, (tx) => fn(tx, shopId, user));
}

// A repeat of the same request is answered without doing it again. Only ids and numbers are kept.
const keyed = <T>(req: FastifyRequest, tx: Tx, who: Who, key: string, fn: () => Promise<T>) =>
  once(tx, who.shopId, key, `${req.method} ${req.routeOptions.url} ${who.actor.id} ${(req.params as { id?: string } | undefined)?.id ?? ''}`, fn);

// A price is what was paid: it needs items.cost to be set, as to be seen.
function checkMayPrice(actor: Actor, sends: boolean): void {
  if (sends && !hasPermission(actor, 'items.cost')) throw new AppError('FORBIDDEN');
}

async function create(tx: Tx, who: Who, b: AssetCreateBody): Promise<{ id: string; no: number }[]> {
  const { requestKey: _, howMany, ...fields } = b;
  await openBranch(tx, who, fields.branchId);
  await checkDetails(tx, who.shopId, fields);
  const made = await addAssets(tx, who.shopId, Array.from({ length: howMany }, () => fields));
  const [first, last] = [assetNo(made[0]!.no), assetNo(made.at(-1)!.no)];
  const what = howMany === 1 ? `${first} ${b.name}` : `${howMany} × ${b.name}, ${first} to ${last}`;
  await logAsset(tx, who, b.branchId, `Added ${what} to the assets.`);
  return made;
}

const FIELD_WORDS = {
  name: 'name', categoryId: 'category', place: 'place', make: 'make and model', serial: 'serial number', condition: 'condition',
  warrantyUntil: 'warranty', serviceMonths: 'service interval', nextService: 'next service', note: 'note', price: 'price', boughtOn: 'day bought',
} as const;

async function patch(tx: Tx, who: Who, id: string, b: AssetPatchBody) {
  const { version, ...sent } = b;
  const a = await lockAsset(tx, who, id);
  checkMayPrice(who.actor, sent.price !== undefined);
  if (a.version !== version) throw new AppError('ASSET_CHANGED');
  if (sent.price != null && a.purchaseId !== null) throw refuse('The price comes from its purchase. Correct the purchase instead.');
  await checkDetails(tx, who.shopId, sent);
  const changes = Object.fromEntries(Object.entries(sent).filter(([key, value]) => value !== undefined && value !== a[key as keyof typeof sent])) as typeof sent;
  const keys = Object.keys(changes) as (keyof typeof FIELD_WORDS)[];
  if (keys.length === 0) return {};
  await tx.update(asset).set({ ...changes, version: version + 1 }).where(mine(who.shopId, id));
  await logAsset(tx, who, a.branchId, `Changed ${tagOf({ no: a.no, name: changes.name ?? a.name })}: ${keys.map((k) => FIELD_WORDS[k]).join(', ')}.`);
  return serialUsedBy(tx, who, changes.serial ?? '', [id]);
}

// The columns of a list row. The price only for who may see it.
const columns = (user: Actor) => ({
  id: asset.id,
  no: asset.no,
  name: asset.name,
  branchId: asset.branchId,
  branchName: branch.name,
  categoryId: asset.categoryId,
  categoryName: assetCategory.name,
  place: asset.place,
  make: asset.make,
  serial: asset.serial,
  condition: asset.condition,
  state: asset.state,
  personId: asset.personId,
  personName: person.name,
  awaySince: asset.awaySince,
  warrantyUntil: asset.warrantyUntil,
  nextService: asset.nextService,
  ...(hasPermission(user, 'items.cost') && { price: priceOf }),
});

const rows = (tx: Tx, user: Actor) =>
  tx
    .select(columns(user))
    .from(asset)
    .innerJoin(branch, and(eq(branch.shopId, asset.shopId), eq(branch.id, asset.branchId)))
    .leftJoin(assetCategory, and(eq(assetCategory.shopId, asset.shopId), eq(assetCategory.id, asset.categoryId)))
    .leftJoin(person, and(eq(person.shopId, asset.shopId), eq(person.id, asset.personId)));

const inReach = (shopId: string, user: Actor, branchId?: string) =>
  and(eq(asset.shopId, shopId), inArray(asset.branchId, reach(user)), branchId ? eq(asset.branchId, branchId) : undefined);

async function list(tx: Tx, shopId: string, user: Actor, q: AssetListQuery) {
  const no = q.search ? parseAssetNo(q.search) : null;
  const like = q.search && no === null ? searchPatterns(q.search).text : null;
  const due = q.due ? dueWhere(q.due, await shopToday(tx, shopId)) : undefined;
  const found = await rows(tx, user)
    .where(
      and(
        inReach(shopId, user, q.branch),
        no === null ? undefined : eq(asset.no, no),
        like === null ? undefined : or(...[asset.name, asset.make, asset.serial, asset.place].map((c) => ilike(c, like))),
        // What is gone leaves the list, unless it is asked for by its state or its number.
        q.state ? eq(asset.state, q.state) : no === null ? ne(asset.state, 'gone') : undefined,
        due,
        q.category ? eq(asset.categoryId, q.category) : undefined,
        q.person ? eq(asset.personId, q.person) : undefined,
        q.before ? lt(asset.no, q.before) : undefined,
      ),
    )
    .orderBy(desc(asset.no))
    .limit(PAGE + 1);
  const assets = found.slice(0, PAGE);
  return { assets, next: found.length > PAGE ? assets.at(-1)!.no : null };
}

// The repairs, service and contracts with their costs, newest first, and the sale that stands.
async function moneyOf(tx: Tx, shopId: string, user: Actor, id: string, price: string | null | undefined) {
  const seesPrice = hasPermission(user, 'items.cost');
  const seesCost = seesPrice && hasPermission(user, 'expense.view');
  const jobs = await tx.execute<{
    id: string; kind: 'repair' | 'service' | 'contract'; sentOn: string; backOn: string | null; doneBy: string; problem: string; done: string; actorName: string;
    expenseId: string | null; number: string; state: 'waiting' | 'paid'; amount: string;
  }>(sql`
    select j.id, j.kind, j.sent_on::text as "sentOn", j.back_on::text as "backOn", j.done_by as "doneBy", j.problem, j.done, j.actor_name as "actorName",
      e.id as "expenseId", e.number, e.state, e.amount::text as amount
    from asset_job j
    left join expense e on e.shop_id = j.shop_id and e.asset_job_id = j.id and e.state in ('waiting', 'paid')
    where j.shop_id = ${shopId}::uuid and j.asset_id = ${id}::uuid
    order by j.sent_on desc, j.created_at desc`);
  const [sale] = (
    await tx.execute<{ id: string; onDay: string; buyer: string; way: ExpenseWay; accountName: string | null; amount: string }>(sql`
      select s.id, s.on_day::text as "onDay", s.buyer, s.way, a.name as "accountName", s.amount::text as amount
      from asset_sale s left join money_account a on a.shop_id = s.shop_id and a.id = s.account_id
      where s.shop_id = ${shopId}::uuid and s.asset_id = ${id}::uuid and s.undone_at is null`)
  ).rows;
  const paid = jobs.rows.reduce((sum, j) => (j.state === 'paid' ? sum + parseMoney(j.amount) : sum), 0n);
  return {
    jobs: jobs.rows.map(({ expenseId, number, state, amount, ...j }) => ({
      ...j,
      expense: expenseId === null ? null : { id: expenseId, number, state, ...(seesCost && { amount }) },
    })),
    ...(seesCost && { repairCost: formatMoney(paid), totalCost: formatMoney(paid + parseMoney(price ?? '0')) }),
    sale: sale ? { ...sale, amount: seesPrice ? sale.amount : undefined } : null,
  };
}

async function detail(tx: Tx, shopId: string, user: Actor, id: string) {
  const [row] = await rows(tx, user).where(and(inReach(shopId, user), eq(asset.id, id)));
  if (!row) throw new AppError('NOT_FOUND');
  const [more] = await tx
    .select({ serviceMonths: asset.serviceMonths, note: asset.note, boughtOn: asset.boughtOn, purchaseId: asset.purchaseId, version: asset.version })
    .from(asset)
    .where(mine(shopId, id));
  const steps = await tx
    .select({ step: assetStep, toBranchName: branch.name })
    .from(assetStep)
    .leftJoin(branch, and(eq(branch.shopId, assetStep.shopId), eq(branch.id, assetStep.toBranchId)))
    .where(and(eq(assetStep.shopId, shopId), eq(assetStep.assetId, id)))
    .orderBy(asc(assetStep.seq));
  let holder = ''; // who has it before each step
  const history = steps.map(({ step: s, toBranchName }) => {
    const fromName = holder;
    holder = s.personName;
    return { ...s, from: s.fromState, to: s.toState, fromName, toBranchName };
  });
  const files = await tx
    .select({ no: assetFile.no, name: assetFile.name, type: assetFile.type, size: assetFile.size })
    .from(assetFile)
    .where(and(eq(assetFile.shopId, shopId), eq(assetFile.assetId, id)))
    .orderBy(assetFile.no);
  return { ...row, ...more!, steps: history.reverse(), files, ...(await moneyOf(tx, shopId, user, id, row.price)) };
}

function fileNo(raw: string): number {
  const no = Number(raw);
  if (!/^[0-9]{1,3}$/.test(raw) || no < 1) throw new AppError('NOT_FOUND');
  if (no > MAX_ASSET_FILES) throw refuse(`Up to ${MAX_ASSET_FILES} photos and papers can be added to one asset.`);
  return no;
}

// The type comes from the bytes, not from the request.
function fileOf(bytes: Buffer): { bytes: Buffer; type: string; size: number } {
  const image = bytes.length <= PHOTO_MAX_BYTES ? imageType(bytes) : null;
  const type = image ?? (bytes.length <= PDF_MAX_BYTES && bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : null);
  if (type === null) throw refuse('Please use a PNG, JPEG or WebP picture of 100 KB or less, or a PDF of 1 MB or less.');
  return { bytes, type, size: bytes.length };
}

export function assetRoutes(app: App): void {
  const shop = { access: 'shop' } as const;

  app.get('/assets', { config: shop, schema: { querystring: assetListQuery, response: { 200: assetListResponse } } }, async (req) =>
    read(req, 'assets.view', (tx, shopId, user) => list(tx, shopId, user, req.query)),
  );

  app.get('/assets/tiles', { config: shop, schema: { querystring: assetTilesQuery, response: { 200: assetTiles } } }, async (req) =>
    read(req, 'assets.view', (tx, shopId, user) =>
      assetCounts(tx, shopId, req.query.branch ? reach(user).filter((id) => id === req.query.branch) : reach(user)),
    ),
  );

  // The names to choose from, for giving an asset and for saying who took what was used up: who works at the request's
  // branch today. Nothing else of what Staff knows about them.
  app.get('/assets/people', { config: { access: 'shop', branch: true }, schema: { response: { 200: assetPeople } } }, async (req) => {
    requirePermission(req, ['assets.assign', 'consumables.issue']);
    const { shopId } = req.shop;
    const branchId = req.branchId;
    return withShop(shopId, async (tx) => {
      const today = await shopToday(tx, shopId);
      const people = await tx
        .select({ id: person.id, name: person.name })
        .from(person)
        .where(
          and(
            eq(person.shopId, shopId),
            eq(person.branchId, branchId),
            sql`exists (select 1 from person_stint s where s.shop_id = person.shop_id and s.person_id = person.id
              and ${today}::date between s.from_day and coalesce(s.to_day, 'infinity'))`,
          ),
        )
        .orderBy(sql`lower(${person.name}) collate "und-x-icu"`, person.id);
      return { people };
    });
  });

  app.get('/assets/:id', { config: shop, schema: { params, response: { 200: assetDetail } } }, async (req) => {
    const id = idParam(req.params.id);
    return read(req, 'assets.view', (tx, shopId, user) => detail(tx, shopId, user, id));
  });

  app.post('/assets', { config: shop, schema: { body: assetCreateBody, response: { 201: assetCreated } } }, async (req, reply) => {
    const { requestKey, price, serial } = req.body;
    const made = await write(req, 'assets.create', async (tx, who) => {
      checkMayPrice(who.actor, price !== null);
      const { assets } = await keyed(req, tx, who, requestKey, async () => ({ assets: await create(tx, who, req.body) }));
      return { assets, ...(await serialUsedBy(tx, who, serial, assets.map((a) => a.id))) };
    });
    return reply.code(201).send(made);
  });

  app.patch('/assets/:id', { config: shop, schema: { params, body: assetPatchBody, response: { 200: assetSaved } } }, async (req) => {
    const id = idParam(req.params.id);
    return write(req, 'assets.edit', (tx, who) => patch(tx, who, id, req.body));
  });

  // Only what was entered by mistake: no purchase, step, job or file. The number is not given again.
  app.delete('/assets/:id', { config: shop, schema: { params } }, async (req, reply) => {
    const id = idParam(req.params.id);
    await write(req, 'assets.delete', async (tx, who) => {
      const a = await lockAsset(tx, who, id);
      const [file] = await tx.select({ no: assetFile.no }).from(assetFile).where(and(eq(assetFile.shopId, who.shopId), eq(assetFile.assetId, id))).limit(1);
      const [job] = await tx.select({ id: assetJob.id }).from(assetJob).where(and(eq(assetJob.shopId, who.shopId), eq(assetJob.assetId, id))).limit(1);
      if (a.purchaseId !== null || file || job || (await lastStep(tx, who.shopId, id))) {
        throw refuse("This has a purchase, history or files, so it can't be deleted.");
      }
      await tx.delete(asset).where(mine(who.shopId, id));
      await logAsset(tx, who, a.branchId, `Deleted ${tagOf(a)} from the assets.`);
    });
    return reply.code(204).send();
  });

  app.post('/assets/:id/step', { config: shop, schema: { params, body: assetStepBody } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    await write(req, ['assets.assign', 'assets.maintain', 'assets.edit', 'assets.delete'], (tx, who) =>
      keyed(req, tx, who, requestKey, async () => {
        const a = await lockAsset(tx, who, id);
        if (!hasPermission(who.actor, stepRight(a.state, b.to))) throw new AppError('FORBIDDEN');
        // A sale and a cancelled purchase also move money: each has its own way in and back.
        if (b.why === 'sold' || b.why === 'cancelled') throw refuse("Selling an asset and cancelling a purchase aren't done here.");
        const why = a.state === 'gone' ? (await lastStep(tx, who.shopId, id))?.why : undefined;
        if (why === 'sold') throw refuse('It was sold. Undo the sale instead.');
        // Also one that was already gone when its purchase was cancelled.
        const [from] =
          a.state === 'gone' && a.purchaseId !== null
            ? await tx.select({ state: purchase.state }).from(purchase).where(and(eq(purchase.shopId, who.shopId), eq(purchase.id, a.purchaseId)))
            : [];
        if (why === 'cancelled' || from?.state === 'cancelled') throw refuse("Its purchase was cancelled, so it can't be brought back.");
        await move(tx, who, id, b);
      }),
    );
    return reply.code(204).send();
  });

  app.post('/assets/:id/branch', { config: shop, schema: { params, body: assetBranchBody } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    await write(req, 'assets.assign', (tx, who) => keyed(req, tx, who, requestKey, () => moveBranch(tx, who, id, b)));
    return reply.code(204).send();
  });

  // ─── Money ───────────────────────────────────────────────────────────────

  const CLOSED = 'This branch is closed. Ask the owner to do this, or to open the branch.';
  const inOne = { access: 'shop', branch: true } as const;
  const need = (actor: Actor, ...keys: PermissionKey[]) => {
    if (!keys.every((key) => hasPermission(actor, key))) throw new AppError('FORBIDDEN');
  };
  // In the branch of the request, with every one of these rights.
  function acting<T>(req: FastifyRequest, rights: PermissionKey[], fn: (tx: Tx, who: Parameters<typeof savedExpense>[1]) => Promise<T>): Promise<T> {
    const { shopId } = req.shop;
    return branchWrite(
      req,
      rights[0]!,
      (tx, actor, branchId) => {
        need(actor, ...rights);
        return fn(tx, { shopId, branchId, actor });
      },
      { closedMessage: CLOSED },
    );
  }

  app.post('/assets/buy', { config: inOne, schema: { body: assetBuyBody, response: { 201: assetBought } } }, async (req, reply) => {
    const { requestKey, pay, newSupplier, assets } = req.body;
    const { shopId } = req.shop;
    const made = await inBranch(req, async (tx, buyer) => {
      need(buyer.actor, 'assets.create', 'items.cost', ...(pay ? (['purchases.pay'] as const) : []), ...(newSupplier ? (['suppliers.create'] as const) : []));
      const { paymentId, ...bought } = await once(tx, shopId, requestKey, `POST /assets/buy ${buyer.actor.id} ${buyer.branchId}`, () => buyAssets(tx, buyer, req.body));
      const own = bought.assets.map((a) => a.id);
      let same = {};
      for (const a of assets) same = { ...same, ...(await serialUsedBy(tx, buyer, a.serial, own)) };
      return {
        ...bought,
        ...same,
        ...(paymentId && { belowZero: await paidBelowZero(tx, buyer, await paymentDetailOf(tx, shopId, paymentId, buyer.actor)) }),
      };
    });
    return reply.code(201).send(made);
  });

  // The purchase of assets of the branch acted in, not cancelled, locked.
  async function lockBought(tx: Tx, who: Parameters<typeof lockOwn>[1], id: string) {
    const p = await lockOwn(tx, who, id);
    if (p.kind !== 'assets') throw new AppError('NOT_FOUND');
    return p;
  }

  app.put('/assets/purchases/:id', { config: inOne, schema: { params, body: assetPurchaseBody, response: { 200: purchaseDetail } } }, async (req) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    return inBranch(req, async (tx, who) => {
      need(who.actor, 'items.cost');
      await keyed(req, tx, who, requestKey, async () => correctAssetPurchase(tx, who, await lockBought(tx, who, id), b));
      return purchaseDetailOf(tx, who.shopId, id, who.actor);
    });
  });

  app.post('/assets/purchases/:id/cancel', { config: inOne, schema: { params, body: purchaseCancelBody, response: { 200: purchaseDetail } } }, async (req) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    return inBranch(req, async (tx, who) => {
      await keyed(req, tx, who, requestKey, async () => cancelAssetPurchase(tx, who, await lockBought(tx, who, id), b));
      return purchaseDetailOf(tx, who.shopId, id, who.actor);
    });
  });

  // What a job's answer adds: whether paying its cost left the drawer or an account below zero.
  async function jobAnswer(tx: Tx, who: Parameters<typeof savedExpense>[1], made: { jobId: string; expenseId?: string }) {
    if (!made.expenseId) return made;
    return { ...made, belowZero: await paidBelowZero(tx, who, await savedExpense(tx, who, made.expenseId)) };
  }

  app.post('/assets/:id/jobs', { config: inOne, schema: { params, body: assetJobBody, response: { 201: assetJobSaved } } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    const rights: PermissionKey[] = b.expense ? ['assets.maintain', 'expense.create'] : ['assets.maintain'];
    const made = await acting(req, rights, async (tx, who) => jobAnswer(tx, who, await keyed(req, tx, who, requestKey, () => addJob(tx, who, id, b))));
    return reply.code(201).send(made);
  });

  app.patch('/assets/jobs/:id', { config: shop, schema: { params, body: assetJobPatchBody } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    await write(req, 'assets.maintain', (tx, who) => keyed(req, tx, who, requestKey, () => changeJob(tx, who, id, b)));
    return reply.code(204).send();
  });

  app.post('/assets/jobs/:id/expense', { config: inOne, schema: { params, body: expenseBody, response: { 201: assetJobSaved } } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const made = await acting(req, ['expense.create', 'assets.view'], async (tx, who) =>
      jobAnswer(tx, who, await keyed(req, tx, who, req.body.requestKey, () => addJobExpense(tx, who, id, req.body))),
    );
    return reply.code(201).send(made);
  });

  app.post('/assets/:id/sell', { config: inOne, schema: { params, body: assetSellBody, response: { 201: assetSold } } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    const made = await acting(req, ['cashbook.entry', 'assets.delete'], (tx, who) => keyed(req, tx, who, requestKey, () => sellAsset(tx, who, id, b)));
    return reply.code(201).send(made);
  });

  app.post('/assets/sales/:id/undo', { config: inOne, schema: { params, body: assetSaleUndoBody, response: { 200: assetSaleUndone } } }, async (req) => {
    const id = idParam(req.params.id);
    const { requestKey, ...b } = req.body;
    return acting(req, ['cashbook.entry', 'assets.delete'], async (tx, who) => {
      const paid = await keyed(req, tx, who, requestKey, () => undoSale(tx, who, id, b));
      return { belowZero: await paidBelowZero(tx, who, paid) };
    });
  });

  // ─── Photos and papers ───────────────────────────────────────────────────

  // The raw body parser sits in its own scope, as the product photo's does, so other routes still take JSON alone.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.put('/assets/:id/files/:no', { config: shop, bodyLimit: FILE_BODY_LIMIT, schema: { params: fileParams } }, async (req, reply) => {
      const rights: PermissionKey[] = ['assets.create', 'assets.edit'];
      requirePermission(req, rights);
      const p = req.params as { id: string; no: string };
      const [id, no] = [idParam(p.id), fileNo(p.no)];
      const query = assetFileQuery.safeParse(req.query);
      if (!query.success) throw refuse(query.error.issues[0]!.message);
      const file = fileOf(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      const name = query.data.name || `${file.type === 'application/pdf' ? 'Paper' : 'Photo'} ${no}`;
      await write(req, rights, async (tx, who) => {
        const a = await lockAsset(tx, who, id);
        const [old] = await tx.select({ bytes: assetFile.bytes }).from(assetFile).where(onFile(who.shopId, id, no));
        if (old?.bytes.equals(file.bytes)) return;
        // A scanned bill shows the price: without that right, what is there stays and only an empty place is filled.
        if (old && !hasPermission(who.actor, 'items.cost')) throw new AppError('FORBIDDEN');
        const set = { ...file, name };
        await tx
          .insert(assetFile)
          .values({ shopId: who.shopId, assetId: id, no, ...set })
          .onConflictDoUpdate({ target: [assetFile.shopId, assetFile.assetId, assetFile.no], set });
        await logAsset(tx, who, a.branchId, `Added a photo or paper to ${tagOf(a)}.`);
      });
      return reply.code(204).send();
    });
  });

  app.delete('/assets/:id/files/:no', { config: shop, schema: { params: fileParams } }, async (req, reply) => {
    const [id, no] = [idParam(req.params.id), fileNo(req.params.no)];
    await write(req, 'assets.edit', async (tx, who) => {
      const a = await lockAsset(tx, who, id);
      const [there] = await tx.select({ no: assetFile.no }).from(assetFile).where(onFile(who.shopId, id, no));
      if (there && !hasPermission(who.actor, 'items.cost')) throw new AppError('FORBIDDEN');
      const gone = await tx.delete(assetFile).where(onFile(who.shopId, id, no)).returning({ no: assetFile.no });
      if (gone.length > 0) await logAsset(tx, who, a.branchId, `Removed a photo or paper from ${tagOf(a)}.`);
    });
    return reply.code(204).send();
  });

  app.get('/assets/:id/files/:no', { config: shop, schema: { params: fileParams } }, async (req, reply) => {
    const [id, no] = [idParam(req.params.id), fileNo(req.params.no)];
    const file = await read(req, 'assets.view', async (tx, shopId, user) => {
      requirePermission(req, 'items.cost');
      const [row] = await tx
        .select({ name: assetFile.name, type: assetFile.type, bytes: assetFile.bytes })
        .from(assetFile)
        .innerJoin(asset, and(eq(asset.shopId, assetFile.shopId), eq(asset.id, assetFile.assetId)))
        .where(and(inReach(shopId, user), onFile(shopId, id, no)));
      if (!row) throw new AppError('NOT_FOUND');
      return row;
    });
    if (file.type === 'application/pdf') {
      const name = file.name.toLowerCase().endsWith('.pdf') ? file.name : `${file.name}.pdf`;
      // A PDF can carry scripts: it is saved, never opened in the shop's own pages.
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`);
    }
    return reply.header('content-type', file.type).header('x-content-type-options', 'nosniff').send(file.bytes);
  });
}
