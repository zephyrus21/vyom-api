import { and, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { heldBy } from '../assets.ts';
import { monthOfPerson } from '../attendance.ts';
import { logActivity } from '../audit.ts';
import { enforceAccountLimit, type AccountLimit } from '../auth/account-limit.ts';
import { ROW_LOCK, hashPassword, passwordMatches, setPassword } from '../auth/credentials.ts';
import { shopToday } from '../cashbook.ts';
import { withShop, type Tx } from '../db/client.ts';
import { appUser, payslip, person, shop, shopSettings } from '../db/schema.ts';
import { branchesFor, requirePermission, type ShopSession } from '../auth/guard.ts';
import { payslipOf, slipMonth } from '../payslips.ts';
import { factsOf, figuresOf, type Person } from '../people.ts';
import { paidTo } from '../staff-payments.ts';
import { formatSignedMoney } from '../shared/decimal.ts';
import { cardPrefs, dashboardPrefs, dashboardPrefsBody, type CardPrefs } from '../shared/dashboard-schemas.ts';
import { myAssetsResponse } from '../shared/asset-schemas.ts';
import { AppError } from '../shared/errors.ts';
import { daysEarn, nextPeriod, rateOn, type Facts } from '../shared/pay.ts';
import { changePasswordBody, meResponse, type Me } from '../shared/schemas.ts';
import { myPayResponse, myPayslipResponse, payMonthQuery } from '../shared/staff-schemas.ts';
import { ALL_PERMISSIONS, type PermissionKey } from '../shared/permissions.ts';
import { productIdParam as idParam } from './products.ts';

export type MeUser = {
  id: string;
  userId: string;
  name: string;
  role: 'Owner' | 'Staff';
  permissions: PermissionKey[];
  mustChangePassword: boolean;
};

// The logo URL the browser uses through the proxy. /me and public branding both call it, so they cannot differ.
export const logoUrlFor = (slug: string, hasLogo: boolean, logoVersion: string | null): string | null =>
  hasLogo ? `/api/public/shops/${slug}/logo?v=${logoVersion}` : null;

// The shop part of Me. Login, GET /me and the shop routes all build it here.
export async function shopView(tx: Tx, shopId: string): Promise<Me['shop']> {
  return (await shopRead(tx, shopId, noPage)).view;
}

// The login's own page. Null: linked to nobody, and always for the Owner. Else whether the shop shows staff their own pay.
const noPage = sql<boolean | null>`null::boolean`;
const pageOf = (userId: string) => sql<boolean | null>`(
  select s.staff_see_own from person p join shop_settings s on s.shop_id = p.shop_id
  where p.shop_id = shop.id and p.app_user_id = ${userId}::uuid limit 1)`;

async function shopRead(tx: Tx, shopId: string, page: SQL<boolean | null>) {
  const [s] = await tx
    .select({
      page,
      slug: shop.slug,
      name: shop.name,
      tagline: shop.tagline,
      currency: shop.currency,
      timezone: shop.timezone,
      theme: shop.theme,
      logoVersion: shop.logoVersion,
      hasLogo: sql<boolean>`${shop.logo} is not null`,
    })
    .from(shop)
    .where(eq(shop.id, shopId))
    .limit(1);
  const view: Me['shop'] = {
    id: shopId,
    slug: s.slug,
    name: s.name,
    tagline: s.tagline ?? '',
    currency: s.currency,
    timezone: s.timezone,
    theme: s.theme as Me['shop']['theme'],
    logoUrl: logoUrlFor(s.slug, s.hasLogo, s.logoVersion),
  };
  return { view, page: s.page };
}

// Row security keeps to the shop, not the person: every read and write of the cards names the person too.
const ownRow = (shopId: string, userId: string) => and(eq(appUser.shopId, shopId), eq(appUser.id, userId));

// The one place that builds Me, so login and GET /me cannot disagree.
export async function loadMe(shopId: string, user: MeUser): Promise<Me> {
  return withShop(shopId, async (tx: Tx) => {
    const { view: shopInfo, page } = await shopRead(tx, shopId, user.role === 'Owner' ? noPage : pageOf(user.id));
    const branches = await branchesFor(tx, user);
    const [{ dashboard }] = (await tx.select({ dashboard: appUser.dashboard }).from(appUser).where(ownRow(shopId, user.id))) as [{ dashboard: CardPrefs | null }];
    return {
      user: {
        id: user.id,
        userId: user.userId,
        name: user.name,
        role: user.role,
        permissions: user.role === 'Owner' ? ALL_PERMISSIONS : user.permissions,
        mustChangePassword: user.mustChangePassword,
      },
      shop: shopInfo,
      branches: branches
        .filter((b) => b.archivedAt === null)
        .map(({ id, name, code, isOpen }) => ({ id, name, code, isOpen })),
      linked: page !== null,
      ownPay: page === true,
      dashboard: dashboard && cardPrefs(dashboard),
    };
  });
}

// The person behind the login, the only one these routes ever read. No right is needed, and no branch.
// `forPay`: attendance and pay, which the shop can hide from its staff. What one holds is shown either way.
async function ownPerson(tx: Tx, shopId: string, user: ShopSession['user'], forPay = true): Promise<Person> {
  if (user.role === 'Owner') throw new AppError('FORBIDDEN', 'The owner has no attendance or pay of their own here.');
  const [row] = await tx
    .select({ p: person, shown: shopSettings.staffSeeOwn })
    .from(person)
    .innerJoin(shopSettings, eq(shopSettings.shopId, person.shopId))
    .where(and(eq(person.shopId, shopId), eq(person.appUserId, user.id)));
  if (!row) throw new AppError('FORBIDDEN', "Your login isn't linked to a person on the staff.");
  if (forPay && !row.shown) throw new AppError('FORBIDDEN', "This shop doesn't show staff their own attendance and pay.");
  return row.p;
}

// What daily pay has earned on days no payslip covers: the periods the next payslips would have, until none is left.
function unconfirmed(f: Facts, covered: { kind: 'monthly' | 'daily'; from: string; to: string }[], today: string): bigint {
  let sum = 0n;
  for (let next = nextPeriod(f, covered, today); next; next = nextPeriod(f, covered, today)) {
    if (next.kind === 'monthly') covered.push({ kind: 'monthly', from: `${next.month}-01`, to: `${next.month}-31` });
    else {
      sum += daysEarn(f, next.from, next.lastTo).earned;
      covered.push({ kind: 'daily', from: next.from, to: next.lastTo });
    }
  }
  return sum;
}

// One month of one's own: marks, payslips and payments. What is still to pay and the advance are today's.
async function myPay(tx: Tx, shopId: string, user: ShopSession['user'], p: Person, month: string) {
  const { person: attended } = await monthOfPerson(tx, shopId, p, month);
  const [{ timezone }] = (await tx.select({ timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId))) as [{ timezone: string }];
  // Their own, so read as someone who may see pay. The answer's shape drops the notes, and advances let go are left out.
  // With salary.view both lists are there.
  const paid = (await paidTo(tx, shopId, { ...user, permissions: ['salary.view'] }, p.id, true)) as Pick<z.output<typeof myPayResponse>, 'payslips' | 'payments'>;
  const figures = (await figuresOf(tx, shopId, [p.id])).get(p.id)!;
  const today = await shopToday(tx, shopId);
  const facts = (await factsOf(tx, shopId, [p.id], '1900-01-01', '9999-12-31')).get(p.id)!;
  const daily = (rateOn(facts.rates, today) ?? facts.rates[0])?.kind === 'daily';
  const covered = paid.payslips
    .filter((s) => !s.undone && s.from !== null)
    .map((s) => ({ kind: s.kind as 'monthly' | 'daily', from: s.from!, to: s.to! }));
  const earnedSoFar = unconfirmed(facts, covered, today);
  return {
    marks: Object.fromEntries(attended.days.map((d) => [d.date, d.mark])),
    daysOff: attended.daysOff,
    stretches: facts.stretches,
    payslips: paid.payslips.filter((s) => slipMonth(timezone, s.to, new Date(s.madeAt)) === month),
    payments: paid.payments.filter((x) => x.paidOn.startsWith(month)),
    due: formatSignedMoney(figures.due),
    advance: formatSignedMoney(figures.advance),
    ...((daily || earnedSoFar > 0n) && { earnedSoFar: formatSignedMoney(earnedSoFar) }),
  };
}

// Allowed during a forced password change, so the person can see who they are and set a new password.
export function meRoutes(app: App, accountLimit: AccountLimit): void {
  app.get(
    '/me',
    { config: { access: 'shop', allowDuringPasswordChange: true }, schema: { response: { 200: meResponse } } },
    async (req) => loadMe(req.shop.shopId, req.shop.user),
  );

  app.put('/me/dashboard', { config: { access: 'shop' }, schema: { body: dashboardPrefsBody, response: { 200: dashboardPrefs } } }, async (req) => {
    requirePermission(req, 'dashboard.view');
    const { shopId, user } = req.shop;
    const prefs = cardPrefs(req.body);
    await withShop(shopId, (tx) => tx.update(appUser).set({ dashboard: prefs }).where(ownRow(shopId, user.id)));
    return prefs;
  });

  app.get('/me/pay', { config: { access: 'shop' }, schema: { querystring: payMonthQuery, response: { 200: myPayResponse } } }, async (req) => {
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => myPay(tx, shopId, user, await ownPerson(tx, shopId, user), req.query.month));
  });

  // What the person behind the login holds. No right is needed.
  app.get('/me/assets', { config: { access: 'shop' }, schema: { response: { 200: myAssetsResponse } } }, async (req) => {
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => ({ assets: await heldBy(tx, shopId, (await ownPerson(tx, shopId, user, false)).id) }));
  });

  app.get(
    '/me/payslips/:id',
    { config: { access: 'shop' }, schema: { params: z.object({ id: z.string() }), response: { 200: myPayslipResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      return withShop(shopId, async (tx) => {
        const p = await ownPerson(tx, shopId, user);
        const id = idParam(req.params.id);
        const [own] = await tx.select({ id: payslip.id }).from(payslip).where(and(eq(payslip.shopId, shopId), eq(payslip.personId, p.id), eq(payslip.id, id)));
        if (!own) throw new AppError('NOT_FOUND');
        // Also after they moved to a branch the login doesn't have.
        return payslipOf(tx, shopId, { ...user, branchIds: [p.branchId] }, id);
      });
    },
  );

  // Every attempt counts toward the login limit, so a session thief gets no more guesses than a login would.
  // The current password is checked before the write transaction, because hashing is slow. The write then
  // applies only to the hash that was checked, so two changes at once cannot both succeed.
  app.post(
    '/me/password',
    { config: { access: 'shop', allowDuringPasswordChange: true }, schema: { body: changePasswordBody } },
    async (req, reply) => {
      const { shopId, sessionToken, user } = req.shop;
      await enforceAccountLimit(accountLimit, req, `${shopId}:${user.userId}`);
      const verifiedHash = await passwordMatches(user.authUserId, req.body.current, shopId);
      if (verifiedHash === null) throw new AppError('WRONG_CURRENT_PASSWORD');
      // Hashed before the transaction, so the shop lock is not held while scrypt runs.
      const next = await hashPassword(req.body.next, shopId);

      await withShop(shopId, async (tx) => {
        // Locks the user's row before the login rows, the order credentials.ts requires.
        await tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, user.id)).for(ROW_LOCK);
        await setPassword(tx, user.authUserId, next, sessionToken, verifiedHash);
        await tx.update(appUser).set({ mustChangePassword: false }).where(eq(appUser.id, user.id));
        await logActivity(tx, { shopId, actor: user.id, type: 'password', notes: 'Changed their own password.' });
      });
      return reply.code(204).send();
    },
  );
}
