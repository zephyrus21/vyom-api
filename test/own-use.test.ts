// Products "for own use": kept apart from goods for sale everywhere. One of each, side by side, seen by someone with only the
// stock and item rights, only the consumables rights, and both.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { reallyEarned } from '../src/profit.ts';
import { withShop } from '../src/db/client.ts';
import { HEADINGS } from '../src/import.ts';
import { rightFor } from '../src/own-use.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import type { Client, Reply } from './helpers.ts';

let app: App;
let k: Kit;
let soap: Item; // for sale
let roll: Item; // for own use
let sale: Client;
let own: Client;
let both: Client;

const CANT_SELL = "Till roll is for own use and can't be sold.";
const COMMON: PermissionKey[] = ['activity.view', 'reports.view', 'dashboard.view', 'suppliers.view', 'purchases.create'];
const SALE: PermissionKey[] = ['stock.view', 'stock.in', 'stock.out', 'stock.expiry', 'items.create', 'items.edit', 'items.delete'];
const OWN: PermissionKey[] = ['consumables.view', 'consumables.create', 'consumables.edit', 'consumables.delete', 'consumables.issue', 'consumables.adjust'];

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});
beforeEach(async () => {
  k = await billShop(app);
  soap = await k.item('Soap', { price: '100', stock: '2', variant: { barcode: 'SOAP1', costPrice: '60' } });
  roll = await k.item('Till roll', { price: '30', stock: '2', variant: { barcode: 'ROLL1', costPrice: '20' }, ownUse: true });
  [sale, own, both] = [await k.staff('sale', [...COMMON, ...SALE]), await k.staff('own', [...COMMON, ...OWN]), await k.staff('both', [...COMMON, ...SALE, ...OWN])];
});

const get = async (c: Client, url: string) => c.get(url, k.at());
const names = async (c: Client, url: string) => (ok(await get(c, url)).items as Body[]).map((i) => i.name);
const detail = async (p: Item, c: Client = k.owner) => ok(await get(c, `/products/${p.product}`));
// The product form as the server gave it, sent back with changes.
function formOf(d: Body, over: Body = {}): Body {
  const keys = ['name', 'categoryId', 'unitId', 'hsn', 'gstRate', 'tracksExpiry', 'lowStockLevel', 'packSize', 'pieceUnitId', 'optionNames', 'details', 'version'];
  return {
    ...Object.fromEntries(keys.map((key) => [key, d[key]])),
    variants: d.variants.map((v: Body) => ({ id: v.id, optionValues: v.optionValues, price: v.price, piecePrice: v.piecePrice, barcode: v.barcode })),
    ...over,
  };
}
const edit = async (p: Item, over: Body, c: Client = k.owner) => c.put(`/products/${p.product}`, formOf(await detail(p), over), k.at());
const forbidden = (r: Reply) => expect(refused(r, 'FORBIDDEN')).toBeTruthy();
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const reasonId = async (name: string) => (await q('select id from stock_reason where name = $1', [name]))[0]!.id as string;

describe('the right for each act', () => {
  it('is the consumables one for own use, the stock or item one for sale', () => {
    const acts = ['view', 'create', 'edit', 'delete', 'in', 'out', 'expiry'] as const;
    expect(acts.map((a) => rightFor(true, a))).toEqual([
      'consumables.view', 'consumables.create', 'consumables.edit', 'consumables.delete', 'consumables.issue', 'consumables.adjust', 'consumables.adjust',
    ]);
    expect(acts.map((a) => rightFor(false, a))).toEqual([
      'stock.view', 'items.create', 'items.edit', 'items.delete', 'stock.in', 'stock.out', 'stock.expiry',
    ]);
  });
});

describe('billing', () => {
  it('never offers, scans or sells it', async () => {
    expect(await names(k.owner, '/billing/products?offset=0')).toEqual(['Soap']);
    expect(await names(k.owner, '/billing/products?offset=0&search=ROLL1')).toEqual([]);
    const scan = refused(await get(k.owner, '/billing/scan?barcode=ROLL1'), 'VALIDATION');
    expect(scan).toMatchObject({ message: CANT_SELL, details: { ownUse: true } }); // Billing shows this text by that mark
    expect(ok(await get(k.owner, '/billing/scan?barcode=SOAP1')).variantId).toBe(soap.variant);
    const r = await k.owner.post('/bills', k.billBody([k.line(soap), k.line(roll)]), k.at());
    expect(refused(r, 'VALIDATION').message).toBe(CANT_SELL);
    expect(await q('select * from bill')).toHaveLength(0);
  });

  it('drops it from a held bill picked up', async () => {
    const got = ok(await k.owner.post('/billing/lines', { variantIds: [soap.variant, roll.variant] }, k.at()));
    expect(got.items.map((i: Body) => i.name)).toEqual(['Soap']);
  });
});

