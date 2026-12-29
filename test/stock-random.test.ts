// Many changes at once, eight at a time. Whatever order they land in, for every variant and branch:
// movements (signed, in pieces) = batches - what was sold without stock, and
// every delivery's size less its uses = its batches.
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { countStock, putBack } from '../src/consumables.ts';
import { closeDb, withShop, type Tx } from '../src/db/client.ts';
import { writeUses } from '../src/deliveries.ts';
import { AppError } from '../src/shared/errors.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { addStock, clearShortage, lockForStock, readBatches, removeStock, returnSale, sellStock, useStock, writeMovements, writeOffBatch, type LockedVariant, type StockTarget } from '../src/stock.ts';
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
        // Counted as the product is, so that what is used from it can be put back.
        await asSuperuser(
          `update delivery d set size = 1000 * coalesce(p.pack_size, 1), pack_size = p.pack_size, unit_name = u.name, piece_name = w.name
           from variant v join product p on p.id = v.product_id join unit u on u.id = p.unit_id left join unit w on w.id = p.piece_unit_id
           where v.id = d.variant_id and d.variant_id = $1 and d.branch_id = $2`,
          [item.id, branch],
        );
      }
    }

    const rng = mulberry32(SEED);
    const int = (lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
    const pick = <T>(xs: T[]): T => xs[int(0, xs.length - 1)]!;
    const actor = { id: seeded.ownerId, name: 'Owner' };
    const sales: Sale[] = [];
    const used: { id: string; item: Item; branch: string }[] = [];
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
      if (r < 0.35) {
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
              await writeUses(tx, t, s.uses ?? []);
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
      if (r < 0.45 && sales.length > 0) {
        const [sale] = sales.splice(int(0, sales.length - 1), 1) as [Sale];
        return () =>
          run(sale.branch, [sale.item.id], async (tx, t, m) => {
            await writeMovements(tx, await returnSale(tx, t, m.get(sale.item.id)!, sale), 'MN/N2627/0001');
          }).then(() => count('return'));
      }
      if (r < 0.62) {
        const expiryDate = item.tracks && rng() < 0.7 ? dateAfter(int(0, 4)) : null;
        return () =>
          run(branch, [item.id], (tx, t, m) => addStock(tx, t, m.get(item.id)!, { qty, inPieces, expiryDate, type: 'in', source: '', notes: '' })).then((s) => {
            count('stock in');
            if (s.packs + s.loose > 0n) count('settled');
          });
      }
      if (r < 0.69) {
        return () => run(branch, [item.id], (tx, t, m) => removeStock(tx, t, m.get(item.id)!, { qty, inPieces, reason: 'Damaged', isLoss: true, notes: '' })).then(() => count('stock out'));
      }
      if (r < 0.75) {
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
      if (r < 0.8) return () => run(branch, [item.id], (tx, t, m) => clearShortage(tx, t, m.get(item.id)!, '')).then(() => count('correct'));
      if (r < 0.88) {
        return () =>
          run(branch, [item.id], (tx, t, m) => useStock(tx, t, m.get(item.id)!, { qty, inPieces, personId: null, reason: '', notes: '', byCount: false })).then((id) => {
            used.push({ id, item, branch });
            count('use');
          });
      }
      if (r < 0.93 && used.length > 0) {
        const use = used[int(0, used.length - 1)]!;
        return () =>
          run(use.branch, [use.item.id], async (tx, t, m) => {
            // One unit of whatever the use was in; VALIDATION once all of it is back.
            await putBack(tx, t, m.get(use.item.id)!, { useId: use.id, qty: 1000n, notes: '', byCount: false });
          }).then(
            () => count('put back'),
            (e) => {
              if (!(e instanceof AppError && e.message === 'All of this use has been put back.')) throw e;
            },
          );
      }
      // A count of up to 3 packs and some pieces more or less than there is; now and then typed far too high, and counted
      // again.
      const [more, loose] = [int(-3, 3), int(-12, 12)];
      const mistyped = rng() < 0.3;
      const later = rng() < 0.5;
      const counted = (more: number, loose: number) =>
        run(branch, [item.id], async (tx, t, m) => {
          const v = m.get(item.id)!;
          const batches = await readBatches(tx, t, v);
          const seen = { packs: batches.reduce((n, b) => n + b.packs, 0n), loose: batches.reduce((n, b) => n + b.loose, 0n) };
          const plus = (a: bigint, by: number) => (a + BigInt(by) * 1000n > 0n ? a + BigInt(by) * 1000n : 0n);
          const found = { packs: plus(seen.packs, more), loose: item.size === null ? 0n : plus(seen.loose, loose) };
          return countStock(tx, t, v, { seen, found });
        }).then((state) => count(`count ${state}`));
      return async () => {
        if (!mistyped) return void (await counted(more, loose));
        await counted(50, 0);
        // Half of them a day later, when what was found stays and the lower count is a use.
        if (later) {
          await asSuperuser("update stock_movement set created_at = created_at - interval '2 days' where variant_id = $1 and branch_id = $2 and type = 'count' and by_count", [item.id, branch]);
          await asSuperuser("update stock set counted_at = counted_at - interval '2 days' where variant_id = $1 and branch_id = $2", [item.id, branch]);
          count('counted lower a day later');
        }
        await counted(-50, loose);
      };
    };

    const balances = () =>
      asSuperuser(`
        select v.id, b.id as branch,
          (select coalesce(sum(case when m.in_pieces then m.qty else m.qty * coalesce(p.pack_size, 1) end
                       * case when m.type in ('out', 'write_off', 'sale', 'used') then -1 else 1 end), 0)
             from stock_movement m where m.variant_id = v.id and m.branch_id = b.id)::numeric(20,3)::text as moved,
          ((select coalesce(sum(s.qty * coalesce(p.pack_size, 1) + s.loose_qty), 0) from stock_batch s where s.variant_id = v.id and s.branch_id = b.id)
           - (select coalesce(sum(k.short_qty * coalesce(p.pack_size, 1) + k.short_loose), 0) from stock k where k.variant_id = v.id and k.branch_id = b.id))::numeric(20,3)::text as held
        from variant v join product p on p.id = v.product_id cross join branch b
        order by 1, 2`);

    // Deliveries whose size less their uses is not what their batches hold.
    const unmatched = () =>
      asSuperuser(`
        select d.id, d.kind from delivery d join variant v on v.id = d.variant_id join product p on p.id = v.product_id
        where d.size - coalesce((select sum(u.qty) from delivery_use u where u.delivery_id = d.id), 0)
          <> coalesce((select sum(b.qty * coalesce(p.pack_size, 1) + b.loose_qty) from stock_batch b where b.delivery_id = d.id), 0)`);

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
      expect(await unmatched(), `seed ${SEED}, round ${round}`).toEqual([]);
    }

    // The run must have reached every case.
    ran['found taken back'] = (await asSuperuser("select 1 from stock_movement where type = 'out' and by_count")).length;
    for (const what of ['sale', 'short sale', 'return', 'stock in', 'settled', 'stock out', 'write-off', 'correct', 'refused', 'use', 'put back', 'count saved', 'found taken back', 'counted lower a day later']) {
      expect(ran[what] ?? 0, `seed ${SEED}: ${what} never ran`).toBeGreaterThan(0);
    }
  }, 120_000);
});
