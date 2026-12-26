// Stock per delivery, through the routes. What a sale or a loss cost is read with the engine's own functions.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop, type Tx } from '../src/db/client.ts';
import { comeIn, lossValues, lower, raise, setValue, usesOf, type Use } from '../src/deliveries.ts';
import { costOf } from '../src/shared/deliveries.ts';
import { lockForStock, type LockedVariant, type StockTarget } from '../src/stock.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';

let app: App;
let k: Kit;
beforeAll(async () => {
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
});
afterAll(async () => {
  await app.close();
  await closeDb();
});

const rupees = (n: number) => BigInt(n) * 100n;
const target = (): StockTarget => ({ shopId: k.shop.shopId, branchId: k.shop.branchId, actor: { id: k.shop.ownerId, name: 'Owner' } });
const engine = <T>(i: Item, fn: (tx: Tx, t: StockTarget, v: LockedVariant) => Promise<T>) =>
  withShop(k.shop.shopId, async (tx) => fn(tx, target(), (await lockForStock(tx, target(), [i.variant])).get(i.variant)!));

const stockIn = async (i: Item, qty: string, o: Body = {}) =>
  ok(await k.owner.post('/stock/in', { requestKey: randomUUID(), variantId: i.variant, qty, inPieces: false, expiryDate: null, source: '', notes: '', ...o }, k.at()));
const sell = async (i: Item, qty: string, o: Body = {}) => k.make([k.line(i, { qty, ...o })]);
const newest = async () => (await q('select id from delivery order by seq desc limit 1'))[0]!.id as string;
const deliveries = async (i: Item) =>
  (await q('select id, kind, size::float as size, value::float as value from delivery where variant_id = $1 order by seq', [i.variant])) as Body[];
// What the delivery has on hand, by date, in packs and loose pieces.
const piles = async (i: Item) =>
  (
    await q(
      `select d.seq, b.expiry_date::text as date, b.qty::float as packs, b.loose_qty::float as loose from stock_batch b join delivery d on d.id = b.delivery_id
       where b.variant_id = $1 order by d.seq, b.expiry_date nulls last`,
      [i.variant],
    )
  ).map((r) => [r.date, r.packs, r.loose]);
const short = async (i: Item) => {
  const [s] = await q('select short_qty::float as packs, short_loose::float as loose from stock where variant_id = $1', [i.variant]);
  return [s?.packs ?? 0, s?.loose ?? 0];
};
const setCost = async (i: Item, costPrice: string) => {
  const p = ok(await k.owner.get(`/products/${i.product}`, k.at()));
  const body = { ...i.body, version: p.version, variants: [{ id: i.variant, optionValues: [], price: i.price, piecePrice: null, barcode: '', costPrice }] };
  ok(await k.owner.put(`/products/${i.product}`, body, k.at()), 204);
};

/** The cost of a bill's first line, as stage 5 will work it out. */
async function costOfBill(billId: string) {
  const uses = await withShop(k.shop.shopId, (tx) => usesOf(tx, k.shop.shopId, { billId }));
  const [l] = await q('select cost::float as cost, in_pieces, pack_size::float as ps from bill_line where bill_id = $1 and line_no = 1', [billId]);
  const per = l!.in_pieces || l!.ps === null ? 1000n : BigInt(l!.ps * 1000);
  const parts = uses.filter((u) => u.lineNo === 1).map((u: Use) => ({ qty: u.qty, size: u.delivery?.size ?? 0n, value: u.delivery?.value ?? null, final: u.place === 'closed' || u.delivery?.value != null }));
  return costOf(parts, { figure: l!.cost === null ? null : BigInt(Math.round(l!.cost * 100)), per });
}

