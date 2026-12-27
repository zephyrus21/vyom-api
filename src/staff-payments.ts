// Paying staff, giving advances, taking them back and letting them go, and undoing each. The money is written as an
// expense's is (expenses.ts). The lock order is the request key, the payment's row, the branch (key share), the person,
// the drawer, the number counter last.
import { and, eq, inArray, sql } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch } from './bill-number.ts';
import { lockDrawers, shopToday, utc } from './cashbook.ts';
import type { Tx } from './db/client.ts';
import { branch, person, personEntry, staffPayment, staffPaymentPart } from './db/schema.ts';
import { linesBack, linesOut, partsOf, type Who } from './expenses.ts';
import { addPersonEntry, advanceGone, factsOf, figuresOf, inReach, lockPerson, mayTouchPay, type Person } from './people.ts';
import { formatMoney, formatSignedMoney, parseMoney } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import type { ExpenseWay } from './shared/expense-schemas.ts';
import { rateOn } from './shared/pay.ts';
import { hasPermission, type PermissionKey } from './shared/permissions.ts';
import type { StaffPay } from './shared/staff-schemas.ts';
import type { Actor } from './shared/staff-rules.ts';
import type { SupplierPaymentUndoBody } from './shared/supplier-payment-schemas.ts';

export type StaffPaymentKind = 'pay' | 'advance' | 'back';

const refuse = (message: string) => new AppError('VALIDATION', message);
const money = (text: string) => formatMoney(parseMoney(text));
const log = (tx: Tx, who: { shopId: string; actor: Actor }, branchId: string, notes: string) =>
  logActivity(tx, { shopId: who.shopId, branchId, actor: who.actor.id, type: 'staff', notes });
const mine = (shopId: string, id: string) => and(eq(staffPayment.shopId, shopId), eq(staffPayment.id, id));

// Paying needs salary.pay and salary.view; an advance, and money back, advance.approve and a right to see advances.
// A payment that was more than due is both.
function requireRights(actor: Actor, kind: StaffPaymentKind, advance: boolean): void {
  const has = (key: PermissionKey) => hasPermission(actor, key);
  if (kind === 'pay' && !(has('salary.pay') && has('salary.view'))) throw new AppError('FORBIDDEN');
  if ((kind !== 'pay' || advance) && !(has('advance.approve') && (has('advance.view') || has('salary.view')))) {
    throw new AppError('FORBIDDEN', kind === 'pay' ? 'Paying more than is due needs the right to give advances.' : undefined);
  }
}

// A question, never a refusal: all open advances together above one month's pay, for daily pay thirty days.
async function askIfBig(tx: Tx, who: { shopId: string; actor: Actor }, personId: string, after: bigint): Promise<void> {
  // Without salary.view no question: trying amounts until one asks would tell the pay.
  if (!hasPermission(who.actor, 'salary.view')) return;
  const today = await shopToday(tx, who.shopId);
  const { rates } = (await factsOf(tx, who.shopId, [personId], today, today)).get(personId)!;
  const rate = rateOn(rates, today) ?? rates[0];
  if (!rate) return;
  const month = rate.kind === 'monthly' ? rate.amount : rate.amount * 30n;
  if (after <= month) return;
  const advance = formatMoney(after);
  const message = `That makes ${advance} of advances, more than one month's pay of ${formatMoney(month)}. Give it anyway?`;
  throw new AppError('BIG_ADVANCE', message, { advance, month: formatMoney(month) });
}

/**
 * Pays someone, gives them an advance or takes money back, in the drawer of the branch acted in, and returns the
 * payment's id. Also inside confirming a payslip, after its entry: what is due then includes it.
 */
