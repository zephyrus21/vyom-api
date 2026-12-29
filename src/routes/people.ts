import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { heldBy, reach } from '../assets.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { shopWrite } from '../auth/shop-write.ts';
import { shopToday } from '../cashbook.ts';
import { paise } from '../customers.ts';
import { withShop, type Tx } from '../db/client.ts';
import { foreignKeyViolation, uniqueViolation } from '../db/constraints.ts';
import { appUser, branch, payRate, payslip, person, personEntry, personStint } from '../db/schema.ts';
import { addPersonEntry, factsOf, figuresOf, inReach, lockPerson, mayTouchPay, type Person } from '../people.ts';
import { once } from '../request-key.ts';
import { paidTo } from '../staff-payments.ts';
import { formatMoney, formatQty, parseMoney, parseQty } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { rateOn, type Rate } from '../shared/pay.ts';
import { hasPermission } from '../shared/permissions.ts';
import {
  personBackBody,
  personCreateBody,
  personCreateResponse,
  personLeftBody,
  personLeftResponse,
  personListQuery,
  personListResponse,
  personLoginsResponse,
  personOpeningPutBody,
  personPatchBody,
  personPatchResponse,
  personQuery,
  personRateBody,
  personResponse,
} from '../shared/staff-schemas.ts';
import { editDenial, type Actor } from '../shared/staff-rules.ts';
import { productIdParam as idParam } from './products.ts';
import { assignmentsFor, targetOf } from './staff.ts';

const params = z.object({ id: z.string() });
const rateParams = z.object({ id: z.string(), from: z.string() });
const AHEAD = 31; // days a first day may lie ahead
const OWN_PAY = 'Only the owner can change your own pay.';
const OWN_LINK = 'Only the owner can link a person to your own login, or change that link.';
const OWN_DELETE = 'Only the owner can delete your own record.';

type Who = { shopId: string; actor: Actor };
type Terms = Omit<z.output<typeof personRateBody>, 'from'>;
type Opening = { due: string; advance: string; onDate: string };

const refuse = (message: string) => new AppError('VALIDATION', message);
const forbid = (message: string) => new AppError('FORBIDDEN', message);
const mine = (shopId: string, id: string) => and(eq(person.shopId, shopId), eq(person.id, id));
// 'pay': entries about pay, which the activity log shows only to those who may see it.
const log = (tx: Tx, w: Who, notes: string, type: 'staff' | 'pay' = 'staff') => logActivity(tx, { shopId: w.shopId, actor: w.actor.id, type, notes });
const say = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const plusDays = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);

function requireReader(req: FastifyRequest): void {
  const { user } = req.shop;
  if (!(['staff.manage', 'salary.view', 'advance.view'] as const).some((k) => hasPermission(user, k))) throw new AppError('FORBIDDEN');
}

// Setting pay needs both rights.
function payWrite<T>(req: FastifyRequest, fn: (tx: Tx, actor: Actor) => Promise<T>): Promise<T> {
  requirePermission(req, 'salary.view');
  return shopWrite(req, 'salary.edit', async (tx, actor) => {
    if (!hasPermission(actor, 'salary.view')) throw new AppError('FORBIDDEN');
    return fn(tx, actor);
  });
}

async function checkFirstDay(tx: Tx, shopId: string, day: string): Promise<void> {
  const last = plusDays(await shopToday(tx, shopId), AHEAD);
  if (day > last) throw refuse(`The first day can be ${say(last)} at the latest.`);
}

// An active branch of the shop that the user has.
async function checkBranch(tx: Tx, w: Who, id: string): Promise<void> {
  const [row] = await tx.select({ id: branch.id }).from(branch).where(and(eq(branch.shopId, w.shopId), eq(branch.id, id), isNull(branch.archivedAt)));
  if (!row || (w.actor.role !== 'Owner' && !w.actor.branchIds.includes(id))) throw new AppError('BRANCH_NOT_ALLOWED');
}