/** Every delivery's quantity equals what is on hand plus what is gone from it, and the counters equal the waiting rows. */
async function inBalance(): Promise<void> {
  const wrong = await q(`
    select d.id, d.size::float as size,
      (select coalesce(sum(b.qty * coalesce(d.pack_size, 1) + b.loose_qty), 0) from stock_batch b where b.delivery_id = d.id)::float as held,
      (select coalesce(sum(u.qty), 0) from delivery_use u where u.delivery_id = d.id)::float as gone
    from delivery d`);
  for (const d of wrong) expect([d.id, d.held + d.gone]).toEqual([d.id, d.size]);
  const counters = await q(`
    select s.variant_id,
      (s.short_qty * coalesce(p.pack_size, 1))::float as packs, s.short_loose::float as loose,
      (select coalesce(sum(u.qty), 0) from delivery_use u where u.variant_id = s.variant_id and u.branch_id = s.branch_id and u.place = 'waiting' and not u.in_pieces)::float as wpacks,
      (select coalesce(sum(u.qty), 0) from delivery_use u where u.variant_id = s.variant_id and u.branch_id = s.branch_id and u.place = 'waiting' and u.in_pieces)::float as wloose
    from stock s join variant v on v.id = s.variant_id join product p on p.id = v.product_id`);
  for (const c of counters) expect([c.variant_id, c.wpacks, c.wloose]).toEqual([c.variant_id, c.packs, c.loose]);
}

const bags = (o: Body = {}) => k.item('Cement', { price: '150', stock: null, variant: { costPrice: '100' }, ...o });
/** 10 at ₹100 and 10 with no price known, in two deliveries. */
async function twoDeliveries(): Promise<Item> {
  const i = await bags();
  await stockIn(i, '10');
  await stockIn(i, '10');
  await q('update delivery set value = null where id = $1', [await newest()]);
  return i;
}

describe('the cost of a sale', () => {
  it('follows the deliveries it took from, and a price entered later', async () => {
    const i = await twoDeliveries();
    const bill = await sell(i, '12');
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(1200), final: false });
    expect(await engine(i, async (tx, t) => setValue(tx, t, await newest(), rupees(1200)))).toEqual({ sold: 2000n });
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(1240), final: true });
    ok(await k.owner.post(`/bills/${bill.id}/returns`, returnBody('1', '150', '150'), k.at()), 201);
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(1140), final: true });
    expect(await piles(i)).toEqual([[null, 1, 0], [null, 8, 0]]);
    await inBalance();
  });

  it('waits where nothing is on hand, and takes the price of what arrives', async () => {
    const i = await bags();
    const bill = await sell(i, '4');
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(400), final: false });
    const settled = await engine(i, (tx, t, v) =>
      comeIn(tx, t, v, { kind: 'made', size: 10_000n, value: rupees(1200), cameOn: '2026-12-26' }, [{ expiryDate: null, packs: 10_000n, loose: 0n }]),
    );
    expect(settled.settled).toEqual({ packs: 4000n, loose: 0n });
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(480), final: true });
    expect(await piles(i)).toEqual([[null, 6, 0]]);
    await inBalance();
  });

  it('is exact with decimals, also when a part comes back', async () => {
    const kg = (await q("select id from unit where shop_id = $1 and name = 'kg'", [k.shop.shopId]))[0]!.id;
    const i = await k.item('Rice', { price: '150', stock: null, unitId: kg, variant: { costPrice: '100' } });
    await stockIn(i, '2');
    const bill = await sell(i, '0.333');
    expect((await costOfBill(bill.id)).cost).toBe(3330n);
    ok(await k.owner.post(`/bills/${bill.id}/returns`, returnBody('0.25', '38', '38'), k.at()), 201);
    expect((await costOfBill(bill.id)).cost).toBe(830n);
    expect(await piles(i)).toEqual([[null, 1.917, 0]]);
    await inBalance();
  });

  it('is exact in pieces of a pack', async () => {
    const i = await k.item('Screws', { price: '150', stock: null, packSize: '12', pieceUnitId: k.pcs, unitId: k.box, variant: { costPrice: '100' } });
    await stockIn(i, '10');
    const bill = await sell(i, '5', { inPieces: true, seen: { price: '12.50', gstRate: '0' } });
    expect((await costOfBill(bill.id)).cost).toBe(4167n);
    await inBalance();
  });
});

