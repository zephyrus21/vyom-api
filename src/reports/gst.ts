// The GST set for the accountant: one month, one GSTIN, twelve sheets. Bills and their returns belong to the GSTIN
// printed on the bill. Purchases and expenses carry no copy of one, so they follow the branch's present GSTIN.
import { sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { divideRound, formatQty, parseQty } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { stateText } from '../shared/gst-states.ts';
import { purchaseTotals } from '../shared/purchases.ts';
import { assetNo } from '../shared/asset-rules.ts';
import { hasPermission } from '../shared/permissions.ts';
import type { Cell } from '../shared/report-schemas.ts';
import { addUp, col, money, paiseOf, uuids, type Ask, type Report, type Table } from './index.ts';

const LARGE = 100_000_00n; // paise: a B2C invoice to another state above this is also listed by itself

type Tax = { taxable: bigint; cgst: bigint; sgst: bigint; igst: bigint };
const TAX = ['taxable', 'cgst', 'sgst', 'igst'] as const;
const taxColumns = [col('taxable', 'Taxable value', 'money'), col('cgst', 'CGST', 'money'), col('sgst', 'SGST', 'money'), col('igst', 'IGST', 'money')];
const taxSum = (rows: Tax[]): Tax => ({ taxable: addUp(rows, (r) => r.taxable), cgst: addUp(rows, (r) => r.cgst), sgst: addUp(rows, (r) => r.sgst), igst: addUp(rows, (r) => r.igst) });
const taxCells = (t: Tax): Cell[] => TAX.map((key) => money(t[key]));
/** The total row: "Total", empty up to the four tax columns, which close every row of these tables. */
const taxTotal = (columns: unknown[], rows: Tax[]): Cell[] => ['Total', ...Array<Cell>(columns.length - 5).fill(null), ...taxCells(taxSum(rows))];

const byKey = <T>(items: T[], key: (item: T) => string): T[][] => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const found = groups.get(key(item));
    if (found) found.push(item);
    else groups.set(key(item), [item]);
  }
  return [...groups.values()];
};

/** Of one invoice or credit note, one HSN code, rate and unit. */
type Line = Tax & {
  credit: boolean; doc: string; number: string; day: string; invoice: string; invoiceDay: string;
  gstin: string; customer: string; place: string; interstate: boolean; value: string; hsn: string; rate: string; unit: string; qty: bigint;
};

const inMonth = (a: Ask, day: ReturnType<typeof sql>) => sql`${day} >= ${`${a.month}-01`}::date and ${day} < (${`${a.month}-01`}::date + interval '1 month')`;

async function linesOf(tx: Tx, a: Ask): Promise<Line[]> {
  const mine = sql`b.shop_id = ${a.shopId}::uuid and b.branch_id = any(${uuids(a.branchIds)}) and b.seller->>'gstin' = ${a.gstin} and b.invoice_type = 'gst'`;
  const { rows } = await tx.execute<Record<string, any>>(sql`
    with d as (
      select false as credit, b.id as doc, b.number, b.bill_date as day, b.number as invoice, b.bill_date as invoice_day,
        b.customer_gstin, b.customer_name, b.place_of_supply, b.interstate, b.total as value, l.hsn, l.gst_rate, l.unit_name, l.qty, l.taxable, l.cgst, l.sgst, l.igst
      from bill b join bill_line l on l.shop_id = b.shop_id and l.bill_id = b.id
      where ${mine} and b.cancelled_at is null and ${inMonth(a, sql`b.bill_date`)}
      union all
      select true, r.id, r.number, r.return_date, b.number, b.bill_date,
        b.customer_gstin, b.customer_name, b.place_of_supply, b.interstate, r.goods, l.hsn, l.gst_rate, l.unit_name, x.qty, x.taxable, x.cgst, x.sgst, x.igst
      from bill_return r join bill b on b.shop_id = r.shop_id and b.id = r.bill_id
      join bill_return_line x on x.shop_id = r.shop_id and x.return_id = r.id
      join bill_line l on l.shop_id = x.shop_id and l.bill_id = x.bill_id and l.line_no = x.line_no
      where ${mine} and r.shop_id = ${a.shopId}::uuid and ${inMonth(a, sql`r.return_date`)}
    )
    select credit, doc, number, day::text as day, invoice, invoice_day::text as "invoiceDay", customer_gstin as gstin, customer_name as customer,
      place_of_supply as place, interstate, value::text as value, hsn, gst_rate::text as rate, unit_name as unit, sum(qty)::text as qty,
      sum(taxable)::text as taxable, sum(cgst)::text as cgst, sum(sgst)::text as sgst, sum(igst)::text as igst
    from d
    group by credit, doc, number, day, invoice, invoice_day, customer_gstin, customer_name, place_of_supply, interstate, value, hsn, gst_rate, unit_name
    order by day, number, gst_rate, hsn, unit_name`);
  return rows.map((r) => ({
    ...(r as Line),
    qty: parseQty(r.qty),
    taxable: paiseOf(r.taxable),
    cgst: paiseOf(r.cgst),
    sgst: paiseOf(r.sgst),
    igst: paiseOf(r.igst),
  }));
}

