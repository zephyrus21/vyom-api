import type { Tx } from './db/client.ts';
import { activityLog, platformLog } from './db/schema.ts';
import type { ActivityKind } from './shared/activity-schemas.ts';

/** Every type of the activity log, and the kind it is filtered by. Entries of type pay need salary.view, of type consumable consumables.view, of type asset assets.view. */
export const LOG_KINDS = {
  product: 'stock',
  asset: 'assets', // needs assets.view
  consumable: 'consumables', // about a product for own use: needs consumables.view
  bill: 'bills',
  customer: 'customers',
  udhaar: 'customers',
  cashbook: 'money',
  expense: 'money',
  purchase: 'purchases',
  supplier: 'purchases',
  staff: 'staff',
  pay: 'staff',
  password: 'staff',
  shop: 'settings',
  branch: 'settings',
  list: 'settings',
} as const satisfies Record<string, ActivityKind>;
export type LogType = keyof typeof LOG_KINDS;

// Takes the caller's transaction so the audit row commits or rolls back with the change it records.
export async function logActivity(
  tx: Tx,
  e: { shopId: string; branchId?: string; actor: string; type: LogType; notes: string },
): Promise<void> {
  await tx.insert(activityLog).values(e);
}

export async function logPlatform(tx: Tx, e: { actor: string; shopId?: string; action: string }): Promise<void> {
  await tx.insert(platformLog).values(e);
}
