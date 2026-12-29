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

// A day's pay, and with the expenses (1,000 and a repair) what was paid out in all.
const PAY = '47913';
const PAY_AND_EXPENSE = '115032'; // with the repair of an asset, below
// What a piece cost, what the 3 left of 5 are worth, and the profit on the one sold at 90,000.
const COST = ['38117', '114351', '51883', '41117'];
const PRICE_BOUGHT = '29311';
const OWED = '58622'; // 2 of them: what the supplier is owed
// An asset bought on credit, and what a repair of it cost.
const ASSET_PRICE = '73331';
const REPAIR = '66119';

let app: App;
let k: Kit;
let manager: Client;
let costless: Client;
let personId: string;
let earned: string; // what the shop really earned, from which pay could be worked out

// Balances, which suppliers.financial shows: the dashboard's card, the dues report and the purchases.
const OWED_THERE = ['card dues', 'suppliers-dues', 'suppliers-dues file', 'page /purchases/search', 'page purchase'];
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
  // The pages of assets, and the purchases.
  for (const url of ['/assets', '/assets/tiles', '/purchases/search']) {
    const r = url === '/purchases/search' ? await c.post(url, {}, k.at()) : await c.get(url);
    if (r.statusCode === 403) continue;
    const body = ok(r);
    out.push([`page ${url}`, r.body]);
    for (const a of (body.assets as Body[] | undefined) ?? []) out.push([`page asset`, JSON.stringify(ok(await c.get(`/assets/${a.id}`)))]);
    for (const p of (body.rows as Body[] | undefined) ?? []) out.push([`page purchase`, JSON.stringify(ok(await c.get(`/purchases/${p.id}`)))]);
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

  // For own use: bought, one sent back, one used.
  const roll = await k.item('Zzroll', { price: '0', stock: null, ownUse: true, variant: { costPrice: '41117' } });
  const other = (await post('/suppliers', { name: 'Other Co', contact: '', phone: '', gstin: '', stateCode: '', address: '', daysToPay: null, note: '' })).id;
  const rolls = await post('/purchases', { ...purchase('41117'), supplierId: other, billNo: 'B-2', lines: [{ variantId: roll.variant, qty: '3', inPieces: false, price: '41117' }] });
  await post(`/purchases/${rolls.id}/returns`, { lines: [{ lineNo: 1, qty: '1', inPieces: false }], settle: 'less', valueOff: '0', reason: 'Bad', note: '' });
  await post('/consumables/use', { variantId: roll.variant, qty: '1', inPieces: false, notes: '' }, 200);

  const [category] = await q('select id from expense_category where shop_id = $1 order by sort_order limit 1', [k.shop.shopId]);
  await post('/expenses', { categoryId: category!.id, costDate: today, amount: '1000', gst: null, payee: '', payeeBillNo: '', note: '', months: null, pay: { date: today, parts: [{ way: 'cash', accountId: null, amount: '1000' }] } });
  personId = (await post('/people', { name: 'Zubin', branchId: k.shop.branchId, firstDay: today, rate: { kind: 'daily', amount: PAY, daysOff: '0', holidaysPaid: false } })).id as string;
  ok(await k.owner.post('/attendance/fill', { date: today, mark: 'present' }, k.at()));
  const next = ok(await k.owner.get(`/pay/people/${personId}/next`));
  await post(`/pay/people/${personId}/payslips`, { seen: next.seen, lines: [], takeBack: '0', early: true });

  // Assets: one bought on credit, given to someone, repaired; one sold.
  const assetsBought = await post('/assets/buy', { newSupplier: { name: 'Cool House' }, billNo: '', billState: 'later', billDate: today, assets: [{ name: 'Zzfridge', price: ASSET_PRICE, gstRate: '18' }, { name: 'Zzphone', price: '100', gstRate: '18' }] });
  const [fridge, phone] = assetsBought.assets as Body[];
  const version = async (id: string) => (await q('select version from asset where id = $1', [id]))[0]!.version;
  const paid = { requestKey: randomUUID(), categoryId: category!.id, costDate: today, amount: REPAIR, pay: { date: today, parts: [{ way: 'cash', accountId: null, amount: REPAIR }] } };
  await post(`/assets/${fridge!.id}/jobs`, { kind: 'repair', sentOn: today, backOn: today, problem: 'Zzfridge leaks', expense: paid });
  await post(`/assets/${fridge!.id}/step`, { version: await version(fridge!.id), to: 'person', onDay: today, personId }, 204);
  await post(`/assets/${phone!.id}/sell`, { version: await version(phone!.id), onDay: today, amount: '40', way: 'cash', lastCountAt: null });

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
    expect(where(shown, OWED).filter((name) => !OWED_THERE.includes(name))).toEqual([]);
  });

  it('never names a product for own use to a person without the consumables rights', async () => {
    const storeman = await k.staff('storeman', without('consumables.view', 'consumables.reports'));
    // A purchase is a paper: whoever may open it reads all its lines, also those of own use.
    expect(where(await shownTo(storeman), 'Zzroll').filter((name) => name !== 'page purchase')).toEqual([]);
    expect(where(await shownTo(k.owner), 'Zzroll')).toEqual(expect.arrayContaining(['stock-used', 'stock-used file', 'stock-movements', 'suppliers-products', 'activity']));
  });

  it('gives no price of an asset without items.cost, and no repair cost without it or expense.view', async () => {
    const all = await shownTo(k.owner);
    expect(where(all, ASSET_PRICE)).toEqual(expect.arrayContaining(['assets-register', 'assets-register file', 'page /assets', 'page asset']));
    expect(where(all, REPAIR)).toEqual(expect.arrayContaining(['assets-repairs', 'assets-repairs file', 'page asset']));
    const ofAssets = (names: string[]) => names.filter((n) => /^(assets-|page \/assets|page asset|card assets)/.test(n));
    // What is owed for it is money, not a price: only where suppliers.financial shows balances.
    const shown = await shownTo(costless);
    expect(where(shown, ASSET_PRICE).filter((name) => !OWED_THERE.includes(name))).toEqual([]);
    expect(ofAssets(where(shown, REPAIR))).toEqual([]);
    for (const [name, text] of shown) if (name === 'page purchase') expect(text).not.toMatch(/"(price|net|gst|total)":/);
    const clerk = await k.staff('noexpense', without('expense.view'));
    expect(ofAssets(where(await shownTo(clerk), REPAIR))).toEqual([]);
  });

  it('names no asset to a person without the assets rights', async () => {
    const outsider = await k.staff('outsider', without('assets.view', 'assets.reports'));
    const shown = await shownTo(outsider);
    for (const name of ['Zzfridge', 'Zzphone']) expect(shown.filter(([, text]) => text.includes(name)).map(([from]) => from), name).toEqual([]);
    expect((await shownTo(k.owner)).filter(([, text]) => text.includes('Zzfridge')).map(([from]) => from)).toEqual(expect.arrayContaining(['assets-given', 'activity', 'page purchase']));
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
