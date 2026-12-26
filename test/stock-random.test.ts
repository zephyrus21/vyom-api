// Many changes at once, eight at a time. Whatever order they land in, for every variant and branch:
// movements (signed, in pieces) = batches - what was sold without stock.
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, withShop, type Tx } from '../src/db/client.ts';
import { AppError } from '../src/shared/errors.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { addStock, clearShortage, lockForStock, removeStock, returnSale, sellStock, writeMovements, writeOffBatch, type LockedVariant, type StockTarget } from '../src/stock.ts';
import { asSuperuser, resetDb, seedShop } from './helpers.ts';

const SEED = 20261224;
const ROUNDS = 40;

afterAll(closeDb);
beforeEach(resetDb);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function dateAfter(days: number): string {
  return new Date(Date.parse(`${todayIn('Asia/Kolkata')}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

type Item = { id: string; size: bigint | null; tracks: boolean };
type Sale = { item: Item; branch: string; inPieces: boolean; taken: { expiryDate: string | null; qty: bigint }[]; short: bigint };

describe('random selling and stock changes, eight at a time', () => {
  it(`keeps movements equal to batches minus shortage (seed ${SEED})`, async () => {
    const seeded = await seedShop('random-sales');
    const [{ id: second }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [seeded.shopId]);
    const branches = [seeded.branchId, second as string];
    const unitOf = async (name: string) => (await asSuperuser('select id from unit where shop_id = $1 and name = $2', [seeded.shopId, name]))[0]!.id;

    const kinds = [
      { unit: 'pcs', size: null, piece: null, tracks: false },
      { unit: 'pcs', size: null, piece: null, tracks: true },
      { unit: 'box', size: 100n, piece: 'pcs', tracks: false },
      { unit: 'box', size: 6n, piece: 'pcs', tracks: true },
      { unit: 'pack', size: 90n, piece: 'm', tracks: true },
      { unit: 'box', size: 10n, piece: 'pcs', tracks: true },
    ];
    const items: Item[] = [];
    for (const [i, k] of kinds.entries()) {
      const [{ id: productId }] = await asSuperuser(
        'insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry, pack_size, piece_unit_id) values ($1, $2, $3, 0, $4, $5, $6) returning id',
        [seeded.shopId, `Item ${i}`, await unitOf(k.unit), k.tracks, k.size === null ? null : String(k.size), k.piece === null ? null : await unitOf(k.piece)],
      );
      const [{ id }] = await asSuperuser('insert into variant (shop_id, product_id, price, sort_order) values ($1, $2, 10, 1) returning id', [seeded.shopId, productId]);
      items.push({ id: id as string, size: k.size === null ? null : k.size * 1000n, tracks: k.tracks });
    }
    // Expired stock, which no sale may take. The engine refuses past dates, so it goes in directly, with its movement.
    const expired = items.filter((i) => i.tracks);
    for (const item of expired) {
      for (const branch of branches) {
        await asSuperuser('insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty) values ($1, $2, $3, seed_delivery($1, $2, $3), $4, 1000)', [seeded.shopId, branch, item.id, dateAfter(-1)]);
        await asSuperuser("insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name) values ($1, $2, $3, 'in', 1000, 'Owner')", [seeded.shopId, branch, item.id]);
      }
    }

    const rng = mulberry32(SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const actor = { id: seeded.ownerId, name: 'Owner' };
    const sales: Sale[] = [];
    const ran: Record<string, number> = {};
    const count = (what: string) => (ran[what] = (ran[what] ?? 0) + 1);

    const run = <T>(branch: string, ids: string[], fn: (tx: Tx, t: StockTarget, m: Map<string, LockedVariant>) => Promise<T>) => {
      const t: StockTarget = { shopId: seeded.shopId, branchId: branch, actor };
      return withShop(t.shopId, async (tx) => fn(tx, t, await lockForStock(tx, t, ids)));
    };

    // One operation. Every random choice is made here, before anything runs.
    const operation = (): (() => Promise<unknown>) => {
      const branch = pick(branches);
      const item = pick(items);
      const inPieces = item.size !== null && rng() < 0.5;
      const qty = BigInt(inPieces ? int(1, 120) : int(1, 4)) * 1000n;
      const r = rng();
      if (r < 0.4) {
        // A bill of one or two lines; the two may name the same variant.
        const lines = [{ item, inPieces, qty }];
        if (rng() < 0.4) {
          const other = rng() < 0.3 ? item : pick(items);
          lines.push({ item: other, inPieces: other.size !== null && rng() < 0.5, qty: BigInt(int(1, 3)) * 1000n });
        }
        const allowShort = rng() < 0.8;
        return async () => {
          const sold = await run(branch, lines.map((l) => l.item.id), async (tx, t, m) => {
            const done: Sale[] = [];
            const movements = [];
            for (const l of lines) {
              const s = await sellStock(tx, t, m.get(l.item.id)!, { qty: l.qty, inPieces: l.inPieces, allowShort });
              movements.push(...s.movements);
              done.push({ item: l.item, branch, inPieces: l.inPieces, taken: s.taken, short: s.short });
            }
            await writeMovements(tx, movements, 'MN/N2627/0001');
            return done;
          });
          sales.push(...sold);
          count('sale');
          if (sold.some((s) => s.short > 0n)) count('short sale');
        };
      }
      if (r < 0.55 && sales.length > 0) {
        const [sale] = sales.splice(int(0, sales.length - 1), 1) as [Sale];
        return () =>
          run(sale.branch, [sale.item.id], async (tx, t, m) => {
            await writeMovements(tx, await returnSale(tx, t, m.get(sale.item.id)!, sale), 'MN/N2627/0001');
          }).then(() => count('return'));
      }
      if (r < 0.75) {
        const expiryDate = item.tracks && rng() < 0.7 ? dateAfter(int(0, 4)) : null;
        return () =>
          run(branch, [item.id], (tx, t, m) => addStock(tx, t, m.get(item.id)!, { qty, inPieces, expiryDate, type: 'in', source: '', notes: '' })).then((s) => {
            count('stock in');
            if (s.packs + s.loose > 0n) count('settled');
          });
      }
      if (r < 0.85) {
        return () => run(branch, [item.id], (tx, t, m) => removeStock(tx, t, m.get(item.id)!, { qty, inPieces, reason: 'Damaged', isLoss: true, notes: '' })).then(() => count('stock out'));
      }
      if (r < 0.92) {
        const which = int(0, 99);
        return () =>
          run(branch, [item.id], async (tx, t, m) => {
            const { rows } = await tx.execute(sql`select id, version from stock_batch where branch_id = ${branch} and variant_id = ${item.id} order by expiry_date, created_at`);
            const b = rows[which % (rows.length || 1)];
            if (!b) return;
            await writeOffBatch(tx, t, m.get(item.id)!, b.id as string, b.version as number);
            count('write-off');
          });
      }
      return () => run(branch, [item.id], (tx, t, m) => clearShortage(tx, t, m.get(item.id)!, '')).then(() => count('correct'));
    };

    const balances = () =>
      asSuperuser(`
        select v.id, b.id as branch,
          (select coalesce(sum(case when m.in_pieces then m.qty else m.qty * coalesce(p.pack_size, 1) end
                       * case when m.type in ('out', 'write_off', 'sale') then -1 else 1 end), 0)
             from stock_movement m where m.variant_id = v.id and m.branch_id = b.id)::numeric(20,3)::text as moved,
          ((select coalesce(sum(s.qty * coalesce(p.pack_size, 1) + s.loose_qty), 0) from stock_batch s where s.variant_id = v.id and s.branch_id = b.id)
           - (select coalesce(sum(k.short_qty * coalesce(p.pack_size, 1) + k.short_loose), 0) from stock k where k.variant_id = v.id and k.branch_id = b.id))::numeric(20,3)::text as held
        from variant v join product p on p.id = v.product_id cross join branch b
        order by 1, 2`);

    for (let round = 0; round < ROUNDS; round++) {
      const operations = Array.from({ length: 8 }, operation);
      const results = await Promise.allSettled(operations.map((op) => op()));
      for (const r of results) {
        if (r.status === 'fulfilled') continue;
        // The only refusals: not enough to take out, or to sell when selling without stock is off.
        expect(r.reason instanceof AppError ? r.reason.code : String(r.reason), `seed ${SEED}, round ${round}`).toBe('NOT_ENOUGH_STOCK');
        count('refused');
      }
      const rows = await balances();
      expect(rows).toHaveLength(items.length * branches.length);
      expect(rows.map((r) => r.moved), `seed ${SEED}, round ${round}`).toEqual(rows.map((r) => r.held));
    }

    // The run must have reached every case.
    for (const what of ['sale', 'short sale', 'return', 'stock in', 'settled', 'stock out', 'write-off', 'correct', 'refused']) {
      expect(ran[what] ?? 0, `seed ${SEED}: ${what} never ran`).toBeGreaterThan(0);
    }
  }, 30_000);
});
