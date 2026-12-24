// What the cash book tests share: a drawer count (Task 3 brings the route) and reading the lines.
import { sql } from 'drizzle-orm';
import { drawerKey, lockDrawers, postLines } from '../src/cashbook.ts';
import { withShop } from '../src/db/client.ts';
import { paise } from '../src/customers.ts';
import { countResult } from '../src/shared/cashbook.ts';
import { formatSignedMoney } from '../src/shared/decimal.ts';
import { q, type Body } from './bill-kit.ts';

/** Counts a drawer as a count has to: alone on the drawer, the difference in the period it closes. */
export async function countDrawer(shopId: string, ownerId: string, branchId: string, counted: bigint) {
  return withShop(shopId, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${drawerKey(branchId)})`);
    const { counts } = (await lockDrawers(tx, shopId, [branchId])).get(branchId)!;
    const { rows } = await tx.execute(sql`
      select (select counted from cash_count where branch_id = ${branchId}::uuid and no = ${counts})::text as start,
        (select coalesce(sum(amount), 0) from cash_line where branch_id = ${branchId}::uuid and account_id is null and period = ${counts})::text as moved`);
    const start = rows[0]!.start === null ? null : paise(rows[0]!.start as string);
    const result = countResult(start, paise(rows[0]!.moved as string), counted);
    const expected = result.expected === null ? null : formatSignedMoney(result.expected);
    await tx.execute(sql`insert into cash_count (shop_id, branch_id, no, expected, counted, difference, opened_at, actor_name)
      values (${shopId}, ${branchId}, ${counts + 1}, ${expected}, ${formatSignedMoney(counted)}, ${formatSignedMoney(result.difference)}, now(), 'Counter')`);
    await postLines(tx, { shopId, actor: { id: ownerId, name: 'Counter' } }, [{
      branchId, accountId: null, amount: result.line, way: 'cash', kind: counts === 0 ? 'start' : 'count',
      onDate: new Date().toISOString().slice(0, 10), source: { countNo: counts + 1 },
    }]);
    return result;
  });
}

export const allLines = () =>
  q(`select id, branch_id, account_id, period, amount::text as amount, way, kind, on_date::text as on_date, bill_id, return_id, entry_id, covers
     from cash_line order by seq`) as Promise<Body[]>;
/** What the book says is in the drawer. */
export const inDrawer = async (branchId: string) =>
  (await q('select coalesce(sum(amount), 0)::numeric(12,2)::text as n from cash_line where branch_id = $1 and account_id is null', [branchId]))[0]!.n as string;
