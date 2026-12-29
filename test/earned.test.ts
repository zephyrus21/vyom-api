// What the shop really earned, for records made through the routes. Today is pinned to December 2026; rows whose day the
// database sets itself (stock movements, explained cash) are dated by hand.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { reallyEarned } from '../src/profit.ts';
import { ALL_PERMISSIONS } from '../src/shared/permissions.ts';
import { addEarned, type Earned } from '../src/shared/profit.ts';
import { billShop, ok, q, type Body, type Item, type Kit } from './bill-kit.ts';
import { exchangeForm, type Back } from './exchange-kit.ts';

const DEC = '2026-12';
let app: App;
let k: Kit;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T06:00:00Z'));
  app = await buildApp();
});
beforeEach(async () => {
  k = await billShop(app);
});
afterAll(async () => {
  vi.useRealTimers();
  await app?.close();
  await closeDb();
});

const key = () => randomUUID();
const post = async (url: string, body: Body, status = 201) => ok(await k.owner.post(url, { requestKey: key(), ...body }, k.at()), status);
const rows = (from = DEC, to = from, branches = [k.shop.branchId]) =>
  withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, branches, { from, to }));
const month = async (m = DEC) => (await rows(m)).get(`${m}|${k.shop.branchId}`)!;
/** Stock movements and explained cash get the database's own day: move those written so far to `day`. */
async function dated(day = '2026-12-15') {
  await q(`update stock_movement set created_at = $1 where created_at::date <> $1::date and created_at > '2026-01-01'`, [`${day}T06:00:00Z`]);
  await q(`update cash_line set created_at = $1 where kind = 'already_counted'`, [`${day}T06:00:00Z`]);
}

const stockIn = (i: Item, qty: string) => post('/stock/in', { variantId: i.variant, qty, inPieces: false, expiryDate: null, source: '', notes: '' }, 200);
const reason = async () => (await q('select id from stock_reason where shop_id = $1 limit 1', [k.shop.shopId]))[0]!.id as string;
/** A product costing `cost`, with `qty` in stock at that price. No cost: unpriced. */
async function goods(name: string, price: string, cost: string | null, qty = '10', o: Body = {}) {
  const i = await k.item(name, { price, stock: null, hsn: '1234', variant: cost === null ? {} : { costPrice: cost }, ...o });
  await stockIn(i, qty);
  return i;
}
async function giveBack(billId: string, back: Back[]) {
  const form = await exchangeForm(k, billId, back, []);
  const s = ok(await k.owner.get(`/bills/${billId}/return`, k.at()));
  const give = (Number(form.seen.value) - Number(form.seen.lowered)).toFixed(2);
  const body = { lines: form.back.lines, reason: '', outsideRules: false, give: s.account !== null || Number(give) > 0 ? 'money' : null, method: 'cash', seen: { value: form.seen.value, lowered: form.seen.lowered, give, returns: form.seen.returns } };
  return post(`/bills/${billId}/returns`, body);
}
const category = async (name: string) => (await q('select id from expense_category where shop_id = $1 order by name limit 1 offset $2', [k.shop.shopId, name === 'Rent' ? 0 : 1]))[0]!.id as string;
const cash = (amount: string, date = '2026-12-28') => ({ date, parts: [{ way: 'cash', accountId: null, amount }] });
async function expense(amount: string, o: Body = {}) {
  return post('/expenses', { categoryId: await category('Rent'), costDate: '2026-12-01', amount, gst: null, payee: '', payeeBillNo: '', note: '', months: null, pay: cash(amount), ...o });
}
const count = async (counted: string) => post('/cashbook/counts', { counted, note: '', openedAt: new Date().toISOString() });
const drawer = async () => ((await q('select coalesce(sum(amount), 0)::numeric(12,2)::text as n from cash_line where account_id is null'))[0]!.n as string);
const supplierId = async () => (await post('/suppliers', { name: `S ${key().slice(0, 6)}`, contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: null, note: '' })).id as string;
const purchase = async (i: Item, o: Body = {}, line: Body = {}) =>
  post('/purchases', { kind: 'purchase', supplierId: await supplierId(), billNo: '', billState: 'none', billDate: '2026-12-05', pricesWithGst: false, typedAnyway: true, lines: [{ variantId: i.variant, qty: '1', inPieces: false, price: '1000', ...line }], note: '', ...o });
