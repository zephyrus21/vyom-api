// The stock reports. Stock is worth what its deliveries cost (costOf), as the cost of what is sold is.
import { sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { baseOf, lossValues, putBacks, usedValues } from '../deliveries.ts';
import { listContext, planWholeShop } from '../routes/products.ts';
import { costOf } from '../shared/deliveries.ts';
import { formatQty, parseMoney, parseQty } from '../shared/decimal.ts';
import { hasPermission } from '../shared/permissions.ts';
import type { Cell, Column } from '../shared/report-schemas.ts';
import { expiryStatus } from '../shared/stock-rules.ts';
import { addUp, col, goodsShown, money, timeText, uuids, type Ask, type Report } from './index.ts';

export type VariantInfo = {
  productId: string;
  ownUse: boolean;
  product: string;
  label: string; // with its options
  unit: string | null; // of the base quantity: the piece's for a product with packs
  packSize: bigint | null;
  tracksExpiry: boolean;
  costPrice: bigint | null;
};

/** Every variant of the shop, removed ones too: they are in the history. */
export async function variantsOf(tx: Tx, shopId: string): Promise<Map<string, VariantInfo>> {
  const { rows } = await tx.execute<{ id: string; productId: string; ownUse: boolean; product: string; options: string[]; unit: string | null; packSize: string | null; tracksExpiry: boolean; costPrice: string | null }>(sql`
    select v.id, p.id as "productId", p.own_use as "ownUse", p.name as product, v.option_values as options, coalesce(case when p.pack_size is null then u.name else pu.name end, (
        -- An archived product has no unit of its own any more: its last delivery's.
        select case when d.pack_size is null then d.unit_name else coalesce(d.piece_name, d.unit_name) end
        from delivery d where d.shop_id = v.shop_id and d.variant_id = v.id order by d.seq desc limit 1)) as unit,
      p.pack_size::text as "packSize", p.tracks_expiry as "tracksExpiry", v.cost_price::text as "costPrice"
    from variant v
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    left join unit u on u.shop_id = p.shop_id and u.id = p.unit_id
    left join unit pu on pu.shop_id = p.shop_id and pu.id = p.piece_unit_id
    where v.shop_id = ${shopId}::uuid`);
  return new Map(
    rows.map(({ id, options, ...r }) => [
      id,
      {
        ...r,
        label: options.length > 0 ? `${r.product} (${options.join(', ')})` : r.product,
        packSize: r.packSize === null ? null : parseQty(r.packSize),
        costPrice: r.costPrice === null ? null : parseMoney(r.costPrice),
      },
    ]),
  );
}

/** A quantity in thousandths that may be below zero. */
const qtyText = (n: bigint) => (n < 0n ? `-${formatQty(-n)}` : formatQty(n));
const qtyOf = (text: string) => (text.startsWith('-') ? -parseQty(text.slice(1)) : parseQty(text));
const byText = <T>(...of: ((x: T) => string)[]) => (a: T, b: T) => {
  for (const f of of) {
    const order = f(a).localeCompare(f(b));
    if (order !== 0) return order;
  }
  return 0;
};

async function branchNames(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ id: string; name: string }>(sql`select id, name from branch where shop_id = ${a.shopId}::uuid`);
  return new Map(rows.map((r) => [r.id, r.name]));
}

type Pile = { variantId: string; branchId: string; qty: bigint; expiryDate: string | null; part: { qty: bigint; size: bigint; value: bigint | null } };

const shownTo = (a: Ask) => goodsShown(a, hasPermission(a.access, 'stock.view'));

