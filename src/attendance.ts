// The day and the month of attendance. Every write is made under the person's lock. Nothing here answers an amount of pay.
import { and, asc, between, eq, exists, gte, ilike, inArray, isNull, lte, ne, or } from 'drizzle-orm';
import type { z } from 'zod';
import { logActivity } from './audit.ts';
import { searchPatterns } from './customers.ts';
import type { Tx } from './db/client.ts';
import { attendance, branch, person, personStint } from './db/schema.ts';
import { factsOf, lockPerson } from './people.ts';
import type { attendancePutBody } from './shared/attendance-schemas.ts';
import { AppError } from './shared/errors.ts';
import { monthEarns, rateOn, type Facts, type Mark } from './shared/pay.ts';
import type { Actor } from './shared/staff-rules.ts';

type Who = { shopId: string; branchId: string; actor: Actor & { name: string } };

const WORDS: Record<Mark, string> = { present: 'Present', half: 'Half day', off: 'Day off', holiday: 'Shop holiday' };
const dayText = (day: string) => new Date(day).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const lastDay = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
const halves = (n: bigint) => `${n / 2n}${n % 2n ? '.5' : ''}`;

// On the staff on some day of from..to.
const onStaff = (from: string, to: string) => and(lte(personStint.fromDay, to), or(isNull(personStint.toDay), gte(personStint.toDay, from)));
const theirStint = and(eq(personStint.shopId, person.shopId), eq(personStint.personId, person.id));

async function branchNames(tx: Tx, shopId: string): Promise<(id: string) => { branchId: string; name: string }> {
  const rows = await tx.select({ id: branch.id, name: branch.name }).from(branch).where(eq(branch.shopId, shopId));
  const names = new Map(rows.map((r) => [r.id, r.name]));
  return (branchId) => ({ branchId, name: names.get(branchId)! });
}

// The mark's details, seen from `here`: markedIn is set only when it was made elsewhere.
const markView = (m: typeof attendance.$inferSelect | null, here: string, named: (id: string) => { branchId: string; name: string }) => ({
  note: m?.note ?? '',
  by: m?.actorName ?? null,
  markedIn: m && m.branchId !== here ? named(m.branchId) : null,
  changed: m?.changed ?? false,
});

// The pay's kind, and for monthly people the days off of that month. Neither is an amount.
function kindAndDaysOff(facts: Facts, on: string) {
  const kind = rateOn(facts.rates, on)?.kind ?? null;
  if (kind !== 'monthly') return { kind };
  const e = monthEarns(facts, on.slice(0, 7));
  return { kind, daysOff: { used: halves(BigInt(2 * e.off + e.half)), paid: halves(e.paidOff) } };
}

/**
 * The people of `here` on the staff that day, and those of other branches whom `here` marked. With `ids`, those people
 * instead. Of another branch's person only the name, the home and the mark are told.
 */
export async function dayRows(tx: Tx, shopId: string, here: string, date: string, ids?: string[]) {
  const rows = await tx
    .select({ p: person, m: attendance })
    .from(person)
    .innerJoin(personStint, and(theirStint, onStaff(date, date)))
    .leftJoin(attendance, and(eq(attendance.shopId, person.shopId), eq(attendance.personId, person.id), eq(attendance.day, date)))
    .where(and(eq(person.shopId, shopId), ids ? inArray(person.id, ids) : or(eq(person.branchId, here), eq(attendance.branchId, here))))
    .orderBy(asc(person.name), asc(person.id));
  const month = date.slice(0, 7);
  const own = rows.filter((r) => r.p.branchId === here).map((r) => r.p.id);
  const facts = await factsOf(tx, shopId, own, `${month}-01`, lastDay(month));
  const named = await branchNames(tx, shopId);
  return rows.map(({ p, m }) => {
    const f = facts.get(p.id);
    return {
      id: p.id,
      name: p.name,
      ...(f ? kindAndDaysOff(f, date) : { kind: null }),
      home: named(p.branchId),
      mark: (m?.mark ?? null) as Mark | null,
      ...markView(m, here, named),
      mayChange: p.branchId === here || !m || m.branchId === here,
    };
  });
}

