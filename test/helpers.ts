import { eq } from 'drizzle-orm';
import pg from 'pg';
import type { App } from '../src/app.ts';
import { auth } from '../src/auth/better-auth.ts';
import { createLogin, hashPassword, setPassword, shopLoginEmail } from '../src/auth/credentials.ts';
import { config } from '../src/config.ts';
import { appPool, authDb, withPlatform, withShop } from '../src/db/client.ts';
import { appUser, authSession, branch, shop, userBranch } from '../src/db/schema.ts';
import { seedStarter } from '../src/starter.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';

export const OWNER_PASSWORD = 'password-1';
const THEME = { primary: '#7c4a1e', background: '#ffffff' };

export async function rawAppQuery(text: string): Promise<pg.QueryResultRow[]> {
  return (await appPool.query(text)).rows;
}

// Drizzle wraps driver errors, so the database message sits on the cause.
export async function rejectionText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    let text = '';
    for (let e: unknown = error; e instanceof Error; e = e.cause) text += `${e.message}\n`;
    return text;
  }
  throw new Error('expected the operation to fail');
}

// Truncation is not subject to row-level security, so the owner role can do it.
export async function resetDb(): Promise<void> {
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      'truncate shop, branch, app_user, user_branch, activity_log, platform_admin, platform_log, auth_user, auth_session, auth_account, auth_verification, shop_settings, category, unit, stock_reason, product, variant, product_photo, stock, stock_batch, stock_movement, request_key, customer, bill, bill_line, bill_payment, customer_entry, bill_counter, bill_return, bill_return_line, points_entry, money_account, cash_count, cash_line, bank_check, expense_category, expense, expense_payment, expense_photo, delivery, delivery_use, supplier, purchase, purchase_line, purchase_photo, purchase_change, supplier_entry, supplier_payment, supplier_payment_part, supplier_payment_pick, supplier_return, supplier_return_line, person, person_stint, pay_rate, attendance, payslip, payslip_line, pay_settled, staff_payment, staff_payment_part, person_entry, asset_category, asset, asset_counter, asset_step, asset_file, purchase_asset, asset_job, asset_sale, ai_chat, ai_message, ai_usage',
    );
  } finally {
    await client.end();
  }
}

// Optional details let a test give a shop distinctive values. Without them the shop and owner keep the defaults.
export type ShopDetails = {
  name?: string;
  tagline?: string;
  branch?: { name: string; code: string; address: string; phone: string; gstin: string; gstStateCode: string };
  owner?: { userId: string; name: string };
};

export async function seedShop(slug: string, ownerPassword = OWNER_PASSWORD, details: ShopDetails = {}) {
  const owner = details.owner ?? { userId: 'owner', name: 'Owner' };
  return withPlatform(async (tx) => {
    const [{ id: shopId }] = await tx
      .insert(shop)
      .values({ name: details.name ?? slug, slug, tagline: details.tagline, theme: THEME })
      .returning({ id: shop.id });
    await seedStarter(tx, shopId, 'any');
    const [{ id: branchId }] = await tx
      .insert(branch)
      .values({ shopId, name: 'Main', code: 'MN', ...details.branch })
      .returning({ id: branch.id });
    const authUserId = await createLogin(tx, {
      email: shopLoginEmail(shopId, owner.userId),
      name: owner.name,
      password: await hashPassword(ownerPassword, null),
    });
    const [{ id: ownerId }] = await tx
      .insert(appUser)
      .values({ shopId, authUserId, userId: owner.userId, name: owner.name, role: 'Owner' })
      .returning({ id: appUser.id });
    return { shopId, branchId, ownerId, authUserId };
  });
}