/** The stock on hand, pile by pile, quantities in base units. */
async function pilesOf(tx: Tx, a: Ask): Promise<Pile[]> {
  const { rows } = await tx.execute<{ variantId: string; branchId: string; qty: string; loose: string; expiryDate: string | null; size: string; value: string | null; packSize: string | null }>(sql`
    select b.variant_id as "variantId", b.branch_id as "branchId", b.qty::text as qty, b.loose_qty::text as loose, b.expiry_date::text as "expiryDate",
      d.size::text as size, d.value::text as value, d.pack_size::text as "packSize"
    from stock_batch b join delivery d on d.shop_id = b.shop_id and d.id = b.delivery_id
    join variant v on v.shop_id = b.shop_id and v.id = b.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    where b.shop_id = ${a.shopId}::uuid and b.branch_id = any(${uuids(a.branchIds)}) and (b.qty > 0 or b.loose_qty > 0) and ${shownTo(a).where}`);
  return rows.map((r) => {
    const qty = baseOf(r.packSize === null ? null : parseQty(r.packSize), parseQty(r.qty), parseQty(r.loose));
    return {
      variantId: r.variantId,
      branchId: r.branchId,
      qty,
      expiryDate: r.expiryDate,
      part: { qty, size: parseQty(r.size), value: r.value === null ? null : parseMoney(r.value) },
    };
  });
}

/** What these piles cost: a pile with no price at the product's cost price. `known` false: some have neither, left out. */
function worthOf(piles: Pile[], v: VariantInfo): { worth: bigint | null; known: boolean } {
  const each = { figure: v.costPrice, per: v.packSize ?? 1000n };
  const priced = piles.filter((p) => p.part.value !== null || each.figure !== null);
  return {
    worth: priced.length === 0 && piles.length > 0 ? null : costOf(priced.map((p) => ({ ...p.part, final: true })), each).cost,
    known: priced.length === piles.length,
  };
}

/** What was sold without stock and not yet settled, by "variant|branch", in base units. */
async function shortOf(tx: Tx, a: Ask, variants: Map<string, VariantInfo>) {
  const { rows } = await tx.execute<{ variantId: string; branchId: string; qty: string; loose: string }>(sql`
    select s.variant_id as "variantId", s.branch_id as "branchId", s.short_qty::text as qty, s.short_loose::text as loose from stock s
    join variant v on v.shop_id = s.shop_id and v.id = s.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    where s.shop_id = ${a.shopId}::uuid and s.branch_id = any(${uuids(a.branchIds)}) and (s.short_qty > 0 or s.short_loose > 0) and ${shownTo(a).where}`);
  return new Map(rows.map((r) => [`${r.variantId}|${r.branchId}`, baseOf(variants.get(r.variantId)!.packSize, parseQty(r.qty), parseQty(r.loose))]));
}

const seesCost = (a: Ask) => hasPermission(a.access, 'items.cost');
/** The worth column, for those who may see cost. */
const worthColumn = (a: Ask): Column[] => (seesCost(a) ? [col('worth', 'Worth', 'money')] : []);
const UNPRICED = ' Stock with no known cost is not in the worth.';

async function inStock(tx: Tx, a: Ask) {
  const [variants, branches] = [await variantsOf(tx, a.shopId), await branchNames(tx, a)];
  const short = await shortOf(tx, a, variants);
  const piles = Map.groupBy(await pilesOf(tx, a), (p) => `${p.variantId}|${p.branchId}`);
  let unknown = false;
  const list = [...new Set([...piles.keys(), ...short.keys()])].map((key) => {
    const [variantId, branchId] = key.split('|') as [string, string];
    const v = variants.get(variantId)!;
    const own = piles.get(key) ?? [];
    const { worth, known } = worthOf(own, v);
    unknown ||= !known;
    return { ownUse: v.ownUse, product: v.label, branch: branches.get(branchId)!, unit: v.unit, qty: addUp(own, (p) => p.qty), short: short.get(key) ?? 0n, worth };
  });
  list.sort(byText((x) => x.product, (x) => x.branch));
  const worthOfAll = (of: typeof list) => money(addUp(of, (x) => x.worth ?? 0n));
  const cost = seesCost(a);
  const shown = shownTo(a);
  const table = (name: string, ownUse: boolean) => {
    const own = list.filter((x) => x.ownUse === ownUse);
    return {
      name,
      columns: [col('product', 'Product'), col('branch', 'Branch'), col('qty', 'In stock', 'qty'), col('unit', 'Unit'), col('short', 'Sold without stock', 'qty'), ...worthColumn(a)],
      rows: own.map((x): Cell[] => [x.product, x.branch, formatQty(x.qty), x.unit, formatQty(x.short), ...(cost ? [x.worth === null ? null : money(x.worth)] : [])]),
      ...(cost ? { total: ['Total', null, null, null, null, worthOfAll(own)] } : {}),
      note: `As of now, whatever dates are chosen.${cost && unknown ? UNPRICED : ''}`,
    };
  };
  return {
    only: shown.only,
    summary: cost ? [{ label: 'Worth at cost', value: worthOfAll(list), kind: 'money' as const }] : [],
    tables: [...(shown.sale ? [table('For sale', false)] : []), ...(shown.own ? [table('For own use', true)] : [])],
  };
}

