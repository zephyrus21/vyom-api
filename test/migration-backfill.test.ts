import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ASSET_CATEGORIES, EXPENSE_CATEGORIES, STARTER_LISTS, STARTER_REASONS } from '../src/shared/starter-lists.ts';
import { ALL_PERMISSIONS, ROLE_PRESETS, type PermissionKey } from '../src/shared/permissions.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, formatSignedMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import type { Body } from './bill-kit.ts';
import type { Client } from './helpers.ts';
import type { Tx } from '../src/db/client.ts';

// Each database is built with drizzle's own migrate(), as scripts/migrate.ts runs it. The name is always
// TEST_DB_PREFIX (see setup.ts), _mig_ and the worker id, and every database made here is dropped in afterAll.
const HOST = '127.0.0.1:54329';
const BASE = `${process.env.TEST_DB_PREFIX ?? 'vyom_test'}_mig_${process.env.VITEST_POOL_ID}`;
const DRIZZLE = fileURLToPath(new URL('../drizzle', import.meta.url));
const JOURNAL = JSON.parse(readFileSync(join(DRIZZLE, 'meta', '_journal.json'), 'utf8')) as {
  entries: { idx: number; tag: string }[];
};
const TAGS = JOURNAL.entries.map((e) => e.tag);
const BEFORE_BACKFILL = TAGS.slice(0, 3); // 0000 to 0002: the migrations that already exist in real databases.

const NEW_SHOP_TABLES = [
  'shop_settings', 'category', 'unit', 'stock_reason', 'product', 'variant', 'product_photo',
  'stock', 'stock_batch', 'stock_movement', 'request_key',
];

// The columns of 0025 and 0026 on rows that were there before them.
const since0025 = (table: string, row: Record<string, unknown>) => {
  if (table === 'product') return { own_use: false };
  if (table === 'stock') return { counted_at: null };
  if (table === 'expense') return { asset_id: null, asset_job_id: null };
  if (table === 'cash_line') return { asset_sale_id: null };
  if (table === 'stock_movement') return { gives_back: null, person_id: null, by_count: false };
  return table === 'stock_reason' ? { is_use: row.name === 'Used in the shop' && !row.is_loss } : {};
};

const ownerUrl = (db: string) => `postgres://vyom_owner:vyom_owner_dev@${HOST}/${db}`;
const superUrl = (db: string) => `postgres://postgres:postgres@${HOST}/${db}`;

let admin: pg.Client;
const made: string[] = [];
const scratch: string[] = [];

// A migrations folder holding the given tags, with a journal that lists exactly them, copied from the real journal.
// `sqlFor` may change a file's text, to make a later migration fail.
function folderWith(tags: string[], sqlFor: (tag: string) => string = (tag) => readFileSync(join(DRIZZLE, `${tag}.sql`), 'utf8')) {
  const dir = mkdtempSync(join(tmpdir(), 'vyom-mig-'));
  scratch.push(dir);
  mkdirSync(join(dir, 'meta'));
  const entries = JOURNAL.entries.filter((e) => tags.includes(e.tag));
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...JOURNAL, entries }, null, 2));
  for (const tag of tags) writeFileSync(join(dir, `${tag}.sql`), sqlFor(tag));
  return dir;
}

async function createDb(name: string) {
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.query(`create database ${name} owner vyom_owner`);
  made.push(name);
}

async function migrateDb(name: string, folder: string) {
  const pool = new pg.Pool({ connectionString: ownerUrl(name), max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: folder });
  } finally {
    await pool.end();
  }
}

// Shops that exist before the backfill. The superuser adds them: the owner role is bound by row-level security.
async function addShops(name: string) {
  const client = new pg.Client({ connectionString: superUrl(name) });
  await client.connect();
  try {
    await client.query(`insert into shop (name, slug, theme) values ('Alpha', 'alpha', '{}'), ('Beta', 'beta', '{}')`);
  } finally {
    await client.end();
  }
}

function query(name: string, text: string) {
  return (async () => {
    const client = new pg.Client({ connectionString: superUrl(name) });
    await client.connect();
    try {
      return (await client.query(text)).rows;
    } finally {
      await client.end();
    }
  })();
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: `postgres://postgres:postgres@${HOST}/postgres` });
  await admin.connect();
});

afterAll(async () => {
  for (const name of made) await admin.query(`drop database if exists ${name} with (force)`).catch(() => undefined);
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  await admin?.end().catch(() => undefined);
});

describe('migration backfill', () => {
  const DB = `${BASE}`;
  let shopsBeforeBackfill: number;

  beforeAll(async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BACKFILL));
    await addShops(DB);
    shopsBeforeBackfill = 2;
    await migrateDb(DB, DRIZZLE);
  });

  it('gives every existing shop settings, units and reasons', async () => {
    const shops = await query(DB, 'select count(*)::int as n from shop');
    const settings = await query(DB, 'select shop_id, count(*)::int as n from shop_settings group by shop_id');
    const units = await query(DB, 'select shop_id, count(*)::int as n from unit group by shop_id');
    const reasons = await query(DB, 'select shop_id, count(*)::int as n from stock_reason group by shop_id');

    expect(shops[0].n).toBe(shopsBeforeBackfill);
    for (const rows of [settings, units, reasons]) {
      expect(rows).toHaveLength(shopsBeforeBackfill);
    }
    expect(units.every((r) => r.n === STARTER_LISTS.any.units.length)).toBe(true);
    expect(reasons.every((r) => r.n === STARTER_REASONS.length)).toBe(true);
  });

  it('gives the existing shops the values of the Any shop list, the same as a new shop gets', async () => {
    const any = STARTER_LISTS.any;
    const settings = await query(
      DB,
      `select uses_options, uses_expiry, uses_packs, expiring_soon_days, prices_include_gst, low_stock_level::text as low
         from shop_settings`,
    );
    for (const row of settings) {
      expect({
        usesOptions: row.uses_options,
        usesExpiry: row.uses_expiry,
        usesPacks: row.uses_packs,
        expiringSoonDays: row.expiring_soon_days,
        pricesIncludeGst: row.prices_include_gst,
        lowStockLevel: row.low,
      }).toEqual({
        usesOptions: any.usesOptions,
        usesExpiry: any.usesExpiry,
        usesPacks: any.usesPacks,
        expiringSoonDays: any.expiringSoonDays,
        pricesIncludeGst: true,
        lowStockLevel: '5.000',
      });
    }

    const units = await query(DB, 'select shop_id, name, allows_decimals from unit order by shop_id, sort_order');
    const expectedUnits = any.units.map((u) => ({ name: u.name, allows_decimals: u.allowsDecimals }));
    for (const shopId of new Set(units.map((u) => u.shop_id))) {
      expect(units.filter((u) => u.shop_id === shopId).map(({ name, allows_decimals }) => ({ name, allows_decimals })))
        .toEqual(expectedUnits);
    }

    const reasons = await query(DB, 'select shop_id, name, is_loss from stock_reason order by shop_id, sort_order');
    const expectedReasons = STARTER_REASONS.map((r) => ({ name: r.name, is_loss: r.isLoss }));
    for (const shopId of new Set(reasons.map((r) => r.shop_id))) {
      expect(reasons.filter((r) => r.shop_id === shopId).map(({ name, is_loss }) => ({ name, is_loss })))
        .toEqual(expectedReasons);
    }

    const categories = await query(DB, 'select count(*)::int as n from category');
    expect(categories[0].n).toBe(any.categories.length);
  });

  it('gives every existing shop the starter asset categories', async () => {
    const rows = await query(DB, 'select shop_id, name from asset_category order by shop_id, sort_order');
    expect(rows.map((r) => r.name)).toEqual([...ASSET_CATEGORIES, ...ASSET_CATEGORIES]);
  });

  it('leaves row-level security forced on every shop-owned table', async () => {
    // platform_log has a nullable shop_id for the platform's own log, so it is not shop-owned and has no row-level security.
    const rows = await query(
      DB,
      `select c.relname, c.relrowsecurity, c.relforcerowsecurity
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and exists (select 1 from information_schema.columns col
                       where col.table_schema = 'public' and col.table_name = c.relname and col.column_name = 'shop_id' and col.is_nullable = 'NO')`,
    );
    const names = rows.map((r) => r.relname);
    expect(names).toEqual(expect.arrayContaining(NEW_SHOP_TABLES));
    for (const row of rows) {
      expect({ table: row.relname, enabled: row.relrowsecurity, forced: row.relforcerowsecurity })
        .toEqual({ table: row.relname, enabled: true, forced: true });
    }
  });
});

