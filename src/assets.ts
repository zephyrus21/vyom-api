// The asset register. `move` is the only function that changes an asset's state or writes a state step; the branch move
// writes the other kind of step. Both work under the asset's lock. The lock order is the request key, the branch (key
// share), the asset rows in id order, then a person or the number counter.
import { and, desc, eq, inArray, isNull, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import { shopToday } from './cashbook.ts';
import type { Tx } from './db/client.ts';
import { asset, assetCategory, assetCounter, assetJob, assetStep, branch, personStint } from './db/schema.ts';
import { lockPerson } from './people.ts';
import { assetNo, AWAY_LONG_DAYS, SERVICE_DUE_DAYS, STEPS, WARRANTY_SOON_DAYS, type AssetDue, type AssetState, type GoneWhy } from './shared/asset-rules.ts';
import { AppError } from './shared/errors.ts';
import { hasPermission } from './shared/permissions.ts';
import type { Actor } from './shared/staff-rules.ts';

export type Who = { shopId: string; actor: Actor };
export type Asset = typeof asset.$inferSelect;
type Step = typeof assetStep.$inferSelect;

const refuse = (message: string) => new AppError('VALIDATION', message);
const say = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });

/** The branches whose assets the user sees and works on: their own, closed and archived ones too. The Owner has all. */
export const reach = (actor: Actor) => [...actor.branchIds, ...actor.archivedBranchIds];

// What a bought asset cost is that of its purchase's line; after that purchase is cancelled, nothing. For queries over the table `asset`, not renamed.
export const priceOf = sql<string | null>`coalesce(asset.price, (select l.price from purchase_asset l
  join purchase p on p.shop_id = l.shop_id and p.id = l.purchase_id and p.state = 'live'
  where l.shop_id = asset.shop_id and l.purchase_id = asset.purchase_id and l.line_no = asset.line_no))::text`;

/** The one rule of each "due", for counts, lists and the report. What is gone is never due. */
export function dueWhere(due: AssetDue, today: string): SQL {
  const rule = {
    service: sql`${asset.nextService} <= ${today}::date + ${SERVICE_DUE_DAYS}::int`,
    warranty: sql`${asset.warrantyUntil} between ${today}::date and ${today}::date + ${WARRANTY_SOON_DAYS}::int`,
    away: sql`${asset.state} = 'repair' and ${asset.awaySince} < ${today}::date - ${AWAY_LONG_DAYS}::int`,
  }[due];
  return sql`(${asset.state} <> 'gone' and ${rule})`;
}

/** The counts of the tiles, the card and the attention lines, over these branches. */
export async function assetCounts(tx: Tx, shopId: string, branchIds: string[]) {
  const today = await shopToday(tx, shopId);
  const count = (where: SQL) => sql<number>`count(*) filter (where ${where})::int`;
  const [row] = await tx
    .select({
      shop: count(sql`${asset.state} = 'shop'`),
      person: count(sql`${asset.state} = 'person'`),
      repair: count(sql`${asset.state} = 'repair'`),
      serviceDue: count(dueWhere('service', today)),
      warrantyEnds: count(dueWhere('warranty', today)),
      awayLong: count(dueWhere('away', today)),
    })
    .from(asset)
    .where(and(eq(asset.shopId, shopId), inArray(asset.branchId, branchIds), ne(asset.state, 'gone')));
  return row!;
}

export const tagOf = (a: { no: number; name: string }) => `${assetNo(a.no)} ${a.name}`;

export const logAsset = (tx: Tx, who: Who, branchId: string, notes: string) =>
  logActivity(tx, { shopId: who.shopId, branchId, actor: who.actor.id, type: 'asset', notes });

/** The asset, locked. One of a branch the user doesn't have is NOT_FOUND, like another shop's. */
export async function lockAsset(tx: Tx, who: Who, id: string): Promise<Asset> {
  const [row] = await tx.select().from(asset).where(and(eq(asset.shopId, who.shopId), eq(asset.id, id))).for('update');
  if (!row || !reach(who.actor).includes(row.branchId)) throw new AppError('NOT_FOUND');
  return row;
}

export async function lastStep(tx: Tx, shopId: string, assetId: string): Promise<Step | undefined> {
  const [row] = await tx.select().from(assetStep).where(and(eq(assetStep.shopId, shopId), eq(assetStep.assetId, assetId))).orderBy(desc(assetStep.seq)).limit(1);
  return row;
}

