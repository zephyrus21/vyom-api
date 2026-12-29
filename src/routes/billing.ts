import { sql } from 'drizzle-orm';
import type { App } from '../app.ts';
import { requirePermission } from '../auth/guard.ts';
import { branchWrite } from '../auth/shop-write.ts';
import { createBill } from '../bills.ts';
import { withShop, type Tx } from '../db/client.ts';
import { photoVersionOfListRow } from '../photos.ts';
import {
  billBody,
  billDetail,
  billingLinesBody,
  billingLinesResponse,
  billingProductsResponse,
  billingQuery,
  scanQuery,
  scanResponse,
  type BillingProduct,
} from '../shared/billing-schemas.ts';
import { refuseSale } from '../own-use.ts';
import { formatMoney, formatQty, parseMoney, parseQty, piecePrice } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { listContext, matchingCtes, planWholeShop, type ListContext } from './products.ts';

const PAGE = 48;
const CLOSED = 'This branch is closed. Ask the owner to open it before you make a bill.';

type Row = {
  id: string;
  name: string;
  photo_version: string | number | null;
  option_names: string[];
  unit_name: string;
  piece_unit_name: string | null;
  pack_size: string | null;
  counts_stock: boolean;
  asks_price: boolean;
  gst_rate: string;
  has_hsn: boolean;
  category_id: string | null;
  variants: {
    id: string;
    optionValues: string[];
    price: string;
    piecePrice: string | null;
    barcode: string | null;
    packs: string;
    loose: string;
    onHand: boolean;
  }[];
};

// These live products as the billing screen shows them, in the order of the ids. Stock is this branch's, and what has
// expired is not counted as sellable. No cost is read.
async function billingRows(tx: Tx, shopId: string, branchId: string, productIds: string[], ctx: ListContext): Promise<BillingProduct[]> {
  if (productIds.length === 0) return [];
  const ids = sql.join(productIds.map((id) => sql`${id}::uuid`), sql`, `);
  const good = sql`not coalesce(p.tracks_expiry and b.expiry_date < ${ctx.today}::date, false)`;
  const { rows } = await tx.execute(sql`
    select p.id, p.name, ${photoVersionOfListRow} as photo_version, p.option_names, u.name as unit_name, pu.name as piece_unit_name,
      trim_scale(p.pack_size)::text as pack_size, p.counts_stock, p.asks_price, p.gst_rate::text as gst_rate,
      coalesce(p.hsn, '') <> '' as has_hsn, p.category_id,
      (select json_agg(json_build_object(
          'id', v.id, 'optionValues', v.option_values, 'price', v.price::text, 'piecePrice', v.piece_price::text, 'barcode', v.barcode,
          'packs', trim_scale(s.packs)::text, 'loose', trim_scale(s.loose)::text, 'onHand', s.on_hand
        ) order by v.sort_order, v.id)
        from variant v
        cross join lateral (
          select coalesce(sum(b.qty) filter (where ${good}), 0) as packs,
            coalesce(sum(b.loose_qty) filter (where ${good}), 0) as loose,
            coalesce(sum(b.qty + b.loose_qty), 0) > 0 as on_hand
          from stock_batch b where b.shop_id = v.shop_id and b.branch_id = ${branchId}::uuid and b.variant_id = v.id
        ) s
        where v.shop_id = p.shop_id and v.product_id = p.id and v.archived_at is null) as variants
    from product p
    left join unit u on u.shop_id = p.shop_id and u.id = p.unit_id
    left join unit pu on pu.shop_id = p.shop_id and pu.id = p.piece_unit_id
    where p.shop_id = ${shopId}::uuid and p.id in (${ids}) and p.archived_at is null and not p.own_use`);
  const found = new Map((rows as unknown as Row[]).map((r) => [r.id, r]));
  return productIds.flatMap((id) => {
    const r = found.get(id);
    if (!r || !r.variants) return [];
    const packSize = r.pack_size === null ? null : parseQty(r.pack_size);
    return [
      {
        id: r.id,
        name: r.name,
        photoVersion: r.photo_version === null ? null : String(r.photo_version),
        optionNames: r.option_names,
        unitName: r.unit_name,
        pieceUnitName: r.piece_unit_name,
        packSize: r.pack_size,
        countsStock: r.counts_stock,
        asksPrice: r.asks_price,
        gstRate: formatMoney(parseMoney(r.gst_rate)),
        hasHsn: r.has_hsn,
        categoryId: r.category_id,
        variants: r.variants.map((v) => {
          const price = parseMoney(v.price);
          const own = v.piecePrice === null ? null : parseMoney(v.piecePrice);
          return {
            id: v.id,
            optionValues: v.optionValues,
            price: formatMoney(price),
            piecePrice: packSize === null ? null : formatMoney(piecePrice(price, packSize, own)),
            barcode: v.barcode ?? '',
            packs: formatQty(parseQty(v.packs)),
            loose: formatQty(parseQty(v.loose)),
            expiredOnly: v.onHand && parseQty(v.packs) + parseQty(v.loose) === 0n,
          };
        }),
      },
    ];
  });
}

