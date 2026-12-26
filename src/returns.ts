// Taking a return: what the form is shown, and the return itself. Stock and money go back in one transaction.
// Locking and checking (lockReturnBill, checkReturn) is apart from writing (writeReturn), so that an exchange can lock
// the stock of the return and of its new bill in one lockForStock call.
import { and, asc, eq, inArray } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { nextNumber, numberBranch, type NumberBranch } from './bill-number.ts';
import { accountFor, lockDrawers, postLines } from './cashbook.ts';
import { billDetailOf, priceBill, refuseEarly, writeBill, type BillContext, type Carried, type ExchangePart, type NewBill, type Priced, type Swaps } from './bills.ts';
import { problemOf } from './cancel.ts';
import { addEntry, balanceOf, entriesOf, findOrCreateCustomer, paise, type Customer } from './customers.ts';
import type { Tx } from './db/client.ts';
import { usesOf } from './deliveries.ts';
import { bill, billLine, billPayment, billReturn, billReturnLine, branch, customer, product, shop, shopSettings, unit, variant } from './db/schema.ts';
import { addPoints, dueOffer, loyaltyOf, pointsOf, type PendingReturn } from './loyalty.ts';
import { once } from './request-key.ts';
import { kindsFor } from './shared/bill-schemas.ts';
import type { ExchangeAnswer, ExchangeBody, ReturnBody, ReturnDetail, ReturnState } from './shared/return-schemas.ts';
import { divideRound, formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty, piecePrice } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { hasPermission } from './shared/permissions.ts';
import { returnPoints, type BillPoints } from './shared/loyalty.ts';
import { carriedShort, counterPaidOf, returnFigures, settle, swapFigures, type SoldBill } from './shared/returns.ts';
import { financialYearStart, todayIn, wholeUnits } from './shared/stock-rules.ts';
import { returnEffect, standingOf, type EntryType } from './shared/udhaar.ts';
import { comingBack, lockForStock, returnPart, type LockedVariant, type SoldLine, type StockTarget } from './stock.ts';

type Bill = typeof bill.$inferSelect;

const invalid = (message: string) => new AppError('VALIDATION', message);
const money = (text: string) => formatMoney(parseMoney(text));

/** The bill, if it is this branch's and not cancelled. `lock` holds its row until commit. */
async function openBill(tx: Tx, a: BillContext, billId: string, lock: boolean): Promise<Bill> {
  const query = tx.select().from(bill).where(and(eq(bill.shopId, a.shopId), eq(bill.id, billId)));
  // Not FOR UPDATE: a bill line that names this bill as its offer's takes a key share on it, with a number already held.
  const [b] = lock ? await query.for('no key update') : await query;
  if (!b || !a.actor.branchIds.includes(b.branchId)) throw new AppError('NOT_FOUND');
  if (b.branchId !== a.branchId) throw new AppError('NOT_FOUND', 'This bill is from another branch. Switch to that branch, then take the return.');
  if (b.cancelledAt !== null) throw new AppError('ALREADY_CANCELLED', 'This bill is cancelled, so nothing on it can be returned.');
  return b;
}

const linesOf = (tx: Tx, shopId: string, billId: string) =>
  tx.select().from(billLine).where(and(eq(billLine.shopId, shopId), eq(billLine.billId, billId))).orderBy(asc(billLine.lineNo));

const customerOf = (shopId: string, id: string) => and(eq(customer.shopId, shopId), eq(customer.id, id));

// An invoice's tax can be lowered until 30 November after the end of its financial year.
const lateForGst = (kind: string, billDate: string, day: string) => kind === 'gst' && day > `${Number(financialYearStart(billDate).slice(0, 4)) + 1}-11-30`;

const plusDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Everything about a bill that a return depends on, as it is now. `account` is the bill's customer, deleted or not: the
 * caller holds their lock when it writes.
 */