/** Sheets 2 to 6, all from the same lines, so that they can't disagree. */
function salesSheets(lines: Line[]): Table[] {
  const invoices = lines.filter((l) => !l.credit);
  const perDocAndRate = (of: Line[]) => byKey(of, (l) => `${l.doc} ${l.rate}`).map((g) => ({ ...g[0]!, ...taxSum(g) }));

  const b2bLines = perDocAndRate(invoices.filter((l) => l.gstin !== ''));
  const b2bColumns = [col('gstin', 'GSTIN'), col('customer', 'Customer'), col('number', 'Invoice'), col('date', 'Date', 'date'),
    col('invoiceTotal', 'Invoice total', 'money'), col('place', 'Place of supply'), col('rate', 'Rate %', 'percent'), ...taxColumns];

  const rest = invoices.filter((l) => l.gstin === '');
  const grouped = byKey(rest, (l) => `${l.place} ${l.rate}`)
    .map((g) => ({ ...g[0]!, ...taxSum(g) }))
    .sort((x, y) => x.place.localeCompare(y.place) || Number(x.rate) - Number(y.rate));
  const large = perDocAndRate(rest.filter((l) => l.interstate && paiseOf(l.value) > LARGE));
  const b2cColumns = [col('place', 'Place of supply'), col('rate', 'Rate %', 'percent'), col('number', 'Invoice'), col('date', 'Date', 'date'),
    col('invoiceTotal', 'Invoice total', 'money'), ...taxColumns];

  const notes = perDocAndRate(lines.filter((l) => l.credit));
  const noteColumns = [col('gstin', 'GSTIN'), col('customer', 'Customer'), col('number', 'Credit note'), col('date', 'Date', 'date'),
    col('invoice', 'Invoice'), col('invoiceDate', 'Invoice date', 'date'), col('value', 'Note total', 'money'), col('place', 'Place of supply'),
    col('rate', 'Rate %', 'percent'), ...taxColumns];

  // Returns taken off.
  const net = lines.map((l) => (l.credit ? { ...l, qty: -l.qty, taxable: -l.taxable, cgst: -l.cgst, sgst: -l.sgst, igst: -l.igst } : l));
  const hsn = byKey(net, (l) => JSON.stringify([l.gstin === '', l.hsn, l.rate, l.unit]))
    .map((g) => ({ ...g[0]!, ...taxSum(g), qty: addUp(g, (l) => l.qty) }))
    .sort((x, y) => Number(x.gstin === '') - Number(y.gstin === '') || x.hsn.localeCompare(y.hsn) || Number(x.rate) - Number(y.rate) || x.unit.localeCompare(y.unit));
  const hsnColumns = [col('customers', 'Customers'), col('hsn', 'HSN'), col('unit', 'Unit'), col('qty', 'Quantity', 'qty'), col('rate', 'Rate %', 'percent'), ...taxColumns];
  const quantity = (q: bigint) => (q < 0n ? `-${formatQty(-q)}` : formatQty(q));

  const rates = byKey(net, (l) => l.rate).map((g) => ({ rate: g[0]!.rate, ...taxSum(g) })).sort((x, y) => Number(x.rate) - Number(y.rate));
  const rateColumns = [col('rate', 'Rate %', 'percent'), ...taxColumns];

  return [
    {
      name: 'B2B',
      columns: b2bColumns,
      rows: b2bLines.map((l) => [l.gstin, l.customer, l.number, l.day, l.value, stateText(l.place), l.rate, ...taxCells(l)]),
      total: taxTotal(b2bColumns, b2bLines),
    },
    {
      name: 'B2C',
      columns: b2cColumns,
      rows: [
        ...grouped.map((l): Cell[] => [stateText(l.place), l.rate, null, null, null, ...taxCells(l)]),
        ...large.map((l): Cell[] => [stateText(l.place), l.rate, l.number, l.day, l.value, ...taxCells(l)]),
      ],
      total: taxTotal(b2cColumns, grouped),
      note: 'Rows with an invoice number are invoices above 1,00,000 to another state, one by one. They are also in the rows without a number, so the total counts them once.',
    },
    {
      name: 'Credit notes',
      columns: noteColumns,
      rows: notes.map((l) => [l.gstin, l.customer, l.number, l.day, l.invoice, l.invoiceDay, l.value, stateText(l.place), l.rate, ...taxCells(l)]),
      total: taxTotal(noteColumns, notes),
    },
    {
      name: 'HSN',
      columns: hsnColumns,
      rows: hsn.map((l) => [l.gstin === '' ? 'Without GSTIN' : 'With GSTIN', l.hsn, l.unit, quantity(l.qty), l.rate, ...taxCells(l)]),
      total: taxTotal(hsnColumns, hsn),
      note: 'Credit notes are taken off.',
    },
    { name: 'By rate', columns: rateColumns, rows: rates.map((r) => [r.rate, ...taxCells(r)]), total: taxTotal(rateColumns, rates), note: 'Credit notes are taken off.' },
  ];
}