async function movements(tx: Tx, a: Ask) {
  const [variants, branches] = [await variantsOf(tx, a.shopId), await branchNames(tx, a)];
  const short = await shortOf(tx, a, variants);
  const now = new Map<string, bigint>();
  for (const p of await pilesOf(tx, a)) now.set(`${p.variantId}|${p.branchId}`, (now.get(`${p.variantId}|${p.branchId}`) ?? 0n) + p.qty);
  for (const [key, qty] of short) now.set(key, (now.get(key) ?? 0n) - qty);

  // A pack is what it was then: the size on the variant's last delivery before the movement. An archived product has none now.
  const { rows } = await tx.execute<{ variantId: string; branchId: string; moved: boolean; came: string; sold: string; out: string; used: string; corrections: string; after: string }>(sql`
    with changes as (
      select variant_id, pack_size, created_at, seq, row_number() over w as n, lag(pack_size) over w as before
      from delivery where shop_id = ${a.shopId}::uuid window w as (partition by variant_id order by seq)
    ),
    packs as (
      select variant_id, pack_size, case when n = 1 then '-infinity' else created_at end as since,
        coalesce(lead(created_at) over (partition by variant_id order by seq), 'infinity') as until
      from changes where n = 1 or pack_size is distinct from before
    ),
    m as (
      select m.variant_id, m.branch_id, m.type, m.by_count, (m.created_at at time zone ${a.timezone})::date as day,
        case when m.in_pieces then m.qty else round(m.qty * coalesce(case when k.variant_id is null then p.pack_size else k.pack_size end, 1), 3) end as qty
      from stock_movement m
      join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
      join product p on p.shop_id = v.shop_id and p.id = v.product_id
      left join packs k on k.variant_id = m.variant_id and m.created_at >= k.since and m.created_at < k.until
      where m.shop_id = ${a.shopId}::uuid and m.branch_id = any(${uuids(a.branchIds)}) and m.type <> 'expiry_change' and ${shownTo(a).where}
        and m.created_at >= (${a.from}::date::timestamp at time zone ${a.timezone})
    )
    select variant_id as "variantId", branch_id as "branchId", bool_or(day <= ${a.to}::date) as moved,
      coalesce(sum(qty) filter (where day <= ${a.to}::date and type in ('opening', 'in')), 0)::text as came,
      coalesce(sum(case when type = 'sale' then qty else -qty end) filter (where day <= ${a.to}::date and type in ('sale', 'sale_cancel', 'sale_return')), 0)::text as sold,
      coalesce(sum(qty) filter (where day <= ${a.to}::date and type in ('out', 'write_off') and not (type = 'out' and by_count)), 0)::text as out,
      coalesce(sum(case when type = 'used' then qty else -qty end) filter (where day <= ${a.to}::date and type in ('used', 'used_back')), 0)::text as used,
      -- A count's corrections: what it found, less what it took back as found by mistake.
      coalesce(sum(case when type = 'count' then qty else -qty end) filter (where day <= ${a.to}::date and (type = 'count' or (type = 'out' and by_count))), 0)::text as corrections,
      coalesce(sum(case when type in ('out', 'write_off', 'sale', 'used') then -qty else qty end) filter (where day > ${a.to}::date), 0)::text as after
    from m group by 1, 2`);
  const by = new Map(rows.map((r) => [`${r.variantId}|${r.branchId}`, r]));
  // Worked back from what there is now, so that the last day's closing is the stock itself.
  const list = [...new Set([...now.keys(), ...by.keys()])].flatMap((key) => {
    const [variantId, branchId] = key.split('|') as [string, string];
    const v = variants.get(variantId)!;
    const r = by.get(key);
    const of = (what: 'came' | 'sold' | 'out' | 'used' | 'corrections' | 'after') => (r ? qtyOf(r[what]) : 0n);
    const closing = (now.get(key) ?? 0n) - of('after');
    const [came, sold, out, used, corrections] = [of('came'), of('sold'), of('out'), of('used'), of('corrections')];
    const opening = closing - came + sold + out + used - corrections;
    if (!r?.moved && closing === 0n) return [];
    return [{ product: v.label, branch: branches.get(branchId)!, unit: v.unit, opening, came, sold, out, used, corrections, closing }];
  });
  list.sort(byText((x) => x.product, (x) => x.branch));
  return {
    only: shownTo(a).only,
    summary: [],
    tables: [{
      name: 'Movements',
      columns: [col('product', 'Product'), col('branch', 'Branch'), col('unit', 'Unit'), col('opening', 'Opening', 'qty'), col('came', 'Came in', 'qty'), col('sold', 'Sold', 'qty'), col('out', 'Taken out', 'qty'), col('used', 'Used', 'qty'), col('corrections', 'Corrections', 'qty'), col('closing', 'Closing', 'qty')],
      rows: list.map((x) => [x.product, x.branch, x.unit, ...[x.opening, x.came, x.sold, x.out, x.used, x.corrections, x.closing].map(qtyText)]),
      note: 'Sold is what was billed less what came back. Below zero: sold without stock.',
    }],
  };
}

