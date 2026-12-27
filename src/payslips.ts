// Payslips, the differences they leave when marks or pay change afterwards, and the pay month. A payslip is stored with
// what it was worked out from and never changed. Everything that writes holds the person's lock (lockPerson), and reads
// marks, rates and figures only after it. The lock order is the request key, the payslip's row, the branch (key share),
// the person, the drawer, the number counters last.
import { and, asc, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch } from './bill-number.ts';
import { lockDrawers, shopToday, utc } from './cashbook.ts';
import { paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { appUser, branch, paySettled, payslip, payslipLine, person, personEntry, shop, staffPayment } from './db/schema.ts';
import { addPersonEntry, advanceGone, factsOf, figuresOf, inReach, lockPerson, mayTouchPay, type Person } from './people.ts';
import { formatQty, formatSignedMoney, parseMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { payPerson } from './staff-payments.ts';
import { daysEarn, monthEarns, nextPeriod, openDifference, payslipTotal, rateOn, type Earned, type Facts, type Mark, type Rate } from './shared/pay.ts';
import type { payDifferenceBody, payslipBody, payslipResponse } from './shared/staff-schemas.ts';
import type { Actor } from './shared/staff-rules.ts';
import { todayIn } from './shared/stock-rules.ts';

export type Who = { shopId: string; actor: Actor & { name: string } };
type Slip = typeof payslip.$inferSelect;
type Settled = typeof paySettled.$inferSelect;
type Line = { payslipId: string; forPayslipId: string; amount: bigint };
type Records = { slips: Slip[] /* oldest first, undone too */; lines: Line[] /* corrections */; settled: Settled[] };
type Why = { day: string; was: Mark | null; now: Mark | null };
type Stored = z.output<typeof payslipResponse>;
type Basis = Pick<Stored, 'name' | 'branchName' | 'facts' | 'rates' | 'marks' | 'advanceLeft' | 'corrections'> & { stretches: Facts['stretches'] };

const refuse = (message: string) => new AppError('VALIDATION', message);
const money = formatSignedMoney;
const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
const abs = (x: bigint) => (x < 0n ? -x : x);
const lastOfMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
const say = (day: string, o: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...o });
/** The month a payslip belongs to: the one its days end in, and without days the one it was made in. */
export const slipMonth = (timezone: string, toDay: string | null, madeAt: Date) => (toDay ?? todayIn(timezone, madeAt)).slice(0, 7);
const periodText = (p: { kind: string; fromDay: string | null; toDay: string | null }) =>
  p.fromDay === null ? 'corrections' : p.kind === 'monthly' ? say(p.fromDay, { month: 'long', year: 'numeric' }) : `${say(p.fromDay)} to ${say(p.toDay!)}`;
const log = (tx: Tx, who: Who, branchId: string, notes: string) =>
  logActivity(tx, { shopId: who.shopId, branchId, actor: who.actor.id, type: 'staff', notes });
const entryBy = (who: Who) => ({ id: who.actor.id, name: who.actor.name });

const halves = (n: bigint) => formatQty(n * 500n);
const factsOut = (e: Earned) => ({
  ...e,
  paidOff: halves(e.paidOff),
  beyond: halves(e.beyond),
  salary: money(e.salary),
  deduction: money(e.deduction),
  earned: money(e.earned),
});
const rateOut = (r: Rate) => ({ ...r, amount: money(r.amount), daysOff: halves(r.daysOff) });
const nothing: Earned = { days: 0, present: 0, half: 0, off: 0, holiday: 0, unmarked: 0, paidOff: 0n, beyond: 0n, salary: 0n, deduction: 0n, earned: 0n };

// ─── Working out ───────────────────────────────────────────────────────────

// Every mark, rate and payslip of these people, in a few queries whatever their number. `basis`: also what each payslip
// was worked out from, which only telling why it differs needs, and which is large.
// ponytail: all their years; keep a per-month figure if a long history makes the pay screen slow.
async function load(tx: Tx, shopId: string, ids: string[], basis = true) {
  const facts = await factsOf(tx, shopId, ids, '1900-01-01', '9999-12-31');
  const records = new Map<string, Records>(ids.map((id) => [id, { slips: [], lines: [], settled: [] }]));
  if (ids.length === 0) return { facts, records };
  const theirs = and(eq(payslip.shopId, shopId), inArray(payslip.personId, ids));
  const columns = { ...getTableColumns(payslip), ...(!basis && { basis: sql<unknown>`null` }) };
  for (const s of await tx.select(columns).from(payslip).where(theirs).orderBy(asc(payslip.createdAt), asc(payslip.number))) records.get(s.personId)!.slips.push(s);
  const lines = await tx
    .select({ personId: payslip.personId, payslipId: payslipLine.payslipId, forPayslipId: payslipLine.forPayslipId, amount: payslipLine.amount })
    .from(payslipLine)
    .innerJoin(payslip, and(eq(payslip.shopId, payslipLine.shopId), eq(payslip.id, payslipLine.payslipId)))
    .where(and(theirs, eq(payslipLine.kind, 'correction'), isNull(payslip.undoneAt)));
  for (const l of lines) records.get(l.personId)!.lines.push({ payslipId: l.payslipId, forPayslipId: l.forPayslipId!, amount: paise(l.amount) });
  const settled = await tx.select().from(paySettled).where(and(eq(paySettled.shopId, shopId), inArray(paySettled.personId, ids))).orderBy(asc(paySettled.createdAt));
  for (const s of settled) records.get(s.personId)!.settled.push(s);
  return { facts, records };
}

const live = (r: Records) => r.slips.filter((s) => s.undoneAt === null);

/** What a payslip's days earn as the marks and pay stand now. */
const nowEarns = (f: Facts, s: Slip) => (s.kind === 'monthly' ? monthEarns(f, s.fromDay!.slice(0, 7)) : daysEarn(f, s.fromDay!, s.toDay!)).earned;

// The open differences of the payslips that count, oldest days first. A correction on an undone payslip counts no more.
function differencesOf(f: Facts, r: Records): { slip: Slip; amount: bigint }[] {
  return live(r)
    .filter((s) => s.fromDay !== null)
    .map((slip) => {
      const settled = [
        ...r.lines.filter((l) => l.forPayslipId === slip.id).map((l) => l.amount),
        ...r.settled.filter((x) => x.payslipId === slip.id && x.kind === 'advance' && x.undoneAt === null).map((x) => paise(x.amount)),
      ];
      const letGo = r.settled.filter((x) => x.payslipId === slip.id && x.kind === 'let_go' && x.undoneAt === null).map((x) => paise(x.amount));
      return { slip, amount: openDifference(nowEarns(f, slip), paise(slip.earned), settled, letGo) };
    })
    .filter((d) => d.amount !== 0n)
    .sort((a, b) => (a.slip.fromDay! < b.slip.fromDay! ? -1 : 1));
}

function whyOf(f: Facts, s: Slip): Why[] {
  const was = (s.basis as Basis).marks;
  const days = new Set([...Object.keys(was), ...[...f.marks.keys()].filter((d) => d >= s.fromDay! && d <= s.toDay!)]);
  return [...days]
    .sort()
    .map((day) => ({ day, was: was[day] ?? null, now: f.marks.get(day) ?? null }))
    .filter((w) => w.was !== w.now);
}

const periodsOf = (r: Records) =>
  live(r)
    .filter((s) => s.fromDay !== null)
    .map((s) => ({ kind: s.kind as 'monthly' | 'daily', from: s.fromDay!, to: s.toDay! }));

// The next payslip to make, with its figures. `to` cuts a daily period short.
function nextOf(f: Facts, r: Records, today: string, to?: string, seenFrom?: string | null) {
  const next = nextPeriod(f, periodsOf(r), today);
  if (!next) return { period: null, earned: null };
  if (next.kind === 'monthly') {
    const from = `${next.month}-01`;
    const end = lastOfMonth(next.month);
    const lastCounted = f.stretches
      .filter((s) => s.from <= end && (s.to === null || s.to >= from))
      .map((s) => (s.to === null || s.to > end ? end : s.to))
      .sort()
      .at(-1)!;
    return { period: { kind: 'monthly' as const, month: next.month, from, to: end, early: today < lastCounted }, earned: monthEarns(f, next.month) };
  }
  // A `to` chosen for a period that has since been taken is left aside, so that the caller can answer with the new one.
  const until = (seenFrom === undefined || seenFrom === next.from ? to : undefined) ?? next.lastTo;
  if (until < next.from || until > next.lastTo) throw refuse(`Choose a last day from ${say(next.from)} to ${say(next.lastTo)}.`);
  return { period: { kind: 'daily' as const, from: next.from, to: until, lastTo: next.lastTo }, earned: daysEarn(f, next.from, until) };
}

/** What can be confirmed next for a person the caller has checked. */
export async function nextPayOf(tx: Tx, shopId: string, personId: string, to?: string, seenFrom?: string | null) {
  const { facts, records } = await load(tx, shopId, [personId]);
  const f = facts.get(personId)!;
  const { period, earned } = nextOf(f, records.get(personId)!, await shopToday(tx, shopId), to, seenFrom);
  const corrections = differencesOf(f, records.get(personId)!).map(({ slip, amount }) => ({
    payslipId: slip.id,
    number: slip.number,
    from: slip.fromDay!,
    to: slip.toDay!,
    why: whyOf(f, slip),
    amount: money(amount),
  }));
  const figures = (await figuresOf(tx, shopId, [personId])).get(personId)!;
  return {
    period,
    facts: earned && factsOut(earned),
    corrections,
    due: money(figures.due),
    advance: money(figures.advance),
    seen: {
      from: period?.from ?? null,
      to: period?.to ?? null,
      earned: money(earned?.earned ?? 0n),
      corrections: corrections.map((c) => ({ payslipId: c.payslipId, amount: c.amount })),
    },
  };
}

// ─── Confirming ────────────────────────────────────────────────────────────

type Body = z.output<typeof payslipBody>;
type NextPay = Awaited<ReturnType<typeof nextPayOf>>;

const amounts = (cs: { payslipId: string; amount: string }[]) =>
  cs
    .map((c) => `${c.payslipId} ${c.amount}`)
    .sort()
    .join();

// The figures the person saw must still be right. Without days, only the corrections matter.
function checkSeen(next: NextPay, b: Body): void {
  const { seen } = b;
  const days = !b.correctionOnly && (seen.from !== next.seen.from || seen.to !== next.seen.to || seen.earned !== next.seen.earned);
  if (days || amounts(seen.corrections) !== amounts(next.seen.corrections)) throw new AppError('PAY_CHANGED', undefined, { next });
}

// Each correction is one of those offered, taken whole or in part.
function checkCorrections(next: NextPay, lines: Body['lines']): void {
  const used = new Set<string>();
  for (const l of lines) {
    if (l.kind !== 'correction') continue;
    const open = next.corrections.find((c) => c.payslipId === l.forPayslipId);
    if (!open) throw refuse('There is no difference to correct on that payslip. Reload the page.');
    if (used.has(l.forPayslipId)) throw refuse(`Payslip ${open.number} can be corrected once on a payslip.`);
    used.add(l.forPayslipId);
    const [amount, most] = [signed(l.amount), signed(open.amount)];
    if (amount < 0n !== most < 0n || abs(amount) > abs(most)) {
      throw refuse(`The correction for payslip ${open.number} can be ${open.amount} or a part of it.`);
    }
  }
}

const signed = (text: string) => (text.startsWith('-') ? -parseMoney(text.slice(1)) : parseMoney(text));

/**
 * Writes the payslip and its entry, and pays it if asked, out of the branch acted in (`who.branchId`). The caller checks
 * salary.view and salary.edit.
 */
export async function confirmPayslip(tx: Tx, who: Who & { branchId?: string }, personId: string, b: Body): Promise<{ id: string; paymentId?: string }> {
  const [found] = await tx.select().from(person).where(and(eq(person.shopId, who.shopId), eq(person.id, personId)));
  if (!found || !inReach(who.actor, found)) throw new AppError('NOT_FOUND');
  const numbering = await numberBranch(tx, who.shopId, found.branchId); // the branches before the person
  if (b.pay) await numberBranch(tx, who.shopId, who.branchId!);
  const p = await lockPerson(tx, who.shopId, personId, who.actor);
  if (p.branchId !== numbering.branchId) throw new AppError('STAFF_CHANGED');
  if (!mayTouchPay(who.actor, p)) throw new AppError('FORBIDDEN', 'Only the owner can confirm your own pay.');

  const next = await nextPayOf(tx, who.shopId, personId, b.correctionOnly ? undefined : b.to, b.seen.from);
  checkSeen(next, b);
  const period = b.correctionOnly ? null : next.period;
  if (!b.correctionOnly && !period) throw refuse(`There is nothing to make a payslip for yet for ${p.name}.`);
  if (period?.kind === 'monthly' && period.early && !b.early) throw new AppError('MONTH_NOT_OVER');
  checkCorrections(next, b.lines);
  if (b.correctionOnly && !b.lines.some((l) => l.kind === 'correction')) throw refuse('Take in a correction, or make the payslip for a period.');

  const kind = period?.kind ?? 'correction';
  const { facts } = await load(tx, who.shopId, [personId]);
  const f = facts.get(personId)!;
  const earned = !period ? nothing : period.kind === 'monthly' ? monthEarns(f, period.month) : daysEarn(f, period.from, period.to);
  const { rounding, total } = payslipTotal(earned.earned, b.lines.map((l) => signed(l.amount)));
  if (total < 0n) throw refuse(`This payslip would be below zero (${money(total)}). Make the deductions or corrections smaller.`);
  const takeBack = parseMoney(b.takeBack);
  const advance = parseMoney(next.advance);
  const most = advance < total ? advance : total;
  if (takeBack > most) throw refuse(`At most ${money(most)} of the advance can be taken back on this payslip.`);

  const [here] = await tx.select({ name: branch.name }).from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, p.branchId)));
  const inPeriod = (day: string) => period !== null && day >= period.from && day <= period.to;
  const basis: Basis = {
    name: p.name,
    branchName: here!.name,
    facts: factsOut(earned),
    rates: period ? f.rates.filter((r) => r === rateOn(f.rates, period.from) || inPeriod(r.from)).map(rateOut) : [],
    stretches: f.stretches,
    marks: Object.fromEntries([...f.marks].filter(([day]) => inPeriod(day)).sort()),
    advanceLeft: money(advance - takeBack),
    corrections: next.corrections
      .filter((c) => b.lines.some((l) => l.kind === 'correction' && l.forPayslipId === c.payslipId))
      .map(({ amount: _amount, ...c }) => c),
  };
  const today = await shopToday(tx, who.shopId);
  // The numbers last: the drawer of a payment made with it comes first.
  if (b.pay?.parts.some((p) => p.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId!]);
  const number = await nextNumber(tx, numbering, 'payslip', today);
  const [made] = await tx
    .insert(payslip)
    .values({
      shopId: who.shopId,
      branchId: p.branchId,
      personId,
      number,
      kind,
      fromDay: period?.from ?? null,
      toDay: period?.to ?? null,
      earned: money(earned.earned),
      rounding: money(rounding),
      total: money(total),
      takenBack: money(takeBack),
      basis,
      actor: who.actor.id,
      actorName: who.actor.name,
      createdAt: sql`clock_timestamp()`, // taken under the person's lock, so "the latest" is the one made last
    })
    .returning();
  const id = made!.id;
  if (b.lines.length > 0) {
    await tx.insert(payslipLine).values(
      b.lines.map((l, i) => ({
        shopId: who.shopId,
        payslipId: id,
        lineNo: i + 1,
        kind: l.kind,
        forPayslipId: l.kind === 'correction' ? l.forPayslipId : null,
        reason: l.reason,
        amount: l.amount,
      })),
    );
  }
  if (total - takeBack !== 0n || takeBack !== 0n) {
    await addPersonEntry(tx, { shopId: who.shopId, personId, branchId: p.branchId, kind: 'payslip', due: total - takeBack, advance: -takeBack, actor: entryBy(who), onDate: today, payslipId: id });
  }
  await log(tx, who, p.branchId, `Confirmed payslip ${number} of ${p.name} for ${periodText(made!)}.`);
  if (!b.pay) return { id };
  // In this transaction, after the payslip's entry: everything or nothing.
  return { id, paymentId: await payPerson(tx, { ...who, branchId: who.branchId! }, { personId, kind: 'pay', note: '', pay: b.pay }) };
}