async function billsWithoutGst(tx: Tx, a: Ask) {
  const mine = sql`b.shop_id = ${a.shopId}::uuid and b.branch_id = any(${uuids(a.branchIds)}) and b.seller->>'gstin' = ${a.gstin} and b.invoice_type <> 'gst'`;
  const { rows } = await tx.execute<{ document: string; count: number; total: string }>(sql`
    select case b.invoice_type when 'supply' then 'Bills of supply' else 'Bills' end as document, count(*)::int as count, sum(b.total)::text as total
    from bill b where ${mine} and b.cancelled_at is null and ${inMonth(a, sql`b.bill_date`)}
    group by 1
    union all
    select case b.invoice_type when 'supply' then 'Returns of bills of supply' else 'Returns of bills' end, count(*)::int, (-sum(r.goods))::text
    from bill_return r join bill b on b.shop_id = r.shop_id and b.id = r.bill_id
    where ${mine} and r.shop_id = ${a.shopId}::uuid and ${inMonth(a, sql`r.return_date`)}
    group by 1
    order by 1`);
  const total = addUp(rows, (r) => paiseOf(r.total));
  const table: Table = {
    name: 'Bills without GST',
    columns: [col('document', 'Kind'), col('count', 'How many', 'count'), col('total', 'Total', 'money')],
    rows: rows.map((r) => [r.document, r.count, r.total]),
    total: ['Total', null, money(total)],
  };
  return { table, total, count: addUp(rows, (r) => (r.document.startsWith('Returns') ? 0n : BigInt(r.count))) };
}