export async function dayOf(tx: Tx, shopId: string, here: string, date: string) {
  const people = await dayRows(tx, shopId, here, date);
  return { date, people, notMarked: people.filter((p) => p.home.branchId === here && p.mark === null).length };
}

function checkPast(today: string, date: string): void {
  if (date > today) throw new AppError('VALIDATION', 'You can mark today or an earlier day.');
}

// The branch comes before the person in the order of locks, and each mark's row holds a key share on it anyway.
async function lockPeople(tx: Tx, who: Who, ids: string[]) {
  await tx.select({ id: branch.id }).from(branch).where(eq(branch.id, who.branchId)).for('key share');
  const out = new Map<string, typeof person.$inferSelect>();
  for (const id of [...ids].sort()) out.set(id, await lockPerson(tx, who.shopId, id));
  return out;
}

/** All of the request's marks, or none. */
export async function saveMarks(tx: Tx, who: Who, today: string, body: z.output<typeof attendancePutBody>): Promise<void> {
  const { shopId, branchId: here, actor } = who;
  const { date, marks } = body;
  checkPast(today, date);
  const ids = marks.map((m) => m.personId);
  const people = await lockPeople(tx, who, ids);
  const facts = await factsOf(tx, shopId, ids, date, date);
  const theDay = (personId: string) => and(eq(attendance.shopId, shopId), eq(attendance.personId, personId), eq(attendance.day, date));
  const found = await tx.select().from(attendance).where(and(eq(attendance.shopId, shopId), inArray(attendance.personId, ids), eq(attendance.day, date)));
  const current = new Map(found.map((m) => [m.personId, m]));
  const named = await branchNames(tx, shopId);

  const stale: string[] = [];
  for (const { personId, mark, note, was } of marks) {
    const p = people.get(personId)!;
    const cur = current.get(personId);
    if (!facts.get(personId)!.stretches.some((s) => s.from <= date && (s.to === null || date <= s.to))) {
      throw new AppError('VALIDATION', `${p.name} wasn't on the staff on ${dayText(date)}.`);
    }
    // Refused before `was` is compared, so a branch that may not change a mark isn't told what it is.
    if (cur && cur.branchId !== here && p.branchId !== here) {
      const by = named(cur.branchId).name;
      throw new AppError('FORBIDDEN', `${p.name} is already marked for this day by ${by}. Only ${by} or their own branch can change it.`);
    }
    // Already as sent (a save repeated after a lost answer, say): nothing to overwrite, whatever the screen had.
    const asSent = mark === null ? !cur : cur?.mark === mark && cur.note === note;
    if (!asSent && (was?.mark !== cur?.mark || was?.note !== cur?.note)) stale.push(personId);
  }
  if (stale.length > 0) {
    throw new AppError('ATTENDANCE_CHANGED', undefined, { rows: await dayRows(tx, shopId, here, date, stale) });
  }

  const log = (notes: string) => logActivity(tx, { shopId, branchId: here, actor: actor.id, type: 'staff', notes });
  const made = { branchId: here, actor: actor.id, actorName: actor.name };
  for (const { personId, mark, note } of marks) {
    const { name } = people.get(personId)!;
    const cur = current.get(personId);
    const about = `the attendance of ${name} on ${dayText(date)}`;
    if (mark === null) {
      if (!cur) continue;
      await tx.delete(attendance).where(theDay(personId));
      await log(`Cleared ${about}. It was ${WORDS[cur.mark as Mark]}.`);
    } else if (!cur) {
      await tx.insert(attendance).values({ shopId, personId, day: date, mark, note, ...made });
    } else if (cur.mark !== mark) {
      await tx.update(attendance).set({ mark, note, changed: true, at: new Date(), ...made }).where(theDay(personId));
      await log(`Changed ${about} from ${WORDS[cur.mark as Mark]} to ${WORDS[mark]}.`);
    } else if (cur.note !== note) {
      // Only the note: who marked, and where, stay.
      await tx.update(attendance).set({ note }).where(theDay(personId));
    }
  }
}

