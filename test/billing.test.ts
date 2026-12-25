import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billTotals, type BillKind, type Discount } from '../src/shared/bill-math.ts';
import { formatMoney, formatSignedMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, holdTransaction, loginAs, resetDb, seedShop, seedStaff, untilBlocked, type Client, type Reply } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

type Body = Record<string, any>;
type Item = { product: string; variant: string };
let shop: Awaited<ReturnType<typeof seedShop>>;
let owner: Client;
let pcs: string;
let box: string;

beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  pcs = (await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [shop.shopId]))[0]!.id;
  box = (await asSuperuser("select id from unit where shop_id = $1 and name = 'box'", [shop.shopId]))[0]!.id;
});

const at = (branch = shop.branchId) => ({ 'x-branch-id': branch });
const json = (r: Reply) => JSON.parse(r.body) as Body;
function ok(r: Reply, status = 200): Body {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? json(r) : {};
}
function refused(r: Reply, code: string): { code: string; message: string; details?: any } {
  expect(r.statusCode, r.body).toBeGreaterThanOrEqual(400);
  expect(json(r).error.code, r.body).toBe(code);
  return json(r).error;
}
const q = async (text: string, values: unknown[] = []) => asSuperuser(text, values);
const count = async (table: string) => (await q(`select count(*)::int as n from ${table}`))[0]!.n as number;
const m = (text: string) => parseMoney(text);

async function item(name: string, o: Body = {}): Promise<Item> {
  const { price = '100', piecePrice = null, barcode = '', cost, stock = '10', ...fields } = o;
  const body = {
    requestKey: randomUUID(),
    name,
    categoryId: null,
    unitId: pcs,
    hsn: '1234',
    gstRate: '18',
    tracksExpiry: false,
    lowStockLevel: null,
    packSize: null,
    pieceUnitId: null,
    optionNames: [],
    details: [],
    variants: [{ optionValues: [], price, piecePrice, barcode, ...(cost ? { costPrice: cost } : {}), ...(stock && fields.countsStock !== false ? { openingQty: stock } : {}) }],
    ...fields,
  };
  const id = ok(await owner.post('/products', body, at()), 201).id as string;
  const [v] = await q('select id from variant where product_id = $1', [id]);
  return { product: id, variant: v!.id as string };
}

const line = (i: Item, o: Body = {}): Body => ({ variantId: i.variant, inPieces: false, qty: '1', discount: null, seen: { price: '100', gstRate: '18' }, ...o });

// What a form would send: the total is worked out from what it shows, with the shared arithmetic.
function body(lines: Body[], o: Body = {}): Body {
  const { seen = {}, pay, interstate = false, ...over } = o;
  const kind: BillKind = over.kind ?? 'normal';
  const settings = { pricesIncludeGst: true, roundBills: true, ...seen };
  const discount = (d: Body | null): Discount => (d ? { kind: d.kind, value: m(d.value) } : null);
  const totals = billTotals(
    lines.map((l) => ({ price: m(l.typedPrice ?? l.seen.price), qty: parseQty(l.qty), gstRate: m(l.seen.gstRate), discount: discount(l.discount) })),
    { kind, pricesIncludeGst: settings.pricesIncludeGst, interstate, discount: discount(over.discount ?? null), roundOff: settings.roundBills },
  );
  const total = formatMoney(totals.total);
  return {
    requestKey: randomUUID(),
    kind,
    lines,
    discount: null,
    customer: null,
    payments: pay ?? (totals.total > 0n ? { cash: total } : {}),
    seenTotal: total,
    seen: settings,
    ...over,
  };
}
const send = (b: Body, c = owner, branch = shop.branchId) => c.post('/bills', b, at(branch));
const make = async (lines: Body[], o: Body = {}, c = owner) => ok(await send(body(lines, o), c), 201);

async function staff(userId: string, perms: PermissionKey[], branchIds = [shop.branchId]): Promise<Client> {
  await seedStaff(shop.shopId, { userId, perms, branchIds });
  return loginAs(app, 'acme', userId);
}
const onHand = async (i: Item) => (await q('select coalesce(sum(qty), 0)::float as packs, coalesce(sum(loose_qty), 0)::float as loose from stock_batch where variant_id = $1', [i.variant]))[0]!;
const gstBranch = (scheme = 'regular') =>
  q("update branch set gstin = '27ABCDE1234F1Z5', gst_state_code = '27', gst_scheme = $2, address = 'Road 1', phone = '9123456780' where id = $1", [shop.branchId, scheme]);
const customerRow = async (phone: string, name: string) => ok(await owner.post('/customers', { phone, name }), 201).id as string;
const balanceOf = async (id: string) => ok(await owner.get(`/customers/${id}`)).balance as string;
const person = (o: Body = {}) => ({ phone: '9876543210', name: 'Asha', gstin: '', placeOfSupply: '', address: '', ...o });
// Both counters are under way before either can lock the customer. Their products differ, so no stock lock puts them in turn.
async function together(customerId: string, bills: Body[]): Promise<Reply[]> {
  const held = await holdTransaction([['select 1 from customer where id = $1 for update', [customerId]]]);
  const replies = bills.map((b) => send(b));
  await untilBlocked(bills.length);
  await held.commit();
  return Promise.all(replies);
}
const noBill = async () => {
  for (const t of ['bill', 'bill_line', 'bill_payment', 'customer_entry', 'bill_counter']) expect(await count(t), t).toBe(0);
};