// A series is a number without its digits at the end. Each row is one unbroken run, so none claims a number it
// doesn't hold.
async function numbers(tx: Tx, a: Ask): Promise<Table> {
  const mine = sql`b.shop_id = ${a.shopId}::uuid and b.branch_id = any(${uuids(a.branchIds)}) and b.seller->>'gstin' = ${a.gstin}`;
  const KIND = sql`case b.invoice_type when 'gst' then 'Tax invoices' when 'supply' then 'Bills of supply' else 'Bills without GST' end`;
  const { rows: runs } = await tx.execute<{ document: string; from: string; to: string; count: number }>(sql`
    with d as (
      select 1 as sort, ${KIND} as document, b.number from bill b where ${mine} and ${inMonth(a, sql`b.bill_date`)}
      union all
      select 2, case r.kind when 'normal' then 'Return notes' else 'Credit notes' end, r.number
      from bill_return r join bill b on b.shop_id = r.shop_id and b.id = r.bill_id
      where ${mine} and r.shop_id = ${a.shopId}::uuid and ${inMonth(a, sql`r.return_date`)}
    ), n as (
      select sort, document, number, regexp_replace(number, '[0-9]+$', '') as series, substring(number from '[0-9]+$')::int as no from d
    ), g as (
      select *, no - row_number() over (partition by sort, series order by no) as run from n
    )
    select string_agg(distinct document, ', ') as document, (array_agg(number order by no))[1] as "from",
      (array_agg(number order by no desc))[1] as "to", count(*)::int as count
    from g group by sort, series, run
    order by sort, series ~ '/N[^/]*/$', series, min(no)`);
  const day = sql`(b.cancelled_at at time zone ${a.timezone})::date`;
  const { rows: cancelled } = await tx.execute<{ document: string; number: string; billDate: string; cancelledOn: string }>(sql`
    select ${KIND} as document, b.number, b.bill_date::text as "billDate", ${day}::text as "cancelledOn"
    from bill b
    where ${mine} and b.cancelled_at is not null and (${inMonth(a, sql`b.bill_date`)} or ${inMonth(a, day)})
    order by b.number`);
  return {
    name: 'Numbers',
    columns: [col('document', 'Series of'), col('from', 'First number'), col('to', 'Last number'), col('count', 'How many', 'count'),
      col('number', 'Cancelled number'), col('billDate', 'Its date', 'date'), col('cancelledOn', 'Cancelled on', 'date')],
    rows: [
      ...runs.map((r): Cell[] => [r.document, r.from, r.to, r.count, null, null, null]),
      ...cancelled.map((r): Cell[] => [r.document, null, null, null, r.number, r.billDate, r.cancelledOn]),
    ],
    note: 'How many includes cancelled numbers. A bill cancelled after its month is listed in both months.',
  };
}

/** GST split by the two states; without the supplier's state only the total is known. */
type Bought = { taxable: bigint | null; cgst: bigint | null; sgst: bigint | null; igst: bigint | null; gst: bigint | null };
function split(a: Ask, supplierState: string, taxable: bigint | null, gst: bigint | null): Bought {
  if (gst === null || supplierState === '') return { taxable, cgst: null, sgst: null, igst: null, gst };
  if (supplierState !== a.gstin.slice(0, 2)) return { taxable, cgst: 0n, sgst: 0n, igst: gst, gst };
  const sgst = gst / 2n; // the odd paisa is CGST, as on a bill
  return { taxable, cgst: gst - sgst, sgst, igst: 0n, gst };
}
const BOUGHT = ['taxable', 'cgst', 'sgst', 'igst', 'gst'] as const;
const boughtColumns = [...taxColumns, col('gst', 'GST', 'money')];
const boughtCells = (b: Bought): Cell[] => BOUGHT.map((key) => (b[key] === null ? null : money(b[key])));
const boughtSum = (rows: Bought[]) => Object.fromEntries(BOUGHT.map((key) => [key, addUp(rows, (r) => r[key] ?? 0n)])) as Record<(typeof BOUGHT)[number], bigint>;
/** What has no split is counted apart. */
const unsplit = (rows: Bought[]) => addUp(rows, (r) => (r.cgst === null ? (r.gst ?? 0n) : 0n));