describe('piles', () => {
  it('keeps two Stock ins with one date apart, moves only one to another date, and sells by date then age', async () => {
    const i = await bags({ tracksExpiry: true });
    await stockIn(i, '2', { expiryDate: '2027-05-01' });
    await stockIn(i, '2', { expiryDate: '2027-05-01' });
    expect(await piles(i)).toEqual([['2027-05-01', 2, 0], ['2027-05-01', 2, 0]]);
    const listed = ok(await k.owner.get(`/products/${i.product}/batches`, k.at())).items as Body[];
    expect(listed.map((b) => b.cameOn)).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), listed[0]!.cameOn]);
    ok(await k.owner.patch(`/stock/batches/${listed[1]!.id}`, { version: listed[1]!.version, expiryDate: '2027-04-01' }, k.at()), 204);
    expect(await piles(i)).toEqual([['2027-05-01', 2, 0], ['2027-04-01', 2, 0]]);
    await sell(i, '3'); // the sooner date first, then the older delivery
    expect(await piles(i)).toEqual([['2027-05-01', 1, 0]]);
    await inBalance();
  });
});

const returnBody = (qty: string, value: string, give: string, o: Body = {}, sellable = true): Body => ({
  requestKey: randomUUID(),
  lines: [{ lineNo: 1, qty, sellable }],
  reason: '',
  outsideRules: false,
  give: give === '0' ? null : 'money',
  method: give === '0' ? undefined : 'cash',
  seen: { returns: 0, value, lowered: '0', give },
  ...o,
});

describe('a date put right', () => {
  it('on expired stock that sales wait beside settles them at once', async () => {
    const i = await bags({ tracksExpiry: true });
    await stockIn(i, '5', { expiryDate: '2027-06-01' });
    await q("update stock_batch set expiry_date = '2020-01-01'"); // days passed
    await sell(i, '2'); // expired stock is never sold: it waits
    const [b] = await q('select id, version from stock_batch');
    ok(await k.owner.patch(`/stock/batches/${b!.id}`, { version: b!.version, expiryDate: '2027-06-01' }, k.at()), 204);
    expect(await short(i)).toEqual([0, 0]);
    expect(await piles(i)).toEqual([['2027-06-01', 3, 0]]);
    await inBalance();
  });
});

describe('a return', () => {
  it('ends the line’s own waiting part first, then goes back by earliest date and settles the oldest waiting sale there', async () => {
    const i = await bags({ tracksExpiry: true });
    await stockIn(i, '1', { expiryDate: '2027-06-01' });
    await stockIn(i, '1', { expiryDate: '2027-05-01' });
    const first = await sell(i, '3'); // 1 May, 1 June, 1 waiting
    const second = await sell(i, '1'); // waiting
    expect(await short(i)).toEqual([2, 0]);
    ok(await k.owner.post(`/bills/${first.id}/returns`, returnBody('2', '300', '300'), k.at()), 201);
    // The waiting one ended; the May one went back and settled the second bill.
    expect(await short(i)).toEqual([0, 0]);
    expect(await piles(i)).toEqual([]);
    expect((await costOfBill(second.id)).final).toBe(true);
    await inBalance();
  });

  it('that cannot be sold again lets the loss wait in place of the sale, and the loss follows the delivery', async () => {
    const i = await bags();
    const bill = await sell(i, '2');
    ok(await k.owner.post(`/bills/${bill.id}/returns`, returnBody('1', '150', '150', {}, false), k.at()), 201);
    expect(await short(i)).toEqual([2, 0]);
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(100), final: false });
    const loss = async () => (ok(await k.owner.get(`/products/${i.product}/history`, k.at())).items as Body[]).find((r) => r.type === 'write_off')!.lossValue;
    expect(await loss()).toBe('100.00');
    await engine(i, (tx, t, v) => comeIn(tx, t, v, { kind: 'made', size: 10_000n, value: rupees(1200), cameOn: '2026-12-26' }, [{ expiryDate: null, packs: 10_000n, loose: 0n }]));
    expect(await loss()).toBe('120.00');
    expect((await q("select loss_value, loss_each::float as each from stock_movement where type = 'write_off'"))[0]).toEqual({ loss_value: null, each: 100 });
    await inBalance();
  });

  it('after "Correct the count" comes back as a delivery of its own at the saved cost', async () => {
    const i = await bags();
    const bill = await sell(i, '2');
    ok(await k.owner.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: i.variant, seen: { packs: '2', loose: '0' }, notes: '' }, k.at()));
    expect(await costOfBill(bill.id)).toEqual({ cost: rupees(200), final: true });
    ok(await k.owner.post(`/bills/${bill.id}/cancel`, { requestKey: randomUUID(), reason: 'No', money: 'give_back', seenGiveBack: '300', method: 'cash' }, k.at()));
    expect(await deliveries(i)).toMatchObject([{ kind: 'back', size: 2, value: 200 }]);
    expect(await piles(i)).toEqual([[null, 2, 0]]);
    await inBalance();
  });

  it('of a sale from before the update gives back the same quantities and dates, at the saved cost', async () => {
    const i = await bags({ tracksExpiry: true });
    const bill = await sell(i, '3'); // nothing on hand: all waiting
    // As the update leaves an old line: it took 2 from June, 1 is still waiting.
    await q('delete from delivery_use');
    await q("update bill_line set cost_saved = true, taken = $1, short_qty = 1", [JSON.stringify([{ expiryDate: '2027-06-01', qty: '2' }])]);
    await q('update stock set short_qty = 1');
    await q(
      `insert into delivery_use (shop_id, branch_id, variant_id, place, qty, bill_id, line_no) select shop_id, branch_id, variant_id, 'waiting', 1, bill_id, line_no from bill_line`,
    );
    ok(await k.owner.post(`/bills/${bill.id}/returns`, returnBody('2', '300', '300'), k.at()), 201);
    expect(await short(i)).toEqual([0, 0]);
    expect(await piles(i)).toEqual([['2027-06-01', 1, 0]]);
    ok(await k.owner.post(`/bills/${bill.id}/returns`, { ...returnBody('1', '150', '150'), seen: { returns: 1, value: '150', lowered: '0', give: '150' } }, k.at()), 201);
    expect(await piles(i)).toEqual([['2027-06-01', 1, 0], ['2027-06-01', 1, 0]]);
    expect(await deliveries(i)).toMatchObject([{ kind: 'back', size: 1, value: 100 }, { kind: 'back', size: 1, value: 100 }]);
    await inBalance();
  });
});

