// Thousands of marks, pay changes, payslips, corrections, payments, advances and their undos through the routes, for
// eight people over fourteen months. The test keeps its own record of what it did and, after every 50 steps, holds the
// database and the answers against it. Only monthEarns and daysEarn are shared with the code under test (they have their
// own tests). Today is pinned, so a seed gives the same run on any day.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { formatSignedMoney, parseMoney } from '../src/shared/decimal.ts';
import { daysEarn, monthEarns, type Facts, type Mark, type Rate } from '../src/shared/pay.ts';
import { billShop, ok, q, type Body, type Kit } from './bill-kit.ts';
import type { Reply } from './helpers.ts';

const SEED = 20261226;
const STEPS = 2000;
const EVERY = 50;
const TODAY = '2025-03-10'; // the fourteen months before it hold a leap February

let app: App;
let k: Kit;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T06:00:00Z`));
  app = await buildApp();
  k = await billShop(app);
});
afterAll(async () => {
  vi.useRealTimers();
  await app?.close();
  await closeDb();
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
const chance = (p: number) => rng() < p;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const signed = (t: string) => (t.startsWith('-') ? -parseMoney(t.slice(1)) : parseMoney(t));
const money = formatSignedMoney;
const abs = (x: bigint) => (x < 0n ? -x : x);
const sum = (xs: bigint[]) => xs.reduce((a, x) => a + x, 0n);
/** Some or all of an amount, in paise, keeping its sign. */
const partOf = (x: bigint) => (chance(0.6) ? x : (x < 0n ? -1n : 1n) * BigInt(int(1, Number(abs(x)))));
const upTo = (most: bigint) => (most <= 0n ? 0n : BigInt(int(1, Number(most))));

// ─── What the test knows ───────────────────────────────────────────────────

type Stay = { from: string; to: string | null };
type Slip = {
  id: string; kind: 'monthly' | 'daily' | 'correction'; from: string | null; to: string | null;
  earned: bigint; total: bigint; takenBack: bigint; corrections: { of: string; amount: bigint }[]; undone: boolean; stored: unknown;
};
type Settled = { id: string; of: string; as: 'advance' | 'let_go'; amount: bigint; undone: boolean };
type Payment = { id: string; kind: 'pay' | 'advance' | 'back'; amount: bigint; toAdvance: bigint; cash: bigint; upi: bigint; undone: boolean };
type Person = {
  id: string; name: string; rates: Map<string, Rate>; stretches: Stay[]; marks: Map<string, Mark>;
  due: bigint; advance: bigint; slips: Slip[]; settled: Settled[]; payments: Payment[]; letGone: { id: string; amount: bigint; undone: boolean }[];
};
const people: Person[] = [];

const factsOf = (p: Person): Facts => ({ rates: [...p.rates.values()], stretches: p.stretches, marks: p.marks });
const liveSlips = (p: Person) => p.slips.filter((s) => !s.undone);
const earnsNow = (p: Person, s: Slip) => (s.kind === 'monthly' ? monthEarns(factsOf(p), s.from!.slice(0, 7)) : daysEarn(factsOf(p), s.from!, s.to!)).earned;

/** What each live payslip still differs by: what its days earn now, less what it paid, took in since and turned into an advance; less what was let go, that way only. */
function openOf(p: Person): { slip: Slip; amount: bigint }[] {
  return liveSlips(p)
    .filter((s) => s.from !== null)
    .flatMap((slip) => {
      const taken = sum(liveSlips(p).flatMap((s) => s.corrections.filter((c) => c.of === slip.id).map((c) => c.amount)));
      const own = p.settled.filter((x) => x.of === slip.id && !x.undone);
      const raw = earnsNow(p, slip) - slip.earned - taken - sum(own.filter((x) => x.as === 'advance').map((x) => x.amount));
      const gone = sum(own.filter((x) => x.as === 'let_go' && x.amount < 0n === raw < 0n).map((x) => x.amount));
      const rest = raw - gone;
      const amount = raw > 0n ? (rest > 0n ? rest : 0n) : raw < 0n && rest < 0n ? rest : 0n;
      return amount === 0n ? [] : [{ slip, amount }];
    });
}
const offered = (p: Person) => openOf(p).map((d) => `${d.slip.id} ${money(d.amount)}`).sort();

// The first day that counts and is on no live payslip; by the month, the period starts on the 1st.
function firstOpen(p: Person): string | null {
  for (let day = p.stretches[0]!.from; day <= TODAY; day = addDays(day, 1)) {
    const rate = [...p.rates.values()].filter((r) => r.from <= day).sort((a, b) => (a.from < b.from ? -1 : 1)).at(-1);
    if (!rate || !p.stretches.some((s) => s.from <= day && (s.to === null || day <= s.to))) continue;
    if (liveSlips(p).some((s) => s.from !== null && s.from <= day && day <= s.to!)) continue;
    return rate.kind === 'monthly' ? `${day.slice(0, 7)}-01` : day;
  }
  return null;
}

// ─── Running ───────────────────────────────────────────────────────────────

const done: Record<string, number> = {};
const refusals: Record<string, number> = {};
const said = new Set<string>();
let step = 0;
const where = () => `seed ${SEED}, step ${step}`;
const count = (name: string, n = 1) => (done[name] = (done[name] ?? 0) + n);

/** The answer's body, or null for a refusal the design asks for. A stale screen can't happen one step at a time, and a figure below zero means a check is missing. */
function answer(name: string, r: Reply): Body | null {
  if (r.statusCode < 300) {
    count(name);
    return r.body ? (JSON.parse(r.body) as Body) : {};
  }
  const error = r.statusCode < 500 ? (JSON.parse(r.body) as Body).error : null;
  const bug = !error || ['PAY_CHANGED', 'STAFF_CHANGED', 'ATTENDANCE_CHANGED', 'NOT_FOUND', 'FORBIDDEN'].includes(error.code) || /below zero”|Check|invalid/i.test(error.message);
  if (bug) throw new Error(`${where()}, ${name}: ${r.statusCode} ${r.body}`);
  refusals[`${name}: ${error.code}`] = (refusals[`${name}: ${error.code}`] ?? 0) + 1;
  said.add(`${name}: ${String(error.message).replace(/[0-9][0-9,./-]*/g, '#')}`);
  return null;
}

const key = () => randomUUID();
const post = (url: string, body: Body) => k.owner.post(url, { requestKey: key(), ...body }, k.at());
const nextOf = async (p: Person, query = '') => ok(await k.owner.get(`/pay/people/${p.id}/next${query}`));

/** The corrections offered are what the test works out. */
function checkOffered(p: Person, next: Body): void {
  expect((next.corrections as Body[]).map((c) => `${c.payslipId} ${c.amount}`).sort(), `${where()}: what ${p.name} is offered`).toEqual(offered(p));
}

async function setMark(p: Person, day: string, mark: Mark | null): Promise<void> {
  const was = p.marks.get(day);
  const marks = [{ personId: p.id, mark, was: was ? { mark: was, note: '' } : null }];
  if (answer('mark', await k.owner.put('/attendance/day', { date: day, marks }, k.at()))) {
    if (mark) p.marks.set(day, mark);
    else p.marks.delete(day);
  }
}

const someMark = (): Mark => pick(['present', 'present', 'present', 'off', 'off', 'half', 'holiday'] as const);

// Mostly on days already on a payslip, so that there are differences.
async function markDays(p: Person): Promise<void> {
  const slip = chance(0.85) ? liveSlips(p).filter((s) => s.from !== null) : [];
  const [from, to] = slip.length > 0 ? ((s) => [s.from!, s.to!] as const)(pick(slip)) : [p.stretches[0]!.from, TODAY];
  for (let n = int(1, 3); n > 0; n--) {
    const day = addDays(from, int(0, Math.round((Date.parse(to < TODAY ? to : TODAY) - Date.parse(from)) / 86_400_000)));
    if (day <= TODAY) await setMark(p, day, chance(0.1) ? null : someMark());
  }
}

const terms = (kind: 'monthly' | 'daily') => ({
  kind,
  amount: kind === 'monthly' ? String(int(60, 200) * 100) : String(int(8, 30) * 50),
  daysOff: kind === 'monthly' ? String(int(0, 8) / 2) : '0',
  holidaysPaid: kind === 'monthly' || chance(0.5),
});
const rateIn = (from: string, t: ReturnType<typeof terms>): Rate => ({
  from, kind: t.kind, amount: parseMoney(t.amount), daysOff: BigInt(Math.round(Number(t.daysOff) * 2)), holidaysPaid: t.holidaysPaid,
});

async function setRate(p: Person): Promise<void> {
  const day = addDays(TODAY, -int(0, 200));
  const before = [...p.rates.values()].filter((r) => r.from <= day).sort((a, b) => (a.from < b.from ? -1 : 1)).at(-1);
  const change = chance(0.2);
  const from = change || chance(0.3) ? `${day.slice(0, 7)}-01` : day;
  const kind = (before ?? [...p.rates.values()][0]!).kind;
  const t = terms(change ? (kind === 'monthly' ? 'daily' : 'monthly') : kind);
  if (answer('pay rate', await k.owner.put(`/people/${p.id}/rates`, { from, ...t }, k.at()))) p.rates.set(from, rateIn(from, t));
}

async function dropRate(p: Person): Promise<void> {
  const from = pick([...p.rates.keys()]);
  if (p.rates.size > 1 && answer('pay rate removed', await k.owner.del(`/people/${p.id}/rates/${from}`, k.at()))) p.rates.delete(from);
}

async function leave(p: Person): Promise<void> {
  const latest = p.stretches.at(-1)!;
  if (latest.to !== null) return;
  const early = addDays(TODAY, -int(0, 25));
  const lastDay = early < latest.from ? latest.from : early;
  if (lastDay > TODAY) return;
  for (const day of [...p.marks.keys()].filter((d) => d > lastDay)) await setMark(p, day, null);
  if (answer('left', await k.owner.post(`/people/${p.id}/left`, { lastDay }, k.at()))) latest.to = lastDay;
}

async function comeBack(p: Person): Promise<void> {
  const latest = p.stretches.at(-1)!;
  if (latest.to === null) return;
  const firstDay = addDays(latest.to, int(1, 8));
  if (answer('came back', await k.owner.post(`/people/${p.id}/back`, { firstDay }, k.at()))) p.stretches.push({ from: firstDay, to: null });
}

const parts = (amount: bigint) => {
  const cash = chance(0.6) ? amount : chance(0.5) ? 0n : upTo(amount);
  const list = [['cash', cash], ['upi', amount - cash]] as const;
  return { cash, upi: amount - cash, parts: list.filter(([, a]) => a > 0n).map(([way, a]) => ({ way, accountId: null, amount: money(a) })) };
};
const day = () => addDays(TODAY, -int(0, 30));

/** What a payment does to the two figures, and the record of it. */
function paid(p: Person, id: string, kind: Payment['kind'], amount: bigint, split: { cash: bigint; upi: bigint }): void {
  const toAdvance = kind === 'pay' && amount > p.due ? amount - p.due : 0n;
  if (kind === 'pay') p.due -= amount - toAdvance;
  p.advance += kind === 'pay' ? toAdvance : kind === 'advance' ? amount : -amount;
  p.payments.push({ id, kind, amount, toAdvance, cash: split.cash, upi: split.upi, undone: false });
}

async function confirm(p: Person, correctionOnly: boolean): Promise<void> {
  const name = correctionOnly ? 'corrections payslip' : 'payslip';
  let next = await nextOf(p);
  expect(next.period?.from ?? null, `${where()}: where ${p.name}'s next period starts`).toBe(firstOpen(p));
  if (next.period?.kind === 'daily' && chance(0.8)) {
    const to = addDays(next.period.from, int(0, 50));
    if (to < next.period.lastTo) next = await nextOf(p, `?to=${to}`);
  }
  checkOffered(p, next);
  if (correctionOnly ? next.corrections.length === 0 : !next.period) return;
  const period = correctionOnly ? null : next.period;

  // Its days' pay is what the test's own marks and rates give.
  const earned = !period ? 0n : (period.kind === 'monthly' ? monthEarns(factsOf(p), period.month) : daysEarn(factsOf(p), period.from, period.to)).earned;
  if (period) expect(next.seen.earned, `${where()}: what ${p.name} earned`).toBe(money(earned));

  const corrections = openOf(p)
    .filter(() => correctionOnly || chance(0.7))
    .map((d) => ({ of: d.slip.id, amount: partOf(d.amount) }));
  const lines: Body[] = corrections.map((c) => ({ kind: 'correction', forPayslipId: c.of, amount: money(c.amount) }));
  if (chance(0.2)) lines.push({ kind: 'extra', reason: 'Bonus', amount: money(BigInt(int(1, 100_000))) });
  if (chance(0.15)) lines.push({ kind: 'deduction', reason: 'Broken', amount: money(-BigInt(int(1, 50_000))) });
  const raw = earned + sum(lines.map((l) => signed(l.amount)));
  const total = ((raw + 50n) / 100n) * 100n; // half up to the rupee; below zero is refused anyway
  const most = total < 0n ? 0n : p.advance < total ? p.advance : total;
  const takeBack = chance(0.5) ? most : chance(0.5) ? 0n : upTo(most);
  const dueAfter = p.due + total - takeBack;
  let pay: (ReturnType<typeof parts> & { amount: bigint }) | null = null;
  if (dueAfter > 0n && chance(0.3)) {
    const amount = chance(0.6) ? dueAfter : chance(0.8) ? upTo(dueAfter) : dueAfter + BigInt(int(1, 100_000));
    pay = { amount, ...parts(amount) };
  }

  const made = answer(name, await post(`/pay/people/${p.id}/payslips`, {
    seen: next.seen,
    lines,
    takeBack: money(takeBack),
    correctionOnly,
    early: chance(0.9),
    ...(period?.kind === 'daily' && { to: period.to }),
    ...(pay && { pay: { amount: money(pay.amount), date: day(), parts: pay.parts, anyway: true, bigAdvance: true } }),
  }));
  if (!made) return;
  expect([made.total, made.takenBack, made.from, made.to], `${where()}: ${p.name}'s payslip`).toEqual([money(total), money(takeBack), period?.from ?? null, period?.to ?? null]);
  if (period?.kind === 'monthly' && period.early) count('early payslip');
  if (corrections.length > 0) count('correction taken in', corrections.length);
  if (corrections.some((c) => c.amount < 0n)) count('correction against them');
  const [stored] = await q(`${STORED} where p.id = $1`, [made.id]);
  p.slips.push({ id: made.id, kind: made.kind, from: made.from, to: made.to, earned, total, takenBack: takeBack, corrections, undone: false, stored: stored });
  p.due += total - takeBack;
  p.advance -= takeBack;
  if (pay) {
    count('paid with a payslip');
    paid(p, made.payment.id, 'pay', pay.amount, pay);
  }
}

