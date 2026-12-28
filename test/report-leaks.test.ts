// Nothing anyone is shown gives away pay or a cost they may not see: every dashboard card, every report they may open,
// its file, and the activity log. The lists are looped over, so that a new card or report is covered too.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { CARDS } from '../src/shared/dashboard-schemas.ts';
import { ALL_PERMISSIONS, type PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, type Body, type Kit } from './bill-kit.ts';
import type { Client } from './helpers.ts';

const today = todayIn('Asia/Kolkata');
const month = today.slice(0, 7);
const PERIOD = `from=${month}-01&to=${today}`;

// A day's pay, and with the one expense of 1,000 what was paid out in all.
const PAY = '47913';
const PAY_AND_EXPENSE = '48913';
// What a piece cost, what the 3 left of 5 are worth, and the profit on the one sold at 90,000.
const COST = ['38117', '114351', '51883'];
const PRICE_BOUGHT = '29311';
const OWED = '58622'; // 2 of them: what the supplier is owed

let app: App;
let k: Kit;
let manager: Client;
let costless: Client;
let personId: string;
let earned: string; // what the shop really earned, from which pay could be worked out

const without = (...keys: PermissionKey[]) => ALL_PERMISSIONS.filter((p) => !keys.includes(p));
const post = async (url: string, body: Body, status = 201) => ok(await k.owner.post(url, { requestKey: randomUUID(), ...body }, k.at()), status);
const has = (text: string, figure: string) => new RegExp(`(?<![0-9a-f.])${figure}(?![0-9a-f])`).test(text.replaceAll(',', ''));

function unzipped(file: Buffer): string {
  const path = join(tmpdir(), `leak-${randomUUID()}.xlsx`);
  writeFileSync(path, file);
  try {
    return execFileSync('unzip', ['-p', path], { encoding: 'utf8', maxBuffer: 1 << 28 });
  } finally {
    rmSync(path);
  }
}

/** Everything this person can be shown, by where it came from. */
async function shownTo(c: Client): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const card of CARDS) {
    const r = await c.get(`/dashboard/${card}?${PERIOD}`);
    if (r.statusCode === 403) continue;
    expect(r.statusCode, `${card} ${r.body}`).toBe(200);
    out.push([`card ${card}`, r.body]);
  }
  const reports = ok(await c.get('/reports')).reports as { key: string; gstins?: string[] }[];
  expect(reports.length).toBeGreaterThan(0);
  for (const { key, gstins } of reports) {
    const query = `${PERIOD}&month=${month}${gstins ? `&gstin=${gstins[0]}` : ''}`;
    out.push([key, JSON.stringify(ok(await c.get(`/reports/${key}?${query}`)))]);
    const file = await c.get(`/reports/${key}/file?${query}`);
    expect(file.statusCode, `${key} ${file.body}`).toBe(200);
    out.push([`${key} file`, unzipped(file.rawPayload)]);
  }
  const log = ok(await c.get('/activity'));
  expect(log.next).toBeNull();
  out.push(['activity', JSON.stringify(log)]);
  return out;
}
const where = (shown: [string, string][], figure: string) => shown.filter(([, text]) => has(text, figure)).map(([name]) => name);