describe('figures and copies', () => {
  it('works out every figure as the shared arithmetic does, and stores it with copies', async () => {
    await gstBranch();
    await q("update shop set tagline = 'Since 1990' where id = $1", [shop.shopId]);
    await q("update shop_settings set receipt_footer = 'Thank you' where shop_id = $1", [shop.shopId]);
    const a = await item('Alpha', { price: '99.99', cost: '40' });
    const b = await item('Beta', { price: '10', gstRate: '5', hsn: '5678' });
    const lines = [
      line(a, { qty: '3', discount: { kind: 'percent', value: '10' }, seen: { price: '99.99', gstRate: '18' } }),
      line(b, { qty: '2', seen: { price: '10', gstRate: '5' } }),
    ];
    const billDiscount = { kind: 'amount', value: '7.50' };
    const made = await make(lines, { kind: 'gst', discount: billDiscount, interstate: true, customer: person({ placeOfSupply: '29', address: 'Lane 2' }) });
    const want = billTotals(
      [
        { price: 9999n, qty: 3000n, gstRate: 1800n, discount: { kind: 'percent', value: 1000n } },
        { price: 1000n, qty: 2000n, gstRate: 500n, discount: null },
      ],
      { kind: 'gst', pricesIncludeGst: true, interstate: true, discount: { kind: 'amount', value: 750n }, roundOff: true },
    );
    for (const key of ['subtotal', 'discount', 'taxable', 'cgst', 'sgst', 'igst', 'total'] as const) expect(made[key], key).toBe(formatMoney(want[key]));
    expect(made.roundOff).toBe(formatSignedMoney(want.roundOff));
    expect(made.lines.map((l: Body) => [l.amount, l.lineDiscount, l.billDiscount, l.taxable, l.igst, l.total])).toEqual(
      want.lines.map((l) => [l.amount, l.lineDiscount, l.billDiscount, l.taxable, l.igst, l.total].map(formatMoney)),
    );
    expect(made).toMatchObject({
      branchId: shop.branchId,
      number: expect.stringMatching(/^MN\/\d{4}\/0001$/),
      kind: 'gst',
      date: todayIn('Asia/Kolkata'),
      tagline: 'Since 1990',
      footer: 'Thank you',
      placeOfSupply: '29',
      interstate: true,
      pricesIncludeGst: true,
      billDiscount,
      seller: { name: 'acme', currency: '₹', branchName: 'Main', branchCode: 'MN', address: 'Road 1', phone: '9123456780', gstin: '27ABCDE1234F1Z5', stateCode: '27' },
      customer: { name: 'Asha', phone: '9876543210', gstin: '', address: 'Lane 2' },
      payments: [{ method: 'cash', amount: made.total }],
      cashReceived: null,
      change: null,
      short: '0.00',
      shortNote: '',
      udhaar: '0.00',
      balanceAfter: '0.00',
      staffName: 'Owner',
      cancelled: null,
    });
    expect(made.lines[0]).toMatchObject({ name: 'Alpha', unitName: 'pcs', inPieces: false, qty: '3', price: '99.99', hsn: '1234', gstRate: '18.00', discount: { kind: 'percent', value: '10.00' } });
    expect(JSON.stringify(made)).not.toContain('cost');
    expect((await q('select cost::text, line_no from bill_line order by line_no')).map((r) => r.cost)).toEqual(['40.00', null]);
  });

  it('keeps the bill as it was after products, the branch and the customer change, for a repeated key too', async () => {
    const a = await item('Alpha');
    const sent = body([line(a)], { customer: person() });
    const first = ok(await send(sent), 201);
    await q("update product set name = 'Renamed', hsn = '9999', gst_rate = 5");
    await q('update variant set price = 999');
    await q("update branch set name = 'Moved', address = 'Elsewhere'");
    await q("update customer set name = 'Other', phone = '9000000000'");
    await q('delete from stock_batch');
    ok(await owner.del(`/products/${a.product}`, at()), 204);
    expect(ok(await send(sent), 201)).toEqual(first);
    // A product on a bill is archived, not removed.
    expect(await count('product')).toBe(1);
  });

  it('answers the same bill for the same key, also five times at once, and takes stock once', async () => {
    const a = await item('Alpha');
    const sent = body([line(a, { qty: '2' })]);
    const replies = await Promise.all([0, 1, 2, 3, 4].map(() => send(sent)));
    const bills = replies.map((r) => ok(r, 201));
    expect(new Set(bills.map((b) => b.id)).size).toBe(1);
    expect(bills[1]).toEqual(bills[0]);
    expect(await count('bill')).toBe(1);
    expect(await onHand(a)).toEqual({ packs: 8, loose: 0 });
    expect((await q('select response::text as r from request_key where key = $1', [sent.requestKey]))[0]!.r).toBe(JSON.stringify({ id: bills[0]!.id }).replace(':', ': '));
  });
});

describe('what the form saw', () => {
  async function changed(sent: Body) {
    const error = refused(await send(sent), 'PRICE_CHANGED');
    await noBill();
    return error.details;
  }

  it('refuses a changed price and names the line with the new price and total', async () => {
    const a = await item('Alpha');
    const b = await item('Beta');
    const sent = body([line(a), line(b)]);
    await q('update variant set price = 120 where id = $1', [b.variant]);
    expect(await changed(sent)).toEqual({
      lines: [{ line: 1, price: '120.00', gstRate: '18.00' }],
      gone: [],
      pricesIncludeGst: true,
      roundBills: true,
      kinds: ['normal'],
      total: '220.00',
    });
    expect(await onHand(a)).toEqual({ packs: 10, loose: 0 });
  });

  it('refuses a changed rate, inclusive setting or rounding, also when the total is the same', async () => {
    await gstBranch();
    const a = await item('Alpha', { price: '118' });
    const l = line(a, { seen: { price: '118', gstRate: '18' } });
    let sent = body([l], { kind: 'gst' });
    await q('update product set gst_rate = 5');
    expect(await changed(sent)).toMatchObject({ lines: [{ line: 0, price: '118.00', gstRate: '5.00' }], total: '118.00' });
    await q('update product set gst_rate = 18');
    sent = body([l], { kind: 'gst', seen: { pricesIncludeGst: false }, seenTotal: '118' });
    expect(await changed(sent)).toMatchObject({ lines: [], pricesIncludeGst: true, total: '118.00' });
    sent = body([l], { kind: 'gst', seen: { roundBills: false } });
    expect(await changed(sent)).toMatchObject({ lines: [], roundBills: true, total: '118.00' });
  });

  it('refuses a total that is not the one it works out', async () => {
    const a = await item('Alpha');
    expect(await changed(body([line(a)], { seenTotal: '99' }))).toMatchObject({ lines: [], total: '100.00' });
  });

  it('names a line whose variant was removed, or is no longer sold in pieces', async () => {
    const a = await item('Alpha');
    const b = await item('Beta', { packSize: '10', pieceUnitId: pcs, unitId: box });
    const c = await item('Gamma');
    // The form's total happens to be what is left: the bill still must not be saved without the lines.
    const sent = body([line(a), line(b, { inPieces: true, seen: { price: '10', gstRate: '18' } }), line(c)], { seenTotal: '100', pay: { cash: '100' } });
    await q('update variant set archived_at = now() where id = $1', [a.variant]);
    await q('update product set pack_size = null, piece_unit_id = null where id = $1', [b.product]);
    const error = refused(await send(sent), 'PRICE_CHANGED');
    expect(error.details).toMatchObject({ gone: [0, 1], total: '100.00' });
    expect(error.message).toContain('off the bill');
    await noBill();
  });
});