describe('the product list, search, tiles and counts', () => {
  it('are of one use at a time, by right', async () => {
    const list = '/products?sort=name&offset=0';
    expect(await names(sale, list)).toEqual(['Soap']);
    expect(await names(sale, `${list}&use=sale&search=o`)).toEqual(['Soap']);
    forbidden(await get(sale, `${list}&use=own`));
    forbidden(await get(sale, '/products/summary?use=own'));
    forbidden(await get(own, list));
    forbidden(await get(own, '/products/summary'));
    expect(await names(own, `${list}&use=own`)).toEqual(['Till roll']);
    expect(await names(both, list)).toEqual(['Soap']);
    expect(await names(both, `${list}&use=own`)).toEqual(['Till roll']);
    // For own use "low" and "out" are two things, as on its tiles.
    expect(await names(both, `${list}&use=own&status=low`)).toEqual(['Till roll']);
    expect(await names(both, `${list}&use=own&status=out`)).toEqual([]);

    expect(ok(await get(sale, '/products/summary'))).toEqual({ products: 1, stockValue: '200.00', lowOrOut: 1, expiring: 0, short: 0 });
    // Own use has no selling price, so its stock is worth nothing at one.
    expect(ok(await get(own, '/products/summary?use=own'))).toEqual({ products: 1, stockValue: '0.00', lowOrOut: 1, out: 0, expiring: 0, short: 0 });

    const row = ok(await get(own, `${list}&use=own`)).items[0];
    expect([row.ownUse, row.variants[0].price, row.variants[0].piecePrice]).toEqual([true, '0.00', null]);
    expect(ok(await get(sale, list)).items[0]).toMatchObject({ ownUse: false, variants: [{ price: '100.00' }] });
  });

  it('offers the detail labels of what one may see', async () => {
    ok(await edit(soap, { details: [{ label: 'Scent', value: 'rose' }] }), 204);
    ok(await edit(roll, { details: [{ label: 'Width', value: '80 mm' }] }), 204);
    expect(ok(await get(sale, '/product-details/labels')).items).toEqual(['Scent']);
    expect(ok(await get(own, '/product-details/labels')).items).toEqual(['Width']);
    expect(ok(await get(both, '/product-details/labels')).items).toEqual(['Scent', 'Width']);
  });
});

