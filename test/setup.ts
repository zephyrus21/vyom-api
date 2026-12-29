import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

// Runs before every test file. Each Vitest worker gets its own database, so files in different workers
// can run at once. The name always starts with vyom_test, so it can never be the development database. Two runs at
// once need a prefix each: TEST_DB_PREFIX=vyom_test_b pnpm test.
// Overwrites whatever the shell or .env had, so tests cannot reach the dev database.
// Without a worker id, two workers would share one database, so refuse to run rather than guess.
const poolId = process.env.VITEST_POOL_ID;
if (!poolId) throw new Error('VITEST_POOL_ID is not set. Run the tests with pnpm test.');
const prefix = process.env.TEST_DB_PREFIX ?? 'vyom_test';
if (!/^vyom_test[a-z0-9_]*$/.test(prefix)) throw new Error('TEST_DB_PREFIX must start with vyom_test and hold only a-z, 0-9 and _.');
const TEST_DB = `${prefix}_${poolId}`;
const host = '127.0.0.1:54329';
Object.assign(process.env, {
  DATABASE_URL: `postgres://vyom_app:vyom_app_dev@${host}/${TEST_DB}`,
  AUTH_DATABASE_URL: `postgres://vyom_auth:vyom_auth_dev@${host}/${TEST_DB}`,
  PLATFORM_DATABASE_URL: `postgres://vyom_platform:vyom_platform_dev@${host}/${TEST_DB}`,
  MIGRATION_DATABASE_URL: `postgres://vyom_owner:vyom_owner_dev@${host}/${TEST_DB}`,
  PROXY_SECRET: 'test-proxy-secret-0123456789abcdef',
  BETTER_AUTH_SECRET: 'test-better-auth-secret-0123456789abcdef',
  NODE_ENV: 'test',
  // A key in the shell must never be used by a test: it costs money and sends data out.
  ANTHROPIC_API_KEY: '',
});

// Local compose superuser: only used here to drop and recreate the test database.
const admin = new pg.Client({ connectionString: `postgres://postgres:postgres@${host}/postgres` });
await admin.connect();
try {
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB} owner vyom_owner`);
} finally {
  await admin.end();
}

const pool = new pg.Pool({ connectionString: process.env.MIGRATION_DATABASE_URL });
try {
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) });
} finally {
  await pool.end();
}

// Tests that put stock in by hand need a delivery for the pile to belong to.
const owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
await owner.connect();
try {
  await owner.query(`create function seed_delivery(s uuid, b uuid, v uuid) returns uuid language sql as
    $$ insert into delivery (shop_id, branch_id, variant_id, kind, size, unit_name, came_on) values (s, b, v, 'before', 0, 'pcs', current_date) returning id $$`);
} finally {
  await owner.end();
}
