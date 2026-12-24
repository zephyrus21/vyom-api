// Loyalty on the server: the shop's settings, a customer's points and the offer due to them. The arithmetic is
// shared/loyalty.ts. Points are written, and read before they are spent, under the customer's row lock.
import { eq, sql } from 'drizzle-orm';
import type { Customer } from './customers.ts';
import type { Tx } from './db/client.ts';
import { pointsEntry, shop, shopSettings } from './db/schema.ts';
import { parseMoney, parseQty } from './shared/decimal.ts';
import { offerDue, type LoyaltySettings, type Occasion } from './shared/loyalty.ts';
import { todayIn } from './shared/stock-rules.ts';

export type Loyalty = LoyaltySettings & { today: string };

export async function loyaltyOf(tx: Tx, shopId: string): Promise<Loyalty> {
  const [s] = await tx
    .select({
      timezone: shop.timezone,
      enabled: shopSettings.loyaltyEnabled,
      earnPoints: shopSettings.earnPoints,
      earnPer: shopSettings.earnPer,
      pointsPerRupee: shopSettings.pointsPerRupee,
      minPoints: shopSettings.minPoints,
      offerPercent: shopSettings.offerPercent,
      offerCap: shopSettings.offerCap,
    })
    .from(shop)
    .innerJoin(shopSettings, eq(shopSettings.shopId, shop.id))
    .where(eq(shop.id, shopId));
  const { timezone, earnPer, offerPercent, offerCap, ...rest } = s!;
  return { ...rest, earnPer: parseMoney(earnPer), offerPercent: parseMoney(offerPercent), offerCap: parseMoney(offerCap), today: todayIn(timezone) };
}

/** A customer's points: the sum of their entries. It can be below zero. */
export async function pointsOf(tx: Tx, shopId: string, customerId: string): Promise<number> {
  const { rows } = await tx.execute(
    sql`select coalesce(sum(points), 0)::int as n from points_entry where shop_id = ${shopId}::uuid and customer_id = ${customerId}::uuid`,
  );
  return rows[0]!.n as number;
}

type Dated = Pick<Customer, 'id' | 'birthday' | 'birthdaySetOn' | 'anniversary' | 'anniversarySetOn'>;

/**
 * A return about to be written: the quantities that come back to `billId` (by line number), and the bills whose offer
 * goods go straight out again as swaps.
 */
export type PendingReturn = { billId: string; back: Map<number, bigint>; kept: Set<string> };

/**
 * The offer due today to each of these customers, in one query. A bill holds its offer while goods sold with it are still
 * out: its own lines, or swap lines that carried them on, on bills not cancelled.
 */
export async function dueOffers(
  tx: Tx, s: Loyalty, shopId: string, customers: Dated[], pending?: PendingReturn,
): Promise<Map<string, Occasion>> {
  const due = new Map<string, Occasion>();
  if (!s.enabled || s.offerPercent === 0n || s.offerCap === 0n || customers.length === 0) return due;
  const ids = sql.join(customers.map((c) => sql`${c.id}::uuid`), sql`, `);
  const { rows } = await tx.execute(sql`
    select b.customer_id as id, b.offer_kind as kind, b.bill_date::text as given, b.id as bill, l.bill_id, l.line_no,
      (l.qty - coalesce((select sum(r.qty) from bill_return_line r
        where r.shop_id = l.shop_id and r.bill_id = l.bill_id and r.line_no = l.line_no), 0))::text as out
    from bill b
    join lateral (
      select shop_id, bill_id, line_no, qty from bill_line where shop_id = b.shop_id and bill_id = b.id and not swap
      union all
      select shop_id, bill_id, line_no, qty from bill_line where shop_id = b.shop_id and offer_bill_id = b.id
    ) l on true
    join bill n on n.shop_id = l.shop_id and n.id = l.bill_id and n.cancelled_at is null
    where b.shop_id = ${shopId}::uuid and b.customer_id in (${ids}) and b.offer_kind is not null and b.cancelled_at is null`);
  const held = rows.filter((r) => {
    const coming = pending && r.bill_id === pending.billId ? (pending.back.get(r.line_no as number) ?? 0n) : 0n;
    return pending?.kept.has(r.bill as string) || parseQty(r.out as string) > coming;
  });
  for (const c of customers) {
    const given = (kind: Occasion) =>
      held.reduce<string | null>((last, r) => (r.id === c.id && r.kind === kind && (last === null || (r.given as string) > last) ? (r.given as string) : last), null);
    const kind = offerDue({ ...c, birthdayGivenOn: given('birthday'), anniversaryGivenOn: given('anniversary') }, s.today);
    if (kind) due.set(c.id, kind);
  }
  return due;
}

export async function dueOffer(tx: Tx, s: Loyalty, shopId: string, c: Dated, pending?: PendingReturn): Promise<Occasion | null> {
  return (await dueOffers(tx, s, shopId, [c], pending)).get(c.id) ?? null;
}

type NewPoints = {
  shopId: string;
  customerId: string;
  branchId: string;
  billId: string;
  returnId?: string;
  type: 'earn' | 'use' | 'return' | 'cancel';
  points: number; // signed
  actor: { id: string; name: string };
};

/** Writes one entry; nothing where no points move. The caller holds the customer's lock. */
export async function addPoints(tx: Tx, { actor, ...e }: NewPoints): Promise<void> {
  if (e.points !== 0) await tx.insert(pointsEntry).values({ ...e, actor: actor.id, actorName: actor.name });
}