describe('one product', () => {
  const reads = (p: Item) => [`/products/${p.product}`, `/products/${p.product}/batches`, `/products/${p.product}/deliveries`];

  it('is read by the right of its use', async () => {
    ok(await k.owner.put(`/products/${roll.product}/photo`, PNG, { ...k.at(), 'content-type': 'image/png' }), 204);
    ok(await k.owner.put(`/products/${soap.product}/photo`, PNG, { ...k.at(), 'content-type': 'image/png' }), 204);
    for (const url of [...reads(roll), `/products/${roll.product}/photo`, `/products/${roll.product}/history`]) {
      forbidden(await get(sale, url));
      expect((await get(own, url)).statusCode, url).toBe(200);
      expect((await get(both, url)).statusCode, url).toBe(200);
    }
    for (const url of [...reads(soap), `/products/${soap.product}/photo`]) {
      expect((await get(sale, url)).statusCode, url).toBe(200);
      forbidden(await get(own, url));
      expect((await get(both, url)).statusCode, url).toBe(200);
    }
    // The history of goods for sale stays open to whoever reads the activity log.
    for (const c of [sale, own, both]) expect((await get(c, `/products/${soap.product}/history`)).statusCode).toBe(200);
    // The till shows the tiles' photos, and there is no tile for own use.
    const till = await k.staff('till', ['bill.create']);
    expect((await get(till, `/products/${soap.product}/photo`)).statusCode).toBe(200);
    forbidden(await get(till, `/products/${roll.product}/photo`));
    expect((await detail(roll, own)).ownUse).toBe(true);
    expect((await detail(soap, sale)).ownUse).toBe(false);
  });

  it('is created, changed and put away by the right of its use', async () => {
    const body = (name: string, ownUse: boolean): Body => ({ ...soap.body, name, ownUse, requestKey: randomUUID(), variants: [{ optionValues: [], price: '5', piecePrice: null, barcode: '' }] });
    forbidden(await sale.post('/products', body('Mop', true), k.at()));
    forbidden(await own.post('/products', body('Brush', false), k.at()));
    const mop = ok(await own.post('/products', body('Mop', true), k.at()), 201).id as string;
    ok(await sale.post('/products', body('Brush', false), k.at()), 201);
    // Its selling price is not kept: it has none.
    expect((await q('select price::text from variant where product_id = $1', [mop]))[0]!.price).toBe('0.00');
    // Opening stock is stock in.
    const opening = { ...body('Cloth', true), variants: [{ optionValues: [], price: '0', piecePrice: null, barcode: '', openingQty: '1' }] };
    forbidden(await (await k.staff('adder', ['consumables.create', 'stock.in'])).post('/products', opening, k.at()));
    ok(await own.post('/products', opening, k.at()), 201);

    forbidden(await edit(roll, { name: 'Roll' }, sale));
    forbidden(await edit(soap, { name: 'Bar' }, own));
    ok(await edit(roll, {}, own), 204);
    ok(await edit(soap, {}, sale), 204);
    forbidden(await sale.patch(`/products/${roll.product}/hsn`, { hsn: '4811' }));
    forbidden(await own.patch(`/products/${soap.product}/hsn`, { hsn: '3401' }));
    ok(await own.patch(`/products/${roll.product}/hsn`, { hsn: '4811' }), 204);
    forbidden(await sale.put(`/products/${roll.product}/photo`, PNG, { ...k.at(), 'content-type': 'image/png' }));
    forbidden(await own.put(`/products/${soap.product}/photo`, PNG, { ...k.at(), 'content-type': 'image/png' }));
    ok(await own.put(`/products/${roll.product}/photo`, PNG, { ...k.at(), 'content-type': 'image/png' }), 204);
    forbidden(await sale.del(`/products/${roll.product}/photo`));
    ok(await own.del(`/products/${roll.product}/photo`), 204);
    forbidden(await sale.del(`/products/${roll.product}`, k.at()));
    forbidden(await own.del(`/products/${soap.product}`, k.at()));
    ok(await own.del(`/products/${mop}`, k.at()), 204);
  });

  it('takes stock in and out, and dates and write-offs, by the right of its use', async () => {
    const dated = await k.item('Ink', { stock: '', ownUse: true, tracksExpiry: true });
    const stock = (c: Client, what: 'in' | 'out', p: Item) =>
      c.post(
        `/stock/${what}`,
        what === 'in'
          ? { requestKey: randomUUID(), variantId: p.variant, qty: '1', inPieces: false, expiryDate: null, source: '', notes: '' }
          : { requestKey: randomUUID(), variantId: p.variant, qty: '1', inPieces: false, reasonId: damaged, isLoss: true, notes: '' },
        k.at(),
      );
    const damaged = await reasonId('Damaged');
    for (const what of ['in', 'out'] as const) {
      forbidden(await stock(sale, what, roll));
      forbidden(await stock(own, what, soap));
      ok(await stock(own, what, roll));
      ok(await stock(sale, what, soap));
      ok(await stock(both, what, roll));
    }
    const clear = (c: Client, p: Item) => c.post('/stock/shortage/clear', { requestKey: randomUUID(), variantId: p.variant, notes: '', seen: { packs: '0', loose: '0' } }, k.at());
    forbidden(await clear(sale, roll));
    forbidden(await clear(own, soap));

    ok(await stock(own, 'in', dated));
    const batch = (await q('select id, version from stock_batch where variant_id = $1', [dated.variant]))[0]!;
    const day = todayIn('Asia/Kolkata');
    forbidden(await sale.patch(`/stock/batches/${batch.id}`, { version: batch.version, expiryDate: day }, k.at()));
    forbidden(await sale.post(`/stock/batches/${batch.id}/write-off`, { version: batch.version }, k.at()));
    ok(await own.patch(`/stock/batches/${batch.id}`, { version: batch.version, expiryDate: day }, k.at()), 204);
    const now = (await q('select version from stock_batch where id = $1', [batch.id]))[0]!.version;
    ok(await own.post(`/stock/batches/${batch.id}/write-off`, { version: now }, k.at()), 204);
  });
});