// Only the Owner changes what ties the user's own login to a person; otherwise they could free themselves and set their own pay.
// Anyone else: the logins they may manage, the old one and the new one. One login is one person's (a database constraint).
async function checkLink(tx: Tx, w: Who, was: string | null, next: string | null): Promise<void> {
  if (w.actor.role !== 'Owner' && (was === w.actor.id || next === w.actor.id)) throw forbid(OWN_LINK);
  for (const id of [was, next]) {
    if (id === null) continue;
    const [row] = await tx.select().from(appUser).where(and(eq(appUser.shopId, w.shopId), eq(appUser.id, id)));
    if (!row) throw new AppError('NOT_FOUND');
    if (row.role === 'Owner') throw new AppError('OWNER_PROTECTED', "The owner's login can't be linked: the owner is not on the payroll.");
    const denied = editDenial(w.actor, targetOf(row, await assignmentsFor(tx, id)));
    if (denied) throw new AppError(denied);
  }
}

const linkTaken = (error: unknown) =>
  uniqueViolation(error) === 'person_shop_app_user_key' ? refuse('That login belongs to another person already.') : error;

async function sameName(tx: Tx, shopId: string, p: { id: string; name: string; branchId: string }): Promise<{ warning?: string }> {
  const [other] = await tx
    .select({ id: person.id })
    .from(person)
    .where(and(eq(person.shopId, shopId), eq(person.branchId, p.branchId), ne(person.id, p.id), sql`lower(btrim(${person.name})) = lower(${p.name})`))
    .limit(1);
  return other ? { warning: `Another person in this branch is also called ${p.name}.` } : {};
}

const stretchesOf = (tx: Tx, shopId: string, id: string) =>
  tx.select().from(personStint).where(and(eq(personStint.shopId, shopId), eq(personStint.personId, id))).orderBy(asc(personStint.fromDay));

// No mark may lie outside the stretches. Called after they were changed: a refusal rolls the change back.
async function refuseOutsideMarks(tx: Tx, shopId: string, p: Person): Promise<void> {
  const { rows } = await tx.execute<{ day: string }>(sql`
    select a.day::text as day from attendance a where a.shop_id = ${shopId}::uuid and a.person_id = ${p.id}::uuid
      and not exists (select 1 from person_stint s where s.shop_id = a.shop_id and s.person_id = a.person_id
        and a.day >= s.from_day and (s.to_day is null or a.day <= s.to_day))
    order by a.day limit 1`);
  if (rows[0]) throw refuse(`${p.name} is marked on ${say(rows[0].day)}, which would then be outside their time here. Clear that mark first.`);
}

const livePayslips = (tx: Tx, shopId: string, id: string) =>
  tx.select().from(payslip).where(and(eq(payslip.shopId, shopId), eq(payslip.personId, id), isNull(payslip.undoneAt)));

// What the rates would be after a change: a kind changes only on the first of a month, and days already on a payslip
// keep their kind. A changed amount there is fine: the difference is offered later.
async function checkRates(tx: Tx, shopId: string, id: string, next: Rate[]): Promise<void> {
  const rates = [...next].sort((a, b) => (a.from < b.from ? -1 : 1));
  for (const [i, r] of rates.entries()) {
    if (i > 0 && rates[i - 1]!.kind !== r.kind && !r.from.endsWith('-01')) {
      throw refuse(`Pay can change between monthly and daily only on the first of a month, not on ${say(r.from)}.`);
    }
  }
  for (const p of await livePayslips(tx, shopId, id)) {
    if (p.fromDay === null) continue; // a correction covers no days
    const inForce = [rateOn(rates, p.fromDay), ...rates.filter((r) => r.from > p.fromDay! && r.from <= p.toDay!)];
    if (inForce.some((r) => r !== null && r.kind !== p.kind)) {
      throw refuse(
        `Payslip ${p.number} already covers ${say(p.fromDay)} to ${say(p.toDay!)} as ${p.kind} pay, so the kind of pay for those days can't change. Undo the payslip first.`,
      );
    }
  }
}

