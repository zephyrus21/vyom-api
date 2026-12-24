import type { Tx } from './db/client.ts';
import { category, shopSettings, stockReason, unit } from './db/schema.ts';
import { STARTER_LISTS, STARTER_REASONS, type StarterKey } from './shared/starter-lists.ts';

// Writes a new shop's first lists and switches. Called inside the transaction that creates the shop, so a failure
// leaves nothing behind. The key is not stored: nothing reads it after this.
export async function seedStarter(tx: Tx, shopId: string, key: StarterKey): Promise<void> {
  const list = STARTER_LISTS[key];
  await tx.insert(shopSettings).values({
    shopId,
    usesOptions: list.usesOptions,
    usesExpiry: list.usesExpiry,
    usesPacks: list.usesPacks,
    pricesIncludeGst: true,
    lowStockLevel: '5',
    expiringSoonDays: list.expiringSoonDays,
  });
  if (list.categories.length > 0) {
    await tx.insert(category).values(list.categories.map((name, i) => ({ shopId, name, sortOrder: i + 1 })));
  }
  await tx.insert(unit).values(
    list.units.map((u, i) => ({ shopId, name: u.name, allowsDecimals: u.allowsDecimals, sortOrder: i + 1 })),
  );
  await tx.insert(stockReason).values(
    STARTER_REASONS.map((r, i) => ({ shopId, name: r.name, isLoss: r.isLoss, sortOrder: i + 1 })),
  );
}
