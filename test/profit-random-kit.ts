// Everything adds up. Random records through the routes for two branches without GST over fourteen months, using up,
// putting back and counting included, and assets bought, paid in parts, corrected, cancelled, repaired and sold; after every
// 100 steps what the shop really earned, over all months, must be what the shop has more than before. That side is
// worked out here from the stored rows alone, in fractions of a paisa, never through src/profit.ts. What assets cost and
// brought in is set apart on that side: they are in neither figure.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { reallyEarned } from '../src/profit.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { addEarned, type Earned } from '../src/shared/profit.ts';
import { billShop, type Body, type Item, type Kit } from './bill-kit.ts';
import { exchangeForm, type Back } from './exchange-kit.ts';
import type { Reply } from './helpers.ts';

// Three files run it with a seed each, so that they go side by side.
const STEPS = 750;
const EVERY = 100;
const START = Date.parse('2024-10-01T06:00:00Z');
const DAYS = 425; // fourteen months

let app: App;
let k: Kit;
// The superuser's reads over one connection: there are thousands.
let db: pg.Client;
const q = async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  app = await buildApp();
  k = await billShop(app);
  const url = new URL(process.env.MIGRATION_DATABASE_URL!);
  [url.username, url.password] = ['postgres', 'postgres'];
  db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
});
afterAll(async () => {
  vi.useRealTimers();
  await db?.end();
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
let SEED = 0;
let rng = mulberry32(SEED);
const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
const chance = (p: number) => rng() < p;
const rupees = (lo: number, hi: number) => formatMoney(BigInt(int(lo * 100, hi * 100)));

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const signed = (t: string) => (t.startsWith('-') ? -parseMoney(t.slice(1)) : parseMoney(t));
const signedQty = (t: string) => (t.startsWith('-') ? -parseQty(t.slice(1)) : parseQty(t));

// ─── Running ───────────────────────────────────────────────────────────────

const done: Record<string, number> = {};
const refusals: Record<string, number> = {};
let step = 0;

/** The answer's body, or null for a refusal. A server error, or a request the routes don't understand, is the test's. */
function answer(name: string, r: Reply): Body | null {
  const body = r.body ? (JSON.parse(r.body) as Body) : {};
  if (r.statusCode < 300) {
    done[name] = (done[name] ?? 0) + 1;
    return body;
  }
  if (r.statusCode >= 500 || /don't recognise|This is required/.test(r.body)) throw new Error(`step ${step}, ${name}: ${r.statusCode} ${r.body}`);
  const label = `${name}: ${body.error.code} ${String(body.error.message).replace(/[0-9][0-9,./-]*/g, '#').slice(0, 80)}`;
  refusals[label] = (refusals[label] ?? 0) + 1;
  return null;
}

let branches: string[] = [];
const post = async (name: string, url: string, body: Body, branch = pick(branches)) =>
  answer(name, await k.owner.post(url, { requestKey: randomUUID(), ...body }, k.at(branch)));
const put = async (name: string, url: string, body: Body, branch: string) =>
  answer(name, await k.owner.put(url, { requestKey: randomUUID(), ...body }, k.at(branch)));
const get = async (url: string, branch = branches[0]!) => answer('read', await k.owner.get(url, k.at(branch)));
const one = async (text: string, values: unknown[] = []) => (await q(text, values))[0] as Body | undefined;
const random = async (text: string) => {
  const rows = await q(text);
  return rows.length === 0 ? undefined : (pick(rows) as Body);
};

type Product = Item & { pack: boolean; unknown: boolean };
const products: Product[] = [];
const owns: Product[] = []; // for own use: bought and used, never sold
const suppliers: string[] = [];
const people: string[] = [];
let lossReason = '';
let plainReason = '';
let useReason = '';
let bank = '';
const customers = [['9800000001', 'Asha'], ['9800000002', 'Bilal'], ['9800000003', 'Chitra']] as const;

// ─── Bills ─────────────────────────────────────────────────────────────────

const lineOf = (p: Product) => {
  const inPieces = p.pack && chance(0.5);
  return k.line(p, { qty: String(int(1, inPieces ? 15 : 4)), inPieces, seen: { price: inPieces ? '12.50' : p.price, gstRate: '0' } });
};

async function sale(): Promise<void> {
  const lines = Array.from({ length: int(1, 3) }, () => lineOf(pick(products)));
  const total = signed(k.billBody(lines).seenTotal);
  const [phone, name] = pick([...customers]);
  const known = chance(0.5);
  const let_ = chance(0.15) ? BigInt(int(1, Number(total / 10n) || 1)) : 0n;
  const due = total - let_;
  const udhaar = known && chance(0.4) ? BigInt(int(1, Number(due))) : 0n;
  const rest = due - udhaar;
  const upi = chance(0.3) ? rest : 0n;
  const pay = Object.fromEntries(Object.entries({ cash: rest - upi, upi, udhaar }).filter(([, a]) => a > 0n).map(([way, a]) => [way, formatMoney(a)]));
  await post('bill', '/bills', k.billBody(lines, { pay, ...(known && { customer: k.person(phone, name) }), ...(let_ > 0n && { letGo: { note: '' } }) }));
}

const OPEN_BILL = `select b.id, b.branch_id as branch from bill b where b.cancelled_at is null
  and exists (select 1 from bill_line l where l.bill_id = b.id and l.qty > coalesce((select sum(r.qty) from bill_return_line r where r.bill_id = l.bill_id and r.line_no = l.line_no), 0))
  order by b.created_at desc limit 40`;

async function chooseBack(billId: string, branch: string): Promise<Back[] | null> {
  const s = await get(`/bills/${billId}/return`, branch);
  if (!s) return null;
  const open = (s.lines as Body[]).flatMap((l, i) => {
    const left = signedQty(l.sold) - signedQty(l.back);
    return left > 0n ? [[i + 1, String(chance(0.5) ? left / 1000n : BigInt(int(1, Number(left / 1000n)))), chance(0.75)] as Back] : [];
  });
  return open.length === 0 ? null : open.slice(0, int(1, open.length));
}

async function giveBack(): Promise<void> {
  const bill = await random(OPEN_BILL);
  if (!bill) return;
  const back = await chooseBack(bill.id, bill.branch);
  if (!back) return;
  const form = await exchangeForm(k, bill.id, back, [], {}, k.owner, bill.branch);
  const s = (await get(`/bills/${bill.id}/return`, bill.branch))!;
  const give = formatMoney(signed(form.seen.value) - signed(form.seen.lowered));
  const body = { lines: form.back.lines, reason: '', outsideRules: true, give: s.account !== null || Number(give) > 0 ? (s.account === 'live' && chance(0.3) ? 'credit' : 'money') : null, method: pick(['cash', 'cash', 'upi']), seen: { value: form.seen.value, lowered: form.seen.lowered, give, returns: form.seen.returns } };
  await post('return', `/bills/${bill.id}/returns`, body, bill.branch);
}

async function exchange(): Promise<void> {
  const bill = await random(OPEN_BILL);
  if (!bill) return;
  const back = await chooseBack(bill.id, bill.branch);
  if (!back) return;
  const sold = await q('select line_no, variant_id, price::text as price, in_pieces from bill_line where bill_id = $1 order by line_no', [bill.id]);
  const out = back.slice(0, 2).map(([no]) => {
    const l = sold[no - 1]!;
    const p = products.find((x) => x.variant === l.variant_id)!;
    // The same again at the same price is a swap; else something else.
    if (!l.in_pieces && signed(l.price) === signed(p.price) && chance(0.6)) return { item: p, swapOf: no };
    return { item: pick(products.filter((x) => !x.pack)) };
  });
  const form = await exchangeForm(k, bill.id, back, out, { outsideRules: true }, k.owner, bill.branch);
  const made = answer('exchange', await k.owner.post(`/bills/${bill.id}/exchange`, form, k.at(bill.branch)));
  if (made?.bill.lines.some((l: Body) => l.swap)) done.swap = (done.swap ?? 0) + 1;
}

async function cancel(): Promise<void> {
  const bill = await random(`select b.id, b.branch_id as branch from bill b where b.cancelled_at is null
    and not exists (select 1 from bill_return r where r.bill_id = b.id) order by b.created_at desc limit ${chance(0.5) ? 5 : 200}`);
  if (!bill) return;
  const seen = await get(`/bills/${bill.id}/cancel`, bill.branch);
  if (!seen) return;
  const keep = seen.account !== null && chance(0.2);
  await post('cancel', `/bills/${bill.id}/cancel`, { reason: 'Wrong', money: keep ? 'keep' : 'give_back', method: 'cash', seenGiveBack: seen.giveBack, seenMustKeep: seen.mustKeep, cashBack: pick(['now', 'wrong']) }, bill.branch);
}

async function udhaar(): Promise<void> {
  const c = await random(`select c.id, coalesce(sum(e.amount), 0)::text as balance from customer c left join customer_entry e on e.customer_id = c.id group by c.id order by c.phone`);
  if (!c) return;
  const balance = signed(c.balance);
  const some = (most: bigint) => formatMoney(chance(0.4) ? most : BigInt(int(1, Number(most))));
  const what = int(0, 5);
  if (balance < 0n && what < 3) await post('refund', `/customers/${c.id}/refunds`, { amount: some(-balance), method: pick(['cash', 'upi']) });
  else if (what === 0 && balance > 0n) await post('udhaar payment', `/customers/${c.id}/payments`, { amount: some(balance), method: pick(['cash', 'upi']), cash: pick(['now', 'before']) });
  else if (what === 1 && balance > 0n) await post('write-off', `/customers/${c.id}/write-offs`, { amount: some(balance), reason: 'Gone' });
  else if (what === 2) await post('customer opening', `/customers/${c.id}/opening`, { amount: rupees(10, 500), date: today() });
  else {
    const e = await random(`select id from customer_entry where customer_id = '${c.id}' and type in (${what === 3 ? "'write_off'" : "'payment', 'opening', 'write_off'"}) order by created_at, id`);
    if (e) await post('reversal', `/customers/${c.id}/entries/${e.id}/reverse`, { reason: 'Wrong', cashBack: pick(['now', 'wrong']) });
  }
}

// ─── Buying ────────────────────────────────────────────────────────────────

const boughtLine = (p: Product) => {
  const inPieces = p.pack && chance(0.3);
  return { variantId: p.variant, qty: String(int(1, inPieces ? 30 : 12)), inPieces, price: chance(0.2) ? null : rupees(inPieces ? 4 : 40, inPieces ? 12 : 140) };
};
const terms = (lines: { price: string | null; qty: string }[]) => {
  const all = lines.every((l) => l.price !== null);
  const charges = chance(0.3) ? rupees(1, 60) : '0';
  const goods = lines.reduce((n, l) => n + (l.price === null ? 0n : signed(l.price) * BigInt(l.qty)), 0n);
  const sum = goods + signed(charges);
  // Their total: a little off where every price is there, anything while one is missing.
  const typedTotal = chance(0.3) ? formatMoney(all ? sum + BigInt(int(-90, 90)) : sum + BigInt(int(0, 50_000))) : null;
  return { charges, typedTotal, typedAnyway: true };
};

async function buy(): Promise<void> {
  const chosen = [...new Set(Array.from({ length: int(1, 3) }, () => pick([...products, ...owns].filter((p) => !p.unknown))))];
  const lines = chosen.map(boughtLine);
  await post('purchase', '/purchases', { kind: 'purchase', supplierId: pick(suppliers), billNo: '', billState: 'none', billDate: daysAgo(int(0, 40)), pricesWithGst: false, lines: lines.map((l) => ({ ...l, gstRate: '0' })), ...terms(lines), note: '' });
}

const LIVE = `select p.id, p.branch_id as branch, p.version, p.supplier_id as "supplierId", p.bill_date::text as "billDate", p.charges::text as charges,
  p.typed_total::text as "typedTotal" from purchase p where p.state = 'live' and p.kind = 'purchase' order by p.created_at desc limit 30`;

async function correctPurchase(): Promise<void> {
  const p = await random(LIVE);
  if (!p) return;
  const stored = await q('select line_no, variant_id, qty::text as qty, in_pieces, price::text as price, gst_rate::text as "gstRate" from purchase_line where purchase_id = $1 and not removed order by line_no', [p.id]);
  let lines: Body[] = stored.map((l) => ({
    lineNo: l.line_no,
    variantId: l.variant_id,
    qty: chance(0.2) ? String(int(1, 15)) : String(Math.round(Number(l.qty))),
    inPieces: l.in_pieces,
    gstRate: l.gstRate,
    price: l.price === null ? (chance(0.7) ? rupees(40, 140) : null) : chance(0.4) ? rupees(4, 140) : l.price,
  }));
  if (chance(0.15)) lines.push({ ...boughtLine(pick([...products, ...owns].filter((x) => !x.unknown))), gstRate: '0' });
  if (lines.length > 1 && chance(0.1)) lines = lines.slice(1);
  const total = chance(0.5) ? terms(lines as { price: string | null; qty: string }[]) : { charges: p.charges, typedTotal: p.typedTotal, typedAnyway: true };
  await put('purchase change', `/purchases/${p.id}`, { kind: 'purchase', version: p.version, supplierId: p.supplierId, billNo: '', billState: 'none', billDate: chance(0.1) ? daysAgo(int(0, 40)) : p.billDate, pricesWithGst: false, lines, ...total, note: '' }, p.branch);
}

async function cancelPurchase(): Promise<void> {
  const p = await random(LIVE);
  if (p) await post('purchase cancel', `/purchases/${p.id}/cancel`, { version: p.version, reason: 'Wrong' }, p.branch);
}

const money = (amount: string) => ({ date: daysAgo(int(0, 30)), parts: [{ way: pick(['cash', 'cash', 'upi']), accountId: null, amount }], cash: pick(['now', 'now', 'before']) });

async function returnToSupplier(): Promise<void> {
  const p = await random(LIVE);
  if (!p) return;
  const lines = await q('select line_no, qty::text as qty, in_pieces, price::text as price from purchase_line where purchase_id = $1 and not removed order by line_no', [p.id]);
  const l = pick(lines);
  const settle = pick(['less', 'less', 'money', 'replacement']);
  const qty = String(int(1, Math.min(4, Number(l.qty))));
  const worth = l.price === null ? 0n : signed(l.price) * BigInt(qty);
  const off = settle !== 'replacement' && worth > 0n && chance(0.5) ? BigInt(int(1, Number(worth))) : 0n;
  await post('supplier return', `/purchases/${p.id}/returns`, {
    lines: [{ lineNo: l.line_no, qty, inPieces: l.in_pieces }], settle, valueOff: formatMoney(off), reason: 'Bad', note: '',
    ...(settle === 'money' && worth - off > 0n && { money: { date: today(), parts: [{ way: pick(['cash', 'upi']), accountId: null, amount: formatMoney(worth - off) }] } }),
  }, p.branch);
}

const WAITING = `select r.id, r.branch_id as branch from supplier_return r where r.undone_at is null and r.settle = 'replacement'
  and exists (select 1 from supplier_return_line l where l.return_id = r.id and l.qty > l.arrived + l.given_up) order by r.created_at`;

async function replacement(): Promise<void> {
  const r = await random(WAITING);
  if (!r) return;
  const lines = await q(`select l.line_no, (l.qty - l.arrived - l.given_up)::text as left, l.value::text as value, l.in_pieces, d.pack_size::text as pack
    from supplier_return_line l join delivery d on d.id = l.delivery_id where l.return_id = $1 order by l.line_no`, [r.id]);
  const open = lines.filter((l) => signedQty(l.left) > 0n);
  if (chance(0.5)) {
    const l = pick(open);
    const whole = l.in_pieces || l.pack === null ? signedQty(l.left) : (signedQty(l.left) * 1000n) / signedQty(l.pack);
    const qty = chance(0.5) ? whole / 1000n : BigInt(int(1, Math.max(1, Number(whole / 1000n))));
    await post('replacement arrived', `/supplier-returns/${r.id}/arrived`, { lines: [{ lineNo: l.line_no, qty: String(qty), inPieces: l.in_pieces }] }, r.branch);
    return;
  }
  const settle = pick(['less', 'money']);
  const whole = lines.every((l) => signedQty(l.left) > 0n && l.value !== null) ? lines.reduce((n, l) => n + signed(l.value), 0n) : 0n;
  const off = whole > 0n && chance(0.6) ? BigInt(int(1, Number(whole / 3n) || 1)) : 0n;
  const body = { settle, valueOff: formatMoney(off) };
  // For money back the amount is what is credited: tried with the whole, and refused where a part has arrived.
  await post('replacement given up', `/supplier-returns/${r.id}/given-up`, { ...body, ...(settle === 'money' && whole - off > 0n && { money: { date: today(), parts: [{ way: 'cash', accountId: null, amount: formatMoney(whole - off) }] } }) }, r.branch);
}

async function undoSupplierReturn(): Promise<void> {
  const r = await random(`select id, branch_id as branch from supplier_return where undone_at is null order by created_at desc limit 8`);
  if (r) await post('supplier return undone', `/supplier-returns/${r.id}/undo`, { reason: 'No', cashBack: pick(['now', 'wrong']) }, r.branch);
}

async function paySupplier(): Promise<void> {
  if (chance(0.3)) {
    const p = await random(`select id, branch_id as branch from supplier_payment where undone_at is null order by created_at desc limit 10`);
    if (p) await post('supplier payment undone', `/supplier-payments/${p.id}/undo`, { reason: 'No', cashBack: pick(['now', 'wrong']) }, p.branch);
    return;
  }
  const amount = rupees(10, 800);
  await post('supplier payment', `/suppliers/${pick(suppliers)}/payments`, { picks: [], note: '', amount, ...money(amount), anyway: true });
}

// ─── Stock ─────────────────────────────────────────────────────────────────

async function stockOut(isLoss: boolean): Promise<void> {
  const p = pick(products);
  const inPieces = p.pack && chance(0.5);
  await post(isLoss ? 'loss' : 'taken out', '/stock/out', { variantId: p.variant, qty: String(int(1, inPieces ? 6 : 2)), inPieces, reasonId: isLoss ? lossReason : plainReason, isLoss, notes: '' });
}

async function stockIn(p = pick([...products, ...owns]), branch = pick(branches)): Promise<void> {
  await post('stock in', '/stock/in', { variantId: p.variant, qty: String(int(1, 8)), inPieces: false, expiryDate: null, source: '', notes: '' }, branch);
}

async function clearShortage(): Promise<void> {
  const s = await random(`select s.variant_id, s.branch_id as branch, short_qty::text as packs, short_loose::text as loose from stock s join variant v on v.id = s.variant_id join product p on p.id = v.product_id join branch b on b.id = s.branch_id where short_qty > 0 or short_loose > 0 order by p.name, b.name`);
  if (s) await post('count corrected', '/stock/shortage/clear', { variantId: s.variant_id, notes: '', seen: { packs: s.packs, loose: s.loose } }, s.branch);
}

// ─── Using up ──────────────────────────────────────────────────────────────

// What is for own use by its own route; goods for sale by a reason that is a use.
async function use(): Promise<void> {
  const own = chance(0.7);
  const p = pick(own ? owns : products);
  const inPieces = p.pack && chance(0.5);
  const body = { variantId: p.variant, qty: String(int(1, inPieces ? 8 : 3)), inPieces, notes: '' };
  if (own) await post('used', '/consumables/use', body);
  else await post('used from goods for sale', '/stock/out', { ...body, reasonId: useReason, isLoss: false });
}

const USED = `select id, branch_id as branch, left_of::text as left from (
  select m.id, m.branch_id, m.created_at, m.qty - coalesce((select sum(g.qty) from stock_movement g where g.gives_back = m.id), 0) as left_of
  from stock_movement m where m.type = 'used') x where left_of > 0 order by created_at desc limit 20`;

async function putBack(): Promise<void> {
  const u = await random(USED);
  if (!u) return;
  const whole = signedQty(u.left) / 1000n;
  await post('put back', `/stock/uses/${u.id}/put-back`, { qty: String(chance(0.5) || whole < 1n ? whole : BigInt(int(1, Number(whole)))), notes: '' }, u.branch);
}

async function stocktake(): Promise<void> {
  const branch = pick(branches);
  const list = await get('/consumables/count', branch);
  // Now and then one is typed far too high, and counted again: the same day, or some days later.
  const typo = chance(0.3) && (list!.items as Body[]).length > 0 ? pick(list!.items as Body[]) : null;
  if (typo) {
    const real = { packs: typo.packs, loose: typo.loose };
    const high = { packs: String(Number(typo.packs) + 40), loose: typo.loose };
    const of = [typo.variantId, branch];
    const byCount = async (type: string) => (await one('select count(*)::int as n from stock_movement where variant_id = $1 and branch_id = $2 and type = $3 and by_count', [...of, type]))!.n as number;
    const found = await byCount('count');
    await post('stock counted', '/consumables/count', { lines: [{ variantId: typo.variantId, seen: real, found: high }] }, branch);
    // All of it went into putting uses back.
    if ((await byCount('count')) === found) return;
    const later = chance(0.5);
    if (later) {
      await q("update stock_movement set created_at = created_at - interval '2 days' where variant_id = $1 and branch_id = $2 and type = 'count' and by_count", of);
      await q("update stock set counted_at = counted_at - interval '2 days' where variant_id = $1 and branch_id = $2", of);
    }
    const takenBack = await byCount('out');
    const item = ((await get('/consumables/count', branch))!.items as Body[]).find((i) => i.variantId === typo.variantId)!;
    await post('stock counted', '/consumables/count', { lines: [{ variantId: typo.variantId, seen: { packs: item.packs, loose: item.loose }, found: real }] }, branch);
    expect((await byCount('out')) > takenBack, `step ${step}: taken back ${later ? 'days later' : 'the same day'}`).toBe(!later);
    const what = later ? 'found counted lower on a later day' : 'found corrected the same day';
    done[what] = (done[what] ?? 0) + 1;
    return;
  }
  const lines = (list!.items as Body[]).filter(() => chance(0.6)).map((i) => {
    const seen = { packs: i.packs, loose: i.loose };
    return { variantId: i.variantId, seen, found: { packs: String(Math.max(0, Number(i.packs) + int(-3, 3))), loose: i.pieceName && chance(0.5) ? String(int(0, 11)) : i.loose } };
  });
  if (lines.length > 0) await post('stock counted', '/consumables/count', { lines }, branch);
}

// ─── Assets ────────────────────────────────────────────────────────────────

const LIVE_ASSETS = `select p.id, p.branch_id as branch, p.version, p.supplier_id as "supplierId", p.bill_date::text as "billDate"
  from purchase p where p.state = 'live' and p.kind = 'assets' order by p.created_at desc limit 12`;

async function buyAsset(): Promise<void> {
  const assets = Array.from({ length: int(1, 2) }, () => ({ name: pick(['Fridge', 'Phone', 'Chair']), howMany: int(1, 2), price: rupees(100, 900), gstRate: pick(['0', '5', '18']) }));
  const total = assets.reduce((n, a) => n + signed(a.price) * BigInt(a.howMany), 0n);
  const amount = formatMoney(chance(0.5) ? total : BigInt(int(1, Number(total))));
  const paid = chance(0.4);
  await post(paid ? 'asset bought and paid' : 'asset bought', '/assets/buy', { supplierId: pick(suppliers), billNo: '', billState: 'none', billDate: daysAgo(int(0, 40)), assets, ...(paid && { pay: { ...money(amount), amount } }) });
}

async function payAsset(): Promise<void> {
  const p = await random(LIVE_ASSETS);
  if (!p) return;
  const amount = rupees(10, 300);
  await post('asset part payment', `/suppliers/${p.supplierId}/payments`, { picks: [p.id], note: '', amount, ...money(amount), anyway: true }, p.branch);
}

async function correctAsset(): Promise<void> {
  const p = await random(LIVE_ASSETS);
  if (!p) return;
  const lines = (await q('select line_no, price::text as price, gst_rate::text as "gstRate" from purchase_asset where purchase_id = $1 order by line_no', [p.id]))
    .map((l) => ({ lineNo: l.line_no, price: chance(0.6) ? rupees(50, 900) : l.price, gstRate: l.gstRate }));
  await put('asset purchase change', `/assets/purchases/${p.id}`, { version: p.version, billNo: '', billState: 'none', billDate: chance(0.1) ? daysAgo(int(0, 40)) : p.billDate, lines }, p.branch);
}

async function cancelAsset(): Promise<void> {
  const p = await random(LIVE_ASSETS);
  if (p) await post('asset purchase cancel', `/assets/purchases/${p.id}/cancel`, { version: p.version, reason: 'Wrong' }, p.branch);
}

// A repair, service or contract, paid, waiting or with no cost yet; or one that is away comes back.
async function repair(): Promise<void> {
  if (chance(0.25)) {
    const j = await random(`select j.id, a.branch_id as branch from asset_job j join asset a on a.id = j.asset_id where j.kind = 'repair' and j.back_on is null order by j.created_at`);
    if (j) answer('asset back', await k.owner.patch(`/assets/jobs/${j.id}`, { requestKey: randomUUID(), backOn: today() }, k.at(j.branch)));
    return;
  }
  const a = await random(`select id, branch_id as branch from asset where state <> 'gone' order by no desc limit 12`);
  if (!a) return;
  const amount = rupees(1, 400);
  const expense = { requestKey: randomUUID(), categoryId: pick(categories), costDate: daysAgo(int(0, 30)), amount, pay: chance(0.75) ? money(amount) : null };
  const kind = pick(['repair', 'repair', 'service', 'contract']);
  await post('asset repair', `/assets/${a.id}/jobs`, { kind, sentOn: today(), ...(chance(0.6) && { backOn: today() }), ...(chance(0.8) && { expense }) }, a.branch);
}

async function sellAsset(): Promise<void> {
  const a = await random(`select id, branch_id as branch, version from asset where state not in ('gone', 'person') order by no desc limit 12`);
  if (!a) return;
  const way = pick(['cash', 'cash', 'upi']);
  const lastCountAt = (await get('/cashbook/here', a.branch))!.lastCountAt;
  await post('asset sold', `/assets/${a.id}/sell`, { version: a.version, onDay: today(), amount: rupees(10, 500), way, lastCountAt, ...(way === 'cash' && { cash: pick(['now', 'before']) }) }, a.branch);
}

async function undoAssetSale(): Promise<void> {
  const s = await random('select id, branch_id as branch from asset_sale where undone_at is null order by created_at desc limit 8');
  if (s) await post('asset sale undone', `/assets/sales/${s.id}/undo`, { reason: 'No', cashBack: pick(['now', 'wrong']) }, s.branch);
}

// ─── The cash book ─────────────────────────────────────────────────────────

async function count(): Promise<void> {
  const branch = pick(branches);
  const [{ n }] = (await q('select coalesce(sum(amount), 0)::numeric(20,2)::text as n from cash_line where account_id is null and branch_id = $1', [branch])) as [Body];
  const counted = signed(n) + (chance(0.5) ? BigInt(int(-5000, 5000)) : 0n);
  await post('count', '/cashbook/counts', { counted: formatMoney(counted < 0n ? 0n : counted), note: '', openedAt: new Date().toISOString() }, branch);
}

async function bankCheck(): Promise<void> {
  const branch = pick(branches);
  const [{ n }] = (await q('select coalesce(sum(amount), 0)::numeric(20,2)::text as n from cash_line where account_id = $1', [bank])) as [Body];
  const made = await post('bank check', `/cashbook/banks/${bank}/checks`, { shown: formatMoney(signed(n) + BigInt(int(-3000, 3000))) }, branch);
  if (made && chance(0.8)) {
    const [c] = await q('select id from bank_check order by created_at desc limit 1');
    await post('bank difference', `/cashbook/checks/${c!.id}/difference`, { note: '' }, branch);
  }
}

async function byHand(): Promise<void> {
  const accountId = chance(0.3) ? bank : null;
  if (chance(0.25)) {
    const line = await random(`select id, branch_id as branch from cash_line l where kind in ('owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move')
      and not exists (select 1 from cash_line u where u.undoes = l.id) order by seq desc limit 10`);
    if (line) await post('line undone', `/cashbook/lines/${line.id}/undo`, { reason: 'No', cashBack: pick(['now', 'wrong']) }, line.branch);
  } else if (chance(0.2)) {
    const branch = pick(branches);
    const from = chance(0.5) ? { branchId: branch } : { accountId: bank };
    await post('move', '/cashbook/moves', { from, to: 'branchId' in from ? { accountId: bank } : { branchId: branch }, amount: rupees(1, 100), date: daysAgo(int(0, 30)), cashFrom: pick(['now', 'before']), cashTo: pick(['now', 'before']) }, branch);
  } else {
    const kind = pick(['owner_in', 'loan_in', 'other_in', 'other_in', 'other_in', 'owner_out', 'loan_out']);
    await post(kind === 'other_in' ? 'other money in' : 'owner or loan money', '/cashbook/money', { kind, amount: rupees(1, 200), accountId, date: daysAgo(int(0, 30)), note: 'x', cash: pick(['now', 'before']) });
  }
}

// ─── Expenses ──────────────────────────────────────────────────────────────

let categories: string[] = [];

async function expense(): Promise<void> {
  const amount = rupees(1, 900);
  const paid = chance(0.7);
  await post(paid ? 'expense' : 'expense waiting', '/expenses', { categoryId: pick(categories), costDate: daysAgo(int(0, 60)), amount, gst: null, months: chance(0.2) ? int(2, 30) : null, pay: paid ? money(amount) : null });
}

async function decide(): Promise<void> {
  const e = await random(`select id, branch_id as branch, version, state, amount::text as amount from expense where state in ('waiting', 'paid') order by created_at desc limit 25`);
  if (!e) return;
  if (e.state === 'waiting') {
    if (chance(0.7)) await post('expense paid', `/expenses/${e.id}/pay`, { version: e.version, pay: money(e.amount) }, e.branch);
    else await post('expense refused', `/expenses/${e.id}/refuse`, { version: e.version, reason: 'No' }, e.branch);
  } else if (chance(0.5)) await post('expense cancelled', `/expenses/${e.id}/cancel`, { version: e.version, reason: 'No', cashBack: pick(['now', 'wrong']) }, e.branch);
  else answer('spread changed', await k.owner.patch(`/expenses/${e.id}/months`, { version: e.version, months: chance(0.3) ? null : int(2, 40) }, k.at(e.branch)));
}

// A member of staff's cash waiting to be approved: the owner pays at once, so it is set as the route leaves it.
async function takeCash(): Promise<void> {
  const branch = pick(branches);
  const clerk = clerks.get(branch)!;
  const amount = rupees(1, 100);
  answer('cash taken', await clerk.post('/expenses', { requestKey: randomUUID(), categoryId: pick(categories), costDate: today(), amount, gst: null, pay: { date: today(), parts: [{ way: 'cash', accountId: null, amount }] } }, k.at(branch)));
}
const clerks = new Map<string, Awaited<ReturnType<Kit['staff']>>>();

// ─── Staff ─────────────────────────────────────────────────────────────────

async function mark(): Promise<void> {
  const id = pick(people);
  await setMark(id, daysAgo(int(0, 50)), pick(['present', 'present', 'off', 'half']));
}
async function setMark(id: string, day: string, as: string): Promise<void> {
  await q(
    `insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) select shop_id, id, $2, branch_id, $3, 'x' from person where id = $1
     on conflict (shop_id, person_id, day) do update set mark = $3`,
    [id, day, as],
  );
}

async function payslip(): Promise<void> {
  const id = pick(people);
  const next = await get(`/pay/people/${id}/next`);
  if (!next) return;
  const correctionOnly = !next.period || (next.corrections.length > 0 && chance(0.2));
  if (correctionOnly && next.corrections.length === 0) return;
  const lines: Body[] = next.corrections.filter(() => correctionOnly || chance(0.6)).map((c: Body) => ({ kind: 'correction', forPayslipId: c.payslipId, amount: c.amount }));
  if (chance(0.2)) lines.push({ kind: 'extra', reason: 'Bonus', amount: rupees(1, 100) });
  const takeBack = chance(0.5) ? next.advance : '0';
  // Made early in its month again and again, and undone below.
  await post('payslip', `/pay/people/${id}/payslips`, { seen: next.seen, lines, takeBack: signed(takeBack) <= signed(next.seen.earned) ? takeBack : '0', correctionOnly, early: true });
}

async function undoPayslip(): Promise<void> {
  const s = await random('select s.id from (select distinct on (person_id) person_id, id from payslip where undone_at is null order by person_id, created_at desc) s join person p on p.id = s.person_id order by p.name');
  if (s) await post('payslip undone', `/pay/payslips/${s.id}/undo`, { reason: 'No' });
}

async function difference(): Promise<void> {
  if (chance(0.3)) {
    const s = await random('select id from pay_settled where undone_at is null order by created_at');
    if (s) await post('difference undone', `/pay/settled/${s.id}/undo`, { reason: 'No' });
    return;
  }
  // Someone was off on a day already paid.
  const paid = await random(`select s.person_id as id, s.to_day::text as day from payslip s join person p on p.id = s.person_id where s.undone_at is null and s.to_day is not null order by p.name, s.to_day`);
  if (paid && chance(0.5)) await setMark(paid.id, paid.day, 'off');
  for (const id of [...people].sort(() => rng() - 0.5)) {
    const c = (await get(`/pay/people/${id}/next`))?.corrections[0];
    if (!c) continue;
    const as = signed(c.amount) < 0n && chance(0.7) ? 'advance' : 'let_go';
    await post(as === 'advance' ? 'difference into advance' : 'difference let go', `/pay/payslips/${c.payslipId}/difference`, { as, amount: c.amount, reason: 'Agreed' });
    return;
  }
}

async function payStaff(): Promise<void> {
  if (chance(0.25)) {
    const p = await random('select id, branch_id as branch from staff_payment where undone_at is null order by created_at desc limit 8');
    if (p) await post('staff payment undone', `/pay/payments/${p.id}/undo`, { reason: 'No', cashBack: pick(['now', 'wrong']) }, p.branch);
    return;
  }
  const id = pick(people);
  const kind = pick(['pay', 'pay', 'advance', 'back']);
  const [f] = await q('select coalesce(sum(due), 0)::numeric(20,2)::text as due, coalesce(sum(advance), 0)::numeric(20,2)::text as advance from person_entry where person_id = $1', [id]);
  const most = signed(kind === 'pay' ? f!.due : f!.advance);
  if (kind !== 'advance' && most === 0n) return;
  const amount = formatMoney(kind === 'advance' ? BigInt(int(1, 200_000)) : chance(0.5) ? most : BigInt(int(1, Number(most))));
  await post(`staff ${kind}`, `/pay/people/${id}/payments`, { kind, amount, ...money(amount), anyway: true, bigAdvance: true });
}

async function letAdvanceGo(): Promise<void> {
  if (chance(0.3)) {
    const e = await random(`select id from person_entry e where kind = 'let_go' and not exists (select 1 from person_entry u where u.undoes = e.id) order by seq`);
    if (e) answer('let go undone', await k.owner.post(`/pay/entries/${e.id}/undo`, { requestKey: randomUUID(), reason: 'No' }, k.at()));
    return;
  }
  const p = await random('select person_id as id, sum(advance)::numeric(20,2)::text as advance from person_entry e join person p on p.id = e.person_id group by 1, p.name having sum(advance) > 0 order by p.name');
  if (p) await post('advance let go', `/pay/people/${p.id}/let-go`, { amount: formatMoney(BigInt(int(1, Number(signed(p.advance))))), reason: 'Gone' });
}

const OPS: [weight: number, run: () => Promise<void>][] = [
  [26, sale], [7, giveBack], [5, exchange], [5, cancel], [7, udhaar],
  [9, buy], [6, correctPurchase], [2, cancelPurchase], [8, returnToSupplier], [10, replacement], [2, undoSupplierReturn], [3, paySupplier],
  [3, () => stockOut(true)], [2, () => stockOut(false)], [2, stockIn], [2, clearShortage], [7, use], [4, putBack], [3, stocktake],
  [4, buyAsset], [2, payAsset], [3, correctAsset], [2, cancelAsset], [4, repair], [3, sellAsset], [2, undoAssetSale],
  [3, count], [2, bankCheck], [6, byHand], [5, expense], [5, decide], [2, takeCash],
  [8, mark], [6, payslip], [2, undoPayslip], [4, difference], [4, payStaff], [2, letAdvanceGo],
];
const WEIGHT = OPS.reduce((n, o) => n + o[0], 0);

// ─── What the shop has, from the rows ──────────────────────────────────────

const ONE = 10n ** 20n; // one paisa, so that a fraction keeps its places
const frac = (value: bigint, qty: bigint, size: bigint) => (value * qty * ONE) / size;

async function worth() {
  const sum = async (text: string) => signed((await one(`select coalesce((${text}), 0)::numeric(30,2)::text as n`))!.n);
  const money = await sum('select sum(amount) from cash_line');
  // Opening cash, and the owner's and lenders' money, with their undos.
  const own = await sum(`select sum(l.amount) from cash_line l left join cash_line o on o.id = l.undoes
    where l.kind in ('start', 'owner_in', 'loan_in', 'owner_out', 'loan_out') or (l.kind = 'undo' and o.kind in ('owner_in', 'loan_in', 'owner_out', 'loan_out'))`);
  const customersOwe = await sum('select sum(amount) from customer_entry');
  const openCustomers = await sum(`select sum(e.amount) from customer_entry e left join customer_entry o on o.id = e.reverses where e.type = 'opening' or o.type = 'opening'`);
  const owedSuppliers = await sum('select sum(amount) from supplier_entry');
  const openSuppliers = await sum(`select sum(amount) from supplier_entry where kind = 'opening'`);
  const owedStaff = await sum('select sum(due) from person_entry');
  const advances = await sum('select sum(advance) from person_entry');
  const openStaff = await sum(`select sum(advance - due) from person_entry where kind = 'opening'`);
  const waitingTaken = await sum(`select sum(p.amount) from expense_payment p join expense e on e.id = p.expense_id where e.state = 'waiting' and e.taken`);

  let exact = 0n; // in ONE-ths of a paisa
  const deliveries = await q(`select d.kind, d.size::text as size, d.value::text as value,
    coalesce((select sum(b.qty * coalesce(d.pack_size, 1) + b.loose_qty) from stock_batch b where b.delivery_id = d.id), 0)::numeric(30,3)::text as here
    from delivery d`);
  for (const d of deliveries) {
    if (d.value === null || signedQty(d.size) === 0n) continue;
    const value = parseMoney(d.value);
    // Stock as it is, less what was put in without being bought. 'back' is what a corrected count had closed, returned.
    exact += frac(value, signedQty(d.here), signedQty(d.size));
    if (['opening', 'in', 'made', 'before', 'back'].includes(d.kind)) exact -= value * ONE;
  }
  // Goods a supplier still owes for what went back.
  const coming = await q(`select d.value::text as value, d.size::text as size, (l.qty - l.arrived - l.given_up)::text as left
    from supplier_return r join supplier_return_line l on l.return_id = r.id join delivery d on d.id = l.delivery_id
    where r.undone_at is null and r.settle = 'replacement'`);
  for (const c of coming) if (c.value !== null) exact += frac(parseMoney(c.value), signedQty(c.left), signedQty(c.size));

  // Stock taken out for other reasons left the shop without being a loss.
  const out = await q(`select d.value::text as value, d.size::text as size, sum(u.qty)::text as qty from delivery_use u
    join stock_movement m on m.id = u.movement_id and not m.is_loss and m.type not in ('used', 'used_back') join delivery d on d.id = u.delivery_id group by d.id, u.movement_id`);
  let takenOut = 0n;
  for (const u of out) if (u.value !== null) takenOut += frac(parseMoney(u.value), signedQty(u.qty), signedQty(u.size));
  exact += takenOut;

  // Goods with no price of their own, sold, lost or used, that the earnings take off at the figure saved: nothing left the
  // shop's worth. Net, so what moved from a line to a loss counts at the loss's figure.
  const figures = await q(`
    select l.cost::text as figure, case when l.in_pieces or l.pack_size is null then 1 else l.pack_size end::text as per, sum(u.qty)::text as qty
    from delivery_use u join bill_line l on l.bill_id = u.bill_id and l.line_no = u.line_no
    left join delivery d on d.id = u.delivery_id where d.value is null and l.cost is not null and u.movement_id is null group by l.bill_id, l.line_no, l.cost, l.in_pieces, l.pack_size
    union all
    select m.loss_each::text, coalesce(v.pack, 1)::text, sum(u.qty)::text
    from delivery_use u join stock_movement m on m.id = u.movement_id and (m.is_loss or m.type in ('used', 'used_back'))
    join (select v.id, p.pack_size as pack from variant v join product p on p.id = v.product_id) v on v.id = m.variant_id
    left join delivery d on d.id = u.delivery_id
    -- A delivery of size 0: its purchase was cancelled after the goods came back, so it has no price.
    where (d.value is null or d.size = 0) and m.loss_each is not null group by m.id, v.pack`);
  let atFigure = 0n;
  for (const f of figures) if (signedQty(f.qty) !== 0n) atFigure += frac(parseMoney(f.figure), signedQty(f.qty), signedQty(f.per));

  // Sales of the product whose cost nobody knows are in the money and not in the earnings.
  const unknown = products.filter((p) => p.unknown).map((p) => p.variant);
  const unknownSales = signed(
    (await one(
      `select (coalesce((select sum(l.total) from bill_line l join bill b on b.id = l.bill_id and b.cancelled_at is null where l.variant_id = any($1)), 0)
        - coalesce((select sum(r.total) from bill_return_line r join bill_line l on l.bill_id = r.bill_id and l.line_no = r.line_no where l.variant_id = any($1)), 0))::numeric(30,2)::text as n`,
      [unknown],
    ))!.n,
  );
  // While a price is missing, their total may be more than what Vyom knows of the goods.
  const notFinal = await sum(`select sum(p.typed_total - p.charges - coalesce((select sum(round(l.price * l.qty, 2)) from purchase_line l where l.purchase_id = p.id and not l.removed), 0))
    from purchase p where p.state = 'live' and p.typed_total is not null and exists (select 1 from purchase_line l where l.purchase_id = p.id and l.price is null and not l.removed)`);

  // What of a spread cost is in months after `last`: paid, not yet earned away.
  const spreadToCome = async (last: number) => {
    let n = 0n;
    for (const e of await q(`select amount::text as amount, coalesce(months, 1) as months, to_char(cost_date, 'YYYY-MM') as start from expense where state = 'paid'`)) {
      const amount = parseMoney(e.amount);
      const months = BigInt(e.months);
      const k = BigInt(Math.max(0, Math.min(Number(months), last - monthNo(e.start) + 1)));
      n += amount - (k * (amount / months) + (k < amount % months ? k : amount % months));
    }
    return n;
  };

  // Assets are in neither figure: what is owed or was paid for them, and what selling them brought, are set apart.
  const assetsBought = await sum(`select sum(e.amount) from supplier_entry e join purchase p on p.id = e.purchase_id where e.kind = 'purchase' and p.kind = 'assets'`);
  const assetsSold = await sum(`select sum(amount) from cash_line where kind in ('asset_sold', 'asset_sold_undone')`);
  // A drawer's first count is its opening figure, the shop's own money. Where a sale's cash was already in it (the sale
  // written before that count, or afterwards as from before it, with no other count between), an "already counted" line
  // of that sale or of its undo met no difference: it is asset money too, and is set apart with the rest.
  const inOpening = await sum(`select sum(c.amount) from cash_line c join cash_line s on s.asset_sale_id = c.asset_sale_id and s.kind = 'asset_sold'
    where c.kind = 'already_counted'
      and (select count(*) from cash_count n where n.branch_id = s.branch_id and n.created_at < s.created_at)
        = (exists (select 1 from cash_line v where v.covers = s.id))::int`);

  const whole =
    assetsBought - assetsSold - inOpening + money - own + customersOwe - openCustomers - (owedSuppliers - openSuppliers) - owedStaff + advances - openStaff + waitingTaken - unknownSales - atFigure / ONE + notFinal;
  // atFigure has its fraction: put back what the whole paise dropped.
  return { assetsBought, assetsSold, exact: (last: number) => spreadToCome(last).then((s) => exact + (whole + s) * ONE - (atFigure % ONE)) };
}

const monthNo = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const monthAt = (n: number) => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
const earned = (from: number, to: number, of = branches) =>
  withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, of, { from: monthAt(from), to: monthAt(to) }));
const FIRST = monthNo('2024-08');

// Every month up to the real one: what the database dates itself (movements, explained cash) falls there.
const lastMonth = () => monthNo(new Date(vi.getRealSystemTime()).toISOString().slice(0, 7));
async function everything(of = branches): Promise<Earned> {
  const all: Earned[] = [];
  for (let from = FIRST; from <= lastMonth(); from += 12) all.push(...(await earned(from, from + 11, of)).values());
  return addEarned(all);
}

let worst = 0n;
async function check(): Promise<void> {
  const last = FIRST + Math.ceil((lastMonth() - FIRST + 1) / 12) * 12 - 1;
  const has = await worth();
  const total = await everything();
  // Named beside it, the same as what the suppliers' accounts and the cash book hold.
  expect([total.assetsBought, total.assetsSold], `seed ${SEED}, step ${step}: assets bought and sold`).toEqual([has.assetsBought, has.assetsSold]);
  const diff = total.earned * ONE - (await has.exact(last));
  const size = diff < 0n ? -diff : diff;
  if (size > worst) worst = size;
  // Lines and losses are each rounded to a paisa; those roundings mostly cancel out.
  expect(size <= 25n * ONE, `seed ${SEED}, step ${step}: earned and worth differ by ${diff / (ONE / 100n)} hundredths of a paisa`).toBe(true);
}

// ─── The run ───────────────────────────────────────────────────────────────

async function seed(): Promise<void> {
  branches = [k.shop.branchId, await k.secondBranch()];
  const add = async (name: string, o: Body, pack = false, unknown = false) => {
    const price = o.price as string;
    const i = await k.item(name, { stock: null, ...o });
    products.push({ ...i, price, pack, unknown });
  };
  await add('Bag', { price: '150', variant: { costPrice: '99.99' } });
  await add('Tin', { price: '89.50', variant: { costPrice: '61' } });
  await add('Rod', { price: '45', variant: { costPrice: '33.33' } });
  await add('Box', { price: '140', piecePrice: '12.50', packSize: '12', pieceUnitId: k.pcs, unitId: k.box, variant: { costPrice: '100' } }, true);
  await add('Odd', { price: '75' }, false, true);
  const own = async (name: string, o: Body, pack = false) => {
    owns.push({ ...(await k.item(name, { price: '0', stock: null, ownUse: true, ...o })), price: '0', pack, unknown: false });
  };
  await own('Roll', { variant: { costPrice: '21.37' } });
  await own('Pins', { packSize: '12', pieceUnitId: k.pcs, unitId: k.box, variant: { costPrice: '35' } }, true);
  for (const p of [...products, ...owns]) for (const branch of branches) await stockIn(p, branch);
  for (const name of ['North', 'South']) {
    suppliers.push((await post('supplier', '/suppliers', { name, contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: null, note: '' }))!.id);
  }
  for (const [n, branch] of [branches[0]!, branches[1]!, branches[0]!].entries()) {
    const rate = { kind: n === 2 ? 'daily' : 'monthly', amount: n === 2 ? '400' : '9000', daysOff: n === 0 ? '2' : '0', holidaysPaid: true };
    const opening = { due: '500', advance: '200', onDate: today() };
    people.push((await post('person', '/people', { name: `Person ${n}`, branchId: branch, firstDay: today(), rate, opening }, branch))!.id);
  }
  for (const [n, branch] of branches.entries()) clerks.set(branch, await k.staff(`clerk${n}`, ['expense.create'], [branch]));
  categories = (await q('select id from expense_category where shop_id = $1 order by name limit 3', [k.shop.shopId])).map((r) => r.id);
  const reasons = await q('select id from stock_reason where shop_id = $1 order by name', [k.shop.shopId]);
  const kind = async (where: string) => (await one(`select id from stock_reason where shop_id = $1 and ${where} order by name limit 1`, [k.shop.shopId]))!.id as string;
  [lossReason, plainReason, useReason] = [reasons[0]!.id, await kind('not is_loss and not is_use'), await kind('is_use')];
  bank = (await q('select upi_account_id as id from branch where id = $1', [k.shop.branchId]))[0]!.id;
  for (const [phone, name] of customers) await k.customerRow(phone, name);
  await soldIntoTheOpening();
}

// Before any drawer has been counted, which chance seldom meets: a sale, the first count, a sale written as from before
// it, and the undo of the first one as money that was entered wrong.
async function soldIntoTheOpening(): Promise<void> {
  const branch = branches[0]!;
  await post('asset bought', '/assets/buy', { supplierId: suppliers[0], billNo: '', billState: 'none', billDate: today(), assets: [{ name: 'Desk', howMany: 2, price: '500', gstRate: '0' }] }, branch);
  const [first, second] = await q('select id, version from asset order by no');
  const body = { onDay: today(), way: 'cash' };
  const made = await post('asset sold before the first count', `/assets/${first!.id}/sell`, { ...body, version: first!.version, amount: '300', lastCountAt: null }, branch);
  await check();
  await post('count', '/cashbook/counts', { counted: '1000', note: '', openedAt: new Date().toISOString() }, branch);
  await check();
  const { lastCountAt } = (await get('/cashbook/here', branch))!;
  await post('asset sold as from before the first count', `/assets/${second!.id}/sell`, { ...body, version: second!.version, amount: '200', lastCountAt, cash: 'before' }, branch);
  await check();
  await post('first count sale undone', `/assets/sales/${made!.saleId}/undo`, { reason: 'No', cashBack: 'wrong' }, branch);
  await check();
  const [covers] = await q("select count(*)::int as n from cash_line where kind = 'already_counted' and asset_sale_id is not null");
  expect(covers!.n, 'both ways left their "already counted" line').toBe(2);
}

const EACH = [
  'bill', 'return', 'exchange', 'cancel', 'udhaar payment', 'write-off', 'reversal', 'purchase', 'purchase change', 'purchase cancel', 'supplier return',
  'replacement arrived', 'replacement given up', 'supplier return undone', 'supplier payment', 'supplier payment undone', 'loss', 'taken out', 'count corrected',
  'used', 'used from goods for sale', 'put back', 'stock counted', 'found corrected the same day', 'found counted lower on a later day', 'count', 'bank difference', 'other money in', 'owner or loan money', 'line undone', 'move', 'expense', 'expense waiting', 'cash taken', 'expense cancelled',
  'asset bought', 'asset bought and paid', 'asset part payment', 'asset purchase change', 'asset purchase cancel', 'asset repair', 'asset back', 'asset sold', 'asset sale undone',
  'asset sold before the first count', 'asset sold as from before the first count', 'first count sale undone',
  'spread changed', 'payslip', 'payslip undone', 'difference into advance', 'staff pay', 'staff advance', 'staff back', 'staff payment undone', 'advance let go', 'let go undone',
];
const missing = () => EACH.filter((name) => !done[name]);

export function addsUp(seedNo: number): void {
  SEED = seedNo;
  rng = mulberry32(SEED);
  describe('random trading, buying, spending and paying', () => {
    it(`adds up (seed ${SEED}, ${STEPS} steps)`, { timeout: 420_000 }, async () => {
      await seed();
      await check();
      // Longer where a kind of step hasn't come up yet, on the last day.
      for (step = 1; step <= STEPS || (missing().length > 0 && step <= 3 * STEPS); step++) {
        vi.setSystemTime(START + Math.floor((Math.min(step, STEPS) * DAYS) / STEPS) * 86_400_000 + step * 1000);
        let r = rng() * WEIGHT;
        await OPS.find((o) => (r -= o[0]) < 0)![1]();
        // A session nobody uses ends after a month.
        if (step % 40 === 0) for (const [branch, clerk] of clerks) await clerk.get('/expense-categories', k.at(branch));
        if (step % EVERY === 0) await check();
      }
      await check();
      console.log({ seed: SEED, steps: step - 1, done, refusals, worstPaise: Number(worst / (ONE / 1000n)) / 1000 });
      expect(missing(), 'these never happened').toEqual([]);

      // The months add up to the whole, the branches to the shop.
      const all = await everything();
      // Something was used, and counts both put back and found.
      expect(all.used > 0n).toBe(true);
      expect(await q("select distinct type from stock_movement where by_count and type <> 'used' order by 1")).toHaveLength(3);
      const each = await Promise.all(branches.map((b) => everything([b])));
      expect(addEarned(each)).toEqual(all);
      const year: Earned[] = [];
      for (let m = monthNo('2025-01'); m <= monthNo('2025-12'); m++) year.push(addEarned([...(await earned(m, m)).values()]));
      expect(addEarned(year)).toEqual(addEarned([...(await earned(monthNo('2025-01'), monthNo('2025-12'))).values()]));

      // Who is unpaid agrees with what is offered next: counted in that month, and in none before anyone's.
      const next: string[] = [];
      for (const id of people) {
        const period = (await get(`/pay/people/${id}/next`))!.period;
        if (period) next.push(period.from.slice(0, 7));
      }
      const months = await earned(monthNo(today().slice(0, 7)) - 12, monthNo(today().slice(0, 7)));
      for (let m = monthNo(today().slice(0, 7)) - 12; m <= monthNo(today().slice(0, 7)); m++) {
        const unpaid = addEarned([...months].filter(([key]) => key.startsWith(monthAt(m))).map(([, e]) => e)).open.unpaidPeople;
        const [at, upTo] = [next.filter((n) => monthNo(n) === m).length, next.filter((n) => monthNo(n) <= m).length];
        expect(unpaid >= at && unpaid <= upTo, `${monthAt(m)}: ${unpaid} unpaid, ${at} to ${upTo} expected`).toBe(true);
      }
    });
  });
}