describe('a cost price typed by hand', () => {
  it('fills only deliveries with no price that no purchase made, and only once', async () => {
    const i = await bags({ variant: {} });
    await stockIn(i, '2');
    await stockIn(i, '2');
    await q("update delivery set kind = 'made' where id = $1", [await newest()]);
    await setCost(i, '90');
    await setCost(i, '95');
    expect((await deliveries(i)).map((d) => [d.kind, d.value])).toEqual([['in', 180], ['made', null]]);
  });
});

describe('a loss', () => {
  it('follows its delivery, else the cost price, else the selling price', async () => {
    const i = await bags({ variant: {} });
    await stockIn(i, '5');
    const reason = (await q('select id from stock_reason limit 1'))[0]!.id;
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: i.variant, qty: '2', inPieces: false, reasonId: reason, isLoss: true, notes: '' }, k.at()));
    const value = async () =>
      withShop(k.shop.shopId, async (tx) => {
        const rows = await q("select id, qty::text as qty, in_pieces as \"inPieces\", loss_each::text as \"lossEach\" from stock_movement where type = 'out'");
        return [...(await lossValues(tx, k.shop.shopId, rows as never)).values()][0];
      });
    expect(await value()).toBe(rupees(300)); // the selling price
    await setCost(i, '90');
    expect(await value()).toBe(rupees(180));
    await engine(i, async (tx, t) => setValue(tx, t, await newest(), rupees(400)));
    expect(await value()).toBe(rupees(160));
  });
});

describe('raising and lowering a delivery', () => {
  it('will not go below what is gone, but sales that had waited for it wait again, newest first', async () => {
    const i = await bags();
    const older = await sell(i, '2');
    const newer = await sell(i, '2');
    await stockIn(i, '10');
    const d = await newest();
    const reason = (await q('select id from stock_reason limit 1'))[0]!.id;
    ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: i.variant, qty: '3', inPieces: false, reasonId: reason, isLoss: false, notes: '' }, k.at()));
    // 3 on hand, 3 gone, 4 settled.
    await expect(engine(i, (tx, t, v) => lower(tx, t, v, d, 8000n))).rejects.toThrow('3 pcs already gone. Enter 3 or more.');
    expect(await engine(i, (tx, t, v) => lower(tx, t, v, d, 4000n))).toEqual({ waitingAgain: 1000n });
    expect(await short(i)).toEqual([1, 0]);
    expect((await costOfBill(newer.id)).final).toBe(false);
    expect((await costOfBill(older.id)).final).toBe(true);
    await inBalance();
    expect(await engine(i, (tx, t, v) => raise(tx, t, v, d, 3000n, null))).toEqual({ settled: 1000n });
    expect(await short(i)).toEqual([0, 0]);
    expect(await piles(i)).toEqual([[null, 2, 0]]);
    await inBalance();
  });

  it('settles sales that wait again from other stock at once', async () => {
    const i = await bags();
    await sell(i, '2');
    await stockIn(i, '2');
    const d = await newest();
    await stockIn(i, '5');
    expect(await engine(i, (tx, t, v) => lower(tx, t, v, d, 2000n))).toEqual({ waitingAgain: 2000n });
    expect(await short(i)).toEqual([0, 0]);
    expect(await piles(i)).toEqual([[null, 3, 0]]);
    await inBalance();
  });
});