beforeAll(async () => {
  app = await buildApp();
  k = await billShop(app);
  await q("update branch set gstin = '27AAPFU0939F1ZV', gst_state_code = '27' where id = $1", [k.shop.branchId]);
  manager = await k.staff('manager', without('salary.view', 'salary.edit', 'salary.pay'));
  // dashboard.profit is the right to see "cost of goods", so it goes with items.cost here.
  costless = await k.staff('costless', without('items.cost', 'dashboard.profit'));

  const jam = await k.item('Jam', { price: '90000', stock: '5', variant: { costPrice: COST[0] } });
  await k.make([k.line(jam)]);
  const reason = (await q('select id from stock_reason where shop_id = $1 limit 1', [k.shop.shopId]))[0]!.id;
  await post('/stock/out', { variantId: jam.variant, qty: '1', inPieces: false, reasonId: reason, isLoss: true, notes: '' }, 200);

  const honey = await k.item('Honey', { stock: null });
  const supplierId = (await post('/suppliers', { name: 'Supply Co', contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: 0, note: '' })).id;
  const purchase = (price: string) => ({ kind: 'purchase', supplierId, billNo: 'B-1', billState: 'has', billDate: today, pricesWithGst: false, typedAnyway: true, lines: [{ variantId: honey.variant, qty: '2', inPieces: false, price }], note: '' });
  const bought = await post('/purchases', purchase('29000'));
  // A corrected price, which the log tells of.
  ok(await k.owner.put(`/purchases/${bought.id}`, { requestKey: randomUUID(), version: 1, ...purchase(PRICE_BOUGHT) }, k.at()));

  const [category] = await q('select id from expense_category where shop_id = $1 order by sort_order limit 1', [k.shop.shopId]);
  await post('/expenses', { categoryId: category!.id, costDate: today, amount: '1000', gst: null, payee: '', payeeBillNo: '', note: '', months: null, pay: { date: today, parts: [{ way: 'cash', accountId: null, amount: '1000' }] } });
  personId = (await post('/people', { name: 'Zubin', branchId: k.shop.branchId, firstDay: today, rate: { kind: 'daily', amount: PAY, daysOff: '0', holidaysPaid: false } })).id as string;
  ok(await k.owner.post('/attendance/fill', { date: today, mark: 'present' }, k.at()));
  const next = ok(await k.owner.get(`/pay/people/${personId}/next`));
  await post(`/pay/people/${personId}/payslips`, { seen: next.seen, lines: [], takeBack: '0', early: true });

  const t = ok(await k.owner.get(`/reports/profit-earned?${PERIOD}`)).tables[0];
  earned = String(t.total[t.columns.findIndex((c: Body) => c.key === 'earned')]).replace(/^-|\.00$/g, '');
});

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe('what is shown', () => {
  it('holds every figure looked for, for the owner', async () => {
    const shown = await shownTo(k.owner);
    for (const figure of [PAY, earned, ...COST, OWED]) {
      expect(where(shown, figure), figure).not.toEqual([]);
    }
  });

  it('never gives a person without items.cost a cost or a price', async () => {
    const shown = await shownTo(costless);
    for (const figure of [...COST, PRICE_BOUGHT]) expect(where(shown, figure), figure).toEqual([]);
    // What is owed is money, not a price: only where suppliers.financial shows balances.
    expect(where(shown, OWED).filter((name) => !['card dues', 'suppliers-dues', 'suppliers-dues file'].includes(name))).toEqual([]);
  });

  it('never gives a person without salary.view the pay', async () => {
    const shown = await shownTo(manager);
    for (const figure of [PAY, PAY_AND_EXPENSE, earned]) expect(where(shown, figure), figure).toEqual([]);
  });

  it('shows pay that was paid out only as the cash book does, without a name', async () => {
    await post(`/pay/people/${personId}/payments`, { kind: 'pay', amount: PAY, date: today, parts: [{ way: 'cash', accountId: null, amount: PAY }] });
    const shown = await shownTo(manager);
    // The money left the drawer, so the money reports have the line, as the cash book does (without whose it is).
    const money = ['money-day', 'money-day file', 'money-flow', 'money-flow file'];
    for (const figure of [PAY, PAY_AND_EXPENSE, earned]) expect(where(shown, figure).filter((name) => !money.includes(name)), figure).toEqual([]);
    for (const figure of [PAY, PAY_AND_EXPENSE]) expect(where(shown, figure), figure).toContain('money-day');
    for (const [name, text] of shown) if (money.includes(name)) expect(text, name).not.toContain('Zubin');
  });
});