describe('payments, discounts and typed prices', () => {
  it('takes payments that make up the total, in any mix, with the change for cash', async () => {
    const a = await item('Alpha');
    const made = await make([line(a)], { pay: { cash: '40', upi: '35', card: '25' }, cashReceived: '50' });
    expect(made.payments).toEqual([{ method: 'cash', amount: '40.00' }, { method: 'upi', amount: '35.00' }, { method: 'card', amount: '25.00' }]);
    expect(made).toMatchObject({ cashReceived: '50.00', change: '10.00' });
  });

  it('refuses payments above or below the total, and less cash than the cash part', async () => {
    const a = await item('Alpha');
    expect(refused(await send(body([line(a)], { pay: { cash: '100.01' } })), 'VALIDATION').message).toContain('more than');
    expect(refused(await send(body([line(a)], { pay: { upi: '99' } })), 'VALIDATION').message).toContain('let');
    expect(refused(await send(body([line(a)], { pay: {} })), 'VALIDATION').message).toContain('100.00');
    expect(refused(await send(body([line(a)], { cashReceived: '99' })), 'VALIDATION').message).toContain('Cash');
    expect((await send(body([line(a)], { pay: { cash: '0', upi: '100' } }))).statusCode).toBe(400);
    await noBill();
  });

  it('lets a shortfall go only on purpose and with bill.discount', async () => {
    const a = await item('Alpha');
    const clerk = await staff('clerk', ['bill.create']);
    const sent = () => body([line(a)], { pay: { cash: '90' }, letGo: { note: 'No change' } });
    expect(refused(await send(sent(), clerk), 'FORBIDDEN').message).toContain('owner');
    await noBill();
    const keeper = await staff('keeper', ['bill.create', 'bill.discount']);
    expect(ok(await send(sent(), keeper), 201)).toMatchObject({ short: '10.00', shortNote: 'No change', total: '100.00', discount: '0.00' });
  });

  it('refuses a line or bill discount without bill.discount; a discount of nothing needs none', async () => {
    const a = await item('Alpha');
    const clerk = await staff('clerk', ['bill.create']);
    const ten = { kind: 'amount', value: '10' };
    refused(await send(body([line(a, { discount: ten })]), clerk), 'FORBIDDEN');
    refused(await send(body([line(a)], { discount: ten }), clerk), 'FORBIDDEN');
    await noBill();
    ok(await send(body([line(a, { discount: { kind: 'percent', value: '0' } })]), clerk), 201);
    expect((await send(body([line(a)], { discount: { kind: 'percent', value: '101' } }))).statusCode).toBe(400);
  });

  it('needs no payment for a bill of nothing', async () => {
    const a = await item('Alpha');
    const made = await make([line(a, { discount: { kind: 'percent', value: '100' } })]);
    expect(made).toMatchObject({ total: '0.00', payments: [], short: '0.00' });
  });

  it('takes a typed price, above zero, only for a product that asks for one', async () => {
    const repair = await item('Repair', { countsStock: false, asksPrice: true, price: '0' });
    const a = await item('Alpha');
    const l = (o: Body) => line(repair, { seen: { price: '0', gstRate: '18' }, ...o });
    const made = await make([l({ typedPrice: '900' })]);
    expect(made.lines[0]).toMatchObject({ price: '900.00', total: '900.00' });
    await q('delete from request_key');
    for (const o of [{}, { typedPrice: '0' }]) {
      expect(refused(await send(body([l(o)])), 'VALIDATION').details).toEqual({ line: 0, asksPrice: true });
    }
    expect(refused(await send(body([line(a, { typedPrice: '5' })])), 'VALIDATION').details).toEqual({ line: 0, asksPrice: false });
    expect(await count('bill')).toBe(1);
  });

  it('takes two lines of one asks-price product at their own typed prices, and totals them', async () => {
    const repair = await item('Repair', { countsStock: false, asksPrice: true, price: '0' });
    const l = (typed: string) => line(repair, { seen: { price: '0', gstRate: '18' }, typedPrice: typed });
    const made = await make([l('900'), l('1200')]);
    expect(made.lines.map((x: Body) => [x.price, x.total])).toEqual([['900.00', '900.00'], ['1200.00', '1200.00']]);
    expect(made.total).toBe('2100.00');
  });

  it('refuses a bill too large to store', async () => {
    const a = await item('Alpha', { price: '9999999999' });
    const l = line(a, { qty: '2', seen: { price: '9999999999', gstRate: '18' } });
    expect(refused(await send(body([l], { pay: {}, seenTotal: '1' })), 'VALIDATION').message).toContain('Split');
    await noBill();
  });
});