// Not in the future, and not before the step before.
async function checkStepDay(tx: Tx, shopId: string, last: Step | undefined, day: string): Promise<void> {
  if (day > (await shopToday(tx, shopId))) throw refuse("The day can't be in the future.");
  if (last && day < last.onDay) throw refuse(`The day can't be before ${say(last.onDay)}, the day of the last step.`);
}

type NewStep = Omit<typeof assetStep.$inferInsert, 'shopId' | 'assetId' | 'seq' | 'actor' | 'actorName'>;

async function write(tx: Tx, who: Who, a: Asset, last: Step | undefined, step: NewStep, changes: Partial<Asset>): Promise<void> {
  await tx.insert(assetStep).values({ ...step, shopId: who.shopId, assetId: a.id, seq: (last?.seq ?? 0) + 1, actor: who.actor.id, actorName: who.actor.name });
  await tx.update(asset).set({ ...changes, version: a.version + 1 }).where(and(eq(asset.shopId, who.shopId), eq(asset.id, a.id)));
}

export type Move = { version: number; to: AssetState; onDay: string; personId?: string; condition?: Asset['condition']; note: string; why?: GoneWhy };

/**
 * Takes an asset to another state and writes the step. The caller has checked the right. Refused if the asset changed
 * since it was seen, if the table has no such step, if the day is in the future or before the last step, and if the
 * person doesn't work here on that day.
 */
export async function move(tx: Tx, who: Who, id: string, b: Move): Promise<void> {
  const a = await lockAsset(tx, who, id);
  if (a.version !== b.version) throw new AppError('ASSET_CHANGED');
  const from: AssetState = a.state;
  if (!STEPS[from].includes(b.to)) throw refuse("That isn't possible from where the asset is now.");
  const last = await lastStep(tx, who.shopId, id);
  await checkStepDay(tx, who.shopId, last, b.onDay);
  const why = b.to === 'gone' ? b.why : undefined;
  if (b.to === 'gone' && !why) throw refuse('Say why it is gone.');

  let to: { id: string; name: string } | null = null;
  if (b.to === 'person') {
    if (!b.personId) throw refuse('Choose who it goes to.');
    if (b.personId === a.personId) throw refuse('They have it already.');
    to = await lockPerson(tx, who.shopId, b.personId, who.actor);
    const [here] = await tx
      .select({ from: personStint.fromDay })
      .from(personStint)
      .where(and(eq(personStint.shopId, who.shopId), eq(personStint.personId, to.id), sql`${b.onDay}::date between ${personStint.fromDay} and coalesce(${personStint.toDay}, 'infinity')`));
    if (!here) throw refuse(`${to.name} doesn't work here on ${say(b.onDay)}.`);
  }

  const step: NewStep = { kind: 'state', onDay: b.onDay, fromState: from, toState: b.to, personId: to?.id ?? null, personName: to?.name ?? '', condition: b.condition ?? null, note: b.note, why: why ?? null };
  // However it leaves the repair, the repair's job is over: the two never contradict each other.
  if (from === 'repair') {
    await tx
      .update(assetJob)
      .set({ backOn: sql`greatest(${assetJob.sentOn}, ${b.onDay}::date)` })
      .where(and(eq(assetJob.shopId, who.shopId), eq(assetJob.assetId, id), eq(assetJob.kind, 'repair'), isNull(assetJob.backOn)));
  }
  await write(tx, who, a, last, step, {
    state: b.to,
    personId: to?.id ?? null,
    awaySince: b.to === 'repair' ? b.onDay : null,
    ...(b.condition && { condition: b.condition }),
  });

  const tag = tagOf(a);
  const words: Record<AssetState, string> = {
    person: from === 'person' ? `Passed ${tag} on to ${to?.name}.` : `Gave ${tag} to ${to?.name}.`,
    shop: from === 'person' ? `Took back ${tag} from ${last?.personName}.` : from === 'lost' ? `${tag} was found.` : `${tag} is back in the shop.`,
    repair: `Sent ${tag} for repair.`,
    broken: `Marked ${tag} as out of order.`,
    lost: `Marked ${tag} as lost.`,
    gone: `Marked ${tag} as gone (${why === 'given' ? 'given away' : why}).`,
  };
  await logAsset(tx, who, a.branchId, words[b.to]);
}

