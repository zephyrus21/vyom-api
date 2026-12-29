// The reports, on one seeded shop whose records are made through the routes; today, so no clock is faked.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { goodsProfit, reallyEarned } from '../src/profit.ts';
import { formatSignedMoney, parseMoney } from '../src/shared/decimal.ts';
import { ALL_PERMISSIONS, type PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { countDrawer, inDrawer } from './cash-kit.ts';
import { exchangeForm } from './exchange-kit.ts';
import { loginAs, type Client } from './helpers.ts';

const today = todayIn('Asia/Kolkata');
const daysAgo = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
const month = today.slice(0, 7);
const range = `from=${daysAgo(30)}&to=${today}`;

const BASE: PermissionKey[] = ['reports.view'];
/** An entry with several rights is opened by any one of them; the first is used to open it. */
const STOCK = [...BASE, ['stock.view', 'consumables.reports'] as PermissionKey[]];
const NEEDS: Record<string, (PermissionKey | PermissionKey[])[]> = {
  'sales-day': BASE, 'sales-product': BASE, 'sales-category': BASE, 'sales-staff': BASE, 'sales-payment': BASE, 'sales-bills': BASE, 'sales-returns': BASE,
  'profit-product': [...BASE, 'dashboard.profit'],
  'profit-earned': [...BASE, 'dashboard.profit', 'salary.view', 'expense.view'],
  'stock-now': STOCK, 'stock-movements': STOCK, 'stock-used': STOCK, 'stock-losses': STOCK, 'stock-expiry': STOCK,
  'customers-spending': [...BASE, 'customers.view'], 'customers-udhaar': [...BASE, 'customers.view'],
  'money-day': ['cashbook.reports'], 'money-flow': ['cashbook.reports'], 'money-expenses': ['cashbook.reports'], 'money-counts': ['cashbook.reports'],
  'suppliers-purchases': ['suppliers.reports'], 'suppliers-products': ['suppliers.reports'], 'suppliers-returns': ['suppliers.reports'],
  'suppliers-dues': ['suppliers.reports', 'suppliers.financial'], 'suppliers-payments': ['suppliers.reports', 'suppliers.financial'],
  'assets-register': [...BASE, 'assets.reports'], 'assets-given': [...BASE, 'assets.reports'], 'assets-repairs': [...BASE, 'assets.reports'], 'assets-dates': [...BASE, 'assets.reports'],
  'staff-attendance': [...BASE, 'attendance.view'], 'staff-pay': [...BASE, 'salary.view'], 'staff-advances': [...BASE, 'advance.view'],
};
const KEYS = Object.keys(NEEDS);

let app: App;
let k: Kit;
let second: string;
let tea: Item, milk: Item, loose: Item;
let limited: Client;
let limitedId: string;

const post = async (url: string, body: Body, status = 201, branch = k.shop.branchId) => ok(await k.owner.post(url, { requestKey: randomUUID(), ...body }, k.at(branch)), status);
type Table = { name: string; columns: { key: string; label: string; kind: string }[]; rows: (string | number | null)[][]; total?: (string | number | null)[]; note?: string; more: number };
type Answer = { tables: Table[]; summary: { label: string; value: string }[]; branches: string };
const report = async (key: string, query = range, c = k.owner) => ok(await c.get(`/reports/${key}?${query}`)) as unknown as Answer;
/** A table's rows as objects by column key. */
const objects = (t: Table) => t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c.key, r[i]])) as Record<string, any>);
const totalOf = (t: Table, key: string) => t.total![t.columns.findIndex((c) => c.key === key)] as any;
const sum = (values: (string | null | undefined)[]) => values.reduce((n, v) => n + (v == null ? 0n : v.startsWith('-') ? -parseMoney(v.slice(1)) : parseMoney(v)), 0n);
const money = (values: any[]) => formatSignedMoney(sum(values));
/** Every part of a downloaded workbook, as text. */
function unzipped(file: Buffer): string {
  const path = join(tmpdir(), `report-${randomUUID()}.xlsx`);
  writeFileSync(path, file);
  try {
    execFileSync('unzip', ['-tq', path]);
    return execFileSync('unzip', ['-p', path], { encoding: 'utf8', maxBuffer: 1 << 28 });
  } finally {
    rmSync(path);
  }
}
const only = (perms: (PermissionKey | PermissionKey[])[]) => q('update app_user set perms = $1 where id = $2', [perms.map((p) => (Array.isArray(p) ? p[0]! : p)), limitedId]);

