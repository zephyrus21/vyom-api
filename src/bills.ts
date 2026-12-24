// Making a bill: one transaction for stock, money, udhaar and the number.
import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { nextNumber, numberBranch } from './bill-number.ts';
import { addEntry, balanceOf, entriesOf, findOrCreateCustomer, paise } from './customers.ts';
import type { Tx } from './db/client.ts';
import { bill, billLine, billPayment, branch, shop, shopSettings } from './db/schema.ts';
import { once } from './request-key.ts';
import { billTotals, type BillKind, type Discount } from './shared/bill-math.ts';
import { billMethod, kindsFor } from './shared/bill-schemas.ts';
import type { BillBody, BillDetail } from './shared/billing-schemas.ts';
import { divideRound, formatMoney, formatQty, formatSignedMoney, parseMoney, parseQty, piecePrice } from './shared/decimal.ts';
import { AppError } from './shared/errors.ts';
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
  const lineDiscounts = body.lines.map((l) => discountOf(l.discount));
  const billDiscount = discountOf(body.discount);
  const udhaar = parseMoney(body.payments.udhaar ?? '0');
  const credit = parseMoney(body.payments.credit ?? '0');
  const phone = body.customer?.phone;

  // What can be refused without reading anything.
  if ((billDiscount || lineDiscounts.some(Boolean)) && !hasPermission(actor, 'bill.discount')) {
    throw denied("You don't have permission to give discounts. Remove the discount, or ask the owner to allow it.");
  }
  if (udhaar > 0n && !hasPermission(actor, 'credit.give')) {
    throw denied("You don't have permission to give udhaar. Take payment another way, or ask the owner to allow it.");
  }
  if ((udhaar > 0n || credit > 0n) && !phone) {
    throw invalid("Add the customer's phone number to use udhaar or their credit.");
  }

  const branchRef = await numberBranch(tx, shopId, branchId);
  const t: StockTarget = { shopId, branchId, actor: { id: actor.id, name: actor.name } };
  const variants = await lockForStock(tx, t, body.lines.map((l) => l.variantId), { skipMissing: true });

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
  const lines: { index: number; v: LockedVariant; qty: bigint; inPieces: boolean; price: bigint; discount: Discount }[] = [];
  body.lines.forEach((l, index) => {
    const v = variants.get(l.variantId);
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
    lines.push({ index, v, qty: parseQty(l.qty), inPieces: l.inPieces, price, discount: lineDiscounts[index]! });
  });

  const gstinTyped = body.customer?.gstin ?? '';
  const placeOfSupply = kind === 'gst' ? body.customer?.placeOfSupply || gstinTyped.slice(0, 2) || here!.gstStateCode! : '';
  const interstate = kind === 'gst' && placeOfSupply !== here!.gstStateCode;
  const totals = billTotals(
    lines.map((l) => ({ price: l.price, qty: l.qty, gstRate: l.v.gstRate, discount: l.discount })),
    { kind, pricesIncludeGst: s!.pricesIncludeGst, interstate, discount: billDiscount, roundOff: s!.roundBills },
  );
  const { total } = totals;
  if (total > MAX_MONEY || totals.subtotal > MAX_MONEY) throw invalid('This bill is too large to save. Split it into smaller bills.');

  if (
    gone.length > 0 ||
    changed.length > 0 ||
    kind !== body.kind ||
    body.seen.pricesIncludeGst !== s!.pricesIncludeGst ||
    body.seen.roundBills !== s!.roundBills ||
    parseMoney(body.seenTotal) !== total
  ) {
    const message =
      gone.length > 0
        ? 'Something on this bill is no longer sold as it was. Take those lines off the bill and add them again if you can.'
        : undefined;
    throw new AppError('PRICE_CHANGED', message, {
      lines: changed,
      gone,
      pricesIncludeGst: s!.pricesIncludeGst,
      roundBills: s!.roundBills,
      kinds,
      total: formatMoney(total),
    });
  }

  if (kind === 'gst') {
    const missing = new Map<string, { id: string; name: string; lines: number[] }>();
    for (const l of lines.filter((l) => l.v.hsn === '')) {
      const p = missing.get(l.v.productId) ?? { id: l.v.productId, name: l.v.productName, lines: [] };
      p.lines.push(l.index);
      missing.set(p.id, p);
    }
    if (missing.size > 0) {
      const names = [...missing.values()].map((p) => p.name).join(', ');
      throw new AppError('HSN_MISSING', `Add an HSN code for ${names}, then make the GST invoice.`, { products: [...missing.values()] });
    }
  }

  const amounts = billMethod.options.flatMap((method) => {
    const text = body.payments[method];
    return text === undefined ? [] : [{ method, amount: parseMoney(text) }];
  });
  const paid = amounts.reduce((sum, p) => sum + p.amount, 0n);
  if (paid > total) throw invalid(`The payments add up to more than the total of ${formatMoney(total)}. Lower them to match it.`);
  const short = total - paid;
  if (short > 0n) {
    if (!body.letGo) throw invalid(`The payments are ${formatMoney(short)} less than the total of ${formatMoney(total)}. Add the rest, or let it go.`);
    if (!hasPermission(actor, 'bill.discount')) {
      throw denied("You don't have permission to let money go. Take the full amount, or ask the owner to allow it.");
    }
  }
  const cash = parseMoney(body.payments.cash ?? '0');
  const cashReceived = cash > 0n && body.cashReceived !== undefined ? parseMoney(body.cashReceived) : null;
  if (cashReceived !== null && cashReceived < cash) {
    throw invalid(`Cash received is less than the ${formatMoney(cash)} paid in cash. Enter what was handed over.`);
  }

  // Every line is tried, so that a refusal names all that cannot be sold. A throw undoes the ones that were.
  const sold: Awaited<ReturnType<typeof sellStock>>[] = [];
  const unsold: { line: number; message: string }[] = [];
  // A line is refused for what the lines before it took, so for a variant on several lines the whole stock is said.
  const inAll = new Map<string, string>();
  const repeated = s!.sellWithoutStock ? [] : lines.filter((l, i) => lines.findIndex((o) => o.v === l.v) < i);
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
    const balance = balanceOf(await entriesOf(tx, shopId, account.id));
    const held = balance < 0n ? -balance : 0n;
    if (credit > held) {
      const message =
        held === 0n
          ? "The shop holds none of this customer's money. Take the payment another way."
          : `The shop holds only ${formatMoney(held)} of this customer's money. Use that or less, and take the rest another way.`;
      throw new AppError('NOT_ENOUGH_CREDIT', message, { credit: formatMoney(held) });
    }
    balanceAfter = balance + credit + udhaar;
    if (udhaar > 0n && account.creditLimit !== null && balanceAfter > parseMoney(account.creditLimit)) {
      const room = parseMoney(account.creditLimit) - balance - credit;
      const left = formatMoney(room > 0n ? room : 0n);
      throw new AppError('CREDIT_LIMIT', `Only ${left} more can go on this customer's udhaar. Take the rest another way.`, { left });
    }
  }

  const date = todayIn(s!.timezone);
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
    shortNote: short > 0n ? body.letGo!.note : '',
    cashReceived: shown(cashReceived),
    creditBalanceAfter: balanceAfter === null ? null : formatSignedMoney(balanceAfter),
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
        price: formatMoney(l.price),
        cost: shown(cost),
        hsn: l.v.hsn,
        gstRate: formatMoney(l.v.gstRate),
        ...storedDiscount(l.discount),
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
  if (amounts.length > 0) {
    await tx.insert(billPayment).values(amounts.map((p) => ({ shopId, billId: id, method: p.method, amount: formatMoney(p.amount) })));
  }
  if (account) {
    const entry = { shopId, customerId: account.id, branchId, billId: id, onDate: date, actor: t.actor };
    if (credit > 0n) await addEntry(tx, { ...entry, type: 'credit_used', amount: credit });
    if (udhaar > 0n) await addEntry(tx, { ...entry, type: 'bill', amount: udhaar });
  }
  const movements: Movement[] = sold.flatMap((x) => x.movements);
  await writeMovements(tx, movements, number);
  return id;
}

/** The stored bill. The caller decides who may see it (`branchId`). */
export async function billDetailOf(tx: Tx, shopId: string, billId: string): Promise<BillDetail> {
  const [b] = await tx.select().from(bill).where(and(eq(bill.shopId, shopId), eq(bill.id, billId)));
  if (!b) throw new AppError('NOT_FOUND');
  const lines = await tx.select().from(billLine).where(and(eq(billLine.shopId, shopId), eq(billLine.billId, billId))).orderBy(asc(billLine.lineNo));
  const rows = await tx.select().from(billPayment).where(and(eq(billPayment.shopId, shopId), eq(billPayment.billId, billId)));
  const [now] = await tx
    .select({ tagline: shop.tagline, footer: shopSettings.receiptFooter })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId));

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
          },
  };
}
