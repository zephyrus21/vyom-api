import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STARTER_LISTS, STARTER_REASONS } from '../src/shared/starter-lists.ts';

// Each database is built with drizzle's own migrate(), as scripts/migrate.ts runs it. The name is always
// vyom_test_mig_ plus the worker id, and every database made here is dropped in afterAll.
const HOST = '127.0.0.1:54329';
const BASE = `vyom_test_mig_${process.env.VITEST_POOL_ID}`;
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
  shop_settings: { sell_without_stock: true, show_tiles: true, round_bills: true, receipt_footer: '' },
  branch: { gst_scheme: 'regular' },
  product: { counts_stock: true, asks_price: false },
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
