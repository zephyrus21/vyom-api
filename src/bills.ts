// Making a bill: one transaction for stock, money, udhaar and the number.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { nextNumber, numberBranch, type NumberBranch } from './bill-number.ts';
import { lockDrawers, noCashBack, postLines } from './cashbook.ts';
import { addEntry, balanceOf, entriesOf, findOrCreateCustomer, paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { bill, billLine, billPayment, billReturn, billReturnLine, branch, customer, shop, shopSettings } from './db/schema.ts';
import { refuseSale } from './own-use.ts';
import { writeUses } from './deliveries.ts';
import { addPoints, dueOffer, loyaltyOf, pointsOf, type PendingReturn } from './loyalty.ts';
import { once } from './request-key.ts';
import { billTotals, type BillKind, type Discount, type LineOut } from './shared/bill-math.ts';
import { billMethod, kindsFor } from './shared/bill-schemas.ts';
import type { BillBody, BillDetail } from './shared/billing-schemas.ts';
import type { ExchangeBody } from './shared/return-schemas.ts';
import { divideRound, formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty, piecePrice } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
import { pointsEarned, pointsFor, pointsValue, type CarriedPoints } from './shared/loyalty.ts';
import { hasPermission } from './shared/permissions.ts';
import type { Actor } from './shared/staff-rules.ts';
import { todayIn } from './shared/stock-rules.ts';
import { lockForStock, sellableText, sellStock, writeMovements, type LockedVariant, type Movement, type StockTarget } from './stock.ts';

export type BillContext = { shopId: string; branchId: string; actor: Actor };

// The numeric(12,2) columns' limit, in paise.
const MAX_MONEY = 999_999_999_999n;
// From this total a GST invoice to someone without a GSTIN carries their name and address.
const NAMED_FROM = 5_000_000n;

const invalid = (message: string, details?: Record<string, unknown>) => new AppError('VALIDATION', message, details);
const denied = (message: string) => new AppError('FORBIDDEN', message);
const shown = (paiseValue: bigint | null) => (paiseValue === null ? null : formatMoney(paiseValue));

type Typed = BillBody['discount'];
// A discount of nothing is no discount: it needs no right and is not stored.
const discountOf = (d: Typed): Discount => (d && parseMoney(d.value) > 0n ? { kind: d.kind, value: parseMoney(d.value) } : null);
const storedDiscount = (d: Discount) => ({ discountKind: d?.kind ?? null, discountValue: d ? formatMoney(d.value) : null });

/** The new bill as a request has it: an ordinary one, or an exchange's, whose lines may ask to be swaps. */
export type NewBill = ExchangeBody['bill'];
// The line of the old bill that a swap line copies, and the figures it takes.
// `offerBillId`: the bill whose offer the goods hold, if any.
export type Swap = { sold: typeof billLine.$inferSelect; fixed: LineOut; offerBillId: string | null };
/** What an exchange brings to the pricing. `line` answers null where the line asked for is not a swap. */
export type Swaps = {
  line(o: { swapOf: number; v: LockedVariant; qty: bigint; inPieces: boolean; price: bigint; kind: BillKind; placeOfSupply: string; gstin: string }): Swap | null;
  against: { lines: bigint; goods: bigint }; // of the return, for billTotals
  // What the return does to the points of the new bill's customer, asked for once the lines have said what they swap.
  points(customerId: string | null): Carried;
};

/**
 * What an exchange does to points. `pending`: the change the return is about to write to the new bill's customer. `lines`:
 * for each swap line in order, its share of the old bill's points, so that an even swap leaves them as they were.
 * `value`: what the used ones among them took off. `offer`: what the return and the swaps do to the goods that offers
 * are held by.
 */
export type Carried = { pending: number; lines: CarriedPoints[]; value: bigint; offer: PendingReturn | undefined };
const NOTHING_CARRIED: Carried = { pending: 0, lines: [], value: 0n, offer: undefined };
// The points columns are 32-bit; no account may come near their end.
const MAX_POINTS = 1_000_000_000;

/** Makes the bill, once per request key, and answers with it as stored. */
export async function createBill(tx: Tx, a: BillContext, body: BillBody): Promise<BillDetail> {
  const { id } = await once(tx, a.shopId, body.requestKey, `POST /bills ${a.actor.id} ${a.branchId}`, async () => ({
    id: await saveBill(tx, a, body),
  }));
  return billDetailOf(tx, a.shopId, id);
}

// The order of the locks: request key, branch (key share), variants and stock, customer, number. Nothing is locked after
// the number, because every bill of the branch waits for it.
async function saveBill(tx: Tx, a: BillContext, body: BillBody): Promise<string> {
  const { shopId, branchId, actor } = a;
  refuseEarly(actor, body, 0n);
  const branchRef = await numberBranch(tx, shopId, branchId);
  const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
  const variants = await lockForStock(tx, t, body.lines.map((l) => l.variantId), { skipMissing: true });
  return writeBill(tx, a, body, await priceBill(tx, a, body, variants), branchRef);
}

/** What can be refused without reading anything. `allowance`: udhaar that needs no right (see writeBill). */
export function refuseEarly(actor: Actor, body: NewBill, allowance: bigint): void {
  const udhaar = parseMoney(body.payments.udhaar ?? '0');
  const credit = parseMoney(body.payments.credit ?? '0');
  if ((discountOf(body.discount) || body.lines.some((l) => discountOf(l.discount))) && !hasPermission(actor, 'bill.discount')) {
    throw denied("You don't have permission to give discounts. Remove the discount, or ask the owner to allow it.");
  }
  if (udhaar > allowance && !hasPermission(actor, 'credit.give')) {
    throw denied("You don't have permission to give udhaar. Take payment another way, or ask the owner to allow it.");
  }
  if ((udhaar > 0n || credit > 0n) && !body.customer?.phone) {
    throw invalid("Add the customer's phone number to use udhaar or their credit.");
  }
  if (body.points !== undefined && !hasPermission(actor, 'loyalty.redeem')) {
    throw denied("You don't have permission to use points. Take them off the bill, or ask the owner to allow it.");
  }
  if (body.points !== undefined && !body.customer?.phone) throw invalid("Add the customer's phone number to use their points.");
}

/**
 * The new bill's figures as things are now, or why it cannot be made at them. Writes nothing. `variants` are the locked
 * ones. An exchange passes `swaps`: a line that asks to be a swap and is one takes the figures paid before.
 */
export async function priceBill(tx: Tx, a: BillContext, body: NewBill, variants: Map<string, LockedVariant>, swaps?: Swaps) {
  const { shopId, branchId } = a;
  const billDiscount = discountOf(body.discount);

  const [s] = await tx
    .select({
      shopName: shop.name,
      currency: shop.currency,
      timezone: shop.timezone,
      pricesIncludeGst: shopSettings.pricesIncludeGst,
      roundBills: shopSettings.roundBills,
      sellWithoutStock: shopSettings.sellWithoutStock,
    })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId));
  const [here] = await tx.select().from(branch).where(and(eq(branch.shopId, shopId), eq(branch.id, branchId)));
  const kinds = kindsFor(here!);
  const kind = kinds.includes(body.kind) ? body.kind : kinds[0]!;

  // Each line as it is now. `gone`: removed from the shop, or no longer sold in pieces.
  const gone: number[] = [];
  const changed: { line: number; price: string; gstRate: string }[] = [];
  const lines: { index: number; v: LockedVariant; qty: bigint; inPieces: boolean; price: bigint; discount: Discount; swap: Swap | null }[] = [];
  const notSwap: number[] = [];
  const gstinTyped = body.customer?.gstin ?? '';
  const placeOfSupply = kind === 'gst' ? body.customer?.placeOfSupply || gstinTyped.slice(0, 2) || here!.gstStateCode! : '';
  const interstate = kind === 'gst' && placeOfSupply !== here!.gstStateCode;
  body.lines.forEach((l, index) => {
    const v = variants.get(l.variantId);
    if (v) refuseSale(v.productName, v.ownUse);
    if (!v || (l.inPieces && v.packSize === null)) return void gone.push(index);
    let price: bigint;
    if (v.asksPrice) {
      price = parseMoney(l.typedPrice ?? '0');
      if (price === 0n) throw invalid(`Line ${index + 1}: enter a price above zero for ${v.label}.`, { line: index, asksPrice: true });
    } else {
      if (l.typedPrice !== undefined) {
        throw invalid(`Line ${index + 1}: the price of ${v.label} can't be typed. Take it off the bill and add it again.`, { line: index, asksPrice: false });
      }
      price = l.inPieces ? piecePrice(v.price, v.packSize!, v.piecePrice) : v.price;
    }
    if ((!v.asksPrice && parseMoney(l.seen.price) !== price) || parseMoney(l.seen.gstRate) !== v.gstRate) {
      changed.push({ line: index, price: formatMoney(price), gstRate: formatMoney(v.gstRate) });
    }
    const qty = parseQty(l.qty);
    const swap = l.swapOf === undefined ? null : (swaps?.line({ swapOf: l.swapOf, v, qty, inPieces: l.inPieces, price, kind, placeOfSupply, gstin: gstinTyped }) ?? null);
    if (l.swapOf !== undefined && !swap) notSwap.push(index);
    lines.push({ index, v, qty, inPieces: l.inPieces, price, discount: discountOf(l.discount), swap });
  });

  // The customer's points and dates are read under their lock, so no other counter can spend them as well. A number
  // without an account has neither.
  const loyalty = await loyaltyOf(tx, shopId);
  const phone = body.customer?.phone;
  const [account] =
    phone && (loyalty.enabled || swaps)
      ? await tx.select().from(customer).where(and(eq(customer.shopId, shopId), eq(customer.phone, phone), isNull(customer.archivedAt))).for('update')
      : [];
  const carry = swaps?.points(account?.id ?? null) ?? NOTHING_CARRIED;
  // What can be spent: the account as it will be once the return is written and the swapped goods have their share.
  const spendable =
    account && loyalty.enabled ? carry.lines.reduce((n, c) => n - c.used + c.earned, (await pointsOf(tx, shopId, account.id)) + carry.pending) : 0;
  const asked = loyalty.enabled ? (body.points ?? 0) : 0;
  // Below zero (goods came back after their points were spent) stops nothing but the use of points.
  if (asked > 0 && asked > spendable) {
    throw new AppError('NOT_ENOUGH_POINTS', undefined, { points: spendable });
  }
  if (asked > 0 && asked < loyalty.minPoints) throw invalid(`Use at least ${loyalty.minPoints} points, or none.`);
  const due = account ? await dueOffer(tx, loyalty, shopId, account, carry.offer) : null;

  const figured = lines.map((l) => ({ price: l.price, qty: l.qty, gstRate: l.v.gstRate, discount: l.discount, fixed: l.swap?.fixed }));
  const options = { kind, pricesIncludeGst: s!.pricesIncludeGst, interstate, discount: billDiscount, roundOff: s!.roundBills };
  const swapped = figured.filter((l) => l.fixed);
  const against = swapped.length > 0 ? swaps!.against : undefined;
  const totals = billTotals(figured, {
    ...options,
    against,
    offer: due ? { percent: loyalty.offerPercent, cap: loyalty.offerCap } : undefined,
    points: pointsValue(asked, loyalty),
  });
  const { total } = totals;
  const offer = totals.offer > 0n ? due : null;
  // A form that applied an offer of nothing is right too.
  const seenOffer = body.seen.offer ?? null;
  // What the swap lines would come to by themselves, for carriedShort.
  const swapWorth = against ? billTotals(swapped, { ...options, discount: null, against }).total : 0n;
  if (total > MAX_MONEY || totals.subtotal > MAX_MONEY) throw invalid('This bill is too large to save. Split it into smaller bills.');

  if (
    gone.length > 0 ||
    changed.length > 0 ||
    notSwap.length > 0 ||
    (seenOffer !== offer && seenOffer !== due) ||
    kind !== body.kind ||
    body.seen.pricesIncludeGst !== s!.pricesIncludeGst ||
    body.seen.roundBills !== s!.roundBills ||
    parseMoney(body.seenTotal) !== total
  ) {
    const message =
      gone.length > 0
        ? 'Something on this bill is no longer sold as it was. Take those lines off the bill and add them again if you can.'
        : notSwap.length > 0
          ? "Something here can't be swapped at what was paid, so it goes at today's price. Check the new total."
          : undefined;
    throw new AppError('PRICE_CHANGED', message, {
      lines: changed,
      gone,
      pricesIncludeGst: s!.pricesIncludeGst,
      roundBills: s!.roundBills,
      kinds,
      total: formatMoney(total),
      ...(swaps ? { notSwap } : {}),
      ...(loyalty.enabled && phone
        ? {
            loyalty: {
              offer: due,
              points: spendable,
              pointsPerRupee: loyalty.pointsPerRupee,
              minPoints: loyalty.minPoints,
              offerPercent: formatMoney(loyalty.offerPercent),
              offerCap: formatMoney(loyalty.offerCap),
            },
          }
        : {}),
    });
  }

  if (kind === 'gst') {
    const missing = new Map<string, { id: string; name: string; lines: number[] }>();
    for (const l of lines.filter((l) => !l.swap && l.v.hsn === '')) {
      const p = missing.get(l.v.productId) ?? { id: l.v.productId, name: l.v.productName, lines: [] };
      p.lines.push(l.index);
      missing.set(p.id, p);
    }
    if (missing.size > 0) {
      const names = [...missing.values()].map((p) => p.name).join(', ');
      throw new AppError('HSN_MISSING', `Add an HSN code for ${names}, then make the GST invoice.`, { products: [...missing.values()] });
    }
  }

  return { s: s!, here: here!, kind, billDiscount, lines, totals, total, swapWorth, placeOfSupply, interstate, gstinTyped, loyalty, carry, offer };
}
export type Priced = Awaited<ReturnType<typeof priceBill>>;

