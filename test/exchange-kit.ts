// The body of an exchange as the screen fills it: the figures from the return form and the shared arithmetic.
import { randomUUID } from 'node:crypto';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { carriedShort, returnFigures, settle, swapFigures } from '../src/shared/returns.ts';
import { ok, q, type Body, type Item, type Kit } from './bill-kit.ts';
import type { Client } from './helpers.ts';

const m = parseMoney;
export type Back = [lineNo: number, qty: string, sellable?: boolean];
export type Out = { item: Item; qty?: string; swapOf?: number; price?: string; rate?: string; inPieces?: boolean; typedPrice?: string };
export type Opt = { udhaar?: boolean; pay?: Body; customer?: Body | null; give?: 'money' | 'credit' | null; kind?: string; letGo?: string; reason?: string; outsideRules?: boolean; offer?: 'birthday' | 'anniversary'; points?: number };

export async function exchangeForm(k: Kit, billId: string, back: Back[], out: Out[], o: Opt = {}, c: Client = k.owner, branch = k.shop.branchId): Promise<Body> {
  const s = ok(await c.get(`/bills/${billId}/return`, k.at(branch)));
  const [settings] = await q('select prices_include_gst as incl, round_bills as round from shop_settings where shop_id = $1', [k.shop.shopId]);
  const fig = (f: Body) => Object.fromEntries(Object.entries(f).map(([key, v]) => [key, m(v as string)])) as never;
  const sold = {
    lines: s.lines.map((l: Body) => ({ qty: parseQty(l.sold), back: parseQty(l.back), out: fig(l.figures) })),
    total: m(s.total), short: m(s.short), rounded: s.rounded, goodsBack: m(s.goodsBack), valueBack: m(s.valueBack),
  };
  const r = returnFigures(sold, back.map(([no, qty]) => ({ index: no - 1, qty: parseQty(qty) })));
  const at = { open: m(s.standing.open), accountPaid: m(s.standing.accountPaid), counterPaid: m(s.standing.counterPaid), otherOpen: m(s.standing.otherOpen) };
  const free = settle(r.value, at, 0n);
  const kind = o.kind ?? s.kind;

  const taken = new Map<number, bigint>();
  const lines = out.map((x) => {
    const qty = parseQty(x.qty ?? '1');
    const line = { price: m(x.price ?? x.item.price), qty, gstRate: m(x.rate ?? '0'), discount: null };
    if (x.swapOf === undefined) return line;
    const i = x.swapOf - 1;
    const already = taken.get(i) ?? 0n;
    taken.set(i, already + qty);
    const came = parseQty(back.find((b) => b[0] === x.swapOf)?.[1] ?? '0');
    // Not coming back, or more than came back: the server refuses it, so any figures do.
    if (already + qty > came) return line;
    return { ...line, fixed: swapFigures({ ...sold.lines[i]!, back: sold.lines[i]!.back + already }, { index: i, qty: came - already }, qty) };
  });
  const options = { kind: kind as never, pricesIncludeGst: settings!.incl as boolean, interstate: false, discount: null, roundOff: settings!.round as boolean };
  const swaps = lines.filter((l) => 'fixed' in l);
  const against = swaps.length === 0 ? undefined : { lines: r.lines.reduce((n, l) => n + l.total, 0n), goods: r.goods };
  // With the shop's starting values: a 10% offer of up to 200, and 10 points to the rupee.
  const loyalty = {
    offer: o.offer ? { percent: 1000n, cap: 20000n } : undefined,
    points: o.points === undefined ? undefined : BigInt(o.points) * 10n,
  };
  const total = billTotals(lines, { ...options, ...loyalty, against }).total;
  const carried = carriedShort(swaps.length === 0 ? 0n : billTotals(swaps, { ...options, against }).total, r.value, free);

  const typed = o.udhaar ? free.lowered : m(o.pay?.udhaar ?? '0');
  const onUdhaar = s.account !== 'live' ? 0n : typed < free.lowered ? typed : free.lowered;
  const room = total - carried - onUdhaar;
  const paid = free.fromAccount + free.fromCounter;
  const used = room <= 0n ? 0n : paid < room ? paid : room;
  const due = total - carried - used;
  // udhaar: what came off the old bill's udhaar goes on again, and the rest is cash.
  const again = o.udhaar && s.account === 'live' ? (free.lowered < due ? free.lowered : due) : 0n;
  const pay = o.pay ?? {
    ...(again > 0n ? { udhaar: formatMoney(again) } : {}),
    ...(due - again > 0n ? { cash: formatMoney(due - again) } : {}),
  };
  const give = settle(r.value, at, used).give;

  return {
    requestKey: randomUUID(),
    back: { lines: back.map(([lineNo, qty, sellable = true]) => ({ lineNo, qty, sellable })), reason: o.reason ?? '', outsideRules: o.outsideRules ?? false },
    bill: {
      kind,
      lines: out.map((x) => ({
        variantId: x.item.variant,
        inPieces: x.inPieces ?? false,
        qty: x.qty ?? '1',
        discount: null,
        ...(x.typedPrice === undefined ? {} : { typedPrice: x.typedPrice }),
        seen: { price: x.price ?? x.item.price, gstRate: x.rate ?? '0' },
        ...(x.swapOf === undefined ? {} : { swapOf: x.swapOf }),
      })),
      discount: null,
      customer: o.customer ?? null,
      payments: pay,
      ...(o.letGo === undefined ? {} : { letGo: { note: o.letGo } }),
      ...(o.points === undefined ? {} : { points: o.points }),
      seenTotal: formatMoney(total),
      seen: { pricesIncludeGst: settings!.incl, roundBills: settings!.round, ...(o.offer ? { offer: o.offer } : {}) },
    },
    rest: { give: o.give !== undefined ? o.give : give > 0n ? 'money' : null, method: 'cash' },
    seen: { value: formatMoney(r.value), lowered: formatMoney(free.lowered), used: formatMoney(used), give: formatMoney(give), returns: s.returns.length },
  };
}

