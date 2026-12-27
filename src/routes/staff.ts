import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { ROW_LOCK, createLogin, deleteLogin, endSessions, hashPassword, setPassword, shopLoginEmail } from '../auth/credentials.ts';
import { requireOwner, requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { appUser, branch, userBranch } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { isPermissionKey, permissionLabel, type PermissionKey } from '../shared/permissions.ts';
import { assignDenial, canSeeStaff, editDenial, type Actor, type Target } from '../shared/staff-rules.ts';
import {
  archiveBody,
  idResponse,
  staffCreateBody,
  staffListResponse,
  staffPatchBody,
  staffRow,
  type StaffRow,
} from '../shared/schemas.ts';

type PersonRow = typeof appUser.$inferSelect;
type Assignment = { userId: string; branchId: string; branchName: string; archived: boolean };

const params = z.object({ id: z.string() });
// The user ID is unique per shop, archived people included. The login email is unique too, and clashes the same way.
const USER_ID_CONSTRAINTS = ['app_user_shop_id_user_id_key', 'auth_user_email_unique'];

// A malformed id cannot name anyone, so it gets the same NOT_FOUND as an unknown one.
function personIdParam(raw: string): string {
  if (!z.uuid().safeParse(raw).success) throw new AppError('NOT_FOUND');
  return raw;
}

// Found under this shop's row-level security, so another shop's id and an unknown one are both NOT_FOUND.
async function lockPerson(tx: Tx, id: string): Promise<PersonRow> {
  const [row] = await tx.select().from(appUser).where(eq(appUser.id, id)).for(ROW_LOCK);
  if (!row) throw new AppError('NOT_FOUND');
  return row;
}

// Assignments for one person, or for every person when no id is given. One query either way, in the same order
// branchesFor uses, so branchIds and log text do not change between reads.
export async function assignmentsFor(tx: Tx, userId?: string): Promise<Assignment[]> {
  const rows = await tx
    .select({ userId: userBranch.userId, branchId: branch.id, branchName: branch.name, archivedAt: branch.archivedAt })
    .from(userBranch)
    .innerJoin(branch, eq(branch.id, userBranch.branchId))
    .where(userId === undefined ? undefined : eq(userBranch.userId, userId))
    .orderBy(asc(branch.createdAt), asc(branch.id));
  return rows.map(({ archivedAt, ...rest }) => ({ ...rest, archived: archivedAt !== null }));
}

export function targetOf(person: PersonRow, assigned: Assignment[]): Target {
  return {
    id: person.id,
    role: person.role as Target['role'],
    permissions: person.perms.filter(isPermissionKey),
    branchIds: assigned.filter((a) => !a.archived).map((a) => a.branchId),
    archivedBranchIds: assigned.filter((a) => a.archived).map((a) => a.branchId),
  };
}

function rowOf(actor: Actor, person: PersonRow, assigned: Assignment[]): StaffRow {
  const target = targetOf(person, assigned);
  return {
    id: person.id,
    userId: person.userId,
    name: person.name,
    role: target.role,
    permissions: target.permissions,
    branchIds: target.branchIds,
    archivedAt: person.archivedAt?.toISOString() ?? null,
    canEdit: editDenial(actor, target) === null,
  };
}

async function viewOf(tx: Tx, actor: Actor, id: string): Promise<StaffRow> {
  const [person] = await tx.select().from(appUser).where(eq(appUser.id, id)).limit(1);
  if (!person) throw new AppError('NOT_FOUND');
  return rowOf(actor, person, await assignmentsFor(tx, id));
}

// Each id must be an active branch of this shop. The foreign keys stop a cross-shop id too, but they are not the check.
async function requireActiveBranches(tx: Tx, ids: string[]): Promise<{ id: string; name: string }[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: branch.id, name: branch.name })
    .from(branch)
    .where(and(inArray(branch.id, ids), isNull(branch.archivedAt)));
  if (rows.length !== ids.length) throw new AppError('BRANCH_NOT_ALLOWED');
  return rows;
}

function userIdTakenOr(error: unknown): unknown {
  const violated = uniqueViolation(error);
  return violated !== undefined && USER_ID_CONSTRAINTS.includes(violated) ? new AppError('USER_ID_TAKEN') : error;
}