export async function payPerson(tx: Tx, who: Who, b: { personId: string; kind: StaffPaymentKind; note: string; pay: StaffPay }): Promise<string> {
  const { pay, kind } = b;
  requireRights(who.actor, kind, false);
  const numbering = await numberBranch(tx, who.shopId, who.branchId);
  // Read after that lock: the branch may have been archived while this waited for it.
  const [here] = await tx.select({ archivedAt: branch.archivedAt }).from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, who.branchId)));
  if (here!.archivedAt !== null) throw new AppError('BRANCH_NOT_ALLOWED');
  const p = await lockPerson(tx, who.shopId, b.personId, who.actor);
  if (!mayTouchPay(who.actor, p)) throw new AppError('FORBIDDEN', 'Only the owner can pay you or give you an advance.');
  const today = await shopToday(tx, who.shopId);
  const parts = await partsOf(tx, who, pay, pay.amount, today);
  const amount = parseMoney(pay.amount);
  const { due, advance } = (await figuresOf(tx, who.shopId, [p.id])).get(p.id)!;

  let toAdvance = 0n;
  if (kind === 'pay') {
    if (due === 0n) throw refuse(`Nothing is due to ${p.name}. To pay them ahead, give an advance.`);
    if (amount > due) {
      toAdvance = amount - due;
      requireRights(who.actor, kind, true);
      if (!pay.anyway) {
        const details = { due: formatMoney(due), advance: formatMoney(toAdvance) };
        throw new AppError('MORE_THAN_DUE', `Only ${details.due} is due, so ${details.advance} would be an advance. Pay anyway?`, details);
      }
    }
  }
  const newAdvance = kind === 'advance' ? amount : toAdvance;
  if (newAdvance > 0n && !pay.bigAdvance) await askIfBig(tx, who, p.id, advance + newAdvance);
  if (kind === 'back' && amount > advance) {
    throw refuse(advance === 0n ? `${p.name} has no advance to pay back.` : `At most ${formatMoney(advance)} of advance is open to be paid back.`);
  }

  // The drawer before the number counter.
  if (parts.some((x) => x.way === 'cash')) await lockDrawers(tx, who.shopId, [who.branchId]);
  const number = await nextNumber(tx, numbering, 'staff_payment', today);
  const [made] = await tx
    .insert(staffPayment)
    .values({
      shopId: who.shopId,
      branchId: who.branchId,
      personId: p.id,
      number,
      kind,
      paidOn: pay.date,
      amount: pay.amount,
      toAdvance: formatSignedMoney(toAdvance),
      note: b.note,
      actor: who.actor.id,
      actorName: who.actor.name,
      createdAt: sql`clock_timestamp()`, // after a payslip confirmed with it, which did not take this advance back
    })
    .returning({ id: staffPayment.id });
  const id = made!.id;
  await tx.insert(staffPaymentPart).values(parts.map((x) => ({ shopId: who.shopId, paymentId: id, ...x })));
  const figures = {
    pay: { due: toAdvance - amount, advance: toAdvance },
    advance: { due: 0n, advance: amount },
    back: { due: 0n, advance: -amount },
  }[kind];
  const by = { id: who.actor.id, name: who.actor.name };
  await addPersonEntry(tx, { shopId: who.shopId, personId: p.id, branchId: who.branchId, kind, ...figures, actor: by, onDate: pay.date, paymentId: id });
  if (await linesOut(tx, who, parts, pay, `staff_${kind}`, { staffPaymentId: id })) {
    await log(tx, who, who.branchId, `Recorded staff payment ${number} as paid in cash before the last count.`);
  }
  return id;
}

/** Undone by an opposite entry and opposite lines, once. One of an archived branch is undone from any other. */
export async function undoStaffPayment(tx: Tx, from: Who, id: string, b: Omit<SupplierPaymentUndoBody, 'requestKey'>): Promise<void> {
  const [payment] = await tx.select().from(staffPayment).where(mine(from.shopId, id)).for('no key update');
  if (!payment || (payment.branchId !== from.branchId && !from.actor.archivedBranchIds.includes(payment.branchId))) throw new AppError('NOT_FOUND');
  const who = { ...from, branchId: payment.branchId };
  const kind = payment.kind as StaffPaymentKind;
  await numberBranch(tx, who.shopId, who.branchId); // the branch before the person
  const p = await lockPerson(tx, who.shopId, payment.personId, who.actor);
  requireRights(who.actor, kind, parseMoney(payment.toAdvance) > 0n);
  if (!mayTouchPay(who.actor, p)) throw new AppError('FORBIDDEN', 'Only the owner can change your own pay.');
  if (payment.undoneAt !== null) throw refuse('This was already undone. Reload the page to see it.');

  const [entry] = await tx
    .select()
    .from(personEntry)
    .where(and(eq(personEntry.shopId, who.shopId), eq(personEntry.paymentId, id), eq(personEntry.kind, kind)));
  const signed = (t: string) => (t.startsWith('-') ? -parseMoney(t.slice(1)) : parseMoney(t));
  const [due, advance] = [signed(entry!.due), signed(entry!.advance)];
  if ((await figuresOf(tx, who.shopId, [p.id])).get(p.id)!.advance < advance) {
    throw await advanceGone(tx, who.shopId, p.id, sql`(select created_at from staff_payment where id = ${id}::uuid)`, hasPermission(who.actor, 'salary.view'));
  }
  await tx.update(staffPayment).set({ undoneAt: sql`now()`, undoneReason: b.reason }).where(mine(who.shopId, id));
  const by = { id: who.actor.id, name: who.actor.name };
  const today = await shopToday(tx, who.shopId);
  await addPersonEntry(tx, {
    shopId: who.shopId, personId: p.id, branchId: who.branchId, kind: `${kind}_undone`, due: -due, advance: -advance, actor: by, onDate: today, paymentId: id, undoes: entry!.id,
  });
  const parts = await tx.select().from(staffPaymentPart).where(and(eq(staffPaymentPart.shopId, who.shopId), eq(staffPaymentPart.paymentId, id)));
  const wrong = await linesBack(tx, who, parts, b.cashBack, `staff_${kind}_undone`, { staffPaymentId: id });
  // No amount, number or reason: the log is read without any right to pay, and the cash book has both of the first.
  const what = { pay: 'a payment to', advance: 'an advance to', back: 'money paid back by' }[kind];
  await log(tx, who, who.branchId, `Undid ${what} ${p.name}.${wrong ? ' Its cash was entered wrong.' : ''}`);
}