// Someone paid by the month catches up with the running month once. So that it is made early again and again, that
// payslip is undone here, after what stands in the way: its ended differences and the payments made since.
async function thisMonthAgain(): Promise<void> {
  const monthly = people.filter((p) => [...p.rates.values()].sort((a, b) => (a.from < b.from ? -1 : 1)).at(-1)!.kind === 'monthly');
  if (monthly.length === 0) return;
  const p = pick(monthly);
  const latest = liveSlips(p).at(-1);
  if (latest?.kind === 'monthly' && latest.from!.startsWith(TODAY.slice(0, 7))) {
    for (const x of p.settled.filter((x) => x.of === latest.id && !x.undone)) await undoSettled({ p, x });
    for (const x of p.payments.filter((x) => x.kind === 'pay' && !x.undone).reverse()) {
      if (p.due >= latest.total - latest.takenBack) break;
      await undoPayment({ p, x });
    }
    await undoPayslip(p, latest);
  }
  await comeBack(p); // only someone still here can be paid early
  await confirm(p, false);
}

async function undoPayslip(p: Person, chosen?: Slip): Promise<void> {
  const live = liveSlips(p);
  if (live.length === 0) return;
  const slip = chosen ?? (chance(0.9) ? live.at(-1)! : pick(live));
  if (!answer('undo payslip', await post(`/pay/payslips/${slip.id}/undo`, { reason: 'No' }))) return;
  expect(slip, `${where()}: not the latest was undone`).toBe(live.at(-1));
  slip.undone = true;
  p.due -= slip.total - slip.takenBack;
  p.advance += slip.takenBack;
}