beforeAll(async () => {
  app = await buildApp();
  k = await billShop(app);
  second = await k.secondBranch();
  await k.staff('limited', []);
  limitedId = (await q("select id from app_user where user_id = 'limited'"))[0]!.id as string;
  limited = await loginAs(app, 'acme', 'limited');

  const cat = (await q('select id from category where shop_id = $1 order by name limit 1', [k.shop.shopId]))[0]?.id ?? null;
  tea = await k.item('Tea', { price: '100', stock: '20', categoryId: cat, variant: { costPrice: '60' } });
  milk = await k.item('Milk', { price: '50', stock: null, tracksExpiry: true, variant: { costPrice: '30' } });
  await post('/stock/in', { variantId: milk.variant, qty: '10', inPieces: false, expiryDate: daysAgo(-3), source: '', notes: '' }, 200);
  loose = await k.item('Loose', { price: '10', stock: '5' }); // no cost

  const asha = k.person();
  await k.make([k.line(tea, { qty: '2' }), k.line(milk)], { pay: { cash: '150', upi: '100' } });
  const owed = await k.make([k.line(tea, { qty: '3' })], { customer: asha, pay: { udhaar: '300' } });
  await k.make([k.line(tea), k.line(loose)], { pay: { cash: '100' }, letGo: { note: '' }, seenTotal: '110.00' });
  // A return, then an exchange by another person, then a cancelled bill.
  const clerk = await k.staff('clerk', ['bill.create', 'bill.history', 'bill.return'], [k.shop.branchId]);
  await post(`/bills/${owed.id}/returns`, await returnOne(owed.id as string));
  const mine = await k.make([k.line(tea, { qty: '2' })], {}, clerk);
  await post(`/bills/${mine.id}/exchange`, await exchangeForm(k, mine.id as string, [[1, '1']], [{ item: milk }]));
  const gone = await k.make([k.line(tea)]);
  await post(`/bills/${gone.id}/cancel`, { reason: 'mistake', money: 'give_back', seenGiveBack: '100.00', method: 'cash' }, 200);
  await k.make([k.line(tea)], {}, k.owner, second); // sold without stock there

  const reason = (await q('select id from stock_reason where shop_id = $1 limit 1', [k.shop.shopId]))[0]!.id;
  await post('/stock/out', { variantId: tea.variant, qty: '2', inPieces: false, reasonId: reason, isLoss: true, notes: '' }, 200);

  // Udhaar of different ages: 100 from long ago, 40 of it paid, and another customer's from 45 days ago.
  const id = (await q('select id from customer where phone = $1', [asha.phone]))[0]!.id as string;
  await post(`/customers/${id}/opening`, { amount: '100', date: daysAgo(120) }, 200);
  await k.pay(id, '40');
  const ravi = await k.customerRow('9000000001', 'Ravi');
  await post(`/customers/${ravi}/opening`, { amount: '70', date: daysAgo(45) }, 200);
});

async function returnOne(billId: string): Promise<Body> {
  const form = await exchangeForm(k, billId, [[1, '1']], []);
  const s = ok(await k.owner.get(`/bills/${billId}/return`, k.at()));
  const give = (Number(form.seen.value) - Number(form.seen.lowered)).toFixed(2);
  return { lines: form.back.lines, reason: 'Not wanted', outsideRules: false, give: s.account !== null || Number(give) > 0 ? 'money' : null, method: 'cash', seen: { value: form.seen.value, lowered: form.seen.lowered, give, returns: form.seen.returns } };
}

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe('every report', () => {
  it('is offered and opened only with all of its rights', async () => {
    const listed = async () => (ok(await limited.get('/reports')).reports as Body[]).map((r) => r.key);
    for (const key of KEYS) {
      for (const missing of NEEDS[key]!) {
        await only(ALL_PERMISSIONS.filter((p) => ![missing].flat().includes(p)));
        expect(await listed()).not.toContain(key);
        refused(await limited.get(`/reports/${key}?${range}`), 'FORBIDDEN');
      }
      await only(NEEDS[key]!);
      expect(await listed()).toContain(key);
      ok(await limited.get(`/reports/${key}?${range}`));
    }
    await only([]);
    expect(await listed()).toEqual([]);
  });

  it('refuses a branch that is not one\'s own, too many days and an unknown report', async () => {
    await only(ALL_PERMISSIONS);
    for (const key of KEYS) refused(await limited.get(`/reports/${key}?${range}&branch=${second}`), 'NOT_FOUND');
    refused(await k.owner.get(`/reports/sales-day?from=${daysAgo(366)}&to=${today}`), 'VALIDATION');
    refused(await k.owner.get(`/reports/sales-day?from=${today}&to=${daysAgo(1)}`), 'VALIDATION');
    ok(await k.owner.get(`/reports/sales-day?from=${daysAgo(365)}&to=${today}`));
    refused(await k.owner.get('/reports/nothing'), 'NOT_FOUND');
    // Someone who does not see all of the shop's branches is told which.
    expect((await report('sales-day', range, limited)).branches).toBe('Main');
    expect((await report('sales-day')).branches).toBe('All branches');
  });

  it('has totals that are the sums of its rows', async () => {
    for (const key of KEYS) {
      for (const t of (await report(key)).tables) {
        if (!t.total) continue;
        for (const [i, c] of t.columns.entries()) {
          if (t.total[i] === null || !['money', 'qty', 'count'].includes(c.kind)) continue;
          const cells = t.rows.map((r) => r[i]);
          if (c.kind === 'count') expect(t.total[i], `${key} ${c.key}`).toBe(cells.reduce((n: number, v) => n + Number(v ?? 0), 0));
          else expect(sum([t.total[i] as string]), `${key} ${c.key}`).toBe(sum(cells as string[]));
        }
      }
    }
  });
});

const goods = (by: 'all' | 'day') => withShop(k.shop.shopId, (tx) => goodsProfit(tx, k.shop.shopId, [k.shop.branchId, second], { from: daysAgo(30), to: today }, by));

