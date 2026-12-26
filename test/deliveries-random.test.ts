// Thousands of bills, exchanges, returns, cancels and stock changes through the real functions, one after another, with
// bills from before the update among them. After every 100 steps the rows are checked with arithmetic of their own:
// no delivery loses goods or money, stock equals its movements, and nothing waits beside stock that could settle it.
// Purchases are recorded, changed, cancelled and paid among them: what a supplier is owed stays the sum of its entries.
// Their goods go back, are replaced, given up and the returns undone. The money check of the spec is the one on the
// deliveries' values below: what was sold, lost and returned plus what is on hand cost what all deliveries cost.
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { createBill, type BillContext } from '../src/bills.ts';
import { cancelBill, previewCancel } from '../src/cancel.ts';
import { closeDb, withShop, type Tx } from '../src/db/client.ts';
import { purchase as purchaseTable } from '../src/db/schema.ts';
import { comeIn, lower, raise, setValue } from '../src/deliveries.ts';
import { cancelPurchase, changePurchase, preparePurchase, writePurchase } from '../src/purchases.ts';
import { paySupplier, undoSupplierPayment } from '../src/supplier-payments.ts';
import { createSupplierReturn, replacementArrived, replacementGivenUp, undoSupplierReturn } from '../src/supplier-returns.ts';
import { standingOfSupplier } from '../src/suppliers.ts';
import { purchaseBody, purchaseChangeBody, returnArrivedBody, returnGivenUpBody, supplierReturnBody } from '../src/shared/purchase-schemas.ts';
import { purchaseTotals } from '../src/shared/purchases.ts';
import { createExchange, createReturn, returnState } from '../src/returns.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, formatQty, parseMoney, parseQty, piecePrice } from '../src/shared/decimal.ts';
import { AppError } from '../src/shared/errors.ts';
import type { ReturnState } from '../src/shared/return-schemas.ts';
import { carriedShort, returnFigures, settle } from '../src/shared/returns.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { addStock, changeBatchExpiry, clearShortage, lockForStock, removeStock, writeOffBatch, type LockedVariant, type StockTarget } from '../src/stock.ts';
import { billShop, q, type Body, type Item, type Kit } from './bill-kit.ts';

const SEED = 20261226;
const BEFORE = 150; // operations before the update
const STEPS = 3000;
const EVERY = 100;