function boughtTable(name: string, head: Table['columns'], rows: { head: Cell[]; tax: Bought; marks: string }[], note: string): Table {
  return {
    name,
    columns: [...head, ...boughtColumns, col('marks', 'Missing')],
    rows: rows.map((r) => [...r.head, ...boughtCells(r.tax), r.marks]),
    total: ['Total', ...Array<Cell>(head.length - 1).fill(null), ...boughtCells(boughtSum(rows.map((r) => r.tax))), null],
    note,
  };
}

// The branches whose purchases and expenses belong to this GSTIN.
const ofGstin = (a: Ask) => sql`(select id from branch where shop_id = ${a.shopId}::uuid and id = any(${uuids(a.branchIds)}) and gstin = ${a.gstin})`;
const yesNo = (yes: boolean) => (yes ? 'Yes' : 'No');

async function purchases(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{
    id: string; supplier: string; gstin: string; state: string; number: string; billNo: string; billState: string; billDate: string;
    charged: boolean; pricesWithGst: boolean; discount: string; price: string | null; qty: string; rate: string; asset: boolean;
  }>(sql`
    select p.id, s.name as supplier, s.gstin, s.state_code as state, p.number, p.bill_no as "billNo", p.bill_state as "billState",
      p.bill_date::text as "billDate", not p.cost_with_gst as charged, p.prices_with_gst as "pricesWithGst", p.discount::text as discount,
      l.price::text as price, l.qty::text as qty, l.gst_rate::text as rate, p.kind = 'assets' as asset
    from purchase p
    join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    join (
      select shop_id, purchase_id, line_no, price, qty, gst_rate from purchase_line where not removed
      union all select shop_id, purchase_id, line_no, price, how_many, gst_rate from purchase_asset
    ) l on l.shop_id = p.shop_id and l.purchase_id = p.id
    where p.shop_id = ${a.shopId}::uuid and p.branch_id in ${ofGstin(a)} and p.kind <> 'made' and p.state = 'live' and ${inMonth(a, sql`p.bill_date`)}
    order by p.bill_date, p.number, l.line_no`);
  return byKey(rows, (r) => r.id).flatMap((lines) => {
    const p = lines[0]!;
    // Worked out as the purchase itself does. Charges carry no GST here.
    const out = purchaseTotals(
      lines.map((l) => ({ price: l.price === null ? null : paiseOf(l.price), qty: parseQty(l.qty), gstRate: paiseOf(l.rate) })),
      { pricesWithGst: p.pricesWithGst, costWithGst: false, discount: paiseOf(p.discount), charges: 0n, typedTotal: null },
    ).lines;
    const figured = lines.map((l, i) => ({ rate: l.rate, priced: l.price !== null, net: out[i]!.net, gst: out[i]!.gst }));
    return byKey(figured, (l) => l.rate)
      .sort((x, y) => Number(x[0]!.rate) - Number(y[0]!.rate))
      .map((g) => {
        const priced = g.filter((l) => l.priced);
        const tax = split(a, p.state, priced.length ? addUp(priced, (l) => l.net) : null, priced.length ? addUp(priced, (l) => l.gst) : null);
        const marks = [
          p.billState === 'none' ? 'No bill' : p.billNo === '' && 'Bill number missing',
          priced.length < g.length && 'Price missing',
          p.state === '' && priced.length > 0 && 'Supplier state missing',
        ].filter(Boolean).join(', ');
        return { doc: p.id, head: [p.supplier, p.gstin, p.number, p.billNo, p.billDate, yesNo(p.charged), g[0]!.rate, p.asset ? 'Asset' : ''] as Cell[], tax, marks };
      });
  });
}