async function factsOf(tx: Tx, shopId: string, b: Bill, account: Customer | null) {
  const lines = await linesOf(tx, shopId, b.id);
  const returns = await tx.select().from(billReturn).where(and(eq(billReturn.shopId, shopId), eq(billReturn.billId, b.id))).orderBy(asc(billReturn.createdAt), asc(billReturn.id));
  const returned = await tx.select().from(billReturnLine).where(and(eq(billReturnLine.shopId, shopId), eq(billReturnLine.billId, b.id)));
  const payments = await tx.select().from(billPayment).where(and(eq(billPayment.shopId, shopId), eq(billPayment.billId, b.id)));
  const entries = account ? await entriesOf(tx, shopId, account.id) : [];
  const [s] = await tx
    .select({
      timezone: shop.timezone,
      money: shopSettings.returnMoney,
      exchange: shopSettings.returnExchange,
      credit: shopSettings.returnCredit,
      days: shopSettings.returnDays,
      pricesIncludeGst: shopSettings.pricesIncludeGst,
    })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId));
  // A swap copies the old tax, so it needs the kind of bill still to be made here, under the same GST settings.
  const [here] = await tx.select().from(branch).where(and(eq(branch.shopId, shopId), eq(branch.id, b.branchId)));
  const seller = b.seller as ReturnDetail['seller'];
  const sameGst =
    kindsFor(here!).includes(b.kind as ReturnState['kind']) &&
    (b.kind === 'normal' || ((here!.gstin ?? '') === seller.gstin && (here!.gstStateCode ?? '') === seller.stateCode)) &&
    (b.kind !== 'gst' || s!.pricesIncludeGst === b.pricesIncludeGst);
  // Deleted products too: their mark still counts.
  const products = await tx
    .select({
      id: variant.id,
      productId: product.id,
      price: variant.price,
      piecePrice: variant.piecePrice,
      asksPrice: product.asksPrice,
      variantGone: variant.archivedAt,
      productGone: product.archivedAt,
      returnable: product.returnable,
      countsStock: product.countsStock,
      tracksExpiry: product.tracksExpiry,
      unitId: product.unitId,
      pieceUnitId: product.pieceUnitId,
      packSize: product.packSize,
    })
    .from(variant)
    .innerJoin(product, and(eq(product.shopId, variant.shopId), eq(product.id, variant.productId)))
    .where(and(eq(variant.shopId, shopId), inArray(variant.id, lines.map((l) => l.variantId))));
  const units = new Map((await tx.select({ id: unit.id, decimals: unit.allowsDecimals }).from(unit).where(eq(unit.shopId, shopId))).map((u) => [u.id, u.decimals]));
  const today = todayIn(s!.timezone);
  const uses = await usesOf(tx, shopId, { billId: b.id });

  const facts = lines.map((l) => {
    const rows = returned.filter((r) => r.lineNo === l.lineNo);
    const sum = (some: typeof rows) => some.reduce((n, r) => n + parseQty(r.qty), 0n);
    const sold = parseQty(l.qty);
    const back = sum(rows);
    // Only what went into stock moves along the line's dates and shortage.
    const stocked = sum(rows.filter((r) => r.sellable && r.stockProblem === ''));
    const line: SoldLine = {
      billId: b.id,
      lineNo: l.lineNo,
      inPieces: l.inPieces,
      taken: l.taken.map((x) => ({ expiryDate: x.expiryDate, qty: parseQty(x.qty) })),
      short: parseQty(l.shortQty),
      costSaved: l.costSaved,
      cost: l.cost === null ? null : parseMoney(l.cost),
      price: parseMoney(l.price),
    };
    const p = products.find((x) => x.id === l.variantId)!;
    const now = p.variantGone !== null || p.productGone !== null ? undefined : { ...p, packSize: p.packSize === null ? null : parseQty(p.packSize) };
    const problem = problemOf(l, now);
    // What waits comes back first and has no date.
    const held_ = uses.filter((u) => u.lineNo === l.lineNo);
    const next = comingBack(line, l.packSize === null ? null : parseQty(l.packSize), held_, stocked)[0];
    const passed = l.counted && problem === null && now!.tracksExpiry && back < sold && next?.expiryDate != null && next.expiryDate < today;
    const decimals = units.get((l.inPieces ? l.pieceUnitId : l.unitId) ?? '') ?? !wholeUnits(sold);
    // Its present price, in what was sold: an option at the same price is a swap. Not where the price is typed, or
    // the unit or packs are no longer those sold.
    const asSold = now && l.unitId === now.unitId && l.pieceUnitId === now.pieceUnitId && now.packSize === (l.packSize === null ? null : parseQty(l.packSize));
    const swapPrice =
      !sameGst || !asSold || p.asksPrice
        ? null
        : !l.inPieces
          ? parseMoney(p.price)
          : now!.packSize === null
            ? null
            : piecePrice(parseMoney(p.price), now!.packSize, p.piecePrice === null ? null : parseMoney(p.piecePrice));
    return {
      row: l,
      productId: p.productId,
      swapPrice,
      sold,
      back,
      stocked,
      line,
      problem,
      returnable: p.returnable,
      whole: (!l.inPieces && l.packSize !== null) || !decimals,
      passedDate: passed ? next!.expiryDate : null,
      out: {
        amount: parseMoney(l.amount),
        lineDiscount: parseMoney(l.lineDiscount),
        billDiscount: parseMoney(l.billDiscount),
        taxable: parseMoney(l.taxable),
        cgst: parseMoney(l.cgst),
        sgst: parseMoney(l.sgst),
        igst: parseMoney(l.igst),
        total: parseMoney(l.total),
      },
    };
  });

  const soldBill: SoldBill = {
    lines: facts.map((l) => ({ qty: l.sold, back: l.back, out: l.out })),
    total: parseMoney(b.total),
    short: parseMoney(b.short),
    rounded: b.rounded,
    goodsBack: returns.reduce((n, r) => n + parseMoney(r.goods), 0n),
    valueBack: returns.reduce((n, r) => n + parseMoney(r.value), 0n),
  };
  const on = standingOf(entries, b.id);
  const paidAtCounter = payments.reduce((n, p) => (p.method === 'udhaar' ? n : n + parseMoney(p.amount)), 0n);
  const standing = {
    open: on.open,
    accountPaid: on.accountPaid,
    counterPaid: counterPaidOf(paidAtCounter, returns.map((r) => ({ value: parseMoney(r.value), lost: parseMoney(r.lost) })), on.returned),
    otherOpen: on.otherOpen,
  };
  const lastDay = s!.days === null ? null : plusDays(b.billDate, s!.days);
  const billPoints: BillPoints = {
    used: b.pointsUsed,
    earned: b.pointsEarned,
    earnPoints: b.earnPoints ?? 0,
    earnPer: parseMoney(b.earnPer ?? '0'),
    paid: b.ownPaid === null ? soldBill.total - soldBill.short : parseMoney(b.ownPaid),
    carried: facts.map((l) => (l.row.swap ? { used: l.row.pointsUsed, earned: l.row.pointsEarned } : null)),
  };
  // The lines whose goods hold an offer, and what the offer would be once all of them had come back.
  const held = facts.filter((l) => l.sold > l.back && (l.row.swap ? l.row.offerBillId !== null : b.offerKind !== null));
  const allBack: PendingReturn = { billId: b.id, back: new Map(held.map((l) => [l.row.lineNo, l.sold - l.back])), kept: new Set() };
  // What the form shows of the customer's points and offer: only of a live account, with loyalty on.
  const settings = await loyaltyOf(tx, shopId);
  const loyalty =
    settings.enabled && account && account.archivedAt === null
      ? {
          points: await pointsOf(tx, shopId, account.id),
          used: billPoints.used,
          earned: billPoints.earned,
          earnPoints: billPoints.earnPoints,
          earnPer: formatMoney(billPoints.earnPer),
          paid: formatMoney(billPoints.paid),
          carried: billPoints.carried,
          offer: await dueOffer(tx, settings, shopId, account),
          offerIfAllBack: await dueOffer(tx, settings, shopId, account, allBack),
          offerLines: held.map((l) => l.row.lineNo),
        }
      : undefined;
  return {
    billPoints,
    loyalty,
    bill: b,
    account,
    entries,
    lines: facts,
    returns,
    soldBill,
    standing,
    today,
    lastDay,
    late: lastDay !== null && today > lastDay,
    ways: { money: s!.money, exchange: s!.exchange, credit: s!.credit },
  };
}
type Facts = Awaited<ReturnType<typeof factsOf>>;