async function saveRate(tx: Tx, w: Who, id: string, from: string, t: Terms): Promise<void> {
  const monthly = t.kind === 'monthly';
  const terms = { kind: t.kind, amount: t.amount, daysOff: monthly ? t.daysOff : '0', holidaysPaid: monthly || t.holidaysPaid };
  const by = { actor: w.actor.id, actorName: w.actor.name, at: new Date() };
  await tx
    .insert(payRate)
    .values({ shopId: w.shopId, personId: id, fromDay: from, ...terms, ...by })
    .onConflictDoUpdate({ target: [payRate.shopId, payRate.personId, payRate.fromDay], set: { ...terms, ...by } });
}

// What was open before Vyom: an entry for what the figures differ from `was`, those typed before. The caller holds the
// person's lock, or has just made them.
async function typeOpening(tx: Tx, w: Who, p: Person, o: Opening, was = { due: 0n, advance: 0n }): Promise<boolean> {
  if (o.onDate > (await shopToday(tx, w.shopId))) throw refuse("The date can't be in the future.");
  const due = parseMoney(o.due) - was.due;
  const advance = parseMoney(o.advance) - was.advance;
  if (due === 0n && advance === 0n) return false;
  const actor = { id: w.actor.id, name: w.actor.name };
  await addPersonEntry(tx, { shopId: w.shopId, personId: p.id, branchId: p.branchId, kind: 'opening', due, advance, actor, onDate: o.onDate });
  return true;
}

// The opening figures as they stand: the sum of their entries, dated as the latest. Null if none was typed.
async function openingOf(tx: Tx, shopId: string, id: string) {
  const rows = await tx
    .select({ due: personEntry.due, advance: personEntry.advance, onDate: personEntry.onDate })
    .from(personEntry)
    .where(and(eq(personEntry.shopId, shopId), eq(personEntry.personId, id), eq(personEntry.kind, 'opening')))
    .orderBy(asc(personEntry.seq));
  const last = rows.at(-1);
  if (!last) return null;
  const sum = (key: 'due' | 'advance') => rows.reduce((s, r) => s + paise(r[key]), 0n);
  return { due: sum('due'), advance: sum('advance'), onDate: last.onDate };
}

const rateOut = (r: Rate) => ({ ...r, amount: formatMoney(r.amount), daysOff: formatQty(r.daysOff * 500n) });

// People as the reader may see them, in a few queries whatever their number.
async function viewsOf(tx: Tx, shopId: string, reader: Actor, people: Person[]) {
  const pay = hasPermission(reader, 'salary.view');
  const advances = pay || hasPermission(reader, 'advance.view');
  const ids = people.map((p) => p.id);
  const today = await shopToday(tx, shopId);
  const facts = await factsOf(tx, shopId, ids, today, today);
  const figures = advances ? await figuresOf(tx, shopId, ids) : undefined;
  const branches = await tx.select({ id: branch.id, name: branch.name }).from(branch).where(eq(branch.shopId, shopId));
  const branchNames = new Map(branches.map((b) => [b.id, b.name]));
  const logins = await tx.select({ id: appUser.id, userId: appUser.userId, name: appUser.name }).from(appUser).where(eq(appUser.shopId, shopId));
  const loginById = new Map(logins.map((l) => [l.id, l]));
  return people.map((p) => {
    const { rates, stretches } = facts.get(p.id)!;
    const latest = stretches.at(-1)!;
    const current = rateOn(rates, today) ?? rates[0];
    return {
      id: p.id,
      name: p.name,
      phone: p.phone,
      branchId: p.branchId,
      branchName: branchNames.get(p.branchId)!,
      login: p.appUserId === null ? null : loginById.get(p.appUserId)!,
      firstDay: latest.from,
      lastDay: latest.to,
      mayTouchPay: mayTouchPay(reader, p),
      note: p.note,
      version: p.version,
      stretches,
      ...(pay && { rate: current ? rateOut(current) : null, rates: rates.map(rateOut), due: formatMoney(figures!.get(p.id)!.due) }),
      ...(advances && { advance: formatMoney(figures!.get(p.id)!.advance) }),
    };
  });
}