async function goodsBack(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{
    id: string; supplier: string; gstin: string; state: string; number: string; day: string; billNo: string; billDate: string;
    settle: string; charged: boolean; value: string | null; rate: string;
  }>(sql`
    select r.id, s.name as supplier, s.gstin, s.state_code as state, r.number, r.on_date::text as day, p.bill_no as "billNo",
      p.bill_date::text as "billDate", r.settle, not p.cost_with_gst as charged, x.value::text as value, l.gst_rate::text as rate
    from supplier_return r
    join purchase p on p.shop_id = r.shop_id and p.id = r.purchase_id
    join supplier s on s.shop_id = p.shop_id and s.id = p.supplier_id
    join supplier_return_line x on x.shop_id = r.shop_id and x.return_id = r.id
    join delivery d on d.shop_id = x.shop_id and d.id = x.delivery_id
    join purchase_line l on l.shop_id = r.shop_id and l.purchase_id = r.purchase_id and l.line_no = d.line_no
    where r.shop_id = ${a.shopId}::uuid and r.branch_id in ${ofGstin(a)} and r.undone_at is null and ${inMonth(a, sql`r.on_date`)}
    order by r.on_date, r.number, l.gst_rate, x.line_no`);
  const SETTLED: Record<string, string> = { less: 'Less owed', money: 'Money back', replacement: 'Replacement' };
  return byKey(rows, (r) => `${r.id} ${r.rate}`).map((g) => {
    const r = g[0]!;
    // A line's worth has its GST in it.
    const parts = g.filter((l) => l.value !== null).map((l) => {
      const value = paiseOf(l.value);
      const net = divideRound(value * 10_000n, 10_000n + paiseOf(l.rate));
      return { net, gst: value - net };
    });
    const tax = split(a, r.state, parts.length ? addUp(parts, (p) => p.net) : null, parts.length ? addUp(parts, (p) => p.gst) : null);
    const marks = [parts.length < g.length && 'Price missing', r.state === '' && parts.length > 0 && 'Supplier state missing'].filter(Boolean).join(', ');
    const head: Cell[] = [r.supplier, r.gstin, r.number, r.day, r.billNo, r.billDate, SETTLED[r.settle] ?? r.settle, yesNo(r.charged), r.rate];
    return { doc: r.id, head, tax, marks };
  });
}

// Paid ones, as in the profit. Those that wait for approval are only named.
async function expenses(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ number: string; day: string; category: string; payee: string; billNo: string; amount: string; gst: string; charged: boolean; state: string }>(sql`
    select e.number, e.cost_date::text as day, c.name as category, e.payee, e.payee_bill_no as "billNo", e.amount::text as amount, e.gst::text as gst,
      e.gst_claimed as charged, e.state
    from expense e join expense_category c on c.shop_id = e.shop_id and c.id = e.category_id
    where e.shop_id = ${a.shopId}::uuid and e.branch_id in ${ofGstin(a)} and e.state in ('paid', 'waiting') and e.gst > 0 and ${inMonth(a, sql`e.cost_date`)}
    order by e.cost_date, e.number`);
  const waiting = rows.filter((r) => r.state === 'waiting');
  const figured = rows.filter((r) => r.state === 'paid').map((r) => ({ ...r, taxable: paiseOf(r.amount) - paiseOf(r.gst), tax: paiseOf(r.gst) }));
  const taxable = addUp(figured, (r) => r.taxable);
  const gst = addUp(figured, (r) => r.tax);
  const table: Table = {
    name: 'Expenses with GST',
    columns: [col('number', 'Expense'), col('date', 'Date', 'date'), col('category', 'Category'), col('payee', 'Paid to'), col('billNo', 'Bill number'),
      col('claimed', 'Branch charged GST then'), col('amount', 'Amount', 'money'), col('taxable', 'Amount without GST', 'money'),
      col('gst', 'GST', 'money'), col('marks', 'Missing')],
    rows: figured.map((r) => [r.number, r.day, r.category, r.payee, r.billNo, yesNo(r.charged), r.amount, money(r.taxable), r.gst, r.billNo === '' ? 'Bill number missing' : '']),
    total: ['Total', null, null, null, null, null, money(addUp(figured, (r) => paiseOf(r.amount))), money(taxable), money(gst), null],
    note: `The month is the expense's date, also where its cost is spread over more months.${
      waiting.length === 0 ? '' : ` Not in it: ${waiting.length === 1 ? '1 expense that waits' : `${waiting.length} expenses that wait`} for approval, with GST of ${money(addUp(waiting, (r) => paiseOf(r.gst)))}.`
    }`,
  };
  return { table, taxable, gst, count: figured.length };
}