function shownState(f: Facts): ReturnState {
  const b = f.bill;
  return {
    billId: b.id,
    number: b.number,
    kind: b.kind as ReturnState['kind'],
    date: b.billDate,
    // A number edited since may belong to someone else by now: the screen looks the customer up by it.
    customerName: f.account?.archivedAt === null ? f.account.name : b.customerName,
    customerPhone: f.account?.archivedAt === null ? f.account.phone : b.customerPhone,
    customerGstin: b.customerGstin,
    customerAddress: b.customerAddress,
    placeOfSupply: b.placeOfSupply,
    account: f.account === null ? null : f.account.archivedAt === null ? 'live' : 'deleted',
    lines: f.lines.map((l) => ({
      lineNo: l.row.lineNo,
      productId: l.productId,
      variantId: l.row.variantId,
      swapPrice: l.swapPrice === null ? null : formatMoney(l.swapPrice),
      name: l.row.name,
      unitName: l.row.unitName,
      inPieces: l.row.inPieces,
      price: money(l.row.price),
      sold: formatQty(l.sold),
      back: formatQty(l.back),
      left: formatQty(l.sold - l.back),
      whole: l.whole,
      figures: {
        amount: formatMoney(l.out.amount),
        lineDiscount: formatMoney(l.out.lineDiscount),
        billDiscount: formatMoney(l.out.billDiscount),
        taxable: formatMoney(l.out.taxable),
        cgst: formatMoney(l.out.cgst),
        sgst: formatMoney(l.out.sgst),
        igst: formatMoney(l.out.igst),
        total: formatMoney(l.out.total),
      },
      returnable: l.returnable,
      counted: l.row.counted,
      problem: l.problem,
      passedDate: l.passedDate,
    })),
    total: formatMoney(f.soldBill.total),
    short: formatMoney(f.soldBill.short),
    rounded: f.soldBill.rounded,
    goodsBack: formatMoney(f.soldBill.goodsBack),
    valueBack: formatMoney(f.soldBill.valueBack),
    ways: f.ways,
    lastDay: f.lastDay,
    late: f.late,
    lateForGst: lateForGst(b.kind, b.billDate, f.today),
    standing: {
      open: formatMoney(f.standing.open),
      accountPaid: formatMoney(f.standing.accountPaid),
      counterPaid: formatMoney(f.standing.counterPaid),
      otherOpen: formatMoney(f.standing.otherOpen),
    },
    returns: f.returns.map((r) => ({ id: r.id, number: r.number, date: r.returnDate, value: money(r.value) })),
    ...(f.loyalty ? { loyalty: f.loyalty } : {}),
  };
}