/** Marks the branch's own people who have no mark that day. Answers how many. */
export async function fillDay(tx: Tx, who: Who, today: string, date: string, mark: 'present' | 'holiday'): Promise<number> {
  const { shopId, branchId: here, actor } = who;
  checkPast(today, date);
  const unmarked = async (ids?: string[]) =>
    (await dayRows(tx, shopId, here, date, ids)).filter((p) => p.home.branchId === here && p.mark === null).map((p) => p.id);
  const wanted = await unmarked();
  if (wanted.length === 0) return 0;
  await lockPeople(tx, who, wanted);
  const still = await unmarked(wanted); // read again under the locks
  if (still.length > 0) {
    await tx.insert(attendance).values(still.map((personId) => ({ shopId, personId, day: date, mark, branchId: here, actor: actor.id, actorName: actor.name })));
  }
  return still.length;
}

/** A month of each person: the marked days, the totals and, for monthly people, the days off. */
async function monthRows(tx: Tx, shopId: string, month: string, people: (typeof person.$inferSelect)[]) {
  const [from, to] = [`${month}-01`, lastDay(month)];
  const ids = people.map((p) => p.id);
  const facts = await factsOf(tx, shopId, ids, from, to);
  const marks = await tx
    .select()
    .from(attendance)
    .where(and(eq(attendance.shopId, shopId), inArray(attendance.personId, ids), between(attendance.day, from, to)))
    .orderBy(asc(attendance.day));
  const byPerson = new Map(ids.map((id) => [id, [] as typeof marks]));
  for (const m of marks) byPerson.get(m.personId)!.push(m);
  const named = await branchNames(tx, shopId);
  return people.map((p) => {
    const f = facts.get(p.id)!;
    const days = byPerson.get(p.id)!;
    const count = (mark: Mark) => days.filter((d) => d.mark === mark).length;
    return {
      id: p.id,
      name: p.name,
      ...kindAndDaysOff(f, to),
      home: named(p.branchId),
      stretches: f.stretches,
      days: days.map((m) => ({ date: m.day, mark: m.mark as Mark, ...markView(m, p.branchId, named) })),
      totals: { present: count('present'), half: count('half'), off: count('off'), holiday: count('holiday') },
    };
  });
}

export async function monthOfBranch(tx: Tx, shopId: string, here: string, month: string) {
  const inMonth = tx.select({ id: personStint.personId }).from(personStint).where(and(theirStint, onStaff(`${month}-01`, lastDay(month))));
  const people = await tx
    .select()
    .from(person)
    .where(and(eq(person.shopId, shopId), eq(person.branchId, here), exists(inMonth)))
    .orderBy(asc(person.name), asc(person.id));
  return { month, people: await monthRows(tx, shopId, month, people) };
}

export async function monthOfPerson(tx: Tx, shopId: string, p: typeof person.$inferSelect, month: string) {
  return { month, person: (await monthRows(tx, shopId, month, [p]))[0]! };
}

/** People of other branches on the staff that day, for marking someone who helps here: names and branches only. */
export async function othersOn(tx: Tx, shopId: string, here: string, date: string, search: string) {
  const rows = await tx
    .select({ id: person.id, name: person.name, branchId: person.branchId })
    .from(person)
    .innerJoin(personStint, and(theirStint, onStaff(date, date)))
    .where(and(eq(person.shopId, shopId), ne(person.branchId, here), search ? ilike(person.name, searchPatterns(search).text) : undefined))
    .orderBy(asc(person.name), asc(person.id));
  const named = await branchNames(tx, shopId);
  return rows.map(({ id, name, branchId }) => ({ id, name, home: named(branchId) }));
}