/** Moves an asset to another branch of the user's. Refused while someone has it. */
export async function moveBranch(tx: Tx, who: Who, id: string, b: { branchId: string; place: string; onDay: string; note: string }): Promise<void> {
  const to = await openBranch(tx, who, b.branchId);
  const a = await lockAsset(tx, who, id);
  if (a.state === 'person') throw refuse('Someone has it. Take it back before it moves to another branch.');
  if (a.state === 'gone') throw refuse("It is gone, so it can't move.");
  if (a.branchId === b.branchId) throw refuse('It is in that branch already.');
  const last = await lastStep(tx, who.shopId, id);
  await checkStepDay(tx, who.shopId, last, b.onDay);
  const step: NewStep = { kind: 'branch', onDay: b.onDay, fromState: a.state, toState: a.state, toBranchId: b.branchId, note: b.note };
  await write(tx, who, a, last, step, { branchId: b.branchId, place: b.place });
  await logAsset(tx, who, b.branchId, `Moved ${tagOf(a)} to ${to.name}.`);
}

/** A branch the user works in that is not archived, held until commit so that archiving can't miss what is added. */
export async function openBranch(tx: Tx, who: Who, id: string): Promise<{ name: string }> {
  const [row] = await tx.select({ name: branch.name }).from(branch).where(and(eq(branch.shopId, who.shopId), eq(branch.id, id), isNull(branch.archivedAt))).for('key share');
  if (!row || !who.actor.branchIds.includes(id)) throw new AppError('BRANCH_NOT_ALLOWED');
  return row;
}

/** What a person has, by number. `branches`: only those of these branches. `since`: the day it was given. */
export function heldBy(tx: Tx, shopId: string, personId: string, branches?: string[]) {
  return tx
    .select({
      no: asset.no,
      name: asset.name,
      condition: asset.condition,
      since: sql<string | null>`(select s.on_day::text from asset_step s where s.shop_id = asset.shop_id and s.asset_id = asset.id and s.to_state = 'person' and s.kind = 'state' order by s.seq desc limit 1)`,
    })
    .from(asset)
    .where(and(eq(asset.shopId, shopId), eq(asset.personId, personId), branches ? inArray(asset.branchId, branches) : undefined))
    .orderBy(asset.no);
}

export async function checkDetails(tx: Tx, shopId: string, b: { categoryId?: string | null; boughtOn?: string | null }): Promise<void> {
  if (b.categoryId) {
    const [c] = await tx.select({ id: assetCategory.id }).from(assetCategory).where(and(eq(assetCategory.shopId, shopId), eq(assetCategory.id, b.categoryId)));
    if (!c) throw refuse('Choose a category from the list.');
  }
  if (b.boughtOn && b.boughtOn > (await shopToday(tx, shopId))) throw refuse("The day it was bought can't be in the future.");
}

// Another asset the user can see with this serial number: a warning, not a refusal.
export async function serialUsedBy(tx: Tx, who: Who, serial: string, own: string[]): Promise<{ serialUsedBy?: { no: number; name?: string } }> {
  if (serial === '') return {};
  const [other] = await tx
    .select({ no: asset.no, name: asset.name })
    .from(asset)
    .where(and(eq(asset.shopId, who.shopId), inArray(asset.branchId, reach(who.actor)), notInArray(asset.id, own), sql`lower(btrim(${asset.serial})) = lower(btrim(${serial}))`))
    .orderBy(asset.no)
    .limit(1);
  if (!other) return {};
  return { serialUsedBy: hasPermission(who.actor, 'assets.view') ? other : { no: other.no } };
}

/** Writes new assets with the shop's next numbers. Call it late: every new asset of the shop waits for the counter. */
export async function addAssets(tx: Tx, shopId: string, rows: Omit<typeof asset.$inferInsert, 'shopId' | 'no'>[]): Promise<{ id: string; no: number }[]> {
  const [counter] = await tx
    .insert(assetCounter)
    .values({ shopId, last: rows.length })
    .onConflictDoUpdate({ target: assetCounter.shopId, set: { last: sql`${assetCounter.last} + ${rows.length}` } })
    .returning({ last: assetCounter.last });
  const first = counter!.last - rows.length + 1;
  const made = await tx
    .insert(asset)
    .values(rows.map((row, i) => ({ ...row, shopId, no: first + i })))
    .returning({ id: asset.id, no: asset.no });
  return made.sort((x, y) => x.no - y.no);
}