/** What a return of this bill would work with. Takes no lock: the return reads it all again. */
export async function returnState(tx: Tx, a: BillContext, billId: string): Promise<ReturnState> {
  const b = await openBill(tx, a, billId, false);
  const [account] = b.customerId === null ? [] : await tx.select().from(customer).where(customerOf(a.shopId, b.customerId));
  return shownState(await factsOf(tx, a.shopId, b, account ?? null));
}

export type LockedBill = { bill: Bill; branchRef: NumberBranch; variantIds: string[] };

/** The first two locks of a return: the bill's row, then the branch (key share). Next is lockForStock with `variantIds`. */
export async function lockReturnBill(tx: Tx, a: BillContext, billId: string): Promise<LockedBill> {
  const b = await openBill(tx, a, billId, true);
  const branchRef = await numberBranch(tx, a.shopId, a.branchId);
  return { bill: b, branchRef, variantIds: (await linesOf(tx, a.shopId, b.id)).map((l) => l.variantId) };
}

type Keeper = { customerId: string; type: EntryType; amount: bigint; method: ReturnBody['method'] | null };

type ToCheck = Pick<ReturnBody, 'lines' | 'reason' | 'outsideRules' | 'give' | 'method' | 'customer'> & {
  seen: ReturnBody['seen'] & { used?: string };
};
// What an exchange decides once the return's worth is known: how much of the paid money goes into the new bill, and
// whose account the new bill is, for money left to keep.
type Plan = (f: Facts, figures: ReturnType<typeof returnFigures>) => Promise<{ use: bigint; customer: ReturnBody['customer'] }>;

/**
 * Locks the customers and decides everything, writing nothing but a customer made for a typed number. An exchange
 * passes `plan`; without it this is a plain return.
 */
export async function checkReturn(tx: Tx, a: BillContext, locked: LockedBill, body: ToCheck, plan?: Plan) {
  const { shopId, actor } = a;
  const b = locked.bill;
  const exchange = plan !== undefined;
  const [account] = b.customerId === null ? [] : await tx.select().from(customer).where(customerOf(shopId, b.customerId)).for('update');
  const f = await factsOf(tx, shopId, b, account ?? null);
  const changed = (message?: string) => new AppError('RETURN_CHANGED', message, shownState(f));
  const notAllowed = (message: string) => new AppError('RETURN_NOT_ALLOWED', message, shownState(f));

  const chosen = body.lines.map((x) => {
    const line = f.lines[x.lineNo - 1];
    if (!line) throw invalid('That line is not on this bill. Reload the bill and try again.');
    const qty = parseQty(x.qty);
    if (line.whole && !wholeUnits(qty)) throw invalid(`Line ${x.lineNo}: enter a whole number of ${line.row.unitName}.`);
    if (qty > line.sold - line.back) throw changed('Less of this is left to return than you chose. Check what is left and try again.');
    return { ...x, qty, line };
  });

  if (exchange ? !f.ways.exchange : !f.ways.money && !f.ways.credit) {
    if (!exchange && f.ways.exchange) throw notAllowed('This shop takes goods back only in exchange for other goods. Make an exchange instead.');
    throw notAllowed(exchange ? "This shop doesn't exchange goods." : "This shop doesn't take returns.");
  }
  const outside = f.late || chosen.some((c) => !c.line.returnable);
  const reason = body.reason;
  if (outside) {
    const why = f.late ? `The time to return this ended on ${f.lastDay}.` : "Something here is marked \"Can't be returned\".";
    if (!hasPermission(actor, 'bill.return_any')) throw notAllowed(`${why} Only someone who may return outside the rules can take it. Ask the owner.`);
    if (!body.outsideRules) throw notAllowed(`${why} Confirm that you take it anyway.`);
    if (reason === '') throw invalid('Please give a reason for returning outside the rules.');
  }

  const figures = returnFigures(f.soldBill, chosen.map((c) => ({ index: c.lineNo - 1, qty: c.qty })));
  // The return first: if it changed, the new bill's figures mean nothing. The count tells apart a second return of the
  // same units, whose figures can be the same.
  const { lowered } = settle(figures.value, f.standing, 0n);
  if (body.seen.returns !== f.returns.length || parseMoney(body.seen.value) !== figures.value || parseMoney(body.seen.lowered) !== lowered) throw changed();
  const planned = plan ? await plan(f, figures) : null;
  const m = settle(figures.value, f.standing, planned?.use ?? 0n);
  if (planned && parseMoney(body.seen.used!) !== m.used) throw changed();
  if (parseMoney(body.seen.give) !== m.give) throw changed();

  const live = account && account.archivedAt === null ? account : null;
  const typed = planned ? planned.customer : body.customer;
  let keeper: Customer | null = null; // who gets the credit
  let given = 0n;
  if (m.give > 0n) {
    const left = formatMoney(m.give);
    const { money: cash, credit, exchange: swaps } = f.ways;
    if (exchange && !cash && !credit) {
      throw notAllowed(`This shop gives no money back and keeps no credit. Add goods worth ${left} more.`);
    }
    // Only ways that are switched on are offered.
    const instead = !exchange && swaps ? ', or make an exchange' : '';
    if (body.give === null) {
      throw invalid(
        cash && credit ? `Choose what happens to the ${left} left: give it back, or keep it as credit.` : cash ? `Choose to give back the ${left} left.` : `Choose to keep the ${left} left as credit.`,
      );
    }
    if (body.give === 'money') {
      if (!cash) throw notAllowed(`This shop doesn't give money back. Keep it as credit${instead}.`);
      if (!body.method) throw invalid('Choose how you give the money back: cash, UPI or card.');
      given = m.give;
    } else {
      if (!credit) throw notAllowed(`This shop doesn't keep credit. Give the money back${instead}.`);
      if (!live && !typed) throw invalid('Type the phone number of the customer who keeps the credit.');
      keeper = live ?? (await findOrCreateCustomer(tx, shopId, typed!.phone, typed!.name));
    }
  }
  const kept = keeper ? m.give : 0n;

  // The entries. A walk-in has none of their own. Where someone else keeps the credit (the bill's customer was
  // deleted, or there was none), the old account is closed off as if the money were handed out, and the keeper gets it.
  const effect = returnEffect(m);
  const own = account ? effect[keeper && keeper.id === account.id ? 'keep' : 'give'] : [];
  const entries: Keeper[] = own.map((e) => ({ customerId: account!.id, type: e.type, amount: e.amount, method: e.type === 'refund' && given > 0n ? body.method! : null }));
  if (keeper && keeper.id !== account?.id) entries.push({ customerId: keeper.id, type: 'credit_kept', amount: -kept, method: null });

  // Points follow the bill's own account, deleted or not: whoever keeps the money.
  const points = returnPoints(f.soldBill, f.billPoints, chosen.map((c) => ({ index: c.lineNo - 1, qty: c.qty })));
  const pointsAfter = live && b.pointsAfter !== null ? (await pointsOf(tx, shopId, live.id)) + points.back - points.taken : null;

  const holder = keeper ?? account ?? null;
  let balanceAfter: bigint | null = null;
  if (holder && holder.archivedAt === null) {
    const before = balanceOf(holder.id === account?.id ? f.entries : await entriesOf(tx, shopId, holder.id));
    balanceAfter = entries.reduce((n, e) => (e.customerId === holder.id ? n + e.amount : n), before);
  }
  return {
    locked,
    facts: f,
    chosen,
    figures,
    settlement: m,
    outside,
    reason,
    entries,
    givenMethod: given > 0n ? body.method! : null,
    given,
    kept,
    customerId: holder?.id ?? null,
    keptBy: keeper && keeper.id !== account?.id ? keeper : null,
    balanceAfter,
    points,
    pointsAfter,
  };
}
export type CheckedReturn = Awaited<ReturnType<typeof checkReturn>>;

