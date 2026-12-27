import { and, asc, between, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { attendance, payRate, person, payslip, personEntry, personStint } from './db/schema.ts';
import { formatSignedMoney, parseMoney, parseQty } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { Facts, Mark, Rate } from './shared/pay.ts';
import type { Actor } from './shared/staff-rules.ts';

export type Person = typeof person.$inferSelect;

/** The Owner reaches everyone; staff the people of their own branches, closed and archived ones too. */
export const inReach = (actor: Actor, p: { branchId: string }) =>
  actor.role === 'Owner' || actor.branchIds.includes(p.branchId) || actor.archivedBranchIds.includes(p.branchId);

// Everything that touches a person's marks, pay, payslips or entries is done under this lock. After suppliers and
// before drawers. Not FOR UPDATE: a row inserted meanwhile holds a key share on it. With `reach`, a person of a branch
// the user doesn't have is NOT_FOUND, like another shop's.
export async function lockPerson(tx: Tx, shopId: string, id: string, reach?: Actor): Promise<Person> {
  const [row] = await tx.select().from(person).where(and(eq(person.shopId, shopId), eq(person.id, id))).for('no key update');
  if (!row || (reach && !inReach(reach, row))) throw new AppError('NOT_FOUND');
  return row;
}

/** What is still to pay and the advance to get back: the sums of the person's entries. */
export async function figuresOf(tx: Tx, shopId: string, personIds: string[]): Promise<Map<string, { due: bigint; advance: bigint }>> {
  const out = new Map(personIds.map((id) => [id, { due: 0n, advance: 0n }]));
  if (personIds.length === 0) return out;
  const rows = await tx
    .select({ id: personEntry.personId, due: sql<string>`sum(${personEntry.due})::text`, advance: sql<string>`sum(${personEntry.advance})::text` })
    .from(personEntry)
    .where(and(eq(personEntry.shopId, shopId), inArray(personEntry.personId, personIds)))
    .groupBy(personEntry.personId);
  for (const r of rows) out.set(r.id, { due: paise(r.due), advance: paise(r.advance) });
  return out;
}

export type NewPersonEntry = {
  shopId: string;
  personId: string;
  branchId: string; // the branch the user works in
  kind:
    | 'opening' | 'payslip' | 'payslip_undone' | 'pay' | 'pay_undone' | 'advance' | 'advance_undone'
    | 'back' | 'back_undone' | 'let_go' | 'let_go_undone' | 'overpaid' | 'overpaid_undone';
  due: bigint; // signed, in paise. Not both zero: a caller with nothing to add writes no entry.
  advance: bigint; // signed, in paise
  actor: { id: string; name: string };
  onDate: string; // the shop's date
  note?: string;
  payslipId?: string;
  paymentId?: string;
  settledId?: string;
  undoes?: string;
};

// The only writer of person_entry. The caller holds the person's lock (lockPerson), so the figures can't move under it.
export async function addPersonEntry(tx: Tx, e: NewPersonEntry): Promise<string> {
  const { actor, due, advance, ...row } = e;
  const now = (await figuresOf(tx, e.shopId, [e.personId])).get(e.personId)!;
  const low = now.due + due < 0n ? 'Still to pay' : now.advance + advance < 0n ? 'Advance to get back' : null;
  if (low) throw new AppError('VALIDATION', `That would put “${low}” below zero.`);
  const [made] = await tx
    .insert(personEntry)
    .values({ ...row, due: formatSignedMoney(due), advance: formatSignedMoney(advance), actor: actor.id, actorName: actor.name })
    .returning({ id: personEntry.id });
  return made!.id;
}

/**
 * Why an advance can't be undone: less of it is open than it was, because of what was done since. The payslip is named
 * only to someone who sees pay (`named`).
 */
export async function advanceGone(tx: Tx, shopId: string, personId: string, since: SQL, named = true): Promise<AppError> {
  const [took] = await tx
    .select({ number: payslip.number })
    .from(payslip)
    .where(and(eq(payslip.shopId, shopId), eq(payslip.personId, personId), isNull(payslip.undoneAt), sql`${payslip.takenBack} > 0 and ${payslip.createdAt} > ${since}`))
    .orderBy(desc(payslip.createdAt))
    .limit(1);
  return new AppError(
    'VALIDATION',
    !took
      ? 'This advance has been paid back or let go since. Undo that first.'
      : named
        ? `Payslip ${took.number} has taken this advance back since. Undo it first.`
        : 'A payslip has taken this advance back since. Someone who sees pay has to undo it first.',
  );
}

/**
 * What monthEarns and daysEarn work from: every rate and stretch of each person, and their marks within from..to.
 * Three queries, whatever the number of people. Every id asked for is in the map.
 */
export async function factsOf(tx: Tx, shopId: string, personIds: string[], from: string, to: string): Promise<Map<string, Facts>> {
  const marks = new Map(personIds.map((id) => [id, new Map<string, Mark>()]));
  const out = new Map<string, Facts>(personIds.map((id) => [id, { rates: [], stretches: [], marks: marks.get(id)! }]));
  if (personIds.length === 0) return out;
  const rates = await tx
    .select()
    .from(payRate)
    .where(and(eq(payRate.shopId, shopId), inArray(payRate.personId, personIds)))
    .orderBy(asc(payRate.fromDay));
  for (const r of rates) {
    // days_off has one decimal place, 0 or 5: thousandths over 500 are its halves, exactly.
    const rate = { from: r.fromDay, kind: r.kind as Rate['kind'], amount: parseMoney(r.amount), daysOff: parseQty(r.daysOff) / 500n, holidaysPaid: r.holidaysPaid };
    out.get(r.personId)!.rates.push(rate);
  }
  const stints = await tx
    .select()
    .from(personStint)
    .where(and(eq(personStint.shopId, shopId), inArray(personStint.personId, personIds)))
    .orderBy(asc(personStint.fromDay));
  for (const s of stints) out.get(s.personId)!.stretches.push({ from: s.fromDay, to: s.toDay });
  // One row per person: years of everybody's days as rows of their own are too slow to read.
  const rows = await tx
    .select({ personId: attendance.personId, days: sql<Record<string, Mark>>`json_object_agg(${attendance.day}, ${attendance.mark})` })
    .from(attendance)
    .where(and(eq(attendance.shopId, shopId), inArray(attendance.personId, personIds), between(attendance.day, from, to)))
    .groupBy(attendance.personId);
  for (const r of rows) for (const day in r.days) marks.get(r.personId)!.set(day, r.days[day]!);
  return out;
}

/** Nobody but the Owner sets, confirms or pays their own pay, or gives themselves an advance. */
export function mayTouchPay(actor: Actor, p: { appUserId: string | null }): boolean {
  return actor.role === 'Owner' || p.appUserId !== actor.id;
}