async function settle(as: Settled['as']): Promise<void> {
  const all = people.flatMap((p) => openOf(p).filter((d) => as === 'let_go' || d.amount < 0n || chance(0.05)).map((d) => ({ p, ...d })));
  if (all.length === 0) return;
  const { p, slip, amount: open } = pick(all);
  const amount = partOf(open);
  const name = as === 'advance' ? 'difference into advance' : 'difference let go';
  const made = answer(name, await post(`/pay/payslips/${slip.id}/difference`, { as, amount: money(amount), reason: 'Agreed' }));
  if (!made) return;
  p.settled.push({ id: made.settledId, of: slip.id, as, amount, undone: false });
  if (as === 'advance') p.advance -= amount;
}

async function undoSettled(chosen?: { p: Person; x: Settled }): Promise<void> {
  const all = people.flatMap((p) => p.settled.filter((x) => !x.undone).map((x) => ({ p, x })));
  if (all.length === 0) return;
  const { p, x } = chosen ?? pick(all);
  if (!answer('undo difference', await post(`/pay/settled/${x.id}/undo`, { reason: 'No' }))) return;
  x.undone = true;
  if (x.as === 'advance') p.advance += x.amount;
}

async function payment(p: Person, kind: Payment['kind']): Promise<void> {
  const most = kind === 'pay' ? p.due : p.advance;
  const amount =
    kind === 'advance' ? BigInt(int(1, 500_000)) : most === 0n || chance(0.1) ? most + BigInt(int(1, 100_000)) : chance(0.5) ? most : upTo(most);
  const split = parts(amount);
  const made = answer(kind, await post(`/pay/people/${p.id}/payments`, { kind, amount: money(amount), date: day(), parts: split.parts, anyway: true, bigAdvance: chance(0.9) }));
  if (made) paid(p, made.id, kind, amount, split);
}