async function staff(rate: Body = {}, firstDay = '2026-12-01') {
  const id = (await post('/people', { name: 'Ravi', branchId: k.shop.branchId, firstDay, rate: { kind: 'monthly', amount: '12000', daysOff: '0', holidaysPaid: true, ...rate } })).id as string;
  return id;
}
async function payslip(id: string, o: Body = {}) {
  const next = ok(await k.owner.get(`/pay/people/${id}/next${o.to ? `?to=${o.to}` : ''}`));
  return post(`/pay/people/${id}/payslips`, { seen: next.seen, lines: [], takeBack: '0', early: true, ...o });
}
const paise = (rupees: number) => BigInt(Math.round(rupees * 100));
const losses = (o: Partial<Earned['losses']> = {}): Earned['losses'] => ({ stock: 0n, letGo: 0n, cash: 0n, suppliers: 0n, advances: 0n, ...o });

/** The design's example. */
async function example(gst: boolean) {
  if (gst) await q("update branch set gstin = '27AAAAA0000A1Z5', gst_state_code = '27'");
  const big = await goods('Big', '95300', '62000', '2');
  const small = await goods('Small', '500', '300', '2');
  const unknown = await goods('Unknown', '4200', null);
  const vase = await goods('Vase', '2000', '1500');
  const kind = gst ? { kind: 'gst', customer: { ...k.person(), address: 'Pune' } } : {};
  const bill = await k.make([k.line(big), k.line(small), k.line(unknown)], { ...kind, pay: { cash: '99920' }, letGo: { note: '' }, seenTotal: '100000.00' });
  await giveBack(bill.id, [[2, '1']]);
  await count(await drawer()); // the first: nothing to explain
  await count((Number(await drawer()) - 20).toFixed(2));
  await post('/stock/out', { variantId: vase.variant, qty: '1', inPieces: false, reasonId: await reason(), isLoss: true, notes: '' }, 200);
  // In a GST branch the tax typed is claimed back, so it is no cost.
  await expense(gst ? '10620' : '9000', { gst: gst ? '1620' : null });
  await expense(gst ? '70800' : '60000', { gst: gst ? '10800' : null, months: 12, categoryId: await category('Insurance') });
  await purchase(vase, { charges: '500' }, { gstRate: '18' });
  await payslip(await staff());
  await dated();
  return month();
}

describe('the example of the design', () => {
  for (const gst of [false, true]) {
    it(`comes to 5,200 ${gst ? 'as a GST branch with claimed GST' : 'without GST'}`, async () => {
      const e = await example(gst);
      expect(e.goods).toMatchObject({ sales: paise(99500), knownSales: paise(95300), cost: paise(62000), unknownSales: paise(4200) });
      expect(e.losses).toEqual(losses({ stock: paise(1500), letGo: paise(80), cash: paise(20) }));
      expect(e.expenses.map((x) => x.amount).sort()).toEqual([paise(5000), paise(9000)]);
      expect([e.charges, e.staff, e.otherIncome, e.notCounted]).toEqual([paise(500), paise(12000), 0n, 0n]);
      expect(e.earned).toBe(paise(5200));
      expect(e.open).toEqual({ monthOver: false, unpaidPeople: 0, waitingExpenses: 0, lossesWithoutCost: 0, usedWithoutCost: 0 });
    });
  }
});

