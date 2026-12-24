import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXPENSE_CATEGORIES, STARTER_LISTS, STARTER_REASONS } from '../src/shared/starter-lists.ts';
import { ROLE_PRESETS, type PermissionKey } from '../src/shared/permissions.ts';
import { billTotals } from '../src/shared/bill-math.ts';
import { formatMoney, formatSignedMoney, parseMoney, parseQty } from '../src/shared/decimal.ts';
import type { Body } from './bill-kit.ts';
import type { Client } from './helpers.ts';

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
  shop_settings: { sell_without_stock: true, show_tiles: true, round_bills: true, receipt_footer: '', return_money: true, return_exchange: true, return_credit: true, return_days: null, loyalty_enabled: false, earn_points: 1, earn_per: 100, points_per_rupee: 10, min_points: 100, offer_percent: 10, offer_cap: 200 },
  branch: { gst_scheme: 'regular', upi_account_id: expect.any(String), card_account_id: expect.any(String) },
  product: { counts_stock: true, asks_price: false, returnable: true },
  stock: { short_qty: 0, short_loose: 0 },
  stock_movement: { bill_number: null },
};
const OLD_TABLES = [...Object.keys(ADDED), 'shop', 'app_user', 'variant', 'stock_batch'];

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
      const expected = before[table]!.map((row) => ({ ...row, ...ADDED[table] }));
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
        loyalty_enabled: false, earn_points: 1, earn_per: 100, points_per_rupee: 10, min_points: 100, offer_percent: 10, offer_cap: 200,
      }),
      customer: () => ({ birthday: null, birthday_set_on: null, anniversary: null, anniversary_set_on: null }),
      product: () => ({ returnable: true }),
      bill: (row) => ({
        rounded: row.round_off !== 0, exchange_return_id: null, offer_kind: null, offer_amount: 0, points_used: 0, points_value: 0,
        points_earned: 0, points_after: null, points_per_rupee: null, earn_points: null, earn_per: null, own_paid: null,
      }),
      bill_line: () => ({ swap: false, points_used: 0, points_earned: 0, offer_bill_id: null }),
      customer_entry: () => ({ return_id: null }),
    };
    const after = await all();
    for (const table of PART_2A) {
      const expected = before[table]!.map((row) => ({ ...row, ...added[table]?.(row) }));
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
