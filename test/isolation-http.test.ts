import { createHash, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { RouteOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { config } from '../src/config.ts';
import { closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { activityLog, branch } from '../src/db/schema.ts';
import { parseMoney } from '../src/shared/decimal.ts';
import { CARDS } from '../src/shared/dashboard-schemas.ts';
import type { ErrorCode } from '../src/shared/errors.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import {
  OWNER_PASSWORD,
  asSuperuser,
  loginAs,
  resetDb,
  seedShop,
  seedStaff,
  type Client,
  type Reply,
} from './helpers.ts';

// Shop A's people act on the routes. Shop B is the victim: every id and every value below is its own.
type Run = 'owner' | 'manager';
type Victim = 'branch' | 'owner' | 'staff' | 'product' | 'variant' | 'batch' | 'list' | 'unit' | 'reason' | 'customer' | 'entry' | 'bill' | 'billNumber' | 'return' | 'expense' | 'expenseCategory' | 'account' | 'cashLine' | 'bankCheck' | 'supplier' | 'purchase' | 'supplierPayment' | 'supplierReturn' | 'person' | 'payslip' | 'paySettled' | 'staffPayment' | 'letGo' | 'asset' | 'assetCategory' | 'assetJob' | 'assetSale' | 'use' | 'chat';

type Case = {
  route: string;
  // Tells apart several cases on one route. Keeps test names unique.
  label?: string;
  runs: Run[];
  // Set when the case sends shop B's id (in the path, the body or a header). That id must be refused like an unknown one.
  victim?: Victim;
  status: number;
  code?: ErrorCode;
  send: (client: Client, run: Run, id: string) => Promise<Reply>;
};

const BOTH: Run[] = ['owner', 'manager'];
// Routes whose parameter names no record, so nothing in them can name another shop's row. Only these may lack a victim case.
// POST /lists/:kind takes a kind (categories, units or reasons), not an id.
// A count's number is one of the own branch's, so it names no record of another.
const NAMES_NO_RECORD = ['POST /lists/:kind', 'GET /cashbook/counts/:no', 'POST /cashbook/counts/:no/note'];
const OWNER_ONLY: Run[] = ['owner'];
const MANAGER_PERMISSIONS: PermissionKey[] = [
  'ai.use',
  'consumables.view',
  'consumables.issue',
  'consumables.adjust',
  'reports.view',
  'reports.export',
  'store.settings',
  'store.status',
  'staff.manage',
  'stock.view',
  'items.create',
  'items.edit',
  'items.delete',
  'stock.in',
  'stock.out',
  'stock.expiry',
  'activity.view',
  'customers.view',
  'customers.edit',
  'credit.receive',
  'credit.manage',
  'bill.create',
  'bill.history',
  'bill.return',
  'bill.cancel',
  'cashbook.view',
  'cashbook.entry',
  'cashbook.close',
  'cashbook.bank',
  'expense.view',
  'expense.create',
  'expense.pay',
  'expense.cancel',
  'store.lists',
  'suppliers.view',
  'suppliers.create',
  'suppliers.edit',
  'suppliers.status',
  'suppliers.financial',
  'purchases.create',
  'purchases.pay',
  'items.cost',
  'salary.view',
  'salary.edit',
  'salary.pay',
  'advance.approve',
  'attendance.view',
  'attendance.edit',
  'dashboard.view',
  'assets.view',
  'assets.create',
  'assets.edit',
  'assets.delete',
  'assets.assign',
  'assets.maintain',
];
const LOGO = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Shop B's logo. Its bytes differ from shop A's, so a response carrying them can only come from shop B.
const VICTIM_LOGO = Buffer.concat([PNG_SIGNATURE, Buffer.from('victim-logo-bytes-7Q4X')]);
const PASSWORD_BODY = 'hijacked-pw-1';
// Shop B's photo: its bytes must not come back to shop A, in the body or as a raw payload.
const VICTIM_PHOTO = Buffer.concat([PNG_SIGNATURE, Buffer.from('victim-photo-bytes-3Z9K')]);
// A request key that shop B and shop A both store. Shop A's repeat must replay shop A's answer, never shop B's.
const VICTIM_REQUEST_KEY = randomUUID();
const VICTIM_REPLY = randomUUID();
const A_REPLY = randomUUID();
// A valid product body: the product routes refuse after validation, so a refusal needs a body that passes it.
const productBody = (extra: Record<string, unknown> = {}) => ({
  name: 'Hijacked',
  categoryId: null,
  unitId: aPcsUnit,
  hsn: '',
  gstRate: '5',
  tracksExpiry: false,
  lowStockLevel: null,
  packSize: null,
  pieceUnitId: null,
  optionNames: [],
  details: [],
  variants: [{ optionValues: [], price: '1', piecePrice: null, barcode: '' }],
  ...extra,
});

const VICTIM_PHONE = '9765432108';
const VICTIM_BARCODE = '00990011';
const billFor = (variantId: string) => ({
  requestKey: randomUUID(),
  kind: 'normal',
  lines: [{ variantId, inPieces: false, qty: '1', discount: null, seen: { price: '10', gstRate: '0' } }],
  discount: null,
  customer: null,
  payments: { cash: '10' },
  seenTotal: '10',
  seen: { pricesIncludeGst: true, roundBills: true },
});
const returnFor = () => ({
  requestKey: randomUUID(),
  lines: [{ lineNo: 1, qty: '1', sellable: true }],
  give: 'money',
  method: 'cash',
  outsideRules: false,
  seen: { value: '1', lowered: '0', give: '1', returns: 0 },
});
// A customer of shop A, for sending shop B's entry under a customer of one's own.
let aCustomerId = '';

const SHOP_B = {
  slug: 'marigold-harbour',
  name: 'Marigold Harbour Works',
  tagline: 'Sweets from the far quay',
  branchName: 'Harbour Lane Outlet',
  branchCode: 'QZX',
  address: '14 Tidewater Quay Road',
  phone: '9123456780',
  gstin: '19ABCDE1234F1Z5',
  ownerName: 'Quillon Varga',
  ownerUserId: 'quillon.varga',
  staffName: 'Ysolde Penrose',
  staffUserId: 'ysolde.penrose',
  logNote: 'Sentinel ledger 7Q4X',
};

// A well-formed exchange, of a variant that does not exist.
const exchangeFor = () => ({
  requestKey: randomUUID(),
  back: { lines: [{ lineNo: 1, qty: '1', sellable: true }], outsideRules: false },
  bill: {
    kind: 'normal',
    lines: [{ variantId: randomUUID(), inPieces: false, qty: '1', discount: null, seen: { price: '1', gstRate: '0' } }],
    discount: null,
    customer: null,
    payments: {},
    seenTotal: '1',
    seen: { pricesIncludeGst: true, roundBills: true },
  },
  rest: { give: null },
  seen: { value: '1', lowered: '0', used: '1', give: '0', returns: 0 },
});

const staffPayFor = () => ({ requestKey: randomUUID(), kind: 'advance', date: '2026-01-05', amount: '1', parts: [{ way: 'cash', accountId: null, amount: '1' }] });
const expenseFor = (categoryId: string) => ({ requestKey: randomUUID(), categoryId, costDate: '2026-01-05', amount: '1', pay: null });
const expenseUndo = () => ({ requestKey: randomUUID(), version: 1, reason: 'x' });

// Shop A's own bank account.
let aAccountId = '';
const inA = () => ({ 'x-branch-id': aBranchId });
// A product of shop A's own, so that a purchase with shop B's supplier gets as far as the supplier.
let aVariantId = '';
const purchaseFor = (variantId: string, supplierId?: string) => ({
  requestKey: randomUUID(),
  ...(supplierId === undefined ? { kind: 'made' } : { kind: 'purchase', supplierId, billState: 'later' }),
  billDate: '2026-01-05',
  lines: [{ variantId, qty: '1' }],
});
const changeFor = () => ({ ...purchaseFor(randomUUID()), version: 1 });
const cancelFor = () => ({ requestKey: randomUUID(), version: 1, reason: 'x' });
const goodsBackFor = () => ({ requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1' }], reason: 'x', settle: 'less' });
const onReturnFor = {
  arrived: () => ({ requestKey: randomUUID(), lines: [{ lineNo: 1, qty: '1' }] }),
  'given-up': () => ({ requestKey: randomUUID(), settle: 'less' }),
  undo: () => ({ requestKey: randomUUID(), reason: 'x' }),
};
const aDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const paymentFor = () => ({ requestKey: randomUUID(), amount: '1', date: aDay(), parts: [{ way: 'cash', accountId: null, amount: '1' }] });
const moneyFor = (accountId: string | null) => ({ requestKey: randomUUID(), kind: 'owner_in', amount: '1', accountId, date: aDay() });
const moveFor = (to: Record<string, string>) => ({ requestKey: randomUUID(), from: { branchId: aBranchId }, to, amount: '1', date: aDay() });
const countFor = () => ({ requestKey: randomUUID(), counted: '1', openedAt: new Date().toISOString() });

// Shop A's own asset, so that shop B's person can be sent to it.
let aAssetId = '';
const assetFor = (extra: Record<string, unknown> = {}) => ({ requestKey: randomUUID(), branchId: aBranchId, name: 'Own thing', ...extra });
const assetStepFor = (extra: Record<string, unknown> = {}) => ({ requestKey: randomUUID(), version: 1, to: 'broken', onDay: aDay(), ...extra });
const personFor = (extra: Record<string, unknown>) => ({ requestKey: randomUUID(), name: 'Hand', branchId: aBranchId, firstDay: '2026-01-01', ...extra });
const attendanceFor = (personId: string) => ({ date: '2026-01-05', marks: [{ personId, mark: 'off', was: null }] });

// A year up to today, so that whatever shop B has would be in it.
const PERIOD = () => `from=${new Date(Date.now() - 364 * 86_400_000).toISOString().slice(0, 10)}&to=${aDay()}`;

// Every route with access "shop" needs at least one case here. A missing route fails the coverage test, and so does a case with no route.
const CASES: Case[] = [
  { route: 'GET /me', runs: BOTH, status: 200, send: (c) => c.get('/me') },
  { route: 'PUT /me/dashboard', runs: BOTH, status: 200, send: (c) => c.put('/me/dashboard', { hidden: ['days'], order: ['dues'] }) },
  ...CARDS.map((card): Case => ({ route: 'GET /dashboard/:card', label: card, runs: card === 'earned' ? OWNER_ONLY : BOTH, status: 200, send: (c) => c.get(`/dashboard/${card}?${PERIOD()}`) })),
  { route: 'GET /dashboard/:card', label: 'B branch', runs: BOTH, victim: 'branch', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/dashboard/figures?${PERIOD()}&branch=${id}`) },
  { route: 'GET /reports', runs: BOTH, status: 200, send: (c) => c.get('/reports') },
  { route: 'GET /reports/:key', runs: BOTH, status: 200, send: (c) => c.get('/reports/sales-bills') },
  { route: 'GET /reports/:key', label: 'B branch', runs: BOTH, victim: 'branch', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/reports/sales-bills?branch=${id}`) },
  { route: 'GET /reports/:key/file', runs: BOTH, status: 200, send: (c) => c.get('/reports/sales-bills/file') },
  { route: 'GET /reports/:key/file', label: 'B branch', runs: BOTH, victim: 'branch', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/reports/sales-bills/file?branch=${id}`) },
  { route: 'GET /ai/chats', runs: BOTH, status: 200, send: (c) => c.get('/ai/chats') },
  { route: 'GET /ai/chats/:id', label: 'B chat', runs: BOTH, victim: 'chat', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/ai/chats/${id}`) },
  { route: 'DELETE /ai/chats/:id', label: 'B chat', runs: BOTH, victim: 'chat', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.del(`/ai/chats/${id}`) },
  // Refused before anything is asked of Claude. test/ai.test.ts has the answers.
  { route: 'POST /ai/ask', label: 'B chat', runs: BOTH, victim: 'chat', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/ai/ask', { chatId: id, question: 'x' }, { 'x-branch-id': aBranchId }) },
  { route: 'GET /activity', runs: BOTH, status: 200, send: (c) => c.get('/activity') },
  { route: 'GET /activity', label: 'B person', runs: BOTH, status: 200, send: (c) => c.get(`/activity?person=${victimIds.staff}`) },
  { route: 'GET /activity', label: 'B branch', runs: BOTH, victim: 'branch', status: 403, code: 'BRANCH_NOT_ALLOWED', send: (c, _run, id) => c.get(`/activity?branch=${id}`) },
  {
    route: 'POST /me/password',
    runs: BOTH,
    status: 204,
    send: (c, run) => c.post('/me/password', { current: OWNER_PASSWORD, next: `changed-${run}-pw` }),
  },
  { route: 'PATCH /shop', runs: BOTH, status: 200, send: (c) => c.patch('/shop', { name: 'Renamed Shop A' }) },
  { route: 'PUT /shop/logo', runs: BOTH, status: 200, send: (c) => c.put('/shop/logo', LOGO, { 'content-type': 'image/png' }) },
  { route: 'DELETE /shop/logo', runs: BOTH, status: 200, send: (c) => c.del('/shop/logo') },
  { route: 'GET /branches', runs: BOTH, status: 200, send: (c) => c.get('/branches') },
  { route: 'POST /branches', runs: OWNER_ONLY, status: 201, send: (c) => c.post('/branches', { name: 'Second Counter', code: 'SC', address: '', phone: '' }) },
  {
    route: 'PATCH /branches/:id',
    runs: BOTH,
    victim: 'branch',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/branches/${id}`, { name: 'Hijacked' }),
  },
  {
    route: 'POST /branches/:id/archive',
    runs: OWNER_ONLY,
    victim: 'branch',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/branches/${id}/archive`, { archived: true }),
  },
  {
    route: 'POST /branch/status',
    runs: BOTH,
    victim: 'branch',
    status: 403,
    code: 'BRANCH_NOT_ALLOWED',
    send: (c, _run, id) => c.post('/branch/status', { isOpen: false }, { 'x-branch-id': id }),
  },
  { route: 'GET /staff', runs: BOTH, status: 200, send: (c) => c.get('/staff') },
  {
    route: 'POST /staff',
    runs: BOTH,
    victim: 'branch',
    status: 403,
    code: 'BRANCH_NOT_ALLOWED',
    send: (c, run, id) =>
      c.post('/staff', { userId: `hire.${run}`, name: 'New Hire', password: OWNER_PASSWORD, permissions: [], branchIds: [id] }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'B owner, name',
    runs: BOTH,
    victim: 'owner',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/staff/${id}`, { name: 'Hijacked' }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'B owner, password',
    runs: BOTH,
    victim: 'owner',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/staff/${id}`, { password: PASSWORD_BODY }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'B staff, name',
    runs: BOTH,
    victim: 'staff',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/staff/${id}`, { name: 'Hijacked' }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'B staff, password',
    runs: BOTH,
    victim: 'staff',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/staff/${id}`, { password: PASSWORD_BODY }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'B staff, name and password',
    runs: BOTH,
    victim: 'staff',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/staff/${id}`, { name: 'Hijacked', password: PASSWORD_BODY }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'B staff, B branch in branchIds',
    runs: BOTH,
    victim: 'branch',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/staff/${victimIds.staff}`, { branchIds: [id] }),
  },
  {
    route: 'PATCH /staff/:id',
    label: 'A staff, B branch in branchIds',
    runs: BOTH,
    victim: 'branch',
    status: 403,
    code: 'BRANCH_NOT_ALLOWED',
    send: (c, _run, id) => c.patch(`/staff/${helperId}`, { branchIds: [id] }),
  },
  {
    route: 'POST /staff/:id/archive',
    label: 'B staff',
    runs: OWNER_ONLY,
    victim: 'staff',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/staff/${id}/archive`, { archived: true }),
  },
  {
    route: 'POST /staff/:id/archive',
    label: 'B owner',
    runs: OWNER_ONLY,
    victim: 'owner',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/staff/${id}/archive`, { archived: true }),
  },
  {
    route: 'DELETE /staff/:id',
    label: 'B staff',
    runs: OWNER_ONLY,
    victim: 'staff',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/staff/${id}`),
  },
  {
    route: 'DELETE /staff/:id',
    label: 'B owner',
    runs: OWNER_ONLY,
    victim: 'owner',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/staff/${id}`),
  },
  {
    route: 'POST /products',
    runs: BOTH,
    victim: 'branch',
    status: 403,
    code: 'BRANCH_NOT_ALLOWED',
    send: (c, _run, id) => c.post('/products', productBody({ requestKey: randomUUID() }), { 'x-branch-id': id }),
  },
  {
    route: 'GET /products',
    runs: BOTH,
    status: 200,
    send: (c) => c.get('/products?sort=name&offset=0&search=Victim', { 'x-branch-id': aBranchId }),
  },
  { route: 'GET /products/summary', runs: BOTH, status: 200, send: (c) => c.get('/products/summary', { 'x-branch-id': aBranchId }) },
  {
    route: 'GET /product-details/labels',
    runs: BOTH,
    status: 200,
    send: (c) => c.get('/product-details/labels', { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /products/:id',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/products/${id}`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'PUT /products/:id',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put(`/products/${id}`, productBody({ version: 0 }), { 'x-branch-id': aBranchId }),
  },
  {
    route: 'DELETE /products/:id',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/products/${id}`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /stock/in',
    runs: BOTH,
    victim: 'variant',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) =>
      c.post('/stock/in', { requestKey: randomUUID(), variantId: id, qty: '1', inPieces: false, expiryDate: null, source: '', notes: '' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /stock/out',
    runs: BOTH,
    victim: 'variant',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) =>
      c.post('/stock/out', { requestKey: randomUUID(), variantId: id, qty: '1', inPieces: false, reasonId: randomUUID(), isLoss: false, notes: '' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /stock/shortage/clear',
    runs: BOTH,
    victim: 'variant',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: id, notes: '', seen: { packs: '0', loose: '0' } }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /products/:id/batches',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/products/${id}/batches`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /products/:id/history',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/products/${id}/history`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'PATCH /stock/batches/:id',
    runs: BOTH,
    victim: 'batch',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/stock/batches/${id}`, { version: 1, expiryDate: '2027-06-01' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /stock/batches/:id/write-off',
    runs: BOTH,
    victim: 'batch',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/stock/batches/${id}/write-off`, { version: 1 }, { 'x-branch-id': aBranchId }),
  },
  ...(['use', 'put-back', 'count', 'uses'] as const).map((what): Case => ({
    route: what === 'use' ? 'POST /consumables/use' : what === 'put-back' ? 'POST /stock/uses/:id/put-back' : what === 'count' ? 'POST /consumables/count' : 'GET /consumables/uses',
    ...(what === 'uses' ? { label: 'B variant' } : {}),
    runs: BOTH,
    victim: what === 'put-back' ? 'use' : 'variant',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => {
      const at = { 'x-branch-id': aBranchId };
      if (what === 'use') return c.post('/consumables/use', { requestKey: randomUUID(), variantId: id, qty: '1', inPieces: false, notes: '' }, at);
      if (what === 'put-back') return c.post(`/stock/uses/${id}/put-back`, { requestKey: randomUUID(), qty: '1', notes: '' }, at);
      if (what === 'count') return c.post('/consumables/count', { requestKey: randomUUID(), lines: [{ variantId: id, seen: { packs: '0', loose: '0' }, found: { packs: '1', loose: '0' } }] }, at);
      return c.get(`/consumables/uses?variantId=${id}`, at);
    },
  })),
  { route: 'GET /consumables/count', runs: BOTH, status: 200, send: (c) => c.get('/consumables/count', { 'x-branch-id': aBranchId }) },
  { route: 'GET /consumables/uses', runs: BOTH, status: 200, send: (c) => c.get('/consumables/uses', { 'x-branch-id': aBranchId }) },
  { route: 'GET /lists', runs: BOTH, status: 200, send: (c) => c.get('/lists') },
  { route: 'POST /lists/:kind', runs: OWNER_ONLY, status: 201, send: (c) => c.post('/lists/categories', { name: 'Hijacked' }) },
  {
    route: 'PATCH /lists/:kind/:id',
    label: 'B category',
    runs: OWNER_ONLY,
    victim: 'list',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/lists/categories/${id}`, { name: 'Hijacked' }),
  },
  {
    route: 'DELETE /lists/:kind/:id',
    label: 'B category',
    runs: OWNER_ONLY,
    victim: 'list',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/lists/categories/${id}`),
  },
  {
    route: 'PUT /lists/:kind/order',
    label: 'B category',
    runs: OWNER_ONLY,
    victim: 'list',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put('/lists/categories/order', { ids: [id] }),
  },
  {
    route: 'PATCH /lists/:kind/:id',
    label: 'B unit',
    runs: OWNER_ONLY,
    victim: 'unit',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/lists/units/${id}`, { name: 'Hijacked', allowsDecimals: true }),
  },
  {
    route: 'PATCH /lists/:kind/:id',
    label: 'B reason',
    runs: OWNER_ONLY,
    victim: 'reason',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/lists/reasons/${id}`, { name: 'Hijacked', isLoss: true }),
  },
  {
    route: 'DELETE /lists/:kind/:id',
    label: 'B unit',
    runs: OWNER_ONLY,
    victim: 'unit',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/lists/units/${id}`),
  },
  {
    route: 'DELETE /lists/:kind/:id',
    label: 'B reason',
    runs: OWNER_ONLY,
    victim: 'reason',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/lists/reasons/${id}`),
  },
  {
    route: 'PUT /lists/:kind/order',
    label: 'B unit',
    runs: OWNER_ONLY,
    victim: 'unit',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put('/lists/units/order', { ids: [id] }),
  },
  {
    route: 'PUT /lists/:kind/order',
    label: 'B reason',
    runs: OWNER_ONLY,
    victim: 'reason',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put('/lists/reasons/order', { ids: [id] }),
  },
  { route: 'GET /shop/settings', runs: BOTH, status: 200, send: (c) => c.get('/shop/settings') },
  {
    route: 'PATCH /shop/settings',
    runs: BOTH,
    status: 200,
    // Different from shop A's starting values, so the PATCH really changes them and a leak would show.
    send: (c) =>
      c.patch('/shop/settings', { usesOptions: false, usesExpiry: false, usesPacks: false, pricesIncludeGst: false, lowStockLevel: '2.5', expiringSoonDays: 3 }),
  },
  {
    route: 'PUT /products/:id/photo',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put(`/products/${id}/photo`, LOGO, { 'content-type': 'image/png' }),
  },
  {
    route: 'DELETE /products/:id/photo',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/products/${id}/photo`),
  },
  {
    route: 'GET /products/:id/photo',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/products/${id}/photo?v=1`),
  },
  {
    route: 'POST /products/import/preview',
    runs: BOTH,
    status: 200,
    send: (c, run) => c.post('/products/import/preview', `Name,Unit,Sell price\nPreview by ${run},pcs,10`, { 'content-type': 'text/csv', 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /products/import',
    runs: BOTH,
    status: 201,
    send: (c, run) =>
      c.post(`/products/import?key=${randomUUID()}`, `Name,Unit,Sell price\nImported by ${run},pcs,10`, { 'content-type': 'text/csv', 'x-branch-id': aBranchId }),
  },
  { route: 'GET /products/import/template', runs: BOTH, status: 200, send: (c) => c.get('/products/import/template') },
  // Shop B's number is not found by shop A, so this answers that there is no such customer.
  { route: 'GET /billing/products', runs: BOTH, status: 200, send: (c) => c.get('/billing/products?offset=0&search=Victim', { 'x-branch-id': aBranchId }) },
  {
    route: 'GET /billing/scan',
    runs: BOTH,
    status: 404,
    code: 'NOT_FOUND',
    send: (c) => c.get(`/billing/scan?barcode=${VICTIM_BARCODE}`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /billing/lines',
    runs: BOTH,
    status: 200,
    send: (c) => c.post('/billing/lines', { variantIds: [victimIds.variant] }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'PATCH /products/:id/hsn',
    runs: BOTH,
    victim: 'product',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/products/${id}/hsn`, { hsn: '1234' }),
  },
  {
    route: 'POST /bills',
    runs: BOTH,
    victim: 'variant',
    status: 409,
    code: 'PRICE_CHANGED',
    send: (c, _run, id) => c.post('/bills', billFor(id), { 'x-branch-id': aBranchId }),
  },
  { route: 'POST /customers/lookup', runs: BOTH, status: 200, send: (c) => c.post('/customers/lookup', { phone: VICTIM_PHONE }) },
  { route: 'POST /customers/search', runs: BOTH, status: 200, send: (c) => c.post('/customers/search', { search: 'Victim', sort: 'name', offset: 0 }) },
  { route: 'GET /customers/owing', runs: BOTH, status: 200, send: (c) => c.get('/customers/owing?sort=amount&offset=0') },
  { route: 'POST /customers', runs: OWNER_ONLY, status: 201, send: (c) => c.post('/customers', { phone: VICTIM_PHONE, name: 'Same number' }) },
  {
    route: 'GET /customers/:id',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/customers/${id}`),
  },
  {
    route: 'PATCH /customers/:id',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/customers/${id}`, { version: 1, name: 'Hijacked' }),
  },
  {
    route: 'DELETE /customers/:id',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.del(`/customers/${id}`),
  },
  {
    route: 'PUT /customers/:id/limit',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put(`/customers/${id}/limit`, { limit: '1' }),
  },
  {
    route: 'GET /customers/:id/entries',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/customers/${id}/entries`),
  },
  {
    route: 'GET /customers/:id/points',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/customers/${id}/points`),
  },
  {
    route: 'POST /customers/:id/payments',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/customers/${id}/payments`, { requestKey: randomUUID(), amount: '1', method: 'cash' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /customers/:id/opening',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/customers/${id}/opening`, { requestKey: randomUUID(), amount: '1', date: '2026-01-05' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /customers/:id/write-offs',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/customers/${id}/write-offs`, { requestKey: randomUUID(), amount: '1', reason: 'x' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /customers/:id/refunds',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/customers/${id}/refunds`, { requestKey: randomUUID(), amount: '1', method: 'cash' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /customers/:id/entries/:entryId/reverse',
    label: 'B customer',
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/customers/${id}/entries/${victimIds.entry}/reverse`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /customers/:id/entries/:entryId/reverse',
    label: 'A customer, B entry',
    runs: BOTH,
    victim: 'entry',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/customers/${aCustomerId}/entries/${id}/reverse`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /bills/:id',
    runs: BOTH,
    victim: 'bill',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/bills/${id}`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /bills/:id/cancel',
    runs: BOTH,
    victim: 'bill',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/bills/${id}/cancel`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /bills/:id/cancel',
    runs: BOTH,
    victim: 'bill',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/bills/${id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: '0' }, { 'x-branch-id': aBranchId }),
  },
  { route: 'POST /bills/search', runs: BOTH, status: 200, send: (c) => c.post('/bills/search', { search: 'Victim' }, { 'x-branch-id': aBranchId }) },
  {
    route: 'POST /bills/search',
    label: "shop B's customer",
    runs: BOTH,
    status: 200,
    send: (c) => c.post('/bills/search', { customerId: victimIds.customer }, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /bills/by-number',
    runs: BOTH,
    victim: 'billNumber',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, number) => c.get(`/bills/by-number?number=${number}`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /bills/:id/return',
    runs: BOTH,
    victim: 'bill',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/bills/${id}/return`, { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /bills/:id/returns',
    runs: BOTH,
    victim: 'bill',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/bills/${id}/returns`, returnFor(), { 'x-branch-id': aBranchId }),
  },
  {
    route: 'POST /bills/:id/exchange',
    runs: BOTH,
    victim: 'bill',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.post(`/bills/${id}/exchange`, exchangeFor(), { 'x-branch-id': aBranchId }),
  },
  {
    route: 'GET /returns/:id',
    runs: BOTH,
    victim: 'return',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/returns/${id}`, { 'x-branch-id': aBranchId }),
  },
  { route: 'POST /returns/search', runs: BOTH, status: 200, send: (c) => c.post('/returns/search', { search: 'Victim' }, { 'x-branch-id': aBranchId }) },
  { route: 'GET /bills/summary', runs: BOTH, status: 200, send: (c) => c.get('/bills/summary?date=2026-01-05', { 'x-branch-id': aBranchId }) },
  { route: 'GET /bills/week', runs: BOTH, status: 200, send: (c) => c.get('/bills/week?date=2026-01-05', { 'x-branch-id': aBranchId }) },
  {
    route: 'GET /customers/:id/entries/:entryId/receipt',
    label: "shop B's customer",
    runs: BOTH,
    victim: 'customer',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/customers/${id}/entries/${randomUUID()}/receipt`),
  },
  {
    route: 'GET /customers/:id/entries/:entryId/receipt',
    label: "shop B's entry",
    runs: BOTH,
    victim: 'entry',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/customers/${aCustomerId}/entries/${id}/receipt`),
  },
  {
    route: 'POST /expenses',
    runs: BOTH,
    victim: 'expenseCategory',
    status: 400,
    code: 'VALIDATION',
    send: (c, _run, id) => c.post('/expenses', expenseFor(id), { 'x-branch-id': aBranchId }),
  },
  { route: 'POST /expenses/search', runs: BOTH, status: 200, send: (c) => c.post('/expenses/search', {}, { 'x-branch-id': aBranchId }) },
  { route: 'GET /expenses/payees', runs: BOTH, status: 200, send: (c) => c.get('/expenses/payees', { 'x-branch-id': aBranchId }) },
  ...(
    [
      ['GET /expenses/:id', (c, id) => c.get(`/expenses/${id}`)],
      ['PATCH /expenses/:id/months', (c, id) => c.patch(`/expenses/${id}/months`, { version: 1, months: 12 }, { 'x-branch-id': aBranchId })],
      ['PATCH /expenses/:id', (c, id) => c.patch(`/expenses/${id}`, { version: 1, note: 'Hijacked' }, { 'x-branch-id': aBranchId })],
      ['POST /expenses/:id/pay', (c, id) => c.post(`/expenses/${id}/pay`, { requestKey: randomUUID(), version: 1, pay: null }, { 'x-branch-id': aBranchId })],
      ['POST /expenses/:id/refuse', (c, id) => c.post(`/expenses/${id}/refuse`, expenseUndo(), { 'x-branch-id': aBranchId })],
      ['POST /expenses/:id/cancel', (c, id) => c.post(`/expenses/${id}/cancel`, expenseUndo(), { 'x-branch-id': aBranchId })],
      ['PUT /expenses/:id/photos/:no', (c, id) => c.put(`/expenses/${id}/photos/1`, LOGO, { 'content-type': 'image/png', 'x-branch-id': aBranchId })],
      ['GET /expenses/:id/photos/:no', (c, id) => c.get(`/expenses/${id}/photos/1`)],
      ['DELETE /expenses/:id/photos/:no', (c, id) => c.del(`/expenses/${id}/photos/1`, { 'x-branch-id': aBranchId })],
    ] as [string, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, send]): Case => ({ route, runs: BOTH, victim: 'expense', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  { route: 'GET /attendance/day', runs: BOTH, status: 200, send: (c) => c.get('/attendance/day?date=2026-01-05', inA()) },
  {
    route: 'PUT /attendance/day',
    runs: BOTH,
    victim: 'person',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.put('/attendance/day', attendanceFor(id), inA()),
  },
  { route: 'POST /attendance/fill', runs: BOTH, status: 200, send: (c) => c.post('/attendance/fill', { date: '2026-01-05', mark: 'holiday' }, inA()) },
  { route: 'GET /attendance/month', runs: BOTH, status: 200, send: (c) => c.get('/attendance/month?month=2026-01', inA()) },
  {
    route: 'GET /attendance/person/:id',
    runs: BOTH,
    victim: 'person',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.get(`/attendance/person/${id}?month=2026-01`),
  },
  { route: 'GET /attendance/others', runs: BOTH, status: 200, send: (c) => c.get('/attendance/others?search=Victim', inA()) },
  // People and their pay.
  { route: 'GET /me/pay', runs: ['owner'], status: 403, send: (c) => c.get('/me/pay?month=2026-01') },
  { route: 'GET /me/pay', label: 'own', runs: ['manager'], status: 200, send: (c) => c.get('/me/pay?month=2026-01') },
  { route: 'GET /me/payslips/:id', runs: ['owner'], victim: 'payslip', status: 403, code: 'FORBIDDEN', send: (c, _run, id) => c.get(`/me/payslips/${id}`) },
  { route: 'GET /me/payslips/:id', label: 'linked', runs: ['manager'], victim: 'payslip', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/me/payslips/${id}`) },
  { route: 'GET /pay', runs: BOTH, status: 200, send: (c) => c.get('/pay?month=2026-01') },
  ...(
    [
      ['GET /pay/people/:id/next', 'person', (c, id) => c.get(`/pay/people/${id}/next`)],
      ['POST /pay/people/:id/payslips', 'person', (c, id) => c.post(`/pay/people/${id}/payslips`, { requestKey: randomUUID(), seen: { from: null, to: null, earned: '0', corrections: [] }, takeBack: '0', lines: [] })],
      ['GET /pay/payslips/:id', 'payslip', (c, id) => c.get(`/pay/payslips/${id}`)],
      ['POST /pay/payslips/:id/undo', 'payslip', (c, id) => c.post(`/pay/payslips/${id}/undo`, { requestKey: randomUUID(), reason: 'x' })],
      ['POST /pay/payslips/:id/difference', 'payslip', (c, id) => c.post(`/pay/payslips/${id}/difference`, { requestKey: randomUUID(), as: 'let_go', amount: '1', reason: 'x' })],
      ['POST /pay/settled/:id/undo', 'paySettled', (c, id) => c.post(`/pay/settled/${id}/undo`, { requestKey: randomUUID(), reason: 'x' })],
    ] as [string, Victim, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, victim, send]): Case => ({ route, runs: BOTH, victim, status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  ...(
    [
      ['GET /pay/payments/:id', 'staffPayment', (c, id) => c.get(`/pay/payments/${id}`)],
      ['POST /pay/payments/:id/undo', 'staffPayment', (c, id) => c.post(`/pay/payments/${id}/undo`, { requestKey: randomUUID(), reason: 'x' }, inA())],
      ['POST /pay/people/:id/payments', 'person', (c, id) => c.post(`/pay/people/${id}/payments`, staffPayFor(), inA())],
      ['POST /pay/people/:id/let-go', 'person', (c, id) => c.post(`/pay/people/${id}/let-go`, { requestKey: randomUUID(), amount: '1', reason: 'x' })],
      ['POST /pay/entries/:id/undo', 'letGo', (c, id) => c.post(`/pay/entries/${id}/undo`, { requestKey: randomUUID(), reason: 'x' })],
    ] as [string, Victim, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, victim, send]): Case => ({ route, runs: BOTH, victim, status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  {
    route: 'POST /pay/people/:id/payslips', label: 'paid at a branch', runs: BOTH, victim: 'branch', status: 403, code: 'BRANCH_NOT_ALLOWED',
    send: (c, _run, id) => {
      const { requestKey, kind: _kind, ...pay } = staffPayFor();
      return c.post(`/pay/people/${randomUUID()}/payslips`, { requestKey, seen: { from: null, to: null, earned: '0', corrections: [] }, takeBack: '0', lines: [], pay }, { 'x-branch-id': id });
    },
  },
  { route: 'GET /people', runs: BOTH, status: 200, send: (c) => c.get('/people') },
  { route: 'GET /people/logins', runs: BOTH, status: 200, send: (c) => c.get('/people/logins') },
  { route: 'POST /people', label: 'own', runs: BOTH, status: 201, send: (c, run) => c.post('/people', personFor({ name: `Hand of ${run}` })) },
  { route: 'POST /people', label: 'branch', runs: BOTH, victim: 'branch', status: 403, code: 'BRANCH_NOT_ALLOWED', send: (c, _run, id) => c.post('/people', personFor({ branchId: id })) },
  { route: 'POST /people', label: 'login', runs: BOTH, victim: 'staff', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/people', personFor({ appUserId: id })) },
  ...(
    [
      ['GET /people/:id', (c, id) => c.get(`/people/${id}`)],
      ['PATCH /people/:id', (c, id) => c.patch(`/people/${id}`, { version: 1, name: 'Hijacked' })],
      ['DELETE /people/:id', (c, id) => c.del(`/people/${id}`)],
      ['POST /people/:id/left', (c, id) => c.post(`/people/${id}/left`, { lastDay: '2026-01-05' })],
      ['POST /people/:id/back', (c, id) => c.post(`/people/${id}/back`, { firstDay: '2026-01-05' })],
      ['PUT /people/:id/rates', (c, id) => c.put(`/people/${id}/rates`, { from: '2026-01-01', kind: 'daily', amount: '1', daysOff: '0', holidaysPaid: false })],
      ['DELETE /people/:id/rates/:from', (c, id) => c.del(`/people/${id}/rates/2026-01-01`)],
      ['PUT /people/:id/opening', (c, id) => c.put(`/people/${id}/opening`, { due: '1', advance: '0', onDate: '2026-01-05' })],
    ] as [string, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, send]): Case => ({ route, runs: BOTH, victim: 'person', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  { route: 'GET /assets', runs: BOTH, status: 200, send: (c) => c.get('/assets') },
  { route: 'GET /assets', label: 'B branch, category and person', runs: BOTH, status: 200, send: (c) => c.get(`/assets?branch=${victimIds.branch}&category=${victimIds.assetCategory}&person=${victimIds.person}`) },
  { route: 'GET /assets/tiles', runs: BOTH, status: 200, send: (c) => c.get(`/assets/tiles?branch=${victimIds.branch}`) },
  { route: 'GET /assets/people', runs: BOTH, status: 200, send: (c) => c.get('/assets/people', { 'x-branch-id': aBranchId }) },
  // The manager's login is a person's; the owner's is nobody's.
  { route: 'GET /me/assets', label: 'linked', runs: ['manager'], status: 200, send: (c) => c.get('/me/assets') },
  { route: 'GET /me/assets', label: 'owner', runs: OWNER_ONLY, status: 403, send: (c) => c.get('/me/assets') },
  { route: 'POST /assets', label: 'own', runs: BOTH, status: 201, send: (c) => c.post('/assets', assetFor()) },
  { route: 'POST /assets', label: 'branch', runs: BOTH, victim: 'branch', status: 403, code: 'BRANCH_NOT_ALLOWED', send: (c, _run, id) => c.post('/assets', assetFor({ branchId: id })) },
  { route: 'POST /assets', label: 'category', runs: BOTH, victim: 'assetCategory', status: 400, code: 'VALIDATION', send: (c, _run, id) => c.post('/assets', assetFor({ categoryId: id })) },
  ...(
    [
      ['GET /assets/:id', (c, id) => c.get(`/assets/${id}`)],
      ['PATCH /assets/:id', (c, id) => c.patch(`/assets/${id}`, { version: 1, name: 'Hijacked' })],
      ['DELETE /assets/:id', (c, id) => c.del(`/assets/${id}`)],
      ['POST /assets/:id/step', (c, id) => c.post(`/assets/${id}/step`, assetStepFor())],
      ['POST /assets/:id/branch', (c, id) => c.post(`/assets/${id}/branch`, { requestKey: randomUUID(), branchId: aBranchId, onDay: aDay() })],
      ['PUT /assets/:id/files/:no', (c, id) => c.put(`/assets/${id}/files/1`, LOGO, { 'content-type': 'image/png' })],
      ['GET /assets/:id/files/:no', (c, id) => c.get(`/assets/${id}/files/1`)],
      ['DELETE /assets/:id/files/:no', (c, id) => c.del(`/assets/${id}/files/1`)],
    ] as [string, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, send]): Case => ({ route, runs: BOTH, victim: 'asset', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  // The money side. What is named of shop B is not there, whatever else the body says.
  { route: 'POST /assets/buy', label: 'B supplier', runs: BOTH, victim: 'supplier', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/assets/buy', { requestKey: randomUUID(), supplierId: id, billState: 'later', billDate: aDay(), assets: [{ name: 'Own thing', price: '1', gstRate: '0' }] }, { 'x-branch-id': aBranchId }) },
  { route: 'PUT /assets/purchases/:id', runs: BOTH, victim: 'purchase', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.put(`/assets/purchases/${id}`, { requestKey: randomUUID(), version: 1, billState: 'later', billDate: aDay(), lines: [{ lineNo: 1, price: '1', gstRate: '0' }] }, { 'x-branch-id': aBranchId }) },
  { route: 'POST /assets/purchases/:id/cancel', runs: BOTH, victim: 'purchase', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/assets/purchases/${id}/cancel`, { requestKey: randomUUID(), version: 1, reason: 'x' }, { 'x-branch-id': aBranchId }) },
  { route: 'POST /assets/:id/jobs', runs: BOTH, victim: 'asset', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/assets/${id}/jobs`, { requestKey: randomUUID(), kind: 'service', sentOn: aDay() }, { 'x-branch-id': aBranchId }) },
  { route: 'PATCH /assets/jobs/:id', runs: BOTH, victim: 'assetJob', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.patch(`/assets/jobs/${id}`, { requestKey: randomUUID(), done: 'Hijacked' }) },
  { route: 'POST /assets/jobs/:id/expense', runs: BOTH, victim: 'assetJob', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/assets/jobs/${id}/expense`, { requestKey: randomUUID(), categoryId: randomUUID(), costDate: aDay(), amount: '1', pay: null }, { 'x-branch-id': aBranchId }) },
  { route: 'POST /assets/:id/sell', runs: BOTH, victim: 'asset', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/assets/${id}/sell`, { requestKey: randomUUID(), version: 1, onDay: aDay(), amount: '1', way: 'cash' }, { 'x-branch-id': aBranchId }) },
  { route: 'POST /assets/sales/:id/undo', runs: BOTH, victim: 'assetSale', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/assets/sales/${id}/undo`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': aBranchId }) },
  { route: 'POST /assets/:id/step', label: 'B person', runs: BOTH, victim: 'person', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/assets/${aAssetId}/step`, assetStepFor({ to: 'person', personId: id })) },
  { route: 'POST /assets/:id/branch', label: 'B branch', runs: BOTH, victim: 'branch', status: 403, code: 'BRANCH_NOT_ALLOWED', send: (c, _run, id) => c.post(`/assets/${aAssetId}/branch`, { requestKey: randomUUID(), branchId: id, onDay: aDay() }) },
  { route: 'PATCH /lists/:kind/:id', label: 'asset category', runs: BOTH, victim: 'assetCategory', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.patch(`/lists/asset-categories/${id}`, { name: 'Hijacked' }) },
  { route: 'DELETE /lists/:kind/:id', label: 'asset category', runs: BOTH, victim: 'assetCategory', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.del(`/lists/asset-categories/${id}`) },
  { route: 'GET /expense-categories', runs: BOTH, status: 200, send: (c) => c.get('/expense-categories') },
  { route: 'POST /expense-categories', runs: BOTH, status: 201, send: (c, run) => c.post('/expense-categories', { name: `Kind of ${run}` }) },
  {
    route: 'PATCH /expense-categories/:id',
    runs: BOTH,
    victim: 'expenseCategory',
    status: 404,
    code: 'NOT_FOUND',
    send: (c, _run, id) => c.patch(`/expense-categories/${id}`, { name: 'Hijacked' }),
  },
  { route: 'GET /cashbook/here', runs: BOTH, status: 200, send: (c) => c.get('/cashbook/here', inA()) },
  { route: 'POST /cashbook/counts', runs: BOTH, status: 201, send: (c) => c.post('/cashbook/counts', countFor(), inA()) },
  { route: 'GET /cashbook/drawer', runs: BOTH, status: 200, send: (c) => c.get('/cashbook/drawer', inA()) },
  { route: 'GET /cashbook/counts', runs: BOTH, status: 200, send: (c) => c.get('/cashbook/counts', inA()) },
  { route: 'GET /cashbook/counts/:no', runs: BOTH, status: 200, send: (c) => c.get('/cashbook/counts/1', inA()) },
  { route: 'POST /cashbook/counts/:no/note', runs: OWNER_ONLY, status: 200, send: (c) => c.post('/cashbook/counts/1/note', { note: 'x' }, inA()) },
  { route: 'POST /cashbook/lines/search', runs: BOTH, status: 200, send: (c) => c.post('/cashbook/lines/search', {}, inA()) },
  { route: 'POST /cashbook/lines/search', label: 'B account', runs: BOTH, status: 200, send: (c) => c.post('/cashbook/lines/search', { place: victimIds.account }, inA()) },
  { route: 'POST /cashbook/money', runs: BOTH, status: 201, send: (c) => c.post('/cashbook/money', moneyFor(null), inA()) },
  { route: 'POST /cashbook/money', label: 'B account', runs: BOTH, victim: 'account', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/cashbook/money', moneyFor(id), inA()) },
  { route: 'POST /cashbook/moves', runs: BOTH, status: 201, send: (c) => c.post('/cashbook/moves', moveFor({ accountId: aAccountId }), inA()) },
  { route: 'POST /cashbook/moves', label: 'B account', runs: BOTH, victim: 'account', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/cashbook/moves', moveFor({ accountId: id }), inA()) },
  { route: 'POST /cashbook/moves', label: 'B branch', runs: BOTH, victim: 'branch', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/cashbook/moves', moveFor({ branchId: id }), inA()) },
  { route: 'POST /cashbook/lines/:id/undo', runs: BOTH, victim: 'cashLine', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/cashbook/lines/${id}/undo`, { requestKey: randomUUID(), reason: 'x' }, inA()) },
  { route: 'GET /cashbook/banks', runs: BOTH, status: 200, send: (c) => c.get('/cashbook/banks') },
  { route: 'POST /cashbook/banks/:id/checks', runs: BOTH, victim: 'account', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/cashbook/banks/${id}/checks`, { requestKey: randomUUID(), shown: '1' }, inA()) },
  { route: 'POST /cashbook/checks/:id/difference', runs: BOTH, victim: 'bankCheck', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/cashbook/checks/${id}/difference`, { requestKey: randomUUID() }, inA()) },
  { route: 'GET /bank-accounts', runs: BOTH, status: 200, send: (c) => c.get('/bank-accounts') },
  { route: 'POST /bank-accounts', runs: BOTH, status: 201, send: (c, run) => c.post('/bank-accounts', { name: `Account of ${run}` }) },
  { route: 'PATCH /bank-accounts/:id', runs: BOTH, victim: 'account', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.patch(`/bank-accounts/${id}`, { name: 'Hijacked' }) },
  { route: 'GET /suppliers', runs: BOTH, status: 200, send: (c) => c.get('/suppliers?search=Victim') },
  { route: 'POST /suppliers', runs: OWNER_ONLY, status: 201, send: (c) => c.post('/suppliers', { requestKey: randomUUID(), name: 'Victim Traders', phone: VICTIM_PHONE }, inA()) },
  ...(
    [
      ['GET /suppliers/:id', (c, id) => c.get(`/suppliers/${id}`)],
      ['PATCH /suppliers/:id', (c, id) => c.patch(`/suppliers/${id}`, { version: 1, name: 'Hijacked' })],
      ['DELETE /suppliers/:id', (c, id) => c.del(`/suppliers/${id}`)],
      ['POST /suppliers/:id/archive', (c, id) => c.post(`/suppliers/${id}/archive`, { archived: true })],
      ['POST /suppliers/:id/opening', (c, id) => c.post(`/suppliers/${id}/opening`, { amount: '1', date: '2026-01-05' }, inA())],
      ['GET /suppliers/:id/entries', (c, id) => c.get(`/suppliers/${id}/entries`)],
    ] as [string, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, send]): Case => ({ route, runs: BOTH, victim: 'supplier', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  { route: 'POST /suppliers/:id/payments', runs: BOTH, victim: 'supplier', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/suppliers/${id}/payments`, paymentFor(), inA()) },
  { route: 'GET /supplier-payments/:id', runs: BOTH, victim: 'supplierPayment', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/supplier-payments/${id}`) },
  { route: 'POST /supplier-payments/:id/undo', runs: BOTH, victim: 'supplierPayment', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/supplier-payments/${id}/undo`, { requestKey: randomUUID(), reason: 'x' }, inA()) },
  { route: 'POST /purchases', runs: BOTH, victim: 'supplier', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/purchases', purchaseFor(aVariantId, id), inA()) },
  { route: 'POST /purchases', label: 'B variant', runs: BOTH, victim: 'variant', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post('/purchases', purchaseFor(id), inA()) },
  { route: 'POST /purchases/:id/returns', runs: OWNER_ONLY, victim: 'purchase', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/purchases/${id}/returns`, goodsBackFor(), inA()) },
  { route: 'GET /supplier-returns/:id', runs: BOTH, victim: 'supplierReturn', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/supplier-returns/${id}`) },
  ...(['arrived', 'given-up', 'undo'] as const).map((what): Case => ({
    route: `POST /supplier-returns/:id/${what}`, runs: OWNER_ONLY, victim: 'supplierReturn', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.post(`/supplier-returns/${id}/${what}`, onReturnFor[what](), inA()),
  })),
  { route: 'POST /purchases/search', runs: BOTH, status: 200, send: (c) => c.post('/purchases/search', { search: 'Victim' }, inA()) },
  { route: 'GET /purchases/unpriced', runs: BOTH, status: 200, send: (c) => c.get('/purchases/unpriced', inA()) },
  { route: 'GET /purchases/form', runs: BOTH, victim: 'supplier', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/purchases/form?supplierId=${id}`) },
  { route: 'GET /products/:id/deliveries', runs: BOTH, victim: 'product', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.get(`/products/${id}/deliveries`, inA()) },
  ...(
    [
      ['GET /purchases/:id', (c, id) => c.get(`/purchases/${id}`)],
      ['PUT /purchases/:id', (c, id) => c.put(`/purchases/${id}`, changeFor(), inA())],
      ['POST /purchases/:id/cancel', (c, id) => c.post(`/purchases/${id}/cancel`, cancelFor(), inA())],
      ['PUT /purchases/:id/photos/:no', (c, id) => c.put(`/purchases/${id}/photos/1`, LOGO, { 'content-type': 'image/png', 'x-branch-id': aBranchId })],
      ['GET /purchases/:id/photos/:no', (c, id) => c.get(`/purchases/${id}/photos/1`)],
      ['DELETE /purchases/:id/photos/:no', (c, id) => c.del(`/purchases/${id}/photos/1`, inA())],
    ] as [string, (c: Client, id: string) => Promise<Reply>][]
  ).map(([route, send]): Case => ({ route, runs: BOTH, victim: 'purchase', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => send(c, id) })),
  { route: 'PATCH /branches/:id', label: 'B account', runs: BOTH, victim: 'account', status: 404, code: 'NOT_FOUND', send: (c, _run, id) => c.patch(`/branches/${aBranchId}`, { upiAccountId: id }) },
];

// A stock batch with the delivery it must belong to, as SQL: $1 shop, $2 branch, $3 variant, $4 expiry date.
const batchSql = (qty: number) =>
  `with d as (insert into delivery (shop_id, branch_id, variant_id, kind, size, unit_name, came_on) values ($1, $2, $3, 'opening', ${qty}, 'pcs', '2026-01-05') returning id)
   insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, expiry_date) select $1, $2, $3, id, ${qty}, $4::date from d returning id`;

type Route = { method: string; url: string; branch?: boolean };

// A HEAD route whose path also has a GET: the automatic one, covered by that GET's case.
const isAutoHead = (routes: Route[], r: Route) => r.method === 'HEAD' && routes.some((g) => g.method === 'GET' && g.url === r.url);

// Returns the routes with no case, and the cases with no route.
function coverage(routes: Route[], cases: string[]): { uncovered: string[]; stale: string[] } {
  const have = new Set(routes.filter((r) => !isAutoHead(routes, r)).map((r) => `${r.method} ${r.url}`));
  const want = new Set(cases);
  return {
    uncovered: [...have].filter((k) => !want.has(k)),
    stale: [...want].filter((k) => !have.has(k)),
  };
}

// Records every shop route as buildApp registers it. buildApp's onRoute hook reports each one.
function collectingApp(routes: Route[], logStream: Writable): Promise<App> {
  return buildApp({
    logStream,
    onRoute: (route: RouteOptions) => {
      if (route.config?.access !== 'shop') return;
      for (const method of [route.method].flat()) routes.push({ method, url: route.url, branch: route.config?.branch === true });
    },
  });
}

const silent = () => new Writable({ write: (_chunk, _encoding, callback) => callback() });

let app: App;
const routes: Route[] = [];
const clients = {} as Record<Run, Client>;
const victimIds = {} as Record<Victim, string>;
// A staff member of shop A, not the manager, so the manager may edit them.
let helperId = '';
// Shop A's own branch, which its people act in, and its pcs unit, for the product bodies.
let aBranchId = '';
let aOwnerId = '';
let aPcsUnit = '';
// A second branch of shop A, which the manager is not assigned to.
let otherBranchId = '';
let victimShopId = '';
let aShopId = '';
let victimTokens: [label: string, value: string][] = [];
let before: Awaited<ReturnType<typeof snapshotVictim>>;

// The login rows of shop B's people: their app users, plus any auth user under shop B's login domain.
const VICTIM_USERS =
  "with victim_users as (select auth_user_id as id from app_user where shop_id = $1 union select id from auth_user where email like '%@' || $1::uuid::text || '.vyom.local')";

// Every table that holds shop B's data, plus its login rows and sessions, read past row-level security.
async function snapshotVictim(shopId: string) {
  const q = (text: string) => asSuperuser(text, [shopId]);
  return {
    shop: await q('select * from shop where id = $1'),
    branch: await q('select * from branch where shop_id = $1 order by id'),
    app_user: await q('select * from app_user where shop_id = $1 order by id'),
    user_branch: await q('select * from user_branch where shop_id = $1 order by user_id, branch_id'),
    activity_log: await q('select * from activity_log where shop_id = $1 order by id'),
    platform_log: await q('select * from platform_log where shop_id = $1 order by id'),
    auth_user: await q(`${VICTIM_USERS} select * from auth_user where id in (select id from victim_users) order by id`),
    auth_account: await q(`${VICTIM_USERS} select * from auth_account where user_id in (select id from victim_users) order by id`),
    auth_session: await q(`${VICTIM_USERS} select * from auth_session where user_id in (select id from victim_users) order by id`),
    shop_settings: await q('select * from shop_settings where shop_id = $1'),
    category: await q('select * from category where shop_id = $1 order by id'),
    unit: await q('select * from unit where shop_id = $1 order by id'),
    stock_reason: await q('select * from stock_reason where shop_id = $1 order by id'),
    product: await q('select * from product where shop_id = $1 order by id'),
    product_photo: await q('select * from product_photo where shop_id = $1 order by product_id'),
    variant: await q('select * from variant where shop_id = $1 order by id'),
    stock: await q('select * from stock where shop_id = $1 order by branch_id, variant_id'),
    stock_batch: await q('select * from stock_batch where shop_id = $1 order by id'),
    stock_movement: await q('select * from stock_movement where shop_id = $1 order by id'),
    request_key: await q('select * from request_key where shop_id = $1 order by key, scope'),
    customer: await q('select * from customer where shop_id = $1 order by id'),
    customer_entry: await q('select * from customer_entry where shop_id = $1 order by id'),
    bill: await q('select * from bill where shop_id = $1'),
    bill_counter: await q('select * from bill_counter where shop_id = $1'),
    bill_return: await q('select * from bill_return where shop_id = $1'),
    bill_return_line: await q('select * from bill_return_line where shop_id = $1'),
    money_account: await q('select * from money_account where shop_id = $1 order by id'),
    cash_line: await q('select * from cash_line where shop_id = $1 order by id'),
    cash_count: await q('select * from cash_count where shop_id = $1 order by branch_id, no'),
    bank_check: await q('select * from bank_check where shop_id = $1'),
    expense: await q('select * from expense where shop_id = $1'),
    expense_category: await q('select * from expense_category where shop_id = $1 order by id'),
    expense_photo: await q('select * from expense_photo where shop_id = $1'),
    asset_category: await q('select * from asset_category where shop_id = $1 order by id'),
    asset: await q('select * from asset where shop_id = $1'),
    asset_counter: await q('select * from asset_counter where shop_id = $1'),
    asset_step: await q('select * from asset_step where shop_id = $1'),
    asset_file: await q('select * from asset_file where shop_id = $1'),
    purchase_asset: await q('select * from purchase_asset where shop_id = $1'),
    asset_job: await q('select * from asset_job where shop_id = $1'),
    asset_sale: await q('select * from asset_sale where shop_id = $1'),
    supplier: await q('select * from supplier where shop_id = $1'),
    supplier_entry: await q('select * from supplier_entry where shop_id = $1'),
    supplier_payment: await q('select * from supplier_payment where shop_id = $1'),
    supplier_return: await q('select * from supplier_return where shop_id = $1'),
    purchase: await q('select * from purchase where shop_id = $1'),
    purchase_line: await q('select * from purchase_line where shop_id = $1'),
    purchase_photo: await q('select * from purchase_photo where shop_id = $1'),
    delivery: await q('select * from delivery where shop_id = $1 order by id'),
    person: await q('select * from person where shop_id = $1'),
    person_stint: await q('select * from person_stint where shop_id = $1'),
    pay_rate: await q('select * from pay_rate where shop_id = $1'),
    person_entry: await q('select * from person_entry where shop_id = $1'),
    attendance: await q('select * from attendance where shop_id = $1'),
    payslip: await q('select * from payslip where shop_id = $1'),
    payslip_line: await q('select * from payslip_line where shop_id = $1'),
    pay_settled: await q('select * from pay_settled where shop_id = $1'),
    staff_payment: await q('select * from staff_payment where shop_id = $1'),
    staff_payment_part: await q('select * from staff_payment_part where shop_id = $1'),
  };
}

// Compared case-insensitively. Also finds shop B's logo bytes in the raw payload, which text matching cannot see.
function leaks(reply: Reply): string[] {
  const text = `${reply.body}\n${JSON.stringify(reply.headers)}`.toLowerCase();
  const found = victimTokens.filter(([, value]) => text.includes(value.toLowerCase())).map(([label]) => label);
  if (Buffer.from(reply.rawPayload).includes(VICTIM_LOGO)) found.push('logo bytes (raw)');
  if (Buffer.from(reply.rawPayload).includes(VICTIM_PHOTO)) found.push('photo bytes (raw)');
  return found;
}

// Status, type and body without the request id. A refusal for shop B's id must match one for an unknown id.
function refusal(reply: Reply) {
  const { requestId: _requestId, ...body } = JSON.parse(reply.body);
  return { status: reply.statusCode, type: reply.headers['content-type'], body };
}

beforeAll(async () => {
  await resetDb();
  const a = await seedShop('shop-a');
  aBranchId = a.branchId;
  aOwnerId = a.ownerId;
  aShopId = a.shopId;
  const [{ id: aUnit }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [a.shopId]);
  aPcsUnit = aUnit as string;
  const b = await seedShop(SHOP_B.slug, OWNER_PASSWORD, {
    name: SHOP_B.name,
    tagline: SHOP_B.tagline,
    branch: {
      name: SHOP_B.branchName,
      code: SHOP_B.branchCode,
      address: SHOP_B.address,
      phone: SHOP_B.phone,
      gstin: SHOP_B.gstin,
      gstStateCode: '19',
    },
    owner: { userId: SHOP_B.ownerUserId, name: SHOP_B.ownerName },
  });
  const [{ id: secondBranchId }] = await withPlatform((tx) =>
    tx.insert(branch).values({ shopId: a.shopId, name: 'Second', code: 'QB' }).returning({ id: branch.id }),
  );
  otherBranchId = secondBranchId;
  const bStaff = await seedStaff(b.shopId, {
    userId: SHOP_B.staffUserId,
    name: SHOP_B.staffName,
    branchIds: [b.branchId],
  });
  const managerId = await seedStaff(a.shopId, { userId: 'manager', name: 'Manager', perms: MANAGER_PERMISSIONS, branchIds: [a.branchId] });
  // The manager is also on the staff, so their own page answers; the Owner has none.
  const [{ id: ownPerson }] = await asSuperuser("insert into person (shop_id, branch_id, name, app_user_id) values ($1, $2, 'Own Hand', $3) returning id", [a.shopId, a.branchId, managerId]);
  await asSuperuser("insert into person_stint (shop_id, person_id, from_day) values ($1, $2, '2026-01-01')", [a.shopId, ownPerson]);
  helperId = await seedStaff(a.shopId, { userId: 'helper', name: 'Helper', branchIds: [a.branchId] });
  await withShop(b.shopId, (tx) =>
    tx.insert(activityLog).values({ shopId: b.shopId, actor: b.ownerId, type: 'shop', notes: SHOP_B.logNote }),
  );

  // Shop B has a logo, so removing it cannot go unnoticed.
  const victimLogoVersion = createHash('sha256').update(VICTIM_LOGO).digest('hex').slice(0, 12);
  await asSuperuser('update shop set logo = $2, logo_type = $3, logo_version = $4 where id = $1', [
    b.shopId,
    VICTIM_LOGO,
    'image/png',
    victimLogoVersion,
  ]);

  app = await collectingApp(routes, silent());
  clients.owner = await loginAs(app, 'shop-a', 'owner');
  clients.manager = await loginAs(app, 'shop-a', 'manager');
  // Shop B's people log in, so its sessions exist and can be compared.
  await loginAs(app, SHOP_B.slug, SHOP_B.ownerUserId);
  await loginAs(app, SHOP_B.slug, SHOP_B.staffUserId);

  victimShopId = b.shopId;
  victimIds.branch = b.branchId;
  victimIds.owner = b.ownerId;
  victimIds.staff = bStaff;
  // Shop B's product, so a product id of another shop can be sent.
  const [{ id: victimProduct }] = await asSuperuser(
    "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select $1, 'Victim tea', id, 0, false from unit where shop_id = $1 and name = 'pcs' returning id",
    [b.shopId],
  );
  const [{ id: victimVariant }] = await asSuperuser(
    'insert into variant (shop_id, product_id, price, sort_order, barcode) values ($1, $2, 10, 1, $3) returning id',
    [b.shopId, victimProduct, VICTIM_BARCODE],
  );
  // Shop B's batch, so a batch id of another shop can be sent.
  const [{ id: victimList }] = await asSuperuser(
    "insert into category (shop_id, name, sort_order) values ($1, 'Victim snacks', 1) returning id",
    [b.shopId],
  );
  await asSuperuser("insert into product_photo (shop_id, product_id, bytes, type, version) values ($1, $2, $3, 'image/png', 7)", [
    b.shopId,
    victimProduct,
    VICTIM_PHOTO,
  ]);
  victimIds.list = victimList as string;
  const [{ id: victimUnit }] = await asSuperuser(
    "insert into unit (shop_id, name, allows_decimals, sort_order) values ($1, 'Victim crate', true, 99) returning id",
    [b.shopId],
  );
  const [{ id: victimReason }] = await asSuperuser(
    "insert into stock_reason (shop_id, name, is_loss, sort_order) values ($1, 'Victim tally', false, 99) returning id",
    [b.shopId],
  );
  // Distinctive settings for shop B: a response that carried them would show the 13.375 value.
  await asSuperuser('update shop_settings set low_stock_level = 13.375, expiring_soon_days = 311, uses_options = false where shop_id = $1', [b.shopId]);
  // Shop A's row is updated last, so an unscoped read returns shop B's row first.
  await asSuperuser('update shop_settings set expiring_soon_days = 37 where shop_id = $1', [aShopId]);
  victimIds.unit = victimUnit as string;
  victimIds.reason = victimReason as string;
  // Shop B's row goes in first and shop A's second, so a lookup that ignored the shop would find shop B's row first.
  const requestScope = `POST /products ${aOwnerId} ${aBranchId}`;
  await asSuperuser("insert into request_key (shop_id, key, scope, response) values ($1, $2, $3, $4::jsonb)", [
    b.shopId,
    VICTIM_REQUEST_KEY,
    requestScope,
    JSON.stringify({ id: VICTIM_REPLY }),
  ]);
  await asSuperuser("insert into request_key (shop_id, key, scope, response) values ($1, $2, $3, $4::jsonb)", [
    aShopId,
    VICTIM_REQUEST_KEY,
    requestScope,
    JSON.stringify({ id: A_REPLY }),
  ]);
  const [{ id: victimBatch }] = await asSuperuser(
    batchSql(4),
    [b.shopId, b.branchId, victimVariant, null],
  );
  victimIds.product = victimProduct as string;
  victimIds.variant = victimVariant as string;
  // A label of shop B's product, so a label list that leaked it would show.
  await asSuperuser(`update product set details = '[{"label": "Victim shelf", "value": "Hidden"}]' where id = $1`, [victimProduct]);
  victimIds.batch = victimBatch as string;
  const [{ id: victimUse }] = await asSuperuser(
    "insert into stock_movement (shop_id, branch_id, variant_id, type, qty, notes, actor_name) values ($1, $2, $3, 'used', 1, 'Victim use', 'Victim Owner') returning id",
    [b.shopId, b.branchId, victimVariant],
  );
  victimIds.use = victimUse as string;
  // Shop B's customer, who owes it money.
  // Loyalty on in both shops, so that its routes and fields are really there to leak.
  await asSuperuser('update shop_settings set loyalty_enabled = true');
  const [{ id: victimCustomer }] = await asSuperuser("insert into customer (shop_id, phone, name) values ($1, $2, 'Victim Vale') returning id", [b.shopId, VICTIM_PHONE]);
  const [{ id: victimEntry }] = await asSuperuser(
    "insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name) values ($1, $2, $3, 'opening', 4321.09, '2026-01-05', 'x') returning id",
    [b.shopId, victimCustomer, b.branchId],
  );
  victimIds.customer = victimCustomer as string;
  victimIds.entry = victimEntry as string;
  const [{ id: own }] = await asSuperuser("insert into customer (shop_id, phone, name) values ($1, '9000000001', 'Own') returning id", [a.shopId]);
  aCustomerId = own as string;
  // Shop B's bill, of today and of its own customer.
  const [{ id: victimBill }] = await asSuperuser(
    `insert into bill (shop_id, branch_id, number, invoice_type, bill_date, customer_id, customer_name, seller, prices_include_gst,
       subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name)
     values ($1, $2, 'QZX/N2627/0001', 'normal', '2026-01-05', $3, 'Victim Vale', '{}', true, 4321.09, 0, 4321.09, 0, 0, 0, 0, 4321.09, 0, 'x') returning id`,
    [b.shopId, b.branchId, victimCustomer],
  );
  victimIds.bill = victimBill as string;
  victimIds.billNumber = 'QZX/N2627/0001';
  const [{ id: victimReturn }] = await asSuperuser(
    `insert into bill_return (shop_id, branch_id, bill_id, number, kind, return_date, goods, round_off, value, taxable, cgst, sgst, igst,
       lowered, exchanged, given, kept, covered, lost, everything, actor_name)
     values ($1, $2, $3, 'QZX/NC2627/0001', 'normal', '2026-01-05', 4321.09, 0, 4321.09, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4321.09, false, 'x') returning id`,
    [b.shopId, b.branchId, victimBill],
  );
  victimIds.return = victimReturn as string;
  // Shop B's expense, with a photo.
  const [{ id: victimKind }] = await asSuperuser("insert into expense_category (shop_id, name, sort_order) values ($1, 'Victim outlay', 99) returning id", [b.shopId]);
  victimIds.expenseCategory = victimKind as string;
  const [{ id: victimExpense }] = await asSuperuser(
    `insert into expense (shop_id, branch_id, number, category_id, cost_date, amount, payee, state, actor_name)
     values ($1, $2, 'QZX/E2627/0001', $3, '2026-01-05', 4321.09, 'Victim Vendor', 'waiting', 'x') returning id`,
    [b.shopId, b.branchId, victimKind],
  );
  victimIds.expense = victimExpense as string;
  await asSuperuser("insert into expense_photo (shop_id, expense_id, no, bytes, type, version) values ($1, $2, 1, $3, 'image/png', 7)", [b.shopId, victimExpense, VICTIM_PHOTO]);
  // Shop B's bank account, a line in it and a check of it.
  const [{ id: victimAccount }] = await asSuperuser('select upi_account_id as id from branch where id = $1', [b.branchId]);
  const [{ id: aAccount }] = await asSuperuser('select upi_account_id as id from branch where id = $1', [aBranchId]);
  aAccountId = aAccount as string;
  const [{ id: victimLine }] = await asSuperuser(
    `insert into cash_line (shop_id, branch_id, account_id, amount, kind, on_date, note, actor_name)
     values ($1, $2, $3, 8765.43, 'owner_in', current_date, 'Victim deposit', 'x') returning id`,
    [b.shopId, b.branchId, victimAccount],
  );
  const [{ id: victimCheck }] = await asSuperuser("insert into bank_check (shop_id, account_id, branch_id, shown, book, actor_name) values ($1, $2, $3, 5, 4, 'x') returning id", [b.shopId, victimAccount, b.branchId]);
  victimIds.account = victimAccount as string;
  victimIds.cashLine = victimLine as string;
  victimIds.bankCheck = victimCheck as string;
  // Shop B's supplier, owed an opening amount.
  const [{ id: victimSupplier }] = await asSuperuser(
    "insert into supplier (shop_id, name, phone, opening, opening_date) values ($1, 'Victim Traders', $2, 4321.09, '2026-01-05') returning id",
    [b.shopId, VICTIM_PHONE],
  );
  victimIds.supplier = victimSupplier as string;
  await asSuperuser(
    "insert into supplier_entry (shop_id, supplier_id, branch_id, kind, amount, on_date, actor_name) values ($1, $2, $3, 'opening', 4321.09, '2026-01-05', 'x')",
    [b.shopId, victimSupplier, b.branchId],
  );
  // Shop B's purchase from that supplier, with a photo, and shop A's own product.
  const [{ id: victimPurchase }] = await asSuperuser(
    `insert into purchase (shop_id, branch_id, number, kind, supplier_id, bill_no, bill_state, bill_date, prices_with_gst, cost_with_gst, actor_name)
     values ($1, $2, 'QZX/P2627/0001', 'purchase', $3, 'Victim bill', 'has', '2026-01-05', false, true, 'x') returning id`,
    [b.shopId, b.branchId, victimSupplier],
  );
  victimIds.purchase = victimPurchase as string;
  const [{ id: victimPayment }] = await asSuperuser(
    "insert into supplier_payment (shop_id, branch_id, supplier_id, number, paid_on, amount, actor_name) values ($1, $2, $3, 'QZX/PP2627/0001', '2026-01-05', 765.43, 'x') returning id",
    [b.shopId, b.branchId, victimSupplier],
  );
  victimIds.supplierPayment = victimPayment as string;
  const [{ id: victimSupplierReturn }] = await asSuperuser(
    "insert into supplier_return (shop_id, branch_id, purchase_id, number, on_date, settle, actor_name) values ($1, $2, $3, 'QZX/PR2627/0001', '2026-01-05', 'less', 'x') returning id",
    [b.shopId, b.branchId, victimPurchase],
  );
  victimIds.supplierReturn = victimSupplierReturn as string;
  const [{ id: victimPerson }] = await asSuperuser("insert into person (shop_id, branch_id, name) values ($1, $2, 'Victim Hand') returning id", [b.shopId, b.branchId]);
  victimIds.person = victimPerson as string;
  await asSuperuser("insert into person_stint (shop_id, person_id, from_day) values ($1, $2, '2026-01-01')", [b.shopId, victimPerson]);
  await asSuperuser("insert into pay_rate (shop_id, person_id, from_day, kind, amount, days_off, holidays_paid, actor_name) values ($1, $2, '2026-01-01', 'monthly', 5432.1, 0, true, 'x')", [b.shopId, victimPerson]);
  await asSuperuser("insert into person_entry (shop_id, person_id, branch_id, kind, due, advance, on_date, actor_name) values ($1, $2, $3, 'opening', 6543.21, 0, '2026-01-05', 'x')", [b.shopId, victimPerson, b.branchId]);
  const [{ id: victimPayslip }] = await asSuperuser(
    "insert into payslip (shop_id, branch_id, person_id, number, kind, from_day, to_day, earned, rounding, total, taken_back, basis, actor_name) values ($1, $2, $3, 'QZX/PS2627/0001', 'monthly', '2026-01-01', '2026-01-31', 5432.1, 0.9, 5433, 0, '{}', 'x') returning id",
    [b.shopId, b.branchId, victimPerson],
  );
  victimIds.payslip = victimPayslip as string;
  const [{ id: victimSettled }] = await asSuperuser(
    "insert into pay_settled (shop_id, person_id, payslip_id, kind, amount, reason, actor_name) values ($1, $2, $3, 'let_go', -12.34, 'Victim reason', 'x') returning id",
    [b.shopId, victimPerson, victimPayslip],
  );
  victimIds.paySettled = victimSettled as string;
  const [{ id: victimStaffPayment }] = await asSuperuser(
    "insert into staff_payment (shop_id, branch_id, person_id, number, kind, paid_on, amount, actor_name) values ($1, $2, $3, 'QZX/SP2627/0001', 'advance', '2026-01-05', 76.54, 'x') returning id",
    [b.shopId, b.branchId, victimPerson],
  );
  victimIds.staffPayment = victimStaffPayment as string;
  await asSuperuser("insert into staff_payment_part (shop_id, payment_id, way, amount) values ($1, $2, 'cash', 76.54)", [b.shopId, victimStaffPayment]);
  const [{ id: victimLetGo }] = await asSuperuser(
    "insert into person_entry (shop_id, person_id, branch_id, kind, due, advance, on_date, actor_name) values ($1, $2, $3, 'let_go', 0, -1.11, '2026-01-05', 'x') returning id",
    [b.shopId, victimPerson, b.branchId],
  );
  victimIds.letGo = victimLetGo as string;
  await asSuperuser("insert into attendance (shop_id, person_id, day, branch_id, mark, note, actor_name) values ($1, $2, '2026-01-05', $3, 'off', 'Victim fever', 'Victim Marker')", [
    b.shopId,
    victimPerson,
    b.branchId,
  ]);
  await asSuperuser("insert into purchase_photo (shop_id, purchase_id, no, bytes, type, version) values ($1, $2, 1, $3, 'image/png', 7)", [b.shopId, victimPurchase, VICTIM_PHOTO]);
  const [{ id: aProduct }] = await asSuperuser(
    "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values ($1, 'Own goods', $2, 0, false) returning id",
    [a.shopId, aPcsUnit],
  );
  const [{ id: aVariant }] = await asSuperuser('insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 1, 1) returning id', [a.shopId, aProduct]);
  aVariantId = aVariant as string;
  // Shop B's asset, with a step and a photo, and one of shop A's own.
  const [{ id: victimAssetKind }] = await asSuperuser("insert into asset_category (shop_id, name, sort_order) values ($1, 'Victim gear', 99) returning id", [b.shopId]);
  victimIds.assetCategory = victimAssetKind as string;
  const [{ id: victimAsset }] = await asSuperuser("insert into asset (shop_id, branch_id, no, name, category_id, serial, price) values ($1, $2, 1, 'Victim Crane', $3, 'VICTIM-SN', 8765.43) returning id", [b.shopId, b.branchId, victimAssetKind]);
  victimIds.asset = victimAsset as string;
  await asSuperuser('insert into asset_counter (shop_id, last) values ($1, 1)', [b.shopId]);
  await asSuperuser("insert into asset_step (shop_id, asset_id, seq, kind, on_day, from_state, to_state, note, actor_name) values ($1, $2, 1, 'state', '2026-01-05', 'shop', 'broken', 'Victim bent', 'x')", [b.shopId, victimAsset]);
  await asSuperuser("insert into asset_file (shop_id, asset_id, no, name, type, bytes, size) values ($1, $2, 1, 'Victim papers', 'image/png', $3, 1)", [b.shopId, victimAsset, VICTIM_PHOTO]);
  const [{ id: victimJob }] = await asSuperuser("insert into asset_job (shop_id, asset_id, kind, sent_on, done_by, actor_name) values ($1, $2, 'service', '2026-01-05', 'Victim mender', 'x') returning id", [b.shopId, victimAsset]);
  const [{ id: victimSale }] = await asSuperuser("insert into asset_sale (shop_id, asset_id, branch_id, on_day, amount, way, buyer, actor_name) values ($1, $2, $3, '2026-01-06', 4321.01, 'cash', 'Victim buyer', 'x') returning id", [b.shopId, victimAsset, b.branchId]);
  [victimIds.assetJob, victimIds.assetSale] = [victimJob as string, victimSale as string];
  const [{ id: ownAsset }] = await asSuperuser("insert into asset (shop_id, branch_id, no, name) values ($1, $2, 900, 'Own crate') returning id", [a.shopId, aBranchId]);
  aAssetId = ownAsset as string;
  const [{ id: victimChat }] = await asSuperuser("insert into ai_chat (shop_id, user_id, title) select shop_id, id, 'Victim chat title' from app_user where shop_id = $1 and role = 'Owner' returning id", [b.shopId]);
  await asSuperuser("insert into ai_message (shop_id, chat_id, role, text) values ($1, $2, 'user', 'Victim question')", [b.shopId, victimChat]);
  victimIds.chat = victimChat as string;
  config.ANTHROPIC_API_KEY = 'never-used'; // else the question is refused before its chat is looked at
  before = await snapshotVictim(b.shopId);
  victimTokens = [
    ['chat id', victimChat as string],
    ['chat title', 'Victim chat title'],
    ['chat question', 'Victim question'],
    ['bank account id', victimAccount as string],
    ['cash line id', victimLine as string],
    ['cash line note', 'Victim deposit'],
    ['bank check id', victimCheck as string],
    ['expense id', victimExpense as string],
    ['expense payee', 'Victim Vendor'],
    ['expense category', 'Victim outlay'],
    ['asset id', victimAsset as string],
    ['asset name', 'Victim Crane'],
    ['asset serial', 'VICTIM-SN'],
    ['asset category', 'Victim gear'],
    ['shop id', b.shopId],
    ['victim supplier id', victimIds.supplier],
    ['purchase id', victimPurchase as string],
    ['purchase bill', 'Victim bill'],
    ['supplier payment id', victimPayment as string],
    ['supplier return id', victimSupplierReturn as string],
    ['shop slug', SHOP_B.slug],
    ['shop name', SHOP_B.name],
    ['tagline', SHOP_B.tagline],
    ['branch id', b.branchId],
    ['branch name', SHOP_B.branchName],
    ['branch code', SHOP_B.branchCode],
    ['address', SHOP_B.address],
    ['phone', SHOP_B.phone],
    ['GSTIN', SHOP_B.gstin],
    ['owner id', b.ownerId],
    ['owner name', SHOP_B.ownerName],
    ['owner user ID', SHOP_B.ownerUserId],
    ['staff id', bStaff],
    ['staff name', SHOP_B.staffName],
    ['staff user ID', SHOP_B.staffUserId],
    ['log text', SHOP_B.logNote],
    ['victim batch id', victimIds.batch],
    ['victim product id', victimIds.product],
    ['victim product name', 'Victim tea'],
    ['victim detail label', 'Victim shelf'],
    ['logo version', victimLogoVersion],
    ['logo bytes (base64)', VICTIM_LOGO.toString('base64')],
    ['victim list id', victimIds.list],
    ['victim list name', 'Victim snacks'],
    ['victim unit id', victimIds.unit],
    ['victim unit name', 'Victim crate'],
    ['victim reason id', victimIds.reason],
    ['victim reason name', 'Victim tally'],
    ['victim stored response', VICTIM_REPLY],
    ['victim customer id', victimIds.customer],
    ['victim customer name', 'Victim Vale'],
    ['victim entry id', victimIds.entry],
    ['victim bill id', victimIds.bill],
    ['victim bill number', 'QZX/N2627/0001'],
    ['victim return id', victimIds.return],
    ['victim return number', 'QZX/NC2627/0001'],
    ['victim balance', '4321.09'],
    ['victim low stock level', '13.375'],
    ['victim photo bytes (base64)', VICTIM_PHOTO.toString('base64')],
    ['victim person id', victimIds.person],
    ['victim person name', 'Victim Hand'],
    ['victim pay', '5432.10'],
    ['victim pay due', '6543.21'],
    ['victim mark note', 'Victim fever'],
    ['victim staff payment id', victimStaffPayment as string],
    ['victim staff payment number', 'QZX/SP2627/0001'],
    ['victim let go entry', victimLetGo as string],
    ...before.auth_user.map((row): [string, string] => ['login id', String(row.id)]),
    ...before.auth_account.map((row): [string, string] => ['password hash', String(row.password)]),
    ...before.auth_session.map((row): [string, string] => ['session token', String(row.token)]),
  ];
});

afterAll(async () => {
  await app?.close();
  await closeDb();
});

// Every route that declares branch: true. Each case sends a branch the caller is not assigned to, as a staff member of branch 1.
const BRANCH_CASES: Record<string, (client: Client, id: string) => Promise<Reply>> = {
  'POST /ai/ask': (client, id) => client.post('/ai/ask', { chatId: null, question: 'x' }, { 'x-branch-id': id }),
  'POST /branch/status': (client, id) => client.post('/branch/status', { isOpen: false }, { 'x-branch-id': id }),
  'GET /attendance/day': (client, id) => client.get('/attendance/day', { 'x-branch-id': id }),
  'PUT /attendance/day': (client, id) => client.put('/attendance/day', attendanceFor(randomUUID()), { 'x-branch-id': id }),
  'POST /attendance/fill': (client, id) => client.post('/attendance/fill', { date: '2026-01-05', mark: 'present' }, { 'x-branch-id': id }),
  'GET /attendance/month': (client, id) => client.get('/attendance/month?month=2026-01', { 'x-branch-id': id }),
  'GET /attendance/others': (client, id) => client.get('/attendance/others', { 'x-branch-id': id }),
  'POST /products': (client, id) => client.post('/products', productBody({ requestKey: randomUUID() }), { 'x-branch-id': id }),
  'GET /products': (client, id) => client.get('/products?sort=name&offset=0', { 'x-branch-id': id }),
  'GET /products/summary': (client, id) => client.get('/products/summary', { 'x-branch-id': id }),
  'GET /product-details/labels': (client, id) => client.get('/product-details/labels', { 'x-branch-id': id }),
  'GET /products/:id': (client, id) => client.get(`/products/${randomUUID()}`, { 'x-branch-id': id }),
  'PUT /products/:id': (client, id) => client.put(`/products/${randomUUID()}`, productBody({ version: 0 }), { 'x-branch-id': id }),
  'DELETE /products/:id': (client, id) => client.del(`/products/${randomUUID()}`, { 'x-branch-id': id }),
  'GET /billing/products': (client, id) => client.get('/billing/products?offset=0', { 'x-branch-id': id }),
  'GET /billing/scan': (client, id) => client.get('/billing/scan?barcode=1', { 'x-branch-id': id }),
  'POST /billing/lines': (client, id) => client.post('/billing/lines', { variantIds: [] }, { 'x-branch-id': id }),
  'POST /bills': (client, id) => client.post('/bills', billFor(randomUUID()), { 'x-branch-id': id }),
  'POST /bills/search': (client, id) => client.post('/bills/search', {}, { 'x-branch-id': id }),
  'GET /bills/summary': (client, id) => client.get('/bills/summary?date=2026-01-05', { 'x-branch-id': id }),
  'GET /bills/week': (client, id) => client.get('/bills/week?date=2026-01-05', { 'x-branch-id': id }),
  'GET /bills/:id': (client, id) => client.get(`/bills/${randomUUID()}`, { 'x-branch-id': id }),
  'GET /bills/:id/cancel': (client, id) => client.get(`/bills/${randomUUID()}/cancel`, { 'x-branch-id': id }),
  'POST /bills/:id/cancel': (client, id) =>
    client.post(`/bills/${randomUUID()}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'keep', seenGiveBack: '0' }, { 'x-branch-id': id }),
  'GET /bills/by-number': (client, id) => client.get('/bills/by-number?number=X', { 'x-branch-id': id }),
  'GET /bills/:id/return': (client, id) => client.get(`/bills/${randomUUID()}/return`, { 'x-branch-id': id }),
  'POST /bills/:id/returns': (client, id) => client.post(`/bills/${randomUUID()}/returns`, returnFor(), { 'x-branch-id': id }),
  'POST /bills/:id/exchange': (client, id) => client.post(`/bills/${randomUUID()}/exchange`, exchangeFor(), { 'x-branch-id': id }),
  'GET /returns/:id': (client, id) => client.get(`/returns/${randomUUID()}`, { 'x-branch-id': id }),
  'POST /returns/search': (client, id) => client.post('/returns/search', {}, { 'x-branch-id': id }),
  'POST /stock/in': (client, id) =>
    client.post('/stock/in', { requestKey: randomUUID(), variantId: randomUUID(), qty: '1', inPieces: false, expiryDate: null, source: '', notes: '' }, { 'x-branch-id': id }),
  'POST /stock/out': (client, id) =>
    client.post('/stock/out', { requestKey: randomUUID(), variantId: randomUUID(), qty: '1', inPieces: false, reasonId: randomUUID(), isLoss: false, notes: '' }, { 'x-branch-id': id }),
  'POST /consumables/use': (client, id) => client.post('/consumables/use', { requestKey: randomUUID(), variantId: randomUUID(), qty: '1', inPieces: false, notes: '' }, { 'x-branch-id': id }),
  'POST /stock/uses/:id/put-back': (client, id) => client.post(`/stock/uses/${randomUUID()}/put-back`, { requestKey: randomUUID(), qty: '1', notes: '' }, { 'x-branch-id': id }),
  'GET /consumables/count': (client, id) => client.get('/consumables/count', { 'x-branch-id': id }),
  'POST /consumables/count': (client, id) =>
    client.post('/consumables/count', { requestKey: randomUUID(), lines: [{ variantId: randomUUID(), seen: { packs: '0', loose: '0' }, found: { packs: '1', loose: '0' } }] }, { 'x-branch-id': id }),
  'GET /consumables/uses': (client, id) => client.get('/consumables/uses', { 'x-branch-id': id }),
  'GET /assets/people': (client, id) => client.get('/assets/people', { 'x-branch-id': id }),
  'POST /stock/shortage/clear': (client, id) =>
    client.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: randomUUID(), notes: '', seen: { packs: '0', loose: '0' } }, { 'x-branch-id': id }),
  'GET /products/:id/batches': (client, id) => client.get(`/products/${randomUUID()}/batches`, { 'x-branch-id': id }),
  'GET /products/:id/history': (client, id) => client.get(`/products/${randomUUID()}/history`, { 'x-branch-id': id }),
  'PATCH /stock/batches/:id': (client, id) => client.patch(`/stock/batches/${randomUUID()}`, { version: 0, expiryDate: null }, { 'x-branch-id': id }),
  'POST /products/import/preview': (client, id) => client.post('/products/import/preview', 'Name,Unit,Sell price\nRice,pcs,10', { 'content-type': 'text/csv', 'x-branch-id': id }),
  'POST /products/import': (client, id) =>
    client.post(`/products/import?key=${randomUUID()}`, 'Name,Unit,Sell price\nRice,pcs,10', { 'content-type': 'text/csv', 'x-branch-id': id }),
  'POST /customers/:id/payments': (client, id) =>
    client.post(`/customers/${randomUUID()}/payments`, { requestKey: randomUUID(), amount: '1', method: 'cash' }, { 'x-branch-id': id }),
  'POST /customers/:id/opening': (client, id) =>
    client.post(`/customers/${randomUUID()}/opening`, { requestKey: randomUUID(), amount: '1', date: '2026-01-05' }, { 'x-branch-id': id }),
  'POST /customers/:id/write-offs': (client, id) =>
    client.post(`/customers/${randomUUID()}/write-offs`, { requestKey: randomUUID(), amount: '1', reason: 'x' }, { 'x-branch-id': id }),
  'POST /customers/:id/refunds': (client, id) =>
    client.post(`/customers/${randomUUID()}/refunds`, { requestKey: randomUUID(), amount: '1', method: 'cash' }, { 'x-branch-id': id }),
  'POST /customers/:id/entries/:entryId/reverse': (client, id) =>
    client.post(`/customers/${randomUUID()}/entries/${randomUUID()}/reverse`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': id }),
  'POST /stock/batches/:id/write-off': (client, id) => client.post(`/stock/batches/${randomUUID()}/write-off`, { version: 0 }, { 'x-branch-id': id }),
  'POST /suppliers/:id/payments': (client, id) => client.post(`/suppliers/${randomUUID()}/payments`, paymentFor(), { 'x-branch-id': id }),
  'POST /supplier-payments/:id/undo': (client, id) => client.post(`/supplier-payments/${randomUUID()}/undo`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': id }),
  'POST /pay/people/:id/payments': (client, id) => client.post(`/pay/people/${randomUUID()}/payments`, staffPayFor(), { 'x-branch-id': id }),
  'POST /pay/payments/:id/undo': (client, id) => client.post(`/pay/payments/${randomUUID()}/undo`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': id }),
  'POST /purchases': (client, id) => client.post('/purchases', purchaseFor(randomUUID()), { 'x-branch-id': id }),
  'POST /purchases/search': (client, id) => client.post('/purchases/search', {}, { 'x-branch-id': id }),
  'GET /purchases/unpriced': (client, id) => client.get('/purchases/unpriced', { 'x-branch-id': id }),
  'GET /products/:id/deliveries': (client, id) => client.get(`/products/${randomUUID()}/deliveries`, { 'x-branch-id': id }),
  'PUT /purchases/:id': (client, id) => client.put(`/purchases/${randomUUID()}`, changeFor(), { 'x-branch-id': id }),
  'POST /assets/buy': (client, id) => client.post('/assets/buy', { requestKey: randomUUID(), supplierId: randomUUID(), billState: 'later', billDate: aDay(), assets: [{ name: 'Own thing', price: '1', gstRate: '0' }] }, { 'x-branch-id': id }),
  'PUT /assets/purchases/:id': (client, id) => client.put(`/assets/purchases/${randomUUID()}`, { requestKey: randomUUID(), version: 1, billState: 'later', billDate: aDay(), lines: [{ lineNo: 1, price: '1', gstRate: '0' }] }, { 'x-branch-id': id }),
  'POST /assets/purchases/:id/cancel': (client, id) => client.post(`/assets/purchases/${randomUUID()}/cancel`, cancelFor(), { 'x-branch-id': id }),
  'POST /assets/:id/jobs': (client, id) => client.post(`/assets/${randomUUID()}/jobs`, { requestKey: randomUUID(), kind: 'service', sentOn: aDay() }, { 'x-branch-id': id }),
  'POST /assets/jobs/:id/expense': (client, id) => client.post(`/assets/jobs/${randomUUID()}/expense`, { requestKey: randomUUID(), categoryId: randomUUID(), costDate: aDay(), amount: '1', pay: null }, { 'x-branch-id': id }),
  'POST /assets/:id/sell': (client, id) => client.post(`/assets/${randomUUID()}/sell`, { requestKey: randomUUID(), version: 1, onDay: aDay(), amount: '1', way: 'cash' }, { 'x-branch-id': id }),
  'POST /assets/sales/:id/undo': (client, id) => client.post(`/assets/sales/${randomUUID()}/undo`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': id }),
  'POST /purchases/:id/cancel': (client, id) => client.post(`/purchases/${randomUUID()}/cancel`, cancelFor(), { 'x-branch-id': id }),
  'POST /purchases/:id/returns': (client, id) => client.post(`/purchases/${randomUUID()}/returns`, goodsBackFor(), { 'x-branch-id': id }),
  'POST /supplier-returns/:id/arrived': (client, id) => client.post(`/supplier-returns/${randomUUID()}/arrived`, onReturnFor.arrived(), { 'x-branch-id': id }),
  'POST /supplier-returns/:id/given-up': (client, id) => client.post(`/supplier-returns/${randomUUID()}/given-up`, onReturnFor['given-up'](), { 'x-branch-id': id }),
  'POST /supplier-returns/:id/undo': (client, id) => client.post(`/supplier-returns/${randomUUID()}/undo`, onReturnFor.undo(), { 'x-branch-id': id }),
  'PUT /purchases/:id/photos/:no': (client, id) => client.put(`/purchases/${randomUUID()}/photos/1`, LOGO, { 'content-type': 'image/png', 'x-branch-id': id }),
  'DELETE /purchases/:id/photos/:no': (client, id) => client.del(`/purchases/${randomUUID()}/photos/1`, { 'x-branch-id': id }),
  'POST /suppliers': (client, id) => client.post('/suppliers', { requestKey: randomUUID(), name: 'x' }, { 'x-branch-id': id }),
  'POST /suppliers/:id/opening': (client, id) => client.post(`/suppliers/${randomUUID()}/opening`, { amount: '1', date: '2026-01-05' }, { 'x-branch-id': id }),
  'POST /expenses': (client, id) => client.post('/expenses', expenseFor(randomUUID()), { 'x-branch-id': id }),
  'POST /expenses/search': (client, id) => client.post('/expenses/search', {}, { 'x-branch-id': id }),
  'GET /expenses/payees': (client, id) => client.get('/expenses/payees', { 'x-branch-id': id }),
  'PATCH /expenses/:id/months': (client, id) => client.patch(`/expenses/${randomUUID()}/months`, { version: 1, months: 12 }, { 'x-branch-id': id }),
  'PATCH /expenses/:id': (client, id) => client.patch(`/expenses/${randomUUID()}`, { version: 1 }, { 'x-branch-id': id }),
  'POST /expenses/:id/pay': (client, id) => client.post(`/expenses/${randomUUID()}/pay`, { requestKey: randomUUID(), version: 1, pay: null }, { 'x-branch-id': id }),
  'POST /expenses/:id/refuse': (client, id) => client.post(`/expenses/${randomUUID()}/refuse`, expenseUndo(), { 'x-branch-id': id }),
  'POST /expenses/:id/cancel': (client, id) => client.post(`/expenses/${randomUUID()}/cancel`, expenseUndo(), { 'x-branch-id': id }),
  'PUT /expenses/:id/photos/:no': (client, id) => client.put(`/expenses/${randomUUID()}/photos/1`, LOGO, { 'content-type': 'image/png', 'x-branch-id': id }),
  'DELETE /expenses/:id/photos/:no': (client, id) => client.del(`/expenses/${randomUUID()}/photos/1`, { 'x-branch-id': id }),
  'GET /cashbook/here': (client, id) => client.get('/cashbook/here', { 'x-branch-id': id }),
  'GET /cashbook/drawer': (client, id) => client.get('/cashbook/drawer', { 'x-branch-id': id }),
  'POST /cashbook/counts': (client, id) => client.post('/cashbook/counts', countFor(), { 'x-branch-id': id }),
  'GET /cashbook/counts': (client, id) => client.get('/cashbook/counts', { 'x-branch-id': id }),
  'GET /cashbook/counts/:no': (client, id) => client.get('/cashbook/counts/1', { 'x-branch-id': id }),
  'POST /cashbook/counts/:no/note': (client, id) => client.post('/cashbook/counts/1/note', { note: 'x' }, { 'x-branch-id': id }),
  'POST /cashbook/lines/search': (client, id) => client.post('/cashbook/lines/search', {}, { 'x-branch-id': id }),
  'POST /cashbook/money': (client, id) => client.post('/cashbook/money', moneyFor(null), { 'x-branch-id': id }),
  'POST /cashbook/moves': (client, id) => client.post('/cashbook/moves', moveFor({ accountId: randomUUID() }), { 'x-branch-id': id }),
  'POST /cashbook/lines/:id/undo': (client, id) => client.post(`/cashbook/lines/${randomUUID()}/undo`, { requestKey: randomUUID(), reason: 'x' }, { 'x-branch-id': id }),
  'POST /cashbook/banks/:id/checks': (client, id) => client.post(`/cashbook/banks/${randomUUID()}/checks`, { requestKey: randomUUID(), shown: '1' }, { 'x-branch-id': id }),
  'POST /cashbook/checks/:id/difference': (client, id) => client.post(`/cashbook/checks/${randomUUID()}/difference`, { requestKey: randomUUID() }, { 'x-branch-id': id }),
};

describe('isolation across every shop route', () => {
  it('has one case for every shop route, and every case has a route', () => {
    expect(coverage(routes, CASES.map((c) => c.route))).toEqual({ uncovered: [], stale: [] });
  });

  it("gives every route with a parameter or wildcard a case that sends shop B's id, unless it is listed as naming no record", () => {
    for (const r of routes.filter((r) => /[:*]/.test(r.url) && !isAutoHead(routes, r))) {
      const key = `${r.method} ${r.url}`;
      if (NAMES_NO_RECORD.includes(key)) continue;
      const sends = CASES.filter((c) => c.route === key && c.victim !== undefined);
      expect(sends.length, key).toBeGreaterThan(0);
    }
    // A listed route that no longer exists fails here, so the list cannot hide a route that was renamed or removed.
    for (const key of NAMES_NO_RECORD) {
      expect(routes.some((r) => `${r.method} ${r.url}` === key), `stale exemption ${key}`).toBe(true);
    }
  });

  it("reads shop A's own settings, not shop B's", async () => {
    const reply = await clients.owner.get('/shop/settings');
    expect(JSON.parse(reply.body).expiringSoonDays).toBe(37);
  });

  it("replays shop A's own answer for a request key that shop B also stored", async () => {
    const reply = await clients.owner.post('/products', { ...productBody(), requestKey: VICTIM_REQUEST_KEY }, { 'x-branch-id': aBranchId });
    expect(reply.statusCode).toBe(201);
    expect(JSON.parse(reply.body)).toEqual({ id: A_REPLY });
  });

  it('reports a shop route with no case, and a case with no route', async () => {
    // A route added after buildApp is still collected, so a new route cannot skip the test.
    const probeRoutes: Route[] = [];
    const probe = await collectingApp(probeRoutes, silent());
    try {
      probe.get('/shop/probe-extra', { config: { access: 'shop' } }, async () => ({ ok: true }));
      expect(coverage(probeRoutes, [...CASES.map((c) => c.route), 'PATCH /shop/ghost'])).toEqual({
        uncovered: ['GET /shop/probe-extra'],
        stale: ['PATCH /shop/ghost'],
      });
    } finally {
      await probe.close();
    }
  });

  it('has one branch case for every route that declares branch, and every case has a route', () => {
    expect(coverage(routes.filter((r) => r.branch), Object.keys(BRANCH_CASES))).toEqual({ uncovered: [], stale: [] });
  });

  for (const [route, send] of Object.entries(BRANCH_CASES)) {
    it(`${route} as shop A's manager refuses a branch the manager is not assigned to`, async () => {
      const reply = await send(clients.manager, otherBranchId);
      expect(reply.statusCode).toBe(403);
      expect(JSON.parse(reply.body).error.code).toBe('BRANCH_NOT_ALLOWED');
    });
  }

  for (const c of CASES) {
    for (const run of c.runs) {
      const name = `${c.route}${c.label ? ` (${c.label})` : ''} as shop A's ${run} leaks nothing of shop B`;
      it(name, async () => {
        const client = clients[run];
        if (c.victim === undefined) {
          const reply = await c.send(client, run, '');
          expect(reply.statusCode).toBe(c.status);
          expect(leaks(reply)).toEqual([]);
          return;
        }
        const own = await c.send(client, run, victimIds[c.victim]);
        const unknown = await c.send(client, run, randomUUID());
        expect(own.statusCode).toBe(c.status);
        expect(JSON.parse(own.body).error.code).toBe(c.code);
        expect(leaks(own)).toEqual([]);
        expect(leaks(unknown)).toEqual([]);
        expect(refusal(own)).toEqual(refusal(unknown));
      });
    }
  }

  it("leaves shop B's rows and login rows exactly as they were", async () => {
    expect(before.app_user).toHaveLength(2);
    expect(before.auth_session.length).toBeGreaterThanOrEqual(2);
    expect(before.shop[0].logo_version).not.toBeNull();
    expect(await snapshotVictim(victimShopId)).toEqual(before);
  });
});

// The stock routes with a branch header act on that branch and no other, even for an Owner assigned to both.
describe("stock routes act in the header's branch", () => {
  it('stock in and out, change of expiry, write-off and both reads touch only the branch the header names', async () => {
    const [{ id: tea }] = await asSuperuser(
      "insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select $1, 'Header tea', id, 0, true from unit where shop_id = $1 and name = 'pcs' returning id",
      [aShopId],
    );
    const [{ id: variant }] = await asSuperuser(
      'insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 10, 1) returning id',
      [aShopId, tea],
    );
    const [{ id: reason }] = await asSuperuser('select id from stock_reason where shop_id = $1 and not is_loss and not is_use limit 1', [aShopId]);
    const [{ id: mainBatch }] = await asSuperuser(
      batchSql(5),
      [aShopId, aBranchId, variant, '2027-05-01'],
    );
    const [{ id: otherBatch }] = await asSuperuser(
      batchSql(7),
      [aShopId, otherBranchId, variant, '2027-06-01'],
    );
    const owner = clients.owner;
    const header = { 'x-branch-id': otherBranchId };
    const packsIn = async (branch: string) =>
      (await asSuperuser('select qty::text as packs from stock_batch where variant_id = $1 and branch_id = $2 order by expiry_date', [variant, branch])).map((r) => r.packs);

    const listed = await owner.get(`/products/${tea}/batches`, header);
    expect(listed.statusCode).toBe(200);
    expect(JSON.parse(listed.body).items.map((b: { id: string }) => b.id)).toEqual([otherBatch]);

    const added = await owner.post('/stock/in', { requestKey: randomUUID(), variantId: variant, qty: '1', inPieces: false, expiryDate: '2027-06-01', source: '', notes: '' }, header);
    expect(added.statusCode).toBe(200);
    expect(JSON.parse(added.body).stock).toEqual({ packs: '8', loose: '0' });
    expect(await packsIn(aBranchId)).toEqual(['5.000']);

    const taken = await owner.post('/stock/out', { requestKey: randomUUID(), variantId: variant, qty: '2', inPieces: false, reasonId: reason, isLoss: false, notes: '' }, header);
    expect(taken.statusCode).toBe(200);
    expect(await packsIn(aBranchId)).toEqual(['5.000']);

    const version = async () => (await asSuperuser('select version from stock_batch where id = $1', [otherBatch]))[0]!.version;
    const moved = await owner.patch(`/stock/batches/${otherBatch}`, { version: await version(), expiryDate: '2027-07-01' }, header);
    expect(moved.statusCode).toBe(204);
    const [{ expiry_date: changed }] = await asSuperuser('select expiry_date::text from stock_batch where id = $1', [otherBatch]);
    expect(changed).toBe('2027-07-01');
    const [{ expiry_date: untouched }] = await asSuperuser('select expiry_date::text from stock_batch where id = $1', [mainBatch]);
    expect(untouched).toBe('2027-05-01');

    const written = await owner.post(`/stock/batches/${otherBatch}/write-off`, { version: await version() }, header);
    expect(written.statusCode).toBe(204);
    expect(await packsIn(aBranchId)).toEqual(['5.000']);

    const log = await owner.get(`/products/${tea}/history`, header);
    const rows = JSON.parse(log.body).items as { type: string }[];
    expect(rows.map((r) => r.type)).toEqual(['write_off', 'expiry_change', 'out', 'in']);
    const mainLog = JSON.parse((await owner.get(`/products/${tea}/history`, { 'x-branch-id': aBranchId })).body).items;
    expect(mainLog).toEqual([]);
  });
});

// The product list, its summary and its labels read the branch the header names, and nothing else.
describe("product list routes act in the header's branch", () => {
  it('a product stocked only in the other branch shows there and nowhere else', async () => {
    const [{ id: variant }] = await asSuperuser(
      `with p as (
         insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry, details)
         select $1, 'Branch list tea', id, 0, false, '[{"label": "Blend", "value": "x"}]' from unit where shop_id = $1 and name = 'pcs'
         returning id)
       insert into variant (shop_id, product_id, price, sort_order) select $1, p.id, 10, 1 from p returning id`,
      [aShopId],
    );
    const owner = clients.owner;
    const main = { 'x-branch-id': aBranchId };
    const other = { 'x-branch-id': otherBranchId };
    const summary = async (header: Record<string, string>) => JSON.parse((await owner.get('/products/summary', header)).body);
    const beforeMain = await summary(main);
    const beforeOther = await summary(other);

    await asSuperuser(batchSql(8), [aShopId, otherBranchId, variant, null]);

    const listed = async (header: Record<string, string>) => {
      const r = await owner.get('/products?search=Branch%20list%20tea&sort=name&offset=0', header);
      expect(r.statusCode).toBe(200);
      return JSON.parse(r.body).items[0] as { variants: { stock: { packs: string }; status: string }[] };
    };
    expect(await listed(other)).toMatchObject({ variants: [{ stock: { packs: '8' }, status: 'ok' }] });
    expect(await listed(main)).toMatchObject({ variants: [{ stock: { packs: '0' }, status: 'out' }] });

    const afterMain = await summary(main);
    const afterOther = await summary(other);
    expect(parseMoney(afterOther.stockValue) - parseMoney(beforeOther.stockValue)).toBe(8000n);
    expect(afterMain.stockValue).toBe(beforeMain.stockValue);
    // The product had no stock, so it was out in both branches. Stock in the other branch makes it ok there only.
    expect(afterOther.lowOrOut - beforeOther.lowOrOut).toBe(-1);
    expect(afterMain.lowOrOut - beforeMain.lowOrOut).toBe(0);

    const labels = await owner.get('/product-details/labels', other);
    expect(JSON.parse(labels.body).items).toContain('Blend');
  });
});