describe('marking and unmarking', () => {
  it('needs the edit right of both uses', async () => {
    forbidden(await edit(soap, { ownUse: true }, sale));
    forbidden(await edit(soap, { ownUse: true }, own));
    forbidden(await edit(roll, { ownUse: false }, own));
    ok(await edit(soap, { ownUse: true }, both), 204);
    expect((await detail(soap)).ownUse).toBe(true);
  });

  it('keeps the price, unshown, and leaves past bills, best sellers and profit as they were', async () => {
    const bill = await k.make([k.line(soap)]);
    const figures = async () => {
      const month = todayIn('Asia/Kolkata').slice(0, 7);
      const earned = await withShop(k.shop.shopId, (tx) => reallyEarned(tx, k.shop.shopId, [k.shop.branchId], { from: month, to: month }));
      const day = todayIn('Asia/Kolkata');
      const cards = ['best', 'categories', 'figures'];
      return {
        earned: [...earned],
        cards: await Promise.all(cards.map(async (c) => ok(await get(k.owner, `/dashboard/${c}?from=${day}&to=${day}&branch=${k.shop.branchId}`)))),
        bill: ok(await get(k.owner, `/bills/${bill.id}`)),
        sales: ok(await get(k.owner, `/reports/sales-product?from=${day}&to=${day}&branch=${k.shop.branchId}`)),
      };
    };
    const before = await figures();
    ok(await edit(soap, { ownUse: true }), 204);
    expect(await figures()).toEqual(before);
    expect((await q('select price::text from variant where id = $1', [soap.variant]))[0]!.price).toBe('100.00');
    expect((await detail(soap)).variants[0].price).toBe('0.00');
    // Sent back with whatever price, it stays kept.
    ok(await edit(soap, { variants: [{ id: soap.variant, optionValues: [], price: '7', piecePrice: null, barcode: 'SOAP1' }] }), 204);
    expect((await q('select price::text from variant where id = $1', [soap.variant]))[0]!.price).toBe('100.00');
  });

  it('takes a return of one sold before the marking', async () => {
    const bill = await k.make([k.line(soap)]);
    ok(await edit(soap, { ownUse: true }), 204);
    const state = ok(await get(k.owner, `/bills/${bill.id}/return`));
    const r = await k.owner.post(
      `/bills/${bill.id}/returns`,
      {
        requestKey: randomUUID(),
        lines: [{ lineNo: 1, qty: '1', sellable: true }],
        reason: '',
        give: 'money',
        method: 'cash',
        outsideRules: false,
        seen: { value: '100.00', lowered: '0.00', give: '100.00', returns: state.returns.length },
      },
      k.at(),
    );
    ok(r, 201);
    expect((await detail(soap)).variants[0].stock.packs).toBe('2');
  });

  it('is refused while something of it is sold without stock', async () => {
    await q('update shop_settings set sell_without_stock = true');
    await k.make([k.line(soap, { qty: '3' })]);
    const r = await edit(soap, { ownUse: true });
    expect(refused(r, 'HAS_STOCK').message).toContain('Correct the count first.');
    expect((await detail(soap)).ownUse).toBe(false);
  });

  it('is refused for what is not counted, both ways round', async () => {
    const service = await k.item('Repair', { countsStock: false, stock: '' });
    expect(refused(await edit(service, { ownUse: true }), 'VALIDATION').message).toContain('counted');
    const empty = await k.item('Tape', { stock: '', ownUse: true });
    expect(refused(await edit(empty, { countsStock: false }), 'VALIDATION').message).toContain('counted');
    const r = await k.owner.post('/products', { ...service.body, name: 'Wash', ownUse: true, requestKey: randomUUID() }, k.at());
    expect(refused(r, 'VALIDATION').message).toContain('counted');
  });

  it('is undone only with a selling price', async () => {
    expect(refused(await edit(roll, { ownUse: false }), 'VALIDATION').message).toContain('selling price');
    ok(await edit(roll, { ownUse: false, variants: [{ id: roll.variant, optionValues: [], price: '35', piecePrice: null, barcode: 'ROLL1' }] }, both), 204);
    expect(await detail(roll)).toMatchObject({ ownUse: false, variants: [{ price: '35.00' }] });
    expect(await names(k.owner, '/billing/products?offset=0')).toEqual(['Soap', 'Till roll']);
  });
});