describe('sales', () => {
  it('by day is goodsProfit', async () => {
    const [t] = (await report('sales-day')).tables;
    const byDay = await goods('day');
    expect(objects(t!).map((r) => [r.day, r.sales])).toEqual([...byDay].map(([day, g]) => [day, formatSignedMoney(g.sales)]));
  });

  it('by way of payment adds up to the bills, a split bill in each way', async () => {
    const [t] = (await report('sales-payment')).tables;
    const rows = objects(t!);
    const [all] = await q('select sum(total)::text as total from bill where cancelled_at is null');
    expect(totalOf(t!, 'amount')).toBe(all!.total);
    expect(rows.map((r) => r.way)).toEqual(expect.arrayContaining(['Cash', 'UPI', 'Udhaar', 'Exchange', 'Let go']));
    expect(rows.find((r) => r.way === 'UPI')).toMatchObject({ bills: 1, amount: '100.00' });
  });

  it('by staff member is by who made the bill, returns apart', async () => {
    const rows = objects((await report('sales-staff')).tables[0]!);
    const clerk = rows.find((r) => r.staff === 'clerk')!;
    // The clerk made one bill of 200; the owner took its goods back.
    expect(clerk).toMatchObject({ bills: 1, sold: '200.00', returns: 0, returned: '0.00', sales: '200.00' });
    const owner = rows.find((r) => r.staff === 'Owner')!;
    expect(owner.returns).toBe(2);
    expect(money([owner.sold, `-${owner.returned}`])).toBe(owner.sales);
    expect(money(rows.map((r) => r.sales))).toBe(formatSignedMoney((await goods('all')).get('all')!.sales));
  });

  it('by product and by category come to the same', async () => {
    const all = formatSignedMoney((await goods('all')).get('all')!.sales);
    const [products] = (await report('sales-product')).tables;
    expect(totalOf(products!, 'sales')).toBe(all);
    expect(objects(products!).find((r) => r.product === 'Loose')).toMatchObject({ qty: '1', unit: 'pcs', sales: '10.00' });
    expect(totalOf((await report('sales-category')).tables[0]!, 'sales')).toBe(all);
  });

  it('lists bills without the cancelled one, and returns', async () => {
    const [bills] = (await report('sales-bills')).tables;
    expect(bills!.rows).toHaveLength(6);
    expect(objects(bills!).map((r) => r.paidBy)).toContain('Cash, UPI');
    const [returns] = (await report('sales-returns')).tables;
    expect(objects(returns!).map((r) => r.reason)).toContain('Not wanted');
    expect(returns!.rows).toHaveLength(2);
  });
});

describe('profit', () => {
  it('by category and product leaves what has no cost out of the profit', async () => {
    const tables = (await report('profit-product')).tables;
    const g = (await goods('all')).get('all')!;
    for (const t of tables) {
      expect(totalOf(t, 'sales')).toBe(formatSignedMoney(g.sales));
      expect(totalOf(t, 'profit')).toBe(formatSignedMoney(g.knownSales - g.cost));
    }
    expect(objects(tables[1]!).find((r) => r.name === 'Loose')).toMatchObject({ unknown: '10.00', profit: '0.00', margin: null });
  });

  it('really earned by month and branch is reallyEarned', async () => {
    const [t] = (await report('profit-earned', `from=${today}&to=${today}`)).tables;
    const earned = await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId, second], { from: month, to: month }));
    expect(objects(t!).map((r) => [r.branch, r.earned])).toEqual([
      ['Main', formatSignedMoney(earned.get(`${month}|${k.shop.branchId}`)!.earned)],
      ['Second', formatSignedMoney(earned.get(`${month}|${second}`)!.earned)],
    ]);
    for (const r of objects(t!)) {
      expect(money([r.profit, ...[r.losses, r.used, r.expenses, r.charges, r.staff].map((v) => formatSignedMoney(-sum([v]))), r.otherIncome])).toBe(r.earned);
      expect(r.missing).toContain("The month isn't over");
    }
  });
});

describe('stock', () => {
  it('is worth what its deliveries on hand cost, and says nothing of worth without the right', async () => {
    const [t] = (await report('stock-now')).tables;
    const [onHand] = await q(`select coalesce(sum(round(d.value * (b.qty * coalesce(d.pack_size, 1) + b.loose_qty) / d.size, 2)), 0)::numeric(20,2)::text as n
      from stock_batch b join delivery d on d.id = b.delivery_id where d.value is not null`);
    expect(totalOf(t!, 'worth')).toBe(onHand!.n);
    expect(objects(t!).find((r) => r.product === 'Loose')!.worth).toBeNull();
    expect(t!.note).toContain('As of now');

    await only(NEEDS['stock-now']!);
    for (const key of ['stock-now', 'stock-losses', 'stock-expiry']) {
      const answer = await report(key, range, limited);
      expect(answer.tables[0]!.columns.map((c) => c.key), key).not.toContain('worth');
      expect(JSON.stringify(answer.summary)).not.toContain('Worth');
    }
  });

  it('moves from opening to closing, which is what there is now', async () => {
    for (const query of [range, `from=${today}&to=${today}`]) {
      const rows = objects((await report('stock-movements', query)).tables[0]!);
      for (const r of rows) {
        expect(Number(r.opening) + Number(r.came) - Number(r.sold) - Number(r.out) - Number(r.used) + Number(r.corrections), r.product).toBe(Number(r.closing));
      }
      // Nothing was there before the first movement, all of which are of today.
      expect(rows.map((r) => r.opening)).toEqual(rows.map(() => '0'));
      const now = objects((await report('stock-now')).tables[0]!);
      for (const r of rows) {
        const here = now.find((n) => n.product === r.product && n.branch === r.branch);
        expect(Number(r.closing), r.product).toBe(Number(here?.qty ?? 0) - Number(here?.short ?? 0));
      }
    }
  });

  it('lists losses with their worth, and what expires', async () => {
    const [losses] = (await report('stock-losses')).tables;
    expect(objects(losses!)).toEqual([expect.objectContaining({ product: 'Tea', qty: '2', unit: 'pcs', worth: '120.00' })]);
    const [expiry] = (await report('stock-expiry')).tables;
    expect(objects(expiry!)).toEqual([expect.objectContaining({ product: 'Milk', expiry: daysAgo(-3), state: 'Expires soon' })]);
  });
});