// Labels, never keys: the log is read by shop staff. Added first, then removed, as the Business Tracker app logs it.
function permDiff(before: PermissionKey[], after: PermissionKey[]): string[] {
  return [
    ...after.filter((k) => !before.includes(k)).map((k) => `+${permissionLabel(k)}`),
    ...before.filter((k) => !after.includes(k)).map((k) => `\u2212${permissionLabel(k)}`),
  ];
}

// Equal as sets: the same items, each once, in any order.
function sameItems(a: string[], b: string[]): boolean {
  const seen = new Set(b);
  return a.length === b.length && a.every((item) => seen.has(item));
}

function note(subject: string, parts: string[]): string {
  return parts.length > 0 ? `${subject}: ${parts.join(', ')}.` : `${subject}.`;
}

export function staffRoutes(app: App): void {
  // ponytail: two queries for the whole shop, filtered in memory. Paginate when a shop has many people.
  app.get('/staff', { config: { access: 'shop' }, schema: { response: { 200: staffListResponse } } }, async (req) => {
    requirePermission(req, 'staff.manage');
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const people = await tx.select().from(appUser).orderBy(asc(appUser.createdAt), asc(appUser.id));
      const byPerson = new Map<string, Assignment[]>();
      for (const a of await assignmentsFor(tx)) byPerson.set(a.userId, [...(byPerson.get(a.userId) ?? []), a]);
      return people
        .map((person) => ({ person, assigned: byPerson.get(person.id) ?? [] }))
        .filter(({ person, assigned }) => canSeeStaff(user, targetOf(person, assigned)))
        .map(({ person, assigned }) => rowOf(user, person, assigned));
    });
  });

  app.post(
    '/staff',
    { config: { access: 'shop' }, schema: { body: staffCreateBody, response: { 201: idResponse } } },
    async (req, reply) => {
      requirePermission(req, 'staff.manage');
      const { shopId, user } = req.shop;
      const b = req.body;
      const hash = await hashPassword(b.password, shopId);
      try {
        const id = await adminWrite(req, 'staff.manage', async (tx, actor) => {
          const refused = assignDenial(actor, { permissions: b.permissions, branchIds: b.branchIds });
          if (refused) throw new AppError(refused);
          await requireActiveBranches(tx, b.branchIds);

          const authUserId = await createLogin(tx, {
            email: shopLoginEmail(shopId, b.userId),
            name: b.name,
            password: hash,
          });
          const [{ id: created }] = await tx
            .insert(appUser)
            .values({
              shopId,
              authUserId,
              userId: b.userId,
              name: b.name,
              role: 'Staff',
              perms: b.permissions,
              mustChangePassword: true,
            })
            .returning({ id: appUser.id });
          if (b.branchIds.length > 0) {
            await tx.insert(userBranch).values(b.branchIds.map((branchId) => ({ shopId, userId: created, branchId })));
          }
          await logActivity(tx, {
            shopId,
            actor: user.id,
            type: 'staff',
            notes: note(`Added ${b.name} (${b.userId})`, permDiff([], b.permissions)),
          });
          return created;
        });
        return reply.code(201).send({ id });
      } catch (error) {
        throw userIdTakenOr(error);
      }
    },
  );

  app.patch(
    '/staff/:id',
    { config: { access: 'shop' }, schema: { params, body: staffPatchBody, response: { 200: staffRow } } },
    async (req) => {
      requirePermission(req, 'staff.manage');
      const { shopId, user } = req.shop;
      const id = personIdParam(req.params.id);
      const body = req.body;
      const hash = body.password === undefined ? undefined : await hashPassword(body.password, shopId);
      return adminWrite(req, 'staff.manage', async (tx, actor) => {
        const person = await lockPerson(tx, id);
        const assigned = await assignmentsFor(tx, id);
        const current = targetOf(person, assigned);

        const denied = editDenial(actor, current);
        if (denied) throw new AppError(denied);
        // The form's lists were read earlier. If the person changed since, the save is refused whole, so nothing it did not see is overwritten.
        if (
          (body.expectedPermissions !== undefined && !sameItems(body.expectedPermissions, current.permissions)) ||
          (body.expectedBranchIds !== undefined && !sameItems(body.expectedBranchIds, current.branchIds))
        ) {
          throw new AppError('STAFF_CHANGED');
        }
        // Checked on the merged result, so a PATCH that sends only one of the two fields is still checked in full.
        const next = {
          permissions: body.permissions ?? current.permissions,
          branchIds: body.branchIds ?? current.branchIds,
        };
        const refused = assignDenial(actor, next);
        if (refused) throw new AppError(refused);
        const activeNext = await requireActiveBranches(tx, next.branchIds);

        const name = body.name ?? person.name;
        const names = new Map<string, string>([
          ...assigned.map((a): [string, string] => [a.branchId, a.branchName]),
          ...activeNext.map((b): [string, string] => [b.id, b.name]),
        ]);
        const nextSet = new Set(next.branchIds);
        const currentSet = new Set(current.branchIds);
        const addedBranches = next.branchIds.filter((b) => !currentSet.has(b));
        const removedBranches = current.branchIds.filter((b) => !nextSet.has(b));

        const perms = permDiff(current.permissions, next.permissions);
        const parts = [
          ...(name !== person.name ? [`name ${person.name} -> ${name}`] : []),
          ...perms,
          ...addedBranches.map((b) => `+${names.get(b)}`),
          ...removedBranches.map((b) => `\u2212${names.get(b)}`),
        ];

        if (name !== person.name || perms.length > 0) {
          await tx.update(appUser).set({ name, perms: next.permissions }).where(eq(appUser.id, id));
        }
        if (removedBranches.length > 0) {
          await tx
            .delete(userBranch)
            .where(and(eq(userBranch.userId, id), inArray(userBranch.branchId, removedBranches)));
        }
        if (addedBranches.length > 0) {
          await tx.insert(userBranch).values(addedBranches.map((branchId) => ({ shopId, userId: id, branchId })));
        }
        if (parts.length > 0) {
          await logActivity(tx, { shopId, actor: user.id, type: 'staff', notes: note(`Updated ${person.name}`, parts) });
        }

        if (hash !== undefined) {
          // Ends every session the person has, and makes them choose a new password at their next login.
          await setPassword(tx, person.authUserId, hash);
          await tx.update(appUser).set({ mustChangePassword: true }).where(eq(appUser.id, id));
          await logActivity(tx, { shopId, actor: user.id, type: 'password', notes: `Reset the password for ${name}.` });
        }
        return viewOf(tx, actor, id);
      });
    },
  );

  app.post(
    '/staff/:id/archive',
    { config: { access: 'shop' }, schema: { params, body: archiveBody, response: { 200: staffRow } } },
    async (req) => {
      requireOwner(req);
      const { shopId, user } = req.shop;
      const id = personIdParam(req.params.id);
      const { archived } = req.body;
      return adminWrite(req, 'Owner', async (tx, actor) => {
        const person = await lockPerson(tx, id);
        if (person.role === 'Owner') throw new AppError('OWNER_PROTECTED');
        // Already in the requested state: nothing changes, no session ends, nothing is logged.
        if (archived !== (person.archivedAt !== null)) {
          await tx
            .update(appUser)
            .set(archived ? { archivedAt: new Date(), archivedBy: user.id } : { archivedAt: null, archivedBy: null })
            .where(eq(appUser.id, id));
          await endSessions(tx, person.authUserId);
          await logActivity(tx, {
            shopId,
            actor: user.id,
            type: 'staff',
            notes: `${archived ? 'Archived' : 'Restored'} ${person.name}.`,
          });
        }
        return viewOf(tx, actor, id);
      });
    },
  );

  app.delete('/staff/:id', { config: { access: 'shop' }, schema: { params } }, async (req, reply) => {
    requireOwner(req);
    const { shopId, user } = req.shop;
    const id = personIdParam(req.params.id);
    await adminWrite(req, 'Owner', async (tx) => {
      const person = await lockPerson(tx, id);
      if (person.role === 'Owner') throw new AppError('OWNER_PROTECTED');
      if (person.archivedAt === null) throw new AppError('ARCHIVE_FIRST');
      // The log names the Owner as actor, so it survives. The person's older entries keep their text, with no actor.
      await logActivity(tx, { shopId, actor: user.id, type: 'staff', notes: `Deleted ${person.name} (${person.userId}).` });
      // The app user goes first: it points at the login row, so the login can only be removed after it.
      await tx.delete(appUser).where(eq(appUser.id, id));
      await deleteLogin(tx, person.authUserId);
    });
    return reply.code(204).send();
  });
}
