import { and, asc, count, eq, isNotNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { asset, assetCategory, category, product, stockReason, unit } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import {
  categoryBody,
  listKind,
  listsResponse,
  orderBody,
  reasonBody,
  unitBody,
  type ListKind,
} from '../shared/product-schemas.ts';
import { idResponse } from '../shared/schemas.ts';
import { plainIssue } from '../plain-issue.ts';

type Input = { name: string; allowsDecimals?: boolean; isLoss?: boolean; isUse?: boolean };
type Entry = Input & { id: string; sortOrder: number };

const kindParams = z.object({ kind: listKind });
const entryParams = z.object({ kind: listKind, id: z.string() });
const BODY = { categories: categoryBody, units: unitBody, reasons: reasonBody, 'asset-categories': categoryBody } as const;
const WORD: Record<ListKind, string> = { categories: 'category', units: 'unit', reasons: 'reason', 'asset-categories': 'asset category' };
const TABLE = { categories: category, units: unit, reasons: stockReason, 'asset-categories': assetCategory } as const;

// A malformed id cannot name an entry, so it gets the same NOT_FOUND as an unknown one.
function entryId(raw: string): string {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new AppError('NOT_FOUND');
  return parsed.data.toLowerCase();
}

// Same text as every other route: a dotted field name, then the plain message. A missing body has no field.
function inputOf(kind: ListKind, raw: unknown): Input {
  const parsed = BODY[kind].safeParse(raw);
  if (!parsed.success) {
    const text = parsed.error.issues.map((issue) => {
      const field = issue.path.join('.');
      const message = plainIssue(issue.code, issue.message);
      return field ? `${field}: ${message}` : message;
    });
    throw new AppError('VALIDATION', text.join(' '));
  }
  return parsed.data as Input;
}

// A name taken by another entry, whether the route saw it or the unique index refused it when two writes raced.
function nameError(error: unknown): unknown {
  return uniqueViolation(error) === undefined ? error : new AppError('LIST_NAME_TAKEN');
}

function inUse(count: number, kind: ListKind): AppError {
  const [what, word] = kind === 'asset-categories' ? ['asset', 'category'] : ['product', WORD[kind]];
  return count === 1
    ? new AppError('IN_USE', `1 ${what} uses this ${word}. Change it first, then try again.`)
    : new AppError('IN_USE', `${count} ${what}s use this ${word}. Change those ${what}s first, then try again.`);
}

// Products that use the entry: a category by its category; a unit as its unit or its piece unit. Archived products hold neither.
async function usesOf(tx: Tx, kind: ListKind, id: string): Promise<number> {
  if (kind === 'reasons') return 0;
  if (kind === 'asset-categories') {
    const [row] = await tx.select({ n: count() }).from(asset).where(eq(asset.categoryId, id));
    return row.n;
  }
  const [row] = await tx
    .select({ n: count() })
    .from(product)
    .where(kind === 'categories' ? eq(product.categoryId, id) : or(eq(product.unitId, id), eq(product.pieceUnitId, id)));
  return row.n;
}

// Reads the entries of one kind in list order and locks them, by id, so changes to them wait for each other.
async function lockEntries(tx: Tx, kind: ListKind, id?: string): Promise<Entry[]> {
  const where = id === undefined ? undefined : eq(TABLE[kind].id, id);
  if (kind === 'categories') {
    return tx.select({ id: category.id, name: category.name, sortOrder: category.sortOrder }).from(category).where(where).orderBy(asc(category.id)).for('update');
  }
  if (kind === 'asset-categories') {
    return tx.select({ id: assetCategory.id, name: assetCategory.name, sortOrder: assetCategory.sortOrder }).from(assetCategory).where(where).orderBy(asc(assetCategory.id)).for('update');
  }
  if (kind === 'units') {
    return tx
      .select({ id: unit.id, name: unit.name, sortOrder: unit.sortOrder, allowsDecimals: unit.allowsDecimals })
      .from(unit)
      .where(where)
      .orderBy(asc(unit.id))
      .for('update');
  }
  return tx
    .select({ id: stockReason.id, name: stockReason.name, sortOrder: stockReason.sortOrder, isLoss: stockReason.isLoss, isUse: stockReason.isUse })
    .from(stockReason)
    .where(where)
    .orderBy(asc(stockReason.id))
    .for('update');
}

// The next position is taken inside the insert: list writes are serialised by the shop row lock, so two cannot both take the same one.
async function insertEntry(tx: Tx, shopId: string, kind: ListKind, input: Input): Promise<string> {
  const sortOrder = sql<number>`(select coalesce(max(sort_order), 0) + 1 from ${TABLE[kind]})`;
  if (kind === 'categories') {
    const [row] = await tx.insert(category).values({ shopId, name: input.name, sortOrder }).returning({ id: category.id });
    return row.id;
  }
  if (kind === 'asset-categories') {
    const [row] = await tx.insert(assetCategory).values({ shopId, name: input.name, sortOrder }).returning({ id: assetCategory.id });
    return row.id;
  }
  if (kind === 'units') {
    const [row] = await tx
      .insert(unit)
      .values({ shopId, name: input.name, allowsDecimals: input.allowsDecimals ?? false, sortOrder })
      .returning({ id: unit.id });
    return row.id;
  }
  const [row] = await tx
    .insert(stockReason)
    .values({ shopId, name: input.name, isLoss: input.isLoss ?? false, isUse: input.isUse ?? false, sortOrder })
    .returning({ id: stockReason.id });
  return row.id;
}

async function updateEntry(tx: Tx, kind: ListKind, id: string, input: Input): Promise<void> {
  if (kind === 'categories') await tx.update(category).set({ name: input.name }).where(eq(category.id, id));
  else if (kind === 'asset-categories') await tx.update(assetCategory).set({ name: input.name }).where(eq(assetCategory.id, id));
  else if (kind === 'units') await tx.update(unit).set({ name: input.name, allowsDecimals: input.allowsDecimals }).where(eq(unit.id, id));
  else await tx.update(stockReason).set({ name: input.name, isLoss: input.isLoss, isUse: input.isUse }).where(eq(stockReason.id, id));
}

// List order: sort order, then id, as GET /lists reads it.
const byPosition = (a: Entry, b: Entry) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function listRoutes(app: App): void {
  app.get('/lists', { config: { access: 'shop' }, schema: { response: { 200: listsResponse } } }, async (req) => {
    const { shopId } = req.shop;
    return withShop(shopId, async (tx) => {
      const categories = await tx.select({ id: category.id, name: category.name }).from(category).orderBy(asc(category.sortOrder), asc(category.id));
      const units = await tx
        .select({ id: unit.id, name: unit.name, allowsDecimals: unit.allowsDecimals, productCount: count(product.id) })
        .from(unit)
        .leftJoin(product, or(eq(product.unitId, unit.id), eq(product.pieceUnitId, unit.id)))
        .groupBy(unit.id, unit.name, unit.allowsDecimals, unit.sortOrder)
        .orderBy(asc(unit.sortOrder), asc(unit.id));
      const reasons = await tx
        .select({ id: stockReason.id, name: stockReason.name, isLoss: stockReason.isLoss, isUse: stockReason.isUse })
        .from(stockReason)
        .orderBy(asc(stockReason.sortOrder), asc(stockReason.id));
      const used = await tx
        .select({ id: product.categoryId, n: count() })
        .from(product)
        .where(isNotNull(product.categoryId))
        .groupBy(product.categoryId);
      const counts = new Map(used.map((r) => [r.id, r.n]));
      const assetCategories = await tx
        .select({ id: assetCategory.id, name: assetCategory.name, assetCount: count(asset.id) })
        .from(assetCategory)
        .leftJoin(asset, eq(asset.categoryId, assetCategory.id))
        .groupBy(assetCategory.id, assetCategory.name, assetCategory.sortOrder)
        .orderBy(asc(assetCategory.sortOrder), asc(assetCategory.id));
      return {
        assetCategories,
        categories: categories.map((c) => ({ ...c, productCount: counts.get(c.id) ?? 0 })),
        units,
        reasons,
      };
    });
  });

  app.post(
    '/lists/:kind',
    { config: { access: 'shop' }, schema: { params: kindParams, response: { 201: idResponse } } },
    async (req, reply) => {
      requirePermission(req, 'store.lists');
      const { kind } = req.params;
      const input = inputOf(kind, req.body);
      const { shopId, user } = req.shop;
      const id = await adminWrite(req, 'store.lists', async (tx) => {
        try {
          const id = await insertEntry(tx, shopId, kind, input);
          await logActivity(tx, { shopId, actor: user.id, type: 'list', notes: `Added ${WORD[kind]} ${input.name}.` });
          return id;
        } catch (error) {
          throw nameError(error);
        }
      });
      return reply.code(201).send({ id });
    },
  );

  app.patch(
    '/lists/:kind/:id',
    { config: { access: 'shop' }, schema: { params: entryParams } },
    async (req, reply) => {
      requirePermission(req, 'store.lists');
      const { kind } = req.params;
      const id = entryId(req.params.id);
      const input = inputOf(kind, req.body);
      const { shopId, user } = req.shop;
      await adminWrite(req, 'store.lists', async (tx) => {
        const [current] = await lockEntries(tx, kind, id);
        if (!current) throw new AppError('NOT_FOUND');
        const notes: string[] = [];
        if (current.name !== input.name) notes.push(`Renamed ${WORD[kind]} ${current.name} to ${input.name}.`);
        if (kind === 'units' && current.allowsDecimals !== input.allowsDecimals) {
          const uses = await usesOf(tx, kind, id);
          if (uses > 0) throw inUse(uses, kind);
          notes.push(`Changed unit ${input.name}: ${input.allowsDecimals ? 'decimals allowed' : 'whole numbers only'}.`);
        }
        if (kind === 'reasons') {
          // Left out: as stored, but a loss is no use.
          input.isUse ??= input.isLoss ? false : current.isUse;
          if (current.isLoss !== input.isLoss || current.isUse !== input.isUse) {
            notes.push(`Changed reason ${input.name}: ${input.isLoss ? 'a loss' : input.isUse ? 'used in the shop' : 'not counted'}.`);
          }
        }
        if (notes.length === 0) return;
        try {
          await updateEntry(tx, kind, id, input);
        } catch (error) {
          throw nameError(error);
        }
        await logActivity(tx, { shopId, actor: user.id, type: 'list', notes: notes.join(' ') });
      });
      return reply.code(204).send();
    },
  );

  app.put(
    '/lists/:kind/order',
    { config: { access: 'shop' }, schema: { params: kindParams, body: orderBody } },
    async (req, reply) => {
      requirePermission(req, 'store.lists');
      const { kind } = req.params;
      const { ids } = req.body;
      const { shopId, user } = req.shop;
      await adminWrite(req, 'store.lists', async (tx) => {
        const entries = await lockEntries(tx, kind);
        const known = new Set(entries.map((e) => e.id));
        if (ids.some((id) => !known.has(id))) throw new AppError('NOT_FOUND');
        if (ids.length !== entries.length) throw new AppError('VALIDATION', `The order must list every ${WORD[kind]} once.`);
        const current = [...entries].sort(byPosition).map((e) => e.id);
        if (ids.every((id, i) => id === current[i])) return;
        for (const [i, id] of ids.entries()) {
          await tx.update(TABLE[kind]).set({ sortOrder: i + 1 }).where(eq(TABLE[kind].id, id));
        }
        await logActivity(tx, { shopId, actor: user.id, type: 'list', notes: `Changed the order of the ${kind.replace('-', ' ')}.` });
      });
      return reply.code(204).send();
    },
  );

  app.delete('/lists/:kind/:id', { config: { access: 'shop' }, schema: { params: entryParams } }, async (req, reply) => {
    requirePermission(req, 'store.lists');
    const { kind } = req.params;
    const id = entryId(req.params.id);
    const { shopId, user } = req.shop;
    await adminWrite(req, 'store.lists', async (tx) => {
      // Units are locked all together, so two deletes cannot both see another unit and leave none.
      const entries = kind === 'units' ? await lockEntries(tx, kind) : await lockEntries(tx, kind, id);
      const current = entries.find((e) => e.id === id);
      if (!current) throw new AppError('NOT_FOUND');
      if (kind === 'units' && entries.length === 1) {
        throw new AppError('VALIDATION', 'Keep at least one unit. Add another before you delete this one.');
      }
      const uses = await usesOf(tx, kind, id);
      if (uses > 0) throw inUse(uses, kind);
      await tx.delete(TABLE[kind]).where(and(eq(TABLE[kind].shopId, shopId), eq(TABLE[kind].id, id)));
      await logActivity(tx, { shopId, actor: user.id, type: 'list', notes: `Removed ${WORD[kind]} ${current.name}.` });
    });
    return reply.code(204).send();
  });
}
