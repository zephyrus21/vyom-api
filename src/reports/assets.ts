// The reports on assets. What one cost needs items.cost; what its repairs cost needs expense.view as well.
import { sql, type SQL } from 'drizzle-orm';
import { dueWhere, priceOf } from '../assets.ts';
import type { Tx } from '../db/client.ts';
import { asset } from '../db/schema.ts';
import { assetNo, SERVICE_DUE_DAYS, WARRANTY_SOON_DAYS, type AssetDue, type AssetState, type GoneWhy } from '../shared/asset-rules.ts';
import { hasPermission } from '../shared/permissions.ts';
import type { Cell } from '../shared/report-schemas.ts';
import { addUp, col, money, paiseOf, uuids, type Ask, type Report } from './index.ts';

const STATES: Record<AssetState, string> = { shop: 'In the shop', person: 'With a person', repair: 'Away for repair', broken: 'Out of order', lost: 'Lost', gone: 'Gone' };
const WHYS: Record<GoneWhy, string> = { sold: 'sold', scrapped: 'scrapped', given: 'given away', stolen: 'stolen', cancelled: 'purchase cancelled' };
const CONDITIONS: Record<string, string> = { new: 'New', good: 'Good', worn: 'Worn', poor: 'Poor' };
const KINDS: Record<string, string> = { repair: 'Repair', service: 'Service', contract: 'Contract' };

const seesPrice = (a: Ask) => hasPermission(a.access, 'items.cost');
const seesCost = (a: Ask) => seesPrice(a) && hasPermission(a.access, 'expense.view');
/** The assets of the branches asked for. The queries name the table `asset`, not an alias, for dueWhere and priceOf. */
const chosen = (a: Ask): SQL => sql`asset.shop_id = ${a.shopId}::uuid and asset.branch_id = any(${uuids(a.branchIds)})`;
const BRANCH = sql`join branch br on br.shop_id = asset.shop_id and br.id = asset.branch_id`;
const PERSON = sql`left join person pe on pe.shop_id = asset.shop_id and pe.id = asset.person_id`;
const rows = async <T extends Record<string, unknown>>(tx: Tx, query: SQL) => (await tx.execute<T>(query)).rows;

async function register(tx: Tx, a: Ask) {
  const [price, cost] = [seesPrice(a), seesCost(a)];
  const list = await rows<{
    no: number; name: string; category: string | null; branch: string; place: string; make: string; serial: string; condition: string | null;
    state: AssetState; why: GoneWhy | null; person: string | null; boughtOn: string | null; warranty: string | null; service: string | null;
    price: string | null; repairs: string;
  }>(tx, sql`
    select asset.no, asset.name, c.name as category, br.name as branch, asset.place, asset.make, asset.serial, asset.condition, asset.state,
      (select s.why from asset_step s where s.shop_id = asset.shop_id and s.asset_id = asset.id and s.to_state = 'gone' and s.kind = 'state' order by s.seq desc limit 1) as why,
      pe.name as person, asset.bought_on::text as "boughtOn", asset.warranty_until::text as warranty, asset.next_service::text as service,
      ${priceOf} as price,
      (select coalesce(sum(e.amount), 0) from expense e where e.shop_id = asset.shop_id and e.asset_id = asset.id and e.state = 'paid')::numeric(20,2)::text as repairs
    from asset ${BRANCH} ${PERSON}
    left join asset_category c on c.shop_id = asset.shop_id and c.id = asset.category_id
    where ${chosen(a)}
    order by asset.no`);
  const totalPrice = money(addUp(list, (r) => paiseOf(r.price)));
  const totalRepairs = money(addUp(list, (r) => paiseOf(r.repairs)));
  return {
    summary: [
      { label: 'Assets', value: String(list.length), kind: 'count' as const },
      ...(price ? [{ label: 'Price', value: totalPrice, kind: 'money' as const }] : []),
      ...(cost ? [{ label: 'Repairs and service', value: totalRepairs, kind: 'money' as const }] : []),
    ],
    tables: [{
      name: 'Register',
      columns: [
        col('no', 'Number'), col('name', 'Name'), col('category', 'Category'), col('branch', 'Branch'), col('place', 'Place'), col('make', 'Make and model'),
        col('serial', 'Serial number'), col('condition', 'Condition'), col('state', 'State'), col('person', 'With'), col('boughtOn', 'Bought on', 'date'),
        col('warranty', 'Warranty until', 'date'), col('service', 'Next service', 'date'),
        ...(price ? [col('price', 'Price', 'money')] : []), ...(cost ? [col('repairs', 'Repairs and service', 'money')] : []),
      ],
      rows: list.map((r): Cell[] => [
        assetNo(r.no), r.name, r.category, r.branch, r.place, r.make, r.serial, r.condition === null ? '' : CONDITIONS[r.condition]!,
        r.state === 'gone' && r.why ? `Gone (${WHYS[r.why]})` : STATES[r.state], r.person, r.boughtOn, r.warranty, r.service,
        ...(price ? [r.price] : []), ...(cost ? [r.repairs] : []),
      ]),
      ...(price ? { total: ['Total', ...Array<null>(12).fill(null), totalPrice, ...(cost ? [totalRepairs] : [])] } : {}),
      note: 'As of now, with those that are gone.',
    }],
  };
}