describe('expenses', () => {
  it('spreads over the months it covers, and has an entry for every month and branch asked for', async () => {
    const other = await k.secondBranch();
    await expense('60000', { months: 12 });
    const year = await rows('2026-12', '2027-12', [k.shop.branchId, other]);
    expect(year.size).toBe(26);
    for (let n = 0; n < 13; n++) {
      const m = n === 0 ? '2026-12' : `2027-${String(n).padStart(2, '0')}`;
      expect(year.get(`${m}|${k.shop.branchId}`)!.earned).toBe(n < 12 ? -paise(5000) : 0n);
      expect(year.get(`${m}|${other}`)!.earned).toBe(0n);
    }
    expect((await month('2027-11')).earned).toBe(-paise(5000));
    expect(addEarned([...year.values()]).earned).toBe(-paise(60000));
    await expect(rows('2026-01', '2027-02')).rejects.toThrow(RangeError);
  });

  it('counts in the month it belongs to once paid; waiting, refused and cancelled do not', async () => {
    const rent = await expense('100', { costDate: '2026-11-10', pay: null });
    expect((await month('2026-11')).open.waitingExpenses).toBe(1);
    await post(`/expenses/${rent.id}/pay`, { version: 1, pay: cash('100') }, 200);
    expect((await month('2026-11')).earned).toBe(-paise(100));
    expect((await month()).earned).toBe(0n);
    const no = await expense('200', { pay: null });
    await post(`/expenses/${no.id}/refuse`, { version: 1, reason: 'no' }, 200);
    const gone = await expense('300');
    await post(`/expenses/${gone.id}/cancel`, { version: 1, reason: 'no' }, 200);
    await expense('400', { pay: null, months: 3 });
    const e = await month();
    expect([e.earned, e.open.waitingExpenses, e.expenses]).toEqual([0n, 1, []]);
  });
});