/**
 * What an exchange adds to its new bill: what the return pays towards it, what was let go or written off on swapped
 * goods, and, where the old bill's customer has a live account, what the return took off their udhaar and from their
 * money there.
 */
export type ExchangePart = { returnId: string; used: bigint; carried: bigint; account: { customerId: string; lowered: bigint; used: bigint } | null };

/** Writes a priced bill: stock, customer, number, the rows. */
export async function writeBill(tx: Tx, a: BillContext, body: NewBill, priced: Priced, branchRef: NumberBranch, exchange?: ExchangePart): Promise<string> {
  const { shopId, branchId, actor } = a;
  const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
  const { s, here, kind, billDiscount, lines, totals, total, placeOfSupply, interstate, gstinTyped } = priced;
  const udhaar = parseMoney(body.payments.udhaar ?? '0');
  const credit = parseMoney(body.payments.credit ?? '0');
  const phone = body.customer?.phone;
  const used = exchange?.used ?? 0n;
  const carried = exchange?.carried ?? 0n;

  const amounts: { method: BillDetail['payments'][number]['method']; amount: bigint }[] = billMethod.exclude(['exchange']).options.flatMap((method) => {
    const text = body.payments[method];
    return text === undefined ? [] : [{ method, amount: parseMoney(text) }];
  });
  const paid = amounts.reduce((sum, p) => sum + p.amount, 0n);
  const due = total - used - carried;
  const toPay = due === total ? `total of ${formatMoney(total)}` : `${formatMoney(due)} left to pay`;
  if (paid > due) throw invalid(`The payments add up to more than the ${toPay}. Lower them to match it.`);
  const letGo = due - paid; // by staff, now
  if (letGo > 0n) {
    if (!body.letGo) throw invalid(`The payments are ${formatMoney(letGo)} less than the ${toPay}. Add the rest, or let it go.`);
    if (!hasPermission(actor, 'bill.discount')) {
      throw denied("You don't have permission to let money go. Take the full amount, or ask the owner to allow it.");
    }
  }
  const cash = parseMoney(body.payments.cash ?? '0');
  const cashReceived = cash > 0n && body.cashReceived !== undefined ? parseMoney(body.cashReceived) : null;
  if (cashReceived !== null && cashReceived < cash) {
    throw invalid(`Cash received is less than the ${formatMoney(cash)} paid in cash. Enter what was handed over.`);
  }

  const short = carried + letGo;
  if (used > 0n) amounts.push({ method: 'exchange', amount: used });

  // Every line is tried, so that a refusal names all that cannot be sold. A throw undoes the ones that were.
  const sold: Awaited<ReturnType<typeof sellStock>>[] = [];
  const unsold: { line: number; message: string }[] = [];
  // A line is refused for what the lines before it took, so for a variant on several lines the whole stock is said.
  const inAll = new Map<string, string>();
  const repeated = s.sellWithoutStock ? [] : lines.filter((l, i) => lines.findIndex((o) => o.v === l.v) < i);
  for (const { v } of repeated) {
    const text = await sellableText(tx, t, v);
    if (text) inAll.set(v.id, `${v.label} is on more than one line. Only ${text} of it can be sold from stock in all.`);
  }
  for (const l of lines) {
    try {
      sold.push(await sellStock(tx, t, l.v, { qty: l.qty, inPieces: l.inPieces, allowShort: s!.sellWithoutStock }));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code !== 'NOT_ENOUGH_STOCK') {
        throw new AppError(error.code, `Line ${l.index + 1}, ${l.v.label}: ${error.message}`, { line: l.index });
      }
      unsold.push({ line: l.index, message: inAll.get(l.v.id) ?? error.message });
    }
  }
  if (unsold.length > 0) {
    throw new AppError('NOT_ENOUGH_STOCK', `${[...new Set(unsold.map((u) => u.message))].join(' ')} Lower the quantities or take those lines off the bill.`, {
      lines: unsold,
    });
  }

  // The customer is locked after the stock, and their account read under that lock.
  const account = phone ? await findOrCreateCustomer(tx, shopId, phone, body.customer!.name) : null;
  const name = account ? account.name : (body.customer?.name ?? '');
  const address = body.customer?.address ?? '';
  if (udhaar > 0n && name === '') throw invalid("Add the customer's name to put this on udhaar.");
  const required = [...(name === '' ? ['name'] : []), ...(address === '' ? ['address'] : [])];
  if (kind !== 'normal' && gstinTyped !== '' && required.length > 0) {
    throw invalid(`A bill with the customer's GSTIN needs their ${required.join(' and ')} too. Add them and try again.`, { required });
  }
  if (kind === 'gst' && total >= NAMED_FROM && gstinTyped === '' && required.length > 0) {
    throw invalid(`A GST invoice of 50,000 or more needs the customer's ${required.join(' and ')}. Add them and try again.`, { required });
  }
  let balanceAfter: bigint | null = null;
  if (account) {
    // The goods that came back freed this much of their own udhaar: it may go on again without the right or the limit.
    const same = exchange?.account?.customerId === account.id ? exchange.account : null;
    // What the return used of their money is written after this bill, which it names.
    const balance = balanceOf(await entriesOf(tx, shopId, account.id)) + (same?.used ?? 0n);
    const allowance = same?.lowered ?? 0n;
    const held = balance < 0n ? -balance : 0n;
    if (credit > held) {
      const message =
        held === 0n
          ? "The shop holds none of this customer's money. Take the payment another way."
          : `The shop holds only ${formatMoney(held)} of this customer's money. Use that or less, and take the rest another way.`;
      throw new AppError('NOT_ENOUGH_CREDIT', message, { credit: formatMoney(held) });
    }
    balanceAfter = balance + credit + udhaar;
    if (udhaar > allowance && account.creditLimit !== null && balanceAfter > parseMoney(account.creditLimit)) {
      const room = parseMoney(account.creditLimit) - balance - credit - allowance;
      const left = formatMoney(allowance + (room > 0n ? room : 0n));
      throw new AppError('CREDIT_LIMIT', `Only ${left} more can go on this customer's udhaar. Take the rest another way.`, { left });
    }
  }

  // Points. Each swap line brings its own; the bill's own are earned at today's rate on what the other lines were paid.
  const { loyalty, carry, offer } = priced;
  const swapAt = lines.flatMap((l, i) => (l.swap ? [i] : []));
  const paidFor = total - short - (priced.swapWorth - carried);
  const ownPaid = swapAt.length === 0 ? null : swapAt.length === lines.length || paidFor < 0n ? 0n : paidFor;
  const carriedUsed = carry.lines.reduce((n, c) => n + c.used, 0);
  const carriedEarned = carry.lines.reduce((n, c) => n + c.earned, 0);
  const earned = account ? pointsEarned(ownPaid ?? total - short, loyalty) + carriedEarned : 0;
  const spent = account ? pointsFor(totals.points, loyalty) + carriedUsed : 0;
  const counts = account !== null && (loyalty.enabled || carriedEarned > 0 || carriedUsed > 0);
  const rates = counts && loyalty.enabled ? loyalty : null;
  // Never more than the discount the swapped lines really carry.
  const swapDiscount = swapAt.reduce((sum, i) => sum + totals.lines[i]!.billDiscount, 0n);
  const carriedValue = carry.value < swapDiscount ? carry.value : swapDiscount;
  const pointsAfter = counts ? (await pointsOf(tx, shopId, account.id)) + earned - spent : null;
  if (Math.max(earned, pointsAfter ?? 0) > MAX_POINTS) {
    throw invalid('This would give more points than can be kept for one customer. Lower the points earned in Settings, or leave the phone number off the bill.');
  }

  const date = todayIn(s!.timezone);
  // The drawer after the customer and before the number, and only where cash moves.
  if (cash > 0n) await lockDrawers(tx, shopId, [branchId]);
  // A bill of supply is a GST document too, so it takes that series: 16 characters at most. A branch never gives both.
  const number = await nextNumber(tx, branchRef, kind === 'normal' ? 'normal' : 'gst', date);
  const id = randomUUID();
  await tx.insert(bill).values({
    id,
    shopId,
    branchId,
    number,
    kind,
    billDate: date,
    customerId: account?.id ?? null,
    customerName: name,
    customerPhone: account?.phone ?? '',
    customerGstin: gstinTyped,
    customerAddress: address,
    placeOfSupply,
    interstate,
    seller: {
      name: s!.shopName,
      currency: s!.currency,
      branchName: here!.name,
      branchCode: here!.code,
      address: here!.address ?? '',
      phone: here!.phone ?? '',
      gstin: here!.gstin ?? '',
      stateCode: here!.gstStateCode ?? '',
    },
    pricesIncludeGst: s!.pricesIncludeGst,
    rounded: s!.roundBills,
    ...storedDiscount(billDiscount),
    subtotal: formatMoney(totals.subtotal),
    discount: formatMoney(totals.discount),
    taxable: formatMoney(totals.taxable),
    cgst: formatMoney(totals.cgst),
    sgst: formatMoney(totals.sgst),
    igst: formatMoney(totals.igst),
    roundOff: formatSignedMoney(totals.roundOff),
    total: formatMoney(total),
    short: formatMoney(short),
    shortNote: letGo > 0n ? body.letGo!.note : '',
    exchangeReturnId: exchange?.returnId ?? null,
    cashReceived: shown(cashReceived),
    creditBalanceAfter: balanceAfter === null ? null : formatSignedMoney(balanceAfter),
    offerKind: offer,
    offerAmount: formatMoney(totals.offer),
    pointsUsed: spent,
    pointsValue: formatMoney(totals.points + carriedValue),
    pointsEarned: earned,
    pointsAfter,
    ownPaid: shown(ownPaid),
    pointsPerRupee: rates ? rates.pointsPerRupee : null,
    earnPoints: rates?.earnPoints ?? null,
    earnPer: rates ? formatMoney(rates.earnPer) : null,
    actor: actor.id,
    actorName: actor.name,
  });
  await tx.insert(billLine).values(
    lines.map((l, i) => {
      const out = totals.lines[i]!;
      // Of one of what was sold, like the price.
      const cost = l.v.costPrice === null ? null : l.inPieces ? divideRound(l.v.costPrice * 1_000n, l.v.packSize!) : l.v.costPrice;
      return {
        shopId,
        branchId,
        billId: id,
        billAt: sql`now()`,
        lineNo: i + 1,
        variantId: l.v.id,
        name: l.v.label,
        unitName: l.inPieces ? l.v.pieceUnit!.name : l.v.unit.name,
        inPieces: l.inPieces,
        qty: formatQty(l.qty),
        // A swap line copies what was paid: price, discount, rate and the figures.
        price: l.swap ? l.swap.sold.price : formatMoney(l.price),
        cost: shown(cost),
        hsn: l.swap ? l.swap.sold.hsn : l.v.hsn,
        gstRate: l.swap ? l.swap.sold.gstRate : formatMoney(l.v.gstRate),
        swap: l.swap !== null,
        pointsUsed: l.swap ? (carry.lines[swapAt.indexOf(i)]?.used ?? 0) : 0,
        pointsEarned: l.swap ? (carry.lines[swapAt.indexOf(i)]?.earned ?? 0) : 0,
        offerBillId: l.swap?.offerBillId ?? null,
        ...storedDiscount(l.swap ? copiedDiscount(l.swap) : l.discount),
        amount: formatMoney(out.amount),
        lineDiscount: formatMoney(out.lineDiscount),
        billDiscount: formatMoney(out.billDiscount),
        taxable: formatMoney(out.taxable),
        cgst: formatMoney(out.cgst),
        sgst: formatMoney(out.sgst),
        igst: formatMoney(out.igst),
        total: formatMoney(out.total),
        counted: l.v.countsStock,
        unitId: l.v.unitId,
        pieceUnitId: l.v.pieceUnitId,
        packSize: l.v.packSize === null ? null : formatQty(l.v.packSize),
        taken: sold[i]!.taken.map((x) => ({ expiryDate: x.expiryDate, qty: formatQty(x.qty) })),
        shortQty: formatQty(sold[i]!.short),
      };
    }),
  );
  // In one statement, after the lines they name.
  await writeUses(tx, t, sold.flatMap((x, i) => (x.uses ?? []).map((u) => ({ ...u, billId: id, lineNo: i + 1 }))));
  if (amounts.length > 0) {
    await tx.insert(billPayment).values(amounts.map((p) => ({ shopId, billId: id, method: p.method, amount: formatMoney(p.amount) })));
  }
  const goesTo = { cash: null, upi: here.upiAccountId, card: here.cardAccountId };
  await postLines(
    tx,
    { shopId, actor: t.actor },
    amounts.flatMap(({ method, amount }) =>
      method === 'cash' || method === 'upi' || method === 'card'
        ? [{ branchId, accountId: goesTo[method], amount, way: method, kind: 'bill' as const, onDate: date, source: { billId: id } }]
        : [],
    ),
  );
  if (account) {
    const entry = { shopId, customerId: account.id, branchId, billId: id, onDate: date, actor: t.actor };
    if (credit > 0n) await addEntry(tx, { ...entry, type: 'credit_used', amount: credit });
    if (udhaar > 0n) await addEntry(tx, { ...entry, type: 'bill', amount: udhaar });
    const points = { shopId, customerId: account.id, branchId, billId: id, actor: t.actor };
    await addPoints(tx, { ...points, type: 'use', points: -spent });
    await addPoints(tx, { ...points, type: 'earn', points: earned });
  }
  const movements: Movement[] = sold.flatMap((x) => x.movements);
  await writeMovements(tx, movements, number);
  return id;
}