export function peopleRoutes(app: App): void {
  app.get(
    '/people',
    { config: { access: 'shop' }, schema: { querystring: personListQuery, response: { 200: personListResponse } } },
    async (req) => {
      requireReader(req);
      const { shopId, user } = req.shop;
      return withShop(shopId, async (tx) => {
        const here = sql`exists (select 1 from person_stint s where s.shop_id = person.shop_id and s.person_id = person.id and s.to_day is null)`;
        const rows = await tx
          .select()
          .from(person)
          .where(
            and(
              eq(person.shopId, shopId),
              user.role === 'Owner' ? undefined : inArray(person.branchId, [...user.branchIds, ...user.archivedBranchIds]),
              req.query.left === 'true' ? sql`not ${here}` : here,
            ),
          )
          .orderBy(sql`lower(${person.name}) collate "und-x-icu"`, person.id);
        return { people: await viewsOf(tx, shopId, user, rows) };
      });
    },
  );

  // The logins a person can still be added from or linked to.
  app.get('/people/logins', { config: { access: 'shop' }, schema: { response: { 200: personLoginsResponse } } }, async (req) => {
    requirePermission(req, 'staff.manage');
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const rows = await tx
        .select()
        .from(appUser)
        .where(
          and(
            eq(appUser.shopId, shopId),
            ne(appUser.role, 'Owner'),
            isNull(appUser.archivedAt),
            sql`not exists (select 1 from person p where p.shop_id = app_user.shop_id and p.app_user_id = app_user.id)`,
          ),
        )
        .orderBy(asc(appUser.createdAt), asc(appUser.id));
      const assigned = await assignmentsFor(tx);
      const logins = rows
        .map((row) => ({ row, target: targetOf(row, assigned.filter((a) => a.userId === row.id)) }))
        .filter(({ target }) => editDenial(user, target) === null)
        .map(({ row, target }) => ({ id: row.id, userId: row.userId, name: row.name, branchIds: target.branchIds }));
      return { logins };
    });
  });

  app.get('/people/:id', { config: { access: 'shop' }, schema: { params, querystring: personQuery, response: { 200: personResponse } } }, async (req) => {
    requireReader(req);
    const id = idParam(req.params.id);
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const [row] = await tx.select().from(person).where(mine(shopId, id));
      if (!row || !inReach(user, row)) throw new AppError('NOT_FOUND');
      const [view] = await viewsOf(tx, shopId, user, [row]);
      const paid = await paidTo(tx, shopId, user, id, req.query.all === 'true');
      if (!hasPermission(user, 'salary.view')) return { ...view!, ...paid };
      const o = await openingOf(tx, shopId, id);
      return { ...view!, ...paid, opening: o && { due: formatMoney(o.due), advance: formatMoney(o.advance), onDate: o.onDate } };
    });
  });

  app.post(
    '/people',
    { config: { access: 'shop' }, schema: { body: personCreateBody, response: { 201: personCreateResponse } } },
    async (req, reply) => {
      requirePermission(req, 'staff.manage');
      const { shopId } = req.shop;
      const { requestKey, firstDay, rate, opening, appUserId = null, ...details } = req.body;
      const paid = rate !== undefined || opening !== undefined;
      if (paid) {
        requirePermission(req, 'salary.view');
        requirePermission(req, 'salary.edit');
      }
      const made = await shopWrite(req, 'staff.manage', async (tx, actor) => {
        const w = { shopId, actor };
        if (paid && !(hasPermission(actor, 'salary.view') && hasPermission(actor, 'salary.edit'))) throw new AppError('FORBIDDEN');
        const { id } = await once(tx, shopId, requestKey, `POST /people ${actor.id}`, async () => {
          await checkBranch(tx, w, details.branchId);
          await checkFirstDay(tx, shopId, firstDay);
          await checkLink(tx, w, null, appUserId);
          const [row] = await tx.insert(person).values({ shopId, appUserId, ...details }).returning();
          await tx.insert(personStint).values({ shopId, personId: row!.id, fromDay: firstDay });
          if (rate) await saveRate(tx, w, row!.id, rate.from ?? firstDay, rate);
          if (opening) await typeOpening(tx, w, row!, opening);
          await log(tx, w, `Added ${details.name} to the staff${paid ? ', with pay' : ''}.`, paid ? 'pay' : 'staff');
          return { id: row!.id };
        });
        return { id, ...(await sameName(tx, shopId, { id, ...details })) };
      }).catch((error) => {
        throw linkTaken(error);
      });
      return reply.code(201).send(made);
    },
  );

  app.patch('/people/:id', { config: { access: 'shop' }, schema: { params, body: personPatchBody, response: { 200: personPatchResponse } } }, async (req) => {
    requirePermission(req, 'staff.manage');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { version, firstDay, ...changes } = req.body;
    return shopWrite(req, 'staff.manage', async (tx, actor) => {
      const w = { shopId, actor };
      // The branch moved to is locked (by its foreign key) after the person here; a branch is never locked for update alongside.
      const current = await lockPerson(tx, shopId, id, actor);
      if (current.version !== version) throw new AppError('STAFF_CHANGED');
      const next = { ...current, ...changes };
      if (next.branchId !== current.branchId) await checkBranch(tx, w, next.branchId);
      if (next.appUserId !== current.appUserId) await checkLink(tx, w, current.appUserId, next.appUserId);
      let unmoved = false; // the first pay should have moved with the first day, but the user may not move it
      const fields = (['name', 'phone', 'note', 'branchId', 'appUserId'] as const).filter((k) => next[k] !== current[k]);
      const words: string[] = fields.map((k) => ({ name: 'name', phone: 'phone', note: 'note', branchId: 'branch', appUserId: 'login' })[k]);

      if (firstDay !== undefined) {
        const stretches = await stretchesOf(tx, shopId, id);
        const latest = stretches.at(-1)!;
        if (firstDay !== latest.fromDay) {
          if (!mayTouchPay(actor, current)) throw forbid(OWN_PAY);
          await checkFirstDay(tx, shopId, firstDay);
          const before = stretches.at(-2);
          if (before && firstDay <= before.toDay!) throw refuse(`The first day must be after ${say(before.toDay!)}, the last day of their time before.`);
          if (latest.toDay !== null && firstDay > latest.toDay) throw refuse(`The first day can't be after ${say(latest.toDay)}, the last day.`);
          await tx
            .update(personStint)
            .set({ fromDay: firstDay })
            .where(and(eq(personStint.shopId, shopId), eq(personStint.personId, id), eq(personStint.fromDay, latest.fromDay)));
          await refuseOutsideMarks(tx, shopId, next);
          words.push('first day');
          // Pay that started with the first stay keeps starting with it, unless a later rate has taken over by then.
          const { rates } = (await factsOf(tx, shopId, [id], firstDay, firstDay)).get(id)!;
          const [pay, later] = rates;
          if (stretches.length === 1 && pay?.from === latest.fromDay && !(later && later.from <= firstDay)) {
            if (hasPermission(actor, 'salary.view') && hasPermission(actor, 'salary.edit')) {
              await checkRates(tx, shopId, id, [{ ...pay, from: firstDay }, ...rates.slice(1)]);
              await tx
                .update(payRate)
                .set({ fromDay: firstDay, actor: actor.id, actorName: actor.name, at: new Date() })
                .where(and(eq(payRate.shopId, shopId), eq(payRate.personId, id), eq(payRate.fromDay, pay.from)));
            } else unmoved = true;
          }
        }
      }
      if (words.length > 0) {
        await tx.update(person).set({ ...changes, version: version + 1 }).where(mine(shopId, id));
        await log(tx, w, `Changed ${next.name}: ${words.join(', ')}.`);
      }
      const { warning } = await sameName(tx, shopId, next);
      const warnings = [unmoved && 'The start date of their pay was not changed with the first day.', warning].filter(Boolean);
      return warnings.length > 0 ? { warning: warnings.join(' ') } : {};
    }).catch((error) => {
      throw linkTaken(error);
    });
  });

  app.delete('/people/:id', { config: { access: 'shop' }, schema: { params } }, async (req, reply) => {
    requirePermission(req, 'staff.manage');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    let name = '';
    let onStaff = false; // the latest stay is open and has begun, so they can be marked as left
    try {
      await shopWrite(req, 'staff.manage', async (tx, actor) => {
        const current = await lockPerson(tx, shopId, id, actor);
        name = current.name;
        if (!mayTouchPay(actor, current)) throw forbid(OWN_DELETE);
        const latest = (await stretchesOf(tx, shopId, id)).at(-1)!;
        onStaff = latest.toDay === null && latest.fromDay <= (await shopToday(tx, shopId));
        // Marks, pay, what they took and the assets they had reference the person, so the database refuses a used one.
        await tx.delete(person).where(mine(shopId, id));
        await log(tx, { shopId, actor }, `Deleted ${current.name} from the staff.`);
      });
    } catch (error) {
      throw foreignKeyViolation(error)
        ? refuse(`${name} has records of attendance, pay, supplies or assets, so they can't be deleted.${onStaff ? ' Mark them as left instead.' : ''}`)
        : error;
    }
    return reply.code(204).send();
  });

  app.post('/people/:id/left', { config: { access: 'shop' }, schema: { params, body: personLeftBody, response: { 200: personLeftResponse, 204: z.undefined() } } }, async (req, reply) => {
    requirePermission(req, 'staff.manage');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { lastDay } = req.body;
    let stillHas: { no: number; name: string }[] = [];
    await shopWrite(req, 'staff.manage', async (tx, actor) => {
      const current = await lockPerson(tx, shopId, id, actor);
      if (!mayTouchPay(actor, current)) throw forbid(OWN_PAY);
      // What they still have is named, as a warning: it doesn't stop them leaving.
      stillHas = (await heldBy(tx, shopId, id, reach(actor))).map(({ no, name }) => ({ no, name }));
      const stretches = await stretchesOf(tx, shopId, id);
      let latest = stretches.at(-1)!;
      const before = stretches.at(-2);
      if (lastDay > (await shopToday(tx, shopId))) throw refuse("The last day can't be in the future.");
      const stint = (from: string) => and(eq(personStint.shopId, shopId), eq(personStint.personId, id), eq(personStint.fromDay, from));
      // A last day in the stay before means they never came back: that return is dropped.
      const dropped = before && lastDay >= before.fromDay && lastDay <= before.toDay! ? latest : null;
      if (dropped) {
        const slip = (await livePayslips(tx, shopId, id)).find(
          (p) =>
            p.fromDay !== null &&
            p.toDay! >= dropped.fromDay &&
            p.fromDay <= (dropped.toDay ?? p.toDay!) &&
            // Only one worked out with that stretch: a month confirmed before the return spans those days and paid none.
            (p.basis as { stretches: { from: string }[] }).stretches.some((s) => s.from === dropped.fromDay),
        );
        if (slip) {
          // A payslip's number only for someone who sees pay.
          const [what, how] = hasPermission(actor, 'salary.view')
            ? [`Payslip ${slip.number}`, 'Undo the payslip first.']
            : ['A payslip', 'Someone who sees pay has to undo it first.'];
          throw refuse(`${what} covers days since they came back on ${say(dropped.fromDay)}. ${how}`);
        }
        await tx.delete(personStint).where(stint(dropped.fromDay));
        latest = before!;
      }
      if (lastDay < latest.fromDay) throw refuse(`The last day can't be before ${say(latest.fromDay)}, the first day.`);
      if (!dropped && lastDay === latest.toDay) return;
      await tx.update(personStint).set({ toDay: lastDay }).where(stint(latest.fromDay));
      await refuseOutsideMarks(tx, shopId, current);
      await tx.update(person).set({ version: current.version + 1 }).where(mine(shopId, id));
      const removed = dropped ? ` Removed their return on ${say(dropped.fromDay)}.` : '';
      await log(tx, { shopId, actor }, `Marked ${current.name} as left, last day ${say(lastDay)}.${removed}`);
    });
    return stillHas.length > 0 ? reply.send({ stillHas }) : reply.code(204).send(undefined);
  });

  app.post('/people/:id/back', { config: { access: 'shop' }, schema: { params, body: personBackBody } }, async (req, reply) => {
    requirePermission(req, 'staff.manage');
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { firstDay } = req.body;
    await shopWrite(req, 'staff.manage', async (tx, actor) => {
      const current = await lockPerson(tx, shopId, id, actor);
      const latest = (await stretchesOf(tx, shopId, id)).at(-1)!;
      if (!mayTouchPay(actor, current)) throw forbid(OWN_PAY);
      if (latest.toDay === null) throw refuse(`${current.name} has not left.`);
      if (firstDay <= latest.toDay) throw refuse(`The new first day must be after ${say(latest.toDay)}, the last day.`);
      await checkFirstDay(tx, shopId, firstDay);
      await tx.insert(personStint).values({ shopId, personId: id, fromDay: firstDay });
      await tx.update(person).set({ version: current.version + 1 }).where(mine(shopId, id));
      await log(tx, { shopId, actor }, `Took back ${current.name}, from ${say(firstDay)}.`);
    });
    return reply.code(204).send();
  });

  app.put('/people/:id/rates', { config: { access: 'shop' }, schema: { params, body: personRateBody } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { from, ...terms } = req.body;
    await payWrite(req, async (tx, actor) => {
      const current = await lockPerson(tx, shopId, id, actor);
      if (!mayTouchPay(actor, current)) throw forbid(OWN_PAY);
      const { rates } = (await factsOf(tx, shopId, [id], from, from)).get(id)!;
      const added: Rate = { from, kind: terms.kind, amount: parseMoney(terms.amount), daysOff: parseQty(terms.daysOff) / 500n, holidaysPaid: terms.holidaysPaid };
      await checkRates(tx, shopId, id, [...rates.filter((r) => r.from !== from), added]);
      await saveRate(tx, { shopId, actor }, id, from, terms);
      await log(tx, { shopId, actor }, `Set the pay of ${current.name} from ${say(from)}.`, 'pay');
    });
    return reply.code(204).send();
  });

  app.delete('/people/:id/rates/:from', { config: { access: 'shop' }, schema: { params: rateParams } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { from } = req.params;
    await payWrite(req, async (tx, actor) => {
      const current = await lockPerson(tx, shopId, id, actor);
      if (!mayTouchPay(actor, current)) throw forbid(OWN_PAY);
      const { rates } = (await factsOf(tx, shopId, [id], '2000-01-01', '2000-01-01')).get(id)!;
      // Compared as text, so a malformed day is simply not found.
      if (!rates.some((r) => r.from === from)) throw new AppError('NOT_FOUND');
      const next = rates.filter((r) => r.from !== from);
      if (next.length === 0 && (await livePayslips(tx, shopId, id)).length > 0) {
        throw refuse(`This is the only pay of ${current.name}, and they have a payslip. Undo the payslip first.`);
      }
      await checkRates(tx, shopId, id, next);
      await tx.delete(payRate).where(and(eq(payRate.shopId, shopId), eq(payRate.personId, id), eq(payRate.fromDay, from)));
      await log(tx, { shopId, actor }, `Removed the pay of ${current.name} from ${say(from)}.`, 'pay');
    });
    return reply.code(204).send();
  });

  app.put('/people/:id/opening', { config: { access: 'shop' }, schema: { params, body: personOpeningPutBody } }, async (req, reply) => {
    const id = idParam(req.params.id);
    const { shopId } = req.shop;
    const { seen, ...opening } = req.body;
    await payWrite(req, async (tx, actor) => {
      const current = await lockPerson(tx, shopId, id, actor);
      if (!mayTouchPay(actor, current)) throw forbid(OWN_PAY);
      const was = await openingOf(tx, shopId, id);
      const unseen = was === null ? seen !== null : seen === null || parseMoney(seen.due) !== was.due || parseMoney(seen.advance) !== was.advance;
      if (unseen) throw new AppError('STAFF_CHANGED');
      if (!(await typeOpening(tx, { shopId, actor }, current, opening, was ?? undefined))) {
        if (was === null) throw refuse('Enter what is still to pay, or the advance to get back.');
        // Only an entry holds the date, and an entry needs a changed figure.
        if (opening.onDate !== was.onDate) throw refuse('The date changes only together with a figure.');
        return;
      }
      await log(tx, { shopId, actor }, `${was === null ? 'Typed' : 'Corrected'} what was open before Vyom for ${current.name}.`, 'pay');
    });
    return reply.code(204).send();
  });
}