describe('money and goods', () => {
  it('a missing 20 explained later as already counted is no loss', async () => {
    await count('500');
    await count('480');
    await dated();
    expect((await month()).losses.cash).toBe(paise(20));
    await expense('20', { pay: { ...cash('20', '2026-11-30'), cash: 'before' }, costDate: '2026-11-30' });
    await dated();
    // Explained in the month the difference was found, whatever day the money moved.
    expect([(await month()).losses.cash, (await month()).earned, (await month('2026-11')).earned]).toEqual([0n, 0n, -paise(20)]);
  });

  it('goods returned unsellable cost the shop their price once', async () => {
    const i = await goods('Lamp', '150', '100');
    const bill = await k.make([k.line(i)]);
    await giveBack(bill.id, [[1, '1', false]]);
    await dated();
    const e = await month();
    expect([e.goods.cost, e.losses.stock, e.earned]).toEqual([0n, paise(100), -paise(100)]);
  });

  it('still works when the purchase of goods a customer brought back is cancelled, or its line removed', async () => {
    for (const how of ['cancel', 'remove', 'no cost saved']) {
      const i = await k.item(`Tile ${how}`, { price: '150', stock: null, hsn: '1234' });
      const extra = await k.item(`Other ${how}`, { price: '10', stock: null });
      const line = { qty: '1', inPieces: false, price: '100', gstRate: '0' };
      const p = await purchase(i, { lines: [{ ...line, variantId: i.variant }, { ...line, variantId: extra.variant }] });
      const bill = await k.make([k.line(i)]);
      await q("update bill set bill_date = '2026-11-20' where id = $1", [bill.id]);
      if (how === 'no cost saved') await q('update bill_line set cost = null where bill_id = $1', [bill.id]);
      await giveBack(bill.id, [[1, '1']]);
      if (how === 'remove') {
        const [other] = await q('select line_no from purchase_line where purchase_id = $1 and variant_id = $2', [p.id, extra.variant]);
        ok(await k.owner.put(`/purchases/${p.id}`, { requestKey: key(), kind: 'purchase', version: 1, supplierId: p.supplierId, billNo: '', billState: 'none', billDate: '2026-12-05', pricesWithGst: false, typedAnyway: true, charges: '0', typedTotal: null, note: '', lines: [{ ...line, lineNo: other!.line_no, variantId: extra.variant }] }, k.at()));
      } else await post(`/purchases/${p.id}/cancel`, { version: 1, reason: 'wrong' }, 200);
    }
    // The purchase is gone, so the goods count at the cost saved on the bill, the price paid then; without one, as not known.
    const [nov, dec] = [await month('2026-11'), await month()];
    expect(nov.goods).toMatchObject({ knownSales: paise(300), cost: paise(200), unknownSales: paise(150), notFinal: 0n });
    expect(dec.goods).toMatchObject({ knownSales: -paise(300), cost: -paise(200), unknownSales: -paise(150), notFinal: 0n });
    expect(nov.earned + dec.earned).toBe(0n);
  });

  it("owner's money and loans change nothing; other money in is income, less its undo", async () => {
    for (const kind of ['owner_in', 'loan_in', 'owner_out', 'loan_out']) await post('/cashbook/money', { kind, amount: '50', accountId: null, date: '2026-12-28', note: '' });
    const other = await post('/cashbook/money', { kind: 'other_in', amount: '70', accountId: null, date: '2026-12-28', note: 'scrap' });
    await post('/cashbook/money', { kind: 'other_in', amount: '30', accountId: null, date: '2026-12-20', note: 'scrap' });
    expect((await month()).earned).toBe(paise(100));
    await post(`/cashbook/lines/${other.lines[0].id}/undo`, { reason: 'wrong' });
    const e = await month();
    expect([e.otherIncome, e.earned]).toEqual([paise(30), paise(30)]);
  });

  it('gives back what a bill had let go when its goods return, and takes a write-off less its reversal', async () => {
    const i = await goods('Pot', '100', '60');
    const bill = await k.make([k.line(i)], { pay: { cash: '90' }, letGo: { note: '' } });
    expect((await month()).losses.letGo).toBe(paise(10));
    await giveBack(bill.id, [[1, '1']]);
    expect([(await month()).losses.letGo, (await month()).earned]).toEqual([0n, 0n]);

    const id = await k.customerRow();
    ok(await k.account(id, 'opening', { amount: '300', date: '2026-12-01' }));
    ok(await k.account(id, 'write-offs', { amount: '300', reason: 'gone' }));
    expect((await month()).losses.letGo).toBe(paise(300));
    const [w] = await q("select id from customer_entry where type = 'write_off'");
    ok(await k.account(id, `entries/${w!.id}/reverse`, { reason: 'found' }));
    expect((await month()).losses.letGo).toBe(0n);
  });

  it('counts what a supplier did not give back, without the GST a GST branch claims', async () => {
    const i = await k.item('Tile', { price: '150', stock: null });
    for (const gst of [false, true]) {
      if (gst) await q("update branch set gstin = '27AAAAA0000A1Z5', gst_state_code = '27'");
      const p = await purchase(i, {}, { qty: '2', price: '100', gstRate: '18' });
      await post(`/purchases/${p.id}/returns`, { lines: [{ lineNo: 1, qty: '1', inPieces: false }], settle: 'less', valueOff: '11.80', reason: 'bad', note: '' });
    }
    expect((await month()).losses.suppliers).toBe(paise(11.8) + paise(10));
  });

  it('counts stock that waits for nothing and loss without a value apart', async () => {
    const i = await goods('Nail', '5', '3');
    await post('/stock/out', { variantId: i.variant, qty: '2', inPieces: false, reasonId: await reason(), isLoss: false, notes: '' }, 200);
    await post('/stock/out', { variantId: i.variant, qty: '1', inPieces: false, reasonId: await reason(), isLoss: true, notes: '' }, 200);
    await q('update delivery set value = null');
    await q('update stock_movement set loss_saved = true, loss_value = null where is_loss');
    await dated();
    const e = await month();
    expect([e.notCounted, e.losses.stock, e.open.lossesWithoutCost]).toEqual([0n, 0n, 1]);
    await q('update delivery set value = 30');
    expect((await month()).notCounted).toBe(paise(6));
  });
});