// The old line's discount on a swap line: a percentage as it was, an amount as much of it as is copied.
function copiedDiscount({ sold, fixed }: Swap): Discount {
  if (sold.discountKind === null) return null;
  if (sold.discountKind === 'percent') return { kind: 'percent', value: parseMoney(sold.discountValue!) };
  return fixed.lineDiscount > 0n ? { kind: 'amount', value: fixed.lineDiscount } : null;
}

/** The stored bill. The caller decides who may see it (`branchId`). */
export async function billDetailOf(tx: Tx, shopId: string, billId: string): Promise<BillDetail> {
  const [b] = await tx.select().from(bill).where(and(eq(bill.shopId, shopId), eq(bill.id, billId)));
  if (!b) throw new AppError('NOT_FOUND');
  const lines = await tx.select().from(billLine).where(and(eq(billLine.shopId, shopId), eq(billLine.billId, billId))).orderBy(asc(billLine.lineNo));
  const rows = await tx.select().from(billPayment).where(and(eq(billPayment.shopId, shopId), eq(billPayment.billId, billId)));
  const [now] = await tx
    .select({ tagline: shop.tagline, footer: shopSettings.receiptFooter, loyalty: shopSettings.loyaltyEnabled })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId));

  const noCash = b.cancelledAt !== null && (await tx.execute(sql`select ${noCashBack(shopId, sql`${billId}::uuid`)} as yes`)).rows[0]!.yes === true;
  const returns = await tx
    .select({ id: billReturn.id, number: billReturn.number, date: billReturn.returnDate, value: billReturn.value })
    .from(billReturn)
    .where(and(eq(billReturn.shopId, shopId), eq(billReturn.billId, billId)))
    .orderBy(asc(billReturn.createdAt), asc(billReturn.id));
  const back = await tx
    .select({ lineNo: billReturnLine.lineNo, qty: billReturnLine.qty })
    .from(billReturnLine)
    .where(and(eq(billReturnLine.shopId, shopId), eq(billReturnLine.billId, billId)));
  const returned = (lineNo: number) => formatQty(back.reduce((sum, r) => (r.lineNo === lineNo ? sum + parseQty(r.qty) : sum), 0n));
  const [exchanged] =
    b.exchangeReturnId === null
      ? []
      : await tx.select({ returnId: billReturn.id, number: billReturn.number }).from(billReturn).where(and(eq(billReturn.shopId, shopId), eq(billReturn.id, b.exchangeReturnId)));

  const money = (text: string) => formatMoney(parseMoney(text));
  const discount = (kind: string | null, value: string | null) =>
    kind === null ? null : { kind: kind as 'percent' | 'amount', value: money(value!) };
  const paid = new Map(rows.map((r) => [r.method, parseMoney(r.amount)]));
  const received = b.cashReceived === null ? null : parseMoney(b.cashReceived);
  return {
    id: b.id,
    branchId: b.branchId,
    number: b.number,
    kind: b.kind as BillKind,
    date: b.billDate,
    at: b.createdAt.toISOString(),
    staffName: b.actorName,
    seller: b.seller as BillDetail['seller'],
    tagline: now!.tagline ?? '',
    footer: now!.footer,
    customer:
      b.customerId === null && b.customerName === '' && b.customerGstin === '' && b.customerAddress === ''
        ? null
        : { id: b.customerId, name: b.customerName, phone: b.customerPhone, gstin: b.customerGstin, address: b.customerAddress },
    placeOfSupply: b.placeOfSupply,
    interstate: b.interstate,
    pricesIncludeGst: b.pricesIncludeGst,
    lines: lines.map((l) => ({
      name: l.name,
      unitName: l.unitName,
      inPieces: l.inPieces,
      qty: formatQty(parseQty(l.qty)),
      price: money(l.price),
      hsn: l.hsn,
      gstRate: money(l.gstRate),
      discount: discount(l.discountKind, l.discountValue),
      amount: money(l.amount),
      lineDiscount: money(l.lineDiscount),
      billDiscount: money(l.billDiscount),
      taxable: money(l.taxable),
      cgst: money(l.cgst),
      sgst: money(l.sgst),
      igst: money(l.igst),
      total: money(l.total),
      returned: returned(l.lineNo),
      swap: l.swap,
    })),
    billDiscount: discount(b.discountKind, b.discountValue),
    subtotal: money(b.subtotal),
    discount: money(b.discount),
    taxable: money(b.taxable),
    cgst: money(b.cgst),
    sgst: money(b.sgst),
    igst: money(b.igst),
    roundOff: formatSignedMoney(paise(b.roundOff)),
    total: money(b.total),
    short: money(b.short),
    shortNote: b.shortNote,
    payments: billMethod.options.flatMap((method) => (paid.has(method) ? [{ method, amount: formatMoney(paid.get(method)!) }] : [])),
    cashReceived: shown(received),
    change: received === null ? null : formatMoney(received - (paid.get('cash') ?? 0n)),
    udhaar: formatMoney(paid.get('udhaar') ?? 0n),
    balanceAfter: b.creditBalanceAfter === null ? null : formatSignedMoney(paise(b.creditBalanceAfter)),
    cancelled:
      b.cancelledAt === null
        ? null
        : {
            at: b.cancelledAt.toISOString(),
            byName: b.cancelledByName ?? '',
            reason: b.cancelledReason ?? '',
            returnedMethod: b.returnedMethod as 'cash' | 'upi' | 'card' | null,
            returnedAmount: money(b.returnedAmount),
            noCash,
          },
    returns: returns.map((r) => ({ ...r, value: money(r.value) })),
    exchangeOf: exchanged ?? null,
    ...(now!.loyalty && b.pointsAfter !== null
      ? {
          loyalty: {
            offer: b.offerKind === null ? null : { kind: b.offerKind as 'birthday' | 'anniversary', amount: money(b.offerAmount) },
            used: b.pointsUsed,
            value: money(b.pointsValue),
            earned: b.pointsEarned,
            balance: b.pointsAfter,
          },
        }
      : {}),
  };
}
