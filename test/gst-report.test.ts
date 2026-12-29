// The GST set, on one seeded month made through the routes. Prices are without GST and bills are not rounded, so every
// expected figure below is worked out by hand in the comments.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { ALL_PERMISSIONS, type PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { workbook } from '../src/xlsx.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { exchangeForm } from './exchange-kit.ts';
import { loginAs, type Client } from './helpers.ts';

const today = todayIn('Asia/Kolkata');
const month = today.slice(0, 7);
const before = new Date(Date.parse(`${month}-01`) - 86_400_000).toISOString().slice(0, 10); // last day of last month
const MINE = '27ABCDE1234F1Z5';
const COMPOSITION = '29BBBBB0000B1Z5';
const NEEDS: PermissionKey[] = ['reports.view', 'suppliers.reports', 'items.cost'];
const NAMES = ['Summary', 'B2B', 'B2C', 'Credit notes', 'HSN', 'By rate', 'Bills without GST', 'Numbers', 'Purchases', 'Goods returned to suppliers', 'Expenses with GST', 'Assets sold'];

let app: App;
let k: Kit;
let second: string;
let third: string;
let limited: Client;
let limitedId: string;
let tea: Item, pot: Item, safe: Item; // 5% at 10.10, 18% at 1000, 18% at 100000
let offeredBefore: string[];
const bills: Record<string, Body> = {};
let phones = 0; // a named customer needs a number, and each is another person

type Table = { name: string; columns: { key: string; label: string; kind: 'text' }[]; rows: (string | number | null)[][]; total?: (string | number | null)[]; note?: string };
type Answer = { branches: string; tables: Table[]; summary: { label: string; value: string }[] };
const post = async (url: string, body: Body, status = 201, branch = k.shop.branchId) => ok(await k.owner.post(url, { requestKey: randomUUID(), ...body }, k.at(branch)), status);
const report = async (query = `month=${month}&gstin=${MINE}`, c = k.owner) => ok(await c.get(`/reports/gst?${query}`)) as unknown as Answer;
const table = (a: Answer, name: string) => a.tables.find((t) => t.name === name)!;
/** The rows as objects by column key, and the total row the same way. */
const objects = (t: Table) => t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c.key, r[i]])) as Record<string, any>);
const totals = (t: Table) => Object.fromEntries(t.columns.map((c, i) => [c.key, t.total![i]])) as Record<string, any>;
const pick = (rows: Record<string, any>[], ...keys: string[]) => rows.map((r) => keys.map((key) => r[key]));
const tax = (o: Record<string, any>) => [o.taxable, o.cgst, o.sgst, o.igst];

const line = (i: Item, qty: string, rate: string) => k.line(i, { qty, seen: { price: i.price, gstRate: rate } });
const gst = (name: string, lines: Body[], total: string, customer: Body = {}, o: Body = {}, branch = k.shop.branchId) =>
  k.make(
    lines,
    { kind: 'gst', seenTotal: total, payments: { cash: total }, seen: { pricesIncludeGst: false, roundBills: false }, customer: Object.keys(customer).length ? { phone: `98765432${10 + phones++}`, gstin: '', placeOfSupply: '', address: 'Lane 1', name: 'Buyer', ...customer } : null, ...o },
    k.owner,
    branch,
  ).then((b) => (bills[name] = b));
const normal = (name: string, branch = k.shop.branchId, kind = 'normal') =>
  k.make([k.line(tea, { seen: { price: tea.price, gstRate: '5' } })], { kind, seenTotal: '10.10', payments: { cash: '10.10' }, seen: { pricesIncludeGst: false, roundBills: false } }, k.owner, branch).then((b) => (bills[name] = b));

/** One of line 1 of the bill comes back, money given. */
async function takeBack(billId: string) {
  const form = await exchangeForm(k, billId, [[1, '1']], []);
  const give = (Number(form.seen.value) - Number(form.seen.lowered)).toFixed(2);
  await post(`/bills/${billId}/returns`, { lines: form.back.lines, reason: 'Not wanted', outsideRules: false, give: 'money', method: 'cash', seen: { value: form.seen.value, lowered: form.seen.lowered, give, returns: form.seen.returns } });
}
const cancel = (name: string, total: string) =>
  post(`/bills/${bills[name]!.id}/cancel`, { reason: 'mistake', money: 'give_back', seenGiveBack: total, method: 'cash' }, 200);
const registered = (branch: string, gstin: string, state: string, scheme = 'regular') =>
  q('update branch set gstin = $2, gst_state_code = $3, gst_scheme = $4 where id = $1', [branch, gstin, state, scheme]);