describe('GST', () => {
  it('lets a branch make only the kinds its GSTIN and scheme allow', async () => {
    const a = await item('Alpha');
    for (const [setup, kinds] of [
      [async () => undefined, ['normal']],
      [() => q("update branch set gst_scheme = 'composition'"), ['normal']],
      [() => gstBranch('composition'), ['supply']],
      [() => gstBranch('regular'), ['gst', 'normal']],
    ] as const) {
      await setup();
      for (const kind of ['gst', 'normal', 'supply'] as const) {
        const r = await send(body([line(a)], { kind }));
        if ((kinds as readonly string[]).includes(kind)) ok(r, 201);
        else expect(refused(r, 'PRICE_CHANGED').details.kinds, kind).toEqual(kinds);
      }
    }
    const rows = await q('select invoice_type, number, cgst::float as cgst from bill order by created_at');
    expect(rows.map((r) => r.invoice_type)).toEqual(['normal', 'normal', 'supply', 'gst', 'normal']);
    // Two series: GST documents (invoices and bills of supply), and normal bills.
    expect(rows.map((r) => r.number.replace(/\d{4}\//, ''))).toEqual(['MN/N0001', 'MN/N0002', 'MN/0001', 'MN/0002', 'MN/N0003']);
    expect(rows.map((r) => r.cgst > 0)).toEqual([false, false, false, true, false]);
  });

  it('names every product without an HSN code, and saves once they are added', async () => {
    await gstBranch();
    const a = await item('Alpha', { hsn: '' });
    const b = await item('Beta');
    const c = await item('Gamma', { hsn: '' });
    const sent = body([line(a), line(b), line(c), line(a)], { kind: 'gst' });
    const error = refused(await send(sent), 'HSN_MISSING');
    expect(error.details).toEqual({ products: [{ id: a.product, name: 'Alpha', lines: [0, 3] }, { id: c.product, name: 'Gamma', lines: [2] }] });
    expect(error.message).toContain('Alpha, Gamma');
    await noBill();
    const clerk = await staff('clerk', ['bill.create']);
    refused(await clerk.patch(`/products/${a.product}/hsn`, { hsn: '6403' }), 'FORBIDDEN');
    const editor = await staff('editor', ['items.edit']);
    expect((await editor.patch(`/products/${a.product}/hsn`, { hsn: '12' })).statusCode).toBe(400);
    expect((await editor.patch(`/products/${a.product}/hsn`, { hsn: '' })).statusCode).toBe(400);
    ok(await editor.patch(`/products/${a.product}/hsn`, { hsn: '6403' }), 204);
    ok(await editor.patch(`/products/${c.product}/hsn`, { hsn: '6404' }), 204);
    refused(await editor.patch(`/products/${randomUUID()}/hsn`, { hsn: '6404' }), 'NOT_FOUND');
    expect((await q('select version from product where id = $1', [a.product]))[0]!.version).toBe(2);
    expect(await q("select notes from activity_log where notes = 'Edited Alpha: HSN.'")).toHaveLength(1);
    expect(ok(await send(sent), 201).lines[0].hsn).toBe('6403');
  });

  it('charges IGST for another state, from the GSTIN or the chosen place', async () => {
    await gstBranch();
    const a = await item('Alpha', { price: '118' });
    const l = [line(a, { seen: { price: '118', gstRate: '18' } })];
    const gst = async (o: Body) => {
      const b = await make(l, { kind: 'gst', customer: person({ address: 'Lane 2', ...o }) });
      return [b.placeOfSupply, b.interstate, b.cgst, b.sgst, b.igst];
    };
    expect(await gst({})).toEqual(['27', false, '9.00', '9.00', '0.00']);
    expect(await gst({ gstin: '29ABCDE1234F1Z5' })).toEqual(['29', true, '0.00', '0.00', '18.00']);
    expect(await gst({ gstin: '29ABCDE1234F1Z5', placeOfSupply: '27' })).toEqual(['27', false, '9.00', '9.00', '0.00']);
    expect(await gst({ placeOfSupply: '07' })).toEqual(['07', true, '0.00', '0.00', '18.00']);
  });

  it('refuses a place of supply that is not a state in the list, and bills within a state whose code is not in it', async () => {
    await gstBranch();
    const a = await item('Alpha', { price: '118' });
    const l = [line(a, { seen: { price: '118', gstRate: '18' } })];
    for (const code of ['00', '98']) {
      const error = refused(await send(body(l, { kind: 'gst', customer: person({ placeOfSupply: code }) })), 'VALIDATION');
      expect(error.message).toContain("isn't known");
    }
    await noBill();
    // The branch's own state is read from its row, never from the body, so a code outside the list still bills within the state.
    await q("update branch set gstin = '99ABCDE1234F1Z5', gst_state_code = '99' where id = $1", [shop.branchId]);
    const b = await make(l, { kind: 'gst', customer: person() });
    expect([b.placeOfSupply, b.interstate, b.cgst, b.sgst, b.igst]).toEqual(['99', false, '9.00', '9.00', '0.00']);
  });

  it('needs the name and address of anyone with a GSTIN on a GST invoice or bill of supply, at any amount', async () => {
    await gstBranch();
    const a = await item('Alpha', { price: '118' });
    const l = [line(a, { seen: { price: '118', gstRate: '18' } })];
    const GSTIN = '27ABCDE1234F1Z5';
    const sale = (customer: Body, kind: 'gst' | 'normal' = 'gst') => send(body(l, { kind, customer }));
    expect(refused(await sale({ gstin: GSTIN, name: '', address: '' }), 'VALIDATION').details).toEqual({ required: ['name', 'address'] });
    expect(refused(await sale({ gstin: GSTIN, name: 'Walk In', address: '' }), 'VALIDATION').details).toEqual({ required: ['address'] });
    expect(refused(await sale({ gstin: GSTIN, name: '', address: 'Road 9' }), 'VALIDATION').details).toEqual({ required: ['name'] });
    await noBill();
    // The same request, sent again with its key after the refusal, goes through once the fields are added.
    const first = body(l, { kind: 'gst', customer: { gstin: GSTIN, name: '', address: '' } });
    refused(await send(first), 'VALIDATION');
    ok(await send({ ...first, customer: { gstin: GSTIN, name: 'Walk In', address: 'Road 9' } }), 201);
    expect(await count('bill')).toBe(1);
    // A normal bill with a GSTIN is not asked for them.
    ok(await sale({ gstin: GSTIN, name: '', address: '' }, 'normal'), 201);

    // A bill of supply is for a composition branch only.
    await gstBranch('composition');
    const supply = (customer: Body) => send(body(l, { kind: 'supply', customer }));
    expect(refused(await supply({ gstin: GSTIN, name: 'Walk In', address: '' }), 'VALIDATION').details).toEqual({ required: ['address'] });
    const made = ok(await supply({ gstin: GSTIN, name: 'Walk In', address: 'Road 9' }), 201);
    expect(made.kind).toBe('supply');
    expect(made.customer).toEqual({ id: null, name: 'Walk In', phone: '', gstin: GSTIN, address: 'Road 9' });
    expect((await q('select customer_address from bill where id = $1', [made.id]))[0]!.customer_address).toBe('Road 9');
  });

  it('asks name and address for 50,000 or more without a GSTIN', async () => {
    await gstBranch();
    const a = await item('Alpha', { price: '50000' });
    const l = [line(a, { seen: { price: '50000', gstRate: '18' } })];
    const gst = (customer: Body | null, o: Body = {}) => send(body(l, { kind: 'gst', customer, ...o }));
    expect(refused(await gst(null), 'VALIDATION').details).toEqual({ required: ['name', 'address'] });
    expect(refused(await gst(person()), 'VALIDATION').details).toEqual({ required: ['address'] });
    await noBill();
    expect(await count('customer')).toBe(0);
    ok(await gst({ name: 'Walk In', address: 'Road 9' }), 201);
    ok(await gst({ gstin: '27ABCDE1234F1Z5', name: 'Asha', address: 'Lane 2' }), 201);
    // The stored name counts.
    await customerRow('9876543210', 'Asha');
    ok(await gst(person({ name: '', address: 'Road 9' })), 201);
    ok(await gst(null, { kind: 'normal' }), 201);
    ok(await send(body([line(a, { seen: { price: '50000', gstRate: '18' }, discount: { kind: 'amount', value: '1' } })], { kind: 'gst' })), 201);
    expect(await count('customer')).toBe(1);
  });
});

describe('customers, udhaar and credit', () => {
  it('links a phone number to its customer, keeps the stored name, and makes none for a name alone', async () => {
    const a = await item('Alpha');
    expect((await make([line(a)], { customer: { name: 'Passer' } })).customer).toEqual({ id: null, name: 'Passer', phone: '', gstin: '', address: '' });
    expect(await count('customer')).toBe(0);
    const first = await make([line(a)], { customer: person() });
    const second = await make([line(a)], { customer: person({ name: 'Somebody else' }) });
    expect(second.customer).toMatchObject({ id: first.customer.id, name: 'Asha', phone: '9876543210' });
    expect(await count('customer')).toBe(1);
    expect(await count('customer_entry')).toBe(0);
    expect((await make([line(a)])).customer).toBeNull();
  });

  it('puts a bill on udhaar only with credit.give, a phone number and a name', async () => {
    const a = await item('Alpha');
    const clerk = await staff('clerk', ['bill.create']);
    const udhaar = (customer: Body | null) => body([line(a)], { customer, pay: { cash: '40', udhaar: '60' } });
    refused(await send(udhaar(person()), clerk), 'FORBIDDEN');
    expect(refused(await send(udhaar(null)), 'VALIDATION').message).toContain('phone number');
    expect(refused(await send(udhaar({ name: 'Passer' })), 'VALIDATION').message).toContain('phone number');
    expect(refused(await send(udhaar(person({ name: '' }))), 'VALIDATION').message).toContain('name');
    await noBill();
    expect(await count('customer')).toBe(0);
    const giver = await staff('giver', ['bill.create', 'credit.give']);
    const made = ok(await send(udhaar(person()), giver), 201);
    expect(made).toMatchObject({ udhaar: '60.00', balanceAfter: '60.00' });
    expect(await q('select type, amount::text, bill_id, on_date::text as on from customer_entry')).toEqual([
      { type: 'bill', amount: '60.00', bill_id: made.id, on: todayIn('Asia/Kolkata') },
    ]);
  });

  it('stops two counters passing the limit together, and says what is left', async () => {
    const a = await item('Alpha');
    const id = await customerRow('9876543210', 'Asha');
    ok(await owner.put(`/customers/${id}/limit`, { limit: '150' }), 204);
    const b = await item('Beta');
    const replies = await together(id, [a, b].map((i) => body([line(i)], { customer: person(), pay: { udhaar: '100' } })));
    expect(replies.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(refused(replies.find((r) => r.statusCode === 409)!, 'CREDIT_LIMIT').details).toEqual({ left: '50.00' });
    expect(await balanceOf(id)).toBe('100.00');
    expect((await onHand(a)).packs + (await onHand(b)).packs).toBe(19);
    // Exactly the limit is allowed.
    ok(await send(body([line(a)], { customer: person(), pay: { udhaar: '50', cash: '50' } })), 201);
  });

  it('uses credit up to what the shop holds, and counts it against the limit', async () => {
    const a = await item('Alpha');
    const id = await customerRow('9876543210', 'Asha');
    await q("insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name) values ($1, $2, $3, 'credit_kept', -150, current_date, 'Owner')", [shop.shopId, id, shop.branchId]);
    const use = (pay: Body) => send(body([line(a)], { customer: person(), pay }));
    expect(refused(await send(body([line(a)], { pay: { credit: '100' } })), 'VALIDATION').message).toContain('phone number');
    const b = await item('Beta');
    const replies = await together(id, [a, b].map((i) => body([line(i)], { customer: person(), pay: { credit: '100' } })));
    expect(replies.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(refused(replies.find((r) => r.statusCode === 409)!, 'NOT_ENOUGH_CREDIT').details).toEqual({ credit: '50.00' });
    const won = ok(replies.find((r) => r.statusCode === 201)!, 201);
    expect(won).toMatchObject({ udhaar: '0.00', balanceAfter: '-50.00', payments: [{ method: 'credit', amount: '100.00' }] });
    expect(await q("select amount::text, bill_id from customer_entry where type = 'credit_used'")).toEqual([{ amount: '100.00', bill_id: won.id }]);
    ok(await owner.put(`/customers/${id}/limit`, { limit: '20' }), 204);
    // 50 held is used and 50 goes on udhaar: 50 owed, above the limit of 20.
    expect(refused(await use({ credit: '50', udhaar: '50' }), 'CREDIT_LIMIT').details).toEqual({ left: '20.00' });
    ok(await use({ credit: '50', udhaar: '20', cash: '30' }), 201);
    expect(await balanceOf(id)).toBe('20.00');
    expect(refused(await use({ credit: '1', cash: '99' }), 'NOT_ENOUGH_CREDIT').details).toEqual({ credit: '0.00' });
  });
});

describe('stock and numbers', () => {
  it('takes stock and writes movements with the number, packs and pieces', async () => {
    const a = await item('Alpha', { packSize: '10', pieceUnitId: pcs, unitId: box, price: '100', stock: '2' });
    await q('update variant set cost_price = 45.55');
    const made = await make([line(a, { qty: '3', inPieces: true, seen: { price: '10', gstRate: '18' } }), line(a)]);
    // Cost is of one of what was sold.
    expect((await q('select cost::text from bill_line order by line_no')).map((r) => r.cost)).toEqual(['4.56', '45.55']);
    expect(await onHand(a)).toEqual({ packs: 0, loose: 7 });
    expect(await q("select qty::float as qty, in_pieces, bill_number from stock_movement where type = 'sale' order by qty")).toEqual([
      { qty: 1, in_pieces: false, bill_number: made.number },
      { qty: 3, in_pieces: true, bill_number: made.number },
    ]);
    expect(made.lines.map((l: Body) => [l.unitName, l.price])).toEqual([['pcs', '10.00'], ['box', '100.00']]);
    expect(await q('select counted, pack_size::float as size, unit_id, piece_unit_id, short_qty::float as short, taken from bill_line order by line_no')).toMatchObject([
      { counted: true, size: 10, unit_id: box, piece_unit_id: pcs, short: 0, taken: [{ expiryDate: null, qty: '3' }] },
      { taken: [{ expiryDate: null, qty: '1' }] },
    ]);
  });

  it('records what is sold without stock, and changes nothing for what is not counted', async () => {
    const a = await item('Alpha', { stock: '1' });
    const service = await item('Fitting', { countsStock: false });
    await make([line(a, { qty: '3' }), line(service, { qty: '5' })]);
    expect((await q('select short_qty::float as s from stock where variant_id = $1', [a.variant]))[0]!.s).toBe(2);
    expect(await q('select count(*)::int as n from stock_movement where variant_id = $1', [service.variant])).toEqual([{ n: 0 }]);
    expect(await q('select counted from bill_line order by line_no')).toEqual([{ counted: true }, { counted: false }]);
  });

  it('refuses a short sale when the switch is off, naming every line, and leaves no gap in the numbers', async () => {
    await q('update shop_settings set sell_without_stock = false');
    const a = await item('Alpha', { stock: '1' });
    const b = await item('Beta');
    const c = await item('Gamma', { stock: '' });
    const error = refused(await send(body([line(a, { qty: '2' }), line(b), line(c)])), 'NOT_ENOUGH_STOCK');
    expect(error.details).toEqual({
      lines: [
        { line: 0, message: 'Only 1 pcs of Alpha can be sold from stock.' },
        { line: 2, message: 'Gamma has no stock that can be sold.' },
      ],
    });
    expect(error.message).toContain('Only 1 pcs of Alpha');
    expect(error.message).toContain('Gamma');
    expect(error.message).toContain('Lower');
    await noBill();
    expect(await onHand(b)).toEqual({ packs: 10, loose: 0 });
    expect((await make([line(b)])).number).toMatch(/0001$/);
  });

  it('never sells expired stock', async () => {
    await q('update shop_settings set sell_without_stock = false');
    const a = await item('Alpha', { tracksExpiry: true, stock: '5' });
    await q("update stock_batch set expiry_date = '2020-01-01'");
    expect(refused(await send(body([line(a)])), 'NOT_ENOUGH_STOCK').message).toContain('expired');
  });

  it('names the line of an amount that cannot be sold', async () => {
    const a = await item('Alpha', { unitId: box });
    const error = refused(await send(body([line(a, { qty: '1.5' })])), 'VALIDATION');
    expect(error.details).toEqual({ line: 0 });
    expect(error.message).toContain('Alpha');
  });

  it('bills in a closed branch only for the Owner, with its own words', async () => {
    const a = await item('Alpha');
    const clerk = await staff('clerk', ['bill.create']);
    await q('update branch set is_open = false');
    expect(refused(await send(body([line(a)]), clerk), 'BRANCH_CLOSED').message).toContain('bill');
    ok(await send(body([line(a)])), 201);
  });

  it('needs bill.create', async () => {
    const a = await item('Alpha');
    const viewer = await staff('viewer', ['stock.view', 'bill.history']);
    refused(await send(body([line(a)]), viewer), 'FORBIDDEN');
    for (const r of [viewer.get('/billing/products?offset=0', at()), viewer.get('/billing/scan?barcode=1', at()), viewer.post('/billing/lines', { variantIds: [] }, at())]) {
      refused(await r, 'FORBIDDEN');
    }
    await noBill();
  });

  it('keeps stock, numbers and the account right when many counters bill at once, in any order of lines', async () => {
    const a = await item('Alpha', { stock: '30' });
    const b = await item('Beta', { stock: '5' });
    const [{ id: second }] = await q("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [shop.shopId]);
    const bills = await Promise.all(
      Array.from({ length: 16 }, (_, i) => {
        const lines = [line(a), line(b)];
        if (i % 2) lines.reverse();
        return send(body(lines, { customer: person(), pay: { udhaar: '200' } }), owner, i % 4 === 0 ? (second as string) : shop.branchId);
      }),
    );
    const numbers = bills.map((r) => ok(r, 201).number as string);
    for (const code of ['MN', 'SE']) {
      const own = numbers.filter((n) => n.startsWith(code)).map((n) => Number(n.slice(-4))).sort((x, y) => x - y);
      expect(own).toEqual(own.map((_, i) => i + 1));
    }
    const sums = await q(
      `select v.id, coalesce((select sum(qty) from stock_batch s where s.variant_id = v.id), 0)::float
          - coalesce((select sum(short_qty) from stock k where k.variant_id = v.id), 0)::float as net,
        (select sum(case when type in ('sale', 'out') then -qty else qty end) from stock_movement m where m.variant_id = v.id)::float as moved
       from variant v`,
    );
    for (const r of sums) expect(r.net).toBe(r.moved);
    const [{ id }] = await q('select id from customer');
    expect(await balanceOf(id as string)).toBe('3200.00');
  });
});

describe('many bills at once', () => {
  it('numbers 100 bills from two branches without a repeat or a gap, refused ones among them', async () => {
    const a = await item('Alpha', { stock: '1' });
    const [{ id: second }] = await q("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [shop.shopId]);
    const branchOf = (i: number) => (i % 2 ? (second as string) : shop.branchId);
    const good = Array.from({ length: 100 }, () => body([line(a)]));
    // A bill the form saw differently is refused among them.
    const bad = Array.from({ length: 10 }, () => ({ ...body([line(a)]), seenTotal: '1' }));
    // One shop may hold only a few connections at once, so some are told it is busy. As the form does, they are sent
    // again with the same key.
    const sendUntilTaken = async (b: Body, i: number) => {
      for (;;) {
        const r = await send(b, owner, branchOf(i));
        if (r.statusCode !== 503) return r;
      }
    };
    const [made, refusals] = await Promise.all([Promise.all(good.map(sendUntilTaken)), Promise.all(bad.map(sendUntilTaken))]);
    for (const r of refusals) refused(r, 'PRICE_CHANGED');
    const numbers = made.map((r) => ok(r, 201).number as string);
    const want = ['MN', 'SE'].flatMap((code) => Array.from({ length: 50 }, (_, i) => `${code}/N${numbers[0]!.split('/')[1]!.slice(-4)}/${String(i + 1).padStart(4, '0')}`));
    expect([...numbers].sort()).toEqual(want);
    expect(await count('bill')).toBe(100);
  }, 60_000);
});

describe('what a return will need to know', () => {
  it("keeps on the bill whether the shop rounded then", async () => {
    const a = await item('Alpha');
    await make([line(a)]);
    await q('update shop_settings set round_bills = false where shop_id = $1', [shop.shopId]);
    await make([line(a)], { seen: { roundBills: false } });

    expect((await q('select rounded from bill order by created_at')).map((r) => r.rounded)).toEqual([true, false]);
  });
});

describe('the billing screen', () => {
  const list = async (query = '', c = owner, branch = shop.branchId) => ok(await c.get(`/billing/products?offset=0${query}`, at(branch)));
  const names = (r: Body) => r.items.map((i: Body) => i.name);

  it('lists what a form needs, without cost, best sellers of this branch first', async () => {
    const [{ id: category }] = await q("insert into category (shop_id, name, sort_order) values ($1, 'Tools', 1) returning id", [shop.shopId]);
    const a = await item('Alpha', { cost: '40', barcode: '00123', categoryId: category });
    const b = await item('Beta', { packSize: '10', pieceUnitId: pcs, unitId: box, price: '105', hsn: '' });
    await item('Gamma');
    expect(names(await list())).toEqual(['Alpha', 'Beta', 'Gamma']);
    await make([line(b, { seen: { price: '105', gstRate: '18' } })]);
    const r = await list();
    expect(r.total).toBe(3);
    expect(names(r)).toEqual(['Beta', 'Alpha', 'Gamma']);
    expect(r.items[0]).toEqual({
      id: b.product,
      name: 'Beta',
      categoryId: null,
      photoVersion: null,
      optionNames: [],
      unitName: 'box',
      pieceUnitName: 'pcs',
      packSize: '10',
      countsStock: true,
      asksPrice: false,
      gstRate: '18.00',
      hasHsn: false,
      variants: [{ id: b.variant, optionValues: [], price: '105.00', piecePrice: '10.50', barcode: '', packs: '9', loose: '0', expiredOnly: false }],
    });
    expect(JSON.stringify(r)).not.toContain('cost');
    // What another branch sells does not reorder this one.
    const [{ id: second }] = await q("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [shop.shopId]);
    const gamma = r.items[2];
    for (let i = 0; i < 2; i++) ok(await send(body([line({ product: gamma.id, variant: gamma.variants[0].id })]), owner, second as string), 201);
    expect(names(await list())).toEqual(['Beta', 'Alpha', 'Gamma']);
    // A search is ordered by how well it matches, not by sales.
    expect(names(await list('&search=a'))).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(names(await list('&search=00123'))).toEqual(['Alpha']);
    expect(names(await list(`&categoryId=${category}`))).toEqual(['Alpha']);
    // A cancelled or old sale counts for nothing.
    await q('update bill set cancelled_at = now()');
    expect(names(await list())).toEqual(['Alpha', 'Beta', 'Gamma']);
    await q("update bill set cancelled_at = null");
    await q("update bill_line set bill_at = now() - interval '31 days'");
    expect(names(await list())).toEqual(['Alpha', 'Beta', 'Gamma']);
  });

  it('counts only sellable stock of this branch, and says when all of it has expired', async () => {
    await item('Alpha', { tracksExpiry: true, stock: '5' });
    await q("update stock_batch set expiry_date = '2020-01-01'");
    expect((await list()).items[0].variants[0]).toMatchObject({ packs: '0', loose: '0', expiredOnly: true });
    const [{ id: second }] = await q("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [shop.shopId]);
    expect((await list('', owner, second as string)).items[0].variants[0]).toMatchObject({ packs: '0', expiredOnly: false });
  });

  it('pages 48 at a time', async () => {
    await q(
      `with p as (insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry)
         select $1, 'P' || lpad(g::text, 2, '0'), $2, 0, false from generate_series(1, 50) g returning id)
       insert into variant (shop_id, product_id, price, sort_order) select $1, id, 1, 1 from p`,
      [shop.shopId, pcs],
    );
    expect((await list()).items).toHaveLength(48);
    const rest = ok(await owner.get('/billing/products?offset=48', at()));
    expect([rest.total, names(rest)]).toEqual([50, ['P49', 'P50']]);
  });

  it('finds a scanned barcode, spaces trimmed and leading zeros kept', async () => {
    const a = await item('Alpha', { barcode: '00123' });
    const found = ok(await owner.get('/billing/scan?barcode=%2000123%20', at()));
    expect(found).toMatchObject({ variantId: a.variant, product: { id: a.product, name: 'Alpha' } });
    refused(await owner.get('/billing/scan?barcode=123', at()), 'NOT_FOUND');
    await q('update variant set archived_at = now()');
    refused(await owner.get('/billing/scan?barcode=00123', at()), 'NOT_FOUND');
  });

  it('reads a held bill again, leaving out what is gone', async () => {
    const a = await item('Alpha');
    const b = await item('Beta');
    await q('update variant set archived_at = now() where id = $1', [b.variant]);
    const r = ok(await owner.post('/billing/lines', { variantIds: [a.variant, b.variant, randomUUID()] }, at()));
    expect(names(r)).toEqual(['Alpha']);
    // A removed option of a product that stays is not shown.
    await q("insert into variant (shop_id, product_id, price, sort_order, archived_at) values ($1, $2, 1, 2, now())", [shop.shopId, a.product]);
    expect(ok(await owner.post('/billing/lines', { variantIds: [a.variant] }, at())).items[0].variants.map((v: Body) => v.id)).toEqual([a.variant]);
    expect((await owner.post('/billing/lines', { variantIds: Array.from({ length: 201 }, () => randomUUID()) }, at())).statusCode).toBe(400);
  });
});

describe('a product on more than one line, without selling short', () => {
  it('says how much can be sold in all, not what the earlier lines left', async () => {
    await q('update shop_settings set sell_without_stock = false');
    const bulb = await item('Bulb', { stock: '5' });
    for (const [first, second] of [['3', '3'], ['5', '1']]) {
      const error = refused(await send(body([line(bulb, { qty: first }), line(bulb, { qty: second })])), 'NOT_ENOUGH_STOCK');
      const said = 'Bulb is on more than one line. Only 5 pcs of it can be sold from stock in all.';
      expect(error.message).toBe(`${said} Lower the quantities or take those lines off the bill.`);
      expect(error.details).toEqual({ lines: [{ line: 1, message: said }] });
    }
    // Both lines too much by themselves: said once.
    const both = refused(await send(body([line(bulb, { qty: '6' }), line(bulb, { qty: '7' })])), 'NOT_ENOUGH_STOCK');
    expect(both.message.match(/Only 5 pcs/g)).toHaveLength(1);
    expect(both.details.lines.map((l: Body) => l.line)).toEqual([0, 1]);
    expect(await onHand(bulb)).toEqual({ packs: 5, loose: 0 });
    expect(await count('bill')).toBe(0);
  });

  it('counts packs and pieces lines of one product together', async () => {
    await q('update shop_settings set sell_without_stock = false');
    const screw = await item('Screw', { unitId: box, packSize: '10', pieceUnitId: pcs, stock: '1' });
    const lines = [line(screw), line(screw, { inPieces: true, seen: { price: '10', gstRate: '18' } })];
    const error = refused(await send(body(lines)), 'NOT_ENOUGH_STOCK');
    expect(error.details.lines).toEqual([{ line: 1, message: 'Screw is on more than one line. Only 1 box of it can be sold from stock in all.' }]);
  });

  it('keeps the plain words when nothing at all can be sold', async () => {
    await q('update shop_settings set sell_without_stock = false');
    const none = await item('Fuse', { stock: '' });
    const error = refused(await send(body([line(none), line(none)])), 'NOT_ENOUGH_STOCK');
    expect(error.details.lines.map((l: Body) => l.message)).toEqual(['Fuse has no stock that can be sold.', 'Fuse has no stock that can be sold.']);
    expect(error.message).toBe('Fuse has no stock that can be sold. Lower the quantities or take those lines off the bill.');
  });
});

describe('the category of a product on the billing screen', () => {
  it('gives the id of its category to the list, a scan and held lines, or null without one', async () => {
    const [{ id: category }] = await q("insert into category (shop_id, name, sort_order) values ($1, 'Tools', 1) returning id", [shop.shopId]);
    const a = await item('Alpha', { barcode: '00123', categoryId: category });
    const b = await item('Beta');
    const list = ok(await owner.get('/billing/products?offset=0', at()));
    expect(list.items.map((i: Body) => [i.name, i.categoryId])).toEqual([['Alpha', category], ['Beta', null]]);
    expect(ok(await owner.get('/billing/scan?barcode=00123', at())).product.categoryId).toBe(category);
    const held = ok(await owner.post('/billing/lines', { variantIds: [a.variant, b.variant] }, at()));
    // In no promised order.
    expect(Object.fromEntries(held.items.map((i: Body) => [i.name, i.categoryId]))).toEqual({ Alpha: category, Beta: null });
  });
});