// ─── Undoing, and ending a difference ──────────────────────────────────────

// The payslip's row, its branch and its person, locked in that order. Of a person out of reach: not there.
async function lockPayslip(tx: Tx, who: Who, id: string): Promise<{ slip: Slip; p: Person }> {
  const [slip] = await tx.select().from(payslip).where(and(eq(payslip.shopId, who.shopId), eq(payslip.id, id))).for('no key update');
  if (!slip) throw new AppError('NOT_FOUND');
  await numberBranch(tx, who.shopId, slip.branchId);
  const p = await lockPerson(tx, who.shopId, slip.personId, who.actor);
  if (!mayTouchPay(who.actor, p)) throw new AppError('FORBIDDEN', 'Only the owner can change your own pay.');
  return { slip, p };
}

export async function undoPayslip(tx: Tx, who: Who, id: string, reason: string): Promise<void> {
  const { slip, p } = await lockPayslip(tx, who, id);
  if (slip.undoneAt !== null) throw refuse('This payslip was already undone. Reload the page to see it.');
  const { records } = await load(tx, who.shopId, [p.id]);
  const r = records.get(p.id)!;
  const latest = live(r).at(-1)!;
  if (latest.id !== id) throw refuse(`Only the latest payslip can be undone. Undo ${latest.number} first.`);
  const settled = r.settled.find((x) => x.payslipId === id && x.undoneAt === null);
  if (settled) {
    const what = settled.kind === 'advance' ? 'was turned into an advance' : 'was let go';
    throw refuse(`A difference of this payslip ${what}. Undo that first.`);
  }
  const takeBack = paise(slip.takenBack);
  const net = paise(slip.total) - takeBack;
  const { due } = (await figuresOf(tx, who.shopId, [p.id])).get(p.id)!;
  if (due < net) throw refuse(`More was paid to ${p.name} than would be due without this payslip. Undo a payment first.`);

  await tx
    .update(payslip)
    .set({ undoneAt: sql`now()`, undoneReason: reason, undoneBy: who.actor.id })
    .where(and(eq(payslip.shopId, who.shopId), eq(payslip.id, id)));
  const [entry] = await tx
    .select({ id: personEntry.id })
    .from(personEntry)
    .where(and(eq(personEntry.shopId, who.shopId), eq(personEntry.payslipId, id), eq(personEntry.kind, 'payslip')));
  if (entry) {
    await addPersonEntry(tx, { shopId: who.shopId, personId: p.id, branchId: slip.branchId, kind: 'payslip_undone', due: -net, advance: takeBack, actor: entryBy(who), onDate: await shopToday(tx, who.shopId), payslipId: id, undoes: entry.id });
  }
  await log(tx, who, slip.branchId, `Undid payslip ${slip.number} of ${p.name} for ${periodText(slip)}.`);
}