beforeAll(async () => {
  app = await buildApp();
  k = await billShop(app);
  second = await k.secondBranch();
  third = (await q("insert into branch (shop_id, name, code) values ($1, 'Third', 'TH') returning id", [k.shop.shopId]))[0]!.id as string;
  await q('update branch set gstin = null, gst_state_code = null');
  await q('update shop_settings set prices_include_gst = false, round_bills = false');
  await k.staff('limited', []);
  limitedId = (await q("select id from app_user where user_id = 'limited'"))[0]!.id as string;
  limited = await loginAs(app, 'acme', 'limited');
  offeredBefore = (ok(await k.owner.get('/reports')).reports as Body[]).map((r) => r.key);

  await registered(k.shop.branchId, MINE, '27');
  tea = await k.item('Tea', { price: '10.10', stock: '100', hsn: '1001', gstRate: '5' });
  pot = await k.item('Pot', { price: '1000', stock: '100', hsn: '2002', gstRate: '18' });
  safe = await k.item('Safe', { price: '100000', stock: '10', hsn: '8471', gstRate: '18' });

  // The second branch sells without GST first, and gets its GSTIN after that.
  await normal('seOld1', second);
  await normal('seOld2', second);
  await registered(second, MINE, '27');

  // Last month's two invoices, made first so that their numbers come first; their dates are moved below.
  await gst('lastReturned', [line(pot, '2', '18')], '2360.00', { gstin: '27CCCCC0000C1Z5', name: 'Acme' }); // MN 1
  await gst('lastCancelled', [line(pot, '1', '18')], '1180.00'); // MN 2
  await takeBack(bills.lastReturned!.id); // credit note: 1000 + 90 + 90, with a GSTIN
  await cancel('lastCancelled', '1180.00'); // cancelled this month
  await q('update bill set bill_date = $2 where id = any($1::uuid[])', [[bills.lastReturned!.id, bills.lastCancelled!.id], before]);

  // tea 10.10: tax 0.505 -> 0.51 = cgst 0.26 + sgst 0.25. pot: 90 + 90. Total 10.61 + 1180.
  await gst('two', [line(tea, '1', '5'), line(pot, '1', '18')], '1190.61', { gstin: '27AAAAA0000A1Z5', name: 'Zed Stores' }); // MN 3
  // 3 tea: 30.30, tax 1.515 -> 1.52 = 0.76 + 0.76.
  await gst('small', [line(tea, '3', '5')], '31.82'); // MN 4
  await gst('large', [line(safe, '1', '18')], '118000.00', { placeOfSupply: '29' }); // MN 5: igst 18000
  await gst('away', [line(pot, '1', '18')], '1180.00', { placeOfSupply: '29' }); // MN 6: igst 180
  await gst('awayRegistered', [line(pot, '2', '18')], '2360.00', { gstin: '29DDDDD0000D1Z5', name: 'Far Traders' }); // MN 7: igst 360
  await gst('gone', [line(pot, '1', '18')], '1180.00'); // MN 8, cancelled in the month
  await cancel('gone', '1180.00');
  await gst('partly', [line(pot, '2', '18')], '2360.00'); // MN 9
  await takeBack(bills.partly!.id); // credit note: 1000 + 90 + 90, without a GSTIN
  // An exchange: a pot back (credit note 1000 + 90 + 90), a tea out (a new invoice 10.10 + 0.26 + 0.25).
  await gst('old', [line(pot, '1', '18')], '1180.00'); // MN 10
  await post(`/bills/${bills.old!.id}/exchange`, await exchangeForm(k, bills.old!.id, [[1, '1']], [{ item: tea, rate: '5' }])); // MN 11
  await normal('plain'); // MN N0001
  await gst('there', [line(pot, '1', '18')], '1180.00', {}, {}, second); // SE 1
  await normal('thereNormal', second); // SE N0003

  await registered(third, COMPOSITION, '29', 'composition');
  await normal('supply', third, 'supply');

  // Purchases.
  const supplier = async (name: string, o: Body = {}) => (await post('/suppliers', { name, ...o })).id as string;
  const buy = (supplierId: string, lines: Body[], o: Body) => post('/purchases', { kind: 'purchase', supplierId, billState: 'later', billDate: today, lines, ...o });
  const same = await supplier('Sharma', { gstin: '27EEEEE0000E1Z5', stateCode: '27' });
  const far = await supplier('Faraway', { stateCode: '29' });
  const unknown = await supplier('Nobody');
  // tea 10 x 5.05 = 50.50, GST 2.525 -> 2.53 = 1.27 + 1.26. pot 100, GST 18 = 9 + 9.
  const first = await buy(same, [{ variantId: tea.variant, qty: '10', price: '5.05' }, { variantId: pot.variant, qty: '1', price: '100' }], { billNo: 'A-1', billState: 'has' });
  // 118 with GST is 100 + 18, from another state: IGST.
  await buy(far, [{ variantId: pot.variant, qty: '1', price: '118' }], { pricesWithGst: true });
  // No state: only the total, 36. The tea has no price yet.
  await buy(unknown, [{ variantId: pot.variant, qty: '1', price: '200' }, { variantId: tea.variant, qty: '1', price: null }], { billNo: 'N-7', billState: 'has' });
  // The pot of the first purchase goes back: 118, of which 100 + 9 + 9.
  await post(`/purchases/${first.id}/returns`, { lines: [{ lineNo: 2, qty: '1' }], reason: 'Damaged', settle: 'less' });

  const rent = (await q('select id from expense_category where shop_id = $1 order by name limit 1', [k.shop.shopId]))[0]!.id;
  const expense = (amount: string, o: Body, paid = true) =>
    post('/expenses', { categoryId: rent, costDate: today, amount, gst: null, payee: 'Landlord', payeeBillNo: '', note: '', months: null, pay: paid ? { date: today, parts: [{ way: 'cash', accountId: null, amount }] } : null, ...o });
  await expense('118', { gst: '18', payeeBillNo: 'R-1' });
  await expense('500', {});
  await expense('236', { gst: '36', payeeBillNo: 'R-2' }, false); // not approved yet
});

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe('the GST set', () => {
  it('is offered only to a shop with a GSTIN and to someone with all three rights', async () => {
    expect(offeredBefore).not.toContain('gst');
    const listed = async (c: Client) => (ok(await c.get('/reports')).reports as Body[]).find((r) => r.key === 'gst');
    expect(await listed(k.owner)).toMatchObject({ group: 'GST', choices: ['month', 'gstin'], gstins: [MINE, COMPOSITION] });
    for (const missing of NEEDS) {
      await q('update app_user set perms = $1 where id = $2', [ALL_PERMISSIONS.filter((p) => p !== missing), limitedId]);
      expect(await listed(limited)).toBeUndefined();
      refused(await limited.get(`/reports/gst?month=${month}&gstin=${MINE}`), 'FORBIDDEN');
    }
    await q('update app_user set perms = $1 where id = $2', [NEEDS, limitedId]);
    expect(await listed(limited)).toBeDefined();
  });

  it('adds up: B2B + B2C - credit notes = HSN = by rate, each tax by itself', async () => {
    const a = await report();
    expect(a.tables.map((t) => t.name)).toEqual(NAMES);
    // B2B: 10.10 + 1000 (one bill, two rates) and 2000 to another state.
    expect(tax(totals(table(a, 'B2B')))).toEqual(['3010.10', '90.26', '90.25', '360.00']);
    expect(pick(objects(table(a, 'B2B')), 'gstin', 'number', 'rate', 'taxable', 'cgst', 'sgst', 'igst')).toEqual([
      ['27AAAAA0000A1Z5', bills.two!.number, '5.00', '10.10', '0.26', '0.25', '0.00'],
      ['27AAAAA0000A1Z5', bills.two!.number, '18.00', '1000.00', '90.00', '90.00', '0.00'],
      ['29DDDDD0000D1Z5', bills.awayRegistered!.number, '18.00', '2000.00', '0.00', '0.00', '360.00'],
    ]);
    // B2C by place and rate, then the invoice above 1,00,000 to another state once more, by itself.
    const b2c = objects(table(a, 'B2C'));
    expect(pick(b2c, 'place', 'rate', 'number', 'taxable', 'cgst', 'sgst', 'igst')).toEqual([
      ['27 Maharashtra', '5.00', null, '40.40', '1.02', '1.01', '0.00'],
      ['27 Maharashtra', '18.00', null, '4000.00', '360.00', '360.00', '0.00'],
      ['29 Karnataka', '18.00', null, '101000.00', '0.00', '0.00', '18180.00'],
      ['29 Karnataka', '18.00', bills.large!.number, '100000.00', '0.00', '0.00', '18000.00'],
    ]);
    expect(tax(totals(table(a, 'B2C')))).toEqual(['105040.40', '361.02', '361.01', '18180.00']);
    const notes = objects(table(a, 'Credit notes'));
    expect(pick(notes, 'gstin', 'invoice', 'invoiceDate', 'taxable', 'cgst', 'sgst', 'igst')).toEqual([
      ['27CCCCC0000C1Z5', bills.lastReturned!.number, before, '1000.00', '90.00', '90.00', '0.00'],
      ['', bills.partly!.number, today, '1000.00', '90.00', '90.00', '0.00'],
      ['', bills.old!.number, today, '1000.00', '90.00', '90.00', '0.00'],
    ]);
    expect(tax(totals(table(a, 'Credit notes')))).toEqual(['3000.00', '270.00', '270.00', '0.00']);

    // 3010.10 + 105040.40 - 3000, and so for each tax.
    const net = ['105050.50', '181.28', '181.26', '18540.00'];
    expect(tax(totals(table(a, 'HSN')))).toEqual(net);
    expect(tax(totals(table(a, 'By rate')))).toEqual(net);
    expect(pick(objects(table(a, 'HSN')), 'customers', 'hsn', 'rate', 'unit', 'qty', 'taxable', 'cgst', 'sgst', 'igst')).toEqual([
      ['With GSTIN', '1001', '5.00', 'pcs', '1', '10.10', '0.26', '0.25', '0.00'],
      ['With GSTIN', '2002', '18.00', 'pcs', '2', '2000.00', '0.00', '0.00', '360.00'],
      ['Without GSTIN', '1001', '5.00', 'pcs', '4', '40.40', '1.02', '1.01', '0.00'],
      ['Without GSTIN', '2002', '18.00', 'pcs', '3', '3000.00', '180.00', '180.00', '180.00'],
      ['Without GSTIN', '8471', '18.00', 'pcs', '1', '100000.00', '0.00', '0.00', '18000.00'],
    ]);
    expect(pick(objects(table(a, 'By rate')), 'rate', 'taxable', 'cgst', 'sgst', 'igst')).toEqual([
      ['5.00', '50.50', '1.28', '1.26', '0.00'],
      ['18.00', '105000.00', '180.00', '180.00', '18540.00'],
    ]);
  });

  it('has every number of the month once, and a bill cancelled later in both months', async () => {
    const rows = async (of: string) => {
      const all = objects(table(await report(`month=${of}&gstin=${MINE}`), 'Numbers'));
      return {
        runs: all.filter((r) => r.from !== null).map((r) => [r.from.replace(/\d{4}\//, ''), r.to.replace(/\d{4}\//, ''), r.count]),
        cancelled: pick(all.filter((r) => r.from === null), 'number', 'billDate', 'cancelledOn'),
      };
    };
    expect(await rows(month)).toEqual({
      runs: [
        ['MN/0003', 'MN/0011', 9], ['SE/0001', 'SE/0001', 1], // invoices; two branches, each number once
        ['MN/N0001', 'MN/N0001', 1], ['SE/N0003', 'SE/N0003', 1], // normal bills with the GSTIN only
        ['MN/C0001', 'MN/C0003', 3],
      ],
      cancelled: [[bills.lastCancelled!.number, before, today], [bills.gone!.number, today, today]],
    });
    const last = await report(`month=${before.slice(0, 7)}&gstin=${MINE}`);
    expect(await rows(before.slice(0, 7))).toEqual({ runs: [['MN/0001', 'MN/0002', 2]], cancelled: [[bills.lastCancelled!.number, before, today]] });
    // Last month still has its invoice that was returned, and not the one cancelled.
    expect(pick(objects(table(last, 'B2B')), 'number', 'taxable')).toEqual([[bills.lastReturned!.number, '2000.00']]);
    expect(table(last, 'B2C').rows).toEqual([]);
  });

  it('totals the bills without GST, and fills only sheets 1 and 7 to 11 under composition', async () => {
    const a = await report();
    expect(pick(objects(table(a, 'Bills without GST')), 'document', 'count', 'total')).toEqual([['Bills', 2, '20.20']]);
    const c = await report(`month=${month}&gstin=${COMPOSITION}`);
    expect(c.tables.map((t) => t.name)).toEqual(NAMES);
    for (const name of NAMES.slice(1, 6)) expect([name, table(c, name).rows]).toEqual([name, []]);
    expect(table(c, 'B2B').note).toContain('composition scheme');
    expect(pick(objects(table(c, 'Bills without GST')), 'document', 'count', 'total')).toEqual([['Bills of supply', 1, '10.10']]);
    expect(objects(table(c, 'Numbers')).map((r) => r.count)).toEqual([1]);
    expect(table(c, 'Purchases').rows).toEqual([]);
  });

  it('lists purchases, goods returned and expenses with their GST, and sums it all on the first sheet', async () => {
    const a = await report();
    expect(pick(objects(table(a, 'Purchases')), 'supplier', 'gstin', 'billNo', 'rate', 'taxable', 'cgst', 'sgst', 'igst', 'gst', 'marks')).toEqual([
      ['Sharma', '27EEEEE0000E1Z5', 'A-1', '5.00', '50.50', '1.27', '1.26', '0.00', '2.53', ''],
      ['Sharma', '27EEEEE0000E1Z5', 'A-1', '18.00', '100.00', '9.00', '9.00', '0.00', '18.00', ''],
      ['Faraway', '', '', '18.00', '100.00', '0.00', '0.00', '18.00', '18.00', 'Bill number missing'],
      ['Nobody', '', 'N-7', '5.00', null, null, null, null, null, 'Price missing'],
      ['Nobody', '', 'N-7', '18.00', '200.00', null, null, null, '36.00', 'Supplier state missing'],
    ]);
    expect(pick(objects(table(a, 'Goods returned to suppliers')), 'supplier', 'billNo', 'rate', 'taxable', 'cgst', 'sgst', 'igst', 'gst')).toEqual([
      ['Sharma', 'A-1', '18.00', '100.00', '9.00', '9.00', '0.00', '18.00'],
    ]);
    expect(pick(objects(table(a, 'Expenses with GST')), 'payee', 'billNo', 'amount', 'taxable', 'gst', 'claimed')).toEqual([['Landlord', 'R-1', '118.00', '100.00', '18.00', 'Yes']]);
    expect(table(a, 'Expenses with GST').note).toContain('Not in it: 1 expense that waits for approval, with GST of 36.00.');
    expect(pick(objects(table(a, 'Summary')), 'part', 'taxable', 'cgst', 'sgst', 'igst', 'unsplit', 'gst')).toEqual([
      ['GST invoices', '108050.50', '451.28', '451.26', '18540.00', null, '19442.54'],
      ['Credit notes', '3000.00', '270.00', '270.00', '0.00', null, '540.00'],
      ['Invoices less credit notes', '105050.50', '181.28', '181.26', '18540.00', null, '18902.54'],
      ['Bills without GST', '20.20', null, null, null, null, null],
      // 50.50 + 100 + 100 + 200, and 2.53 + 18 + 18 + 36.
      ['Purchases', '450.50', '10.27', '10.26', '18.00', '36.00', '74.53'],
      ['Goods returned to suppliers', '100.00', '9.00', '9.00', '0.00', '0.00', '18.00'],
      ['Expenses with GST', '100.00', null, null, null, '18.00', '18.00'],
    ]);
    expect(table(a, 'Summary').note).toContain('accountant decides');
    expect(a.summary[0]).toMatchObject({ label: 'GSTIN', value: MINE });
    const file = await workbook(a.tables);
    expect(file.subarray(0, 2).toString()).toBe('PK');
  });

  it('leaves out branches the person may not see, and says that it is not complete', async () => {
    await q('update app_user set perms = $1 where id = $2', [NEEDS, limitedId]);
    const a = await report(`month=${month}&gstin=${MINE}`, limited);
    expect(objects(table(a, 'Numbers')).filter((r) => String(r.from ?? '').startsWith('SE/'))).toEqual([]);
    expect(a.branches).toBe((await q('select name from branch where id = $1', [k.shop.branchId]))[0]!.name);
    expect(totals(table(a, 'By rate')).taxable).toBe('104050.50'); // without the second branch's 1000
    for (const t of a.tables) expect(t.note).toContain('Not complete');
    for (const t of (await report()).tables) expect(t.note ?? '').not.toContain('Not complete');
  });

  it('takes a return off in full, also when something was let go on the bill', async () => {
    const without = totals(table(await report(), 'Bills without GST')).total;
    const sold = await k.make([k.line(tea, { seen: { price: tea.price, gstRate: '5' } })], { kind: 'normal', seenTotal: '10.10', payments: { cash: '9.10' }, letGo: { note: '' }, seen: { pricesIncludeGst: false, roundBills: false } });
    await takeBack(sold.id as string);
    const invoice = await k.make([line(pot, '1', '18')], { kind: 'gst', seenTotal: '1180.00', payments: { cash: '1175' }, letGo: { note: '' }, seen: { pricesIncludeGst: false, roundBills: false }, customer: null });
    await takeBack(invoice.id as string);
    const a = await report();
    expect(totals(table(a, 'Bills without GST')).total).toBe(without);
    expect(objects(table(a, 'Credit notes')).at(-1)).toMatchObject({ value: '1180.00', taxable: '1000.00' });
  });
});