// Reads past row-level security as the compose superuser. Only for checking what the API did or did not change.
export async function asSuperuser(text: string, values: unknown[] = []): Promise<pg.QueryResultRow[]> {
  const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
  url.username = 'postgres';
  url.password = 'postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

export async function seedStaff(
  shopId: string,
  o: {
    userId: string;
    name?: string;
    password?: string;
    perms?: PermissionKey[];
    branchIds?: string[];
    mustChangePassword?: boolean;
  },
): Promise<string> {
  return withShop(shopId, async (tx) => {
    const authUserId = await createLogin(tx, {
      email: shopLoginEmail(shopId, o.userId),
      name: o.name ?? o.userId,
      password: await hashPassword(o.password ?? OWNER_PASSWORD, null),
    });
    const [{ id }] = await tx
      .insert(appUser)
      .values({
        shopId,
        authUserId,
        userId: o.userId,
        name: o.name ?? o.userId,
        role: 'Staff',
        perms: o.perms ?? [],
        mustChangePassword: o.mustChangePassword ?? false,
      })
      .returning({ id: appUser.id });
    if (o.branchIds?.length) {
      await tx.insert(userBranch).values(o.branchIds.map((branchId) => ({ shopId, userId: id, branchId })));
    }
    return id;
  });
}

// No app role may insert platform_admin, and the first admin is provisioned by a script. This
// mirrors that script with the owner role, as the existing audit test does.
export async function seedPlatformAdmin(email: string, password = OWNER_PASSWORD): Promise<string> {
  const authUserId = await withPlatform(async (tx) =>
    createLogin(tx, { email, name: 'Admin', password: await hashPassword(password, null) }),
  );
  const owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await owner.connect();
  try {
    const { rows } = await owner.query<{ id: string }>(
      'insert into platform_admin (auth_user_id, name) values ($1, $2) returning id',
      [authUserId, 'Admin'],
    );
    return rows[0].id;
  } finally {
    await owner.end();
  }
}

// Each client gets its own x-client-ip, so tests never share the IP limit.
let clientCount = 0;
function nextClientIp(): string {
  clientCount += 1;
  return `10.20.${Math.floor(clientCount / 256) % 256}.${clientCount % 256}`;
}

export type Reply = Awaited<ReturnType<App['inject']>>;
type Extra = Record<string, string>;
export type Client = {
  get(url: string, headers?: Extra): Promise<Reply>;
  post(url: string, body?: unknown, headers?: Extra): Promise<Reply>;
  patch(url: string, body?: unknown, headers?: Extra): Promise<Reply>;
  put(url: string, body?: unknown, headers?: Extra): Promise<Reply>;
  del(url: string, headers?: Extra): Promise<Reply>;
};

// The cookie header a client sends back, built from every set-cookie line.
export function cookieFrom(setCookie: string | string[] | undefined): string {
  if (!setCookie) throw new Error('expected a set-cookie header');
  const lines = Array.isArray(setCookie) ? setCookie : [setCookie];
  return lines.map((line) => line.split(';')[0]).join('; ');
}

export function clientFor(app: App, cookie?: string): Client {
  const ip = nextClientIp();
  const send = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, extra: Extra = {}) =>
    app.inject({
      method,
      url,
      payload: payload as object | undefined,
      headers: {
        'x-proxy-secret': config.PROXY_SECRET,
        'x-client-ip': ip,
        ...(cookie ? { cookie } : {}),
        ...extra,
      },
    });
  return {
    get: (url, headers) => send('GET', url, undefined, headers),
    post: (url, body, headers) => send('POST', url, body, headers),
    patch: (url, body, headers) => send('PATCH', url, body, headers),
    put: (url, body, headers) => send('PUT', url, body, headers),
    del: (url, headers) => send('DELETE', url, undefined, headers),
  };
}

export async function loginAs(app: App, slug: string, userId: string, password = OWNER_PASSWORD): Promise<Client> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-proxy-secret': config.PROXY_SECRET, 'x-client-ip': nextClientIp() },
    payload: { slug, userId, password },
  });
  if (res.statusCode !== 200) throw new Error(`login as ${userId} failed with ${res.statusCode}`);
  return clientFor(app, cookieFrom(res.headers['set-cookie']));
}

// Platform login is Task 7's route, so the test signs in through Better Auth directly.
export async function loginPlatformAs(app: App, email: string, password = OWNER_PASSWORD): Promise<Client> {
  const { headers } = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  return clientFor(app, cookieFrom(headers.getSetCookie()));
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Number of sessions a login has. Used to see whether a refused login left one behind.
export async function sessionsFor(authUserId: string): Promise<number> {
  return (await authDb.select().from(authSession).where(eq(authSession.userId, authUserId))).length;
}

// Starts a password reset and holds its transaction open after the new hash is written and the sessions are
// deleted. `started` resolves at that point; `release` lets the transaction commit.
export function openReset(authUserId: string, password: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const done = withPlatform(async (tx) => {
    await setPassword(tx, authUserId, await hashPassword(password, null));
    markStarted();
    await gate;
  });
  return { started, release, done };
}

// A superuser transaction the test holds open. Its statements run at once, and its locks last until commit or rollback.
export async function holdTransaction(statements: [text: string, values?: unknown[]][]) {
  const url = new URL(String(process.env.MIGRATION_DATABASE_URL));
  url.username = 'postgres';
  url.password = 'postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  await client.query('begin');
  for (const [text, values] of statements) await client.query(text, values);
  const finish = async (verb: 'commit' | 'rollback') => {
    await client.query(verb);
    await client.end();
  };
  return { commit: () => finish('commit'), rollback: () => finish('rollback') };
}

// Waits until at least `count` other sessions in this database are waiting on a lock. It polls the catalogue rather than
// sleeping for a fixed time, so a race test runs in the order its locks require.
export async function untilBlocked(count: number): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    const [row] = await asSuperuser(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()",
    );
    if ((row.n as number) >= count) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`no more than ${count - 1} sessions waited on a lock: the lock the test expects is not taken`);
}
