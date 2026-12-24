import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { once } from '../src/request-key.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { AppError } from '../src/shared/errors.ts';
import { asSuperuser, resetDb, seedShop, sleep } from './helpers.ts';

afterAll(async () => {
  await closeDb();
});

beforeEach(resetDb);

// Fails unless a query is waiting on a lock, so a passing wait test cannot be a request that was just slow.
async function waitForLockWait(count: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [row] = await asSuperuser(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if ((row.n as number) >= count) return;
    await sleep(25);
  }
  throw new Error(`fewer than ${count} requests waited on a lock`);
}

describe('once', () => {
  it('runs once for two calls at the same time and gives both the same answer', async () => {
    const { shopId } = await seedShop('once-same');
    const key = randomUUID();
    let runs = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const first = withShop(shopId, (tx) =>
      once(tx, shopId, key, 'stock-in|mgr', async () => {
        runs++;
        markStarted();
        await gate;
        return { batch: 'first' };
      }),
    );
    await started;
    const second = withShop(shopId, (tx) =>
      once(tx, shopId, key, 'stock-in|mgr', async () => {
        runs++;
        return { batch: 'second' };
      }),
    );
    await waitForLockWait(1);
    release();

    const answers = await Promise.all([first, second]);
    expect(answers).toEqual([{ batch: 'first' }, { batch: 'first' }]);
    expect(runs).toBe(1);
  });

  it('runs again after the first attempt failed', async () => {
    const { shopId } = await seedShop('once-retry');
    const key = randomUUID();
    const failed = withShop(shopId, (tx) =>
      once(tx, shopId, key, 'stock-in|mgr', async () => {
        throw new AppError('NOT_ENOUGH_STOCK');
      }),
    );
    await expect(failed).rejects.toBeInstanceOf(AppError);
    let runs = 0;
    const answer = await withShop(shopId, (tx) =>
      once(tx, shopId, key, 'stock-in|mgr', async () => {
        runs++;
        return { ok: true };
      }),
    );
    expect(answer).toEqual({ ok: true });
    expect(runs).toBe(1);
  });

  it('refuses a key used for a different action or person', async () => {
    const { shopId } = await seedShop('once-scope');
    const key = randomUUID();
    await withShop(shopId, (tx) => once(tx, shopId, key, 'stock-in|mgr', async () => 'done'));
    const other = withShop(shopId, (tx) => once(tx, shopId, key, 'stock-out|mgr', async () => 'again'));
    await expect(other).rejects.toMatchObject({ code: 'VALIDATION' });
    const otherPerson = withShop(shopId, (tx) => once(tx, shopId, key, 'stock-in|helper', async () => 'again'));
    await expect(otherPerson).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('stores a response that survives JSON: an undefined answer repeats as null', async () => {
    const { shopId } = await seedShop('once-json');
    const key = randomUUID();
    const first = await withShop(shopId, (tx) => once(tx, shopId, key, 'import|mgr', async () => undefined));
    const again = await withShop(shopId, (tx) => once(tx, shopId, key, 'import|mgr', async () => 'never'));
    expect(first).toBeNull();
    expect(again).toBeNull();
  });

  it('forgets keys older than 7 days when a new key is stored, for this shop only', async () => {
    const { shopId } = await seedShop('once-cleanup');
    const other = await seedShop('once-cleanup-other');
    const old = randomUUID();
    const recent = randomUUID();
    const otherOld = randomUUID();
    const insert = (shop: string, key: string, days: number) =>
      asSuperuser(
        "insert into request_key (shop_id, key, scope, response, created_at) values ($1, $2, 'x', '\"kept\"'::jsonb, now() - make_interval(days => $3))",
        [shop, key, days],
      );
    await insert(shopId, old, 8);
    await insert(shopId, recent, 6);
    await insert(other.shopId, otherOld, 8);

    const fresh = randomUUID();
    await withShop(shopId, (tx) => once(tx, shopId, fresh, 'x', async () => 'new'));

    const left = await asSuperuser('select shop_id, key from request_key');
    const keys = left.map((r) => `${r.shop_id}:${r.key}`).sort();
    expect(keys).toEqual([`${shopId}:${recent}`, `${other.shopId}:${otherOld}`, `${shopId}:${fresh}`].sort());
    expect(left.some((r) => r.key === old)).toBe(false);
  });

  it('answers a string as the same string on a repeat, however it looks', async () => {
    const { shopId } = await seedShop('once-strings');
    for (const answer of ['123', 'null', '{"a":1}']) {
      const key = randomUUID();
      let runs = 0;
      const first = await withShop(shopId, (tx) => once(tx, shopId, key, 'str', async () => (runs++, answer)));
      const again = await withShop(shopId, (tx) => once(tx, shopId, key, 'str', async () => (runs++, 'never')));
      expect(first, answer).toBe(answer);
      expect(again, answer).toBe(answer);
      expect(runs, answer).toBe(1);
    }
  });

  it('answers an object as an equal object on a repeat', async () => {
    const { shopId } = await seedShop('once-object');
    const key = randomUUID();
    const answer = { batch: { qty: '2.5', expiry: null }, ok: true };
    const first = await withShop(shopId, (tx) => once(tx, shopId, key, 'obj', async () => answer));
    const again = await withShop(shopId, (tx) => once(tx, shopId, key, 'obj', async () => ({ other: 1 })));
    expect(first).toEqual(answer);
    expect(again).toEqual(answer);
  });
});