/**
 * Writes a checked return: stock, the slip under its number, the account. `variants` are the locked ones.
 * `return_used` belongs to the new bill of an exchange, which is not made yet: `used` names it and the caller adds
 * that entry, with the return's id and the new bill's.
 */
export async function writeReturn(tx: Tx, a: BillContext, c: CheckedReturn, variants: Map<string, LockedVariant>) {
  const { shopId, branchId } = a;
  const actor = { id: a.actor.id, name: a.actor.name };
  const t: StockTarget = { shopId, branchId, actor };
  const { facts: f, figures, settlement: m } = c;
  const b = f.bill;

  // The drawer before the number, and only where cash moves.
  if (c.givenMethod === 'cash') await lockDrawers(tx, shopId, [branchId]);
  const number = await nextNumber(tx, c.locked.branchRef, b.kind === 'normal' ? 'return' : 'return_gst', f.today);
  // Only rows of the variants locked above from here on.
  for (const { line, qty, sellable } of c.chosen) {
    const l = line.row;
    if (!l.counted || line.problem !== null) continue;
    await returnPart(tx, t, variants.get(l.variantId)!, line.line, { back: line.stocked, qty, sellable, billNumber: number });
  }
  const sum = (key: 'taxable' | 'cgst' | 'sgst' | 'igst') => formatMoney(figures.lines.reduce((n, l) => n + l[key], 0n));
  const [made] = await tx
    .insert(billReturn)
    .values({
      shopId,
      branchId,
      billId: b.id,
      number,
      kind: b.kind,
      returnDate: f.today,
      customerId: c.customerId,
      keptName: c.keptBy?.name ?? '',
      keptPhone: c.keptBy?.phone ?? '',
      goods: formatMoney(figures.goods),
      roundOff: formatSignedMoney(figures.roundOff),
      value: formatMoney(figures.value),
      taxable: sum('taxable'),
      cgst: sum('cgst'),
      sgst: sum('sgst'),
      igst: sum('igst'),
      lowered: formatMoney(m.lowered),
      exchanged: formatMoney(m.used),
      givenMethod: c.givenMethod,
      given: formatMoney(c.given),
      kept: formatMoney(c.kept),
      covered: formatMoney(m.covered),
      lost: formatMoney(m.lost),
      balanceAfter: c.balanceAfter === null ? null : formatSignedMoney(c.balanceAfter),
      everything: figures.everything,
      reason: c.reason,
      pointsBack: c.points.back,
      pointsTaken: c.points.taken,
      pointsAfter: c.pointsAfter,
      outsideRules: c.outside,
      actor: actor.id,
      actorName: actor.name,
    })
    .returning({ id: billReturn.id });
  const id = made!.id;
  await tx.insert(billReturnLine).values(
    c.chosen.map((x, i) => {
      const out = figures.lines[i]!;
      return {
        shopId,
        returnId: id,
        billId: b.id,
        lineNo: x.lineNo,
        qty: formatQty(x.qty),
        sellable: x.sellable,
        stockProblem: x.line.problem ?? '',
        taxable: formatMoney(out.taxable),
        cgst: formatMoney(out.cgst),
        sgst: formatMoney(out.sgst),
        igst: formatMoney(out.igst),
        total: formatMoney(out.total),
      };
    }),
  );
  const entry = { shopId, branchId, billId: b.id, returnId: id, onDate: f.today, actor };
  for (const e of c.entries) if (e.type !== 'return_used') await addEntry(tx, { ...entry, ...e });
  if (f.account) {
    await addPoints(tx, { shopId, customerId: f.account.id, branchId, billId: b.id, returnId: id, type: 'return', points: c.points.back - c.points.taken, actor });
  }
  if (c.givenMethod !== null) {
    const way = c.givenMethod;
    const accountId = way === 'cash' ? null : await accountFor(tx, shopId, branchId, way, { billId: b.id });
    await postLines(tx, { shopId, actor }, [{ branchId, accountId, amount: -c.given, way, kind: 'return', onDate: f.today, source: { returnId: id } }]);
  }
  // Numbers and the amount only: the reason is on the return, and may name the customer.
  if (c.outside) {
    await logActivity(tx, { shopId, branchId, actor: actor.id, type: 'bill', notes: `Return ${number} of bill ${b.number} was taken outside the rules: ${formatMoney(figures.value)}.` });
  }
  return { id, number, used: c.entries.find((e) => e.type === 'return_used') ?? null };
}

