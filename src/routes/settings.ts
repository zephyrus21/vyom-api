import { and, asc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { uniqueViolation } from '../db/constraints.ts';
import { accountBalance } from '../cashbook.ts';
import { branch, moneyAccount, shopSettings } from '../db/schema.ts';
import { accountBody, accountPatchBody, bankAccountsResponse } from '../shared/cashbook-schemas.ts';
import { idResponse } from '../shared/schemas.ts';
import { formatMoney, formatQty, parseMoney, parseQty } from '../shared/decimal.ts';
import { AppError } from '../shared/errors.ts';
import { hasPermission, type PermissionKey } from '../shared/permissions.ts';
import type { Actor } from '../shared/staff-rules.ts';
import { settingsBody, settingsResponse } from '../shared/product-schemas.ts';

type Settings = z.infer<typeof settingsResponse>;

const LABELS: Record<keyof Settings, string> = {
  usesOptions: 'options',
  usesExpiry: 'expiry',
  usesPacks: 'packs',
  pricesIncludeGst: 'GST in prices',
  lowStockLevel: 'low stock level',
  expiringSoonDays: 'expiry warning',
  sellWithoutStock: 'selling without stock',
  showTiles: 'product tiles',
  roundBills: 'rounding',
  receiptFooter: 'receipt footer',
  returnMoney: 'money back for returns',
  returnExchange: 'exchanges',
  returnCredit: 'credit for returns',
  returnDays: 'return time limit',
  loyaltyEnabled: 'loyalty',
  earnPoints: 'points earned',
  earnPer: 'amount per point',
  pointsPerRupee: 'worth of points',
  minPoints: 'fewest points to use',
  offerPercent: 'offer percentage',
  offerCap: 'offer limit',
  staffSeeOwn: 'staff seeing their own pay',
};

// These need loyalty.settings. All but the switch itself are also shown only while loyalty is on, or to who may change them.
const LOYALTY_VALUES = ['earnPoints', 'earnPer', 'pointsPerRupee', 'minPoints', 'offerPercent', 'offerCap'] as const;
const LOYALTY_KEYS: string[] = ['loyaltyEnabled', ...LOYALTY_VALUES];
const MONEY_KEYS = ['earnPer', 'offerPercent', 'offerCap'] as const;

function shownTo(user: Actor, settings: Settings): Settings {
  if (settings.loyaltyEnabled || hasPermission(user, 'loyalty.settings')) return settings;
  const shown = { ...settings };
  for (const key of LOYALTY_VALUES) delete shown[key];
  return shown;
}

async function settingsOf(tx: Tx, shopId: string): Promise<Settings> {
  const [row] = await tx
    .select({
      usesOptions: shopSettings.usesOptions,
      usesExpiry: shopSettings.usesExpiry,
      usesPacks: shopSettings.usesPacks,
      pricesIncludeGst: shopSettings.pricesIncludeGst,
      lowStockLevel: shopSettings.lowStockLevel,
      expiringSoonDays: shopSettings.expiringSoonDays,
      sellWithoutStock: shopSettings.sellWithoutStock,
      showTiles: shopSettings.showTiles,
      roundBills: shopSettings.roundBills,
      receiptFooter: shopSettings.receiptFooter,
      returnMoney: shopSettings.returnMoney,
      returnExchange: shopSettings.returnExchange,
      returnCredit: shopSettings.returnCredit,
      returnDays: shopSettings.returnDays,
      loyaltyEnabled: shopSettings.loyaltyEnabled,
      earnPoints: shopSettings.earnPoints,
      earnPer: shopSettings.earnPer,
      pointsPerRupee: shopSettings.pointsPerRupee,
      minPoints: shopSettings.minPoints,
      offerPercent: shopSettings.offerPercent,
      offerCap: shopSettings.offerCap,
      staffSeeOwn: shopSettings.staffSeeOwn,
    })
    .from(shopSettings)
    .where(eq(shopSettings.shopId, shopId))
    .limit(1);
  const money = Object.fromEntries(MONEY_KEYS.map((key) => [key, formatMoney(parseMoney(row![key]!))]));
  return { ...row!, ...money, lowStockLevel: formatQty(parseQty(row!.lowStockLevel)) };
}

// Names are unique among the accounts in use.
const nameTaken = (error: unknown): unknown => (uniqueViolation(error) === 'money_account_shop_name_key' ? new AppError('LIST_NAME_TAKEN') : error);

// Put away only once no branch uses it and nothing is left in it. The message names no amount: this needs no cashbook.bank.
async function checkAccountDone(tx: Tx, shopId: string, id: string): Promise<void> {
  // A live branch first: an archived one has to be restored before its accounts can change.
  const [used] = await tx
    .select({ name: branch.name, archivedAt: branch.archivedAt })
    .from(branch)
    .where(and(eq(branch.shopId, shopId), or(eq(branch.upiAccountId, id), eq(branch.cardAccountId, id))))
    .orderBy(sql`${branch.archivedAt} is not null`, asc(branch.createdAt))
    .limit(1);
  if (used) {
    const [which, next] = used.archivedAt === null ? ['', 'Choose'] : ['archived ', 'Restore it, then choose'];
    throw new AppError('IN_USE', `The ${which}${used.name} branch still uses this account. ${next} another account for its UPI and card money first.`);
  }
  if ((await accountBalance(tx, shopId, id)) !== 0n) throw new AppError('IN_USE', 'This account still has money in it. Move the money out first.');
}

function bankAccountRoutes(app: App): void {
  app.get('/bank-accounts', { config: { access: 'shop' }, schema: { response: { 200: bankAccountsResponse } } }, async (req) => {
    requirePermission(req, 'store.settings');
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const rows = await tx.select().from(moneyAccount).where(eq(moneyAccount.shopId, shopId)).orderBy(asc(moneyAccount.createdAt), asc(moneyAccount.id));
      const all = await tx
        .select({ id: branch.id, name: branch.name, upiAccountId: branch.upiAccountId, cardAccountId: branch.cardAccountId, archivedAt: branch.archivedAt })
        .from(branch)
        .where(eq(branch.shopId, shopId))
        .orderBy(asc(branch.createdAt), asc(branch.id));
      const used = new Set(all.flatMap((b) => [b.upiAccountId, b.cardAccountId]));
      return {
        accounts: rows.map((a) => ({ id: a.id, name: a.name, archived: a.archivedAt !== null, inUse: used.has(a.id) })),
        branches: all.filter((b) => b.archivedAt === null && user.branchIds.includes(b.id)).map(({ archivedAt: _, ...b }) => b),
      };
    });
  });

  app.post('/bank-accounts', { config: { access: 'shop' }, schema: { body: accountBody, response: { 201: idResponse } } }, async (req, reply) => {
    const { shopId, user } = req.shop;
    const { name } = req.body;
    try {
      const id = await adminWrite(req, 'store.settings', async (tx) => {
        const [made] = await tx.insert(moneyAccount).values({ shopId, name }).returning({ id: moneyAccount.id });
        await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: `Added the bank account ${name}.` });
        return made!.id;
      });
      return reply.code(201).send({ id });
    } catch (error) {
      throw nameTaken(error);
    }
  });

  app.patch(
    '/bank-accounts/:id',
    { config: { access: 'shop' }, schema: { params: z.object({ id: z.string() }), body: accountPatchBody, response: { 200: idResponse } } },
    async (req) => {
      const { shopId, user } = req.shop;
      const b = req.body;
      const parsed = z.uuid().safeParse(req.params.id);
      try {
        return await adminWrite(req, 'store.settings', async (tx) => {
          const [current] = parsed.success
            ? await tx.select().from(moneyAccount).where(and(eq(moneyAccount.shopId, shopId), eq(moneyAccount.id, parsed.data)))
            : [];
          if (!current) throw new AppError('NOT_FOUND');
          const name = b.name ?? current.name;
          const archived = b.archived ?? current.archivedAt !== null;
          const notes: string[] = [];
          if (name !== current.name) notes.push(`Renamed the bank account ${current.name} to ${name}.`);
          if (archived !== (current.archivedAt !== null)) {
            if (archived) await checkAccountDone(tx, shopId, current.id);
            notes.push(`${archived ? 'Put away' : 'Brought back'} the bank account ${name}.`);
          }
          if (notes.length > 0) {
            const archivedAt = archived ? (current.archivedAt ?? new Date()) : null;
            await tx.update(moneyAccount).set({ name, archivedAt }).where(eq(moneyAccount.id, current.id));
            await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: notes.join(' ') });
          }
          return { id: current.id };
        });
      } catch (error) {
        throw nameTaken(error);
      }
    },
  );
}

