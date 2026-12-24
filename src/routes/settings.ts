import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { withShop, type Tx } from '../db/client.ts';
import { shopSettings } from '../db/schema.ts';
import { formatQty, parseQty } from '../shared/decimal.ts';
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
};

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
    })
    .from(shopSettings)
    .where(eq(shopSettings.shopId, shopId))
    .limit(1);
  return { ...row, lowStockLevel: formatQty(parseQty(row.lowStockLevel)) };
}

export function settingsRoutes(app: App): void {
  app.get('/shop/settings', { config: { access: 'shop' }, schema: { response: { 200: settingsResponse } } }, async (req) => {
    const { shopId } = req.shop;
    return withShop(shopId, (tx) => settingsOf(tx, shopId));
  });

  app.patch(
    '/shop/settings',
    { config: { access: 'shop' }, schema: { body: settingsBody, response: { 200: settingsResponse } } },
    async (req) => {
      requirePermission(req, 'store.settings');
      const { shopId, user } = req.shop;
      return adminWrite(req, 'store.settings', async (tx) => {
        const current = await settingsOf(tx, shopId);
        const next: Settings = { ...current, ...req.body };
        const keys = (Object.keys(LABELS) as (keyof Settings)[]).filter((key) => current[key] !== next[key]);
        if (keys.length > 0) {
          await tx.update(shopSettings).set(next).where(eq(shopSettings.shopId, shopId));
          const names = keys.map((key) => LABELS[key]).join(', ');
          await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: `Changed the settings: ${names}.` });
        }
        return settingsOf(tx, shopId);
      });
    },
  );
}
