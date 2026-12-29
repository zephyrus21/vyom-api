// Expenses, their photos and categories. The work on an expense is in expenses.ts.
import { and, asc, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite, shopWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { expense, expenseCategory, expensePhoto } from '../db/schema.ts';
import {
  cancelExpense,
  checkMayChange,
  createExpense,
  expenseDetailOf,
  lockExpense,
  logExpense,
  paidBelowZero,
  patchExpense,
  payeesOf,
  payExpense,
  refuseExpense,
  savedExpense,
  searchExpenses,
  setMonths,
  type Reader,
  type Who,
} from '../expenses.ts';
import { PHOTO_BODY_LIMIT, photoOf } from '../photos.ts';
import { once } from '../request-key.ts';
import { AppError } from '../shared/errors.ts';
import {
  expenseBody,
  expenseCategoriesResponse,
  expenseCategoryBody,
  expenseCategoryPatchBody,
  expenseCreated,
  expenseDetail,
  expenseMonthsBody,
  expensePaid,
  expensePatchBody,
  expensePayBody,
  expensePayeesResponse,
  expenseSaved,
  expenseSearchBody,
  expenseSearchResponse,
  expenseUndoBody,
  MAX_EXPENSE_PHOTOS,
} from '../shared/expense-schemas.ts';
import { hasPermission, type PermissionKey } from '../shared/permissions.ts';
import { idResponse } from '../shared/schemas.ts';
import { productIdParam as idParam } from './products.ts';

const params = z.object({ id: z.string() });
const photoParams = z.object({ id: z.string(), no: z.string() });
const CLOSED = 'This branch is closed. Ask the owner to do this, or to open the branch.';
const RIGHTS: PermissionKey[] = ['expense.view', 'expense.create', 'expense.pay', 'expense.cancel'];

function reader(req: FastifyRequest, also: PermissionKey[] = []): Reader {
  const { user } = req.shop;
  if (![...RIGHTS, ...also].some((key) => hasPermission(user, key))) throw new AppError('FORBIDDEN');
  return { userId: user.id, own: !hasPermission(user, 'expense.view'), assets: hasPermission(user, 'assets.view') };
}

// The right a recorder's own change needs: without expense.pay, the one they recorded it with.
const changeRight = (req: FastifyRequest): PermissionKey => (hasPermission(req.shop.user, 'expense.pay') ? 'expense.pay' : 'expense.create');

function inBranch<T>(req: FastifyRequest, required: PermissionKey, fn: (tx: Tx, who: Who) => Promise<T>): Promise<T> {
  const { shopId } = req.shop;
  return branchWrite(req, required, (tx, actor, branchId) => fn(tx, { shopId, branchId, actor }), { closedMessage: CLOSED });
}

// A repeat of the same request is answered without doing it again. Only the id is kept, so no name sits in request_key.
function keyed<T>(
  req: FastifyRequest,
  required: PermissionKey,
  requestKey: string,
  write: (tx: Tx, who: Who) => Promise<string>,
  answer: (tx: Tx, who: Who, id: string) => Promise<T>,
): Promise<T> {
  return inBranch(req, required, async (tx, who) => {
    const scope = `${req.method} ${req.routeOptions.url} ${who.actor.id} ${who.branchId} ${(req.params as { id?: string } | undefined)?.id ?? ''}`;
    const { id } = await once(tx, who.shopId, requestKey, scope, async () => ({ id: await write(tx, who) }));
    return answer(tx, who, id);
  });
}

// Seeing: with expense.view in any assigned branch, else one's own. Anything else is not there.
async function checkVisible(tx: Tx, req: FastifyRequest, id: string): Promise<void> {
  const r = reader(req);
  const { shopId, user } = req.shop;
  const [e] = await tx.select({ branchId: expense.branchId, actor: expense.actor }).from(expense).where(and(eq(expense.shopId, shopId), eq(expense.id, id)));
  const theirs = e && [...user.branchIds, ...user.archivedBranchIds].includes(e.branchId);
  if (!theirs || (r.own && e.actor !== r.userId)) throw new AppError('NOT_FOUND');
}

function photoNo(raw: string): number {
  const no = Number(raw);
  if (!/^[0-9]$/.test(raw) || no < 1 || no > MAX_EXPENSE_PHOTOS) throw new AppError('NOT_FOUND');
  return no;
}

const onPhoto = (shopId: string, id: string, no: number) => and(eq(expensePhoto.shopId, shopId), eq(expensePhoto.expenseId, id), eq(expensePhoto.no, no));

const nameError = (error: unknown): unknown => (uniqueViolation(error) === undefined ? error : new AppError('LIST_NAME_TAKEN'));

export function expenseRoutes(app: App): void {
  app.post(
    '/expenses',
    { config: { access: 'shop', branch: true }, schema: { body: expenseBody, response: { 201: expenseCreated } } },
    async (req, reply) => {
      const made = await keyed(req, 'expense.create', req.body.requestKey, (tx, who) => createExpense(tx, who, req.body), async (tx, who, id) => {
        const saved = await savedExpense(tx, who, id);
        return { ...saved, belowZero: await paidBelowZero(tx, who, saved) };
      });
      return reply.code(201).send(made);
    },
  );

  // A body, not a query string: the search text can be a name.
  app.post(
    '/expenses/search',
    { config: { access: 'shop', branch: true }, schema: { body: expenseSearchBody, response: { 200: expenseSearchResponse } } },
    async (req) => {
      const r = reader(req);
      const { shopId } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, (tx) => searchExpenses(tx, shopId, branchId, r, req.body));
    },
  );

  app.get(
    '/expenses/payees',
    { config: { access: 'shop', branch: true }, schema: { response: { 200: expensePayeesResponse } } },
    async (req) => {
      const r = reader(req);
      const { shopId } = req.shop;
      const branchId = req.branchId;
      return { payees: await withShop(shopId, (tx) => payeesOf(tx, shopId, branchId, r)) };
    },
  );

  app.get('/expenses/:id', { config: { access: 'shop' }, schema: { params, response: { 200: expenseDetail } } }, async (req) => {
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      await checkVisible(tx, req, id);
      return expenseDetailOf(tx, shopId, id, user);
    });
  });

  app.patch(
    '/expenses/:id',
    { config: { access: 'shop', branch: true }, schema: { params, body: expensePatchBody, response: { 200: expenseSaved } } },
    async (req) => {
      const id = idParam(req.params.id);
      return inBranch(req, changeRight(req), async (tx, who) => {
        await patchExpense(tx, who, id, req.body);
        return savedExpense(tx, who, id);
      });
    },
  );

  app.patch(
    '/expenses/:id/months',
    { config: { access: 'shop', branch: true }, schema: { params, body: expenseMonthsBody, response: { 200: expenseDetail } } },
    async (req) => {
      const id = idParam(req.params.id);
      return inBranch(req, 'expense.pay', async (tx, who) => {
        await setMonths(tx, who, id, req.body);
        return expenseDetailOf(tx, who.shopId, id, who.actor);
      });
    },
  );

  const answer = (tx: Tx, who: Who, id: string) => expenseDetailOf(tx, who.shopId, id, who.actor);
  const inOne = { access: 'shop', branch: true } as const;

  app.post('/expenses/:id/pay', { config: inOne, schema: { params, body: expensePayBody, response: { 200: expensePaid } } }, async (req) => {
    const id = idParam(req.params.id);
    return keyed(req, 'expense.pay', req.body.requestKey, async (tx, who) => (await payExpense(tx, who, id, req.body), id), async (tx, who) => {
      const paid = await answer(tx, who, id);
      // Cash taken before approval went out then, not now.
      return { ...paid, belowZero: !paid.taken && (await paidBelowZero(tx, who, paid)) };
    });
  });

  app.post('/expenses/:id/refuse', { config: inOne, schema: { params, body: expenseUndoBody, response: { 200: expenseDetail } } }, async (req) => {
    const id = idParam(req.params.id);
    return keyed(req, changeRight(req), req.body.requestKey, async (tx, who) => (await refuseExpense(tx, who, id, req.body), id), answer);
  });

  app.post('/expenses/:id/cancel', { config: inOne, schema: { params, body: expenseUndoBody, response: { 200: expenseDetail } } }, async (req) => {
    const id = idParam(req.params.id);
    return keyed(req, 'expense.cancel', req.body.requestKey, async (tx, who) => (await cancelExpense(tx, who, id, req.body), id), answer);
  });

  // ─── Photos ──────────────────────────────────────────────────────────────

  // The raw body parser sits in its own scope, as the product photo's does, so other routes still take JSON alone.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.put(
      '/expenses/:id/photos/:no',
      { config: { access: 'shop', branch: true }, bodyLimit: PHOTO_BODY_LIMIT, schema: { params: photoParams } },
      async (req, reply) => {
        const required = changeRight(req);
        requirePermission(req, required);
        const p = req.params as { id: string; no: string };
        const [id, no] = [idParam(p.id), photoNo(p.no)];
        const photo = photoOf(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        await inBranch(req, required, async (tx, who) => {
          const e = await lockExpense(tx, who, id);
          checkMayChange(who, e);
          const [old] = await tx.select({ bytes: expensePhoto.bytes }).from(expensePhoto).where(onPhoto(who.shopId, id, no));
          if (old?.bytes.equals(photo.bytes)) return;
          await tx
            .insert(expensePhoto)
            .values({ shopId: who.shopId, expenseId: id, no, ...photo })
            .onConflictDoUpdate({ target: [expensePhoto.shopId, expensePhoto.expenseId, expensePhoto.no], set: photo });
          if (e.state === 'paid') await logExpense(tx, who, `${old ? 'Replaced' : 'Added'} a photo on paid expense ${e.number}.`);
        });
        return reply.code(204).send();
      },
    );
  });

  app.delete('/expenses/:id/photos/:no', { config: { access: 'shop', branch: true }, schema: { params: photoParams } }, async (req, reply) => {
    const [id, no] = [idParam(req.params.id), photoNo(req.params.no)];
    await inBranch(req, changeRight(req), async (tx, who) => {
      const e = await lockExpense(tx, who, id);
      checkMayChange(who, e);
      const gone = await tx.delete(expensePhoto).where(onPhoto(who.shopId, id, no)).returning({ no: expensePhoto.no });
      if (gone.length > 0 && e.state === 'paid') await logExpense(tx, who, `Removed a photo from paid expense ${e.number}.`);
    });
    return reply.code(204).send();
  });

  app.get('/expenses/:id/photos/:no', { config: { access: 'shop' }, schema: { params: photoParams } }, async (req, reply) => {
    const [id, no] = [idParam(req.params.id), photoNo(req.params.no)];
    const { shopId } = req.shop;
    const photo = await withShop(shopId, async (tx) => {
      await checkVisible(tx, req, id);
      const [row] = await tx.select().from(expensePhoto).where(onPhoto(shopId, id, no));
      return row;
    });
    if (!photo) throw new AppError('NOT_FOUND');
    const { v } = req.query as { v?: unknown };
    if (v === String(photo.version)) reply.header('cache-control', 'private, max-age=31536000, immutable');
    return reply.type(photo.type).send(photo.bytes);
  });

  // ─── Categories ──────────────────────────────────────────────────────────

  app.get('/expense-categories', { config: { access: 'shop' }, schema: { response: { 200: expenseCategoriesResponse } } }, async (req) => {
    reader(req, ['store.lists']);
    const { shopId } = req.shop;
    const rows = await withShop(shopId, (tx) =>
      tx.select().from(expenseCategory).where(eq(expenseCategory.shopId, shopId)).orderBy(asc(expenseCategory.sortOrder), asc(expenseCategory.name)),
    );
    return { items: rows.map((r) => ({ id: r.id, name: r.name, archived: r.archivedAt !== null })) };
  });

  app.post(
    '/expense-categories',
    { config: { access: 'shop' }, schema: { body: expenseCategoryBody, response: { 201: idResponse } } },
    async (req, reply) => {
      const { shopId } = req.shop;
      try {
        const id = await shopWrite(req, 'expense.create', async (tx) => {
          const [made] = await tx
            .insert(expenseCategory)
            .values({
              shopId,
              name: req.body.name,
              sortOrder: sql`(select coalesce(max(sort_order), 0) + 1 from expense_category where shop_id = ${shopId}::uuid)`,
            })
            .returning({ id: expenseCategory.id });
          return made!.id;
        });
        return reply.code(201).send({ id });
      } catch (error) {
        throw nameError(error);
      }
    },
  );

  app.patch('/expense-categories/:id', { config: { access: 'shop' }, schema: { params, body: expenseCategoryPatchBody } }, async (req, reply) => {
    requirePermission(req, 'store.lists');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { name, archived } = req.body;
    try {
      await shopWrite(req, 'store.lists', async (tx) => {
        const one = and(eq(expenseCategory.shopId, shopId), eq(expenseCategory.id, id));
        const [c] = await tx.select().from(expenseCategory).where(one).for('update');
        if (!c) throw new AppError('NOT_FOUND');
        const archivedAt = archived === undefined ? c.archivedAt : archived ? (c.archivedAt ?? new Date()) : null;
        await tx.update(expenseCategory).set({ name: name ?? c.name, archivedAt }).where(one);
      });
    } catch (error) {
      throw nameError(error);
    }
    return reply.code(204).send();
  });
}
