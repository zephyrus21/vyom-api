import { and, asc, count, eq, gte, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { ROW_LOCK } from '../auth/credentials.ts';
import { requireOwner, requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { appUser, bill, billCounter, branch, cashCount, cashLine, expense, moneyAccount, shop } from '../db/schema.ts';
import { formatSignedMoney } from '../shared/decimal.ts';
import { paise } from '../customers.ts';
import { AppError } from '../shared/errors.ts';
import {
  archiveBody,
  branchCreateBody,
  branchPatchBody,
  branchRow,
  branchStatusBody,
  branchesResponse,
  GST_STATE_MESSAGE,
  gstStateMismatch,
  idResponse,
  type BranchRow,
} from '../shared/schemas.ts';
import { financialYearStart, todayIn } from '../shared/stock-rules.ts';

const params = z.object({ id: z.string() });
const NO_GSTIN_MESSAGE = 'Add the GSTIN before you choose the GST scheme.';
const CODE_CONSTRAINT = 'branch_shop_id_code_key';
const LABELS = { name: 'name', code: 'code', address: 'address', phone: 'phone', gstin: 'GSTIN', gstStateCode: 'GST state code', gstScheme: 'GST scheme', upiAccountId: 'UPI account', cardAccountId: 'card account' } as const;
type Field = keyof typeof LABELS;
// Staff with store.settings may change only these on a branch they are assigned to.
const STAFF_FIELDS: ReadonlySet<string> = new Set(['name', 'address', 'phone', 'upiAccountId', 'cardAccountId']);

// A malformed id is refused before PostgreSQL sees it, so the cast cannot fail with a database error.
function branchIdParam(raw: string): string {
  if (!z.uuid().safeParse(raw).success) throw new AppError('NOT_FOUND');
  return raw;
}

// Shop first (adminWrite), then branch, so writes to one shop run one at a time.
// ponytail: one lock per shop, not per branch. Per-branch locks if writes to different branches start to queue.
async function lockBranch(tx: Tx, id: string) {
  const [row] = await tx.select().from(branch).where(eq(branch.id, id)).for(ROW_LOCK);
  return row;
}

// One query for every branch, with the name of whoever last changed its status. Used by the list and by each write's reply.
function branchRows(tx: Tx, where?: SQL) {
  return tx
    .select({
      id: branch.id,
      name: branch.name,
      code: branch.code,
      address: branch.address,
      phone: branch.phone,
      gstin: branch.gstin,
      gstStateCode: branch.gstStateCode,
      gstScheme: branch.gstScheme,
      isOpen: branch.isOpen,
      statusChangedAt: branch.statusChangedAt,
      statusChangedByName: appUser.name,
      archivedAt: branch.archivedAt,
    })
    .from(branch)
    .leftJoin(appUser, eq(appUser.id, branch.statusChangedBy))
    .where(where)
    .orderBy(asc(branch.createdAt), asc(branch.id));
}

type Joined = Awaited<ReturnType<typeof branchRows>>[number];

// Text columns may hold null (a branch made without them), and the API returns those as empty text.
function toRow(r: Joined): BranchRow {
  return {
    id: r.id,
    name: r.name,
    code: r.code,
    address: r.address ?? '',
    phone: r.phone ?? '',
    gstin: r.gstin ?? '',
    gstStateCode: r.gstStateCode ?? '',
    gstScheme: r.gstScheme as BranchRow['gstScheme'],
    isOpen: r.isOpen,
    statusChangedAt: r.statusChangedAt?.toISOString() ?? null,
    statusChangedByName: r.statusChangedByName ?? '',
    archivedAt: r.archivedAt?.toISOString() ?? null,
  };
}

async function branchView(tx: Tx, id: string): Promise<BranchRow> {
  const [row] = await branchRows(tx, eq(branch.id, id));
  return toRow(row);
}

// Bill and receipt numbers carry the code, so it stays once the branch has given one in this financial year. A
// counter's `year` is the calendar year in which the financial year starts: 2026 for 2026-27.
async function checkCodeFree(tx: Tx, shopId: string, branchId: string): Promise<void> {
  // FOR UPDATE, which the change of a code takes anyway, taken before looking: a bill being saved holds a key share on the
  // branch until it commits, so it is waited for and then seen.
  await tx.select({ id: branch.id }).from(branch).where(eq(branch.id, branchId)).for('update');
  const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
  const start = financialYearStart(todayIn(s!.timezone));
  const year = Number(start.slice(0, 4));
  const [billed] = await tx
    .select({ id: bill.id })
    .from(bill)
    .where(and(eq(bill.shopId, shopId), eq(bill.branchId, branchId), gte(bill.billDate, start)))
    .limit(1);
  // Udhaar receipts take a number without making a bill.
  const [numbered] = await tx
    .select({ series: billCounter.series })
    .from(billCounter)
    .where(and(eq(billCounter.shopId, shopId), eq(billCounter.branchId, branchId), eq(billCounter.year, year)))
    .limit(1);
  if (billed || numbered) throw new AppError('BRANCH_CODE_LOCKED');
}

// A branch is archived only with an empty drawer. A drawer never counted has no balance yet, so it does not stop it.
async function checkDrawerDone(tx: Tx, shopId: string, branchId: string): Promise<void> {
  // FOR UPDATE, before looking: whoever writes a cash line holds a key share on the branch (lockDrawers) until commit.
  await tx.select({ id: branch.id }).from(branch).where(eq(branch.id, branchId)).for('update');
  const [waiting] = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(and(eq(expense.shopId, shopId), eq(expense.branchId, branchId), eq(expense.state, 'waiting')))
    .limit(1);
  if (waiting) throw new AppError('VALIDATION', 'Expenses are waiting for approval in this branch. Approve or refuse them, then archive it.');
  const [counted] = await tx.select({ no: cashCount.no }).from(cashCount).where(and(eq(cashCount.shopId, shopId), eq(cashCount.branchId, branchId))).limit(1);
  if (!counted) return;
  const [drawer] = await tx
    .select({ sum: sql<string>`coalesce(sum(${cashLine.amount}), 0)::text` })
    .from(cashLine)
    .where(and(eq(cashLine.shopId, shopId), eq(cashLine.branchId, branchId), isNull(cashLine.accountId)));
  const amount = paise(drawer!.sum);
  if (amount !== 0n) throw new AppError('DRAWER_NOT_EMPTY', undefined, { amount: formatSignedMoney(amount) });
}

// A branch's UPI and card money can only be sent to an account that is in use.
async function checkAccountLive(tx: Tx, shopId: string, id: string): Promise<void> {
  const [a] = await tx.select({ archivedAt: moneyAccount.archivedAt }).from(moneyAccount).where(and(eq(moneyAccount.shopId, shopId), eq(moneyAccount.id, id)));
  if (!a) throw new AppError('NOT_FOUND');
  if (a.archivedAt !== null) throw new AppError('VALIDATION', 'That account was put away. Choose another one.');
}

// The code is unique per shop, and an archived branch still holds its code. Any other error passes through.
function codeTakenOr(error: unknown): unknown {
  return uniqueViolation(error) === CODE_CONSTRAINT ? new AppError('BRANCH_CODE_TAKEN') : error;
}

export function branchRoutes(app: App): void {
  app.get('/branches', { config: { access: 'shop' }, schema: { response: { 200: branchesResponse } } }, async (req) => {
    const { shopId, user } = req.shop;
    if (user.role !== 'Owner' && user.branchIds.length === 0) return [];
    const rows = await withShop(shopId, (tx) =>
      branchRows(tx, user.role === 'Owner' ? undefined : inArray(branch.id, user.branchIds)),
    );
    return rows.map(toRow);
  });

  app.post(
    '/branches',
    { config: { access: 'shop' }, schema: { body: branchCreateBody, response: { 201: idResponse } } },
    async (req, reply) => {
      requireOwner(req);
      const { shopId, user } = req.shop;
      const b = req.body;
      if (b.gstScheme === 'composition' && b.gstin === '') throw new AppError('VALIDATION', NO_GSTIN_MESSAGE);
      try {
        const id = await adminWrite(req, 'Owner', async (tx) => {
          const [{ id: created }] = await tx
            .insert(branch)
            .values({ shopId, name: b.name, code: b.code, address: b.address, phone: b.phone, gstin: b.gstin, gstStateCode: b.gstStateCode, gstScheme: b.gstScheme })
            .returning({ id: branch.id });
          await logActivity(tx, { shopId, branchId: created, actor: user.id, type: 'branch', notes: `Added the branch ${b.name} (${b.code}).` });
          return created;
        });
        return reply.code(201).send({ id });
      } catch (error) {
        throw codeTakenOr(error);
      }
    },
  );

  app.patch(
    '/branches/:id',
    { config: { access: 'shop' }, schema: { params, body: branchPatchBody, response: { 200: branchRow } } },
    async (req) => {
      requirePermission(req, 'store.settings');
      const { shopId, user } = req.shop;
      const id = branchIdParam(req.params.id);
      const body = req.body;
      try {
        return await adminWrite(req, 'store.settings', async (tx, actor) => {
          const current = await lockBranch(tx, id);
          // Staff see only active branches they are assigned to. The Owner may edit archived ones.
          if (!current || (actor.role !== 'Owner' && (!actor.branchIds.includes(id) || current.archivedAt !== null))) {
            throw new AppError('NOT_FOUND');
          }
          if (actor.role !== 'Owner' && Object.keys(body).some((key) => !STAFF_FIELDS.has(key))) {
            throw new AppError('FORBIDDEN');
          }

          const stored = {
            name: current.name,
            code: current.code,
            address: current.address ?? '',
            phone: current.phone ?? '',
            gstin: current.gstin ?? '',
            gstStateCode: current.gstStateCode ?? '',
            gstScheme: current.gstScheme,
            upiAccountId: current.upiAccountId,
            cardAccountId: current.cardAccountId,
          };
          // The GST rule applies to the merged row, because a request may change only one of the two fields.
          const next = { ...stored, ...body };
          if (gstStateMismatch(next.gstin, next.gstStateCode)) throw new AppError('VALIDATION', GST_STATE_MESSAGE);
          // A scheme kept from earlier stays when the GSTIN is removed; only a change needs one.
          if (next.gstScheme !== stored.gstScheme && next.gstin === '') throw new AppError('VALIDATION', NO_GSTIN_MESSAGE);
          if (next.code !== stored.code) await checkCodeFree(tx, shopId, id);
          for (const key of ['upiAccountId', 'cardAccountId'] as const) if (next[key] !== stored[key]) await checkAccountLive(tx, shopId, next[key]);

          const fields = (Object.keys(LABELS) as Field[]).filter((f) => next[f] !== stored[f]);
          if (fields.length > 0) {
            await tx.update(branch).set(next).where(eq(branch.id, id));
            const labels = fields.map((f) => LABELS[f]).join(', ');
            await logActivity(tx, { shopId, branchId: id, actor: user.id, type: 'branch', notes: `Changed the ${labels}.` });
          }
          return branchView(tx, id);
        });
      } catch (error) {
        throw codeTakenOr(error);
      }
    },
  );

  app.post(
    '/branches/:id/archive',
    { config: { access: 'shop' }, schema: { params, body: archiveBody, response: { 200: branchRow } } },
    async (req) => {
      requireOwner(req);
      const { shopId, user } = req.shop;
      const id = branchIdParam(req.params.id);
      const { archived } = req.body;
      return adminWrite(req, 'Owner', async (tx) => {
        const current = await lockBranch(tx, id);
        if (!current) throw new AppError('NOT_FOUND');
        // Already in the requested state: nothing changes, nothing is logged, and it is never LAST_BRANCH.
        if (archived === (current.archivedAt !== null)) return branchView(tx, id);
        if (archived) {
          // Counted after the shop lock, so a concurrent archive of another branch has already committed.
          const [{ active }] = await tx
            .select({ active: count() })
            .from(branch)
            .where(and(eq(branch.shopId, shopId), isNull(branch.archivedAt)));
          if (active <= 1) throw new AppError('LAST_BRANCH');
          await checkDrawerDone(tx, shopId, id);
        }
        await tx.update(branch).set({ archivedAt: archived ? new Date() : null }).where(eq(branch.id, id));
        await logActivity(tx, {
          shopId,
          branchId: id,
          actor: user.id,
          type: 'branch',
          notes: `${archived ? 'Archived' : 'Restored'} the branch ${current.name}.`,
        });
        return branchView(tx, id);
      });
    },
  );

  app.post(
    '/branch/status',
    { config: { access: 'shop', branch: true }, schema: { body: branchStatusBody, response: { 200: branchRow } } },
    async (req) => {
      requirePermission(req, 'store.status');
      const { shopId, user } = req.shop;
      const id = req.branchId;
      const { isOpen } = req.body;
      // Not branchWrite: it must work on a closed branch, so it does not refuse closed branches.
      return adminWrite(req, 'store.status', async (tx, actor) => {
        const current = await lockBranch(tx, id);
        // Checked after the lock: the header's branch may have been archived, or taken away, since the guard read it.
        if (!current || current.archivedAt !== null || !actor.branchIds.includes(id)) throw new AppError('BRANCH_NOT_ALLOWED');
        if (current.isOpen !== isOpen) {
          await tx.update(branch).set({ isOpen, statusChangedAt: new Date(), statusChangedBy: user.id }).where(eq(branch.id, id));
          await logActivity(tx, {
            shopId,
            branchId: id,
            actor: user.id,
            type: 'branch',
            notes: isOpen ? 'Opened the branch.' : 'Closed the branch.',
          });
        }
        return branchView(tx, id);
      });
    },
  );
}
