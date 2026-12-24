import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from './db/client.ts';
import { requestKey } from './db/schema.ts';
import { AppError } from './shared/errors.ts';

// Runs fn once per key in a shop. The key's insert waits for a running first attempt, so a repeat that arrives while
// the first runs gets the first's stored answer once it commits. A failed first attempt rolls its key back with it,
// so the repeat runs fn itself. Keys older than 7 days are forgotten when a new one is stored.
// ponytail: the cleanup runs on every new key; a scheduled job would move it off the request path if it ever shows up in timings.
export async function once<T>(tx: Tx, shopId: string, key: string, scope: string, fn: () => Promise<T>): Promise<T> {
  const fresh = await tx
    .insert(requestKey)
    .values({ shopId, key, scope, response: sql`'null'::jsonb` })
    .onConflictDoNothing()
    .returning({ key: requestKey.key });
  if (fresh.length === 0) {
    // The text, parsed once here: a jsonb column would be parsed by the driver and again by this code.
    const [stored] = await tx
      .select({ scope: requestKey.scope, response: sql<string>`${requestKey.response}::text` })
      .from(requestKey)
      .where(and(eq(requestKey.shopId, shopId), eq(requestKey.key, key)))
      .limit(1);
    if (!stored || stored.scope !== scope) throw new AppError('VALIDATION', 'That form was already sent for something else. Reload the page and try again.');
    return JSON.parse(stored.response) as T;
  }

  const json = JSON.stringify((await fn()) ?? null);
  await tx
    .update(requestKey)
    .set({ response: sql`${json}::jsonb` })
    .where(and(eq(requestKey.shopId, shopId), eq(requestKey.key, key)));
  await tx.execute(sql`
    delete from request_key where (shop_id, key) in (
      select shop_id, key from request_key
      where shop_id = ${shopId}::uuid and created_at < now() - interval '7 days'
      for update skip locked)`);
  return JSON.parse(json) as T;
}