describe('expired goods coming back', () => {
  it('go into their pile to be written off, and settle no waiting sale', async () => {
    const i = await bags({ tracksExpiry: true });
    await stockIn(i, '2', { expiryDate: '2027-06-01' });
    const first = await sell(i, '2');
    await sell(i, '2'); // waiting
    await q("update delivery_use set expiry_date = '2020-01-01' where bill_id = $1", [first.id]); // days passed
    ok(await k.owner.post(`/bills/${first.id}/returns`, returnBody('2', '300', '300'), k.at()), 201);
    expect(await short(i)).toEqual([2, 0]);
    expect(await piles(i)).toEqual([['2020-01-01', 2, 0]]);
    await inBalance();
  });

  it('but a raised purchase quantity settles also on a passed date: the goods were there', async () => {
    const i = await bags({ tracksExpiry: true });
    await stockIn(i, '1', { expiryDate: '2027-06-01' });
    await sell(i, '3'); // 2 waiting
    const d = await newest();
    await engine(i, (tx, t, v) => raise(tx, t, v, d, 2000n, '2020-01-01'));
    expect(await short(i)).toEqual([0, 0]);
    await inBalance();
  });
});

describe('a product counted another way since', () => {
  const screws = () => k.item('Screws', { price: '150', stock: null, packSize: '12', pieceUnitId: k.pcs, unitId: k.box, variant: { costPrice: '100' } });
  const repack = async (i: Item, packSize: string, costPrice: string) => {
    const p = ok(await k.owner.get(`/products/${i.product}`, k.at()));
    const body = { ...i.body, version: p.version, packSize, variants: [{ id: i.variant, optionValues: [], price: i.price, piecePrice: null, barcode: '', costPrice }] };
    ok(await k.owner.put(`/products/${i.product}`, body, k.at()), 204);
  };

  it("can't have an earlier delivery lowered", async () => {
    const i = await screws();
    await sell(i, '3');
    await stockIn(i, '3'); // all settled
    const d = await newest();
    await repack(i, '24', '100');
    await expect(engine(i, (tx, t, v) => lower(tx, t, v, d, 1000n))).rejects.toThrow(/counted differently/);
    expect(await short(i)).toEqual([0, 0]);
  });

  it('gives a typed cost price only to deliveries counted as it is now', async () => {
    const i = await screws();
    await stockIn(i, '1');
    await q('update delivery set value = null');
    await sell(i, '1');
    await repack(i, '24', '200');
    expect((await deliveries(i)).map((d) => d.value)).toEqual([null]);
  });
});

describe('a product that was bought', () => {
  it('cannot be deleted away: a purchase line keeps it', async () => {
    const i = await bags();
    const [p] = await q(
      `insert into purchase (shop_id, branch_id, number, kind, bill_state, bill_date, prices_with_gst, cost_with_gst, actor_name)
       values ($1, $2, 'P1', 'made', 'none', '2026-12-26', false, false, 'Owner') returning id`,
      [k.shop.shopId, k.shop.branchId],
    );
    await q('insert into purchase_line (shop_id, purchase_id, line_no, variant_id, qty, gst_rate) values ($1, $2, 1, $3, 1, 0)', [k.shop.shopId, p!.id, i.variant]);
    ok(await k.owner.del(`/products/${i.product}`, k.at()), 204);
    expect((await q('select archived_at is not null as gone from product where id = $1', [i.product]))[0]).toEqual({ gone: true });
    refused(await k.owner.get(`/products/${i.product}`, k.at()), 'NOT_FOUND');
  });
});
