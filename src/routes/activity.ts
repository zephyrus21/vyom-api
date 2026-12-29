// The activity log, for reading only. Who did what is written by logActivity, along with the change itself.
import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { App } from '../app.ts';
import { LOG_KINDS, type LogType } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { utc } from '../cashbook.ts';
import { withShop, type Tx } from '../db/client.ts';
import { activityLog, appUser, branch, customer, shop } from '../db/schema.ts';
import { activityQuery, activityResponse } from '../shared/activity-schemas.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission } from '../shared/permissions.ts';

const PAGE = 50;
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CUSTOMER = new RegExp(`customer (${ID})`, 'g');
const DELETED = new RegExp(`^Deleted customer ${ID}`);
const BARE = new RegExp(` \\(${ID}\\)| ?${ID}`, 'g');

// Entries, also old ones, name a customer by id. The page's ids are looked up in one go; no other id is shown.
async function worded(tx: Tx, shopId: string, texts: string[], named: boolean): Promise<string[]> {
  const ids = [...new Set(texts.flatMap((t) => [...t.matchAll(CUSTOMER)].map((m) => m[1]!)))];
  const found = ids.length === 0 ? [] : await tx
    .select({ id: customer.id, name: customer.name, archivedAt: customer.archivedAt })
    .from(customer)
    .where(and(eq(customer.shopId, shopId), inArray(customer.id, ids)));
  const byId = new Map(found.map((c) => [c.id, c]));
  const of = (id: string) => {
    const c = byId.get(id);
    if (!c || c.archivedAt !== null) return 'a deleted customer';
    return (named && c.name) || 'a customer';
  };
  // What is left of ids goes before the names come in, so a name is never touched.
  return texts.map((t) => t.replace(DELETED, 'Deleted a customer').split(CUSTOMER).map((part, i) => (i % 2 ? of(part) : part.replace(BARE, ''))).join(''));
}

async function activityPage(tx: Tx, shopId: string, q: z.infer<typeof activityQuery>, branches: string[], seesPay: boolean, seesOwn: boolean, seesAssets: boolean, named: boolean) {
  // What this person may see at all: their own branches and the whole shop's; pay only with salary.view, what is about
  // own use only with consumables.view; about an asset only with assets.view.
  const visible = and(
    eq(activityLog.shopId, shopId),
    or(isNull(activityLog.branchId), inArray(activityLog.branchId, branches)),
    seesPay ? undefined : ne(activityLog.type, 'pay'),
    seesOwn ? undefined : ne(activityLog.type, 'consumable'),
    seesAssets ? undefined : ne(activityLog.type, 'asset'),
  )!;
  const conds: (SQL | undefined)[] = [visible];
  if (q.person) conds.push(eq(activityLog.actor, q.person));
  if (q.branch) conds.push(eq(activityLog.branchId, q.branch));
  if (q.kind) conds.push(inArray(activityLog.type, (Object.keys(LOG_KINDS) as LogType[]).filter((t) => LOG_KINDS[t] === q.kind)));
  if (q.from || q.to) {
    const [s] = await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
    if (q.from) conds.push(sql`${activityLog.createdAt} >= (${q.from}::date::timestamp at time zone ${s!.timezone})`);
    if (q.to) conds.push(sql`${activityLog.createdAt} < ((${q.to}::date + 1)::timestamp at time zone ${s!.timezone})`);
  }
  if (q.before) {
    const [cursor] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(visible, eq(activityLog.id, q.before)));
    if (!cursor) throw new AppError('VALIDATION', 'That page is out of date. Reload the log.');
    conds.push(sql`(${activityLog.createdAt}, ${activityLog.id}) < (select created_at, id from activity_log where shop_id = ${shopId}::uuid and id = ${q.before}::uuid)`);
  }
  // One extra row shows a next page.
  const rows = await tx
    .select({ id: activityLog.id, at: utc(activityLog.createdAt).mapWith(String), who: appUser.name, branch: branch.name, type: activityLog.type, notes: activityLog.notes })
    .from(activityLog)
    .leftJoin(appUser, and(eq(appUser.shopId, activityLog.shopId), eq(appUser.id, activityLog.actor)))
    .leftJoin(branch, and(eq(branch.shopId, activityLog.shopId), eq(branch.id, activityLog.branchId)))
    .where(and(...conds))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
    .limit(PAGE + 1);
  const page = rows.slice(0, PAGE);
  const texts = await worded(tx, shopId, page.map((r) => r.notes ?? ''), named);
  const items = page.map((r, i) => ({ id: r.id, at: r.at, who: r.who, branch: r.branch, kind: LOG_KINDS[r.type as LogType] ?? 'settings', text: texts[i]! }));
  const next = rows.length > PAGE ? page[PAGE - 1]!.id : null;
  if (q.before) return { items, next };
  const people = await tx
    .select({ id: appUser.id, name: appUser.name })
    .from(appUser)
    .where(and(eq(appUser.shopId, shopId), inArray(appUser.id, tx.select({ id: activityLog.actor }).from(activityLog).where(visible))))
    .orderBy(asc(sql`lower(${appUser.name})`), asc(appUser.id));
  return { items, next, people };
}

export function activityRoutes(app: App): void {
  app.get('/activity', { config: { access: 'shop' }, schema: { querystring: activityQuery, response: { 200: activityResponse } } }, async (req) => {
    requirePermission(req, 'activity.view');
    const { shopId, user } = req.shop;
    const branches = [...user.branchIds, ...user.archivedBranchIds];
    if (req.query.branch && !branches.includes(req.query.branch)) throw new AppError('BRANCH_NOT_ALLOWED');
    return withShop(shopId, (tx) => activityPage(tx, shopId, req.query, branches, hasPermission(user, 'salary.view'), hasPermission(user, 'consumables.view'), hasPermission(user, 'assets.view'), hasPermission(user, 'customers.view')));
  });
}