describe('buying', () => {
  const buy = async () => {
    const supplierId = ok(await k.owner.post('/suppliers', { requestKey: randomUUID(), name: 'Paper Co' }, k.at()), 201).id as string;
    const line = (i: Item) => ({ variantId: i.variant, qty: '1', price: '10' });
    const saved = ok(
      await k.owner.post('/purchases', { requestKey: randomUUID(), kind: 'purchase', supplierId, billState: 'later', billDate: todayIn('Asia/Kolkata'), lines: [line(soap), line(roll)] }, k.at()),
      201,
    );
    return { supplierId, purchaseId: saved.id as string };
  };

  it('offers own use as bought before only with consumables.view, and a saved purchase names all its lines', async () => {
    const { supplierId, purchaseId } = await buy();
    const offered = async (c: Client, url: string) => (ok(await get(c, url)).products as Body[]).map((p) => p.name).sort();
    for (const url of [`/purchases/form?supplierId=${supplierId}`, `/suppliers/${supplierId}`]) {
      expect(await offered(sale, url)).toEqual(['Soap']);
      expect(await offered(own, url)).toEqual(['Soap', 'Till roll']);
      expect(await offered(both, url)).toEqual(['Soap', 'Till roll']);
    }
    for (const c of [sale, own, both]) expect((ok(await get(c, `/purchases/${purchaseId}`)).lines as Body[]).map((l) => l.name)).toEqual(['Soap', 'Till roll']);
  });
});

describe('the import', () => {
  const row = (values: Record<string, string>) => HEADINGS.map((h) => values[h] ?? '').join(',');
  const csv = (...rows: Record<string, string>[]) => [HEADINGS.join(','), ...rows.map(row)].join('\n');
  const send = (c: Client, path: string, text: string) => c.post(`/products/import${path}`, text, { ...k.at(), 'content-type': 'text/csv' });
  const preview = async (c: Client, text: string) => (ok(await send(c, '/preview', text)).errors as Body[]).map((e) => e.message);
  const ownRow = { Name: 'Mop', Unit: 'pcs', 'For own use': 'Yes', 'Opening qty': '2' };
  const saleRow = { Name: 'Brush', Unit: 'pcs', 'Sell price': '10', 'For own use': 'no' };

  it('takes the column For own use, each row by the right of its use', async () => {
    expect(await preview(k.owner, csv(ownRow, saleRow, { ...saleRow, Name: 'Pan', 'For own use': '' }))).toEqual([]);
    expect(await preview(k.owner, csv({ ...saleRow, 'For own use': 'maybe' }))).toEqual(['For own use must be Yes or No, or left empty.']);
    expect(await preview(k.owner, csv({ ...ownRow, 'Opening qty': '', 'Count stock': 'No' }))).toEqual([expect.stringContaining('counted')]);
    expect(await preview(sale, csv(ownRow))).toEqual([expect.stringContaining('for own use'), expect.stringContaining('opening stock')]);
    expect(await preview(own, csv(saleRow))).toEqual([expect.stringContaining('for own use')]);
    expect(await preview(own, csv(ownRow))).toEqual([]);
    ok(await send(own, `?key=${randomUUID()}`, csv(ownRow)), 201);
    ok(await send(both, `?key=${randomUUID()}`, csv(saleRow)), 201);
    expect(await q("select name, own_use, price::text from product p join variant v on v.product_id = p.id where name in ('Mop', 'Brush') order by name")).toEqual([
      { name: 'Brush', own_use: false, price: '10.00' },
      { name: 'Mop', own_use: true, price: '0.00' },
    ]);
    expect((await own.get('/products/import/template')).statusCode).toBe(200);
  });
});

