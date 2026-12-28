import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { config } from '../config.ts';
import { AppError } from '../shared/errors.ts';
import { createShopLimit } from './shop-limit.ts';
import * as schema from './schema.ts';

// An idle connection that drops emits 'error' on its pool, and an unhandled 'error' stops the process.
// Only the message is logged: the connection string holds the password.
const onPoolError = (error: Error) => console.error(`Database pool error: ${error.message}`);

// Lock and statement waits, and idle transactions, end with an error instead of holding a connection for ever.
// A shop's stuck write therefore cannot stop the other shops, which share these pools.
const LIMITS = '-c lock_timeout=5s -c statement_timeout=15s -c idle_in_transaction_session_timeout=15s';
const CONNECT_TIMEOUT_MS = 5_000;
// How long a call waits for its shop's share of the pool before it answers BUSY.
const SHOP_WAIT_MS = 5_000;

function createPool(connectionString: string, max: number): pg.Pool {
  const pool = new pg.Pool({ connectionString, max, options: LIMITS, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  pool.on('error', onPoolError);
  // pg-pool listens for errors only on idle clients. A checked-out client that loses its connection would emit
  // 'error' with no listener, so every client gets one here.
  pool.on('connect', (client) => client.on('error', onPoolError));
  return pool;
}

export const appPool = createPool(config.DATABASE_URL, config.APP_POOL_MAX);
export const platformPool = createPool(config.PLATFORM_DATABASE_URL, config.PLATFORM_POOL_MAX);
export const authPool = createPool(config.AUTH_DATABASE_URL, config.AUTH_POOL_MAX);

// Drizzle checks a connection out and sends `begin` before its own try block. A connection lost at that point is
// never released, so its pool slot stays taken for good. transactionOn checks the connection out itself and always
// releases it. A connection goes back to the pool only after an AppError, which fn throws after its rollback has
// succeeded. Any other error may mean the connection is gone or its rollback failed, so pg-pool destroys it.
async function transactionOn<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>, txConfig?: PgTransactionConfig): Promise<T> {
  const client = await pool.connect();
  let failed = false;
  let failure: unknown;
  try {
    return await drizzle(client, { schema }).transaction(fn, txConfig);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    client.release(failed && !(failure instanceof AppError));
  }
}

// Replaces the db's own transaction, so every caller of db.transaction gets transactionOn, Better Auth included.
function withCheckout<D>(db: D, pool: pg.Pool): D {
  (db as { transaction: unknown }).transaction = <T>(fn: (tx: Tx) => Promise<T>, txConfig?: PgTransactionConfig) =>
    transactionOn(pool, fn, txConfig);
  return db;
}

const appDb = withCheckout(drizzle(appPool, { schema }), appPool);
const platformDb = withCheckout(drizzle(platformPool, { schema }), platformPool);
export const authDb = withCheckout(drizzle(authPool, { schema }), authPool);

export type Tx = Parameters<Parameters<typeof appDb.transaction>[0]>[0];

// SQLSTATEs: lock_not_available, query_canceled, deadlock_detected, idle_in_transaction_session_timeout, and the server ending a
// connection (admin_shutdown, crash_shutdown, cannot_connect_now). Class 08 is the connection exceptions, except
// 08P01: the server refused the start-up options, which is a setup fault, so it is an error, not a busy database.
const BUSY_STATES = new Set(['55P03', '57014', '25P03', '40P01', '57P01', '57P02', '57P03']);
// The database host refused the connection or cannot be found: it is unreachable for now.
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND']);
const isBusyCode = (code: string): boolean =>
  BUSY_STATES.has(code) || UNREACHABLE_CODES.has(code) || (code.startsWith('08') && code !== '08P01');
// pg-pool gives its connect timeout no code, so its message is the only mark it leaves. A connection that the server
// ends while idle (the 25P03 above) reaches the running query as one of pg's connection-lost messages, with no code.
// Those are answered BUSY too: the request can be tried again.
const BUSY_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'Client has encountered a connection error and is not queryable',
]);

// The code or the matched message that makes the error busy, or undefined. It is the only text a busy log line names.
// The error or any error it wraps may carry it: Drizzle and Better Auth wrap errors.
export function busyReason(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const { code } = e as { code?: unknown };
    if (typeof code === 'string' && isBusyCode(code)) return code;
    if (BUSY_MESSAGES.has(e.message)) return e.message;
  }
  return undefined;
}

export const isBusy = (error: unknown): boolean => busyReason(error) !== undefined;

// Each shop gets a share of the pool, so one busy shop cannot take every connection. The share is the whole call,
// connection checkout included, so a call that waits holds no pooled connection.
const shopLimit = createShopLimit(config.SHOP_POOL_MAX, SHOP_WAIT_MS);

// Pooled connections are reused, so the setting is transaction-local (true) and cannot leak.
export function withShop<T>(shopId: string, fn: (tx: Tx) => Promise<T>, txConfig?: PgTransactionConfig): Promise<T> {
  return shopLimit(shopId, () =>
    appDb.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.shop_id', ${shopId}, true)`);
      return fn(tx);
    }, txConfig),
  );
}

// Dashboards and reports read for long, many at once. Two places at most, so that bills always find one of the others.
const readLimit = createShopLimit(2, 15_000);
export const readShop: typeof withShop = (shopId, fn, txConfig) => readLimit(shopId, () => withShop(shopId, fn, txConfig));

export function withPlatform<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return platformDb.transaction(fn);
}

// A savepoint, not the whole transaction, so a caught error still undoes both fn's writes
// and the role switch (SET LOCAL is reverted with the savepoint).
// Never nest asAuth or tx.transaction inside fn: Drizzle reuses savepoint names by depth.
export function asAuth<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
  return tx.transaction(async (sp) => {
    await sp.execute(sql`set local role vyom_auth`);
    const result = await fn();
    await sp.execute(sql`set local role none`);
    return result;
  });
}

export async function closeDb(): Promise<void> {
  await Promise.all([appPool.end(), platformPool.end(), authPool.end()]);
}