describe('a migration that fails part way', () => {
  const DB = `${BASE}_fail`;

  it('applies nothing from the batch and leaves row-level security forced on shop', async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BACKFILL));
    await addShops(DB);

    // The real 0003 and 0004, with an error appended to 0004 after the backfill has run.
    const broken = folderWith(TAGS.slice(3), (tag) => {
      const sql = readFileSync(join(DRIZZLE, `${tag}.sql`), 'utf8');
      return tag === TAGS[4] ? `${sql}\n--> statement-breakpoint\nSELECT 1 / 0;\n` : sql;
    });
    await expect(migrateDb(DB, broken)).rejects.toThrow(/SELECT 1 \/ 0/);

    const [{ table }] = await query(DB, "select to_regclass('public.shop_settings')::text as table");
    expect(table).toBeNull();
    const [shop] = await query(DB, "select relforcerowsecurity from pg_class where relname = 'shop'");
    expect(shop.relforcerowsecurity).toBe(true);
    const applied = await query(DB, 'select count(*)::int as n from drizzle.__drizzle_migrations');
    expect(applied[0].n).toBe(BEFORE_BACKFILL.length);
  });
});

// Part 2a on a database that already holds part 1 data.
const BEFORE_BILLING = TAGS.slice(0, 6); // 0000 to 0005
const BILLING_TABLES = ['customer', 'bill', 'bill_line', 'bill_payment', 'customer_entry', 'bill_counter'];
// The columns part 2a adds to old tables, with the value every existing row gets.
const ADDED: Record<string, Record<string, unknown>> = {
  shop_settings: { sell_without_stock: true, show_tiles: true, round_bills: true, receipt_footer: '', return_money: true, return_exchange: true, return_credit: true, return_days: null, loyalty_enabled: false, earn_points: 1, earn_per: 100, points_per_rupee: 10, min_points: 100, offer_percent: 10, offer_cap: 200, staff_see_own: true },
  branch: { gst_scheme: 'regular', upi_account_id: expect.any(String), card_account_id: expect.any(String) },
  product: { counts_stock: true, asks_price: false, returnable: true },
  stock: { short_qty: 0, short_loose: 0, counted_at: null },
  stock_movement: { bill_number: null, loss_each: null, loss_saved: false },
  variant: { cost_from: null },
  stock_batch: { delivery_id: expect.any(String) },
};
const OLD_TABLES = [...Object.keys(ADDED), 'shop', 'app_user'];
ADDED.app_user = { dashboard: null };

const part1Data = `
  insert into branch (shop_id, name, code, gstin, gst_state_code) select id, 'Main', 'MN', '27AAAAA0000A1Z5', '27' from shop;
  insert into shop_settings (shop_id, uses_options, uses_expiry, uses_packs, prices_include_gst, low_stock_level, expiring_soon_days)
    select id, false, true, false, false, 3, 9 from shop;
  insert into auth_user (name, email) select 'Cashier', slug || '@example.test' from shop;
  insert into app_user (shop_id, auth_user_id, user_id, name, role, perms)
    select s.id, u.id, 'cashier', 'Cashier', 'Staff', '{bill.create,customers.view,store.settings}'
    from shop s join auth_user u on u.email = s.slug || '@example.test';
  insert into unit (shop_id, name, allows_decimals, sort_order) select id, 'pcs', false, 1 from shop;
  insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select shop_id, 'Tea', id, 5, false from unit;
  insert into variant (shop_id, product_id, price, sort_order) select shop_id, id, 10, 1 from product;
  insert into stock (shop_id, branch_id, variant_id) select v.shop_id, b.id, v.id from variant v join branch b on b.shop_id = v.shop_id;
  insert into stock_batch (shop_id, branch_id, variant_id, qty) select shop_id, branch_id, variant_id, 4 from stock;
  insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name)
    select shop_id, branch_id, variant_id, 'opening', 4, 'Owner' from stock;
`;

async function rowsOf(db: string) {
  const out: Record<string, Record<string, unknown>[]> = {};
  for (const table of OLD_TABLES) {
    out[table] = (await query(db, `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`)).map((r) => r.row);
  }
  return out;
}

async function part1Database(name: string) {
  await createDb(name);
  await migrateDb(name, folderWith(BEFORE_BILLING));
  await addShops(name);
  await query(name, part1Data);
}

describe('customers and bills on a database with part 1 data', () => {
  const DB = `${BASE}_bills`;

  it('changes no old row apart from the new starting values, and forces row-level security on the new tables', async () => {
    await part1Database(DB);
    const before = await rowsOf(DB);
    for (const rows of Object.values(before)) expect(rows.length).toBeGreaterThan(0);

    await migrateDb(DB, DRIZZLE);

    const after = await rowsOf(DB);
    for (const table of OLD_TABLES) {
      const expected = before[table]!.map((row) => ({ ...row, ...ADDED[table], ...since0025(table, row) }));
      expect(after[table], table).toHaveLength(expected.length);
      expect(after[table], table).toEqual(expect.arrayContaining(expected));
    }
    const rls = await query(
      DB,
      `select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('${BILLING_TABLES.join("','")}')`,
    );
    expect(rls).toHaveLength(BILLING_TABLES.length);
    for (const row of rls) expect([row.relrowsecurity, row.relforcerowsecurity], row.relname).toEqual([true, true]);
  });
});

describe('a billing migration that fails part way', () => {
  const DB = `${BASE}_bills_fail`;

  it('leaves no new table and no new column', async () => {
    await part1Database(DB);
    const before = await rowsOf(DB);

    const broken = folderWith(TAGS, (tag) => {
      const sql = readFileSync(join(DRIZZLE, `${tag}.sql`), 'utf8');
      return tag === TAGS[7] ? `${sql}\n--> statement-breakpoint\nSELECT 1 / 0;\n` : sql;
    });
    await expect(migrateDb(DB, broken)).rejects.toThrow(/SELECT 1 \/ 0/);

    for (const table of BILLING_TABLES) {
      const [{ found }] = await query(DB, `select to_regclass('public.${table}')::text as found`);
      expect(found, table).toBeNull();
    }
    expect(await rowsOf(DB)).toEqual(before);
    const applied = await query(DB, 'select count(*)::int as n from drizzle.__drizzle_migrations');
    expect(applied[0].n).toBe(BEFORE_BILLING.length);
  });
});

// Part 2b on a database that already holds part 2a data.
const BEFORE_RETURNS = TAGS.slice(0, 9); // 0000 to 0008
const RETURN_TABLES = ['bill_return', 'bill_return_line'];
const PART_2A = [
  'shop_settings', 'product', 'bill', 'bill_line', 'bill_payment', 'customer', 'customer_entry', 'bill_counter', 'stock_movement', 'variant', 'stock_batch', 'stock',
];

// A bill that was rounded, one that was not, and one that was cancelled after rounding; the first is partly on udhaar.
const part2aData = `
  insert into customer (shop_id, phone, name) select id, '9876543210', 'Asha' from shop;
  insert into bill (shop_id, branch_id, number, invoice_type, bill_date, customer_id, seller, prices_include_gst, subtotal, discount,
      taxable, cgst, sgst, igst, round_off, total, short, actor_name)
    select b.shop_id, b.id, v.number, 'normal', '2026-12-24', c.id, '{}', true, 10, 0, 10, 0, 0, 0, v.round_off, 10 + v.round_off, 0, 'Owner'
    from branch b join customer c on c.shop_id = b.shop_id
    cross join (values ('MN/N2627/0001', 0.40), ('MN/N2627/0002', 0), ('MN/N2627/0003', -0.25)) as v(number, round_off);
  update bill set cancelled_at = now(), cancelled_by_name = 'Owner', cancelled_reason = 'Mistake', returned_method = 'cash', returned_amount = 9.75
    where number = 'MN/N2627/0003';
  insert into bill_line (shop_id, branch_id, bill_id, bill_at, line_no, variant_id, name, unit_name, in_pieces, qty, price, gst_rate,
      amount, line_discount, bill_discount, taxable, cgst, sgst, igst, total, counted, unit_id)
    select b.shop_id, b.branch_id, b.id, b.created_at, 1, v.id, 'Tea', 'pcs', false, 1, 10, 0, 10, 0, 0, 10, 0, 0, 0, 10, true, p.unit_id
    from bill b join variant v on v.shop_id = b.shop_id join product p on p.id = v.product_id;
  insert into bill_payment (shop_id, bill_id, method, amount) select shop_id, id, 'udhaar', 10 from bill where number = 'MN/N2627/0001';
  insert into customer_entry (shop_id, customer_id, branch_id, type, amount, bill_id, on_date, actor_name)
    select shop_id, customer_id, branch_id, 'bill', 10, id, bill_date, 'Owner' from bill where number = 'MN/N2627/0001';
  insert into bill_counter (shop_id, branch_id, series, year, next_no) select shop_id, id, 'normal', 2026, 4 from branch;
`;