// Sales that stand, into a branch of this GSTIN. The accountant decides what GST they carry.
async function assetsSold(tx: Tx, a: Ask): Promise<Table> {
  const { rows } = await tx.execute<{ day: string; no: number; name: string; buyer: string; amount: string }>(sql`
    select s.on_day::text as day, x.no, x.name, s.buyer, s.amount::text as amount
    from asset_sale s join asset x on x.shop_id = s.shop_id and x.id = s.asset_id
    where s.shop_id = ${a.shopId}::uuid and s.branch_id in ${ofGstin(a)} and s.undone_at is null and ${inMonth(a, sql`s.on_day`)}
    order by s.on_day, x.no`);
  const named = hasPermission(a.access, 'assets.view');
  return {
    name: 'Assets sold',
    columns: [col('date', 'Date', 'date'), col('number', 'Asset'), col('name', 'Name'), col('buyer', 'Buyer'), col('amount', 'Amount', 'money')],
    rows: rows.map((r) => [r.day, assetNo(r.no), named ? r.name : '', r.buyer, r.amount]),
    total: ['Total', null, null, null, money(addUp(rows, (r) => paiseOf(r.amount)))],
  };
}

/** The GSTINs of these branches: those they have now and those printed on their bills. */
async function gstins(tx: Tx, shopId: string, branchIds: string[]): Promise<string[]> {
  const branches = uuids(branchIds);
  // ponytail: reads every bill of these branches for the list of reports; an index on the printed GSTIN if that is slow.
  const { rows } = await tx.execute<{ gstin: string }>(sql`
    select gstin from branch where shop_id = ${shopId}::uuid and id = any(${branches}) and gstin <> ''
    union
    select seller->>'gstin' from bill where shop_id = ${shopId}::uuid and branch_id = any(${branches}) and seller->>'gstin' <> ''
    order by 1`);
  return rows.map((r) => r.gstin);
}