describe('the dashboard, the stock reports and the activity log', () => {
  it('counts low and expiring stock of goods for sale only: the consumables card counts the rest', async () => {
    await k.item('Spare', { stock: '', ownUse: true });
    const low = async (c: Client) => {
      const card = ok(await get(c, `/dashboard/attention?from=2026-12-01&to=2026-12-28&branch=${k.shop.branchId}`));
      return (card.lines as Body[]).find((l) => l.kind === 'low_stock')?.count ?? 0;
    };
    expect([await low(sale), await low(own), await low(both)]).toEqual([1, 0, 1]);
  });

  it('leaves own-use rows out of the stock reports without consumables.view', async () => {
    const damaged = await reasonId('Damaged');
    for (const i of [soap, roll]) {
      ok(await k.owner.post('/stock/out', { requestKey: randomUUID(), variantId: i.variant, qty: '1', inPieces: false, reasonId: damaged, isLoss: true, notes: '' }, k.at()));
    }
    const dated = { stock: '', tracksExpiry: true, variant: { openingQty: '1', openingExpiry: todayIn('Asia/Kolkata') } };
    await k.item('Milk', dated);
    await k.item('Glue', { ...dated, ownUse: true });
    const day = todayIn('Asia/Kolkata');
    const products = async (c: Client, key: string) => {
      const period = ['stock-movements', 'stock-losses'].includes(key) ? `from=${day}&to=${day}&` : '';
      const { tables } = ok(await get(c, `/reports/${key}?${period}branch=${k.shop.branchId}`));
      return (tables as Body[]).flatMap((t) => t.rows.map((r: string[]) => r[t.columns.findIndex((col: Body) => col.key === 'product')])).sort();
    };
    const reader = await k.staff('reader', ['reports.view', 'stock.view']);
    const all = await k.staff('all', ['reports.view', 'stock.view', 'consumables.view']);
    for (const [key, forSale, everything] of [
      ['stock-now', ['Milk', 'Soap'], ['Glue', 'Milk', 'Soap', 'Till roll']],
      ['stock-movements', ['Milk', 'Soap'], ['Glue', 'Milk', 'Soap', 'Till roll']],
      ['stock-losses', ['Soap'], ['Till roll', 'Soap'].sort()],
      ['stock-expiry', ['Milk'], ['Glue', 'Milk']],
    ] as const) {
      expect(await products(reader, key), key).toEqual(forSale);
      expect(await products(all, key), key).toEqual(everything);
    }
  });

  it('shows entries about own use only with consumables.view', async () => {
    ok(await edit(roll, { name: 'Till roll 80' }), 204);
    ok(await k.owner.put(`/products/${roll.product}/photo`, PNG, { ...k.at(), 'content-type': 'image/png' }), 204);
    ok(await k.owner.del(`/products/${roll.product}/photo`), 204);
    ok(await edit(soap, { name: 'Soap bar' }), 204);
    const about = async (c: Client) => (await Promise.all(['stock', 'consumables'].map(async (kind) => ok(await get(c, `/activity?kind=${kind}`)).items as Body[]))).flat().map((i) => i.text as string);
    const theirs = await about(sale);
    expect(theirs).toEqual(['Edited Soap bar: name.', 'Added Soap.']);
    for (const c of [own, both]) expect((await about(c)).filter((t) => t.includes('Till roll')).length).toBe(4);
  });
});

describe('the reasons', () => {
  const reasons = async () => ok(await k.owner.get('/lists')).reasons as Body[];
  const of = async (id: string) => (await reasons()).find((r) => r.id === id);

  it('are a loss, used in the shop, or not counted, never both', async () => {
    expect((await reasons()).filter((r) => r.isUse).map((r) => r.name)).toEqual(['Used in the shop']);
    refused(await k.owner.post('/lists/reasons', { name: 'Both', isLoss: true, isUse: true }), 'VALIDATION');
    const id = ok(await k.owner.post('/lists/reasons', { name: 'Tasted', isLoss: false, isUse: true }), 201).id as string;
    expect(await of(id)).toMatchObject({ isLoss: false, isUse: true });
    // Left out, as it is stored.
    ok(await k.owner.patch(`/lists/reasons/${id}`, { name: 'Tasting', isLoss: false }), 204);
    expect(await of(id)).toMatchObject({ name: 'Tasting', isUse: true });
    // A loss is not a use.
    ok(await k.owner.patch(`/lists/reasons/${id}`, { name: 'Tasting', isLoss: true }), 204);
    expect(await of(id)).toMatchObject({ isLoss: true, isUse: false });
    ok(await k.owner.patch(`/lists/reasons/${id}`, { name: 'Tasting', isLoss: false, isUse: false }), 204);
    expect(await of(id)).toMatchObject({ isLoss: false, isUse: false });
  });
});