/** Turns a payslip's open difference, or part of it, into an advance, or lets it go. */
export async function settleDifference(tx: Tx, who: Who, id: string, b: Omit<z.output<typeof payDifferenceBody>, 'requestKey'>): Promise<string> {
  const { slip, p } = await lockPayslip(tx, who, id);
  if (slip.undoneAt !== null) throw refuse('This payslip was undone, so it has no difference.');
  const { facts, records } = await load(tx, who.shopId, [p.id]);
  const open = differencesOf(facts.get(p.id)!, records.get(p.id)!).find((d) => d.slip.id === id)?.amount;
  if (open === undefined) throw refuse('There is no difference on this payslip. Reload the page.');
  const amount = signed(b.amount);
  if (b.as === 'advance' && open > 0n) throw refuse('Only money paid too much can be turned into an advance.');
  if (amount < 0n !== open < 0n || abs(amount) > abs(open)) throw refuse(`The difference is ${money(open)}: take that or a part of it.`);
  const [made] = await tx
    .insert(paySettled)
    .values({ shopId: who.shopId, personId: p.id, payslipId: id, kind: b.as, amount: b.amount, reason: b.reason, actor: who.actor.id, actorName: who.actor.name, createdAt: sql`clock_timestamp()` })
    .returning({ id: paySettled.id });
  if (b.as === 'advance') {
    await addPersonEntry(tx, { shopId: who.shopId, personId: p.id, branchId: slip.branchId, kind: 'overpaid', due: 0n, advance: -amount, actor: entryBy(who), onDate: await shopToday(tx, who.shopId), settledId: made!.id });
  }
  const what = b.as === 'advance' ? 'Turned a difference into an advance' : 'Let go a difference';
  await log(tx, who, slip.branchId, `${what} on payslip ${slip.number} of ${p.name} for ${periodText(slip)}.`);
  return made!.id;
}

