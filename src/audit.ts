import type { Tx } from './db/client.ts';
import { activityLog, platformLog } from './db/schema.ts';

// Takes the caller's transaction so the audit row commits or rolls back with the change it records.
export async function logActivity(
  tx: Tx,
  e: { shopId: string; branchId?: string; actor: string; type: string; notes: string },
): Promise<void> {
  await tx.insert(activityLog).values(e);
}

export async function logPlatform(tx: Tx, e: { actor: string; shopId?: string; action: string }): Promise<void> {
  await tx.insert(platformLog).values(e);
}