describe('staff', () => {
  it('counts confirmed pay, a correction, and takes back a payslip undone', async () => {
    const id = await staff({}, '2026-11-01');
    expect((await month('2026-11')).open).toMatchObject({ unpaidPeople: 1, monthOver: true });
    expect((await month()).open.unpaidPeople).toBe(1);
    const slip = await payslip(id);
    expect((await month('2026-11')).staff).toBe(paise(12000));
    expect((await month('2026-11')).open.unpaidPeople).toBe(0);
    expect((await month()).open.unpaidPeople).toBe(1);
    await post(`/pay/payslips/${slip.id}/undo`, { reason: 'wrong' }, 200);
    expect((await month('2026-11')).staff).toBe(0n);
    await payslip(id);
    // Marked off afterwards: a day of November was paid too much. Turned into an advance in December, it is no cost.
    await q("insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) values ($1, $2, '2026-11-03', $3, 'off', 'x')", [k.shop.shopId, id, k.shop.branchId]);
    const [open] = ok(await k.owner.get(`/pay/people/${id}/next`)).corrections;
    expect(open.amount).toBe('-400.00');
    const made = await post(`/pay/payslips/${open.payslipId}/difference`, { as: 'advance', amount: '-400', reason: '' });
    expect([(await month('2026-11')).staff, (await month()).staff]).toEqual([paise(12000), -paise(400)]);
    await post(`/pay/people/${id}/let-go`, { amount: '150', reason: 'gone' });
    expect((await month()).losses.advances).toBe(paise(150));
    const [entry] = await q("select id from person_entry where kind = 'let_go'");
    ok(await k.owner.post(`/pay/entries/${entry!.id}/undo`, { requestKey: key(), reason: 'back' }, k.at()), 204);
    await post(`/pay/settled/${made.settledId}/undo`, { reason: 'no' }, 200);
    expect([(await month()).losses.advances, (await month()).staff]).toEqual([0n, 0n]);
    // Taken into December's payslip instead: it counts in the month it was made.
    await payslip(id, { lines: [{ kind: 'correction', forPayslipId: open.payslipId, amount: '-400' }] });
    expect([(await month('2026-11')).staff, (await month()).staff]).toEqual([paise(12000), paise(11600)]);
  });

  it('puts a daily payslip over two months in the month it ends in', async () => {
    const id = await staff({ kind: 'daily', amount: '100', holidaysPaid: false }, '2026-11-29');
    for (const day of ['2026-11-29', '2026-11-30', '2026-12-01']) {
      await q("insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) values ($1, $2, $3, $4, 'present', 'x')", [k.shop.shopId, id, day, k.shop.branchId]);
    }
    expect((await month('2026-11')).open.unpaidPeople).toBe(1);
    await payslip(id, { to: '2026-12-01' });
    expect([(await month('2026-11')).staff, (await month()).staff]).toEqual([0n, paise(300)]);
    expect([(await month('2026-11')).open.unpaidPeople, (await month()).open.unpaidPeople]).toEqual([0, 1]);
  });
});