// ─── Letting an advance go ─────────────────────────────────────────────────

// The person, locked, for someone who may let their advances go. The caller checks salary.view and salary.edit.
async function lockOwn(tx: Tx, who: { shopId: string; actor: Actor }, personId: string): Promise<Person> {
  const p = await lockPerson(tx, who.shopId, personId, who.actor);
  if (!mayTouchPay(who.actor, p)) throw new AppError('FORBIDDEN', 'Only the owner can change your own pay.');
  return p;
}

/** An advance that won't come back: only an entry, no money. Returns the entry's id. */
export async function letAdvanceGo(tx: Tx, who: { shopId: string; actor: Actor & { name: string } }, personId: string, b: { amount: string; reason: string }) {
  const p = await lockOwn(tx, who, personId);
  const amount = parseMoney(b.amount);
  const { advance } = (await figuresOf(tx, who.shopId, [p.id])).get(p.id)!;
  if (amount > advance) throw refuse(advance === 0n ? `${p.name} has no advance to let go.` : `At most ${formatMoney(advance)} of advance is open to be let go.`);
  const by = { id: who.actor.id, name: who.actor.name };
  const id = await addPersonEntry(tx, {
    shopId: who.shopId, personId: p.id, branchId: p.branchId, kind: 'let_go', due: 0n, advance: -amount, actor: by, onDate: await shopToday(tx, who.shopId), note: b.reason,
  });
  await log(tx, who, p.branchId, `Let go an advance of ${p.name}.`);
  return id;
}

export async function undoLetGo(tx: Tx, who: { shopId: string; actor: Actor & { name: string } }, entryId: string, reason: string): Promise<void> {
  const [entry] = await tx
    .select()
    .from(personEntry)
    .where(and(eq(personEntry.shopId, who.shopId), eq(personEntry.id, entryId), eq(personEntry.kind, 'let_go')));
  if (!entry) throw new AppError('NOT_FOUND');
  const p = await lockOwn(tx, who, entry.personId);
  // Read under the person's lock.
  const [undone] = await tx.select({ id: personEntry.id }).from(personEntry).where(and(eq(personEntry.shopId, who.shopId), eq(personEntry.undoes, entryId)));
  if (undone) throw refuse('This was already undone. Reload the page to see it.');
  const by = { id: who.actor.id, name: who.actor.name };
  await addPersonEntry(tx, {
    shopId: who.shopId, personId: p.id, branchId: entry.branchId, kind: 'let_go_undone', due: 0n, advance: parseMoney(entry.advance.slice(1)), actor: by,
    onDate: await shopToday(tx, who.shopId), undoes: entryId, note: reason,
  });
  await log(tx, who, entry.branchId, `Undid letting an advance of ${p.name} go.`);
}

// ─── Reading ───────────────────────────────────────────────────────────────