/** Takes the return, once per request key, and answers with its slip as stored. */
export async function createReturn(tx: Tx, a: BillContext, billId: string, body: ReturnBody): Promise<ReturnDetail> {
  const { id } = await once(tx, a.shopId, body.requestKey, `POST /bills/:id/returns ${a.actor.id} ${a.branchId} ${billId}`, async () => {
    // The order of the locks: request key, bill, branch, variants and stock, customer, number.
    const locked = await lockReturnBill(tx, a, billId);
    const t: StockTarget = { shopId: a.shopId, branchId: a.branchId, actor: { id: a.actor.id, name: a.actor.name } };
    const variants = await lockForStock(tx, t, locked.variantIds, { skipMissing: true });
    const checked = await checkReturn(tx, a, locked, body);
    return { id: (await writeReturn(tx, a, checked, variants)).id };
  });
  return returnDetailOf(tx, a.shopId, id);
}

// The new bill takes over what the old one says of the customer, where the form leaves it empty. A live account of the
// old bill's customer is the new bill's, whatever number was typed.
function newBillFor(body: NewBill, old: Bill, live: Customer | null): NewBill {
  const typed = body.customer;
  const phone = live ? live.phone : typed?.phone;
  // A number that differs from the bill's is a different person: nothing of the old bill is carried to them.
  // A walk-in's bill has no number, so the one typed now is theirs.
  const same = live !== null || phone === undefined || old.customerPhone === '' || phone === old.customerPhone;
  const gstin = typed?.gstin || (same ? old.customerGstin : '');
  return {
    ...body,
    customer: {
      phone,
      name: typed?.name || (same ? old.customerName : ''),
      gstin,
      placeOfSupply: typed?.placeOfSupply || (typed?.gstin || !same ? '' : old.placeOfSupply),
      address: typed?.address || (same ? old.customerAddress : ''),
    },
  };
}

