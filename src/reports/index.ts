// The frame of the reports: one definition each, from which screen, print and file are made. Reading only.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { formatSignedMoney, parseMoney } from '../shared/decimal.ts';
import { hasPermission, type PermissionKey } from '../shared/permissions.ts';
import type { Cell, Choice, Column, Group, Summary } from '../shared/report-schemas.ts';
import type { Actor } from '../shared/staff-rules.ts';

/** What a report is asked for. The rights and the branches have been checked. */
export type Ask = {
  shopId: string;
  access: Actor; // the person, to leave out columns and rows
  branchIds: string[]; // the one chosen, or all of the person's own
  from: string; // YYYY-MM-DD; month to date when not chosen
  to: string;
  month: string; // YYYY-MM
  gstin: string;
  use: 'all' | 'sale' | 'own';
  show: 'all' | 'goods' | 'assets';
  today: string; // the shop's
  timezone: string;
};

export type Table = {
  name: string;
  columns: Column[];
  // All rows. A long list comes from rowsOf, and then says how many in `count`.
  rows: Cell[][] | AsyncIterable<Cell[]>;
  count?: number;
  total?: Cell[];
  note?: string;
};

// `only`: said after the title when a kind of goods is left out.
export type Made = { summary: Summary[]; tables: Table[]; only?: string };

export type Report = {
  key: string;
  group: Group;
  title: string;
  needs: PermissionKey[];
  any?: PermissionKey[]; // besides `needs`, one of these
  choices: Choice[];
  // For choice "gstin": the GSTINs to choose from. With none, the report is not offered.
  gstins?: (tx: Tx, shopId: string, branchIds: string[]) => Promise<string[]>;
  make: (tx: Tx, a: Ask) => Promise<Made>;
};

/**
 * Which kinds of goods a report shows: those this person may see, less what was not asked for. `where` is a condition on
 * the product aliased `p`; `only` says which kind is left out.
 */
export function goodsShown(a: Ask, seesSale: boolean) {
  const sale = seesSale && a.use !== 'own';
  const own = a.use !== 'sale' && (hasPermission(a.access, 'consumables.view') || hasPermission(a.access, 'consumables.reports'));
  const where = sale && own ? sql`true` : sale ? sql`not p.own_use` : own ? sql`p.own_use` : sql`false`;
  const only = sale && own ? undefined : own || a.use === 'own' ? 'For own use only' : 'Goods for sale only';
  return { sale, own, where, only };
}

export const col = (key: string, label: string, kind: Column['kind'] = 'text'): Column => ({ key, label, kind });

/** Database money text, or nothing, as paise. */
export const paiseOf = (text: string | null | undefined): bigint =>
  !text ? 0n : text.startsWith('-') ? -parseMoney(text.slice(1)) : parseMoney(text);
export const money = formatSignedMoney;
export const addUp = <T>(items: T[], of: (item: T) => bigint): bigint => items.reduce((n, x) => n + of(x), 0n);

export const uuids = (ids: string[]): SQL => sql`${sql.param(ids)}::uuid[]`;
/** `moment` in the shop's time as a "time" cell. */
export const timeText = (a: Ask, moment: SQL): SQL => sql`to_char(${moment} at time zone ${a.timezone}, 'YYYY-MM-DD HH24:MI')`;

let cursors = 0;
/**
 * A long list, read 1,000 at a time through a cursor, which ends with the transaction. Waiting for each portion lets
 * other requests in. Read it inside the transaction that made it.
 */
export async function* rowsOf<T>(tx: Tx, query: SQL, cells: (row: T) => Cell[]): AsyncGenerator<Cell[]> {
  const name = sql.raw(`report_${++cursors}`);
  await tx.execute(sql`declare ${name} no scroll cursor for ${query}`);
  for (;;) {
    const { rows } = await tx.execute(sql`fetch 1000 from ${name}`);
    for (const row of rows) yield cells(row as T);
    if (rows.length < 1000) return;
  }
}