// A stretch starts with a step to a person and ends with the next step of state: taken back, passed on or sent away.
async function given(tx: Tx, a: Ask) {
  const list = await rows<{ person: string; no: number; name: string; branch: string; from: string; to: string | null }>(tx, sql`
    with steps as (
      select asset_id, seq, on_day, to_state, person_name, lead(on_day) over (partition by asset_id order by seq) as back
      from asset_step where shop_id = ${a.shopId}::uuid and kind = 'state'
    )
    select s.person_name as person, asset.no, asset.name, br.name as branch, s.on_day::text as "from", s.back::text as "to"
    from steps s
    join asset on asset.shop_id = ${a.shopId}::uuid and asset.id = s.asset_id ${BRANCH}
    where ${chosen(a)} and s.to_state = 'person' and s.on_day <= ${a.to}::date and (s.back is null or s.back >= ${a.from}::date)
    order by lower(s.person_name), asset.no, s.seq`);
  return {
    summary: [],
    tables: [{
      name: 'Given and returned',
      columns: [col('person', 'Person'), col('no', 'Number'), col('name', 'Name'), col('branch', 'Branch now'), col('from', 'Given on', 'date'), col('to', 'Until', 'date')],
      rows: list.map((r): Cell[] => [r.person, assetNo(r.no), r.name, r.branch, r.from, r.to]),
      note: 'Who had what in the dates chosen. With no last day, they have it still.',
    }],
  };
}

async function repairs(tx: Tx, a: Ask) {
  const list = await rows<{ sentOn: string; backOn: string | null; no: number; name: string; branch: string; kind: string; doneBy: string; problem: string; done: string; cost: string | null }>(tx, sql`
    select j.sent_on::text as "sentOn", j.back_on::text as "backOn", asset.no, asset.name, br.name as branch, j.kind, j.done_by as "doneBy", j.problem, j.done,
      e.amount::text as cost
    from asset_job j
    join asset on asset.shop_id = j.shop_id and asset.id = j.asset_id ${BRANCH}
    left join expense e on e.shop_id = j.shop_id and e.asset_job_id = j.id and e.state = 'paid'
    where j.shop_id = ${a.shopId}::uuid and ${chosen(a)} and j.sent_on between ${a.from}::date and ${a.to}::date
    order by j.sent_on, j.created_at, j.id`);
  const cost = seesCost(a);
  const total = money(addUp(list, (r) => paiseOf(r.cost)));
  return {
    summary: cost ? [{ label: 'Cost', value: total, kind: 'money' as const }] : [],
    tables: [{
      name: 'Repairs and service',
      columns: [
        col('sentOn', 'Sent on', 'date'), col('backOn', 'Back on', 'date'), col('no', 'Number'), col('name', 'Name'), col('branch', 'Branch now'),
        col('kind', 'Kind'), col('doneBy', 'Done by'), col('problem', 'Problem'), col('done', 'Work done'), ...(cost ? [col('cost', 'Cost', 'money')] : []),
      ],
      rows: list.map((r): Cell[] => [r.sentOn, r.backOn, assetNo(r.no), r.name, r.branch, KINDS[r.kind]!, r.doneBy, r.problem, r.done, ...(cost ? [r.cost] : [])]),
      ...(cost ? { total: ['Total', ...Array<null>(8).fill(null), total] } : {}),
      note: `By the day each began.${cost ? ' A cost that waits for approval is not in it.' : ''}`,
    }],
  };
}

async function dates(tx: Tx, a: Ask) {
  const table = async (name: string, due: Exclude<AssetDue, 'away'>, day: SQL, label: string, note: string) => {
    const list = await rows<{ day: string; no: number; name: string; branch: string; state: AssetState; person: string | null }>(tx, sql`
      select ${day}::text as day, asset.no, asset.name, br.name as branch, asset.state, pe.name as person
      from asset ${BRANCH} ${PERSON} where ${chosen(a)} and ${dueWhere(due, a.today)} order by ${day}, asset.no`);
    return {
      name,
      columns: [col('day', label, 'date'), col('no', 'Number'), col('name', 'Name'), col('branch', 'Branch'), col('state', 'State'), col('person', 'With')],
      rows: list.map((r): Cell[] => [r.day, assetNo(r.no), r.name, r.branch, STATES[r.state], r.person]),
      note,
    };
  };
  return {
    summary: [],
    tables: [
      await table('Service due', 'service', sql`${asset.nextService}`, 'Service on', `Due within ${SERVICE_DUE_DAYS} days or overdue, as of now.`),
      await table('Warranty ends soon', 'warranty', sql`${asset.warrantyUntil}`, 'Warranty until', `Ends within ${WARRANTY_SOON_DAYS} days, as of now.`),
    ],
  };
}

const report = (key: string, title: string, choices: Report['choices'], make: Report['make']): Report =>
  ({ key: `assets-${key}`, group: 'Assets', title: `Assets: ${title}`, needs: ['reports.view', 'assets.reports'], choices, make });

export const assetReports: Report[] = [
  report('register', 'register', ['branch'], register),
  report('given', 'given and returned', ['period', 'branch'], given),
  report('repairs', 'repairs and service', ['period', 'branch'], repairs),
  report('dates', 'warranty and service dates', ['branch'], dates),
];