// Which lines of the new bill are swaps: the same product as a line that comes back, at a present price equal to that
// one's, up to the number that came back. Each copies what was paid.
function swapsOf(f: Facts, back: ExchangeBody['back'], figures: ReturnType<typeof returnFigures>): Swaps {
  const old = f.bill;
  const taken = new Map<number, bigint>(); // by the old line's number, what earlier lines of the new bill took
  const swapped: { index: number; qty: bigint }[] = []; // each swap line's part, in the order of the new bill's
  const offerBills = new Set<string>(); // whose offer goods go out again
  const all = back.lines.map((l) => ({ index: l.lineNo - 1, qty: parseQty(l.qty) }));
  return {
    against: { lines: figures.lines.reduce((n, l) => n + l.total, 0n), goods: figures.goods },
    // A swapped part's share of the old bill's points is what returning it adds to returning the rest, taken part after
    // part, so that together they are exactly what the whole return moves. Only the same customer's new bill gets them.
    points: (customerId): Carried => {
      const offer = { billId: old.id, back: new Map(all.map((l) => [l.index + 1, l.qty])), kept: offerBills };
      if (f.account === null || customerId !== f.account.id) {
        return { pending: 0, lines: swapped.map(() => ({ used: 0, earned: 0 })), value: 0n, offer };
      }
      const soFar = new Map(all.map((l) => [l.index, l.qty - (taken.get(l.index + 1) ?? 0n)]));
      const points = () => returnPoints(f.soldBill, f.billPoints, [...soFar].flatMap(([index, qty]) => (qty > 0n ? [{ index, qty }] : [])));
      let before = points();
      const lines = swapped.map(({ index, qty }) => {
        soFar.set(index, soFar.get(index)! + qty);
        const after = points();
        const share = { used: after.back - before.back, earned: after.taken - before.taken };
        before = after;
        return share;
      });
      const used = lines.reduce((n, l) => n + l.used, 0);
      const value = used === 0 ? 0n : divideRound(parseMoney(old.pointsValue) * BigInt(used), BigInt(old.pointsUsed));
      const whole = returnPoints(f.soldBill, f.billPoints, all);
      return { pending: whole.back - whole.taken, lines, value, offer };
    },
    line: (o) => {
      const sold = f.lines[o.swapOf - 1];
      const came = back.lines.find((l) => l.lineNo === o.swapOf);
      const already = taken.get(o.swapOf) ?? 0n;
      if (!sold || !came || sold.swapPrice === null || o.kind !== old.kind) return null;
      if (o.kind === 'gst' && (o.placeOfSupply !== old.placeOfSupply || o.gstin !== old.customerGstin)) return null;
      if (o.v.asksPrice || o.v.productId !== sold.productId || o.inPieces !== sold.row.inPieces || o.price !== sold.swapPrice) return null;
      const left = parseQty(came.qty) - already;
      if (o.qty > left) return null;
      taken.set(o.swapOf, already + o.qty);
      const index = o.swapOf - 1;
      swapped.push({ index, qty: o.qty });
      const offerBillId = sold.row.swap ? sold.row.offerBillId : old.offerKind === null ? null : old.id;
      if (offerBillId !== null) offerBills.add(offerBillId);
      return { sold: sold.row, offerBillId, fixed: swapFigures({ ...f.soldBill.lines[index]!, back: sold.back + already }, { index, qty: left }, o.qty) };
    },
  };
}

/**
 * A return and a new bill, together or not at all, once per request key. The order of the locks: request key, old bill,
 * branch, the variants and stock of both sides, the customers, the drawer, then the return's number and the bill's.
 */
export async function createExchange(tx: Tx, a: BillContext, billId: string, body: ExchangeBody): Promise<ExchangeAnswer> {
  const { shopId, branchId } = a;
  const actor = { id: a.actor.id, name: a.actor.name };
  if (!hasPermission(a.actor, 'bill.create')) throw new AppError('FORBIDDEN');
  const made = await once(tx, shopId, body.requestKey, `POST /bills/:id/exchange ${a.actor.id} ${branchId} ${billId}`, async () => {
    const locked = await lockReturnBill(tx, a, billId);
    const t: StockTarget = { shopId, branchId, actor };
    const variants = await lockForStock(tx, t, [...locked.variantIds, ...body.bill.lines.map((l) => l.variantId)], { skipMissing: true });

    let bill_!: NewBill;
    let priced!: Priced;
    let part!: Omit<ExchangePart, 'returnId'>;
    const checked = await checkReturn(tx, a, locked, { ...body.back, give: body.rest.give, method: body.rest.method, seen: body.seen }, async (f, figures) => {
      const live = f.account && f.account.archivedAt === null ? f.account : null;
      bill_ = newBillFor(body.bill, f.bill, live);
      // With no return-side money in it yet: what was written off or let go, and what comes off the udhaar.
      const free = settle(figures.value, f.standing, 0n);
      const lowered = live ? free.lowered : 0n;
      refuseEarly(a.actor, bill_, lowered);
      priced = await priceBill(tx, a, bill_, variants, swapsOf(f, body.back, figures));
      const carried = carriedShort(priced.swapWorth, figures.value, free);
      const udhaar = parseMoney(bill_.payments.udhaar ?? '0');
      // Goods still owed for go on the udhaar again; the paid money pays for what is left.
      const room = priced.total - carried - (udhaar < lowered ? udhaar : lowered);
      const paid = free.fromAccount + free.fromCounter;
      const use = room <= 0n ? 0n : paid < room ? paid : room;
      part = { used: use, carried, account: live ? { customerId: live.id, lowered, used: settle(figures.value, f.standing, use).usedFromAccount } : null };
      const phone = bill_.customer!.phone;
      return { use, customer: phone === undefined ? undefined : { phone, name: bill_.customer!.name } };
    });
    // The new bill's customer, locked before any number is taken.
    if (bill_.customer!.phone !== undefined) await findOrCreateCustomer(tx, shopId, bill_.customer!.phone, bill_.customer!.name);

    // The return takes its number before the new bill does, so cash on either side locks the drawer here.
    if (checked.givenMethod === 'cash' || parseMoney(bill_.payments.cash ?? '0') > 0n) await lockDrawers(tx, shopId, [branchId]);
    const slip = await writeReturn(tx, a, checked, variants);
    const newBill = await writeBill(tx, a, bill_, priced, locked.branchRef, { returnId: slip.id, ...part });
    if (slip.used) {
      const { customerId, amount, type } = slip.used;
      await addEntry(tx, { shopId, branchId, customerId, type, amount, billId: newBill, returnId: slip.id, onDate: checked.facts.today, actor });
    }
    return { returnId: slip.id, billId: newBill };
  });
  return { return: await returnDetailOf(tx, shopId, made.returnId), bill: await billDetailOf(tx, shopId, made.billId) };
}