async function undoPayment(chosen?: { p: Person; x: Payment }): Promise<void> {
  const all = people.flatMap((p) => p.payments.filter((x) => !x.undone).map((x) => ({ p, x })));
  if (all.length === 0) return;
  // The newer ones: an advance taken back since can't be undone.
  const { p, x } = chosen ?? (chance(0.6) ? pick(all.slice(-10)) : pick(all));
  if (!answer('undo payment', await post(`/pay/payments/${x.id}/undo`, { reason: 'No' }))) return;
  x.undone = true;
  if (x.kind === 'pay') p.due += x.amount - x.toAdvance;
  p.advance -= x.kind === 'pay' ? x.toAdvance : x.kind === 'advance' ? x.amount : -x.amount;
}

async function letGo(): Promise<void> {
  const all = people.filter((p) => p.advance > 0n);
  const p = all.length > 0 && chance(0.95) ? pick(all) : pick(people);
  const amount = p.advance > 0n ? upTo(p.advance) : 100n;
  const made = answer('advance let go', await post(`/pay/people/${p.id}/let-go`, { amount: money(amount), reason: 'Gone' }));
  if (!made) return;
  p.letGone.push({ id: made.id, amount, undone: false });
  p.advance -= amount;
}

async function undoLetGo(): Promise<void> {
  const all = people.flatMap((p) => p.letGone.filter((x) => !x.undone).map((x) => ({ p, x })));
  if (all.length === 0) return;
  const { p, x } = pick(all);
  if (!answer('undo let go', await post(`/pay/entries/${x.id}/undo`, { reason: 'No' }))) return;
  x.undone = true;
  p.advance += x.amount;
}