describe('used in the shop', () => {
  const roll = () => k.item('Till roll', { price: '0', stock: null, ownUse: true, variant: { costPrice: '20' } });
  const use = (i: Item, qty: string) => post('/consumables/use', { variantId: i.variant, qty, inPieces: false, notes: '' }, 200);
  const count = (i: Item, seen: string, found: string) =>
    post('/consumables/count', { lines: [{ variantId: i.variant, seen: { packs: seen, loose: '0' }, found: { packs: found, loose: '0' } }] }, 200);
  const putBack = async (qty: string) => {
    const [u] = await q("select id from stock_movement where type = 'used' order by created_at limit 1");
    await post(`/stock/uses/${u!.id}/put-back`, { qty, notes: '' }, 200);
  };
  const reasonId = async (where: string) => (await q(`select id from stock_reason where shop_id = $1 and ${where} limit 1`, [k.shop.shopId]))[0]!.id as string;
  const takeOut = async (i: Item, qty: string) =>
    post('/stock/out', { variantId: i.variant, qty, inPieces: false, reasonId: await reasonId('is_use'), isLoss: false, notes: '' }, 200);
  const used = async (m = DEC) => (await month(m)).used;
  const move = (where: string, day: string) => q(`update stock_movement set created_at = $1 where ${where}`, [`${day}T06:00:00Z`]);

  /** The design's example: 20 rolls for 400; December uses 6 and puts 1 back, January's count finds 11. */
  async function tillRolls(gst = false) {
    if (gst) await q("update branch set gstin = '27AAAAA0000A1Z5', gst_state_code = '27'");
    const i = await roll();
    const bought = await purchase(i, {}, { qty: '20', price: '20', gstRate: '0' });
    await use(i, '6');
    await putBack('1');
    await count(i, '15', '11');
    await move("type <> 'in' and not by_count", '2026-12-15');
    await move('by_count', '2027-01-10');
    return { i, bought };
  }

  for (const gst of [false, true]) {
    it(`takes 100 off December and 80 off January, also after the price is corrected${gst ? ', in a GST branch' : ''}`, async () => {
      const { i, bought } = await tillRolls(gst);
      const both = async () => [await used(), await used('2027-01'), (await month()).earned, (await month('2027-01')).earned];
      expect(await both()).toEqual([paise(100), paise(80), -paise(100), -paise(80)]);
      ok(await k.owner.put(`/purchases/${bought.id}`, { requestKey: key(), kind: 'purchase', version: 1, supplierId: bought.supplierId, billNo: '', billState: 'none', billDate: '2026-12-05', pricesWithGst: false, typedAnyway: true, charges: '0', typedTotal: null, note: '', lines: [{ lineNo: 1, variantId: i.variant, qty: '20', inPieces: false, price: '25', gstRate: '0' }] }, k.at()));
      expect(await both()).toEqual([paise(125), paise(100), -paise(125), -paise(100)]);
      expect(addEarned([...(await rows(DEC, '2027-12')).values()]).used).toBe(paise(225));
    });
  }

  it('counts what is put back in January from a December use in January, below zero', async () => {
    const i = await roll();
    await stockIn(i, '20');
    await use(i, '6');
    await move("type = 'used'", '2026-12-15');
    await putBack('1');
    await move("type = 'used_back'", '2027-01-10');
    expect([await used(), await used('2027-01'), (await month('2027-01')).earned]).toEqual([paise(120), -paise(20), paise(20)]);
  });

  it('comes to nothing to the paisa when a use is put back in parts, also after its purchase is cancelled', async () => {
    const i = await roll();
    const bought = await purchase(i, {}, { qty: '3', price: '33.33', gstRate: '0', });
    await q('update delivery set value = 100');
    await use(i, '3');
    await putBack('1');
    await putBack('1');
    await putBack('1');
    await dated();
    expect(await used()).toBe(0n);
    await post(`/purchases/${bought.id}/cancel`, { version: 1, reason: 'wrong' }, 200);
    expect([await used(), (await month()).open.usedWithoutCost]).toEqual([0n, 0]);
  });

  it('names a use with no known cost and does not count it', async () => {
    const i = await k.item('Chalk', { price: '0', stock: null, ownUse: true });
    await stockIn(i, '5');
    await use(i, '2');
    await putBack('1');
    await dated();
    const e = await month();
    expect([e.used, e.earned, e.open.usedWithoutCost]).toEqual([0n, 0n, 1]);
    const note = async () => ok(await k.owner.get('/reports/stock-used?from=2026-12-01&to=2026-12-31', k.at())).tables[0].note;
    expect(await note()).toBe('1 use has no known cost.');
    // Put back whole, in a later month: nothing of it is left to have a cost.
    await putBack('1');
    await move("created_at > '2026-12-20'", '2027-01-10');
    expect([(await month()).open.usedWithoutCost, await note()]).toEqual([0, undefined]);
  });

  it('has a use of goods for sale in the line, no longer in not counted, where one from before stays', async () => {
    const sugar = await goods('Sugar', '60', '40');
    await takeOut(sugar, '2');
    // As a movement made before the update: taken out, for a reason that is no loss.
    await post('/stock/out', { variantId: sugar.variant, qty: '1', inPieces: false, reasonId: await reasonId('not is_loss and not is_use'), isLoss: false, notes: '' }, 200);
    await q("update stock_movement set reason = 'Used in the shop' where type = 'out'");
    await dated();
    const e = await month();
    expect([e.used, e.notCounted, e.losses.stock, e.earned]).toEqual([paise(80), paise(40), 0n, -paise(80)]);
    await putBack('2');
    await dated();
    expect(await used()).toBe(0n);
  });
});