describe('returns on a database with part 2a data', () => {
  const DB = `${BASE}_returns`;
  const all = async () => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const table of PART_2A) out[table] = (await query(DB, `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`)).map((r) => r.row);
    return out;
  };

  it('keeps every value, gives the new columns their starting values, and forces row-level security', async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BILLING));
    await addShops(DB);
    await query(DB, part1Data);
    await migrateDb(DB, folderWith(BEFORE_RETURNS));
    await query(DB, part2aData);
    const before = await all();
    for (const [table, rows] of Object.entries(before)) expect(rows.length, table).toBeGreaterThan(0);

    await migrateDb(DB, DRIZZLE);

    const added: Record<string, (row: Record<string, unknown>) => Record<string, unknown>> = {
      shop_settings: () => ({
        return_money: true, return_exchange: true, return_credit: true, return_days: null,
        loyalty_enabled: false, earn_points: 1, earn_per: 100, points_per_rupee: 10, min_points: 100, offer_percent: 10, offer_cap: 200, staff_see_own: true,
      }),
      customer: () => ({ birthday: null, birthday_set_on: null, anniversary: null, anniversary_set_on: null }),
      product: () => ({ returnable: true }),
      bill: (row) => ({
        rounded: row.round_off !== 0, exchange_return_id: null, offer_kind: null, offer_amount: 0, points_used: 0, points_value: 0,
        points_earned: 0, points_after: null, points_per_rupee: null, earn_points: null, earn_per: null, own_paid: null,
      }),
      bill_line: () => ({ swap: false, points_used: 0, points_earned: 0, offer_bill_id: null, cost_saved: true }),
      stock_movement: () => ({ loss_each: null, loss_saved: false }),
      variant: () => ({ cost_from: null }),
      stock_batch: () => ({ delivery_id: expect.any(String) }),
      customer_entry: () => ({ return_id: null }),
      app_user: () => ({ dashboard: null }),
    };
    const after = await all();
    for (const table of PART_2A) {
      const expected = before[table]!.map((row) => ({ ...row, ...added[table]?.(row), ...since0025(table, row) }));
      expect(after[table], table).toHaveLength(expected.length);
      expect(after[table], table).toEqual(expect.arrayContaining(expected));
    }
    expect(after.bill!.filter((r) => r.rounded)).toHaveLength(4); // two of each shop's three
    const rls = await query(
      DB,
      `select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('bill', '${RETURN_TABLES.join("','")}')`,
    );
    expect(rls).toHaveLength(3);
    for (const row of rls) expect([row.relrowsecurity, row.relforcerowsecurity], row.relname).toEqual([true, true]);
  });
});