const OPS: [weight: number, run: () => Promise<void>][] = [
  [17, () => markDays(pick(people))],
  [4, () => setRate(pick(people))],
  [1, () => dropRate(pick(people))],
  [2, () => leave(pick(people))],
  [3, () => comeBack(pick(people))],
  [20, () => confirm(pick(people), false)],
  [6, () => confirm(pick(people), true)],
  [7, () => thisMonthAgain()],
  [11, () => undoPayslip(pick(people))],
  [5, () => settle('advance')],
  [5, () => settle('let_go')],
  [6, () => undoSettled()],
  [5, () => payment(pick(people), 'pay')],
  [5, () => payment(pick(people), 'advance')],
  [3, () => payment(pick(people), 'back')],
  [4, () => letGo()],
  [4, () => undoLetGo()],
  [6, () => undoPayment()],
];
const WEIGHT = OPS.reduce((n, o) => n + o[0], 0);

// ─── The checks ────────────────────────────────────────────────────────────

const STORED = `select to_jsonb(p) - '{undone_at,undone_reason,undone_by}'::text[] as slip,
  (select jsonb_agg(to_jsonb(l) order by l.line_no) from payslip_line l where l.shop_id = p.shop_id and l.payslip_id = p.id) as lines from payslip p`;

async function check(): Promise<void> {
  const at = where();
  const figures = await q('select person_id as id, sum(due)::numeric(20,2)::text as due, sum(advance)::numeric(20,2)::text as advance from person_entry group by person_id');
  const shown = [...ok(await k.owner.get('/people')).people, ...ok(await k.owner.get('/people?left=true')).people] as Body[];
  for (const p of people) {
    const own = [money(p.due), money(p.advance)];
    expect(p.due >= 0n && p.advance >= 0n, `${at}: ${p.name} is below zero`).toBe(true);
    const e = figures.find((f) => f.id === p.id);
    expect([e?.due ?? '0.00', e?.advance ?? '0.00'], `${at}: ${p.name}'s entries`).toEqual(own);
    const s = shown.find((x) => x.id === p.id)!;
    expect([s.due, s.advance], `${at}: ${p.name}'s figures as shown`).toEqual(own);
    checkOffered(p, await nextOf(p));
  }

  // Every payment has its cash book lines, which come to nothing once undone, and the drawer and the bank their sums.
  const payments = people.flatMap((p) => p.payments);
  const lines = await q(`select staff_payment_id as id, account_id is null as drawer, sum(amount)::numeric(20,2)::text as n, count(*)::int as lines
    from cash_line where staff_payment_id is not null group by 1, 2`);
  const by = new Map(lines.map((l) => [`${l.id} ${l.drawer}`, l]));
  let [drawer, bank] = [0n, 0n];
  for (const x of payments) {
    for (const [isDrawer, part] of [[true, x.cash], [false, x.upi]] as const) {
      const line = by.get(`${x.id} ${isDrawer}`);
      const moved = x.undone ? 0n : x.kind === 'back' ? part : -part;
      expect([line?.n ?? null, line?.lines ?? 0], `${at}: the lines of payment ${x.id}`).toEqual(part === 0n ? [null, 0] : [money(moved), x.undone ? 2 : 1]);
      if (isDrawer) drawer += moved;
      else bank += moved;
    }
  }
  const [all] = await q(`select coalesce(sum(amount) filter (where account_id is null), 0)::numeric(20,2)::text as drawer,
    coalesce(sum(amount) filter (where account_id is not null), 0)::numeric(20,2)::text as bank, (select count(*)::int from staff_payment) as payments from cash_line`);
  expect(all, `${at}: the drawer and the bank`).toEqual({ drawer: money(drawer), bank: money(bank), payments: payments.length });

  const twice = await q(`select p.person_id, d::date::text as day from payslip p, generate_series(p.from_day, p.to_day, interval '1 day') d
    where p.undone_at is null group by 1, 2 having count(*) > 1`);
  expect(twice, `${at}: a day on two payslips`).toEqual([]);

  const stored = new Map((await q(STORED)).map((r) => [r.slip.id as string, r]));
  const slips = people.flatMap((p) => p.slips);
  expect(stored.size, `${at}: payslips`).toBe(slips.length);
  for (const s of slips) expect(stored.get(s.id), `${at}: a stored payslip changed`).toEqual(s.stored);
}

