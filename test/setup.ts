import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

// Runs before every test file. Each Vitest worker gets its own database, so files in different workers
// can run at once. The name always has the vyom_test_ prefix, so it can never be the development database.
// Overwrites whatever the shell or .env had, so tests cannot reach the dev database.
// Without a worker id, two workers would share one database, so refuse to run rather than guess.
const poolId = process.env.VITEST_POOL_ID;
if (!poolId) throw new Error('VITEST_POOL_ID is not set. Run the tests with pnpm test.');
const TEST_DB = `vyom_test_${poolId}`;
const host = '127.0.0.1:54329';
Object.assign(process.env, {
  DATABASE_URL: `postgres://vyom_app:vyom_app_dev@${host}/${TEST_DB}`,
  AUTH_DATABASE_URL: `postgres://vyom_auth:vyom_auth_dev@${host}/${TEST_DB}`,
  PLATFORM_DATABASE_URL: `postgres://vyom_platform:vyom_platform_dev@${host}/${TEST_DB}`,
  MIGRATION_DATABASE_URL: `postgres://vyom_owner:vyom_owner_dev@${host}/${TEST_DB}`,
  PROXY_SECRET: 'test-proxy-secret-0123456789abcdef',
  BETTER_AUTH_SECRET: 'test-better-auth-secret-0123456789abcdef',
  NODE_ENV: 'test',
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
