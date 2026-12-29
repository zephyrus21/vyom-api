// The supplier reports. What a supplier is owed is money (suppliers.financial); what goods cost is a price (items.cost),
// and without that right no figure that comes from one is here.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { formatQty, parseQty } from '../shared/decimal.ts';
import { hasPermission } from '../shared/permissions.ts';
import type { Cell, Column } from '../shared/report-schemas.ts';
import { standingsOf } from '../suppliers.ts';
import { addUp, col, goodsShown, money, paiseOf, rowsOf, uuids, type Ask, type Report } from './index.ts';
import { variantsOf } from './stock.ts';

const seesCost = (a: Ask) => hasPermission(a.access, 'items.cost');
/** Of the deliveries `d`, those of the kinds shown. Goods for sale are shown to whoever may open these reports. */
const ofShown = (a: Ask, where: SQL) => sql`d.variant_id in (
  select v.id from variant v join product p on p.shop_id = v.shop_id and p.id = v.product_id where v.shop_id = ${a.shopId}::uuid and ${where})`;
const priced = (a: Ask, columns: Column[]) => (seesCost(a) ? columns : []);
const period = (a: Ask, day: SQL) => sql`${day} between ${a.from}::date and ${a.to}::date`;

async function purchases(tx: Tx, a: Ask) {
  const shown = { all: sql`p.kind <> 'made'`, goods: sql`p.kind = 'purchase'`, assets: sql`p.kind = 'assets'` }[a.show];
  const where = sql`p.shop_id = ${a.shopId}::uuid and p.branch_id = any(${uuids(a.branchIds)}) and ${shown} and p.state = 'live'
    and ${period(a, sql`p.bill_date`)}`;
  const from = sql`from purchase p
    join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    join branch br on br.shop_id = p.shop_id and br.id = p.branch_id
    left join (select purchase_id, sum(amount) as amount from supplier_entry where shop_id = ${a.shopId}::uuid and kind = 'purchase' group by 1) e on e.purchase_id = p.id
    left join (select distinct purchase_id from purchase_line where shop_id = ${a.shopId}::uuid and price is null and not removed) u on u.purchase_id = p.id
    where ${where}`;
  const { rows: [all] } = await tx.execute<{ n: number; total: string; unpriced: number }>(
    sql`select count(*)::int as n, coalesce(sum(e.amount), 0)::text as total, count(u.purchase_id)::int as unpriced ${from}`,
  );
  const cost = seesCost(a);
  const total = money(paiseOf(all!.total));
  type Row = { billDate: string; number: string; supplier: string; billNo: string; branch: string; total: string; missing: boolean; asset: boolean };
  return {
    only: { all: undefined, goods: 'Goods only', assets: 'Assets only' }[a.show],
    summary: [
      { label: 'Purchases', value: String(all!.n), kind: 'count' as const },
      ...(cost ? [{ label: 'Total', value: total, kind: 'money' as const }] : []),
    ],
    tables: [{
      name: 'Purchases',
      columns: [col('billDate', 'Bill date', 'date'), col('number', 'Number'), col('supplier', 'Supplier'), col('billNo', 'Their bill number'), col('branch', 'Branch'), col('asset', 'Asset'), col('missing', 'Prices'), ...priced(a, [col('total', 'Total', 'money')])],
      rows: rowsOf<Row>(
        tx,
        sql`select p.bill_date::text as "billDate", p.number, s.name as supplier, p.bill_no as "billNo", br.name as branch,
          coalesce(e.amount, 0)::numeric(20,2)::text as total, u.purchase_id is not null as missing, p.kind = 'assets' as asset ${from} order by p.bill_date, p.created_at, p.id`,
        (r) => [r.billDate, r.number, r.supplier, r.billNo, r.branch, r.asset ? 'Asset' : '', r.missing ? 'Missing' : '', ...(cost ? [r.total] : [])],
      ),
      count: all!.n,
      ...(cost ? { total: ['Total', null, null, null, null, null, null, total] } : {}),
      note: `Purchases by their bill date. Goods made here and cancelled purchases are left out.${cost && all!.unpriced > 0 ? ' A purchase with a price missing has only what is priced in its total.' : ''}`,
    }],
  };
}

