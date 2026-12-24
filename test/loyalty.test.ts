// Loyalty through the routes: points earned, used, given back and taken back, the birthday and anniversary offer, the
// rights, and that a shop with it switched off sees nothing of it.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { exchangeForm, type Back, type Opt, type Out } from './exchange-kit.ts';
import { holdTransaction, untilBlocked, type Client, type Reply } from './helpers.ts';

let app: App;
let k: Kit;
let ring: Item; // 1000.00: ten points
let bun: Item; // 100.00: one point

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(async () => {
  k = await billShop(app);
  ring = await k.item('Ring', { price: '1000', stock: '1000' });
  bun = await k.item('Bun', { price: '100', stock: '1000' });
  await set({ loyaltyEnabled: true });
});

const PHONE = '9876543210';
const today = () => todayIn('Asia/Kolkata');
const todayMd = () => today().slice(5);
const notToday = () => (todayMd() === '01-01' ? '02-02' : '01-01');
const daysAgo = (n: number) => new Date(Date.parse(today()) - n * 86_400_000).toISOString().slice(0, 10);

const set = async (values: Body) => ok(await k.owner.patch('/shop/settings', values));
const get = async (url: string, c: Client = k.owner) => ok(await c.get(url, k.at()));
const post = (url: string, body: Body, c: Client = k.owner) => c.post(url, body, k.at());

type Sell = { who?: string | null; points?: number; worth?: bigint; offer?: 'birthday' | 'anniversary' | null; pay?: Body; letGo?: string; c?: Client; key?: string; seenTotal?: string };

// A bill as the screen makes it with the starting values: 10% up to 200 off, 10 points to the rupee.
function billOf(items: [Item, number][], o: Sell = {}): Body {
  const lines = items.map(([item, qty]) => k.line(item, { qty: String(qty) }));
  const totals = billTotals(
    lines.map((l) => ({ price: parseMoney(l.seen.price), qty: parseQty(l.qty), gstRate: 0n, discount: null })),
    {
      kind: 'normal', pricesIncludeGst: true, interstate: false, discount: null, roundOff: true,
      offer: o.offer ? { percent: 1000n, cap: 20000n } : undefined,
      points: o.points === undefined ? undefined : (o.worth ?? BigInt(o.points) * 10n),
    },
  );
  const total = o.seenTotal ?? formatMoney(totals.total);
  const due = o.letGo === undefined ? total : formatMoney(parseMoney(total) - parseMoney(o.letGo));
  return k.billBody(lines, {
    pay: o.pay ?? (parseMoney(due) === 0n ? {} : { cash: due }),
    customer: o.who === null ? null : k.person(o.who ?? PHONE),
    seenTotal: total,
    seen: { pricesIncludeGst: true, roundBills: true, ...(o.offer === undefined ? {} : { offer: o.offer }) },
    ...(o.points === undefined ? {} : { points: o.points }),
    ...(o.letGo === undefined ? {} : { letGo: { note: '' } }),
    ...(o.key ? { requestKey: o.key } : {}),
  });
}
const sell = (items: [Item, number][], o: Sell = {}): Promise<Reply> => post('/bills', billOf(items, o), o.c);
const sold = async (items: [Item, number][], o: Sell = {}) => ok(await sell(items, o), 201);

const idOf = async (phone = PHONE) => (await q("select id from customer where phone = $1 and archived_at is null", [phone]))[0]!.id as string;
const points = async (phone = PHONE) => (await get(`/customers/${await idOf(phone)}`)).loyalty.points as number;
const lookup = async (phone = PHONE, c: Client = k.owner) => ok(await c.post('/customers/lookup', { phone })).customer as Body | null;
// Dates typed long ago, so that they count today.
async function dates(o: { birthday?: string; anniversary?: string }, phone = PHONE) {
  const [found] = await q('select id from customer where phone = $1 and archived_at is null', [phone]);
  const id = found ? (found.id as string) : await k.customerRow(phone);
  const [row] = await q('select version from customer where id = $1', [id]);
  ok(await k.owner.patch(`/customers/${id}`, { version: row!.version, ...o }), 204);
  await q("update customer set birthday_set_on = birthday_set_on - 30, anniversary_set_on = anniversary_set_on - 30 where id = $1", [id]);
  return id;
}

