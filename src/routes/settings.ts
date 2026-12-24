import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { shopSettings } from '../db/schema.ts';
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
    })
    .from(shopSettings)
    .where(eq(shopSettings.shopId, shopId))
    .limit(1);
  const money = Object.fromEntries(MONEY_KEYS.map((key) => [key, formatMoney(parseMoney(row![key]!))]));
  return { ...row!, ...money, lowStockLevel: formatQty(parseQty(row!.lowStockLevel)) };
}

export function settingsRoutes(app: App): void {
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