// ─── The run ───────────────────────────────────────────────────────────────

/** Eight people, four of each kind, who started some fourteen months ago, with most days marked. */
async function seed(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const kind = i % 2 === 0 ? ('monthly' as const) : ('daily' as const);
    const t = terms(kind);
    const from = addDays('2024-02-01', i < 6 ? 0 : int(1, 20));
    const name = `Person ${i + 1}`;
    const opening = i < 4 ? { due: String(int(0, 50) * 100), advance: String(int(0, 50) * 100), onDate: from } : undefined;
    const { id } = ok(await post('/people', { name, branchId: k.shop.branchId, firstDay: from, rate: t, ...(opening && { opening }) }), 201);
    const marks = new Map<string, Mark>();
    for (let d = from; d <= TODAY; d = addDays(d, 1)) if (chance(0.85)) marks.set(d, someMark());
    await q(
      `insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name)
       select $1, $2, d, $3, m, 'x' from unnest($4::date[], $5::text[]) as t(d, m)`,
      [k.shop.shopId, id, k.shop.branchId, [...marks.keys()], [...marks.values()]],
    );
    people.push({
      id, name, rates: new Map([[from, rateIn(from, t)]]), stretches: [{ from, to: null }], marks,
      due: opening ? parseMoney(opening.due) : 0n, advance: opening ? parseMoney(opening.advance) : 0n,
      slips: [], settled: [], payments: [], letGone: [],
    });
  }
}

describe('random marking, confirming, paying and undoing', () => {
  it(`keeps every figure right (seed ${SEED}, ${STEPS} steps)`, { timeout: 300_000 }, async () => {
    await seed();
    await check();
    for (step = 1; step <= STEPS; step++) {
      let r = rng() * WEIGHT;
      await OPS.find((o) => (r -= o[0]) < 0)![1]();
      if (step % EVERY === 0) await check();
    }
    console.log({ seed: SEED, steps: STEPS, done, refusals });
    console.log([...said].sort().join('\n'));
    for (const name of [
      'undo payslip', 'undo payment', 'undo difference', 'undo let go', 'correction taken in', 'corrections payslip',
      'difference let go', 'difference into advance', 'advance let go', 'early payslip',
    ]) {
      expect(done[name] ?? 0, `${name} hardly happened`).toBeGreaterThanOrEqual(20);
    }
  });
});
