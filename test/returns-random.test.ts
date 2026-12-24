// Sales, returns, exchanges, cancels, payments, write-offs, reversals, price and stock changes, eight at a time. Afterwards,
// from the tables alone: movements = batches - shortage; balances = the sum of their entries; numbers without gaps; no
// line comes back more often than it was sold; and, per customer and for those without an account,
//   money in - money out = goods kept - owed - forgiven + what came back of forgiven goods -/+ what moved to another account,
// with money out never above money in. Loyalty is on, with points used and offers taken: each customer's points = what
// their bills earned less what they used, with what their returns gave and took back, and a wholly returned bill's all back;
// and = an account worked out here line by line from what is still out, a swapped line by its carried points alone. After
// every round the offer due is worked out from which goods sold with one are still out, followed through the exchanges by
// this file. The earn rate changes on the way, and at the end everything comes back and every account is at nothing.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { entriesOf } from '../src/customers.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { returnFigures, settle } from '../src/shared/returns.ts';
import { accountOf } from '../src/shared/udhaar.ts';
import { billShop, ok, q, type Body, type Item } from './bill-kit.ts';
import { exchangeForm, type Out } from './exchange-kit.ts';
import type { Reply } from './helpers.ts';

const SEED = 20261224;
const ROUNDS = 70;

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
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

const money = (paise: bigint) => formatMoney(paise);

