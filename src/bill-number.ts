import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from './db/client.ts';
import { billCounter, branch } from './db/schema.ts';
import { AppError } from './shared/errors.ts';
import { financialYear, financialYearStart } from './shared/stock-rules.ts';

export type NumberBranch = { shopId: string; branchId: string; code: string };
export type Series = 'gst' | 'normal' | 'receipt' | 'return_gst' | 'return' | 'expense' | 'purchase' | 'supplier_payment' | 'supplier_return' | 'payslip' | 'staff_payment';

const PREFIX: Record<Series, string> = { gst: '', normal: 'N', receipt: 'R', return_gst: 'C', return: 'NC', expense: 'E', purchase: 'P', supplier_payment: 'PP', supplier_return: 'PR', payslip: 'PS', staff_payment: 'SP' };

// The branch as nextNumber needs it. The key share is held until commit, so the code cannot change under a number:
// a change of code takes the row FOR UPDATE. Call it before any variant or customer is locked.
export async function numberBranch(tx: Tx, shopId: string, branchId: string): Promise<NumberBranch> {
  const [row] = await tx
    .select({ code: branch.code })
    .from(branch)
    .where(and(eq(branch.shopId, shopId), eq(branch.id, branchId)))
    .for('key share');
  if (!row) throw new AppError('NOT_FOUND');
  return { shopId, branchId, code: row.code };
}

// The next number of the branch's series in the financial year of `date` (the shop's date). One statement, and the last
// lock a transaction takes: every bill of the branch waits for it. A rolled-back transaction gives its number back.
export async function nextNumber(tx: Tx, b: NumberBranch, series: Series, date: string): Promise<string> {
  const year = Number(financialYearStart(date).slice(0, 4));
  const [row] = await tx
    .insert(billCounter)
    .values({ shopId: b.shopId, branchId: b.branchId, series, year, nextNo: 2 })
    .onConflictDoUpdate({
      target: [billCounter.shopId, billCounter.branchId, billCounter.series, billCounter.year],
      set: { nextNo: sql`${billCounter.nextNo} + 1` },
    })
    .returning({ next: billCounter.nextNo });
  return `${b.code}/${PREFIX[series]}${financialYear(date)}/${String(row!.next - 1).padStart(4, '0')}`;
}