describe('assets bought and sold', () => {
  const buy = async (price: string, howMany = 1, billDate = '2026-12-10') =>
    post('/assets/buy', { newSupplier: { name: `S ${key().slice(0, 6)}` }, billNo: '', billState: 'later', billDate, assets: [{ name: 'Fridge', price, gstRate: '18', howMany }] });
  const version = async (table: string, id: string) => (await q(`select version from ${table} where id = $1`, [id]))[0]!.version as number;
  const sell = async (id: string, amount: string) =>
    post(`/assets/${id}/sell`, { version: await version('asset', id), onDay: '2026-12-28', amount, way: 'upi', lastCountAt: null });

  it('are named beside what the shop really earned, never part of it, and only with items.cost', async () => {
    const made = await buy('36000', 2);
    await buy('100', 1, '2026-11-05');
    const cancelled = await buy('7000');
    ok(await k.owner.post(`/assets/purchases/${cancelled.purchaseId}/cancel`, { requestKey: key(), version: await version('purchase', cancelled.purchaseId), reason: 'No' }, k.at()));
    const sale = await sell(made.assets[0].id, '5000');
    const undone = await sell(made.assets[1].id, '900');
    ok(await k.owner.post(`/assets/sales/${undone.saleId}/undo`, { requestKey: key(), reason: 'No' }, k.at()));
    expect(sale.saleId).toBeTruthy();

    const e = await month();
    expect([e.assetsBought, e.assetsSold, e.earned]).toEqual([paise(72000), paise(5000), 0n]);
    const all = addEarned([...(await rows('2026-11', DEC)).values()]);
    expect([all.assetsBought, all.assetsSold]).toEqual([paise(72100), paise(5000)]);

    const card = ok(await k.owner.get('/dashboard/earned?from=2026-12-01&to=2026-12-28', k.at()));
    expect(card).toMatchObject({ earned: '0.00', assetsBought: '72000.00', assetsSold: '5000.00' });
    const report = async (c = k.owner) => ok(await c.get('/reports/profit-earned?from=2026-12-01&to=2026-12-28', k.at())).tables[0];
    const t = await report();
    const cell = (key_: string) => t.total[t.columns.findIndex((c: Body) => c.key === key_)];
    expect([cell('assetsBought'), cell('assetsSold'), cell('earned')]).toEqual(['72000.00', '5000.00', '0.00']);

    const costless = await k.staff('costless', ALL_PERMISSIONS.filter((p) => p !== 'items.cost'));
    const theirs = ok(await costless.get('/dashboard/earned?from=2026-12-01&to=2026-12-28', k.at()));
    expect(Object.keys(theirs)).not.toContain('assetsBought');
    expect(Object.keys(theirs)).not.toContain('assetsSold');
    expect((await report(costless)).columns.map((c: Body) => c.key)).not.toContain('assetsBought');
    expect((await report(costless)).columns.map((c: Body) => c.key)).not.toContain('assetsSold');
  });
});