// The return of a bill as the form sends it: all that is left of the lines named, one unit each unless said.
async function returnForm(billId: string, back: [number, string][], o: Body = {}) {
  const state = await get(`/bills/${billId}/return`);
  const form = await exchangeForm(k, billId, back, []);
  const { value, lowered, used, returns } = form.seen as Body;
  expect(used).toBe('0.00');
  const give = formatMoney(parseMoney(value) - parseMoney(lowered));
  return {
    requestKey: randomUUID(),
    lines: form.back.lines,
    reason: '',
    outsideRules: false,
    give: parseMoney(give) > 0n && state.account !== null ? 'money' : null,
    method: 'cash',
    seen: { value, lowered, give, returns },
    ...o,
  };
}
const take = async (billId: string, back: [number, string][], o: Body = {}) => ok(await post(`/bills/${billId}/returns`, await returnForm(billId, back, o)), 201);
const cancel = async (billId: string) => {
  const seen = await get(`/bills/${billId}/cancel`);
  return ok(await post(`/bills/${billId}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: seen.giveBack }));
};
const exchange = async (billId: string, back: Back[], out: Out[], o: Opt = {}) =>
  ok(await post(`/bills/${billId}/exchange`, await exchangeForm(k, billId, back, out, o)), 201);

const entries = async () => (await q('select type, points from points_entry order by created_at')).map((r) => `${r.type} ${r.points}`);

describe('settings', () => {
  const START = { earnPoints: 1, earnPer: '100.00', pointsPerRupee: 10, minPoints: 100, offerPercent: '10.00', offerCap: '200.00' };

  it('starts off with the starting values, which only those with the right see while it is off', async () => {
    await set({ loyaltyEnabled: false });
    const helper = await k.staff('helper', ['bill.create']);
    const manager = await k.staff('manager', ['loyalty.settings']);
    const off = await get('/shop/settings', helper);
    expect(off.loyaltyEnabled).toBe(false);
    expect(Object.keys(off).filter((key) => key in START)).toEqual([]);
    for (const c of [k.owner, manager]) expect(await get('/shop/settings', c)).toMatchObject({ loyaltyEnabled: false, ...START });
    await set({ loyaltyEnabled: true });
    expect(await get('/shop/settings', helper)).toMatchObject({ loyaltyEnabled: true, ...START });
  });

  it('needs loyalty.settings for the loyalty keys and store.settings for the others', async () => {
    const store = await k.staff('store', ['store.settings']);
    const loyal = await k.staff('loyal', ['loyalty.settings']);
    const both = await k.staff('both', ['store.settings', 'loyalty.settings']);
    for (const key of Object.keys({ loyaltyEnabled: 1, ...START })) {
      const value = key === 'loyaltyEnabled' ? false : START[key as keyof typeof START];
      refused(await store.patch('/shop/settings', { [key]: value }), 'FORBIDDEN');
    }
    refused(await loyal.patch('/shop/settings', { roundBills: false }), 'FORBIDDEN');
    refused(await loyal.patch('/shop/settings', { roundBills: false, earnPoints: 2 }), 'FORBIDDEN');
    refused(await store.patch('/shop/settings', { roundBills: false, earnPoints: 2 }), 'FORBIDDEN');
    expect(await get('/shop/settings')).toMatchObject({ roundBills: true, earnPoints: 1, loyaltyEnabled: true });
    expect(ok(await loyal.patch('/shop/settings', { earnPoints: 2 })).earnPoints).toBe(2);
    expect(ok(await store.patch('/shop/settings', { showTiles: false })).showTiles).toBe(false);
    expect(ok(await both.patch('/shop/settings', { showTiles: true, earnPoints: 3 }))).toMatchObject({ showTiles: true, earnPoints: 3 });
  });

  it('does not count the same amount written another way as a change', async () => {
    const logged = async () => (await q('select count(*)::int as n from activity_log'))[0]!.n as number;
    const before = await logged();
    expect(await set({ earnPer: '100', offerCap: '200.0' })).toMatchObject({ earnPer: '100.00', offerCap: '200.00' });
    expect(await logged()).toBe(before);
  });

  it('refuses values that mean nothing, and logs a change', async () => {
    for (const bad of [{ earnPer: '0' }, { pointsPerRupee: 0 }, { minPoints: -1 }, { offerPercent: '101' }, { offerCap: '-1' }, { earnPoints: 1.5 }]) {
      refused(await k.owner.patch('/shop/settings', bad), 'VALIDATION');
    }
    await set({ earnPer: '50', offerPercent: '0' });
    const [row] = await q('select notes from activity_log order by created_at desc, id desc limit 1');
    expect(row!.notes).toBe('Changed the settings: amount per point, offer percentage.');
  });
});

describe('earning', () => {
  it("gives points for every full 100 of a bill's total, on udhaar too, but not for what was let go", async () => {
    const paid = await sold([[ring, 1], [bun, 1]]);
    expect(paid.loyalty).toEqual({ offer: null, used: 0, value: '0.00', earned: 11, balance: 11 });
    expect((await sold([[bun, 2]], { pay: { udhaar: '200.00' } })).loyalty).toMatchObject({ earned: 2, balance: 13 });
    expect((await sold([[bun, 3]], { letGo: '1.00' })).loyalty).toMatchObject({ earned: 2, balance: 15 });
    expect((await sold([[bun, 1]], { who: null })).loyalty).toBeUndefined();
    expect(await points()).toBe(15);
    await set({ earnPoints: 5, earnPer: '50' });
    expect((await sold([[bun, 1]])).loyalty).toMatchObject({ earned: 10, balance: 25 });
  });

  it('shows the points to those who may see them, and keeps the account', async () => {
    const bill = await sold([[ring, 2]]);
    const id = await idOf();
    expect((await lookup())!.loyalty).toEqual({ points: 20, offer: null });
    const seller = await k.staff('seller', ['bill.create']);
    const taker = await k.staff('taker', ['credit.receive']);
    expect((await lookup(PHONE, seller))!.loyalty).toEqual({ points: 20, offer: null });
    expect(await lookup(PHONE, taker)).not.toHaveProperty('loyalty');
    const found = ok(await k.owner.post('/customers/search', { sort: 'name', offset: 0 }));
    expect(found.items[0].loyalty).toEqual({ points: 20, birthday: null, anniversary: null, offer: null });

    const account = await get(`/customers/${id}/points`);
    expect(account).toEqual({
      points: 20,
      next: null,
      items: [{
        id: expect.any(String), type: 'earn', points: 20, balance: 20, at: expect.any(String), branchName: 'Main',
        actorName: 'Owner', billId: bill.id, billNumber: bill.number, returnNumber: null,
      }],
    });
    const viewer = await k.staff('viewer', ['customers.view']);
    expect((await get(`/customers/${id}/points`, viewer)).items[0].billId).toBeNull();
    refused(await seller.get(`/customers/${id}/points`), 'FORBIDDEN');
    refused(await k.owner.get(`/customers/${randomUUID()}/points`), 'NOT_FOUND');
    refused(await k.owner.get(`/customers/${id}/points?before=${randomUUID()}`), 'VALIDATION');
  });

  it('pages the account fifty at a time', async () => {
    const bill = await sold([[bun, 1]]);
    const id = await idOf();
    await q(
      `insert into points_entry (shop_id, customer_id, branch_id, bill_id, type, points, actor_name)
       select $1, $2, $3, $4, 'earn', 1, 'Owner' from generate_series(1, 50)`,
      [k.shop.shopId, id, k.shop.branchId, bill.id],
    );
    const first = await get(`/customers/${id}/points`);
    expect([first.points, first.items.length, first.items[0].balance, first.items[49].balance]).toEqual([51, 50, 51, 2]);
    const rest = await get(`/customers/${id}/points?before=${first.next}`);
    expect([rest.items.length, rest.items[0].balance, rest.next]).toEqual([1, 1, null]);
  });
});

describe('using points', () => {
  beforeEach(async () => {
    await sold([[ring, 20]]); // 200 points
  });

  it('lowers the bill, earns on what is left and writes both', async () => {
    const bill = await sold([[bun, 3]], { points: 150 });
    expect(bill).toMatchObject({ total: '285.00', discount: '15.00' });
    expect(bill.loyalty).toEqual({ offer: null, used: 150, value: '15.00', earned: 2, balance: 52 });
    expect(await entries()).toEqual(['earn 200', 'use -150', 'earn 2']);
    expect(await points()).toBe(52);
  });

  it('needs loyalty.redeem and a phone number', async () => {
    const seller = await k.staff('seller', ['bill.create']);
    const redeemer = await k.staff('redeemer', ['bill.create', 'loyalty.redeem']);
    refused(await sell([[bun, 1]], { points: 100, c: seller }), 'FORBIDDEN');
    refused(await sell([[bun, 1]], { points: 100, who: null }), 'VALIDATION');
    expect((await sold([[bun, 1]], { points: 100, c: redeemer })).total).toBe('90.00');
    expect(await points()).toBe(100);
  });

  it('refuses fewer than the fewest and more than there are', async () => {
    refused(await sell([[bun, 1]], { points: 99 }), 'VALIDATION');
    expect(refused(await sell([[bun, 1]], { points: 201 }), 'NOT_ENOUGH_POINTS').details).toEqual({ points: 200 });
    refused(await sell([[bun, 1]], { points: 100, who: '9000000000' }), 'NOT_ENOUGH_POINTS');
    expect(await points()).toBe(200);
  });

  it('keeps the points that would take the bill below nothing', async () => {
    await set({ minPoints: 0 });
    const bill = await sold([[bun, 1]], { points: 200, pay: { cash: '80.00' }, seenTotal: '80.00' });
    expect(bill.loyalty).toMatchObject({ used: 200, value: '20.00' });
    await sold([[ring, 1]]); // 10 more
    await set({ pointsPerRupee: 1, minPoints: 0 });
    const free = await sold([[bun, 1]], { points: 10, worth: 1000n });
    expect(free).toMatchObject({ total: '90.00' });
    await sold([[ring, 11]]);
    const whole = await sold([[bun, 1]], { points: 110, worth: 11000n });
    expect(whole).toMatchObject({ total: '0.00', payments: [] });
    expect(whole.loyalty).toMatchObject({ used: 100, value: '100.00', earned: 0 });
    expect(await points()).toBe(10);
  });

  it('is refused with the new figures when the worth of a point changed, and when loyalty was switched off', async () => {
    await set({ pointsPerRupee: 20 });
    const error = refused(await sell([[bun, 1]], { points: 200 }), 'PRICE_CHANGED');
    expect(error.details).toMatchObject({
      total: '90.00',
      loyalty: { points: 200, offer: null, pointsPerRupee: 20, minPoints: 100, offerPercent: '10.00', offerCap: '200.00' },
    });
    await set({ pointsPerRupee: 10, loyaltyEnabled: false });
    const off = refused(await sell([[bun, 1]], { points: 100 }), 'PRICE_CHANGED');
    expect(off.details).not.toHaveProperty('loyalty');
    expect(off.details).toMatchObject({ total: '100.00' });
  });

  it('cannot be spent twice by two counters at once', async () => {
    const two = await Promise.all([sell([[bun, 3]], { points: 200 }), sell([[ring, 1]], { points: 200 })]);
    expect(two.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const lost = two.find((r) => r.statusCode === 409)!;
    refused(lost, 'NOT_ENOUGH_POINTS');
    expect((await q('select count(*)::int as n from points_entry where type = $1', ['use']))[0]!.n).toBe(1);
  });

  it("waits for the customer's row, and reads the points as they then are", async () => {
    const id = await idOf();
    const held = await holdTransaction([
      ['select 1 from customer where id = $1 for update', [id]],
      [
        `insert into points_entry (shop_id, customer_id, branch_id, bill_id, type, points, actor_name)
         select shop_id, $1, branch_id, id, 'use', -150, 'Owner' from bill limit 1`,
        [id],
      ],
    ]);
    const waiting = sell([[bun, 1]], { points: 100 });
    await untilBlocked(1);
    await held.commit();
    expect(refused(await waiting, 'NOT_ENOUGH_POINTS').details).toEqual({ points: 50 });
  });

  it('gives a repeated request the same bill and writes the points once', async () => {
    const key = randomUUID();
    const first = await sold([[bun, 1]], { points: 100, key });
    expect(await sold([[bun, 1]], { points: 100, key })).toEqual(first);
    expect(await entries()).toEqual(['earn 200', 'use -100']);
  });
});

describe('the birthday and anniversary offer', () => {
  it('is taken off on the day, is shown in the lookup without the dates, and is kept with the bill', async () => {
    await dates({ birthday: todayMd() });
    const seller = await k.staff('seller', ['bill.create']);
    const found = await lookup(PHONE, seller);
    expect(found!.loyalty).toEqual({ points: 0, offer: 'birthday' });
    expect(JSON.stringify(found)).not.toContain(todayMd());

    const bill = await sold([[ring, 1]], { offer: 'birthday', c: seller });
    expect(bill).toMatchObject({ total: '900.00', discount: '100.00' });
    expect(bill.lines[0].billDiscount).toBe('100.00');
    expect(bill.loyalty).toEqual({ offer: { kind: 'birthday', amount: '100.00' }, used: 0, value: '0.00', earned: 9, balance: 9 });
    expect((await lookup())!.loyalty).toEqual({ points: 9, offer: null });
    expect((await sold([[ring, 1]])).total).toBe('1000.00');
  });

  it('is capped, and off at 0 percent', async () => {
    await dates({ anniversary: todayMd() });
    await set({ offerPercent: '0' });
    expect((await lookup())!.loyalty.offer).toBeNull();
    await set({ offerPercent: '10' });
    expect((await sold([[ring, 3]], { offer: 'anniversary' })).loyalty.offer).toEqual({ kind: 'anniversary', amount: '200.00' });
  });

  it('is refused when not due, and when due and not shown', async () => {
    await dates({ birthday: notToday() });
    const none = refused(await sell([[ring, 1]], { offer: 'birthday' }), 'PRICE_CHANGED');
    expect(none.details).toMatchObject({ total: '1000.00', loyalty: { offer: null } });
    refused(await sell([[ring, 1]], { offer: 'birthday', who: '9000000000' }), 'PRICE_CHANGED');
    await dates({ birthday: todayMd() });
    const due = refused(await sell([[ring, 1]]), 'PRICE_CHANGED');
    expect(due.details).toMatchObject({ total: '900.00', loyalty: { offer: 'birthday', offerPercent: '10.00', offerCap: '200.00' } });
    refused(await sell([[ring, 1]], { offer: 'anniversary' }), 'PRICE_CHANGED');
  });

  it('counts a date from the day after it was typed or changed', async () => {
    const id = await k.customerRow();
    ok(await k.owner.patch(`/customers/${id}`, { version: 1, birthday: todayMd() }), 204);
    expect((await lookup())!.loyalty.offer).toBeNull();
    await q('update customer set birthday_set_on = $2 where id = $1', [id, daysAgo(1)]);
    expect((await lookup())!.loyalty.offer).toBe('birthday');
    // The same day again is no change; another day and back is.
    ok(await k.owner.patch(`/customers/${id}`, { version: 2, birthday: todayMd() }), 204);
    expect((await lookup())!.loyalty.offer).toBe('birthday');
    ok(await k.owner.patch(`/customers/${id}`, { version: 3, birthday: notToday() }), 204);
    ok(await k.owner.patch(`/customers/${id}`, { version: 4, birthday: todayMd() }), 204);
    expect((await lookup())!.loyalty.offer).toBeNull();
    // Made with the customer, it is typed today too.
    ok(await k.owner.post('/customers', { phone: '9000000000', name: 'New', birthday: todayMd() }), 201);
    expect((await lookup('9000000000'))!.loyalty.offer).toBeNull();
  });

  it('takes only a real day and month, and clears it with null', async () => {
    const id = await k.customerRow();
    for (const bad of ['02-30', '13-01', '1990-02-01', '2-1', '']) {
      refused(await k.owner.patch(`/customers/${id}`, { version: 1, birthday: bad }), 'VALIDATION');
    }
    ok(await k.owner.patch(`/customers/${id}`, { version: 1, birthday: '02-29', anniversary: '12-31' }), 204);
    expect((await get(`/customers/${id}`)).loyalty).toEqual({ points: 0, birthday: '02-29', anniversary: '12-31', offer: null });
    ok(await k.owner.patch(`/customers/${id}`, { version: 2, birthday: null }), 204);
    expect((await get(`/customers/${id}`)).loyalty).toEqual({ points: 0, birthday: null, anniversary: '12-31', offer: null });
  });

  it('is given once in 11 months, each of the two by itself', async () => {
    await dates({ birthday: todayMd(), anniversary: todayMd() });
    const first = await sold([[ring, 1]], { offer: 'birthday' });
    const second = await sold([[ring, 1]], { offer: 'anniversary' });
    expect(second.total).toBe('900.00');
    expect((await sold([[ring, 1]])).total).toBe('1000.00');
    await q('update bill set bill_date = $2 where id = $1', [first.id, daysAgo(300)]);
    expect((await lookup())!.loyalty.offer).toBeNull();
    await q('update bill set bill_date = $2 where id = $1', [first.id, daysAgo(340)]);
    expect((await lookup())!.loyalty.offer).toBe('birthday');
  });

  it('is free again when its bill is cancelled or wholly returned, not when part comes back', async () => {
    await dates({ birthday: todayMd() });
    await cancel((await sold([[ring, 1]], { offer: 'birthday' })).id);
    const bill = await sold([[ring, 2]], { offer: 'birthday' });
    await take(bill.id, [[1, '1']]);
    expect((await lookup())!.loyalty.offer).toBeNull();
    await take(bill.id, [[1, '1']]);
    expect((await lookup())!.loyalty.offer).toBe('birthday');
  });

  it('stays used when everything is swapped, and goes to the new bill when other goods are taken instead', async () => {
    await dates({ birthday: todayMd() });
    const bill = await sold([[ring, 1]], { offer: 'birthday' });
    expect((await get(`/bills/${bill.id}/return`)).loyalty).toMatchObject({ offer: null, offerIfAllBack: 'birthday' });
    const swapped = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }]);
    expect(swapped.bill).toMatchObject({ total: '900.00', loyalty: { offer: null } });
    expect((await lookup())!.loyalty.offer).toBeNull();
    // Once the swapped goods come back and none goes out again, nothing sold with the offer is left.
    expect((await get(`/bills/${swapped.bill.id}/return`)).loyalty).toMatchObject({ offer: null, offerIfAllBack: 'birthday', offerLines: [1] });

    await dates({ birthday: todayMd() }, '9000000000');
    const other = await sold([[ring, 1]], { offer: 'birthday', who: '9000000000' });
    const changed = await exchange(other.id, [[1, '1']], [{ item: bun, qty: '20' }], { offer: 'birthday' });
    expect(changed.bill).toMatchObject({ total: '1800.00', loyalty: { offer: { kind: 'birthday', amount: '200.00' } } });
  });

  it('costs nothing to swap on the birthday what was bought without the offer, which stays due', async () => {
    const bill = await sold([[ring, 1]]);
    await dates({ birthday: todayMd() });
    const got = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }]);
    expect(got.return).toMatchObject({ exchanged: '1000.00', given: '0.00', kept: '0.00' });
    expect(got.bill).toMatchObject({ total: '1000.00', loyalty: { offer: null } });
    expect(got.bill.payments.map((p: Body) => [p.method, p.amount])).toEqual([['exchange', '1000.00']]);
    expect((await lookup())!.loyalty.offer).toBe('birthday');
  });

  it('refuses an exchange that does not show the offer its new bill gets', async () => {
    await dates({ birthday: todayMd() });
    const bill = await sold([[ring, 1]], { offer: 'birthday' });
    const error = refused(await post(`/bills/${bill.id}/exchange`, await exchangeForm(k, bill.id, [[1, '1']], [{ item: bun, qty: '20' }])), 'PRICE_CHANGED');
    expect(error.details).toMatchObject({ total: '1800.00', loyalty: { offer: 'birthday' } });
  });

  it('is checked under the customer lock, so two counters give it once', async () => {
    await dates({ birthday: todayMd() });
    const two = await Promise.all([sell([[ring, 1]], { offer: 'birthday' }), sell([[bun, 2]], { offer: 'birthday' })]);
    expect(two.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect((await q('select count(*)::int as n from bill where offer_kind is not null'))[0]!.n).toBe(1);
  });
});

describe('returning and cancelling', () => {
  it('gives used points back with the goods and takes earned ones back, in parts and then all', async () => {
    await sold([[ring, 30]]); // 300 points
    const bill = await sold([[ring, 1], [bun, 3]], { points: 300 });
    expect(bill).toMatchObject({ total: '1270.00', loyalty: { used: 300, earned: 12, balance: 12 } });
    const state = await get(`/bills/${bill.id}/return`);
    expect(state.loyalty).toEqual({ points: 12, used: 300, earned: 12, earnPoints: 1, earnPer: '100.00', paid: '1270.00', carried: [null, null], offer: null, offerIfAllBack: null, offerLines: [] });

    const first = await take(bill.id, [[2, '2']]); // 195.38 of 1270 comes back
    expect(first.loyalty).toEqual({ back: 46, taken: 2, balance: 56 });
    const second = await take(bill.id, [[1, '1']]);
    expect(second.loyalty).toMatchObject({ back: 231, taken: 10 });
    const last = await take(bill.id, [[2, '1']]);
    expect(last.loyalty).toEqual({ back: 23, taken: 0, balance: 300 });
    expect(await points()).toBe(300);
    expect(await entries()).toEqual(['earn 300', 'use -300', 'earn 12', 'return 44', 'return 221', 'return 23']);
  });

  it('works for a bill paid wholly with points', async () => {
    await sold([[ring, 100]]); // 1000 points
    const bill = await sold([[bun, 1]], { points: 1000 });
    expect(bill).toMatchObject({ total: '0.00', loyalty: { used: 1000, value: '100.00', earned: 0, balance: 0 } });
    expect((await take(bill.id, [[1, '1']])).loyalty).toEqual({ back: 1000, taken: 0, balance: 1000 });
  });

  it('keeps to the rates of the bill after the settings change', async () => {
    const bill = await sold([[ring, 1], [bun, 1]]);
    await set({ earnPoints: 9, earnPer: '10', pointsPerRupee: 1 });
    expect((await take(bill.id, [[2, '1']])).loyalty).toEqual({ back: 0, taken: 1, balance: 10 });
    expect((await take(bill.id, [[1, '1']])).loyalty).toEqual({ back: 0, taken: 10, balance: 0 });
  });

  it('lets the balance fall below zero, shows it, and lets none be used', async () => {
    const bill = await sold([[ring, 20]]); // 200
    await sold([[bun, 1]], { points: 200 });
    expect((await take(bill.id, [[1, '20']])).loyalty).toEqual({ back: 0, taken: 200, balance: -200 });
    expect((await lookup())!.loyalty.points).toBe(-200);
    await set({ minPoints: 0 });
    expect(refused(await sell([[bun, 1]], { points: 1 }), 'NOT_ENOUGH_POINTS').details).toEqual({ points: -200 });
  });

  it('takes back what a cancelled bill earned and returns what it used', async () => {
    await sold([[ring, 20]]);
    const bill = await sold([[bun, 5]], { points: 150 });
    expect((await get(`/bills/${bill.id}/cancel`)).loyalty).toEqual({ back: 150, taken: 4 });
    await cancel(bill.id);
    expect(await entries()).toEqual(['earn 200', 'use -150', 'earn 4', 'cancel 146']);
    expect(await points()).toBe(200);
  });

  it('still corrects the points while loyalty is off, and says nothing of them', async () => {
    const first = await sold([[ring, 20]]);
    const second = await sold([[bun, 5]], { points: 150 });
    await set({ loyaltyEnabled: false });
    await cancel(second.id);
    expect(await take(first.id, [[1, '5']])).not.toHaveProperty('loyalty');
    expect((await q('select coalesce(sum(points), 0)::int as n from points_entry'))[0]!.n).toBe(150);
    await set({ loyaltyEnabled: true });
    expect(await points()).toBe(150);
  });

  it("corrects a deleted customer's bills without failing", async () => {
    const bill = await sold([[ring, 2]]);
    ok(await k.owner.del(`/customers/${await idOf()}`), 204);
    const back = await take(bill.id, [[1, '1']]);
    expect(back).not.toHaveProperty('loyalty');
  });
});

describe('exchanging', () => {
  const run = async () => (await q('select coalesce(sum(points), 0)::int as n from points_entry'))[0]!.n as number;

  it('leaves the points exactly as they were for an even swap, whatever changed since', async () => {
    await sold([[ring, 20]]); // 200
    await dates({ birthday: todayMd() });
    // Offer and points together, rounded: 2 x 75 + 1 x 1000 less 115 and 15.
    const cup = await k.item('Cup', { price: '150', stock: '50' });
    const bill = await sold([[cup, 2], [bun, 1]], { offer: 'birthday', points: 150 });
    const before = await run();
    expect(before).toBe(200 - 150 + bill.loyalty.earned);
    await set({ earnPoints: 7, earnPer: '10', pointsPerRupee: 3, offerPercent: '50' });

    // One of two, then the other two units, then the new bill's own goods again.
    const one = await exchange(bill.id, [[1, '1']], [{ item: cup, swapOf: 1 }]);
    expect(await run()).toBe(before);
    expect(one.return.loyalty.balance + one.bill.loyalty.earned - one.bill.loyalty.used).toBe(before);
    expect(one.bill.loyalty.balance).toBe(before);
    const rest = await exchange(bill.id, [[1, '1'], [2, '1']], [{ item: cup, swapOf: 1 }, { item: bun, swapOf: 2 }]);
    expect(await run()).toBe(before);
    await exchange(one.bill.id, [[1, '1']], [{ item: cup, swapOf: 1 }]);
    await exchange(rest.bill.id, [[1, '1']], [{ item: cup, swapOf: 1 }]);
    expect(await run()).toBe(before);
  });

  it('corrects all of it when the swapped goods come back in the end', async () => {
    await sold([[ring, 20]]);
    const cup = await k.item('Cup', { price: '150', stock: '50' });
    const bill = await sold([[cup, 2]], { points: 150 });
    const swapped = await exchange(bill.id, [[1, '2']], [{ item: cup, qty: '2', swapOf: 1 }]);
    expect(swapped.bill.loyalty).toMatchObject({ used: 150, earned: 2 });
    const back = await take(swapped.bill.id, [[1, '2']]);
    expect(back.loyalty).toEqual({ back: 150, taken: 2, balance: 200 });
  });

  it('cancels a swapped bill back to where the customer was before the purchase', async () => {
    await sold([[ring, 20]]);
    const bill = await sold([[bun, 3]], { points: 150 });
    const swapped = await exchange(bill.id, [[1, '3']], [{ item: bun, qty: '3', swapOf: 1 }]);
    await cancel(swapped.bill.id);
    expect(await run()).toBe(200);
  });

  it("earns on the new goods, takes back from the old, and lets the returned goods' points be used again", async () => {
    await sold([[ring, 20]]);
    const bill = await sold([[ring, 1]], { points: 200 }); // 980, 9 points
    const made = await exchange(bill.id, [[1, '1']], [{ item: ring, price: '1000' }, { item: bun, qty: '2' }], { points: 200 });
    expect(made.return.loyalty).toEqual({ back: 200, taken: 9, balance: 200 });
    expect(made.bill).toMatchObject({ total: '1180.00', loyalty: { used: 200, earned: 11, balance: 11 } });
    expect(await run()).toBe(11);
  });

  it('gives a walk-in who now gives a number points on the new goods only', async () => {
    const bill = await sold([[bun, 3]], { who: null });
    const made = await exchange(bill.id, [[1, '3']], [{ item: bun, qty: '3', swapOf: 1 }, { item: ring }], { customer: k.person() });
    expect(made.bill.loyalty).toMatchObject({ used: 0, earned: 10, balance: 10 });
    expect(made.return).not.toHaveProperty('loyalty');
  });
});

// The findings of the review of this part, with its numbers.
describe('a balance below zero', () => {
  it('stops nothing but the use of points', async () => {
    const big = await sold([[ring, 10]]); // +100
    await sold([[ring, 1]], { points: 100 }); // -100, +9
    await take(big.id, [[1, '10']]); // -100
    expect(await points()).toBe(-91);
    const plain = await sold([[bun, 1]]);
    expect(await points()).toBe(-90);
    await exchange(plain.id, [[1, '1']], [{ item: bun, swapOf: 1 }]);
    await exchange((await sold([[bun, 1]])).id, [[1, '1']], [{ item: ring }]);
    expect(await points()).toBe(-80);
    refused(await sell([[bun, 1]], { points: 100 }), 'NOT_ENOUGH_POINTS');
  });
});

describe('points carried by swapped goods are kept apart from the new bill\'s own', () => {
  const swapAndAdd = async (billId: string, qty: string, added: Item) =>
    exchange(billId, [[1, qty]], [{ item: ring, qty, swapOf: 1 }, { item: added }]);

  it('gives no points back for added goods that used none', async () => {
    await sold([[ring, 10]]); // 100
    const bill = await sold([[ring, 1]], { points: 100 }); // 990: 9
    const made = await swapAndAdd(bill.id, '1', ring);
    expect(await points()).toBe(19);
    const back = await take(made.bill.id, [[2, '1']]);
    expect(back).toMatchObject({ given: '1000.00', loyalty: { back: 0, taken: 10, balance: 9 } });
    // The swapped one then gives all of its own back.
    expect((await take(made.bill.id, [[1, '1']])).loyalty).toEqual({ back: 100, taken: 9, balance: 100 });
  });

  it('takes the right number back when the rate fell after the sale', async () => {
    const bill = await sold([[ring, 10]]); // 100
    await set({ earnPer: '1000' });
    const made = await exchange(bill.id, [[1, '10']], [{ item: ring, qty: '10', swapOf: 1 }, { item: bun }]);
    expect(await points()).toBe(100);
    expect((await take(made.bill.id, [[2, '1']])).loyalty).toEqual({ back: 0, taken: 0, balance: 100 });
    expect((await take(made.bill.id, [[1, '5']])).loyalty).toEqual({ back: 0, taken: 50, balance: 50 });
  });

  it('keeps none from nothing when the rate rose after the sale', async () => {
    await set({ earnPer: '1000' });
    const bill = await sold([[ring, 10]]); // 10
    await set({ earnPer: '100' });
    const made = await exchange(bill.id, [[1, '10']], [{ item: ring, qty: '10', swapOf: 1 }, { item: ring, qty: '10' }]);
    expect(await points()).toBe(110);
    // Part of the added goods first: 6,000 of their 10,000 is left.
    expect((await take(made.bill.id, [[2, '4']])).loyalty).toEqual({ back: 0, taken: 40, balance: 70 });
    expect((await take(made.bill.id, [[2, '6']])).loyalty).toEqual({ back: 0, taken: 60, balance: 10 });
  });

  it('carries the line\'s share on through a chain, back exactly in parts', async () => {
    await sold([[ring, 20]]); // 200
    const cup = await k.item('Cup', { price: '150', stock: '50' });
    const bill = await sold([[cup, 3], [bun, 2]], { points: 200 }); // 630: 6
    const one = await exchange(bill.id, [[1, '3'], [2, '1']], [{ item: cup, qty: '2', swapOf: 1 }, { item: cup, swapOf: 1 }, { item: bun, swapOf: 2 }]);
    await set({ earnPer: '10' });
    const two = await exchange(one.bill.id, [[1, '2']], [{ item: cup, qty: '2', swapOf: 1 }]);
    expect(await points()).toBe(6);
    for (const [id, line] of [[two.bill.id, 1], [two.bill.id, 1], [one.bill.id, 2], [one.bill.id, 3]] as const) {
      await take(id, [[line, '1']]);
    }
    await take(bill.id, [[2, '1']]);
    expect(await points()).toBe(200);
  });

  it('takes nothing for swapped goods that were written off when only added goods come back', async () => {
    await sold([[ring, 20]]);
    const bill = await sold([[ring, 1]], { points: 200, pay: { udhaar: '980.00' } }); // 9
    ok(await k.account(await idOf(), 'write-offs', { amount: '980', reason: 'x' }), 200);
    const made = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }, { item: bun }]);
    const before = await points();
    expect((await take(made.bill.id, [[2, '1']])).loyalty).toEqual({ back: 0, taken: 1, balance: before - 1 });
  });
});

describe('the offer follows the goods it was given on', () => {
  const offer = async () => (await lookup())!.loyalty.offer as string | null;
  const birthdayBill = async () => {
    await dates({ birthday: todayMd() });
    return sold([[ring, 1]], { offer: 'birthday' }); // 900
  };

  it('is free once the swapped goods themselves came back', async () => {
    const bill = await birthdayBill();
    const made = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }]);
    expect(await offer()).toBeNull();
    await take(made.bill.id, [[1, '1']]);
    expect(await offer()).toBe('birthday');
  });

  it('is free when the bill that swapped the goods is cancelled', async () => {
    const bill = await birthdayBill();
    const made = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }]);
    await cancel(made.bill.id);
    expect(await offer()).toBe('birthday');
  });

  it('is held along a chain, whatever else the exchanged bills hold', async () => {
    const bill = await birthdayBill();
    const one = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }, { item: bun }]);
    // The new goods of the first exchange are swapped on: they never had the offer.
    const two = await exchange(one.bill.id, [[2, '1']], [{ item: bun, swapOf: 2 }]);
    const three = await exchange(one.bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }]);
    expect(await offer()).toBeNull();
    const state = await get(`/bills/${three.bill.id}/return`);
    expect(state.loyalty).toMatchObject({ offer: null, offerIfAllBack: 'birthday', offerLines: [1] });
    await take(three.bill.id, [[1, '1']]);
    expect(await offer()).toBe('birthday');
    expect((await get(`/bills/${two.bill.id}/return`)).loyalty.offerLines).toEqual([]);
  });

  it('goes to other goods taken for the swapped ones', async () => {
    const bill = await birthdayBill();
    const one = await exchange(bill.id, [[1, '1']], [{ item: ring, swapOf: 1 }]);
    const two = await exchange(one.bill.id, [[1, '1']], [{ item: ring, price: '1000' }], { offer: 'birthday' });
    expect(two.bill.loyalty.offer).toEqual({ kind: 'birthday', amount: '100.00' });
  });
});

describe('points that cannot be kept', () => {
  it('are refused plainly, and the rate has a floor', async () => {
    refused(await k.owner.patch('/shop/settings', { earnPer: '0.99' }), 'VALIDATION');
    await set({ earnPer: '1', earnPoints: 1000 });
    const dear = await k.item('Yacht', { price: '10000000', stock: '5' });
    const r = refused(await sell([[dear, 1]]), 'VALIDATION');
    expect(r.message).toContain('points');
  });
});

describe('deleting a customer', () => {
  it('removes the dates, says in the log how many points are lost, and is not stopped by them', async () => {
    const id = await dates({ birthday: '01-01', anniversary: '02-02' });
    await sold([[ring, 2]]);
    ok(await k.owner.del(`/customers/${id}`), 204);
    const [row] = await q('select birthday, birthday_set_on, anniversary, anniversary_set_on, archived_at from customer where id = $1', [id]);
    expect(row).toMatchObject({ birthday: null, birthday_set_on: null, anniversary: null, anniversary_set_on: null });
    expect(row!.archived_at).not.toBeNull();
    const [log] = await q("select notes from activity_log where type = 'customer'");
    expect(log!.notes).toBe(`Deleted customer ${id}. 20 points were lost.`);
    refused(await k.owner.get(`/customers/${id}/points`), 'NOT_FOUND');
  });

  it('is not stopped by points below zero, and says nothing of them with loyalty off', async () => {
    const bill = await sold([[ring, 20]]);
    await sold([[bun, 1]], { points: 200 });
    await take(bill.id, [[1, '20']]);
    await set({ loyaltyEnabled: false });
    const id = await idOf();
    ok(await k.owner.del(`/customers/${id}`), 204);
    const [log] = await q("select notes from activity_log where type = 'customer'");
    expect(log!.notes).toBe(`Deleted customer ${id}.`);
  });
});

describe('customers by occasion', () => {
  const names = async (occasion: string) =>
    ok(await k.owner.post('/customers/search', { occasion, sort: 'name', offset: 0 })).items.map((c: Body) => c.name);

  it('finds birthdays and anniversaries of today or of the next seven days', async () => {
    const md = (plus: number) => new Date(Date.parse(today()) + plus * 86_400_000).toISOString().slice(5, 10);
    let n = 0;
    for (const [name, field, plus] of [['A', 'birthday', 0], ['B', 'anniversary', 6], ['C', 'birthday', 7], ['D', 'birthday', -1]] as const) {
      ok(await k.owner.post('/customers', { phone: `900000000${n++}`, name, [field]: md(plus) }), 201);
    }
    await k.customerRow('9000000009', 'None');
    expect(await names('today')).toEqual(['A']);
    expect(await names('week')).toEqual(['A', 'B']);
  });
});

describe('the offer in the customer search', () => {
  const rows = async () => (ok(await k.owner.post('/customers/search', { sort: 'name', offset: 0 })).items as Body[]);
  const offers = async () => Object.fromEntries((await rows()).map((r) => [r.phone, r.loyalty.offer]));
  const NEXT = '9876500001';
  const LAST = '9876500002';

  it("says who would get it today, by the bill's rule", async () => {
    await sold([[bun, 1]]);
    await sold([[bun, 1]], { who: NEXT });
    await sold([[bun, 1]], { who: LAST });
    await dates({ birthday: todayMd() });
    await dates({ birthday: todayMd() }, NEXT);
    // Typed today: it counts from tomorrow.
    ok(await k.owner.patch(`/customers/${await idOf(LAST)}`, { version: 1, birthday: todayMd() }), 204);
    expect(await offers()).toEqual({ [PHONE]: 'birthday', [NEXT]: 'birthday', [LAST]: null });
    // Taken: not promised again. Another customer's bill takes nothing from them.
    await sold([[ring, 1]], { offer: 'birthday' });
    expect(await offers()).toEqual({ [PHONE]: null, [NEXT]: 'birthday', [LAST]: null });
    await set({ offerPercent: '0' });
    expect(await offers()).toEqual({ [PHONE]: null, [NEXT]: null, [LAST]: null });
  });

  it('asks the database no more for many rows than for one', async () => {
    const count = async () => {
      const spy = vi.spyOn(pg.Client.prototype, 'query');
      await rows();
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return n;
    };
    await sold([[bun, 1]]);
    await dates({ birthday: todayMd() });
    const one = await count();
    for (const who of [NEXT, LAST]) {
      await sold([[bun, 1]], { who });
      await dates({ birthday: todayMd() }, who);
    }
    expect(one).toBeGreaterThan(0);
    expect(await count()).toBe(one);
  });
});

describe('a shop with loyalty off', () => {
  // No answer may carry the word, the offer or a date.
  const quiet = (what: string, answer: unknown) => {
    const text = JSON.stringify(answer).toLowerCase();
    for (const word of ['loyalty', 'points', 'birthday', 'anniversary', 'offer', 'earn']) {
      expect(text.includes(word), `${what}: ${word} in ${text.slice(0, 400)}`).toBe(false);
    }
  };

  it('shows nothing of it in any answer, also for bills made while it was on', async () => {
    const seller = await k.staff('seller', ['bill.create', 'customers.view']);
    const id = await dates({ birthday: todayMd() });
    const bill = await sold([[ring, 2], [bun, 1]], { offer: 'birthday' });
    const used = await sold([[ring, 20]]);
    const spent = await sold([[bun, 2]], { points: 100 });
    const part = await take(bill.id, [[2, '1']]);
    await set({ loyaltyEnabled: false });

    const settings = await get('/shop/settings', seller);
    expect(settings.loyaltyEnabled).toBe(false);
    delete settings.loyaltyEnabled;
    quiet('settings', settings);
    quiet('lookup', await lookup(PHONE, seller));
    quiet('search', ok(await k.owner.post('/customers/search', { sort: 'name', offset: 0 })));
    quiet('customer', await get(`/customers/${id}`));
    for (const b of [bill, used, spent]) quiet('bill', await get(`/bills/${b.id}`));
    quiet('bills', ok(await post('/bills/search', {})));
    quiet('return state', await get(`/bills/${bill.id}/return`));
    quiet('return', await get(`/returns/${part.id}`));
    quiet('cancel preview', await get(`/bills/${spent.id}/cancel`));
    quiet('cancel', await cancel(spent.id));
    quiet('new bill', await sold([[bun, 1]]));
    quiet('new return', await take(used.id, [[1, '1']]));
    quiet('exchange', await exchange(used.id, [[1, '1']], [{ item: ring, swapOf: 1 }]));
    quiet('owing', await get('/customers/owing?sort=amount&offset=0'));
    quiet('entries', await get(`/customers/${id}/entries`));
    quiet('by number', await get(`/bills/by-number?number=${bill.number}`));
    quiet('returns', ok(await post('/returns/search', {})));
    quiet('day', await get(`/bills/summary?date=${bill.date}`));
    refused(await k.owner.get(`/customers/${id}/points`), 'NOT_FOUND');
    refused(await k.owner.post('/customers/search', { occasion: 'today', sort: 'name', offset: 0 }), 'VALIDATION');
    for (const [what, r] of [['offer sent', await sell([[bun, 1]], { offer: 'birthday' })], ['points sent', await sell([[bun, 1]], { points: 100 })]] as const) {
      quiet(what, refused(r, 'PRICE_CHANGED').details);
    }
  });

  it('earns nothing, and keeps the points for when it is on again', async () => {
    await sold([[ring, 2]]);
    await set({ loyaltyEnabled: false });
    await sold([[ring, 5]]);
    await set({ loyaltyEnabled: true });
    expect(await points()).toBe(20);
  });
});

describe("a customer's spend", () => {
  it('counts nothing for a bill that came back wholly, what was let go included', async () => {
    const bill = await sold([[bun, 2]], { letGo: '5.00' });
    await take(bill.id, [[1, '2']]);
    expect((await get(`/customers/${await idOf()}`)).spend).toBe('0.00');
  });

  it('stays the same through even swaps of a bill with money let go', async () => {
    let bill = await sold([[bun, 1]], { letGo: '10.00' });
    for (let n = 0; n < 3; n++) bill = (await exchange(bill.id, [[1, '1']], [{ item: bun, swapOf: 1 }])).bill;
    expect((await get(`/customers/${await idOf()}`)).spend).toBe('100.00');
  });
});

it('two counters can swap goods of the same offer at once, one on the bill and one on its exchange', async () => {
  for (let i = 0; i < 8; i++) {
    const phone = String(9100000000 + i);
    const id = await k.customerRow(phone, 'A');
    await q('update customer set birthday = $2, birthday_set_on = $3 where id = $1', [id, todayMd(), daysAgo(30)]);
    const bill = await sold([[ring, 2]], { who: phone, offer: 'birthday' });
    const swap = [{ item: ring, swapOf: 1 }];
    const next = (await exchange(bill.id, [[1, '1']], swap)).bill;
    const [a, b] = [await exchangeForm(k, next.id, [[1, '1']], swap), await exchangeForm(k, bill.id, [[1, '1']], swap)];
    const first = post(`/bills/${next.id}/exchange`, a);
    await new Promise((done) => setTimeout(done, i * 3));
    for (const r of await Promise.all([first, post(`/bills/${bill.id}/exchange`, b)])) ok(r, 201);
  }
}, 30_000);