// The ids of one page. The search is the Stock page's. Without one, what this branch sold most often in the last 30 days
// comes first, then by name.
async function pageOfProducts(tx: Tx, shopId: string, branchId: string, ctx: ListContext, search: string | null, categoryId: string | null, offset: number) {
  await planWholeShop(tx);
  const ctes = matchingCtes(shopId, branchId, ctx, { search, categoryId, status: null, sort: 'name', which: sql`not p.own_use` });
  const sold = sql`(
    select v.product_id, count(distinct l.bill_id) as n
    from bill_line l
    join bill b on b.shop_id = l.shop_id and b.id = l.bill_id and b.cancelled_at is null
    join variant v on v.shop_id = l.shop_id and v.id = l.variant_id
    where l.shop_id = ${shopId}::uuid and l.branch_id = ${branchId}::uuid and l.bill_at > now() - interval '30 days'
    group by v.product_id) s`;
  const { rows } = await tx.execute(
    search === null
      ? sql`with ${ctes} select r.id, r.total from ranked r left join ${sold} on s.product_id = r.id
          order by s.n desc nulls last, r.ord limit ${PAGE} offset ${offset}`
      : sql`with ${ctes} select id, total from ranked order by ord limit ${PAGE} offset ${offset}`,
  );
  // An offset past the last page returns no rows, so the total is counted then.
  const total = rows[0]?.total ?? (await tx.execute(sql`with ${ctes} select count(*) as total from ranked`)).rows[0]!.total;
  // billingRows reads a few products by their ids, for which nested loops are right again.
  await tx.execute(sql`select set_config('enable_nestloop', 'on', true)`);
  return { total: Number(total), ids: rows.map((r) => r.id as string) };
}

// The billing screen and making a bill. All need bill.create.
export function billingRoutes(app: App): void {
  app.get(
    '/billing/products',
    { config: { access: 'shop', branch: true }, schema: { querystring: billingQuery, response: { 200: billingProductsResponse } } },
    async (req) => {
      requirePermission(req, 'bill.create');
      const { shopId } = req.shop;
      const branchId = req.branchId;
      const { search, categoryId, offset } = req.query;
      return withShop(shopId, async (tx) => {
        const ctx = await listContext(tx, shopId);
        const page = await pageOfProducts(tx, shopId, branchId, ctx, search || null, categoryId ?? null, offset);
        return { total: page.total, items: await billingRows(tx, shopId, branchId, page.ids, ctx) };
      });
    },
  );

  // The barcode is matched exactly, as typed after trimming: leading zeros are part of it.
  app.get(
    '/billing/scan',
    { config: { access: 'shop', branch: true }, schema: { querystring: scanQuery, response: { 200: scanResponse } } },
    async (req) => {
      requirePermission(req, 'bill.create');
      const { shopId } = req.shop;
      const branchId = req.branchId;
      return withShop(shopId, async (tx) => {
        const [v] = (
          await tx.execute(sql`
            select v.id, v.product_id, p.name, p.own_use from variant v
            join product p on p.shop_id = v.shop_id and p.id = v.product_id and p.archived_at is null
            where v.shop_id = ${shopId}::uuid and v.barcode = ${req.query.barcode} and v.archived_at is null`)
        ).rows;
        if (!v) throw new AppError('NOT_FOUND', 'No product has this barcode. Search for it by name instead.');
        refuseSale(v.name as string, v.own_use as boolean);
        const [item] = await billingRows(tx, shopId, branchId, [v.product_id as string], await listContext(tx, shopId));
        return { product: item!, variantId: v.id as string };
      });
    },
  );

  // For a held bill being picked up: the products of these variants as they are now. What is gone is left out.
  app.post(
    '/billing/lines',
    { config: { access: 'shop', branch: true }, schema: { body: billingLinesBody, response: { 200: billingLinesResponse } } },
    async (req) => {
      requirePermission(req, 'bill.create');
      const { shopId } = req.shop;
      const branchId = req.branchId;
      const { variantIds } = req.body;
      if (variantIds.length === 0) return { items: [] };
      return withShop(shopId, async (tx) => {
        const ids = sql.join(variantIds.map((id) => sql`${id}::uuid`), sql`, `);
        const { rows } = await tx.execute(
          sql`select distinct product_id from variant where shop_id = ${shopId}::uuid and id in (${ids}) and archived_at is null`,
        );
        const productIds = rows.map((r) => r.product_id as string);
        return { items: await billingRows(tx, shopId, branchId, productIds, await listContext(tx, shopId)) };
      });
    },
  );

  app.post(
    '/bills',
    { config: { access: 'shop', branch: true }, schema: { body: billBody, response: { 201: billDetail } } },
    async (req, reply) => {
      const { shopId } = req.shop;
      const made = await branchWrite(
        req,
        'bill.create',
        (tx, actor, branchId) => createBill(tx, { shopId, branchId, actor }, req.body),
        { closedMessage: CLOSED },
      );
      return reply.code(201).send(made);
    },
  );
}