async function losses(tx: Tx, a: Ask) {
  const { rows } = await tx.execute<{ id: string; time: string; branch: string; variantId: string; qty: string; inPieces: boolean; unit: string | null; reason: string | null; actor: string; lossEach: string | null; lossSaved: boolean; lossValue: string | null; packSize: string | null }>(sql`
    select m.id, ${timeText(a, sql`m.created_at`)} as time, br.name as branch, m.variant_id as "variantId", m.qty::text as qty, m.in_pieces as "inPieces",
      m.unit_name as unit, m.reason, m.actor_name as actor, m.loss_each::text as "lossEach", m.loss_saved as "lossSaved", m.loss_value::text as "lossValue",
      p.pack_size::text as "packSize"
    from stock_movement m
    join branch br on br.shop_id = m.shop_id and br.id = m.branch_id
    join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    where m.shop_id = ${a.shopId}::uuid and m.branch_id = any(${uuids(a.branchIds)}) and m.type in ('out', 'write_off') and m.is_loss and ${shownTo(a).where}
      and m.created_at >= (${a.from}::date::timestamp at time zone ${a.timezone})
      and m.created_at < ((${a.to}::date + 1)::timestamp at time zone ${a.timezone})
    order by m.created_at, m.id`);
  const variants = await variantsOf(tx, a.shopId);
  const cost = seesCost(a);
  // The same values as the losses of what the shop really earned.
  const worked = cost ? await lossValues(tx, a.shopId, rows.filter((r) => !r.lossSaved)) : new Map<string, bigint | null>();
  const list = rows.map((r) => ({ ...r, worth: r.lossSaved ? (r.lossValue === null ? null : parseMoney(r.lossValue)) : (worked.get(r.id) ?? null) }));
  const worth = money(addUp(list, (r) => r.worth ?? 0n));
  return {
    only: shownTo(a).only,
    summary: cost ? [{ label: 'Worth at cost', value: worth, kind: 'money' as const }] : [],
    tables: [{
      name: 'Losses',
      columns: [col('time', 'When', 'time'), col('branch', 'Branch'), col('product', 'Product'), col('qty', 'Quantity', 'qty'), col('unit', 'Unit'), col('reason', 'Reason'), col('by', 'By'), ...worthColumn(a)],
      rows: list.map((r): Cell[] => [r.time, r.branch, variants.get(r.variantId)!.label, formatQty(parseQty(r.qty)), r.unit, r.reason ?? 'Expired', r.actor, ...(cost ? [r.worth === null ? null : money(r.worth)] : [])]),
      ...(cost ? { total: ['Total', null, null, null, null, null, null, worth], note: list.some((r) => r.worth === null) ? UNPRICED.trim() : undefined } : {}),
    }],
  };
}