async function byProduct(tx: Tx, a: Ask) {
  const variants = await variantsOf(tx, a.shopId);
  const shown = goodsShown(a, true);
  const { rows } = await tx.execute<{ variantId: string; qty: string; times: number; cost: string; unpriced: number }>(sql`
    select d.variant_id as "variantId", sum(d.size)::text as qty, count(distinct p.id)::int as times, coalesce(sum(d.value), 0)::text as cost,
      count(*) filter (where d.value is null)::int as unpriced
    from purchase p
    join delivery d on d.shop_id = p.shop_id and d.purchase_id = p.id and d.kind = 'purchase' and d.size > 0
    where p.shop_id = ${a.shopId}::uuid and p.branch_id = any(${uuids(a.branchIds)}) and p.kind = 'purchase' and p.state = 'live'
      and ${period(a, sql`p.bill_date`)} and ${ofShown(a, shown.where)}
    group by d.variant_id`);
  const list = rows.map((r) => ({ ...r, ...variants.get(r.variantId)! })).sort((x, y) => x.label.localeCompare(y.label));
  const cost = seesCost(a);
  const total = money(addUp(list, (r) => paiseOf(r.cost)));
  return {
    only: shown.only,
    summary: cost ? [{ label: 'Cost', value: total, kind: 'money' as const }] : [],
    tables: [{
      name: 'By product',
      columns: [col('product', 'Product'), col('qty', 'Quantity', 'qty'), col('unit', 'Unit'), col('times', 'Purchases', 'count'), ...priced(a, [col('cost', 'Cost', 'money')])],
      rows: list.map((r): Cell[] => [r.label, formatQty(parseQty(r.qty)), r.unit, r.times, ...(cost ? [money(paiseOf(r.cost))] : [])]),
      ...(cost ? { total: ['Total', null, null, null, total] } : {}),
      note: `What came in on purchases, before anything sent back.${cost && list.some((r) => r.unpriced > 0) ? ' Goods with no price are not in the cost.' : ''}`,
    }],
  };
}

// The balances of the Suppliers page: of the whole shop, as a supplier's account is.
async function dues(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ id: string; name: string; phone: string }>(sql`select id, name, phone from supplier where shop_id = ${a.shopId}::uuid order by lower(name), id`);
  const standings = await standingsOf(tx, a.shopId);
  const list = rows.flatMap((s) => {
    const standing = standings.get(s.id);
    return standing && (standing.balance !== 0n || !standing.final) ? [{ ...s, ...standing }] : [];
  });
  list.sort((x, y) => (x.balance === y.balance ? 0 : x.balance < y.balance ? 1 : -1));
  const of = (key: 'overdue' | 'advance') => money(addUp(list, (s) => s[key]));
  // As on the dashboard: what one supplier was paid ahead doesn't lower what is owed to another.
  const owed = money(addUp(list, (s) => (s.balance > 0n ? s.balance : 0n)));
  return {
    summary: [{ label: 'Owed', value: owed, kind: 'money' as const }, { label: 'Overdue', value: of('overdue'), kind: 'money' as const }],
    tables: [{
      name: 'Dues',
      columns: [col('supplier', 'Supplier'), col('phone', 'Phone'), col('owed', 'Owed', 'money'), col('overdue', 'Overdue', 'money'), col('advance', 'Paid ahead', 'money')],
      rows: list.map((s) => [s.name, s.phone, money(s.balance), money(s.overdue), money(s.advance)]),
      total: ['Total', null, owed, of('overdue'), of('advance')],
      note: `As of now, for all branches. Below zero: they owe the shop, which the total of Owed leaves out.${list.some((s) => !s.final) ? ' Purchases with a price missing are not fully counted.' : ''}`,
    }],
  };
}

const WAYS: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', transfer: 'Bank transfer', cheque: 'Cheque' };

async function payments(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ paidOn: string; number: string; supplier: string; branch: string; ways: string[]; amount: string; note: string; by: string }>(sql`
    select p.paid_on::text as "paidOn", p.number, s.name as supplier, br.name as branch,
      array(select x.way from supplier_payment_part x where x.shop_id = p.shop_id and x.payment_id = p.id order by x.way) as ways,
      p.amount::text as amount, p.note, p.actor_name as by
    from supplier_payment p
    join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    join branch br on br.shop_id = p.shop_id and br.id = p.branch_id
    where p.shop_id = ${a.shopId}::uuid and p.branch_id = any(${uuids(a.branchIds)}) and p.undone_at is null and ${period(a, sql`p.paid_on`)}
    order by p.paid_on, p.created_at, p.id`);
  const total = money(addUp(rows, (r) => paiseOf(r.amount)));
  return {
    summary: [{ label: 'Paid', value: total, kind: 'money' as const }],
    tables: [{
      name: 'Payments',
      columns: [col('paidOn', 'Paid on', 'date'), col('number', 'Number'), col('supplier', 'Supplier'), col('branch', 'Branch'), col('how', 'How'), col('note', 'Note'), col('by', 'By'), col('amount', 'Amount', 'money')],
      rows: rows.map((r) => [r.paidOn, r.number, r.supplier, r.branch, [...new Set(r.ways)].map((w) => WAYS[w]).join(', '), r.note, r.by, r.amount]),
      total: ['Total', null, null, null, null, null, null, total],
      note: 'Undone payments are left out.',
    }],
  };
}