describe('random selling, returning, exchanging and everything around it, eight at a time', () => {
  it(`keeps stock, balances, numbers and money right (seed ${SEED})`, async () => {
    const k = await billShop(app);
    const se = await k.secondBranch();
    const branches = [k.shop.branchId, se];
    const shoe = async (): Promise<Item[]> => {
      const body = {
        requestKey: randomUUID(), name: 'Shoe', categoryId: null, unitId: k.pcs, hsn: '', gstRate: '0', tracksExpiry: false,
        lowStockLevel: null, packSize: null, pieceUnitId: null, optionNames: ['Size'], details: [],
        variants: ['8', '9'].map((size) => ({ optionValues: [size], price: '60', piecePrice: null, barcode: '', openingQty: '20' })),
      };
      const id = JSON.parse((await k.owner.post('/products', body, k.at())).body).id as string;
      const rows = await q('select id from variant where product_id = $1 order by option_values', [id]);
      return rows.map((r) => ({ product: id, variant: r.id as string, price: '60', body }));
    };
    const items: Item[] = [
      ...(await shoe()),
      await k.item('Rope', { price: '10.50', stock: '30' }),
      await k.item('Tape', { price: '25', stock: '' }),
      await k.item('Lamp', { price: '150', stock: '5' }),
      await k.item('Screw', { price: '100', unitId: k.box, packSize: '10', pieceUnitId: k.pcs, piecePrice: '10', stock: '4' }),
      await k.item('Glue', { price: '40', tracksExpiry: true, stock: '6' }),
    ];
    const phones = ['9000000001', '9000000002', '9000000003'];
    const customers = [await k.customerRow(phones[0]!, 'One'), await k.customerRow(phones[1]!, 'Two'), await k.customerRow(phones[2]!, 'Three')];
    const till = await k.staff('till', ['bill.create', 'bill.return', 'bill.discount', 'loyalty.redeem'], branches);
    // Small bills, so a point for every 10. The offer and the worth of a point are the starting ones, as exchangeForm has them.
    ok(await k.owner.patch('/shop/settings', { loyaltyEnabled: true, earnPer: '10', minPoints: 5 }));
    // Two of them have their day today, typed long ago; their offer is taken, freed and taken again.
    const md = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', month: '2-digit', day: '2-digit' }).format(new Date());
    await q('update customer set birthday = $3, birthday_set_on = current_date - 30 where id in ($1, $2)', [customers[0], customers[1], md]);
    await q('update customer set anniversary = $2, anniversary_set_on = current_date - 30 where id = $1', [customers[0], md]);
    const loyaltyOf = async (phone: string) => {
      const l = (ok(await k.owner.post('/customers/lookup', { phone })).customer as Body).loyalty as { points: number; offer: 'birthday' | 'anniversary' | null };
      if (l.points < 0) count('below zero');
      return l;
    };
    // Which bill's offer each line's goods were sold with, by bill and line, as the requests of this file made them.
    const origins = new Map<string, (string | null)[]>();
    // Some of what they have, from the fewest that can be used; now and then more than they have.
    const spend = (have: number, die: number) =>
      die < 0.5 ? (have >= 5 ? 5 + Math.floor(die * 2 * (have - 5)) : undefined) : die < 0.53 ? have + 5 : undefined;

    const rng = mulberry32(SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const ran: Record<string, number> = {};
    const count = (what: string) => (ran[what] = (ran[what] ?? 0) + 1);
    const bills: { id: string; branch: string; exchange: boolean }[] = [];
    const METHODS = ['cash', 'upi', 'card'] as const;
    const priceOf = async (i: Item) => (await q('select price::text as p from variant where id = $1', [i.variant]))[0]!.p as string;

    // A refusal is allowed only with one of these codes; anything else fails the run.
    const allow = (r: Reply, what: string, codes: string[]): Body | null => {
      if (r.statusCode < 300) {
        count(what);
        return r.body ? (JSON.parse(r.body) as Body) : {};
      }
      expect(codes, `seed ${SEED}, ${what}: ${r.body}`).toContain(JSON.parse(r.body).error.code);
      count(`${what} refused`);
      return null;
    };

    const sell = async (branch: string, who: number, item: Item, qty: number, way: 'cash' | 'udhaar' | 'credit' | 'mixed' | 'walkin' | 'short', die = 1) => {
      const price = await priceOf(item);
      const lines = [k.line(item, { qty: String(qty), seen: { price, gstRate: '0' } })];
      const has = way === 'walkin' ? null : await loyaltyOf(phones[who]!);
      const points = has ? spend(has.points, die) : undefined;
      const total = billTotals([{ price: parseMoney(price), qty: parseQty(String(qty)), gstRate: 0n, discount: null }], {
        kind: 'normal', pricesIncludeGst: true, interstate: false, discount: null, roundOff: true,
        offer: has?.offer ? { percent: 1000n, cap: 20000n } : undefined,
        points: points === undefined ? undefined : BigInt(points) * 10n,
      }).total;
      let pay: Record<string, string> = { cash: money(total) };
      let letGo: Body | undefined;
      if (way === 'udhaar') pay = { udhaar: money(total) };
      if (way === 'mixed') pay = { cash: money(total / 2n), udhaar: money(total - total / 2n) };
      if (way === 'credit') {
        const balance = await k.balanceOf(customers[who]!);
        const held = balance.startsWith('-') ? parseMoney(balance.slice(1)) : 0n;
        const use = held < total ? held : total;
        pay = { ...(use > 0n ? { credit: money(use) } : {}), ...(total - use > 0n ? { cash: money(total - use) } : {}) };
        if (use > 0n) count('credit used');
      }
      if (way === 'short' && total > 200n) {
        pay = { cash: money(total - 200n) };
        letGo = { note: '' };
      }
      // Points can cover a whole bill: then nothing is paid in any way.
      pay = Object.fromEntries(Object.entries(pay).filter(([, amount]) => amount !== '0.00'));
      const body = k.billBody(lines, {
        pay, customer: way === 'walkin' ? null : k.person(phones[who]!, 'x'), ...(letGo ? { letGo } : {}),
        seenTotal: money(total),
        seen: { pricesIncludeGst: true, roundBills: true, offer: has?.offer ?? null },
        ...(points === undefined ? {} : { points }),
      });
      // A refusal for too few points only where points were asked: below zero stops nothing else.
      const codes = ['NOT_ENOUGH_CREDIT', 'PRICE_CHANGED', 'CREDIT_LIMIT', 'VALIDATION', ...(points === undefined ? [] : ['NOT_ENOUGH_POINTS'])];
      const made = allow(await k.owner.post('/bills', body, k.at(branch)), 'bill', codes);
      if (made) {
        bills.push({ id: made.id, branch, exchange: false });
        origins.set(made.id, made.lines.map(() => (made.loyalty?.offer ? (made.id as string) : null)));
      }
      if (made?.loyalty?.used > 0) count('used points');
      if (made?.loyalty?.offer) count('offer');
      return made;
    };

    // What of a bill can still come back, chosen with three numbers drawn beforehand.
    const chooseBack = (state: Body, dice: number[]) =>
      (state.lines as Body[])
        .filter((l) => parseQty(l.left) > 0n)
        .map((l, i) => [l.lineNo as number, String(1 + Math.floor(dice[i % dice.length]! * Number(l.left))), dice[(i + 1) % dice.length]! < 0.85] as [number, string, boolean]);

    const takeBack = async (billId: string, branch: string, dice: number[], give: 'money' | 'credit', who: number) => {
      const state = allow(await k.owner.get(`/bills/${billId}/return`, k.at(branch)), 'form', ['ALREADY_CANCELLED']);
      if (!state) return;
      const back = chooseBack(state, dice);
      if (back.length === 0) return;
      const m = parseMoney;
      const sold = {
        lines: state.lines.map((l: Body) => ({ qty: parseQty(l.sold), back: parseQty(l.back), out: Object.fromEntries(Object.entries(l.figures).map(([key, v]) => [key, m(v as string)])) })),
        total: m(state.total), short: m(state.short), rounded: state.rounded, goodsBack: m(state.goodsBack), valueBack: m(state.valueBack),
      };
      const { value } = returnFigures(sold as never, back.map(([no, qty]) => ({ index: no - 1, qty: parseQty(qty) })));
      const at = state.standing;
      const got = settle(value, { open: m(at.open), accountPaid: m(at.accountPaid), counterPaid: m(at.counterPaid), otherOpen: m(at.otherOpen) }, 0n);
      const body = {
        requestKey: randomUUID(),
        lines: back.map(([lineNo, qty, sellable]) => ({ lineNo, qty, sellable })),
        reason: '',
        give: got.give > 0n ? give : null,
        method: pick([...METHODS]),
        ...(give === 'credit' && state.account !== 'live' ? { customer: { phone: phones[who]!, name: 'x' } } : {}),
        outsideRules: false,
        seen: { value: money(value), lowered: money(got.lowered), give: money(got.give), returns: state.returns.length },
      };
      const made = allow(await k.owner.post(`/bills/${billId}/returns`, body, k.at(branch)), 'return', ['RETURN_CHANGED', 'ALREADY_CANCELLED', 'RETURN_NOT_ALLOWED']);
      if (made && got.give > 0n && give === 'credit' && state.account !== 'live') count('typed credit');
    };

    const exchange = async (billId: string, branch: string, dice: number[], give: 'money' | 'credit', who: number, o: { udhaar: boolean; walkIn: boolean; extra: Item | null; other: boolean; cheaper: boolean }) => {
      const state = allow(await k.owner.get(`/bills/${billId}/return`, k.at(branch)), 'form', ['ALREADY_CANCELLED']);
      if (!state) return;
      const back = chooseBack(state, dice).slice(0, 2);
      if (back.length === 0) return;
      const out: Out[] = [];
      for (const [no, qty] of back) {
        const line = state.lines[no - 1];
        const same = items.find((i) => i.variant === line.variantId)!;
        // For a shoe, sometimes the other size.
        const item = o.other && same.product === items[0]!.product ? items[same === items[0] ? 1 : 0]! : same;
        const price = line.inPieces ? '10' : await priceOf(item);
        const swap = line.swapPrice !== null && parseMoney(line.swapPrice) === parseMoney(price);
        out.push({ item, qty, price, inPieces: line.inPieces, ...(swap && dice[2]! < 0.85 ? { swapOf: no } : {}) });
      }
      // Something cheap instead of all that came back.
      if (o.cheaper) out.splice(0, out.length, { item: items[2]!, price: await priceOf(items[2]!) });
      if (o.extra) out.push({ item: o.extra, price: await priceOf(o.extra) });
      const customer = o.walkIn || state.account === 'live' ? null : { phone: phones[who]!, name: 'x', gstin: '', placeOfSupply: '', address: '' };
      const c = dice[0]! < 0.3 ? till : k.owner;
      let body: Body;
      let asked: number | undefined;
      try {
        // The offer and points the screen would show: of the old bill's live customer, who is the new bill's.
        const l = state.loyalty;
        const freed = l?.offerLines.every((no: number) => back.some(([n, qty]) => n === no && state.lines[n - 1].left === qty) && !out.some((x) => x.swapOf === no));
        const offer = l && ((freed ? l.offerIfAllBack : l.offer) ?? undefined);
        const points = l ? spend(l.points, dice[1]!) : undefined;
        asked = points;
        body = await exchangeForm(k, billId, back, out, { udhaar: o.udhaar, customer, give: null, ...(offer ? { offer } : {}), ...(points ? { points } : {}) }, c, branch);
      } catch (error) {
        // Cancelled, or returned from, since the form was read.
        if (!String(error).includes('ALREADY_CANCELLED')) throw error;
        return;
      }
      // A walk-in's money can be kept only under a number on the new bill.
      const way = customer === null && state.account !== 'live' ? 'money' : give;
      body.rest = { give: parseMoney(body.seen.give) > 0n ? way : null, method: pick([...METHODS]) };
      const made = allow(await c.post(`/bills/${billId}/exchange`, body, k.at(branch)), 'exchange', [
        'RETURN_CHANGED', 'ALREADY_CANCELLED', 'PRICE_CHANGED', 'RETURN_NOT_ALLOWED', 'CREDIT_LIMIT', 'VALIDATION', ...(asked ? ['NOT_ENOUGH_POINTS'] : []),
      ]);
      if (!made) return;
      bills.push({ id: made.bill.id, branch, exchange: true });
      origins.set(
        made.bill.id,
        made.bill.lines.map((l: Body, i: number) => (l.swap ? origins.get(billId)![body.bill.lines[i].swapOf - 1]! : made.bill.loyalty?.offer ? made.bill.id : null)),
      );
      if (made.bill.loyalty?.used > 0) count('used points in exchange');
      if (made.bill.loyalty?.offer) count('offer in exchange');
      if (made.bill.lines.some((l: Body) => l.swap)) count('swap');
      if (made.bill.payments.some((p: Body) => p.method === 'udhaar')) count('exchange udhaar');
      if (made.bill.payments.some((p: Body) => p.method === 'cash')) count('paid the difference');
      if (parseMoney(made.return.given) > 0n) count('money back in exchange');
      if (parseMoney(made.return.kept) > 0n) count('credit from exchange');
    };

    const cancel = async (chosen: { id: string; branch: string; exchange: boolean }, keep: boolean, who: number) => {
      const seen = allow(await k.owner.get(`/bills/${chosen.id}/cancel`, k.at(chosen.branch)), 'preview', ['ALREADY_CANCELLED', 'HAS_RETURN']);
      if (!seen) return;
      const kept = keep && seen.account === 'live' && seen.keepAllowed;
      const body = {
        requestKey: randomUUID(), reason: 'x', money: kept ? 'keep' : 'give_back', method: pick([...METHODS]),
        seenGiveBack: seen.giveBack, seenMustKeep: seen.mustKeep,
        ...(seen.account !== 'live' && seen.mustKeep !== '0.00' ? { customer: { phone: phones[who]!, name: 'x' } } : {}),
      };
      const done = allow(await k.owner.post(`/bills/${chosen.id}/cancel`, body, k.at(chosen.branch)), 'cancel', ['ALREADY_CANCELLED', 'CANCEL_CHANGED', 'HAS_RETURN']);
      if (done && chosen.exchange) count('cancel exchange bill');
      if (done && seen.mustKeep !== '0.00') count('had to keep');
    };

    // Every random choice is made before anything of the round runs.
    const operation = (): (() => Promise<unknown>) => {
      const branch = pick(branches);
      const who = int(0, customers.length - 1);
      const customerId = customers[who]!;
      const dice = [rng(), rng(), rng()];
      const r = rng();
      const give = rng() < 0.5 ? 'money' : 'credit';
      // The newest bills most often: they are the ones with something left on them.
      const recent = () => bills[Math.max(0, bills.length - 1 - int(0, 15))]!;

      if (r < 0.24 || bills.length === 0) {
        const item = pick(items);
        const qty = int(1, 3);
        const way = pick(['cash', 'udhaar', 'udhaar', 'credit', 'mixed', 'walkin', 'short'] as const);
        return () => sell(branch, who, item, qty, way, dice[0]!);
      }
      if (r < 0.38) {
        const chosen = rng() < 0.7 ? recent() : pick(bills);
        return () => takeBack(chosen.id, chosen.branch, dice, give, who);
      }
      if (r < 0.62) {
        const chosen = rng() < 0.7 ? recent() : pick(bills);
        const o = { udhaar: rng() < 0.5, walkIn: rng() < 0.4, extra: rng() < 0.4 ? pick(items.slice(2, 5)) : null, other: rng() < 0.5, cheaper: rng() < 0.3 };
        return () => exchange(chosen.id, chosen.branch, dice, give, who, o);
      }
      if (r < 0.72) {
        const exchanged = bills.filter((b) => b.exchange);
        const chosen = exchanged.length > 0 && rng() < 0.5 ? pick(exchanged) : recent();
        const keep = rng() < 0.5;
        return () => cancel(chosen, keep, who);
      }
      if (r < 0.78) {
        const share = int(1, 100);
        const method = pick([...METHODS]);
        return async () => {
          const balance = await k.balanceOf(customerId);
          const amount = balance.startsWith('-') ? 0n : (parseMoney(balance) * BigInt(share)) / 100n;
          if (amount > 0n) allow(await k.account(customerId, 'payments', { amount: money(amount), method }, branch), 'payment', ['VALIDATION']);
        };
      }
      if (r < 0.83) {
        const share = int(1, 100);
        return async () => {
          const balance = await k.balanceOf(customerId);
          const amount = balance.startsWith('-') ? 0n : (parseMoney(balance) * BigInt(share)) / 100n;
          if (amount > 0n) allow(await k.account(customerId, 'write-offs', { amount: money(amount), reason: 'x' }, branch), 'write-off', ['VALIDATION']);
        };
      }
      if (r < 0.89) {
        const which = int(0, 99);
        return async () => {
          const rows = await q(
            "select id from customer_entry e where customer_id = $1 and type in ('payment', 'write_off') and not exists (select 1 from customer_entry r where r.reverses = e.id) order by created_at",
            [customerId],
          );
          if (rows.length === 0) return;
          allow(await k.account(customerId, `entries/${rows[which % rows.length]!.id}/reverse`, { reason: 'x' }, branch), 'reversal', ['VALIDATION']);
        };
      }
      if (r < 0.92) {
        const method = pick([...METHODS]);
        return async () => {
          const balance = await k.balanceOf(customerId);
          if (balance.startsWith('-')) allow(await k.account(customerId, 'refunds', { amount: balance.slice(1), method }, branch), 'refund', ['VALIDATION']);
        };
      }
      if (r < 0.94) {
        // Money back switched off and on again.
        const on = rng() < 0.5;
        return () => q('update shop_settings set return_money = $1', [on]);
      }
      if (r < 0.955) {
        const item = pick(items.slice(2, 5));
        const price = pick(['10.50', '25', '37', '150']);
        return () => q('update variant set price = $2 where id = $1', [item.variant, price]);
      }
      if (r < 0.975) {
        const per = pick(['10', '20', '100']);
        const pts = pick([1, 2, 5]);
        return async () => {
          await q('update shop_settings set earn_per = $1, earn_points = $2', [per, pts]);
          count('rate change');
        };
      }
      const item = pick(items);
      const qty = String(int(1, 5));
      return async () => {
        const body = { requestKey: randomUUID(), variantId: item.variant, qty, inPieces: false, expiryDate: null, source: '', notes: '' };
        allow(await k.owner.post('/stock/in', body, k.at(branch)), 'stock in', []);
      };
    };

    // Every line of every bill, with how much of it is still out.
    const linesNow = () => q(`
      select l.bill_id, l.line_no, l.qty::text as qty, l.swap, l.amount::text as amount, l.line_discount::text as line_discount, l.total::text as total,
        l.points_used, l.points_earned, coalesce((select sum(r.qty) from bill_return_line r where r.bill_id = l.bill_id and r.line_no = l.line_no), 0)::text as back
      from bill_line l order by l.bill_id, l.line_no`);
    // The offer each customer is due: not one of which goods sold with it are still out.
    const offersAsDue = async () => {
      const lines = await linesNow();
      const all = new Map((await q('select id, customer_id, offer_kind, cancelled_at from bill')).map((b) => [b.id as string, b]));
      for (const [who, kinds] of [[0, ['birthday', 'anniversary']], [1, ['birthday']]] as const) {
        const held = new Set(
          lines.flatMap((l) => {
            const from = origins.get(l.bill_id)?.[l.line_no - 1];
            const sold = from ? all.get(from)! : null;
            const out = all.get(l.bill_id)!.cancelled_at === null && parseQty(l.qty) > parseQty(l.back);
            return out && sold && sold.customer_id === customers[who] ? [sold.offer_kind as string] : [];
          }),
        );
        const due = kinds.find((kind) => !held.has(kind)) ?? null;
        expect((await loyaltyOf(phones[who]!)).offer, `seed ${SEED}: offer of ${who}`).toBe(due);
      }
    };

    // The account again, line by line, without the shared arithmetic: what is still out of each live bill.
    const round = (value: bigint, part: bigint, of: bigint) => (of === 0n ? 0n : (2n * value * part + of) / (2n * of));
    const account = async () => {
      const lines = await linesNow();
      const rows = await q(`select id, customer_id, rounded, total::text as total, short::text as short, own_paid::text as own_paid,
        points_used, points_earned, earn_points, earn_per::text as earn_per from bill where cancelled_at is null and customer_id is not null`);
      const points = new Map<string, bigint>();
      for (const b of rows) {
        const mine = lines.filter((l) => l.bill_id === b.id);
        const own = mine.filter((l) => !l.swap);
        expect([b.own_paid === null, own.length === mine.length], `seed ${SEED}: own paid of ${b.id}`).toEqual([own.length === mine.length, own.length === mine.length]);
        let n = 0n;
        let used = BigInt(b.points_used);
        let earned = BigInt(b.points_earned);
        for (const l of mine.filter((x) => x.swap)) {
          const [qty, back] = [parseQty(l.qty), parseQty(l.back)];
          used -= BigInt(l.points_used);
          earned -= BigInt(l.points_earned);
          n += BigInt(l.points_earned) - round(BigInt(l.points_earned), back, qty);
          n -= BigInt(l.points_used) - round(BigInt(l.points_used), back, qty);
        }
        if (own.some((l) => parseQty(l.back) < parseQty(l.qty))) {
          let [worth, all, goods, anyBack] = [0n, 0n, 0n, false];
          for (const l of own) {
            const [qty, back] = [parseQty(l.qty), parseQty(l.back)];
            const net = parseMoney(l.amount) - parseMoney(l.line_discount);
            worth += round(net, back, qty);
            all += net;
            goods += round(parseMoney(l.total), back, qty);
            anyBack ||= back > 0n;
          }
          if (b.rounded) goods = round(goods, 1n, 100n) * 100n;
          const left = parseMoney(b.own_paid ?? formatMoney(parseMoney(b.total) - parseMoney(b.short))) - goods;
          const again = b.earn_per === null || left <= 0n ? 0n : (left / parseMoney(b.earn_per)) * BigInt(b.earn_points);
          n += anyBack && again < earned ? again : earned;
          n -= used - round(used, worth, all);
        }
        points.set(b.customer_id, (points.get(b.customer_id) ?? 0n) + n);
      }
      for (const [who, id] of customers.entries()) {
        expect((await loyaltyOf(phones[who]!)).points, `seed ${SEED}: account of ${who}`).toBe(Number(points.get(id) ?? 0n));
      }
    };
    // Customers with several open bills from the start.
    for (let who = 0; who < customers.length; who++) {
      for (const item of [items[0]!, items[4]!, items[2]!]) await sell(branches[0]!, who, item, 2, 'udhaar');
    }
    for (let round = 0; round < ROUNDS; round++) {
      const operations = Array.from({ length: 8 }, operation);
      await Promise.all(operations.map((op) => op()));
      await offersAsDue();
      await account();
    }

    // What the random operations reach depends on the order they land in. So that every kind happens whatever that order
    // is, a fourth customer goes through the rarer ones once.
    phones.push('9000000004');
    customers.push(await k.customerRow(phones[3]!, 'Four'));
    await q('update shop_settings set return_money = true');
    for (const [i, price] of [[2, '10.50'], [4, '150']] as const) await q('update variant set price = $2 where id = $1', [items[i]!.variant, price]);
    // 0.6: the script asks for no points of its own accord.
    const [main, dice] = [branches[0]!, [0.6, 0.6, 0.6]];
    const plain = { udhaar: false, walkIn: true, extra: null, other: false, cheaper: false };
    const owed = (await sell(main, 3, items[2]!, 1, 'udhaar'))!;
    await exchange(owed.id, main, dice, 'money', 3, { ...plain, udhaar: true, walkIn: false });
    await exchange((await sell(main, 3, items[4]!, 1, 'walkin'))!.id, main, dice, 'money', 3, { ...plain, cheaper: true });
    await exchange((await sell(main, 3, items[4]!, 1, 'walkin'))!.id, main, dice, 'credit', 3, { ...plain, walkIn: false, cheaper: true });
    await takeBack((await sell(main, 3, items[4]!, 1, 'walkin'))!.id, main, dice, 'credit', 3);
    await sell(main, 3, items[2]!, 1, 'credit');
    ok(await k.account(customers[3]!, 'refunds', { amount: (await k.balanceOf(customers[3]!)).slice(1), method: 'cash' }, main));
    count('refund');
    await exchange((await sell(main, 3, items[2]!, 2, 'walkin'))!.id, main, dice, 'money', 3, plain);
    await q('update shop_settings set return_money = false');
    await cancel(bills.at(-1)!, false, 3);
    // Points used, then swapped, then the swapped goods taken back and another bill cancelled.
    await sell(main, 3, items[4]!, 2, 'cash');
    const spent = (await sell(main, 3, items[2]!, 3, 'cash', 0.25))!;
    await q('update shop_settings set return_money = true');
    await exchange(spent.id, main, dice, 'money', 3, { ...plain, walkIn: false });
    await cancel({ id: (await sell(main, 3, items[2]!, 3, 'cash', 0.25))!.id, branch: main, exchange: false }, false, 3);

    // Below zero: points earned on a bill, spent on a second, and the first comes back. And a bill without points then.
    await q('update shop_settings set earn_per = 10, earn_points = 1');
    const earner = (await sell(main, 3, items[4]!, 3, 'cash', 0.6))!;
    await q('update shop_settings set earn_per = 1000'); // the second earns nothing back
    await sell(main, 3, items[4]!, 3, 'cash', 0.4999999);
    await takeBack(earner.id, main, [0.999999, 0.999999, 0.999999], 'money', 3);
    expect((await loyaltyOf(phones[3]!)).points, `seed ${SEED}: below zero`).toBeLessThan(0);
    expect(await sell(main, 3, items[2]!, 1, 'cash', 0.6)).not.toBeNull();

    // The run must have reached every case.
    for (const what of [
      'bill', 'return', 'typed credit', 'exchange', 'swap', 'exchange udhaar', 'paid the difference', 'money back in exchange',
      'credit from exchange', 'cancel', 'cancel exchange bill', 'had to keep', 'credit used', 'payment', 'write-off', 'reversal', 'refund',
      'used points', 'offer', 'used points in exchange', 'rate change', 'below zero',
    ]) {
      expect(ran[what] ?? 0, `seed ${SEED}: ${what} never ran ${JSON.stringify(ran)}`).toBeGreaterThan(0);
    }

    // Movements (in pieces) = batches - what was sold without stock.
    const held = await q(`
      select v.id, b.id as branch,
        (select coalesce(sum(case when m.in_pieces then m.qty else m.qty * coalesce(p.pack_size, 1) end
                     * case when m.type in ('out', 'write_off', 'sale') then -1 else 1 end), 0)
           from stock_movement m where m.variant_id = v.id and m.branch_id = b.id)::numeric(20,3)::text as moved,
        ((select coalesce(sum(s.qty * coalesce(p.pack_size, 1) + s.loose_qty), 0) from stock_batch s where s.variant_id = v.id and s.branch_id = b.id)
         - (select coalesce(sum(t.short_qty * coalesce(p.pack_size, 1) + t.short_loose), 0) from stock t where t.variant_id = v.id and t.branch_id = b.id))::numeric(20,3)::text as held
      from variant v join product p on p.id = v.product_id cross join branch b order by 1, 2`);
    expect(held.map((r) => r.moved), `seed ${SEED}: stock`).toEqual(held.map((r) => r.held));

    // Every balance is the sum of its entries, and its open debts and credit account for all of it.
    for (const id of customers) {
      const [{ sum: stored }] = (await q('select coalesce(sum(amount), 0)::text as sum from customer_entry where customer_id = $1', [id])) as [{ sum: string }];
      expect(Number(await k.balanceOf(id)), `seed ${SEED}: balance`).toBe(Number(stored));
      const account = accountOf(await withShop(k.shop.shopId, (tx) => entriesOf(tx, k.shop.shopId, id)));
      expect(account.unbacked, `seed ${SEED}: unbacked`).toBe(0n);
      expect(account.open.reduce((s, d) => s + d.left, 0n), `seed ${SEED}: open debts`).toBe(account.balance > 0n ? account.balance : 0n);
    }

    // Numbers without gaps, in every series of every branch.
    const numbers = await q(`
      select branch_id, regexp_replace(number, '[0-9]+$', '') as series, array_agg(substring(number from '[0-9]+$')::int order by 1) as n
      from (select branch_id, number from bill union all select branch_id, number from bill_return
            union all select branch_id, receipt_no from customer_entry where receipt_no is not null) x
      group by 1, 2`);
    for (const series of numbers) {
      const sorted = [...series.n].sort((a, b) => a - b);
      expect(sorted, `seed ${SEED}: ${series.series}`).toEqual(sorted.map((_, i) => i + 1));
    }

    const none = async (what: string, query: string) => expect(await q(query), `seed ${SEED}: ${what}`).toEqual([]);
    await none('payments + short = total', 'select b.number from bill b where b.total <> b.short + coalesce((select sum(p.amount) from bill_payment p where p.bill_id = b.id), 0)');
    await none('back more than sold', `select l.bill_id from bill_line l join bill_return_line r on r.bill_id = l.bill_id and r.line_no = l.line_no
      group by l.bill_id, l.line_no, l.qty having sum(r.qty) > l.qty`);
    await none('worth more than paid for', 'select b.number from bill b join bill_return r on r.bill_id = b.id group by b.id having sum(r.value) > b.total - b.short');
    await none('all back is all of it', `select b.number from bill b join bill_return r on r.bill_id = b.id group by b.id
      having bool_or(r.everything) and sum(r.value) <> b.total - b.short`);
    await none('a returned bill was cancelled', 'select b.number from bill b where b.cancelled_at is not null and exists (select 1 from bill_return r where r.bill_id = b.id)');
    await none('the exchange payment is what the return says', `select r.number from bill_return r left join bill n on n.exchange_return_id = r.id
      left join bill_payment p on p.bill_id = n.id and p.method = 'exchange' where coalesce(p.amount, 0) <> r.exchanged`);

    // Points: per bill and per customer, the entries are what the bills and returns say. A walk-in has none.
    const per = `select b.id, b.customer_id,
        (case when b.cancelled_at is null then b.points_earned - b.points_used else 0 end
          + coalesce((select sum(r.points_back - r.points_taken) from bill_return r where r.bill_id = b.id and b.customer_id is not null), 0))::int as points
      from bill b`;
    await none('the entries of a bill', `select p.id, p.points, coalesce(e.points, 0) as entries from (${per}) p
      left join (select bill_id, sum(points)::int as points from points_entry group by bill_id) e on e.bill_id = p.id
      where p.points <> coalesce(e.points, 0)`);
    for (const [who, id] of customers.entries()) {
      const [row] = await q(`select coalesce(sum(points), 0)::int as n from (${per}) p where customer_id = $1`, [id]);
      expect((await loyaltyOf(phones[who]!)).points, `seed ${SEED}: points of ${who}`).toBe(row!.n);
    }
    await none('entries of another customer than the bill', 'select e.id from points_entry e join bill b on b.id = e.bill_id where e.customer_id is distinct from b.customer_id');
    await none('more points back or taken than the bill has', `select b.id from bill b join bill_return r on r.bill_id = b.id group by b.id
      having sum(r.points_back) > b.points_used or sum(r.points_taken) > b.points_earned`);
    await none('all back is all the points', `select b.id from bill b join bill_return r on r.bill_id = b.id where b.customer_id is not null group by b.id
      having bool_or(r.everything) and (sum(r.points_back) <> b.points_used or sum(r.points_taken) <> b.points_earned)`);
    // Spent only what was there, at every bill that was not an exchange's: no two counters spent the same points.
    await none('spent more than was there', `select * from (
        select e.id, e.type, b.exchange_return_id, sum(e.points) over (partition by e.customer_id order by e.created_at, e.id) as balance
        from points_entry e join bill b on b.id = e.bill_id) x
      where x.type = 'use' and x.exchange_return_id is null and x.balance < 0`);

    await account();
    // A swap line carries something only to the same customer; where all that came back was swapped, all of it.
    await none('points carried to another customer', `select n.id from bill n join bill_return r on r.id = n.exchange_return_id join bill o on o.id = r.bill_id
      join bill_line l on l.bill_id = n.id where n.customer_id is distinct from o.customer_id and (l.points_used <> 0 or l.points_earned <> 0)`);
    await none('an even swap carries all the return moves', `select r.id from bill_return r join bill o on o.id = r.bill_id
      join bill n on n.exchange_return_id = r.id and n.customer_id = o.customer_id
      join lateral (select coalesce(sum(qty) filter (where swap), 0) as qty, sum(points_used) as used, sum(points_earned) as earned from bill_line where bill_id = n.id) c on true
      where c.qty = (select sum(qty) from bill_return_line where return_id = r.id) and (c.used <> r.points_back or c.earned <> r.points_taken)`);

    // Money, per customer and for those without an account. Kept credit and exchange money can move to another account.
    const rows = await q(`
      with moved as (
        select b.customer_id as source, e.customer_id as target, -e.amount as amount
          from customer_entry e join bill b on b.id = e.bill_id where e.type = 'credit_kept' and e.customer_id is distinct from b.customer_id
        union all
        select o.customer_id, n.customer_id, r.exchanged from bill_return r join bill o on o.id = r.bill_id join bill n on n.exchange_return_id = r.id
          where o.customer_id is distinct from n.customer_id
      ), party as (select id from customer union all select null)
      select c.id,
        (coalesce((select sum(p.amount) from bill b join bill_payment p on p.bill_id = b.id where b.customer_id is not distinct from c.id and p.method in ('cash', 'upi', 'card')), 0)
          + coalesce((select -sum(e.amount) from customer_entry e where e.customer_id = c.id and e.type = 'payment'), 0)
          - coalesce((select sum(r.amount) from customer_entry r join customer_entry x on x.id = r.reverses and x.type = 'payment' where r.customer_id = c.id), 0))::text as paid_in,
        (coalesce((select sum(b.returned_amount) from bill b where b.customer_id is not distinct from c.id), 0)
          + coalesce((select sum(r.given) from bill_return r join bill b on b.id = r.bill_id where b.customer_id is not distinct from c.id), 0)
          + coalesce((select sum(e.amount) from customer_entry e where e.customer_id = c.id and e.type = 'refund' and e.bill_id is null), 0))::text as handed_out,
        (coalesce((select sum(b.total - b.short) from bill b where b.customer_id is not distinct from c.id and b.cancelled_at is null), 0)
          - coalesce((select sum(r.value - r.lost) from bill_return r join bill b on b.id = r.bill_id where b.customer_id is not distinct from c.id), 0))::text as goods,
        coalesce((select sum(e.amount) from customer_entry e where e.customer_id = c.id), 0)::text as owed,
        coalesce((select -sum(e.amount) from customer_entry e left join customer_entry x on x.id = e.reverses
          where e.customer_id = c.id and (e.type = 'write_off' or (e.type = 'reversal' and x.type = 'write_off'))), 0)::text as forgiven,
        coalesce((select sum(amount) from moved where target is not distinct from c.id), 0)::text as moved_in,
        coalesce((select sum(amount) from moved where source is not distinct from c.id), 0)::text as moved_out
      from party c`);
    const signed = (text: string) => (text.startsWith('-') ? -parseMoney(text.slice(1)) : parseMoney(text));
    for (const row of rows) {
      const [paidIn, out, goods, owed, forgiven, movedIn, movedOut] = ['paid_in', 'handed_out', 'goods', 'owed', 'forgiven', 'moved_in', 'moved_out'].map((key) => signed(row[key]));
      expect(paidIn! - out!, `seed ${SEED}: money of ${row.id} ${JSON.stringify(row)}`).toBe(goods! - owed! - forgiven! - movedIn! + movedOut!);
      expect(out! <= paidIn! + movedIn!, `seed ${SEED}: handed out ${row.id} ${JSON.stringify(row)}`).toBe(true);
    }

    // Everything comes back: nothing is left on any account, and each offer is due again.
    await q('update shop_settings set return_money = true, return_exchange = true, return_credit = true, return_days = null');
    const full = [0.999999, 0.999999, 0.999999];
    for (const b of bills) await takeBack(b.id, b.branch, full, 'money', 0);
    expect((await linesNow()).length).toBeGreaterThan(0);
    await none('a line still out', `select l.bill_id from bill_line l join bill b on b.id = l.bill_id where b.cancelled_at is null
      and l.qty > coalesce((select sum(r.qty) from bill_return_line r where r.bill_id = l.bill_id and r.line_no = l.line_no), 0)`);
    await account();
    for (const [who] of customers.entries()) expect((await loyaltyOf(phones[who]!)).points, `seed ${SEED}: all back, ${who}`).toBe(0);
    await offersAsDue();

    // With nothing out, one offer goes along a chain: swapped, swapped again, then that bill cancelled or taken back.
    for (const cancelled of [false, true]) {
      let last = (await sell(main, 1, items[4]!, 1, 'cash'))!;
      expect(last.loyalty.offer, `seed ${SEED}: the chain starts with the offer`).not.toBeNull();
      for (let n = 0; n < 2; n++) {
        const before = bills.length;
        await exchange(last.id, main, dice, 'money', 1, { ...plain, walkIn: false });
        expect(bills.length).toBe(before + 1);
        last = ok(await k.owner.get(`/bills/${bills.at(-1)!.id}`, k.at(main)));
        expect(last.lines[0].swap).toBe(true);
        await offersAsDue();
      }
      if (cancelled) await cancel({ id: last.id, branch: main, exchange: true }, false, 1);
      else await takeBack(last.id, main, full, 'money', 1);
      await offersAsDue();
    }
  }, 180_000);
});