// Bills written before there were returns, taken back through the routes once the database has been migrated.
describe('returning, exchanging and cancelling the bills of part 2a', () => {
  const DB = `${BASE}_old_bills`;
  const PRICE = '33.35';
  const percent = (value: bigint) => ({ kind: 'percent' as const, value });
  // Each: its lines (quantity, line discount), a bill discount, rounding, what is let go, and what of it goes on udhaar
  // and has been paid off since. The last one rounds to nothing off, so the migration reads it as not rounded.
  const BILLS = [
    { qty: ['3', '2'], line: percent(1000n), bill: percent(500n), round: true, short: '0', udhaar: '50', paid: '20' },
    { qty: ['3', '1'], line: percent(750n), bill: null, round: false, short: '0', udhaar: '0', paid: '0' },
    { qty: ['2', '2'], line: null, bill: percent(300n), round: true, short: '4', udhaar: '0', paid: '0' },
    { qty: ['4'], line: null, bill: null, round: false, short: '2.40', udhaar: '60', paid: '25' },
    { qty: ['2', '1'], line: percent(500n), bill: null, round: true, short: '0', udhaar: '0', paid: '0' }, // swapped evenly
    { qty: ['3'], line: null, bill: null, round: true, short: '1', udhaar: '40', paid: '10' }, // cancelled
    { qty: ['3'], line: null, bill: null, round: true, short: '0', udhaar: '0', paid: '0' },
  ];

  let app: import('../src/app.ts').App;
  let helpers: typeof import('./helpers.ts');
  let till: Client;
  let k: Parameters<typeof import('./exchange-kit.ts').exchangeForm>[0];
  let at: Record<string, string>;
  let variant: string;
  const made: { id: string; total: bigint; short: bigint }[] = [];
  const q = (text: string) => query(DB, text);

  beforeAll(async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BILLING));
    await addShops(DB);
    await query(DB, part1Data);
    await migrateDb(DB, folderWith(BEFORE_RETURNS));
    const [shop] = await q("select s.id, b.id as branch from shop s join branch b on b.shop_id = s.id where s.slug = 'alpha'");
    const [v] = await q(`select v.id, p.unit_id from variant v join product p on p.id = v.product_id where v.shop_id = '${shop!.id}'`);
    variant = v!.id;
    await q(`update branch set gstin = '', gst_state_code = '' where shop_id = '${shop!.id}'`);
    await q(`update shop set theme = '{"primary": "#7c4a1e", "background": "#ffffff"}' where id = '${shop!.id}'`);
    await q(`update variant set price = ${PRICE} where id = '${variant}'`);
    await q(`update product set gst_rate = 0 where shop_id = '${shop!.id}'`);
    const [customer] = await q(`insert into customer (shop_id, phone, name) values ('${shop!.id}', '9876543210', 'Asha') returning id`);
    const seller = JSON.stringify({ name: 'alpha', currency: 'INR', branchName: 'Main', branchCode: 'MN', address: '', phone: '', gstin: '', stateCode: '' });

    for (const [n, o] of BILLS.entries()) {
      const totals = billTotals(
        o.qty.map((qty) => ({ price: parseMoney(PRICE), qty: parseQty(qty), gstRate: 0n, discount: o.line })),
        { kind: 'normal', pricesIncludeGst: false, interstate: false, discount: o.bill, roundOff: o.round },
      );
      const short = parseMoney(o.short);
      const udhaar = parseMoney(o.udhaar);
      const m = formatMoney;
      const [bill] = await q(`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, customer_id, customer_name, customer_phone,
          seller, prices_include_gst, subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name)
        values ('${shop!.id}', '${shop!.branch}', 'MN/N2627/000${n + 1}', 'normal', current_date, '${customer!.id}', 'Asha', '9876543210',
          '${seller}', false, ${m(totals.subtotal)}, ${m(totals.discount)}, ${m(totals.taxable)}, 0, 0, 0, ${formatSignedMoney(totals.roundOff)},
          ${m(totals.total)}, ${o.short}, 'Owner') returning id`);
      for (const [i, out] of totals.lines.entries()) {
        const qty = o.qty[i]!;
        await q(`insert into bill_line (shop_id, branch_id, bill_id, bill_at, line_no, variant_id, name, unit_name, in_pieces, qty, price, gst_rate,
            discount_kind, discount_value, amount, line_discount, bill_discount, taxable, cgst, sgst, igst, total, counted, unit_id, taken)
          values ('${shop!.id}', '${shop!.branch}', '${bill!.id}', now(), ${i + 1}, '${variant}', 'Tea', 'pcs', false, ${qty}, ${PRICE}, 0,
            ${o.line ? "'percent'" : 'null'}, ${o.line ? m(o.line.value) : 'null'}, ${m(out.amount)}, ${m(out.lineDiscount)}, ${m(out.billDiscount)},
            ${m(out.taxable)}, 0, 0, 0, ${m(out.total)}, true, '${v!.unit_id}', '[{"expiryDate": null, "qty": "${qty}"}]')`);
      }
      const cash = totals.total - short - udhaar;
      for (const [method, amount] of [['cash', cash], ['udhaar', udhaar]] as const) {
        if (amount > 0n) await q(`insert into bill_payment (shop_id, bill_id, method, amount) values ('${shop!.id}', '${bill!.id}', '${method}', ${m(amount)})`);
      }
      const entry = (type: string, amount: string, billId: string, method: string) => q(`insert into customer_entry
          (shop_id, customer_id, branch_id, type, amount, bill_id, method, on_date, actor_name)
          values ('${shop!.id}', '${customer!.id}', '${shop!.branch}', '${type}', ${amount}, ${billId}, ${method}, current_date, 'Owner')`);
      if (udhaar > 0n) await entry('bill', m(udhaar), `'${bill!.id}'`, 'null');
      if (o.paid !== '0') await entry('payment', `-${o.paid}`, 'null', "'cash'");
      made.push({ id: bill!.id, total: totals.total, short });
    }
    await q(`insert into bill_counter (shop_id, branch_id, series, year, next_no) values ('${shop!.id}', '${shop!.branch}', 'normal', 2026, ${BILLS.length + 1})`);

    await migrateDb(DB, DRIZZLE);
    await q('update shop_settings set loyalty_enabled = true'); // on, and still an old bill has no points

    // The app, on this database: set before the first import, which reads the settings once.
    Object.assign(process.env, {
      DATABASE_URL: `postgres://vyom_app:vyom_app_dev@${HOST}/${DB}`,
      AUTH_DATABASE_URL: `postgres://vyom_auth:vyom_auth_dev@${HOST}/${DB}`,
      PLATFORM_DATABASE_URL: `postgres://vyom_platform:vyom_platform_dev@${HOST}/${DB}`,
      MIGRATION_DATABASE_URL: ownerUrl(DB),
    });
    helpers = await import('./helpers.ts');
    app = await (await import('../src/app.ts')).buildApp();
    const perms = ['bill.create', 'bill.history', 'bill.return', 'bill.cancel', 'bill.discount'] as const;
    await helpers.seedStaff(shop!.id, { userId: 'till', perms: [...perms], branchIds: [shop!.branch] });
    till = await helpers.loginAs(app, 'alpha', 'till');
    k = { shop: { shopId: shop!.id, branchId: shop!.branch }, owner: till, at: () => ({ 'x-branch-id': shop!.branch }) } as never;
    at = { 'x-branch-id': shop!.branch };
  });

  afterAll(async () => {
    await app?.close();
    await (await import('../src/db/client.ts')).closeDb();
  });

  const ok = (r: Awaited<ReturnType<Client['get']>>, status = 200): Body => {
    expect(r.statusCode, r.body).toBe(status);
    return JSON.parse(r.body) as Body;
  };
  const state = async (id: string) => ok(await till.get(`/bills/${id}/return`, at));
  // Takes `back` of the bill's lines, giving money back for whatever no udhaar covers.
  async function take(id: string, back: [number, string][]): Promise<Body> {
    const { exchangeForm } = await import('./exchange-kit.ts');
    const form = await exchangeForm(k, id, back, [{ item: { variant, price: PRICE } as never }], {}, till);
    const { value, lowered, returns } = form.seen as Body;
    const give = formatMoney(await moneyFor(id, back));
    return ok(await till.post(`/bills/${id}/returns`, {
      requestKey: form.requestKey, ...(form.back as Body), give: give === '0.00' ? null : 'money', method: 'cash',
      seen: { value, lowered, give, returns },
    }, at), 201);
  }
  async function moneyFor(id: string, back: [number, string][]): Promise<bigint> {
    const { returnFigures, settle } = await import('../src/shared/returns.ts');
    const s = await state(id);
    const m = parseMoney;
    const sold = {
      lines: s.lines.map((l: Body) => ({ qty: parseQty(l.sold), back: parseQty(l.back), out: Object.fromEntries(Object.entries(l.figures).map(([key, v]) => [key, m(v as string)])) })),
      total: m(s.total), short: m(s.short), rounded: s.rounded, goodsBack: m(s.goodsBack), valueBack: m(s.valueBack),
    };
    const { value } = returnFigures(sold as never, back.map(([no, qty]) => ({ index: no - 1, qty: parseQty(qty) })));
    const at_ = s.standing;
    return settle(value, { open: m(at_.open), accountPaid: m(at_.accountPaid), counterPaid: m(at_.counterPaid), otherOpen: m(at_.otherOpen) }, 0n).give;
  }
  const left = async (id: string): Promise<[number, string][]> =>
    (await state(id)).lines.filter((l: Body) => parseQty(l.left) > 0n).map((l: Body) => [l.lineNo, l.left]);
  // All that came back of a bill went somewhere it was paid from: nothing lost, and exactly what was paid.
  async function endsAtWhatWasPaid(bill: { id: string; total: bigint; short: bigint }) {
    const [row] = await q(`select sum(lowered + given + covered + exchanged + kept)::text as paid, sum(lost)::text as lost,
      sum(goods)::text as goods, sum(points_back)::int as back, sum(points_taken)::int as taken from bill_return where bill_id = '${bill.id}'`);
    expect([parseMoney(row!.paid), parseMoney(row!.lost), parseMoney(row!.goods), row!.back, row!.taken]).toEqual([bill.total - bill.short, 0n, bill.total, 0, 0]);
  }

  it('takes each back in parts, then the rest, or all at once, to exactly what was paid', async () => {
    for (const bill of made.slice(0, 4)) {
      await take(bill.id, [[1, '1']]);
      await take(bill.id, await left(bill.id));
      await endsAtWhatWasPaid(bill);
    }
    const last = made[6]!;
    await take(last.id, await left(last.id));
    await endsAtWhatWasPaid(last);
  });

  it('swaps one evenly, cancels another, and leaves no points anywhere', async () => {
    const { exchangeForm } = await import('./exchange-kit.ts');
    const swap = made[4]!;
    const back = await left(swap.id);
    const out = back.map(([no, qty]) => ({ item: { variant, price: PRICE } as never, qty, swapOf: no }));
    const form = await exchangeForm(k, swap.id, back, out, {}, till);
    const got = ok(await till.post(`/bills/${swap.id}/exchange`, form, at), 201);
    expect([got.bill.total, got.return.given, got.bill.lines.every((l: Body) => l.swap)]).toEqual([formatMoney(swap.total), '0.00', true]);
    // And what went out again comes back, to what had been paid at first.
    const again = { ...swap, id: got.bill.id as string };
    await take(again.id, await left(again.id));
    await endsAtWhatWasPaid(again);

    const gone = made[5]!;
    const seen = ok(await till.get(`/bills/${gone.id}/cancel`, at));
    ok(await till.post(`/bills/${gone.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'cash', seenGiveBack: seen.giveBack, seenMustKeep: seen.mustKeep }, at));

    expect(await q('select count(*)::int as n from points_entry')).toEqual([{ n: 0 }]);
    expect(await q('select count(*)::int as n from bill where points_used <> 0 or points_earned <> 0')).toEqual([{ n: 0 }]);
    // Paid back to the customer all that they paid and no more: their account is at nothing.
    expect(await q('select sum(amount)::float as n from customer_entry')).toEqual([{ n: 0 }]);
  });
});

// Part 3a on a database that already holds part 2b data.
const BEFORE_CASHBOOK = TAGS.slice(0, 16); // 0000 to 0015
const PART_2B = ['shop', 'branch', 'app_user', 'bill', 'bill_line', 'bill_payment', 'customer', 'customer_entry', 'bill_counter'];

describe('the cash book on a database with part 2b data', () => {
  const DB = `${BASE}_cashbook`;
  // The Cashier role as stage 1 and part 2a had it (and as part 2b has it, which is today's set with cashbook.view).
  const STAGE_1: PermissionKey[] = [
    'bill.create', 'bill.discount', 'bill.print', 'bill.cancel', 'bill.history', 'loyalty.redeem', 'customers.view', 'customers.edit',
    'cashbook.view', 'cashbook.close', 'expense.view', 'expense.create',
  ];
  const STAGE_2A: PermissionKey[] = [...STAGE_1, 'credit.receive'];
  const STAGE_2B: PermissionKey[] = [...STAGE_2A, 'bill.return'];
  const people: Record<string, PermissionKey[]> = {
    one: STAGE_1,
    two: [...STAGE_2A].reverse(),
    three: STAGE_2B,
    less: STAGE_2B.slice(1),
    more: [...STAGE_2B, 'stock.view'],
    manager: ROLE_PRESETS.Manager,
  };
  const rows = async (table: string) => (await query(DB, `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`)).map((r) => r.row);

  it('adds one Bank and the categories to each shop, takes cashbook.view from the old Cashier role only, and nothing else', async () => {
    expect(STAGE_2B).toHaveLength(ROLE_PRESETS.Cashier.length + 1);
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BILLING));
    await addShops(DB);
    await query(DB, part1Data);
    await migrateDb(DB, folderWith(BEFORE_CASHBOOK));
    await query(DB, part2aData);
    await query(DB, "insert into branch (shop_id, name, code) select id, 'Second', 'SE' from shop where slug = 'alpha'");
    await query(DB, "insert into branch (shop_id, name, code, archived_at) select id, 'Old', 'OL', now() from shop where slug = 'alpha'");
    for (const [userId, perms] of Object.entries(people)) {
      await query(DB, `insert into auth_user (name, email) values ('${userId}', '${userId}@example.test')`);
      await query(DB, `insert into app_user (shop_id, auth_user_id, user_id, name, role, perms)
        select s.id, u.id, '${userId}', '${userId}', 'Staff', '{${perms.join(',')}}' from shop s, auth_user u where s.slug = 'alpha' and u.email = '${userId}@example.test'`);
    }
    const before: Record<string, Record<string, unknown>[]> = {};
    for (const table of PART_2B) before[table] = await rows(table);

    await migrateDb(DB, DRIZZLE);

    const accounts = await query(DB, 'select id, shop_id, name, archived_at from money_account');
    expect(accounts.map((a) => [a.name, a.archived_at])).toEqual([['Bank', null], ['Bank', null]]);
    const bankOf = new Map(accounts.map((a) => [a.shop_id, a.id]));
    expect(bankOf.size).toBe(2);
    const branches = await rows('branch');
    expect(branches).toHaveLength(4);
    for (const b of branches) expect([b.upi_account_id, b.card_account_id]).toEqual([bankOf.get(b.shop_id), bankOf.get(b.shop_id)]);
    for (const shopId of bankOf.keys()) {
      const names = await query(DB, `select name from expense_category where shop_id = '${shopId}' order by sort_order`);
      expect(names.map((r) => r.name)).toEqual(EXPENSE_CATEGORIES);
    }
    expect(await query(DB, 'select (select count(*) from cash_line)::int + (select count(*) from cash_count)::int as n')).toEqual([{ n: 0 }]);

    for (const table of PART_2B) {
      const after = await rows(table);
      const expected = before[table]!.map((row) => {
        if (table === 'branch') return { ...row, upi_account_id: bankOf.get(row.shop_id), card_account_id: bankOf.get(row.shop_id) };
        if (table === 'bill_line') return { ...row, cost_saved: true };
        if (table === 'app_user') row = { ...row, dashboard: null };
        if (table === 'app_user' && ['one', 'two', 'three'].includes(row.user_id as string)) {
          return { ...row, perms: (row.perms as string[]).filter((p) => p !== 'cashbook.view') };
        }
        return row;
      });
      expect(after, table).toHaveLength(expected.length);
      expect(after, table).toEqual(expect.arrayContaining(expected));
    }
    const forced = await query(DB, `select relname from pg_class where relname in ('shop', 'branch', 'app_user', 'money_account', 'expense_category',
      'cash_line', 'cash_count', 'bank_check', 'expense', 'expense_payment', 'expense_photo') and relrowsecurity and relforcerowsecurity`);
    expect(forced).toHaveLength(11);
  });
});

// Part 3b on a database that already holds part 3a data: two shops, three branches (one archived), stock and shortages.
const BEFORE_DELIVERIES = TAGS.slice(0, 18); // 0000 to 0017
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A1, A2, B1] = [id(1), id(2), id(3)];
const [BISCUIT, SALT, SOAP, PEN, RICE] = [id(11), id(12), id(13), id(14), id(15)];

const part3aData = `
  insert into branch (id, shop_id, name, code, archived_at) select v.id::uuid, s.id, v.name, v.code, v.gone::timestamptz
    from (values ('${A1}', 'alpha', 'Main', 'MN', null), ('${A2}', 'alpha', 'Old', 'OL', '2026-01-01'), ('${B1}', 'beta', 'Main', 'MN', null)) v(id, slug, name, code, gone)
    join shop s on s.slug = v.slug;
  insert into unit (shop_id, name, allows_decimals, sort_order)
    select id, u.name, u.dec, u.n from shop, (values ('pcs', false, 1), ('box', false, 2), ('kg', true, 3)) u(name, dec, n);
  insert into product (id, shop_id, name, unit_id, pack_size, piece_unit_id, gst_rate, tracks_expiry)
    select v.id::uuid, s.id, v.name, u.id, v.pack::numeric, p.id, 5, v.expiry
    from (values ('${BISCUIT}', 'alpha', 'Biscuit', 'box', '10', true), ('${SALT}', 'alpha', 'Salt', 'pcs', null, false),
                 ('${SOAP}', 'alpha', 'Soap', 'pcs', null, false), ('${PEN}', 'alpha', 'Pen', 'box', '10', false),
                 ('${RICE}', 'beta', 'Rice', 'kg', null, false)) v(id, slug, name, unit, pack, expiry)
    join shop s on s.slug = v.slug
    join unit u on u.shop_id = s.id and u.name = v.unit
    left join unit p on p.shop_id = s.id and p.name = 'pcs' and v.pack is not null;
  -- A variant has its product's id, to keep the rows below short.
  insert into variant (id, shop_id, product_id, price, cost_price, sort_order)
    select p.id, p.shop_id, p.id, 20, v.cost::numeric, 1
    from (values ('${BISCUIT}', '100'), ('${SALT}', null), ('${SOAP}', '7'), ('${PEN}', null), ('${RICE}', '12.50')) v(id, cost)
    join product p on p.id = v.id::uuid;
  insert into stock (shop_id, branch_id, variant_id, short_qty, short_loose)
    select v.shop_id, v2.b::uuid, v.id, v2.q, v2.l
    from (values ('${A1}', '${BISCUIT}', 0, 0), ('${A2}', '${BISCUIT}', 0, 0), ('${A1}', '${SALT}', 0, 0), ('${A1}', '${SOAP}', 5, 0),
                 ('${A1}', '${PEN}', 2, 7), ('${B1}', '${RICE}', 1.5, 0)) v2(b, v, q, l)
    join variant v on v.id = v2.v::uuid;
  insert into stock_batch (shop_id, branch_id, variant_id, qty, loose_qty, expiry_date, version, created_at)
    select v.shop_id, x.b::uuid, v.id, x.q, x.l, x.e::date, x.ver, x.at::timestamptz
    from (values ('${A1}', '${BISCUIT}', 2, 3, '2027-01-01', 4, '2026-01-05 20:00+00'), ('${A1}', '${BISCUIT}', 1, 0, '2027-02-01', 1, '2026-02-01 10:00+00'),
                 ('${A2}', '${BISCUIT}', 1, 0, null, 1, '2026-03-01 10:00+00'), ('${A1}', '${SALT}', 4, 0, null, 2, '2026-04-01 10:00+00'),
                 ('${B1}', '${RICE}', 0.333, 0, null, 1, '2026-05-01 10:00+00')) x(b, v, q, l, e, ver, at)
    join variant v on v.id = x.v::uuid;
  insert into bill (shop_id, branch_id, number, invoice_type, bill_date, created_at, seller, prices_include_gst, subtotal, discount,
      taxable, cgst, sgst, igst, round_off, total, short, actor_name, cancelled_at)
    select b.shop_id, b.id, v.number, 'normal', '2026-12-24', v.at::timestamptz, '{}', true, 10, 0, 10, 0, 0, 0, 0, 10, 0, 'Owner', v.gone::timestamptz
    from branch b, (values ('OLD', '2026-06-01', null), ('MID', '2026-06-02', null), ('NEW', '2026-06-03', null),
                           ('HALF', '2026-06-04', null), ('PACKS', '2026-06-05', null), ('GONE', '2026-06-06', '2026-06-06')) v(number, at, gone)
    where b.id = '${A1}';
  insert into bill_line (shop_id, branch_id, bill_id, bill_at, line_no, variant_id, name, unit_name, in_pieces, qty, price, cost, gst_rate,
      amount, line_discount, bill_discount, taxable, cgst, sgst, igst, total, counted, unit_id, piece_unit_id, pack_size, short_qty)
    select b.shop_id, b.branch_id, b.id, b.created_at, 1, p.id, p.name, case when x.pieces then 'pcs' else u.name end, x.pieces, x.qty, 10, 7, 0,
      10, 0, 0, 10, 0, 0, 0, 10, true, p.unit_id, p.piece_unit_id, p.pack_size, x.short
    from (values ('OLD', '${SOAP}', false, 2, 2), ('MID', '${SOAP}', false, 6, 3), ('NEW', '${SOAP}', false, 4, 4),
                 ('HALF', '${PEN}', true, 8, 6), ('PACKS', '${PEN}', false, 2, 2), ('GONE', '${PEN}', true, 5, 5)) x(number, v, pieces, qty, short)
    join bill b on b.number = x.number join product p on p.id = x.v::uuid join unit u on u.id = p.unit_id;
  insert into bill_return (shop_id, branch_id, bill_id, number, kind, return_date, goods, round_off, value, taxable, cgst, sgst, igst,
      lowered, exchanged, given, kept, covered, lost, everything, actor_name)
    select shop_id, branch_id, id, 'R1', 'normal', '2026-12-24', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, false, 'Owner' from bill where number = 'HALF';
  insert into bill_return_line (shop_id, return_id, bill_id, line_no, qty, sellable, taxable, cgst, sgst, igst, total)
    select shop_id, id, bill_id, 1, 2, true, 0, 0, 0, 0, 0 from bill_return;
  insert into stock_movement (shop_id, branch_id, variant_id, type, qty, is_loss, loss_value, actor_name)
    select v.shop_id, '${A1}', v.id, x.type, 1, x.loss, x.value, 'Owner' from variant v,
      (values ('opening', false, null::numeric), ('write_off', true, 100::numeric)) x(type, loss, value) where v.id = '${BISCUIT}';
  insert into auth_user (name, email) values ('keeper', 'keeper@example.test');
  insert into app_user (shop_id, auth_user_id, user_id, name, role, perms)
    select s.id, u.id, 'keeper', 'keeper', 'Staff', '{stock.view,stock.in,stock.out,stock.expiry,items.create,items.edit}'
    from shop s, auth_user u where s.slug = 'alpha' and u.name = 'keeper';
`;

describe('deliveries on a database with part 3a data', () => {
  const DB = `${BASE}_deliveries`;
  const CHANGED = ['stock_batch', 'bill_line', 'stock_movement', 'variant', 'stock', 'bill', 'bill_return_line', 'app_user', 'shop', 'product', 'unit'];
  const rows = async (table: string) => (await query(DB, `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`)).map((r) => r.row);
  const before: Record<string, Record<string, unknown>[]> = {};

  beforeAll(async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BILLING));
    await addShops(DB);
    await migrateDb(DB, folderWith(BEFORE_DELIVERIES));
    await query(DB, part3aData);
    for (const table of CHANGED) before[table] = await rows(table);
    await migrateDb(DB, DRIZZLE);
  });

  it('makes one delivery per variant and branch that has stock, at the cost price or unknown, and changes no old row', async () => {
    const made = await query(DB, `select p.name, d.branch_id, d.kind, d.size::text, d.value::text, d.pack_size::text, d.unit_name, d.piece_name, d.came_on::text,
        d.purchase_id, d.line_no
      from delivery d join variant v on v.id = d.variant_id join product p on p.id = v.product_id order by p.name, d.branch_id`);
    const d = (name: string, branch_id: string, size: string, value: string | null, unit_name: string, came_on: string, pack: string | null = null) =>
      ({ name, branch_id, kind: 'before', size, value, pack_size: pack, unit_name, piece_name: pack && 'pcs', came_on, purchase_id: null, line_no: null });
    expect(made).toEqual([
      d('Biscuit', A1, '33.000', '330.00', 'box', '2026-01-06', '10.000'), // 20:00 UTC is the next day in the shop
      d('Biscuit', A2, '10.000', '100.00', 'box', '2026-03-01', '10.000'),
      d('Rice', B1, '0.333', '4.16', 'kg', '2026-05-01'),
      d('Salt', A1, '4.000', null, 'pcs', '2026-04-01'),
    ]);

    for (const table of CHANGED) {
      const expected = before[table]!.map((row) => ({
        ...row,
        ...(table === 'stock_batch' && { delivery_id: expect.any(String) }),
        ...(table === 'bill_line' && { cost_saved: true }),
        ...(table === 'stock_movement' && { loss_each: null, loss_saved: row.is_loss }),
        ...(table === 'variant' && { cost_from: null }),
        ...(table === 'app_user' && { dashboard: null }),
        ...since0025(table, row),
      }));
      const after = await rows(table);
      expect(after, table).toHaveLength(expected.length);
      expect(after, table).toEqual(expect.arrayContaining(expected));
    }
    expect(await query(DB, `select count(*)::int as n from stock_batch b join delivery d on d.id = b.delivery_id
      where d.shop_id = b.shop_id and d.branch_id = b.branch_id and d.variant_id = b.variant_id`)).toEqual([{ n: 5 }]);
  });

  it('matches open shortages to the newest bills that sold without stock, the rest without a bill, in order of age', async () => {
    const uses = await query(DB, `select p.name, b.number, u.line_no, u.qty::text, u.in_pieces, u.place, u.waited, u.delivery_id, u.expiry_date,
        u.movement_id, u.supplier_return_id
      from delivery_use u join variant v on v.id = u.variant_id join product p on p.id = v.product_id left join bill b on b.id = u.bill_id
      order by p.name, u.in_pieces, u.seq`);
    const u = (name: string, number: string | null, qty: string, in_pieces = false) => ({
      name, number, line_no: number && 1, qty, in_pieces, place: 'waiting', waited: false, delivery_id: null, expiry_date: null, movement_id: null, supplier_return_id: null,
    });
    expect(uses).toEqual([
      u('Pen', 'PACKS', '20.000'), // 2 packs of 10
      u('Pen', null, '3.000', true),
      u('Pen', 'HALF', '4.000', true), // 6 were sold without stock and 2 came back
      u('Rice', null, '1.500'),
      u('Soap', 'MID', '1.000'),
      u('Soap', 'NEW', '4.000'),
    ]);
    const open = await query(DB, `select s.variant_id, s.branch_id from stock s join product p on p.id = s.variant_id
      where s.short_qty * coalesce(p.pack_size, 1) + s.short_loose <>
        coalesce((select sum(u.qty) from delivery_use u where u.variant_id = s.variant_id and u.branch_id = s.branch_id and u.place = 'waiting'), 0)`);
    expect(open).toEqual([]);
  });

  it('forces row-level security again on every table it lifted it from, and on the new ones', async () => {
    const open = await query(DB, `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity)
        and exists (select 1 from information_schema.columns col where col.table_schema = 'public' and col.table_name = c.relname
                      and col.column_name = 'shop_id' and col.is_nullable = 'NO')`);
    expect(open).toEqual([]);
  });
});

// Stage 4 on a database that already holds stock, bills, money and a role with the old advance rights.
const BEFORE_STAFF = TAGS.slice(0, 21); // 0000 to 0020
const STAFF_TABLES = ['person', 'person_stint', 'pay_rate', 'attendance', 'payslip', 'payslip_line', 'pay_settled', 'staff_payment', 'staff_payment_part', 'person_entry'];

describe('staff on a database with data from before it', () => {
  const DB = `${BASE}_staff`;
  const all = async () => {
    const tables = await query(DB, "select tablename as t from pg_tables where schemaname = 'public' order by 1");
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const { t } of tables) out[t] = (await query(DB, `select to_jsonb(t) as row from ${t} t order by to_jsonb(t)::text`)).map((r) => r.row);
    return out;
  };

  it('keeps every row and figure, starts with staff seeing their own pay, and adds nobody', async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_BILLING));
    await addShops(DB);
    await migrateDb(DB, folderWith(BEFORE_DELIVERIES));
    await query(DB, part3aData);
    await migrateDb(DB, folderWith(BEFORE_STAFF));
    await query(DB, `insert into shop_settings (shop_id, uses_options, uses_expiry, uses_packs, prices_include_gst, low_stock_level, expiring_soon_days)
      select id, false, true, false, false, 3, 9 from shop`);
    await query(DB, "update app_user set perms = perms || '{advance.request,advance.delete,salary.view}'");
    await query(DB, `insert into cash_line (shop_id, branch_id, period, amount, way, kind, on_date, actor_name)
      select shop_id, id, 0, 125.50, 'cash', 'owner_in', '2026-12-25', 'Owner' from branch`);
    const before = await all();
    for (const table of ['shop_settings', 'app_user', 'bill', 'cash_line', 'delivery']) expect(before[table]!.length, table).toBeGreaterThan(0);

    await migrateDb(DB, DRIZZLE);

    const after = await all();
    // Of the tables new since then, only the asset categories start with rows: the starter list of 0026.
    const later = ['asset', 'asset_counter', 'asset_step', 'asset_file', 'purchase_asset', 'asset_job', 'asset_sale', 'ai_chat', 'ai_message', 'ai_usage'];
    expect(Object.keys(after).filter((t) => !(t in before)).sort()).toEqual([...STAFF_TABLES, ...later, 'asset_category'].sort());
    for (const table of [...STAFF_TABLES, ...later]) expect(after[table], table).toEqual([]);
    const added: Record<string, Record<string, unknown>> = { shop_settings: { staff_see_own: true }, cash_line: { staff_payment_id: null }, app_user: { dashboard: null } };
    for (const [table, rows] of Object.entries(before)) {
      expect(after[table], table).toHaveLength(rows.length);
      expect(after[table], table).toEqual(expect.arrayContaining(rows.map((row) => ({ ...row, ...added[table], ...since0025(table, row) }))));
    }
  });
});

// Stage 5a on a database that already holds expenses and a log.
const BEFORE_PROFIT = TAGS.slice(0, 24); // 0000 to 0023

// Every text stage 4 logs about pay, and every one about people, logins and attendance.
const PAY_NOTES = [
  'Added Asha to the staff, with pay.', 'Set the pay of Asha from 1 Dec 2026.', 'Removed the pay of Asha from 1 Dec 2026.',
  'Typed what was open before Vyom for Asha.', 'Corrected what was open before Vyom for Asha.',
  'Confirmed payslip MN/PS/1 of Asha for December 2026.', 'Undid payslip MN/PS/1 of Asha for corrections.',
  'Turned a difference into an advance on payslip MN/PS/1 of Asha for December 2026.', 'Let go a difference on payslip MN/PS/1 of Asha for December 2026.',
  'Undid turning a difference into an advance on payslip MN/PS/1 of Asha.', 'Undid letting a difference go on payslip MN/PS/1 of Asha.',
  'Recorded staff payment MN/SP/1 as paid in cash before the last count.', 'Undid a payment to Asha.', 'Undid an advance to Asha. Its cash was entered wrong.',
  'Undid money paid back by Asha.', 'Let go an advance of Asha.', 'Undid letting an advance of Asha go.',
];
const STAFF_NOTES = [
  'Added Asha to the staff.', 'Added Asha (asha): +View salaries & payroll.', 'Updated Asha: +Record payments.', 'Changed Asha: name, first day.',
  'Deleted Asha from the staff.', 'Deleted Asha (asha).', 'Archived Asha.', 'Restored Asha.', 'Marked Asha as left, last day 1 Dec 2026.',
  'Took back Asha, from 2 Dec 2026.', 'Cleared Asha on 1 Dec 2026. It was present.', 'Changed Asha on 1 Dec 2026 from present to off.',
];

describe('profit and reports on a database with data from before them', () => {
  const DB = `${BASE}_profit`;
  const rows = async (table: string) => (await query(DB, `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`)).map((r) => r.row);

  it('keeps every row, sorts out the pay entries, and marks expenses of GST branches', async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(BEFORE_PROFIT));
    await addShops(DB);
    // Alpha: one branch that charges GST and one that doesn't. Beta: composition.
    await query(DB, "insert into money_account (shop_id, name) select id, 'Bank' from shop");
    await query(DB, `insert into branch (shop_id, name, code, gstin, gst_state_code, gst_scheme, upi_account_id, card_account_id)
      select s.id, v.code, v.code, v.gstin, v.state, v.scheme, m.id, m.id from shop s join money_account m on m.shop_id = s.id join (values
        ('alpha', 'GS', '27AAAAA0000A1Z5', '27', 'regular'), ('alpha', 'NO', null, null, 'regular'), ('alpha', 'NS', '27AAAAA0000A1Z5', '', 'regular'),
        ('beta', 'CO', '27AAAAA0000A1Z5', '27', 'composition')) v(slug, code, gstin, state, scheme) on v.slug = s.slug`);
    await query(DB, "insert into expense_category (shop_id, name, sort_order) select id, 'Rent', 1 from shop");
    await query(DB, `insert into expense (shop_id, branch_id, number, category_id, cost_date, amount, gst, state, actor_name)
      select b.shop_id, b.id, b.code || '/E/1', c.id, '2026-12-01', 100, 5, 'waiting', 'Owner' from branch b join expense_category c on c.shop_id = b.shop_id`);
    await query(DB, `insert into auth_user (name, email) values ('u', 'u@example.test')`);
    await query(DB, `insert into app_user (shop_id, auth_user_id, user_id, name, role) select s.id, u.id, 'u', 'u', 'Owner' from shop s, auth_user u where s.slug = 'alpha'`);
    const texts = [...PAY_NOTES, ...STAFF_NOTES].map((n) => `('${n.replaceAll("'", "''")}')`).join(', ');
    await query(DB, `insert into activity_log (shop_id, type, notes) select s.id, 'staff', v.n from shop s, (values ${texts}) v(n) where s.slug = 'alpha'`);
    // The same words under another kind stay what they are.
    await query(DB, "insert into activity_log (shop_id, type, notes) select id, 'shop', 'Let go an advance of Asha.' from shop where slug = 'beta'");
    const tables = ['shop', 'branch', 'app_user', 'expense', 'expense_category', 'activity_log'];
    const before: Record<string, Record<string, unknown>[]> = {};
    for (const table of tables) before[table] = await rows(table);

    await migrateDb(DB, DRIZZLE);

    const branchCode = new Map(before.branch!.map((b) => [b.id, b.code]));
    for (const table of tables) {
      const after = await rows(table);
      const expected = before[table]!.map((row) => {
        if (table === 'app_user') return { ...row, dashboard: null };
        if (table === 'expense') return { ...row, months: null, gst_claimed: branchCode.get(row.branch_id) === 'GS', ...since0025(table, row) };
        if (table === 'activity_log' && row.type === 'staff' && PAY_NOTES.includes(row.notes as string)) return { ...row, type: 'pay' };
        return row;
      });
      expect(after, table).toHaveLength(expected.length);
      expect(after, table).toEqual(expect.arrayContaining(expected));
    }
    const forced = await query(DB, "select relname from pg_class where relname in ('shop', 'branch', 'app_user', 'expense', 'activity_log') and relrowsecurity and relforcerowsecurity");
    expect(forced).toHaveLength(5);
  });
});

