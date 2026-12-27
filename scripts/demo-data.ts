// Fills a shop with demo data, through the app's own routes, so that stock, costs, balances and the cash book agree.
// Usage: node --env-file=.env scripts/demo-data.ts <shop-code>
// For trying Vyom only: refused in production, and refused for a shop that already has demo data. Back up first: what
// it writes can't be taken out again one by one.
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { buildApp } from '../src/app.ts';
import { createLogin, endSessions, hashPassword, shopLoginEmail } from '../src/auth/credentials.ts';
import { config } from '../src/config.ts';
import { closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { appUser, branch, shop, userBranch } from '../src/db/schema.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { ALL_PERMISSIONS, ROLE_PRESETS } from '../src/shared/permissions.ts';

type Body = Record<string, any>;
const LOADER = 'demo-setup';

const slug = process.argv[2];
if (!slug) throw new Error('Name the shop: node --env-file=.env scripts/demo-data.ts <shop-code>');
if (config.NODE_ENV === 'production') throw new Error('Demo data is not for production.');

const app = await buildApp();
try {
  await fill();
} finally {
  await app.close();
  await closeDb();
}

async function fill() {
  const [found] = await withPlatform((tx) => tx.select({ id: shop.id }).from(shop).where(eq(shop.slug, slug!)));
  if (!found) throw new Error(`There is no shop with the code ${slug}.`);
  const shopId = found.id;

  // A login of its own does the work, and is archived at the end: nobody's password is needed or changed.
  const password = randomBytes(18).toString('base64url');
  const hash = await hashPassword(password, null);
  const loader = await withShop(shopId, async (tx) => {
    const [old] = await tx.select({ id: appUser.id }).from(appUser).where(and(eq(appUser.shopId, shopId), eq(appUser.userId, LOADER)));
    if (old) throw new Error(`${slug} already has demo data (the login ${LOADER} exists).`);
    const [b] = await tx.select({ id: branch.id }).from(branch).where(and(eq(branch.shopId, shopId), isNull(branch.archivedAt))).orderBy(branch.createdAt).limit(1);
    if (!b) throw new Error('The shop needs a branch first.');
    const authUserId = await createLogin(tx, { email: shopLoginEmail(shopId, LOADER), name: 'Demo data', password: hash });
    const [u] = await tx.insert(appUser).values({ shopId, authUserId, userId: LOADER, name: 'Demo data', role: 'Staff', perms: ALL_PERMISSIONS }).returning({ id: appUser.id });
    await tx.insert(userBranch).values({ shopId, userId: u!.id, branchId: b.id });
    return { id: u!.id, authUserId, branchId: b.id };
  });
  try {
    await write(password, loader.branchId);
  } finally {
    await withShop(shopId, async (tx) => {
      await tx.update(appUser).set({ archivedAt: new Date() }).where(and(eq(appUser.shopId, shopId), eq(appUser.id, loader.id)));
      await endSessions(tx, loader.authUserId);
    });
  }
}

async function write(password: string, branchId: string) {
  let cookie = '';
  async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, body?: Body): Promise<Body> {
    const r = await app.inject({
      method, url, payload: body,
      headers: { 'x-proxy-secret': config.PROXY_SECRET, 'x-client-ip': '127.0.0.1', 'x-branch-id': branchId, ...(cookie && { cookie }) },
    });
    if (r.statusCode >= 300) throw new Error(`${method} ${url}: ${r.statusCode} ${r.body}\n${JSON.stringify(body)}`);
    const set = r.headers['set-cookie'];
    if (!cookie && set) cookie = [set].flat().map((c) => c.split(';')[0]).join('; ');
    return r.body ? JSON.parse(r.body) : {};
  }
  const get = (url: string) => call('GET', url);
  const post = (url: string, body: Body) => call('POST', url, { requestKey: randomUUID(), ...body });
  await call('POST', '/auth/login', { slug, userId: LOADER, password });

  // The same data each time.
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const pick = <T,>(list: T[]): T => list[random(list.length)]!;

  const here = await get('/cashbook/here');
  const day = (ago: number) => new Date(Date.parse(`${here.today}T00:00:00Z`) - ago * 86_400_000).toISOString().slice(0, 10);
  // Cash is paid today, bank money on the day itself.
  const cash = (amount: string) => ({ date: here.today, parts: [{ way: 'cash', accountId: null, amount }], cash: 'now', lastCountAt: here.lastCountAt });
  const bank = (amount: string, ago: number, way = 'transfer') => ({ date: day(ago), parts: [{ way, accountId: null, amount }], lastCountAt: here.lastCountAt });

  const { branches } = await get('/bank-accounts');
  const bankId = branches.find((b: Body) => b.id === branchId).upiAccountId as string;
  await post('/cashbook/money', { kind: 'owner_in', amount: '5000', accountId: null, date: here.today, note: 'Change for the drawer', cash: 'now', lastCountAt: here.lastCountAt });
  const books = (await get('/cashbook/banks')).accounts.find((a: Body) => a.id === bankId);
  if (!books.lastCheck) await post(`/cashbook/banks/${bankId}/checks`, { shown: '85000' });

  // ─── Products ─────────────────────────────────────────────────────────────
  const lists = await get('/lists');
  const unit = (name: string) => lists.units.find((u: Body) => u.name === name).id as string;
  const categories = new Map<string, string>(lists.categories.map((c: Body) => [c.name, c.id]));
  async function category(name: string) {
    if (!categories.has(name)) categories.set(name, (await call('POST', '/lists/categories', { name })).id);
    return categories.get(name)!;
  }
  type Item = { variantId: string; price: string; piecePrice: string | null; gstRate: string; name: string; unit: string; product: string };
  const items = new Map<string, Item>();
  let barcode = 200000000100; // the 2… range is for a shop's own labels
  async function product(cat: string, name: string, u: string, price: string, cost: string | null, gstRate: string, opening: string | null, o: Body = {}) {
    const { sizes, piece, pieceUnit, packSize, expiry, ...fields } = o;
    const variants = ((sizes as string[] | undefined) ?? [null]).map((size) => ({
      optionValues: size === null ? [] : [size], price, costPrice: cost, piecePrice: piece ?? null, barcode: String(barcode++),
      ...(opening !== null && { openingQty: opening }), ...(expiry !== undefined && { openingExpiry: day(-expiry) }),
    }));
    const { id } = await post('/products', {
      name, categoryId: await category(cat), unitId: unit(u), hsn: '', gstRate, tracksExpiry: false, lowStockLevel: null,
      packSize: packSize ?? null, pieceUnitId: pieceUnit ? unit(pieceUnit) : null, optionNames: sizes ? ['Size'] : [], details: [], ...fields, variants,
    });
    const made = await get(`/products/${id}`);
    for (const v of made.variants) {
      const label = v.optionValues.length ? `${name} ${v.optionValues[0]}` : name;
      items.set(label, { variantId: v.id, price, piecePrice: piece ?? null, gstRate, name: label, unit: u, product: id });
    }
  }
  await product('Groceries', 'Basmati rice 5 kg', 'pack', '640', '520', '5', '12');
  await product('Groceries', 'Wheat flour 10 kg', 'pack', '460', '390', '5', '15');
  await product('Groceries', 'Sugar loose', 'kg', '48', '41', '5', '60');
  await product('Groceries', 'Toor dal loose', 'kg', '165', '138', '5', '35');
  await product('Groceries', 'Sunflower oil 1 l', 'pcs', '155', '132', '5', '30', { tracksExpiry: true, expiry: 160 });
  await product('Groceries', 'Tea 250 g', 'pcs', '140', '112', '5', '24');
  await product('Groceries', 'Salt 1 kg', 'pcs', '28', '21', '0', '3', { lowStockLevel: '10' });
  await product('Groceries', 'Biscuits family pack', 'pcs', '60', null, '18', '0', { tracksExpiry: true });
  await product('Household', 'Bath soap', 'box', '480', '390', '18', '6', { packSize: '12', pieceUnit: 'pcs', piece: '42' });
  await product('Household', 'Detergent powder 1 kg', 'pcs', '125', '98', '18', '20');
  await product('Household', 'Steel water bottle', 'pcs', '349', '240', '18', '9');
  await product('Household', 'LED bulb 9 W', 'pcs', '110', '72', '18', '4');
  await product('Bakery', 'Milk bread', 'pcs', '45', '28', '0', null, { tracksExpiry: true });
  await product('Bakery', 'Butter bun', 'pcs', '15', '8', '5', null, { tracksExpiry: true });
  await product('Bakery', 'Fruit cake 500 g', 'pcs', '280', '170', '18', '5', { tracksExpiry: true, expiry: 4 });
  await product('Bakery', 'Curd 400 g', 'pcs', '40', '33', '5', '10', { tracksExpiry: true, expiry: 2 });
  await product('Hardware', 'Wood screw 40 mm', 'box', '180', '120', '18', '10', { packSize: '100', pieceUnit: 'pcs', piece: '2.50' });
  await product('Hardware', 'Wire nails 2 inch', 'kg', '110', '78', '18', '25');
  await product('Hardware', 'Wall paint white 4 l', 'pcs', '1150', '890', '18', '6');
  await product('Hardware', 'PVC pipe 1 inch', 'm', '65', '44', '18', '80');
  await product('Hardware', 'Door lock', 'pcs', '720', '510', '18', '0');
  await product('Footwear', 'Canvas shoes', 'pcs', '899', '610', '18', '4', { sizes: ['7', '8', '9'] });
  await product('Footwear', 'Rubber slippers', 'pcs', '199', '120', '5', '8', { sizes: ['6', '7', '8', '9'] });
  await product('Stationery', 'Notebook 200 pages', 'pcs', '70', '48', '12', '40');
  await product('Stationery', 'Ball pen', 'pack', '100', '65', '18', '8', { packSize: '10', pieceUnit: 'pcs', piece: '12' });
  await product('Services', 'Home delivery', 'pcs', '50', null, '0', null, { countsStock: false, returnable: false });
  const item = (name: string) => items.get(name) ?? (() => { throw new Error(`no product ${name}`); })();

  // ─── Suppliers and purchases ──────────────────────────────────────────────
  const supplier = async (name: string, contact: string, no: number, daysToPay: number | null, more: Body = {}) =>
    (await post('/suppliers', { name, contact, phone: `10000001${String(no).padStart(2, '0')}`, daysToPay, ...more })).id as string;
  const sharma = await supplier('Sharma Traders', 'Ramesh Sharma', 1, 15, { opening: { amount: '6500', date: day(28) }, note: 'Delivers on Tuesdays' });
  const om = await supplier('Om Hardware Supply', 'Prakash', 2, 30);
  const step = await supplier('Step Footwear Wholesale', 'Imran', 3, 10);
  const daily = await supplier('Daily Fresh Dairy', '', 4, null);
  const line = (name: string, qty: string, price: string | null, o: Body = {}) => ({ variantId: item(name).variantId, qty, price, gstRate: item(name).gstRate, ...o });
  const buy = async (supplierId: string, billNo: string | null, ago: number, lines: Body[], o: Body = {}) =>
    (await post('/purchases', { kind: 'purchase', supplierId, billState: billNo ? 'has' : 'later', billNo: billNo ?? '', billDate: day(ago), lines, ...o })).id as string;
  const p1 = await buy(sharma, 'ST-1187', 24, [line('Basmati rice 5 kg', '20', '510'), line('Wheat flour 10 kg', '15', '385'), line('Sugar loose', '50', '40.50'), line('Tea 250 g', '24', '110')], { charges: '350' });
  await buy(sharma, 'ST-1242', 9, [line('Sunflower oil 1 l', '36', '134', { expiryDate: day(-200) }), line('Biscuits family pack', '48', '44', { expiryDate: day(-90) }), line('Detergent powder 1 kg', '24', '99')], { discount: '120' });
  const p3 = await buy(om, '558', 18, [line('Wood screw 40 mm', '12', '118'), line('Wall paint white 4 l', '8', '905'), line('Door lock', '6', '505'), line('PVC pipe 1 inch', '100', '43')], { charges: '400' });
  const p4 = await buy(step, 'SF/77', 14, [line('Canvas shoes 8', '6', '615'), line('Canvas shoes 9', '6', '615'), line('Rubber slippers 7', '12', '118')]);
  await buy(daily, 'D-31', 1, [line('Curd 400 g', '24', '32', { expiryDate: day(-6) })], { pay: { ...cash('806.40'), amount: '806.40', anyway: true } });
  await buy(om, null, 2, [line('LED bulb 9 W', '40', null), line('Wire nails 2 inch', '20', null)], { note: 'Their bill comes with the next delivery' });
  const wrong = await buy(sharma, 'ST-1250', 3, [line('Notebook 200 pages', '30', '47')]);
  await post(`/purchases/${wrong}/cancel`, { version: (await get(`/purchases/${wrong}`)).version, reason: 'Entered twice' });
  for (const ago of [1, 0]) {
    await post('/purchases', { kind: 'made', billDate: day(ago), lines: [
      { variantId: item('Milk bread').variantId, qty: '25', price: '27', expiryDate: day(ago - 3) },
      { variantId: item('Butter bun').variantId, qty: '60', price: '8', expiryDate: day(ago - 2) }] });
  }
  const pay = (id: string, amount: string, how: Body, o: Body = {}) => post(`/suppliers/${id}/payments`, { ...how, amount, ...o });
  await pay(sharma, '15000', bank('15000', 12), { note: 'Oldest bills first' });
  await pay(om, '8000', bank('8000', 6, 'upi'), { picks: [p3] });
  await pay(step, '2000', cash('2000'));
  const back = (id: string, lineNo: number, qty: string, settle: string, reason: string) => post(`/purchases/${id}/returns`, { lines: [{ lineNo, qty }], reason, settle });
  await back(p1, 2, '2', 'less', 'Torn bags');
  const swap = await back(p4, 1, '2', 'replacement', 'Wrong colour');
  const swapId = (swap.return?.id ?? swap.returnId ?? swap.id) as string;
  await post(`/supplier-returns/${swapId}/arrived`, { lines: [{ lineNo: 1, qty: '1' }] });

  // ─── Customers ────────────────────────────────────────────────────────────
  const people = ['Asha Patel', 'Vikram Singh', 'Meena Joshi', 'Rahul Verma', 'Farida Khan', 'Suresh Nayak', 'Anita Das', 'Joseph D’Souza', 'Kavita Rao', 'Harpreet Kaur', 'Mohan Lal', 'Sunita Sahu']
    .map((name, i) => ({ name, phone: `10000002${String(i + 1).padStart(2, '0')}` }));
  const ids = new Map<string, string>();
  for (const [i, p] of people.entries()) ids.set(p.name, (await call('POST', '/customers', { ...p, ...(i % 4 === 0 && { address: 'Station Road, Jharsuguda' }) })).id);
  await call('PUT', `/customers/${ids.get('Vikram Singh')}/limit`, { limit: '5000' });
  await post(`/customers/${ids.get('Mohan Lal')}/opening`, { amount: '1850', date: day(40) });

  // ─── Bills ────────────────────────────────────────────────────────────────
  const settings = await get('/shop/settings');
  const seen = { pricesIncludeGst: settings.pricesIncludeGst, roundBills: settings.roundBills };
  type Sold = [name: string, qty: string, inPieces?: boolean];
  async function sell(lines: Sold[], how: 'cash' | 'upi' | 'card' | 'split' | 'udhaar' | 'part', who?: { name: string; phone: string }, off: Body | null = null) {
    const rows = lines.map(([name, qty, inPieces = false]) => ({ i: item(name), qty, inPieces, price: inPieces ? item(name).piecePrice! : item(name).price }));
    const { total } = billTotals(
      rows.map((r) => ({ price: parseMoney(r.price), qty: parseQty(r.qty), gstRate: parseMoney(r.i.gstRate), discount: null })),
      { kind: 'normal', pricesIncludeGst: seen.pricesIncludeGst, interstate: false, discount: off && { kind: off.kind, value: parseMoney(off.value) }, roundOff: seen.roundBills } as Parameters<typeof billTotals>[1],
    );
    const half = (total / 200n) * 100n;
    const parts = { cash: { cash: total }, upi: { upi: total }, card: { card: total }, udhaar: { udhaar: total }, split: { cash: half, upi: total - half }, part: { cash: half, udhaar: total - half } }[how];
    const bill = await post('/bills', {
      kind: 'normal', discount: off, customer: who ? { phone: who.phone, name: who.name } : null, seenTotal: formatMoney(total), seen,
      lines: rows.map((r) => ({ variantId: r.i.variantId, inPieces: r.inPieces, qty: r.qty, discount: null, seen: { price: r.price, gstRate: r.i.gstRate } })),
      payments: Object.fromEntries(Object.entries(parts).filter(([, v]) => v > 0n).map(([k, v]) => [k, formatMoney(v)])),
    });
    return bill.id as string;
  }
  const often: Sold[] = [['Milk bread', '1'], ['Butter bun', '4'], ['Sugar loose', '1.5'], ['Toor dal loose', '0.75'], ['Tea 250 g', '1'], ['Sunflower oil 1 l', '2'], ['Curd 400 g', '1'], ['Biscuits family pack', '1'],
    ['Bath soap', '2', true], ['Notebook 200 pages', '3'], ['Ball pen', '2', true], ['Wood screw 40 mm', '20', true], ['Wire nails 2 inch', '0.5'], ['Detergent powder 1 kg', '1'], ['Rubber slippers 8', '1'], ['LED bulb 9 W', '2']];
  for (let n = 0; n < 32; n++) {
    const lines = [...new Map(Array.from({ length: 1 + random(4) }, () => pick(often)).map((l) => [l[0], l])).values()];
    await sell(lines, pick(['cash', 'cash', 'upi', 'upi', 'card', 'split'] as const), random(3) === 0 ? pick(people) : undefined);
  }
  const [asha, vikram, meena, rahul, farida] = people as [typeof people[0], typeof people[0], typeof people[0], typeof people[0], typeof people[0]];
  await sell([['Wall paint white 4 l', '2'], ['Home delivery', '1']], 'udhaar', vikram);
  await sell([['Basmati rice 5 kg', '1'], ['Wheat flour 10 kg', '1']], 'part', meena);
  await sell([['PVC pipe 1 inch', '12'], ['Door lock', '1']], 'udhaar', rahul);
  await sell([['Canvas shoes 9', '1'], ['Steel water bottle', '1']], 'card', farida, { kind: 'percent', value: '10' });
  await sell([['Salt 1 kg', '5']], 'cash'); // more than there is: sold without stock
  const cancelled = await sell([['Fruit cake 500 g', '1']], 'cash');
  const returned = await sell([['Canvas shoes 7', '1'], ['Rubber slippers 9', '1']], 'cash', asha);
  const kept = await sell([['Steel water bottle', '1']], 'upi', farida);
  const preview = await get(`/bills/${cancelled}/cancel`);
  await post(`/bills/${cancelled}/cancel`, { reason: 'Customer changed their mind', money: 'give_back', method: 'cash', seenGiveBack: preview.giveBack });
  const goodsBack = (lineNo: number) => [{ lineNo, qty: '1', sellable: true }];
  await post(`/bills/${returned}/returns`, {
    lines: goodsBack(2), reason: 'Too small', give: 'money', method: 'cash', outsideRules: false,
    seen: { value: '199.00', lowered: '0.00', give: '199.00', returns: 0 },
  });
  const notebook = item('Notebook 200 pages');
  await post(`/bills/${kept}/exchange`, {
    back: { lines: goodsBack(1), reason: 'Wanted something else', outsideRules: false },
    bill: {
      kind: 'normal', discount: null, customer: { phone: farida.phone, name: farida.name }, payments: { cash: '1.00' }, seenTotal: '350.00', seen,
      lines: [{ variantId: notebook.variantId, inPieces: false, qty: '5', discount: null, seen: { price: '70', gstRate: '12' } }],
    },
    rest: { give: null }, seen: { value: '349.00', lowered: '0.00', used: '349.00', give: '0.00', returns: 0 },
  });
  const collect = (name: string, amount: string, method: string) => post(`/customers/${ids.get(name)}/payments`, { amount, method, lastCountAt: here.lastCountAt });
  await collect('Vikram Singh', '1000', 'upi');
  await collect('Mohan Lal', '500', 'cash');

  // ─── Stock by hand ────────────────────────────────────────────────────────
  const reasons = lists.reasons as Body[];
  const out = async (name: string, qty: string, reason: string, notes: string) => {
    const r = reasons.find((x) => x.name === reason);
    if (r) await post('/stock/out', { variantId: item(name).variantId, qty, inPieces: false, reasonId: r.id, isLoss: r.isLoss, notes });
  };
  await out('LED bulb 9 W', '2', 'Damaged', 'Broken on the shelf');
  await out('Tea 250 g', '1', 'Used in the shop', '');
  await out('Butter bun', '6', 'Given away', 'Tasting');
  await post('/stock/in', { variantId: item('Steel water bottle').variantId, qty: '3', inPieces: false, expiryDate: null, source: 'Found in the store room', notes: '' });

  // ─── Expenses and the rest of the cash book ───────────────────────────────
  const kinds = (await get('/expense-categories')).items as Body[];
  const expense = (category: string, amount: string, ago: number, payee: string, pay: Body | null, more: Body = {}) =>
    post('/expenses', { categoryId: (kinds.find((k) => k.name === category) ?? kinds[0]!).id, costDate: day(ago), amount, payee, pay, ...more });
  await expense('Rent', '12000', 21, 'Shop landlord', bank('12000', 21), { note: 'December' });
  await expense('Electricity and water', '2340', 16, 'Electricity office', bank('2340', 16, 'upi'), { payeeBillNo: 'EL-20931' });
  await expense('Phone and internet', '799', 11, 'Internet company', bank('799', 11, 'upi'), { gst: '121.88' });
  await expense('Transport and fuel', '350', 0, 'Auto driver', cash('350'), { note: 'Goods from the wholesale market' });
  await expense('Cleaning', '180', 0, '', cash('180'));
  await expense('Repairs', '1500', 2, 'Electrician', null, { note: 'Waiting for approval' });
  const wrongOne = await expense('Stationery', '240', 5, 'Paper shop', null);
  await post(`/expenses/${wrongOne.id}/refuse`, { version: wrongOne.version, reason: 'Already paid last month' });

  await post('/cashbook/moves', { from: { branchId }, to: { accountId: bankId }, amount: '2000', date: here.today, note: 'Put in the bank', cashFrom: 'now', lastCountAt: here.lastCountAt });
  await post('/cashbook/money', { kind: 'owner_out', amount: '3000', accountId: bankId, date: day(4), note: 'For home' });

  // ─── Staff ────────────────────────────────────────────────────────────────
  const logins: string[] = [];
  for (const [userId, name, role] of [['demo-cashier', 'Demo Cashier', 'Cashier'], ['demo-stock', 'Demo Storekeeper', 'Storekeeper']] as const) {
    const first = randomBytes(6).toString('hex');
    await call('POST', '/staff', { userId, name, password: first, permissions: ROLE_PRESETS[role], branchIds: [branchId] });
    logins.push(`${userId} (${role}), first password ${first}`);
  }

  // The drawer counted, ten rupees short.
  const drawer = await get('/cashbook/drawer');
  const now = await get('/cashbook/here');
  await post('/cashbook/counts', { counted: formatMoney(parseMoney(drawer.balance) - 1000n), note: 'Small change given', openedAt: now.now });
  console.log(`Demo data added to ${slug}.\nStaff logins:\n  ${logins.join('\n  ')}`);
}