const STATE = { none: '', expired: 'Expired', expiring: 'Expires soon', fresh: 'Later' };

async function expiry(tx: Tx, a: Ask) {
  const [variants, branches] = [await variantsOf(tx, a.shopId), await branchNames(tx, a)];
  const { soon } = await listContext(tx, a.shopId);
  const dated = (await pilesOf(tx, a)).filter((p) => p.expiryDate !== null && variants.get(p.variantId)!.tracksExpiry);
  let unknown = false;
  const list = [...Map.groupBy(dated, (p) => `${p.variantId}|${p.branchId}|${p.expiryDate}`).values()].map((piles) => {
    const { variantId, branchId, expiryDate } = piles[0]!;
    const v = variants.get(variantId)!;
    const { worth, known } = worthOf(piles, v);
    unknown ||= !known;
    return { expiry: expiryDate!, product: v.label, branch: branches.get(branchId)!, qty: addUp(piles, (p) => p.qty), unit: v.unit, state: STATE[expiryStatus(expiryDate, true, a.today, soon)], worth };
  });
  list.sort(byText((x) => x.expiry, (x) => x.product, (x) => x.branch));
  const cost = seesCost(a);
  const worth = money(addUp(list, (x) => x.worth ?? 0n));
  return {
    only: shownTo(a).only,
    summary: cost ? [{ label: 'Worth at cost', value: worth, kind: 'money' as const }] : [],
    tables: [{
      name: 'Expiry',
      columns: [col('expiry', 'Expiry date', 'date'), col('product', 'Product'), col('branch', 'Branch'), col('qty', 'In stock', 'qty'), col('unit', 'Unit'), col('state', 'State'), ...worthColumn(a)],
      rows: list.map((x): Cell[] => [x.expiry, x.product, x.branch, formatQty(x.qty), x.unit, x.state, ...(cost ? [x.worth === null ? null : money(x.worth)] : [])]),
      ...(cost ? { total: ['Total', null, null, null, null, null, worth] } : {}),
      note: `As of now, whatever dates are chosen.${cost && unknown ? UNPRICED : ''}`,
    }],
  };
}

type UseRow = { id: string; qty: string; inPieces: boolean; lossEach: string | null; packSize: string | null; type: string; byCount: boolean; month: string; variantId: string; person: string | null; base: string; stillOut: boolean };