/** Undoes a difference that was ended, and returns its payslip's id. */
export async function undoSettled(tx: Tx, who: Who, settledId: string, reason: string): Promise<string> {
  const row = () => tx.select().from(paySettled).where(and(eq(paySettled.shopId, who.shopId), eq(paySettled.id, settledId)));
  const [found] = await row();
  if (!found) throw new AppError('NOT_FOUND');
  const { slip, p } = await lockPayslip(tx, who, found.payslipId);
  const [s] = await row(); // as it is under the person's lock
  if (s!.undoneAt !== null) throw refuse('This was already undone. Reload the page to see it.');
  if (s!.kind === 'advance') {
    const amount = paise(s!.amount); // below zero: the advance grew by this much
    const { advance } = (await figuresOf(tx, who.shopId, [p.id])).get(p.id)!;
    if (advance < -amount) {
      throw await advanceGone(tx, who.shopId, p.id, sql`(select created_at from pay_settled where id = ${settledId}::uuid)`);
    }
    const [entry] = await tx.select({ id: personEntry.id }).from(personEntry).where(and(eq(personEntry.shopId, who.shopId), eq(personEntry.settledId, settledId), eq(personEntry.kind, 'overpaid')));
    await addPersonEntry(tx, { shopId: who.shopId, personId: p.id, branchId: slip.branchId, kind: 'overpaid_undone', due: 0n, advance: amount, actor: entryBy(who), onDate: await shopToday(tx, who.shopId), settledId, undoes: entry!.id, note: reason });
  }
  await tx.update(paySettled).set({ undoneAt: sql`now()`, undoneReason: reason }).where(and(eq(paySettled.shopId, who.shopId), eq(paySettled.id, settledId)));
  const what = s!.kind === 'advance' ? 'turning a difference into an advance' : 'letting a difference go';
  await log(tx, who, slip.branchId, `Undid ${what} on payslip ${slip.number} of ${p.name}.`);
  return slip.id;
}

