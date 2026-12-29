// The cash book's arithmetic and its fixed lists. Money is in paise.

export const LINE_KINDS = [
  "bill", "cancel", "return", "payment", "reversal", "refund", "expense", "expense_undone", "supplier", "supplier_undone", "supplier_back", "supplier_back_undone",
  "staff_pay", "staff_pay_undone", "staff_advance", "staff_advance_undone", "staff_back", "staff_back_undone", "asset_sold", "asset_sold_undone",
  "owner_in", "loan_in", "other_in", "owner_out", "loan_out",
  "move", "undo", "start", "count", "bank_difference", "already_counted",
] as const;
export type LineKind = (typeof LINE_KINDS)[number];

/** How many days back an entry made by hand may be dated. */
export const DAYS_BACK = 30;

/**
 * A count of a drawer. `start` is what the last count found (null: this is the first), `moved` what the book recorded
 * since, or in all for the first. `line` is what brings the book to what was counted; 0 means no line is written.
 */
export function countResult(start: bigint | null, moved: bigint, counted: bigint): { expected: bigint | null; difference: bigint; line: bigint } {
  if (start === null) return { expected: null, difference: 0n, line: counted - moved };
  const expected = start + moved;
  return { expected, difference: counted - expected, line: counted - expected };
}

/** A drawer's balance: what was last counted and the open period's lines. */
export function balanceOfDrawer(lastCounted: bigint, openLines: bigint): bigint {
  return lastCounted + openLines;
}