// What was used less what was put back. A put-back counts on its own day, by the person of the use it gives back.
async function used(tx: Tx, a: Ask) {
  const shown = shownTo(a);
  const day = sql`(m.created_at at time zone ${a.timezone})::date`;
  const { rows } = await tx.execute<UseRow>(sql`
    select m.id, m.qty::text as qty, m.in_pieces as "inPieces", m.loss_each::text as "lossEach", p.pack_size::text as "packSize", m.type,
      m.by_count as "byCount", to_char(${day}, 'YYYY-MM') as month, m.variant_id as "variantId", pe.name as person,
      -- A use with something still out: one put back whole has no cost to know.
      m.type = 'used' and m.qty > coalesce(b.qty, 0) as "stillOut",
      -- In base units, below zero for a put-back.
      coalesce((select sum(u.qty) from delivery_use u where u.shop_id = m.shop_id and u.variant_id = m.variant_id and u.movement_id = m.id), 0)::text as base
    from stock_movement m
    join variant v on v.shop_id = m.shop_id and v.id = m.variant_id
    join product p on p.shop_id = v.shop_id and p.id = v.product_id
    left join stock_movement g on g.shop_id = m.shop_id and g.id = m.gives_back
    left join person pe on pe.shop_id = m.shop_id and pe.id = coalesce(g.person_id, m.person_id)
    left join ${putBacks(a.shopId)} on b.use_id = m.id
    where m.shop_id = ${a.shopId}::uuid and m.branch_id = any(${uuids(a.branchIds)}) and m.type in ('used', 'used_back') and ${shown.where}
      and ${day} between ${a.from}::date and ${a.to}::date`);
  const variants = await variantsOf(tx, a.shopId);
  const cost = seesCost(a);
  // The same values as "Used in the shop" of what the shop really earned.
  const worked = cost ? await usedValues(tx, a.shopId, rows) : new Map<string, bigint | null>();
  const list = rows.map((r) => ({ ...r, v: variants.get(r.variantId)!, base: qtyOf(r.base), worth: worked.get(r.id) ?? null }));
  const unknown = list.filter((r) => r.stillOut && r.worth === null).length;
  const note = !cost || unknown === 0 ? undefined : unknown === 1 ? '1 use has no known cost.' : `${unknown} uses have no known cost.`;
  const amount = (of: typeof list) => (of.some((r) => r.worth !== null) || of.length === 0 ? money(addUp(of, (r) => r.worth ?? 0n)) : null);

  const table = (name: string, lead: [key: string, label: string, of: (r: (typeof list)[number]) => string] | null) => {
    const groups = [...Map.groupBy(list, (r) => JSON.stringify([lead?.[2](r) ?? '', r.v.ownUse, r.variantId])).values()].map((of) => ({ of, lead: lead?.[2](of[0]!) ?? '', ...of[0]!.v }));
    groups.sort(byText((g) => g.lead, (g) => String(Number(g.ownUse)), (g) => g.label));
    const split = (of: typeof list) => [of.filter((r) => !r.byCount), of.filter((r) => r.byCount)] as const;
    const [byHand, byCount] = split(list);
    return {
      name,
      columns: [
        ...(lead ? [col(lead[0], lead[1])] : []),
        col('goods', 'Goods'), col('product', 'Product'), col('unit', 'Unit'), col('hand', 'By hand', 'qty'), col('count', 'By count', 'qty'), col('qty', 'Used', 'qty'),
        ...(cost ? [col('handCost', 'Cost by hand', 'money'), col('countCost', 'Cost by count', 'money'), col('cost', 'Cost', 'money')] : []),
      ],
      rows: groups.map((g): Cell[] => {
        const [hand, count] = split(g.of);
        return [
          ...(lead ? [g.lead] : []),
          g.ownUse ? 'For own use' : 'For sale', g.label, g.unit,
          ...[hand, count, g.of].map((of) => qtyText(addUp(of, (r) => r.base))),
          ...(cost ? [amount(hand), amount(count), amount(g.of)] : []),
        ];
      }),
      // Quantities of different products don't add up.
      ...(cost ? { total: [...(lead ? ['Total', null] : ['Total']), null, null, null, null, null, ...[byHand, byCount, list].map((of) => money(addUp(of, (r) => r.worth ?? 0n)))], note } : {}),
    };
  };
  return {
    only: shown.only,
    summary: cost ? [{ label: 'Cost', value: money(addUp(list, (r) => r.worth ?? 0n)), kind: 'money' as const }] : [],
    tables: [
      table('By item', null),
      table('By person', ['person', 'Person', (r) => r.person ?? 'No one named']),
      table('By month', ['month', 'Month', (r) => r.month]),
    ],
  };
}

const stock = (key: string, title: string, choices: Report['choices'], make: Report['make']): Report =>
  ({ key: `stock-${key}`, group: 'Stock', title, needs: ['reports.view'], any: ['stock.view', 'consumables.reports'], choices, make });

export const stockReports: Report[] = [
  stock('now', 'In stock and its worth', ['branch'], inStock),
  stock('movements', 'Stock movements', ['period', 'branch', 'use'], movements),
  stock('used', 'Used in the shop', ['period', 'branch'], used),
  stock('losses', 'Stock losses', ['period', 'branch', 'use'], losses),
  stock('expiry', 'Expiry', ['branch', 'use'], expiry),
];