describe('customers', () => {
  it('spending is the bills less what came back', async () => {
    const rows = objects((await report('customers-spending')).tables[0]!);
    expect(rows).toEqual([expect.objectContaining({ customer: 'Asha', visits: 1, spent: '200.00' })]);
  });

  it('udhaar by age equals the balances, the oldest debt cleared first', async () => {
    const [t] = (await report('customers-udhaar')).tables;
    const rows = objects(t!);
    for (const r of rows) {
      const [c] = await q('select id from customer where name = $1', [r.customer]);
      expect(r.owed).toBe(ok(await k.owner.get(`/customers/${c!.id}`)).balance);
      expect(money([r.d30, r.d60, r.d90, r.older])).toBe(r.owed);
    }
    // Asha: 100 from 120 days ago less 40 paid, and today's bill less its return.
    expect(rows.find((r) => r.customer === 'Asha')).toMatchObject({ d30: '200.00', older: '60.00' });
    expect(rows.find((r) => r.customer === 'Ravi')).toMatchObject({ d60: '70.00', d30: '0.00' });
  });
});

// The money, supplier and staff records are added here, so the tests above are of sales alone.
describe('money, suppliers and staff', () => {
  const at = () => k.at();
  const cash = (amount: string) => ({ amount, date: today, parts: [{ way: 'cash', accountId: null, amount }] });
  const drawer = async () => formatSignedMoney((await Promise.all([k.shop.branchId, second].map(inDrawer))).reduce((n, v) => n + sum([v]), 0n));
  let supplierId: string;
  let personId: string;

  beforeAll(async () => {
    await post('/cashbook/money', { kind: 'owner_in', amount: '500', accountId: null, date: daysAgo(1), note: '' });
    await countDrawer(k.shop.shopId, k.shop.ownerId, k.shop.branchId, 100_000n);
    const [category] = await q('select id from expense_category where shop_id = $1 order by sort_order limit 1', [k.shop.shopId]);
    const expense = (amount: string, payee: string) =>
      post('/expenses', { categoryId: category!.id, costDate: today, amount, gst: null, payee, payeeBillNo: '', note: '', months: null, pay: { date: today, parts: [{ way: 'cash', accountId: null, amount }] } });
    await expense('50', 'Landlord');
    await expense('25', '');
    await countDrawer(k.shop.shopId, k.shop.ownerId, k.shop.branchId, sum([await inDrawer(k.shop.branchId)]) - 1_000n);

    supplierId = (await post('/suppliers', { name: 'Supply Co', contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: 0, note: '' })).id as string;
    const bought = await post('/purchases', { kind: 'purchase', supplierId, billNo: 'B-1', billState: 'has', billDate: today, pricesWithGst: false, typedAnyway: true, lines: [{ variantId: tea.variant, qty: '4', inPieces: false, price: '37.77' }], note: '' });
    await post(`/suppliers/${supplierId}/payments`, cash('10'));
    await post(`/purchases/${bought.id}/returns`, { lines: [{ lineNo: 1, qty: '1' }], reason: 'Damaged', settle: 'less' });

    personId = (await post('/people', { name: 'Ravi', branchId: k.shop.branchId, firstDay: `${month}-01`, rate: { kind: 'monthly', amount: '12345', daysOff: '0', holidaysPaid: true } })).id as string;
    ok(await k.owner.post('/attendance/fill', { date: today, mark: 'present' }, at()));
    await post(`/pay/people/${personId}/payments`, { kind: 'advance', ...cash('200') });
    const next = ok(await k.owner.get(`/pay/people/${personId}/next`));
    await post(`/pay/people/${personId}/payslips`, { seen: next.seen, lines: [], takeBack: '0', early: true });
    await post(`/pay/people/${personId}/payments`, { kind: 'pay', ...cash('300') });
  });

  it('day book opens and closes with the drawer\'s balance', async () => {
    const [balances, lines] = (await report('money-day', `from=${today}&to=${today}`)).tables;
    const main = objects(balances!).find((r) => r.branch === 'Main')!;
    expect(main).toMatchObject({ opening: '500.00', closing: await inDrawer(k.shop.branchId) });
    for (const r of objects(balances!)) expect(money([r.opening, r.in, `-${r.out}`])).toBe(r.closing);
    expect(totalOf(balances!, 'closing')).toBe(await drawer());
    expect([totalOf(lines!, 'in'), totalOf(lines!, 'out')]).toEqual([totalOf(balances!, 'in'), totalOf(balances!, 'out')]);
  });

  it('cash flow of 12 months chains', async () => {
    const [t] = (await report('money-flow', `from=${daysAgo(335)}&to=${today}`)).tables;
    const rows = objects(t!);
    expect(rows.length).toBeGreaterThanOrEqual(12);
    rows.forEach((r, i) => {
      expect(money([r.opening, r.in, `-${r.out}`])).toBe(r.closing);
      if (i > 0) expect(r.opening).toBe(rows[i - 1]!.closing);
    });
    expect(rows.at(-1)!.closing).toBe(await drawer());
  });

  it('shows expenses by category and payee, and the differences of counts', async () => {
    const [categories, payees] = (await report('money-expenses')).tables;
    expect(totalOf(categories!, 'amount')).toBe('75.00');
    expect(objects(payees!)).toEqual([expect.objectContaining({ payee: 'Landlord', amount: '50.00' }), expect.objectContaining({ payee: 'No payee named', amount: '25.00' })]);
    const [counts] = (await report('money-counts')).tables;
    expect(objects(counts!).map((r) => r.difference)).toEqual(['0.00', '-10.00']);
  });

  it('names whose pay a line is only with the right', async () => {
    expect(JSON.stringify(await report('money-day'))).toContain('Ravi');
    await only(['cashbook.reports']);
    const answer = await report('money-day', range, limited);
    expect(JSON.stringify(answer)).not.toContain('Ravi');
    expect(objects(answer.tables[1]!).map((r) => r.out)).toContain('300.00');
  });

  it('has supplier dues equal to the balances, and no price without the right', async () => {
    const [dues] = (await report('suppliers-dues')).tables;
    const supplier = ok(await k.owner.get(`/suppliers/${supplierId}`));
    expect(objects(dues!)).toEqual([expect.objectContaining({ supplier: 'Supply Co', owed: supplier.money.balance })]);
    expect(objects((await report('suppliers-purchases')).tables[0]!)).toEqual([expect.objectContaining({ supplier: 'Supply Co', billNo: 'B-1', total: '151.08' })]);
    expect(objects((await report('suppliers-products')).tables[0]!)).toEqual([expect.objectContaining({ product: 'Tea', qty: '4', cost: '151.08' })]);
    expect(objects((await report('suppliers-returns')).tables[0]!)).toEqual([expect.objectContaining({ product: 'Tea', qty: '1', value: '37.77', settle: 'Less to pay' })]);
    expect(objects((await report('suppliers-payments')).tables[0]!)).toEqual([expect.objectContaining({ supplier: 'Supply Co', how: 'Cash', amount: '10.00' })]);
    await only(['suppliers.reports']);
    for (const key of ['suppliers-purchases', 'suppliers-products', 'suppliers-returns']) {
      const answer = await report(key, range, limited);
      expect(answer.tables[0]!.columns.map((c) => c.kind), key).not.toContain('money');
      expect(JSON.stringify(answer), key).not.toMatch(/37\.77|151\.08/);
    }
  });

  it('has attendance as the month view and pay as the pay month', async () => {
    const view = ok(await k.owner.get(`/attendance/month?month=${month}`, at())).people as Body[];
    const attended = objects((await report('staff-attendance', `month=${month}`)).tables[0]!);
    expect(attended.map((r) => [r.name, r.present, r.half, r.off, r.holiday])).toEqual(view.map((p) => [p.name, p.totals.present, p.totals.half, p.totals.off, p.totals.holiday]));
    const pay = ok(await k.owner.get(`/pay?month=${month}`));
    const [t] = (await report('staff-pay', `month=${month}`)).tables;
    for (const key of ['earned', 'takenBack', 'paid', 'due', 'advance', 'difference']) {
      expect(totalOf(t!, key), key).toBe(pay.totals[key]);
      expect(objects(t!).map((r) => r[key]), key).toEqual(pay.people.map((p: Body) => p[key]));
    }
    const [given, open] = (await report('staff-advances')).tables;
    expect(objects(given!)).toEqual([expect.objectContaining({ name: 'Ravi', given: '200.00', back: null })]);
    expect(totalOf(open!, 'advance')).toBe(pay.totals.advance);
  });

  it('downloads what the screen shows, with reports.export besides', async () => {
    await only(['suppliers.reports']);
    refused(await limited.get(`/reports/suppliers-purchases/file?${range}`), 'FORBIDDEN');
    await only(['reports.export']);
    refused(await limited.get(`/reports/suppliers-purchases/file?${range}`), 'FORBIDDEN');
    await only(['suppliers.reports', 'reports.export']);
    const file = await limited.get(`/reports/suppliers-purchases/file?${range}`);
    expect(file.statusCode, file.body).toBe(200);
    expect(file.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(file.headers['content-disposition']).toBe(`attachment; filename="suppliers-purchases-${daysAgo(30)}-to-${today}.xlsx"`);
    const xml = unzipped(file.rawPayload);
    for (const text of ['Purchases', 'Supply Co', 'B-1', 'Main']) expect(xml).toContain(text);
    expect(xml).not.toMatch(/151\.08/);
    expect(unzipped((await k.owner.get(`/reports/suppliers-purchases/file?${range}`)).rawPayload)).toContain('<v>151.08</v>');
    refused(await k.owner.get('/reports/nothing/file'), 'NOT_FOUND');
  });
});

describe('an empty shop', () => {
  it('answers every report with nothing in it', async () => {
    k = await billShop(app);
    for (const key of KEYS) {
      const answer = await report(key);
      for (const t of answer.tables) {
        expect(t.more, key).toBe(0);
        // Really earned has a row for every month and branch, and cash flow for every month, of zeros.
        if (key !== 'profit-earned' && key !== 'money-flow') expect(t.rows, key).toEqual([]);
        for (const [i, c] of t.columns.entries()) if (c.kind === 'money' && t.total?.[i] != null) expect(t.total[i], key).toBe('0.00');
      }
    }
  });
});

describe('beyond 500 rows', () => {
  it('shows 500, counts the rest and totals all', async () => {
    k = await billShop(app);
    await k.make([k.line(await k.item('Tea'))]);
    await q(`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name)
      select shop_id, branch_id, 'X' || n, invoice_type, bill_date, seller, prices_include_gst, n, 0, n, 0, 0, 0, 0, n, 0, actor_name
      from bill cross join generate_series(1, 1200) n`);
    const [t] = (await report('sales-bills')).tables;
    expect(t!.rows).toHaveLength(500);
    expect(t!.more).toBe(701);
    expect(totalOf(t!, 'total')).toBe(((await q('select sum(total)::text as n from bill'))[0]!.n));
  });

  it('refuses a file of more than 50,000 rows', async () => {
    await q(`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name)
      select shop_id, branch_id, 'Y' || n, invoice_type, bill_date, seller, prices_include_gst, 1, 0, 1, 0, 0, 0, 0, 1, 0, actor_name
      from (select * from bill limit 1) b cross join generate_series(1, 48800) n`);
    refused(await k.owner.get(`/reports/sales-bills/file?${range}`), 'REPORT_TOO_LONG');
  });
});

// Last: these add records of their own.
describe('what changed since', () => {
  it('counts a pack as it was then, also when its size changed or the product is archived', async () => {
    const box = await k.item('Old box', { price: '100', piecePrice: '12', packSize: '10', pieceUnitId: k.pcs, unitId: k.box, stock: '5' });
    await k.make([k.line(box, { qty: '2' }), k.line(box, { qty: '30', inPieces: true, seen: { price: '12.00', gstRate: '0' } })]);
    const row = async () => objects((await report('stock-movements')).tables[0]!).find((r) => r.product === 'Old box');
    const right = { opening: '0', came: '50', sold: '50', closing: '0', unit: 'pcs' };
    expect(await row()).toMatchObject(right);
    await q('update product set pack_size = 12 where id = $1', [box.product]);
    expect(await row()).toMatchObject(right);
    ok(await k.owner.del(`/products/${box.product}`, k.at()), 204);
    expect(await row()).toMatchObject(right);
  });

  it('owes suppliers what the dashboard says, whoever was paid ahead', async () => {
    const before = (await report('suppliers-dues')).summary[0]!.value;
    const other = await post('/suppliers', { name: 'Ahead Co', contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: null, note: '' });
    await post(`/suppliers/${other.id}/payments`, { amount: '30', date: today, parts: [{ way: 'cash', accountId: null, amount: '30' }], picks: [], anyway: true });
    const [dues] = (await report('suppliers-dues')).tables;
    expect(objects(dues!).find((r) => r.supplier === 'Ahead Co')).toMatchObject({ owed: '-30.00', advance: '30.00' });
    expect(totalOf(dues!, 'owed')).toBe(before);
    expect(ok(await k.owner.get(`/dashboard/dues?${range}`)).owed).toBe(before);
  });

  it('gives a return what its goods came to, also when something was let go on the bill', async () => {
    const bill = await k.make([k.line(await k.item('Kettle'))], { pay: { cash: '90' }, letGo: { note: '' } });
    await post(`/bills/${bill.id}/returns`, await returnOne(bill.id as string));
    const { summary, tables } = await report('sales-returns');
    expect(objects(tables[0]!)).toEqual([expect.objectContaining({ value: '100.00' })]);
    expect(summary[1]!.value).toBe('100.00');
  });

  it('shows an advance under the branch that gave it, also to a person of another branch', async () => {
    const other = await k.secondBranch();
    const mira = await post('/people', { name: 'Mira', branchId: k.shop.branchId, firstDay: `${month}-01`, rate: { kind: 'monthly', amount: '12345', daysOff: '0', holidaysPaid: true } });
    await post(`/pay/people/${mira.id}/payments`, { kind: 'advance', amount: '200', date: today, parts: [{ way: 'cash', accountId: null, amount: '200' }], note: '' }, 201, other);
    const given = async (branch: string) => objects((await report('staff-advances', `${range}${branch}`)).tables[0]!).map((r) => [r.branch, r.given]);
    expect(await given('')).toEqual([['Second', '200.00']]);
    expect(await given(`&branch=${other}`)).toEqual([['Second', '200.00']]);
    expect(await given(`&branch=${k.shop.branchId}`)).toEqual([]);
  });

  it('refuses a year that no shop has', async () => {
    for (const bad of ['from=0000-01-01&to=0000-01-02', 'month=0000-01']) refused(await k.owner.get(`/reports/sales-day?${bad}`), 'VALIDATION');
    refused(await k.owner.get('/dashboard/figures?from=0001-01-01&to=0001-01-02'), 'VALIDATION');
  });
});

describe('what the shop used, and goods for own use', () => {
  const month = today.slice(0, 7);
  const now = `from=${today}&to=${today}`;
  let sale: Client;
  let own: Client;
  let costless: Client;
  beforeAll(async () => {
    k = await billShop(app);
    const soap = await k.item('Soap', { stock: '10', variant: { costPrice: '60' } });
    const roll = await k.item('Till roll', { price: '0', stock: null, ownUse: true, variant: { costPrice: '20' } });
    const supplierId = (await post('/suppliers', { name: 'Supply Co', contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: null, note: '' })).id;
    const line = (i: Item, qty: string, price: string) => ({ variantId: i.variant, qty, inPieces: false, price, gstRate: '0' });
    const bought = await post('/purchases', { kind: 'purchase', supplierId, billNo: '', billState: 'none', billDate: today, pricesWithGst: false, typedAnyway: true, lines: [line(roll, '20', '20'), line(soap, '1', '60')], note: '' });
    for (const lineNo of [1, 2]) await post(`/purchases/${bought.id}/returns`, { lines: [{ lineNo, qty: '1', inPieces: false }], settle: 'less', valueOff: '0', reason: 'Bad', note: '' });
    const personId = (await post('/people', { name: 'Ravi', branchId: k.shop.branchId, firstDay: today, rate: { kind: 'daily', amount: '1', daysOff: '0', holidaysPaid: false } })).id;
    await post('/consumables/use', { variantId: roll.variant, qty: '6', inPieces: false, personId, notes: '' }, 200);
    const [u] = await q("select id from stock_movement where type = 'used'");
    await post(`/stock/uses/${u!.id}/put-back`, { qty: '1', notes: '' }, 200);
    await post('/consumables/count', { lines: [{ variantId: roll.variant, seen: { packs: '14', loose: '0' }, found: { packs: '10', loose: '0' } }] }, 200);
    const reason = (await q('select id from stock_reason where is_use limit 1'))[0]!.id;
    await post('/stock/out', { variantId: soap.variant, qty: '2', inPieces: false, reasonId: reason, isLoss: false, notes: '' }, 200);
    const base: PermissionKey[] = ['reports.view', 'reports.export', 'suppliers.reports', 'items.cost'];
    sale = await k.staff('sale', [...base, 'stock.view']);
    own = await k.staff('own', [...base, 'consumables.reports']);
    costless = await k.staff('costless', ['reports.view', 'stock.view', 'consumables.view']);
  });
  const names = (t: Table) => objects(t).map((r) => r.product);
  const titled = async (key: string, c: Client, query = now) => ok(await c.get(`/reports/${key}?${query}`)) as unknown as Answer & { title: string };

  it('lists what was used by item, person and month, and totals what really earned takes off', async () => {
    const [byItem, byPerson, byMonth] = (await report('stock-used', now)).tables;
    expect([byItem!.name, byPerson!.name, byMonth!.name]).toEqual(['By item', 'By person', 'By month']);
    expect(objects(byItem!)).toEqual([
      { goods: 'For sale', product: 'Soap', unit: 'pcs', hand: '2', count: '0', qty: '2', handCost: '120.00', countCost: '0.00', cost: '120.00' },
      { goods: 'For own use', product: 'Till roll', unit: 'pcs', hand: '5', count: '4', qty: '9', handCost: '100.00', countCost: '80.00', cost: '180.00' },
    ]);
    expect(objects(byPerson!).map((r) => [r.person, r.product, r.qty, r.cost])).toEqual([
      ['No one named', 'Soap', '2', '120.00'],
      ['No one named', 'Till roll', '4', '80.00'],
      ['Ravi', 'Till roll', '5', '100.00'],
    ]);
    expect(objects(byMonth!).map((r) => [r.month, r.product, r.qty])).toEqual([[month, 'Soap', '2'], [month, 'Till roll', '9']]);
    const earned = await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId], { from: month, to: month }));
    for (const t of [byItem!, byPerson!, byMonth!]) expect(totalOf(t, 'cost')).toBe(formatSignedMoney(earned.get(`${month}|${k.shop.branchId}`)!.used));
    expect(totalOf(byItem!, 'cost')).toBe('300.00');
  });

  it('has a column for what was used in the movements', async () => {
    const rows = objects((await report('stock-movements', now)).tables[0]!);
    expect(rows.map((r) => [r.product, r.opening, r.came, r.out, r.used, r.closing])).toEqual([
      ['Soap', '0', '11', '1', '2', '8'],
      ['Till roll', '0', '20', '1', '9', '10'],
    ]);
    // Worked back over uses of later days too.
    const before = await report('stock-movements', `from=${daysAgo(9)}&to=${daysAgo(9)}`);
    expect(before.tables[0]!.rows).toEqual([]);
  });

  it('shows stock in two tables, for sale and own use, with one total', async () => {
    const answer = await titled('stock-now', k.owner);
    expect(answer.tables.map((t) => [t.name, names(t), totalOf(t, 'worth')])).toEqual([
      ['For sale', ['Soap'], '480.00'],
      ['For own use', ['Till roll'], '200.00'],
    ]);
    expect([answer.title, answer.summary[0]!.value]).toEqual(['In stock and its worth', '680.00']);
  });

  it('keeps each kind to who may see it, and says so', async () => {
    for (const key of ['stock-now', 'stock-movements', 'stock-used', 'stock-losses', 'stock-expiry', 'suppliers-products', 'suppliers-returns']) {
      for (const [c, hidden, only] of [[sale, 'Till roll', 'Goods for sale only'], ...(key.startsWith('stock-') ? [[own, 'Soap', 'For own use only'] as const] : [])] as const) {
        const answer = await titled(key, c);
        expect(JSON.stringify(answer), key).not.toContain(hidden);
        expect(answer.title, key).toContain(only);
        const file = await c.get(`/reports/${key}/file?${now}`);
        expect(unzipped(file.rawPayload), key).not.toContain(hidden);
      }
    }
    // Purchases by product are goods for sale to whoever may open them; the own-use ones need the consumables right.
    for (const key of ['stock-movements', 'stock-used', 'suppliers-products']) {
      expect(names((await titled(key, sale)).tables[0]!), key).toEqual(['Soap']);
      expect(names((await titled(key, own)).tables[0]!), key).toEqual(key === 'suppliers-products' ? ['Soap', 'Till roll'] : ['Till roll']);
    }
    expect(names((await titled('suppliers-returns', own)).tables[0]!).sort()).toEqual(['Soap', 'Till roll']);
    for (const t of (await titled('stock-used', costless)).tables) expect(t.columns.map((c) => c.key)).not.toContain('cost');
    expect(JSON.stringify(await titled('stock-used', costless))).not.toMatch(/Cost|\.00/);
  });

  it('narrows to goods for sale or own use', async () => {
    for (const key of ['stock-movements', 'suppliers-products']) {
      expect(names((await titled(key, k.owner, `${now}&use=sale`)).tables[0]!), key).toEqual(['Soap']);
      expect(names((await titled(key, k.owner, `${now}&use=own`)).tables[0]!), key).toEqual(['Till roll']);
      expect(names((await titled(key, k.owner, `${now}&use=all`)).tables[0]!), key).toEqual(['Soap', 'Till roll']);
    }
    expect((await titled('stock-losses', k.owner, `${now}&use=own`)).title).toContain('For own use only');
    expect(names((await titled('stock-movements', sale, `${now}&use=own`)).tables[0]!)).toEqual([]);
    const offered = ok(await k.owner.get('/reports')).reports as Body[];
    expect(offered.filter((r) => r.choices.includes('use')).map((r) => r.key).sort()).toEqual(['stock-expiry', 'stock-losses', 'stock-movements', 'suppliers-products']);
  });
});

