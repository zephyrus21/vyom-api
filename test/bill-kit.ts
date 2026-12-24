// What the tests of cancelling, the Bills page and the random run share: one shop, set up through the routes, and
// bills made as the form makes them.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { App } from '../src/app.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client, type Reply } from './helpers.ts';

export type Body = Record<string, any>;
export type Item = { product: string; variant: string; price: string; body: Body };

export const q = (text: string, values: unknown[] = []) => asSuperuser(text, values);
export function ok(r: Reply, status = 200): Body {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? (JSON.parse(r.body) as Body) : {};
}
export function refused(r: Reply, code: string): { code: string; message: string; details?: any } {
  expect(r.statusCode, r.body).toBeGreaterThanOrEqual(400);
  const { error } = JSON.parse(r.body);
  expect(error.code, r.body).toBe(code);
  return error;
}

export async function billShop(app: App) {
  await resetDb();
  const shop = await seedShop('acme');
  const owner = await loginAs(app, 'acme', 'owner');
  const unit = async (name: string) => (await q('select id from unit where shop_id = $1 and name = $2', [shop.shopId, name]))[0]!.id as string;
  const pcs = await unit('pcs');
  const box = await unit('box');
  const at = (branch = shop.branchId) => ({ 'x-branch-id': branch });

  async function item(name: string, o: Body = {}): Promise<Item> {
    const { price = '100', stock = '10', piecePrice = null, variant: extra = {}, ...fields } = o;
    const opening = stock && fields.countsStock !== false ? { openingQty: stock } : {};
    const body = {
      name,
      categoryId: null,
      unitId: pcs,
      hsn: '',
      gstRate: '0',
      tracksExpiry: false,
      lowStockLevel: null,
      packSize: null,
      pieceUnitId: null,
      optionNames: [],
      details: [],
      variants: [{ optionValues: [], price, piecePrice, barcode: '', ...opening, ...extra }],
      ...fields,
    };
    const id = ok(await owner.post('/products', { ...body, requestKey: randomUUID() }, at()), 201).id as string;
    const [v] = await q('select id from variant where product_id = $1', [id]);
    return { product: id, variant: v!.id as string, price, body };
  }

  const line = (i: Item, o: Body = {}): Body => ({
    variantId: i.variant, inPieces: false, qty: '1', discount: null, seen: { price: i.price, gstRate: '0' }, ...o,
  });

  // `pay` names what is paid; without it the whole total is cash. The total is the shared arithmetic's.
  function billBody(lines: Body[], o: Body = {}): Body {
    const { pay, ...over } = o;
    const totals = billTotals(
      lines.map((l) => ({ price: parseMoney(l.seen.price), qty: parseQty(l.qty), gstRate: 0n, discount: null })),
      { kind: 'normal', pricesIncludeGst: true, interstate: false, discount: null, roundOff: true },
    );
    const total = formatMoney(totals.total);
    return {
      requestKey: randomUUID(),
      kind: 'normal',
      lines,
      discount: null,
      customer: null,
      payments: pay ?? { cash: total },
      seenTotal: total,
      seen: { pricesIncludeGst: true, roundBills: true },
      ...over,
    };
  }
  const make = async (lines: Body[], o: Body = {}, c = owner, branch = shop.branchId) =>
    ok(await c.post('/bills', billBody(lines, o), at(branch)), 201);

  const person = (phone = '9876543210', name = 'Asha') => ({ phone, name, gstin: '', placeOfSupply: '', address: '' });
  const customerRow = async (phone = '9876543210', name = 'Asha') => ok(await owner.post('/customers', { phone, name }), 201).id as string;
  const balanceOf = async (id: string) => ok(await owner.get(`/customers/${id}`)).balance as string;
  const account = (id: string, what: string, body: Body, branch = shop.branchId) =>
    owner.post(`/customers/${id}/${what}`, { requestKey: randomUUID(), ...body }, at(branch));
  const pay = async (id: string, amount: string, method = 'cash', branch = shop.branchId) =>
    ok(await account(id, 'payments', { amount, method }, branch));

  async function staff(userId: string, perms: PermissionKey[], branchIds = [shop.branchId]): Promise<Client> {
    await seedStaff(shop.shopId, { userId, perms, branchIds });
    return loginAs(app, 'acme', userId);
  }
  async function secondBranch(): Promise<string> {
    const [row] = await q("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [shop.shopId]);
    return row!.id as string;
  }

  return { shop, owner, pcs, box, at, item, line, billBody, make, person, customerRow, balanceOf, account, pay, staff, secondBranch };
}
export type Kit = Awaited<ReturnType<typeof billShop>>;