describe('for own use on a database with data from before it', () => {
  const DB = `${BASE}_own`;
  const rows = async (table: string) => (await query(DB, `select to_jsonb(t) as row from ${table} t order by to_jsonb(t)::text`)).map((r) => r.row);
  // As the app reads them: the shop role, under row-level security.
  async function earned(shopId: string, branchId: string) {
    // Imported here: an earlier part of this file sets the database settings before the first import of the app.
    const { reallyEarned } = await import('../src/profit.ts');
    const pool = new pg.Pool({ connectionString: `postgres://vyom_app:vyom_app_dev@${HOST}/${DB}`, max: 1 });
    try {
      return await drizzle(pool).transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.shop_id', ${shopId}, true)`);
        return [...(await reallyEarned(tx as unknown as Tx, shopId, [branchId], { from: '2026-01', to: '2026-12' }))];
      });
    } finally {
      await pool.end();
    }
  }

  // Every month of 2026 as the code before this update worked it out from the rows below, in paise: Rent 100.00 paid for
  // September, losses of 40.00 in October and 15.00 in November. The plain "Used in the shop" movement of November has no
  // loss and no cost, so it is in no figure. Both shops have the same rows. Since the update: `used` and the assets bought and sold, nothing for old rows.
  async function asBefore(shopId: string) {
    const [rent] = await query(DB, `select id from expense_category where shop_id = '${shopId}' and name = 'Rent'`);
    const thisMonth = todayIn('Asia/Kolkata').slice(0, 7);
    const filled: Record<string, { stock?: bigint; rent?: bigint }> = { '09': { rent: 10000n }, '10': { stock: 4000n }, '11': { stock: 1500n } };
    return Array.from({ length: 12 }, (_, i) => {
      const mm = String(i + 1).padStart(2, '0');
      const { stock = 0n, rent: paid = 0n } = filled[mm] ?? {};
      return {
        goods: { sales: 0n, knownSales: 0n, cost: 0n, unknownSales: 0n, notFinal: 0n, qty: '0' },
        losses: { stock, letGo: 0n, cash: 0n, suppliers: 0n, advances: 0n },
        used: 0n,
        expenses: paid ? [{ categoryId: rent!.id as string, name: 'Rent', amount: paid }] : [],
        charges: 0n, staff: 0n, otherIncome: 0n,
        earned: -(stock + paid),
        notCounted: 0n,
        assetsBought: 0n,
        assetsSold: 0n,
        open: { monthOver: `2026-${mm}` < thisMonth, unpaidPeople: 0, waitingExpenses: 0, lossesWithoutCost: 0, usedWithoutCost: 0 },
      };
    });
  }

  it('keeps every row and every month, and makes "Used in the shop" a use', async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(TAGS.slice(0, 25))); // 0000 to 0024
    await addShops(DB);
    await query(DB, "insert into shop_settings (shop_id, uses_options, uses_expiry, uses_packs, prices_include_gst, low_stock_level, expiring_soon_days) select id, false, false, false, true, 5, 7 from shop");
    await query(DB, "insert into money_account (shop_id, name) select id, 'Bank' from shop");
    await query(DB, `insert into branch (shop_id, name, code, upi_account_id, card_account_id) select s.id, 'Main', 'MN', m.id, m.id from shop s join money_account m on m.shop_id = s.id`);
    // Alpha has the starter name, untouched but for spaces and case. Beta renamed one and marked another as a loss.
    await query(DB, `insert into stock_reason (shop_id, name, is_loss, sort_order) select s.id, v.name, v.loss, v.n from shop s join (values
      ('alpha', ' used In the Shop ', false, 1), ('alpha', 'Damaged', true, 2), ('beta', 'Used in the kitchen', false, 1), ('beta', 'Used in the shop', true, 2)) v(slug, name, loss, n) on v.slug = s.slug`);
    await query(DB, "insert into unit (shop_id, name, allows_decimals, sort_order) select id, 'pcs', false, 1 from shop");
    await query(DB, `insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) select u.shop_id, 'Soap', u.id, 0, false from unit u`);
    await query(DB, 'insert into variant (shop_id, product_id, price, sort_order) select shop_id, id, 10, 1 from product');
    await query(DB, `insert into stock_movement (shop_id, branch_id, variant_id, type, qty, reason, is_loss, loss_saved, loss_value, actor_name, created_at)
      select v.shop_id, b.id, v.id, 'out', 1, m.reason, m.loss, m.loss, m.value, 'Owner', m.at::timestamptz from variant v join branch b on b.shop_id = v.shop_id
      cross join (values ('Damaged', true, 40, '2026-10-05'), ('Damaged', true, 15, '2026-11-05'), ('Used in the shop', false, null, '2026-11-06')) m(reason, loss, value, at)`);
    await query(DB, "insert into expense_category (shop_id, name, sort_order) select id, 'Rent', 1 from shop");
    await query(DB, `insert into expense (shop_id, branch_id, number, category_id, cost_date, amount, gst, state, actor_name)
      select b.shop_id, b.id, 'MN/E/1', c.id, '2026-09-01', 100, 0, 'paid', 'Owner' from branch b join expense_category c on c.shop_id = b.shop_id`);
    const tables = ['product', 'stock_reason', 'stock_movement', 'expense'];
    const before: Record<string, Record<string, unknown>[]> = {};
    for (const table of tables) before[table] = await rows(table);
    await migrateDb(DB, DRIZZLE);

    // The new code can't read the old schema, so the months before the update are written out above.
    const both = await query(DB, 'select s.id as shop, b.id as branch from shop s join branch b on b.shop_id = s.id');
    expect(both).toHaveLength(2);
    for (const x of both) {
      const months = await earned(x.shop, x.branch);
      expect(months.map(([key]) => key)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}|${x.branch}`));
      expect(months.map(([, month]) => month)).toEqual(await asBefore(x.shop));
    }
    for (const table of tables) {
      const expected = before[table]!.map((row) => {
        if (table === 'product') return { ...row, own_use: false };
        if (table === 'stock_reason') return { ...row, is_use: row.name === ' used In the Shop ' };
        if (table === 'stock_movement') return { ...row, gives_back: null, person_id: null, by_count: false };
        return { ...row, ...since0025(table, row) };
      });
      const after = await rows(table);
      expect(after, table).toHaveLength(expected.length);
      expect(after, table).toEqual(expect.arrayContaining(expected));
    }
    const forced = await query(DB, "select relname from pg_class where relname in ('product', 'stock_reason', 'stock_movement') and relrowsecurity and relforcerowsecurity");
    expect(forced).toHaveLength(3);
  });
});

describe('the right to use Vyom AI on a database with staff from before it', () => {
  const DB = `${BASE}_ai`;

  it('goes to who has exactly the ready-made Admin rights, and to nobody else', async () => {
    await createDb(DB);
    await migrateDb(DB, folderWith(TAGS.slice(0, 27))); // 0000 to 0026
    await addShops(DB);
    const admin = ROLE_PRESETS.Admin.filter((key) => key !== 'ai.use');
    const staff: Record<string, PermissionKey[]> = {
      admin,
      reversed: [...admin].reverse(),
      less: admin.slice(1),
      more: [...admin, ALL_PERMISSIONS.find((key) => !ROLE_PRESETS.Admin.includes(key))!],
      manager: ROLE_PRESETS.Manager,
      nothing: [],
    };
    for (const [name, perms] of Object.entries(staff)) {
      await query(DB, `insert into auth_user (name, email) values ('${name}', '${name}@example.test')`);
      await query(DB, `insert into app_user (shop_id, auth_user_id, user_id, name, role, perms) select s.id, u.id, '${name}', '${name}', 'Staff', '{${perms.join(',')}}' from shop s, auth_user u where s.slug = 'alpha' and u.email = '${name}@example.test'`);
    }
    await migrateDb(DB, DRIZZLE);

    const after = await query(DB, 'select user_id, perms from app_user');
    expect(Object.fromEntries(after.map((r) => [r.user_id, r.perms]))).toEqual({ ...staff, admin: [...staff.admin!, 'ai.use'], reversed: [...staff.reversed!, 'ai.use'] });
    const forced = await query(DB, "select relname from pg_class where relname in ('app_user', 'ai_chat', 'ai_message', 'ai_usage') and relrowsecurity and relforcerowsecurity");
    expect(forced).toHaveLength(4);
  });
});