// ─── Reading ───────────────────────────────────────────────────────────────

export async function payslipOf(tx: Tx, shopId: string, reader: Actor, id: string): Promise<Stored> {
  const [row] = await tx
    .select({ s: payslip, branchId: person.branchId, branch: { name: branch.name, address: branch.address, phone: branch.phone }, at: sql<string>`${utc(sql`${payslip.createdAt}`)}`, undoneAt: sql<string | null>`${utc(sql`${payslip.undoneAt}`)}`, undoneBy: appUser.name })
    .from(payslip)
    .innerJoin(person, and(eq(person.shopId, payslip.shopId), eq(person.id, payslip.personId)))
    .innerJoin(branch, and(eq(branch.shopId, payslip.shopId), eq(branch.id, payslip.branchId)))
    .leftJoin(appUser, and(eq(appUser.shopId, payslip.shopId), eq(appUser.id, payslip.undoneBy)))
    .where(and(eq(payslip.shopId, shopId), eq(payslip.id, id)));
  if (!row || !inReach(reader, row)) throw new AppError('NOT_FOUND');
  const { s } = row;
  const { stretches: _stretches, ...basis } = s.basis as Basis;
  const lines = await tx.select().from(payslipLine).where(and(eq(payslipLine.shopId, shopId), eq(payslipLine.payslipId, id))).orderBy(asc(payslipLine.lineNo));
  const later = await tx
    .select({ payslipId: payslip.id, number: payslip.number, amount: payslipLine.amount })
    .from(payslipLine)
    .innerJoin(payslip, and(eq(payslip.shopId, payslipLine.shopId), eq(payslip.id, payslipLine.payslipId)))
    .where(and(eq(payslipLine.shopId, shopId), eq(payslipLine.forPayslipId, id), isNull(payslip.undoneAt)))
    .orderBy(asc(payslip.createdAt));
  const settled = await tx.select().from(paySettled).where(and(eq(paySettled.shopId, shopId), eq(paySettled.payslipId, id))).orderBy(asc(paySettled.createdAt));
  // The oldest payslips are paid first: what is still due belongs to the newest ones.
  const { rows } = await tx.execute<{ newer: string }>(sql`
    select coalesce(sum(total - taken_back), 0)::text as newer from payslip
    where shop_id = ${shopId}::uuid and person_id = ${s.personId}::uuid and undone_at is null
      and created_at > (select created_at from payslip where id = ${id}::uuid)`);
  const toPay = paise(s.total) - paise(s.takenBack);
  const left = (await figuresOf(tx, shopId, [s.personId])).get(s.personId)!.due - paise(rows[0]!.newer);
  const paid = s.undoneAt !== null ? 0n : toPay - (left < 0n ? 0n : left > toPay ? toPay : left);
  return {
    ...basis,
    branch: { name: row.branch.name, address: row.branch.address ?? '', phone: row.branch.phone ?? '' },
    id,
    number: s.number,
    kind: s.kind as Stored['kind'],
    personId: s.personId,
    from: s.fromDay,
    to: s.toDay,
    madeAt: row.at,
    madeBy: s.actorName,
    lines: lines.map((l) => ({
      kind: l.kind as Stored['lines'][number]['kind'],
      forPayslipId: l.forPayslipId,
      number: basis.corrections.find((c) => c.payslipId === l.forPayslipId)?.number ?? null,
      reason: l.reason,
      amount: money(paise(l.amount)),
    })),
    rounding: money(paise(s.rounding)),
    total: money(paise(s.total)),
    takenBack: money(paise(s.takenBack)),
    toPay: money(toPay),
    paid: money(paid),
    undone: row.undoneAt === null ? null : { at: row.undoneAt, reason: s.undoneReason, by: row.undoneBy },
    later: later.map((l) => ({ ...l, amount: money(paise(l.amount)) })),
    settled: settled.map((x) => ({
      id: x.id,
      kind: x.kind as 'advance' | 'let_go',
      amount: money(paise(x.amount)),
      reason: x.reason,
      by: x.actorName,
      at: x.createdAt.toISOString(),
      undone: x.undoneAt !== null,
    })),
  };
}