let app: App;
let k: Kit;
beforeAll(async () => {
  app = await buildApp();
  k = await billShop(app);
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

const today = todayIn('Asia/Kolkata');
const dateAfter = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** A numeric column's text in thousandths (or paise, with two places), signed. */
const num = (text: string, places = 3): bigint => {
  const [whole, part = ''] = text.replace('-', '').split('.');
  const n = BigInt(whole!) * 10n ** BigInt(places) + BigInt(part.padEnd(places, '0'));
  return text.startsWith('-') ? -n : n;
};

type Product = Item & { size: bigint | null; decimals: boolean; tracks: boolean };

// ─── The invariants ────────────────────────────────────────────────────────

/** A supplier's balance is its entries and what its bills leave owed less the advance; a purchase's entries are what it owes. */
async function checkMoney(shopId: string, supplierId: string, where: string): Promise<void> {
  const standing = await withShop(shopId, (tx) => standingOfSupplier(tx, shopId, supplierId));
  const [entries] = await q('select coalesce(sum(amount), 0)::text as n from supplier_entry where supplier_id = $1', [supplierId]);
  expect(standing.balance, `${where}: the balance is not the entries`).toBe(num(entries!.n, 2));
  expect(standing.bills.reduce((n, b) => n + b.left, 0n) - standing.advance, `${where}: the balance is not what the bills owe less the advance`).toBe(standing.balance);

  const purchases = await q(`
    select p.id, p.state, p.prices_with_gst, p.cost_with_gst, p.discount::text as discount, p.charges::text as charges, p.typed_total::text as typed,
      (select coalesce(sum(e.amount), 0)::text from supplier_entry e where e.purchase_id = p.id and e.kind = 'purchase') as entries,
      (select json_agg(json_build_object('price', l.price::text, 'qty', l.qty::text, 'gst', l.gst_rate::text) order by l.line_no)
        from purchase_line l where l.purchase_id = p.id and not l.removed) as lines
    from purchase p where p.kind = 'purchase'`);
  const wrong = purchases.flatMap((p) => {
    const lines = (p.lines as { price: string | null; qty: string; gst: string }[]).map((l) => ({ price: l.price === null ? null : num(l.price, 2), qty: num(l.qty), gstRate: num(l.gst, 2) }));
    const terms = { pricesWithGst: p.prices_with_gst, costWithGst: p.cost_with_gst, discount: num(p.discount, 2), charges: num(p.charges, 2), typedTotal: p.typed === null ? null : num(p.typed, 2) };
    const owed = p.state === 'live' ? purchaseTotals(lines, terms).owed : 0n;
    return num(p.entries, 2) === owed ? [] : [{ id: p.id, state: p.state, entries: p.entries, owed }];
  });
  expect(wrong, `${where}: a purchase's entries are not what it owes`).toEqual([]);
}

/** Each return's goods are out exactly while it is live, and its entries are what its lines make of it. */
async function checkReturns(where: string): Promise<void> {
  const lines = await q(`
    select r.id, r.settle, r.value_off::text as off, r.undone_at is not null as undone, rl.line_no, rl.qty::text as qty, rl.value::text as value,
      rl.arrived::text as arrived, rl.given_up::text as "givenUp",
      (select coalesce(sum(u.qty), 0)::text from delivery_use u where u.supplier_return_id = r.id and u.line_no = rl.line_no) as used,
      (select coalesce(sum(e.amount), 0)::text from supplier_entry e where e.supplier_return_id = r.id and e.kind in ('return', 'return_undone')) as entries,
      (select coalesce(sum(e.amount), 0)::text from supplier_entry e where e.supplier_return_id = r.id and e.kind in ('money_back', 'money_back_undone')) as money,
      (select coalesce(sum(c.amount), 0)::text from cash_line c where c.supplier_return_id = r.id) as cash
    from supplier_return r join supplier_return_line rl on rl.return_id = r.id`);
  expect(lines.filter((l) => num(l.used) !== (l.undone ? 0n : num(l.qty))), `${where}: a return's goods are not out`).toEqual([]);
  const by = Map.groupBy(lines, (l) => l.id as string);
  const wrong = [...by.values()].flatMap((own) => {
    const r = own[0]!;
    const goods = own.reduce((n, l) => {
      const value = l.value === null ? 0n : num(l.value, 2);
      if (r.settle !== 'replacement') return n + value;
      return num(l.givenUp) === 0n ? n : n + value - (value * num(l.arrived) * 2n + num(l.qty)) / (num(l.qty) * 2n);
    }, 0n);
    const credit = r.undone || goods < num(r.off, 2) ? 0n : goods - num(r.off, 2);
    // Money came back exactly as it was recorded, and none of it stays once undone.
    const money = num(r.money, 2) === num(r.cash, 2) && (!r.undone || num(r.money, 2) === 0n);
    return num(r.entries, 2) === -credit && money ? [] : [{ ...r, credit }];
  });
  expect(wrong, `${where}: a return's entries are not what it is worth`).toEqual([]);
}

/** `made`: what came in by the engine's delivery functions called alone, which write no movement, by variant. */
async function check(made: Map<string, bigint>, where: string): Promise<void> {
  const deliveries = await q('select id, size::text as size, value::text as value, coalesce(pack_size, 1)::text as pack from delivery order by seq');
  const piles = await q(`
    select b.delivery_id, b.variant_id, b.qty::text as packs, b.loose_qty::text as loose, b.expiry_date::text as date,
      coalesce(p.pack_size, 1)::text as pack, p.tracks_expiry as tracks
    from stock_batch b join variant v on v.id = b.variant_id join product p on p.id = v.product_id`);
  const uses = await q(`
    select bill_id, line_no, movement_id, variant_id, place, delivery_id, expiry_date::text as date, in_pieces, waited, sum(qty)::text as qty
    from delivery_use group by bill_id, line_no, movement_id, supplier_return_id, variant_id, place, delivery_id, expiry_date, in_pieces, waited
    having sum(qty) <> 0`);
  const base = (b: (typeof piles)[number]) => (num(b.packs) * num(b.pack)) / 1000n + num(b.loose);

  // Nothing is ever taken back that was not there.
  expect(uses.filter((u) => num(u.qty) < 0n), `${where}: a use below zero`).toEqual([]);

  // Expired goods coming back settle nothing: no settled use carries a passed date.
  expect(uses.filter((u) => u.waited && u.date !== null && u.date < today && num(u.qty) > 0n), `${where}: an expired date settled a sale`).toEqual([]);

  // Size = on hand + the uses; value of the known deliveries = value on hand + value in uses, as one fraction each.
  const held = new Map<string, bigint>();
  const used = new Map<string, bigint>();
  for (const b of piles) held.set(b.delivery_id, (held.get(b.delivery_id) ?? 0n) + base(b));
  for (const u of uses) if (u.delivery_id !== null) used.set(u.delivery_id, (used.get(u.delivery_id) ?? 0n) + num(u.qty));
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  let [n, d] = [0n, 1n];
  let total = 0n;
  const wrong: unknown[] = [];
  for (const x of deliveries) {
    const [size, on, gone] = [num(x.size), held.get(x.id) ?? 0n, used.get(x.id) ?? 0n];
    if (on + gone !== size) wrong.push({ id: x.id, size, on, gone });
    if (x.value === null) continue;
    total += num(x.value, 2);
    if (size === 0n) continue;
    [n, d] = [n * size + num(x.value, 2) * (on + gone) * d, d * size];
    const g = gcd(n, d);
    [n, d] = [n / g, d / g];
  }
  expect(wrong, `${where}: a delivery's size is not what is on hand plus what is gone`).toEqual([]);
  expect([n, d], `${where}: value on hand and in uses is not the value of the deliveries`).toEqual([total, 1n]);

  // Stock = movements (plus what the engine functions brought without one).
  const stocks = await q(`
    select s.variant_id, s.short_qty::text as short, s.short_loose::text as loose, coalesce(p.pack_size, 1)::text as pack,
      coalesce((select sum(case when m.type in ('opening', 'in', 'sale_cancel', 'sale_return', 'count') then 1 when m.type in ('out', 'write_off', 'sale') then -1 else 0 end
        * case when m.in_pieces then m.qty else m.qty * coalesce(p.pack_size, 1) end) from stock_movement m where m.variant_id = s.variant_id), 0)::numeric(30,3)::text as moved
    from stock s join variant v on v.id = s.variant_id join product p on p.id = v.product_id order by p.name`);
  for (const s of stocks) {
    const own = piles.filter((b) => b.variant_id === s.variant_id);
    const pack = num(s.pack);
    const [shortPacks, shortLoose] = [num(s.short), num(s.loose)];
    const onHand = own.reduce((sum, b) => sum + base(b), 0n);
    expect(onHand - (shortPacks * pack) / 1000n - shortLoose, `${where}: stock is not its movements`).toBe(num(s.moved) + (made.get(s.variant_id) ?? 0n));

    // The counters are the waiting rows.
    const waiting = (inPieces: boolean) => uses.filter((u) => u.variant_id === s.variant_id && u.place === 'waiting' && u.in_pieces === inPieces).reduce((sum, u) => sum + num(u.qty), 0n);
    expect([waiting(false), waiting(true)], `${where}: short_qty and short_loose are not the waiting rows`).toEqual([(shortPacks * pack) / 1000n, shortLoose]);

    // Expired stock can't be sold. Loose pieces settle only pieces; packs settle packs and are opened for pieces.
    const sellable = own.filter((b) => !b.tracks || b.date === null || b.date >= today);
    const packs = sellable.reduce((sum, b) => sum + num(b.packs), 0n);
    const loose = sellable.reduce((sum, b) => sum + num(b.loose), 0n);
    expect(shortLoose > 0n && (packs > 0n || loose > 0n), `${where}: pieces wait beside stock ${s.variant_id}`).toBe(false);
    expect(shortPacks > 0n && packs > 0n, `${where}: packs wait beside stock ${s.variant_id}`).toBe(false);
  }

  // Each bill line has out exactly what was sold and has not come back. A line from before the update has no rows for
  // what it took, so at most that.
  const lines = await q(`
    select l.bill_id, l.line_no, l.cost_saved, b.cancelled_at is not null as cancelled,
      (case when l.in_pieces then l.qty else l.qty * coalesce(l.pack_size, 1) end)::numeric(30,3)::text as sold,
      (case when l.in_pieces then 1 else coalesce(l.pack_size, 1) end
        * coalesce((select sum(r.qty) from bill_return_line r where r.bill_id = l.bill_id and r.line_no = l.line_no), 0))::numeric(30,3)::text as back
    from bill_line l join bill b on b.id = l.bill_id where l.counted`);
  const out = new Map<string, bigint>();
  for (const u of uses) {
    const key = u.bill_id !== null ? `${u.bill_id} ${u.line_no}` : u.movement_id;
    if (key !== null) out.set(key, (out.get(key) ?? 0n) + num(u.qty));
  }
  const badLines = lines.flatMap((l) => {
    const left = l.cancelled ? 0n : num(l.sold) - num(l.back);
    const has = out.get(`${l.bill_id} ${l.line_no}`) ?? 0n;
    return (l.cost_saved ? has > left : has !== left) ? [{ ...l, left, has }] : [];
  });
  expect(badLines, `${where}: a bill line's rows are not what it has out`).toEqual([]);

  // So with losses. What a bill from before brought back unsellable has no rows.
  const losses = await q(`
    select m.id, m.reason, (case when m.in_pieces then m.qty else m.qty * coalesce(p.pack_size, 1) end)::numeric(30,3)::text as qty
    from stock_movement m join variant v on v.id = m.variant_id join product p on p.id = v.product_id
    where m.type in ('out', 'write_off') and m.reason is distinct from 'Returned to supplier' and m.notes !~ '^(Purchase|Made here) '`);
  const badLosses = losses.filter((m) => {
    const has = out.get(m.id) ?? 0n;
    return m.reason === 'Returned, not sellable' ? has > num(m.qty) : has !== num(m.qty);
  });
  expect(badLosses, `${where}: a loss's rows are not its quantity`).toEqual([]);
}

// ─── The run ───────────────────────────────────────────────────────────────

// Thrown out of a savepoint to learn what a return would be worth without keeping it.
class Probe {
  value: bigint;
  constructor(value: bigint) {
    this.value = value;
  }
}

describe('random selling, returning and stock changes, with bills from before the update', () => {
  it(`never loses goods or money (seed ${SEED}, ${STEPS} steps)`, { timeout: 180_000 }, async () => {
    const shopId = k.shop.shopId;
    const unit = async (name: string) => (await q('select id from unit where shop_id = $1 and name = $2', [shopId, name]))[0]!.id as string;
    const [kg, box] = [await unit('kg'), await unit('box')];
    const add = async (name: string, o: Body, more: { size?: bigint; decimals?: boolean; tracks?: boolean }): Promise<Product> => ({
      ...(await k.item(name, { stock: '5', ...o })),
      size: more.size ?? null,
      decimals: more.decimals ?? false,
      tracks: more.tracks ?? false,
    });
    const items = [
      await add('Rice', { unitId: kg, variant: { costPrice: '70' } }, { decimals: true }),
      await add('Screws', { unitId: box, packSize: '12', pieceUnitId: k.pcs, tracksExpiry: true, variant: { costPrice: '100' } }, { size: 12_000n, tracks: true }),
      await add('Milk', { tracksExpiry: true, variant: { costPrice: '30' } }, { tracks: true }),
      await add('Nails', {}, {}),
      await add('Tape', { unitId: box, packSize: '6', pieceUnitId: k.pcs }, { size: 6_000n }),
    ];
    const reason = (await q('select name from stock_reason where shop_id = $1 limit 1', [shopId]))[0]!.name as string;
    const actor = { id: k.shop.ownerId, name: 'Owner' };
    const a: BillContext = { shopId, branchId: k.shop.branchId, actor: { ...actor, role: 'Owner', permissions: [], branchIds: [k.shop.branchId], archivedBranchIds: [] } };
    const t: StockTarget = { shopId, branchId: k.shop.branchId, actor };

    const rng = mulberry32(SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const bills: string[] = []; // not cancelled, something left to return
    const made = new Map<string, bigint>();
    const done: Record<string, number> = {};
    const refusals: Record<string, number> = {};

    /** An amount of the item: thousandths of a unit, or of pieces. */
    const amount = (i: Product, inPieces: boolean, max: number) =>
      i.decimals ? BigInt(int(1, max * 1000)) : BigInt(int(1, inPieces ? max * 8 : max)) * 1000n;
    const inPiecesOf = (i: Product) => i.size !== null && rng() < 0.5;
    const locked = async (tx: Tx, i: Product): Promise<LockedVariant> => (await lockForStock(tx, t, [i.variant])).get(i.variant)!;
    const rows = async (tx: Tx, text: ReturnType<typeof sql>) => (await tx.execute(text)).rows as Record<string, any>[];

    function billLines(): Body[] {
      return Array.from({ length: rng() < 0.7 ? 1 : int(2, 3) }, () => {
        const i = pick(items);
        const inPieces = inPiecesOf(i);
        const price = inPieces ? formatMoney(piecePrice(parseMoney(i.price), i.size!, null)) : i.price;
        return k.line(i, { inPieces, qty: formatQty(amount(i, inPieces, 4)), seen: { price, gstRate: '0' } });
      });
    }

    /** Some of a bill's lines to bring back, or null when nothing is left. */
    function chosen(s: ReturnState) {
      const left = s.lines.filter((l) => parseQty(l.left) > 0n);
      if (left.length === 0) return null;
      return left
        .filter((_, n) => n === 0 || rng() < 0.4)
        .map((l) => {
          const all = parseQty(l.left);
          const some = l.whole ? BigInt(int(1, Number(all / 1000n))) * 1000n : BigInt(int(1, Number(all)));
          return { lineNo: l.lineNo, qty: formatQty(rng() < 0.3 ? all : some), sellable: rng() < 0.75 };
        });
    }
    function figuresFor(s: ReturnState, lines: { lineNo: number; qty: string }[]) {
      const fig = (f: Record<string, string>) => Object.fromEntries(Object.entries(f).map(([key, v]) => [key, parseMoney(v)])) as never;
      const sold = {
        lines: s.lines.map((l) => ({ qty: parseQty(l.sold), back: parseQty(l.back), out: fig(l.figures) })),
        total: parseMoney(s.total),
        short: parseMoney(s.short),
        rounded: s.rounded,
        goodsBack: parseMoney(s.goodsBack),
        valueBack: parseMoney(s.valueBack),
      };
      const r = returnFigures(sold, lines.map((l) => ({ index: l.lineNo - 1, qty: parseQty(l.qty) })));
      const at = {
        open: parseMoney(s.standing.open),
        accountPaid: parseMoney(s.standing.accountPaid),
        counterPaid: parseMoney(s.standing.counterPaid),
        otherOpen: parseMoney(s.standing.otherOpen),
      };
      return { r, at, free: settle(r.value, at, 0n) };
    }

    type Op = [name: string, weight: number, run: (tx: Tx) => Promise<void | false>];
    const bill: Op[2] = async (tx) => {
      bills.push((await createBill(tx, a, k.billBody(billLines()) as never)).id);
    };
    const takeBack: Op[2] = async (tx) => {
      if (bills.length === 0) return false;
      const id = pick(bills);
      const s = await returnState(tx, a, id);
      const lines = chosen(s);
      if (!lines) return void bills.splice(bills.indexOf(id), 1);
      const { r, free } = figuresFor(s, lines);
      await createReturn(tx, a, id, {
        requestKey: randomUUID(),
        lines,
        reason: '',
        outsideRules: false,
        give: free.give > 0n ? 'money' : null,
        method: 'cash',
        seen: { returns: s.returns.length, value: formatMoney(r.value), lowered: formatMoney(free.lowered), give: formatMoney(free.give) },
      });
    };
    const exchange: Op[2] = async (tx) => {
      if (bills.length === 0) return false;
      const id = pick(bills);
      const s = await returnState(tx, a, id);
      const lines = chosen(s);
      if (!lines) return void bills.splice(bills.indexOf(id), 1);
      const { r, at, free } = figuresFor(s, lines);
      const goods = billLines();
      const total = billTotals(
        goods.map((l) => ({ price: parseMoney(l.seen.price), qty: parseQty(l.qty), gstRate: 0n, discount: null })),
        { kind: 'normal', pricesIncludeGst: true, interstate: false, discount: null, roundOff: true },
      ).total;
      const carried = carriedShort(0n, r.value, free);
      const room = total - carried;
      const paid = free.fromAccount + free.fromCounter;
      const use = room <= 0n ? 0n : paid < room ? paid : room;
      const due = total - carried - use;
      const give = settle(r.value, at, use).give;
      const answer = await createExchange(tx, a, id, {
        requestKey: randomUUID(),
        back: { lines, reason: '', outsideRules: false },
        bill: { ...(k.billBody(goods, { pay: due > 0n ? { cash: formatMoney(due) } : {} }) as any), requestKey: undefined, seenTotal: formatMoney(total) },
        rest: { give: give > 0n ? 'money' : null, method: 'cash' },
        seen: { value: formatMoney(r.value), lowered: formatMoney(free.lowered), used: formatMoney(use), give: formatMoney(give), returns: s.returns.length },
      });
      bills.push(answer.bill.id);
    };
    const cancel: Op[2] = async (tx) => {
      if (bills.length === 0) return false;
      const id = pick(bills);
      const p = await previewCancel(tx, a, id);
      await cancelBill(tx, a, id, { requestKey: randomUUID(), reason: 'No', money: 'give_back', seenGiveBack: p.giveBack, seenMustKeep: p.mustKeep, method: 'cash' });
      bills.splice(bills.indexOf(id), 1);
    };
    const stockIn: Op[2] = async (tx) => {
      const i = pick(items);
      const inPieces = inPiecesOf(i);
      const expiryDate = i.tracks && rng() < 0.7 ? dateAfter(int(0, 4)) : null;
      await addStock(tx, t, await locked(tx, i), { qty: amount(i, inPieces, 10), inPieces, expiryDate, type: 'in', source: '', notes: '' });
    };
    const stockOut: Op[2] = async (tx) => {
      const i = pick(items);
      const inPieces = inPiecesOf(i);
      await removeStock(tx, t, await locked(tx, i), { qty: amount(i, inPieces, 2), inPieces, reason, isLoss: rng() < 0.7, notes: '' });
    };
    const aPile = async (tx: Tx) => pick(await rows(tx, sql`select b.id, b.version, b.variant_id from stock_batch b join delivery d on d.id = b.delivery_id order by d.seq, b.expiry_date`));
    const writeOff: Op[2] = async (tx) => {
      const p = await aPile(tx);
      if (!p) return false;
      await writeOffBatch(tx, t, await locked(tx, items.find((i) => i.variant === p.variant_id)!), p.id, p.version);
    };
    const redate: Op[2] = async (tx) => {
      const p = await aPile(tx);
      const i = p && items.find((x) => x.variant === p.variant_id)!;
      if (!i?.tracks) return false;
      await changeBatchExpiry(tx, t, await locked(tx, i), p!.id, p!.version, rng() < 0.2 ? null : dateAfter(int(0, 4)));
    };
    // Days pass: a pile's date is now yesterday's.
    const expire: Op[2] = async (tx) => {
      const p = await aPile(tx);
      if (!p || !items.find((x) => x.variant === p.variant_id)!.tracks) return false;
      await tx.execute(sql`update stock_batch b set expiry_date = ${dateAfter(-int(1, 3))} where b.id = ${p.id}
        and not exists (select 1 from stock_batch o where o.delivery_id = b.delivery_id and o.id <> b.id and o.expiry_date < ${today})`);
    };
    const count: Op[2] = async (tx) => {
      await clearShortage(tx, t, await locked(tx, pick(items)), '');
    };
    // What purchases will do: a new delivery, a quantity raised or lowered, a price entered or corrected.
    const worth = (i: Product, size: bigint) => (rng() < 0.2 ? null : BigInt(int(1, 90_000)) * size / (i.size ?? 1000n) / 10n);
    const purchase: Op[2] = async (tx) => {
      const i = pick(items);
      const inPieces = inPiecesOf(i);
      const qty = amount(i, inPieces, 8);
      const packs = inPieces ? 0n : qty;
      const loose = inPieces ? qty : 0n;
      const size = inPieces || i.size === null ? qty : (qty / 1000n) * i.size;
      const expiryDate = i.tracks && rng() < 0.7 ? dateAfter(int(0, 4)) : null;
      await comeIn(tx, t, await locked(tx, i), { kind: 'made', size, value: worth(i, size), cameOn: today }, [{ expiryDate, packs, loose }]);
      made.set(i.variant, (made.get(i.variant) ?? 0n) + size);
    };
    const aDelivery = async (tx: Tx, i: Product) => pick(await rows(tx, sql`select id, size::text as size, value::text as value from delivery where variant_id = ${i.variant} and purchase_id is null order by seq`));
    const change = async (tx: Tx, direction: 1n | -1n) => {
      const i = pick(items);
      const d = await aDelivery(tx, i);
      if (!d) return false;
      const v = await locked(tx, i);
      const by = i.decimals ? BigInt(int(1, 4000)) : BigInt(int(1, i.size === null ? 5 : 30)) * 1000n;
      if (direction > 0n) await raise(tx, t, v, d.id, by, i.tracks && rng() < 0.5 ? dateAfter(int(0, 4)) : null);
      else await lower(tx, t, v, d.id, by);
      const size = num(d.size) + direction * by;
      // The price follows the quantity, as a purchase line's does.
      const was = d.value === null ? null : num(d.value, 2);
      const value = was === null ? null : size === 0n ? 0n : num(d.size) === 0n ? worth(i, size) : (was * size) / num(d.size);
      await setValue(tx, t, d.id, value);
      made.set(i.variant, (made.get(i.variant) ?? 0n) + direction * by);
    };
    const price: Op[2] = async (tx) => {
      const i = pick(items);
      const d = await aDelivery(tx, i);
      if (!d) return false;
      await locked(tx, i);
      await setValue(tx, t, d.id, num(d.size) === 0n ? 0n : worth(i, num(d.size)));
    };

    // Real purchases of one supplier: recorded, changed, cancelled, and paid.
    const supplierId = (await q("insert into supplier (shop_id, name, days_to_pay) values ($1, 'Sharma', 7) returning id", [shopId]))[0]!.id as string;
    const who = { shopId, branchId: k.shop.branchId, actor: a.actor };
    const someLine = () => {
      const i = pick(items);
      const inPieces = inPiecesOf(i);
      const price = rng() < 0.2 ? null : formatMoney(BigInt(int(0, 20_000)));
      return { variantId: i.variant, qty: formatQty(amount(i, inPieces, 8)), inPieces, price, expiryDate: i.tracks && rng() < 0.6 ? dateAfter(int(0, 4)) : null };
    };
    const money = () => ({ discount: rng() < 0.2 ? '0.50' : null, charges: rng() < 0.3 ? formatMoney(BigInt(int(1, 5000))) : null });
    const billed = { kind: 'purchase', supplierId, billState: 'later', billDate: today, typedAnyway: true };
    const buy: Op[2] = async (tx) => {
      const body = purchaseBody.parse({ ...billed, ...money(), requestKey: randomUUID(), typedTotal: rng() < 0.15 ? '900' : null, lines: Array.from({ length: int(1, 3) }, someLine) });
      await writePurchase(tx, who, await preparePurchase(tx, who, body));
    };
    const aPurchase = async (tx: Tx) => {
      const all = await rows(tx, sql`select id, version from purchase where state = 'live' order by number`);
      return all.length === 0 ? null : pick(all);
    };
    const rowOf = async (tx: Tx, id: string) => (await tx.select().from(purchaseTable).where(eq(purchaseTable.id, id)))[0]!;
    const putRight: Op[2] = async (tx) => {
      const p = await aPurchase(tx);
      if (!p) return false;
      const stored = await rows(tx, sql`select line_no, variant_id, qty::text as qty, in_pieces, price::text as price, expiry_date::text as date
        from purchase_line where purchase_id = ${p.id} and not removed order by line_no`);
      const lines: Body[] = stored.flatMap((l) => {
        if (stored.length > 1 && rng() < 0.15) return [];
        const i = items.find((x) => x.variant === l.variant_id)!;
        const inPieces = i.size !== null && rng() < 0.1 ? !l.in_pieces : (l.in_pieces as boolean);
        const qty = rng() < 0.4 || inPieces !== l.in_pieces ? formatQty(amount(i, inPieces, 10)) : (l.qty as string);
        const price = rng() < 0.3 ? (rng() < 0.2 ? null : formatMoney(BigInt(int(0, 20_000)))) : (l.price as string | null);
        const expiryDate = i.tracks && rng() < 0.2 ? dateAfter(int(0, 4)) : (l.date as string | null);
        return [{ lineNo: l.line_no, variantId: l.variant_id, qty, inPieces, price, expiryDate }];
      });
      if (rng() < 0.2 || lines.length === 0) lines.push(someLine());
      const body = purchaseChangeBody.parse({ ...billed, ...money(), requestKey: randomUUID(), version: p.version, typedTotal: null, lines });
      await changePurchase(tx, who, await rowOf(tx, p.id), body);
    };
    const drop: Op[2] = async (tx) => {
      const p = await aPurchase(tx);
      if (!p) return false;
      await cancelPurchase(tx, who, await rowOf(tx, p.id), { version: p.version, reason: 'No' });
    };
    const pay: Op[2] = async (tx) => {
      const p = await aPurchase(tx);
      const paid = formatMoney(BigInt(int(1, 100_000)));
      await paySupplier(tx, who, {
        supplierId,
        picks: p && rng() < 0.5 ? [p.id] : [],
        note: '',
        pay: { amount: paid, date: today, parts: [{ way: 'upi', accountId: null, amount: paid }], anyway: true },
      });
    };
    const unpay: Op[2] = async (tx) => {
      const all = await rows(tx, sql`select id from supplier_payment where undone_at is null order by number`);
      if (all.length === 0) return false;
      await undoSupplierPayment(tx, who, pick(all).id, { reason: 'No' });
    };

    // Goods of a purchase going back, and what follows.
    const paidBack = (amount: bigint) => ({ date: today, parts: [{ way: 'upi', accountId: null, amount: formatMoney(amount) }] });
    // A fitting amount of thousandths left, in packs or units, or in pieces.
    const someOf = (i: Product, inPieces: boolean, left: bigint) => {
      const units = inPieces || i.size === null ? left : left / i.size * 1000n;
      const step = i.decimals ? 1n : 1000n;
      const max = units / step;
      return max === 0n ? 0n : BigInt(int(1, Number(max))) * step;
    };
    const back: Op[2] = async (tx) => {
      const all = await rows(tx, sql`select p.id, l.line_no, l.variant_id,
          exists (select 1 from purchase_line x where x.purchase_id = p.id and x.price is null and not x.removed) as bare, (select coalesce(sum(round(b.qty * coalesce(d.pack_size, 1), 3) + b.loose_qty), 0)::text
          from delivery d join stock_batch b on b.delivery_id = d.id where d.purchase_id = p.id and d.line_no = l.line_no) as here
        from purchase p join purchase_line l on l.purchase_id = p.id and not l.removed where p.state = 'live' order by p.number, l.line_no`);
      const there = all.filter((l) => num(l.here) > 0n);
      if (there.length === 0) return false;
      const l = pick(there);
      const i = items.find((x) => x.variant === l.variant_id)!;
      const inPieces = inPiecesOf(i);
      const qty = someOf(i, inPieces, num(l.here));
      if (qty === 0n) return false;
      const priced = !l.bare && rng() < 0.7;
      const settle = priced ? pick(['less', 'money'] as const) : 'replacement';
      const body = { requestKey: randomUUID(), lines: [{ lineNo: l.line_no, qty: formatQty(qty), inPieces }], reason: 'Bad', settle };
      // The money is what the goods are worth, which only the refusal of a wrong sum tells.
      let money: ReturnType<typeof paidBack> | undefined;
      if (settle === 'money') {
        const probe = await tx.transaction(async (sp) => {
          const id = await createSupplierReturn(sp as unknown as Tx, who, await rowOf(sp as unknown as Tx, l.id), supplierReturnBody.parse({ ...body, settle: 'less' }));
          const [worth] = await rows(sp as unknown as Tx, sql`select coalesce(sum(value), 0)::text as n from supplier_return_line where return_id = ${id}`);
          throw new Probe(num(worth!.n, 2));
        }).catch((error: unknown) => {
          if (!(error instanceof Probe)) throw error;
          return error.value;
        });
        if (probe > 0n) money = paidBack(probe);
      }
      await createSupplierReturn(tx, who, await rowOf(tx, l.id), supplierReturnBody.parse({ ...body, money }));
    };
    const open = async (tx: Tx, pricedOnly = false) => {
      const all = await rows(tx, sql`select r.id, r.purchase_id, rl.line_no, (rl.qty - rl.arrived - rl.given_up)::text as left, rl.in_pieces, rl.value::text as value,
          rl.arrived::text as arrived, rl.qty::text as qty, d.variant_id
        from supplier_return r join supplier_return_line rl on rl.return_id = r.id join delivery d on d.id = rl.delivery_id
        where r.settle = 'replacement' and r.undone_at is null and rl.qty > rl.arrived + rl.given_up
          and (not ${pricedOnly}::boolean or not exists (select 1 from purchase_line x where x.purchase_id = r.purchase_id and x.price is null and not x.removed))
        order by r.number`);
      return all.length === 0 ? null : pick(all);
    };
    const arrives: Op[2] = async (tx) => {
      const r = await open(tx);
      if (!r) return false;
      const i = items.find((x) => x.variant === r.variant_id)!;
      const inPieces = r.in_pieces as boolean;
      const qty = someOf(i, inPieces, num(r.left));
      if (qty === 0n) return false;
      const expiryDate = i.tracks && rng() < 0.6 ? dateAfter(int(0, 4)) : null;
      const body = returnArrivedBody.parse({ requestKey: randomUUID(), lines: [{ lineNo: r.line_no, qty: formatQty(qty), inPieces, expiryDate }] });
      await replacementArrived(tx, who, await rowOf(tx, r.purchase_id), r.id, body);
    };
    const givesUp: Op[2] = async (tx) => {
      const r = await open(tx, true);
      if (!r) return false;
      const value = num(r.value, 2) - (num(r.value, 2) * num(r.arrived) * 2n + num(r.qty)) / (num(r.qty) * 2n);
      const settle = value > 0n && rng() < 0.5 ? 'money' : 'less';
      const body = returnGivenUpBody.parse({ requestKey: randomUUID(), settle, money: settle === 'money' ? paidBack(value) : undefined });
      await replacementGivenUp(tx, who, await rowOf(tx, r.purchase_id), r.id, body);
    };
    const unback: Op[2] = async (tx) => {
      const all = await rows(tx, sql`select id, purchase_id from supplier_return r where undone_at is null
        and (not exists (select 1 from supplier_return_line rl where rl.return_id = r.id and rl.arrived > 0)
          or exists (select 1 from supplier_return_line rl where rl.return_id = r.id and rl.given_up > 0)) order by number`);
      if (all.length === 0) return false;
      const r = pick(all);
      await undoSupplierReturn(tx, who, await rowOf(tx, r.purchase_id), r.id, { reason: 'No' });
    };

    const ops: Op[] = [
      ['bill', 34, bill],
      ['return', 12, takeBack],
      ['exchange', 7, exchange],
      ['cancel', 5, cancel],
      ['stock in', 7, stockIn],
      ['stock out', 6, stockOut],
      ['write-off', 3, writeOff],
      ['date change', 4, redate],
      ['days pass', 3, expire],
      ['count', 1, count],
      ['new delivery', 5, purchase],
      ['raise', 4, (tx) => change(tx, 1n)],
      ['lower', 6, (tx) => change(tx, -1n)],
      ['set value', 3, price],
      ['purchase', 5, buy],
      ['purchase change', 6, putRight],
      ['purchase cancel', 6, drop],
      ['pay supplier', 1, pay],
      ['undo payment', 1, unpay],
      ['goods back', 6, back],
      ['replacement arrives', 2, arrives],
      ['replacement given up', 1, givesUp],
      ['return undone', 2, unback],
    ];

    // Runs one operation in a savepoint: a refusal undoes it, anything else fails the test.
    let step = 0;
    async function run(tx: Tx, from: Op[]): Promise<void> {
      let r = rng() * from.reduce((n, o) => n + o[1], 0);
      const [name, , op] = from.find((o) => (r -= o[1]) < 0)!;
      const before = [bills.length, new Map(made)] as const;
      try {
        if ((await tx.transaction(async (sp) => op(sp as unknown as Tx))) !== false) done[name] = (done[name] ?? 0) + 1;
      } catch (error) {
        if (!(error instanceof AppError)) throw new Error(`seed ${SEED}, step ${step}, ${name}`, { cause: error });
        refusals[`${name}: ${error.code}`] = (refusals[`${name}: ${error.code}`] ?? 0) + 1;
        bills.length = before[0];
      }
    }

    await withShop(shopId, async (tx) => {
      for (step = -BEFORE; step < 0; step++) await run(tx, ops.filter((o) => ['bill', 'return', 'stock in'].includes(o[0])));
    });
    await check(made, `seed ${SEED}, before the update`);
    await update(rng);
    await check(made, `seed ${SEED}, after the update`);

    for (let from = 0; from < STEPS; from += EVERY) {
      await withShop(shopId, async (tx) => {
        for (step = from; step < from + EVERY; step++) await run(tx, ops);
      });
      await check(made, `seed ${SEED}, steps ${from} to ${from + EVERY - 1}`);
      await checkMoney(shopId, supplierId, `seed ${SEED}, steps ${from} to ${from + EVERY - 1}`);
      await checkReturns(`seed ${SEED}, steps ${from} to ${from + EVERY - 1}`);
    }

    const [totals] = await q(`
      select count(*) filter (where cost_saved)::int as old, count(*) filter (where not cost_saved)::int as new,
        (select count(*) from delivery)::int as deliveries, (select count(*) from delivery_use where waited)::int as settled,
        (select count(*) from delivery_use u join bill_line l on l.bill_id = u.bill_id and l.line_no = u.line_no where u.waited and l.cost_saved)::int as settled_old
      from bill_line`);
    console.log({ seed: SEED, done, refusals, ...totals });
    for (const [name] of ops) expect(done[name] ?? 0, `${name} hardly ran`).toBeGreaterThan(10);
    expect(totals!.settled_old).toBeGreaterThan(0);
  });
});

// The update to stock per delivery, as migration 0019 leaves an old bill: its lines keep what they took and what was
// short, have no rows for the goods (so their deliveries are that much smaller), and keep their saved cost. What still
// waits stays on the line, or waits without a bill.
async function update(rng: () => number): Promise<void> {
  const lines = await q('select l.bill_id, l.line_no from bill_line l join bill b on b.id = l.bill_id order by b.number, l.line_no');
  for (const l of lines) {
    const of = [l.bill_id, l.line_no];
    await q(
      `with took as (select delivery_id, sum(qty) as qty from delivery_use where bill_id = $1 and line_no = $2 and place = 'delivery' group by delivery_id)
       update delivery d set size = d.size - t.qty, value = case when d.size = t.qty then 0 else round(d.value * (d.size - t.qty) / d.size, 2) end
       from took t where d.id = t.delivery_id`,
      of,
    );
    await q("delete from delivery_use where bill_id = $1 and line_no = $2 and place <> 'waiting'", of);
    if (rng() < 0.4) await q('update delivery_use set bill_id = null, line_no = null where bill_id = $1 and line_no = $2', of);
  }
  await q('update bill_line set cost_saved = true');
}