async function make(tx: Tx, asked: Ask) {
  const a = { ...asked, gstin: asked.gstin || ((await gstins(tx, asked.shopId, asked.branchIds))[0] ?? '') };
  if (a.gstin === '') throw new AppError('VALIDATION', 'No branch here has a GSTIN.');
  const branches = uuids(a.branchIds);
  const { rows } = await tx.execute<{ hidden: boolean; composition: boolean }>(sql`
    select
      exists(select 1 from branch where shop_id = ${a.shopId}::uuid and gstin = ${a.gstin} and id <> all(${branches}))
        or exists(select 1 from bill where shop_id = ${a.shopId}::uuid and branch_id <> all(${branches}) and seller->>'gstin' = ${a.gstin}) as hidden,
      exists(select 1 from branch where shop_id = ${a.shopId}::uuid and gstin = ${a.gstin} and gst_scheme = 'composition') as composition`);
  const { hidden, composition } = rows[0]!;

  const lines = await linesOf(tx, a);
  const sales = salesSheets(lines);
  if (composition && lines.length === 0) for (const t of sales) t.note = 'Not filled: under the composition scheme there are no tax invoices.';
  const without = await billsWithoutGst(tx, a);
  const bought = await purchases(tx, a);
  const back = await goodsBack(tx, a);
  const spent = await expenses(tx, a);

  const invoices = lines.filter((l) => !l.credit);
  const credits = lines.filter((l) => l.credit);
  const docs = (of: { doc: string }[]) => new Set(of.map((l) => l.doc)).size;
  const [sold, credited] = [taxSum(invoices), taxSum(credits)];
  const net: Tax = { taxable: sold.taxable - credited.taxable, cgst: sold.cgst - credited.cgst, sgst: sold.sgst - credited.sgst, igst: sold.igst - credited.igst };
  const gstOf = (t: Tax) => t.cgst + t.sgst + t.igst;
  const taxRow = (part: string, count: number, t: Tax): Cell[] => [part, count, ...taxCells(t), null, money(gstOf(t))];
  const boughtRow = (part: string, of: { doc: string; tax: Bought }[]): Cell[] => {
    const taxes = of.map((x) => x.tax);
    const s = boughtSum(taxes);
    return [part, docs(of), money(s.taxable), money(s.cgst), money(s.sgst), money(s.igst), money(unsplit(taxes)), money(s.gst)];
  };
  const summary: Table = {
    name: 'Summary',
    columns: [col('part', 'Part'), col('count', 'How many', 'count'), col('taxable', 'Value without GST', 'money'), col('cgst', 'CGST', 'money'),
      col('sgst', 'SGST', 'money'), col('igst', 'IGST', 'money'), col('unsplit', 'GST not split', 'money'), col('gst', 'GST in all', 'money')],
    rows: [
      taxRow('GST invoices', docs(invoices), sold),
      taxRow('Credit notes', docs(credits), credited),
      taxRow('Invoices less credit notes', docs(lines), net),
      ['Bills without GST', Number(without.count), money(without.total), null, null, null, null, null],
      boughtRow('Purchases', bought),
      boughtRow('Goods returned to suppliers', back),
      ['Expenses with GST', spent.count, money(spent.taxable), null, null, null, money(spent.gst), money(spent.gst)],
    ],
    note: `GSTIN ${a.gstin}. The accountant decides what can be claimed. Purchases, goods returned and expenses are those of the branches that have this GSTIN now.`,
  };

  const tables: Table[] = [
    summary,
    ...sales,
    without.table,
    await numbers(tx, a),
    boughtTable(
      'Purchases',
      [col('supplier', 'Supplier'), col('gstin', 'GSTIN'), col('number', 'Purchase'), col('billNo', 'Bill number'), col('date', 'Bill date', 'date'),
        col('claimed', 'Branch charged GST then'), col('rate', 'Rate %', 'percent'), col('asset', 'Asset')],
      bought,
      "CGST and SGST, or IGST, follow from the supplier's state today. Transport and other charges are not in these figures. Cancelled purchases are left out.",
    ),
    boughtTable(
      'Goods returned to suppliers',
      [col('supplier', 'Supplier'), col('gstin', 'GSTIN'), col('number', 'Return'), col('date', 'Date', 'date'), col('billNo', 'Bill number'),
        col('billDate', 'Bill date', 'date'), col('settle', 'Settled by'), col('claimed', 'Branch charged GST then'), col('rate', 'Rate %', 'percent')],
      back,
      'What the goods were worth, also where the supplier gives less or replaces them. Undone returns are left out.',
    ),
    spent.table,
    await assetsSold(tx, a),
  ];
  if (hidden) {
    for (const t of tables) t.note = ['Not complete: this GSTIN also has branches that you can\'t see.', t.note].filter(Boolean).join(' ');
  }

  const paid = boughtSum(bought.map((x) => x.tax)).gst;
  return {
    summary: [
      { label: 'GSTIN', value: a.gstin, kind: 'text' as const },
      { label: 'GST on sales', value: money(gstOf(sold)), kind: 'money' as const },
      { label: 'GST on credit notes', value: money(gstOf(credited)), kind: 'money' as const },
      { label: 'GST on purchases', value: money(paid), kind: 'money' as const },
      { label: 'GST on expenses', value: money(spent.gst), kind: 'money' as const },
      ...(hidden ? [{ label: 'Not complete', value: "Branches you can't see are left out", kind: 'text' as const }] : []),
    ],
    tables,
  };
}

export const gstReports: Report[] = [
  { key: 'gst', group: 'GST', title: 'GST set for the accountant', needs: ['reports.view', 'suppliers.reports', 'items.cost'], choices: ['month', 'gstin'], gstins, make },
];