// The unmarked days of a month, up to today.
function unmarkedIn(f: Facts, month: string, today: string): { counted: string[]; unmarked: number } {
  const end = lastOfMonth(month);
  const counted: string[] = [];
  let unmarked = 0;
  for (let n = 1; n <= Number(end.slice(8)); n++) {
    const day = `${month}-${String(n).padStart(2, '0')}`;
    if (!rateOn(f.rates, day) || !f.stretches.some((s) => s.from <= day && (s.to === null || day <= s.to))) continue;
    counted.push(day);
    if (day <= today && !f.marks.has(day)) unmarked++;
  }
  return { counted, unmarked };
}

/** Everyone of the reader's branches with pay in the month. */
export async function payMonth(tx: Tx, shopId: string, reader: Actor, month: string) {
  const today = await shopToday(tx, shopId);
  const [{ timezone }] = (await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId))) as [{ timezone: string }];
  if (month > today.slice(0, 7)) throw refuse('Choose this month or an earlier one.');
  const all = await tx.select().from(person).where(eq(person.shopId, shopId)).orderBy(sql`lower(${person.name}) collate "und-x-icu"`, person.id);
  const theirs = all.filter((p) => inReach(reader, p));
  const ids = theirs.map((p) => p.id);
  const { facts, records } = await load(tx, shopId, ids, false);
  const branches = new Map((await tx.select({ id: branch.id, name: branch.name }).from(branch).where(eq(branch.shopId, shopId))).map((b) => [b.id, b.name]));
  const figures = await figuresOf(tx, shopId, ids);
  const payments = ids.length
    ? await tx
        .select({ personId: staffPayment.personId, amount: sql<string>`sum(${staffPayment.amount})::text` })
        .from(staffPayment)
        .where(
          and(
            eq(staffPayment.shopId, shopId),
            inArray(staffPayment.personId, ids),
            eq(staffPayment.kind, 'pay'),
            isNull(staffPayment.undoneAt),
            sql`to_char(${staffPayment.paidOn}, 'YYYY-MM') = ${month}`,
          ),
        )
        .groupBy(staffPayment.personId)
    : [];
  const paid = new Map(payments.map((x) => [x.personId, paise(x.amount)]));

  const totals = { earned: 0n, takenBack: 0n, paid: 0n, due: 0n, advance: 0n, difference: 0n };
  const rows = theirs.flatMap((p) => {
    const f = facts.get(p.id)!;
    const r = records.get(p.id)!;
    const slips = live(r).filter((s) => slipMonth(timezone, s.toDay, s.createdAt) === month);
    const monthly = slips.find((s) => s.kind === 'monthly');
    const { counted, unmarked } = unmarkedIn(f, month, today);
    const next = nextPeriod(f, periodsOf(r), today);
    const differences = differencesOf(f, r);
    const figure = figures.get(p.id)!;
    const left = f.stretches.every((s) => s.to !== null) && f.stretches.some((s) => s.from <= lastOfMonth(month));
    const open =
      left && (differences.length > 0 || figure.due !== 0n || figure.advance !== 0n || (next !== null && (next.kind === 'monthly' ? next.month : next.from.slice(0, 7)) <= month));
    // Money or a payslip keeps them in the month, also without a counted day (the last pay, after they left), and so
    // does what is still open with someone who left.
    if (slips.length === 0 && !paid.has(p.id) && counted.length === 0 && !open) return [];
    const rate = rateOn(f.rates, counted.at(-1) ?? lastOfMonth(month));
    const kind = monthly || rate?.kind !== 'daily' ? ('monthly' as const) : ('daily' as const);
    const own = {
      earned: monthly ? paise(monthly.earned) : (kind === 'monthly' ? monthEarns(f, month) : daysEarn(f, `${month}-01`, lastOfMonth(month))).earned,
      takenBack: sum(slips.map((s) => paise(s.takenBack))),
      paid: paid.get(p.id) ?? 0n,
      ...figure,
      difference: sum(differences.map((d) => d.amount)),
    };
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += own[k];
    return [
      {
        id: p.id,
        name: p.name,
        branchName: branches.get(p.branchId)!,
        phone: p.phone,
        kind,
        unmarked,
        left,
        differences: differences.length,
        mayTouchPay: mayTouchPay(reader, p),
        payslips: slips.map((s) => ({ id: s.id, number: s.number, from: s.fromDay, to: s.toDay })),
        next,
        ...textOf(own),
      },
    ];
  });
  return { people: rows, totals: textOf(totals) };
}

const textOf = (x: Record<'earned' | 'takenBack' | 'paid' | 'due' | 'advance' | 'difference', bigint>) => ({
  earned: money(x.earned),
  takenBack: money(x.takenBack),
  paid: money(x.paid),
  due: money(x.due),
  advance: money(x.advance),
  difference: money(x.difference),
});