export function settingsRoutes(app: App): void {
  bankAccountRoutes(app);
  app.get('/shop/settings', { config: { access: 'shop' }, schema: { response: { 200: settingsResponse } } }, async (req) => {
    const { shopId, user } = req.shop;
    return shownTo(user, await withShop(shopId, (tx) => settingsOf(tx, shopId)));
  });

  app.patch(
    '/shop/settings',
    { config: { access: 'shop' }, schema: { body: settingsBody, response: { 200: settingsResponse } } },
    async (req) => {
      // The loyalty keys need their own right, the others store.settings; a body with both needs both.
      const needs = [...new Set(Object.keys(req.body).map((key): PermissionKey => (LOYALTY_KEYS.includes(key) ? 'loyalty.settings' : 'store.settings')))];
      for (const right of needs) requirePermission(req, right);
      const { shopId, user } = req.shop;
      return adminWrite(req, needs[0]!, async (tx, actor) => {
        // Read again under the shop's lock, as adminWrite did for the first.
        if (!needs.every((right) => hasPermission(actor, right))) throw new AppError('FORBIDDEN');
        const current = await settingsOf(tx, shopId);
        const next: Settings = { ...current, ...req.body };
        const keys = (Object.keys(LABELS) as (keyof Settings)[]).filter((key) => current[key] !== next[key]);
        if (keys.length > 0) {
          await tx.update(shopSettings).set(next).where(eq(shopSettings.shopId, shopId));
          const names = keys.map((key) => LABELS[key]).join(', ');
          await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: `Changed the settings: ${names}.` });
        }
        return shownTo(actor, await settingsOf(tx, shopId));
      });
    },
  );
}