const SETTLE: Record<string, string> = { less: 'Less to pay', money: 'Money back', replacement: 'Replacement' };

async function returns(tx: Tx, a: Ask) {
  const shown = goodsShown(a, true);
  const { rows } = await tx.execute<{ onDate: string; number: string; supplier: string; purchase: string; branch: string; variantId: string; qty: string; inPieces: boolean; packSize: string | null; unit: string | null; pieceName: string | null; settle: string; value: string | null }>(sql`
    select r.on_date::text as "onDate", r.number, s.name as supplier, p.number as purchase, br.name as branch, d.variant_id as "variantId", l.qty::text as qty,
      l.in_pieces as "inPieces", d.pack_size::text as "packSize", d.unit_name as unit, d.piece_name as "pieceName", r.settle, l.value::text as value
    from supplier_return r
    join purchase p on p.shop_id = r.shop_id and p.id = r.purchase_id
    join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    join branch br on br.shop_id = r.shop_id and br.id = r.branch_id
    join supplier_return_line l on l.shop_id = r.shop_id and l.return_id = r.id
    join delivery d on d.shop_id = l.shop_id and d.id = l.delivery_id
    where r.shop_id = ${a.shopId}::uuid and r.branch_id = any(${uuids(a.branchIds)}) and r.undone_at is null and ${period(a, sql`r.on_date`)} and ${ofShown(a, shown.where)}
    order by r.on_date, r.created_at, r.id, l.line_no`);
  const variants = await variantsOf(tx, a.shopId);
  const cost = seesCost(a);
  const total = money(addUp(rows, (r) => paiseOf(r.value)));
  return {
    only: shown.only,
    summary: cost ? [{ label: 'Worth of the goods', value: total, kind: 'money' as const }] : [],
    tables: [{
      name: 'Returns',
      columns: [col('onDate', 'Date', 'date'), col('number', 'Number'), col('supplier', 'Supplier'), col('purchase', 'Purchase'), col('branch', 'Branch'), col('product', 'Product'), col('qty', 'Quantity', 'qty'), col('unit', 'Unit'), col('settle', 'Settled by'), ...priced(a, [col('value', 'Worth', 'money')])],
      rows: rows.map((r): Cell[] => {
        const base = parseQty(r.qty);
        // Kept in base units: shown in packs where the line was in packs.
        const qty = r.inPieces || r.packSize === null ? base : (base * 1000n) / parseQty(r.packSize);
        return [r.onDate, r.number, r.supplier, r.purchase, r.branch, variants.get(r.variantId)!.label, formatQty(qty), r.inPieces ? r.pieceName : r.unit, SETTLE[r.settle]!, ...(cost ? [r.value] : [])];
      }),
      ...(cost ? { total: ['Total', null, null, null, null, null, null, null, null, total] } : {}),
      note: `Goods sent back to suppliers. Undone returns are left out.${cost && rows.some((r) => r.value === null) ? ' Goods with no price are not in the worth.' : ''}`,
    }],
  };
}

const supplier = (key: string, title: string, choices: Report['choices'], make: Report['make'], money = false): Report =>
  ({ key: `suppliers-${key}`, group: 'Suppliers', title, needs: ['suppliers.reports', ...(money ? (['suppliers.financial'] as const) : [])], choices, make });

export const supplierReports: Report[] = [
  supplier('purchases', 'Purchases', ['period', 'branch', 'show'], purchases),
  supplier('products', 'Purchases by product', ['period', 'branch', 'use'], byProduct),
  // No choice of branch: an account is of the whole shop.
  supplier('dues', 'Supplier dues', [], dues, true),
  supplier('payments', 'Payments to suppliers', ['period', 'branch'], payments, true),
  supplier('returns', 'Returns to suppliers', ['period', 'branch'], returns),
];