/** The stored return. The caller decides who may see it (`branchId`). */
export async function returnDetailOf(tx: Tx, shopId: string, returnId: string): Promise<ReturnDetail> {
  const [r] = await tx.select().from(billReturn).where(and(eq(billReturn.shopId, shopId), eq(billReturn.id, returnId)));
  if (!r) throw new AppError('NOT_FOUND');
  const [b] = await tx.select().from(bill).where(and(eq(bill.shopId, shopId), eq(bill.id, r.billId)));
  const lines = await tx
    .select({ back: billReturnLine, sold: billLine })
    .from(billReturnLine)
    .innerJoin(billLine, and(eq(billLine.shopId, billReturnLine.shopId), eq(billLine.billId, billReturnLine.billId), eq(billLine.lineNo, billReturnLine.lineNo)))
    .where(and(eq(billReturnLine.shopId, shopId), eq(billReturnLine.returnId, r.id)))
    .orderBy(asc(billReturnLine.lineNo));
  const [now] = await tx
    .select({ tagline: shop.tagline, footer: shopSettings.receiptFooter, loyalty: shopSettings.loyaltyEnabled })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId));
  const [exchange] = await tx.select({ id: bill.id, number: bill.number }).from(bill).where(and(eq(bill.shopId, shopId), eq(bill.exchangeReturnId, r.id)));
  // The bill's stored copy is who the credit note is for; a number typed at the return for the credit is shown apart.
  const billCopy =
    b!.customerId === null && b!.customerName === '' && b!.customerGstin === '' && b!.customerAddress === ''
      ? null
      : { id: b!.customerId, name: b!.customerName, phone: b!.customerPhone, gstin: b!.customerGstin, address: b!.customerAddress };
  return {
    id: r.id,
    branchId: r.branchId,
    number: r.number,
    kind: r.kind as ReturnDetail['kind'],
    date: r.returnDate,
    at: r.createdAt.toISOString(),
    staffName: r.actorName,
    billId: r.billId,
    billNumber: b!.number,
    billDate: b!.billDate,
    seller: b!.seller as ReturnDetail['seller'],
    tagline: now!.tagline ?? '',
    footer: now!.footer,
    customer: billCopy,
    keptBy: r.keptPhone === '' ? null : { name: r.keptName, phone: r.keptPhone },
    placeOfSupply: b!.placeOfSupply,
    interstate: b!.interstate,
    pricesIncludeGst: b!.pricesIncludeGst,
    lines: lines.map(({ back, sold }) => ({
      lineNo: back.lineNo,
      name: sold.name,
      unitName: sold.unitName,
      inPieces: sold.inPieces,
      qty: formatQty(parseQty(back.qty)),
      price: money(sold.price),
      hsn: sold.hsn,
      gstRate: money(sold.gstRate),
      taxable: money(back.taxable),
      cgst: money(back.cgst),
      sgst: money(back.sgst),
      igst: money(back.igst),
      total: money(back.total),
      sellable: back.sellable,
      stockProblem: back.stockProblem || null,
    })),
    goods: money(r.goods),
    roundOff: formatSignedMoney(paise(r.roundOff)),
    value: money(r.value),
    taxable: money(r.taxable),
    cgst: money(r.cgst),
    sgst: money(r.sgst),
    igst: money(r.igst),
    lowered: money(r.lowered),
    exchanged: money(r.exchanged),
    given: money(r.given),
    givenMethod: r.givenMethod as ReturnDetail['givenMethod'],
    kept: money(r.kept),
    covered: money(r.covered),
    lost: money(r.lost),
    balanceAfter: r.balanceAfter === null ? null : formatSignedMoney(paise(r.balanceAfter)),
    everything: r.everything,
    reason: r.reason,
    outsideRules: r.outsideRules,
    lateForGst: lateForGst(r.kind, b!.billDate, r.returnDate),
    exchangeBill: exchange ?? null,
    ...(now!.loyalty && r.pointsAfter !== null ? { loyalty: { back: r.pointsBack, taken: r.pointsTaken, balance: r.pointsAfter } } : {}),
  };
}