/** One payment: of pay only with salary.view, an advance or money back also with advance.view; of one's own branches' people. */
export async function staffPaymentOf(tx: Tx, shopId: string, reader: Actor, id: string) {
  const [row] = await tx
    .select({
      p: staffPayment,
      personName: person.name,
      personBranch: person.branchId,
      branchName: branch.name,
      at: sql<string>`${utc(sql`${staffPayment.createdAt}`)}`,
      undoneAt: sql<string | null>`${utc(sql`${staffPayment.undoneAt}`)}`,
    })
    .from(staffPayment)
    .innerJoin(person, and(eq(person.shopId, staffPayment.shopId), eq(person.id, staffPayment.personId)))
    .innerJoin(branch, and(eq(branch.shopId, staffPayment.shopId), eq(branch.id, staffPayment.branchId)))
    .where(mine(shopId, id));
  if (!row || !inReach(reader, { branchId: row.personBranch })) throw new AppError('NOT_FOUND');
  const { p } = row;
  if (!hasPermission(reader, 'salary.view') && !(p.kind !== 'pay' && hasPermission(reader, 'advance.view'))) throw new AppError('FORBIDDEN');
  const parts = await tx.execute<{ way: ExpenseWay; accountId: string | null; accountName: string | null; amount: string }>(sql`
    select p.way, p.account_id as "accountId", a.name as "accountName", p.amount::text as amount
    from staff_payment_part p left join money_account a on a.shop_id = p.shop_id and a.id = p.account_id
    where p.shop_id = ${shopId}::uuid and p.payment_id = ${id}::uuid
    order by p.way <> 'cash', p.way, a.name`);
  const [undoneBy] = row.undoneAt === null
    ? []
    : await tx
        .select({ name: personEntry.actorName })
        .from(personEntry)
        .where(and(eq(personEntry.shopId, shopId), eq(personEntry.paymentId, id), inArray(personEntry.kind, ['pay_undone', 'advance_undone', 'back_undone'])));
  return {
    id,
    number: p.number,
    kind: p.kind as StaffPaymentKind,
    personId: p.personId,
    personName: row.personName,
    branchId: p.branchId,
    branchName: row.branchName,
    paidOn: p.paidOn,
    amount: money(p.amount),
    toAdvance: money(p.toAdvance),
    note: p.note,
    actorName: p.actorName,
    at: row.at,
    parts: parts.rows.map((x) => ({ ...x, amount: money(x.amount) })),
    undone: row.undoneAt === null ? null : { at: row.undoneAt, reason: p.undoneReason, by: undoneBy!.name },
  };
}

const LATEST = 60;

/** A person's payslips, payments and advances let go, newest first, as far as the reader may see them. */
export async function paidTo(tx: Tx, shopId: string, reader: Actor, personId: string, all: boolean) {
  const pay = hasPermission(reader, 'salary.view');
  if (!pay && !hasPermission(reader, 'advance.view')) return {};
  const limit = all ? sql`` : sql`limit ${LATEST + 1}`;
  let older = false;
  const latest = <T>(rows: T[]): T[] => {
    if (all || rows.length <= LATEST) return rows;
    older = true;
    return rows.slice(0, LATEST);
  };
  const slips = pay
    ? (
        await tx.execute<{ id: string; number: string; kind: 'monthly' | 'daily' | 'correction'; from: string | null; to: string | null; madeAt: string; toPay: string; takenBack: string; undone: boolean }>(sql`
          select id, number, kind, from_day::text as from, to_day::text as to, ${utc(sql`created_at`)} as "madeAt", (total - taken_back)::text as "toPay",
            taken_back::text as "takenBack", undone_at is not null as undone
          from payslip where shop_id = ${shopId}::uuid and person_id = ${personId}::uuid
          order by created_at desc, number desc ${limit}`)
      ).rows
    : null;
  const { rows: payments } = await tx.execute<{ id: string; number: string; kind: StaffPaymentKind; paidOn: string; amount: string; toAdvance: string; ways: ExpenseWay[]; note: string; undone: boolean }>(sql`
    select s.id, s.number, s.kind, s.paid_on::text as "paidOn", s.amount::text as amount, s.to_advance::text as "toAdvance",
      array(select p.way from staff_payment_part p where p.shop_id = s.shop_id and p.payment_id = s.id group by p.way order by p.way <> 'cash', p.way) as ways,
      s.note, s.undone_at is not null as undone
    from staff_payment s
    where s.shop_id = ${shopId}::uuid and s.person_id = ${personId}::uuid ${pay ? sql`` : sql`and s.kind <> 'pay'`}
    order by s.paid_on desc, s.created_at desc, s.id ${limit}`);
  const { rows: letGone } = await tx.execute<{ id: string; amount: string; onDate: string; note: string; undone: boolean }>(sql`
    select e.id, (-e.advance)::text as amount, e.on_date::text as "onDate", e.note,
      exists (select 1 from person_entry u where u.shop_id = e.shop_id and u.undoes = e.id) as undone
    from person_entry e where e.shop_id = ${shopId}::uuid and e.person_id = ${personId}::uuid and e.kind = 'let_go'
    order by e.seq desc ${limit}`);
  const out = {
    ...(slips && { payslips: latest(slips).map((s) => ({ ...s, toPay: money(s.toPay), takenBack: money(s.takenBack) })) }),
    payments: latest(payments).map((x) => ({ ...x, amount: money(x.amount), toAdvance: money(x.toAdvance) })),
    advancesLetGo: latest(letGone).map((x) => ({ ...x, amount: money(x.amount) })),
  };
  return older ? { ...out, older: true as const } : out;
}