describe('assets', () => {
  const add = async (name: string, o: Body = {}) => (await post('/assets', { branchId: k.shop.branchId, name, ...o })).assets[0].id as string;
  const version = async (id: string) => (await q('select version from asset where id = $1', [id]))[0]!.version as number;
  const step = async (id: string, to: string, o: Body = {}) => post(`/assets/${id}/step`, { version: await version(id), to, onDay: today, ...o }, 204);
  const person = async (name: string) =>
    (await post('/people', { name, branchId: k.shop.branchId, firstDay: daysAgo(5), rate: { kind: 'daily', amount: '500', daysOff: '0', holidaysPaid: false } })).id as string;
  const rowsOfReport = async (key: string, c = k.owner, table = 0) => objects((await report(key, range, c)).tables[table]!);
  let other: string;

  beforeAll(async () => {
    k = await billShop(app);
    other = await k.secondBranch();
    const [ravi, sita] = [await person('Ravi'), await person('Sita')];
    const phone = await add('Phone', { price: '9000', warrantyUntil: daysAgo(-30), place: 'Desk' });
    await step(phone, 'person', { personId: ravi });
    await step(phone, 'person', { personId: sita });
    await step(phone, 'shop');
    await step(phone, 'person', { personId: ravi });
    const bought = await post('/assets/buy', { newSupplier: { name: 'Cool House' }, billNo: '', billState: 'later', billDate: today, assets: [{ name: 'Fridge', price: '36000', gstRate: '18' }] });
    const category = (await q('select id from expense_category where shop_id = $1 order by sort_order limit 1', [k.shop.shopId]))[0]!.id;
    const expense = (amount: string, paid = true) => ({ requestKey: randomUUID(), categoryId: category, costDate: today, amount, pay: paid ? { date: today, parts: [{ way: 'cash', accountId: null, amount }] } : null });
    const fridge = bought.assets[0].id as string;
    await post(`/assets/${fridge}/jobs`, { kind: 'repair', sentOn: today, backOn: today, problem: 'Not cooling', expense: expense('750') });
    await post(`/assets/${fridge}/jobs`, { kind: 'service', sentOn: today, backOn: today, expense: expense('250') });
    await post(`/assets/${fridge}/jobs`, { kind: 'contract', sentOn: today, expense: expense('40', false) });
    await post('/expenses', { categoryId: category, costDate: today, amount: '999', gst: null, payee: '', payeeBillNo: '', note: '', months: null, pay: null });
    const cart = await add('Cart', { nextService: daysAgo(3) });
    await step(cart, 'gone', { why: 'scrapped' });
    await add('Elsewhere', { branchId: other, price: '5' });
  });

  it('the register is the list, with those gone, and price and repairs by right', async () => {
    const list = ok(await k.owner.get('/assets')).assets as Body[];
    const gone = ok(await k.owner.get('/assets?state=gone')).assets as Body[];
    const rows = await rowsOfReport('assets-register');
    expect(rows.map((r) => r.name).sort()).toEqual([...list, ...gone].map((a) => a.name).sort());
    expect(rows.find((r) => r.name === 'Phone')).toMatchObject({ no: 'A-0001', state: 'With a person', person: 'Ravi', price: '9000.00', repairs: '0.00', place: 'Desk' });
    expect(rows.find((r) => r.name === 'Fridge')).toMatchObject({ state: 'In the shop', price: '36000.00', repairs: '1000.00' });
    expect(rows.find((r) => r.name === 'Cart')).toMatchObject({ state: 'Gone (scrapped)', price: null });
    const [t] = (await report('assets-register')).tables;
    expect([totalOf(t!, 'price'), totalOf(t!, 'repairs')]).toEqual(['45005.00', '1000.00']);
    expect((await report('assets-register', `${range}&branch=${other}`)).tables[0]!.rows).toHaveLength(1);

    const columns = async (perms: PermissionKey[]) => {
      await q('update app_user set perms = $1 where id = $2', [perms, (await q("select id from app_user where user_id = 'keeper'"))[0]!.id]);
      return (await report('assets-register', range, keeper)).tables[0]!.columns.map((c) => c.key);
    };
    const keeper = await k.staff('keeper', []);
    const base: PermissionKey[] = ['reports.view', 'assets.reports'];
    expect(await columns(base)).not.toEqual(expect.arrayContaining(['price']));
    expect(await columns(base)).not.toContain('repairs');
    expect(await columns([...base, 'items.cost'])).toContain('price');
    expect(await columns([...base, 'items.cost'])).not.toContain('repairs');
    expect(await columns([...base, 'expense.view'])).not.toContain('repairs');
    expect(await columns([...base, 'items.cost', 'expense.view'])).toContain('repairs');
  });

  it('given and returned: someone who had it twice, one still open', async () => {
    const rows = await rowsOfReport('assets-given');
    expect(rows.map((r) => [r.person, r.name, r.from, r.to])).toEqual([
      ['Ravi', 'Phone', today, today],
      ['Ravi', 'Phone', today, null],
      ['Sita', 'Phone', today, today],
    ]);
  });

  it('the total of repairs and service is the paid expenses with an asset', async () => {
    const [t] = (await report('assets-repairs')).tables;
    const [spent] = await q("select sum(amount)::numeric(20,2)::text as n from expense where asset_id is not null and state = 'paid'");
    expect(totalOf(t!, 'cost')).toBe(spent!.n);
    expect(spent!.n).toBe('1000.00');
    expect(objects(t!).map((r) => [r.kind, r.name, r.cost]).sort()).toEqual([['Contract', 'Fridge', null], ['Repair', 'Fridge', '750.00'], ['Service', 'Fridge', '250.00']]);
  });

  it('lists what is due for service or out of warranty soon, not of what is gone', async () => {
    const answer = await report('assets-dates');
    expect(answer.tables.map((t) => [t.name, objects(t).map((r) => r.name)])).toEqual([['Service due', []], ['Warranty ends soon', ['Phone']]]);
  });
});
