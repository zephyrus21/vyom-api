import { and, eq, ne } from 'drizzle-orm';
import { hashPassword as hashWithBetterAuth, verifyPassword } from 'better-auth/crypto';
import { asAuth, authDb, type Tx } from '../db/client.ts';
import { authAccount, authSession, authUser } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { createShopLimit } from '../db/shop-limit.ts';

// The only module that writes Better Auth's tables from a shop or platform transaction.

// Lock order for any transaction that writes both shop rows and login rows:
//   shop -> app_user -> auth_user -> auth_account -> auth_session
// A route locks its shop row and Owner row before it calls anything here. Two paths that both write a session
// and an app_user row (an Owner rename, an Owner's own password change) then wait for each other in one
// direction, so they cannot deadlock.
//
// The lock is FOR NO KEY UPDATE, not FOR UPDATE. Inserting a row that has a foreign key (an activity_log row
// with a shop and an actor) takes a KEY SHARE lock on the rows it points to. FOR UPDATE conflicts with KEY SHARE,
// so a route holding FOR UPDATE on a shop or Owner row would wait on the password change, and the password
// change would wait on the route: a deadlock. FOR NO KEY UPDATE still makes two changes to the same row wait for
// each other, but does not conflict with KEY SHARE.
export const ROW_LOCK = 'no key update' as const;

// Every password hash and check runs in one of these slots. Hashing uses the libuv thread pool, which has 4 threads,
// and a GET needs one of them too (session cookie, new database connections). Three slots leave one thread free.
// The key is fixed, so the whole process shares the three slots (createShopLimit is keyed by shop; one key is enough).
// A call that waits longer than 5 s gets BUSY. ponytail: per process; several API processes each allow three.
const hashSlots = createShopLimit(3, 5000);
export function withHashSlot<T>(fn: () => Promise<T>): Promise<T> {
  return hashSlots('password', fn);
}

// A signed-in change (staff, its own password) first takes one gate for its shop, then a global slot. A shop's waiting
// calls therefore hold no global slot, and one shop's flood cannot use all three. ponytail: per process, like the slots.
const shopHashGates = createShopLimit(1, 5000);
export function withShopHashSlot<T>(shopId: string, fn: () => Promise<T>): Promise<T> {
  return shopHashGates(shopId, () => withHashSlot(fn));
}

// Shop and platform sign-in call withHashSlot directly. Signed-in changes pass their shop, and get the gate too.
function inSlot<T>(shopId: string | null, fn: () => Promise<T>): Promise<T> {
  return shopId === null ? withHashSlot(fn) : withShopHashSlot(shopId, fn);
}

// A password after hashing. Only hashPassword makes one, so a plain password cannot reach createLogin or setPassword.
export type HashedPassword = string & { readonly __hashed: 'HashedPassword' };

// Hash before opening a transaction. Hashing takes tens of milliseconds, and a transaction holds the shop lock and a
// pooled connection for as long as it runs, so hashing inside one would make every other request in that shop wait.
// shopId is the shop of a signed-in change (its gate is taken first), or null for sign-in, platform and scripts.
export async function hashPassword(password: string, shopId: string | null): Promise<HashedPassword> {
  return (await inSlot(shopId, () => hashWithBetterAuth(password))) as HashedPassword;
}

export function shopLoginEmail(shopId: string, userId: string): string {
  return `${userId}@${shopId}.vyom.local`;
}

// Returns the stored hash when the password matches, or null. The caller passes that hash to setPassword,
// so the write happens only if the stored hash has not changed since it was checked.
// Reads on the auth connection, which is the only role that can read auth_account.
export async function passwordMatches(authUserId: string, password: string, shopId: string | null): Promise<string | null> {
  const [row] = await authDb
    .select({ hash: authAccount.password })
    .from(authAccount)
    .where(and(eq(authAccount.userId, authUserId), eq(authAccount.providerId, 'credential')))
    .limit(1);
  const stored = row?.hash;
  if (!stored) return null;
  return (await inSlot(shopId, () => verifyPassword({ hash: stored, password }))) ? stored : null;
}

// Better Auth finds the credential row by accountId === the auth user's id, so that is what we store.
export async function createLogin(tx: Tx, a: { email: string; name: string; password: HashedPassword }): Promise<string> {
  return asAuth(tx, async () => {
    const [{ id }] = await tx.insert(authUser).values({ name: a.name, email: a.email }).returning({ id: authUser.id });
    await tx.insert(authAccount).values({ accountId: id, providerId: 'credential', userId: id, password: a.password });
    return id;
  });
}

// Ends every other session. Without keepSessionToken, it ends all of them.
// With expectedHash, the write runs only while the stored hash is still that one. Otherwise it throws
// WRONG_CURRENT_PASSWORD, and the caller's transaction rolls back. Without it, the write is unconditional.
// The password arrives already hashed (see hashPassword), so no hashing runs while the caller's lock is held.
export async function setPassword(
  tx: Tx,
  authUserId: string,
  password: HashedPassword,
  keepSessionToken?: string,
  expectedHash?: string,
): Promise<void> {
  await asAuth(tx, async () => {
    const updated = await tx
      .update(authAccount)
      .set({ password, updatedAt: new Date() })
      .where(
        and(
          eq(authAccount.userId, authUserId),
          eq(authAccount.providerId, 'credential'),
          expectedHash === undefined ? undefined : eq(authAccount.password, expectedHash),
        ),
      )
      .returning({ id: authAccount.id });
    if (updated.length === 0) {
      // A conditional write that matches nothing means the stored hash changed under the caller.
      if (expectedHash !== undefined) throw new AppError('WRONG_CURRENT_PASSWORD');
      // An unconditional reset must find its row, so a miss is a bug, not a wrong password.
      throw new Error('No credential row matched the password reset');
    }
    await tx
      .delete(authSession)
      .where(
        keepSessionToken === undefined
          ? eq(authSession.userId, authUserId)
          : and(eq(authSession.userId, authUserId), ne(authSession.token, keepSessionToken)),
      );
  });
}

export async function changeLoginEmail(tx: Tx, authUserId: string, email: string): Promise<void> {
  await asAuth(tx, () =>
    tx.update(authUser).set({ email, updatedAt: new Date() }).where(eq(authUser.id, authUserId)),
  );
}

export async function endSessions(tx: Tx, authUserId: string): Promise<void> {
  await asAuth(tx, () => tx.delete(authSession).where(eq(authSession.userId, authUserId)));
}

// Deleting the user cascades to its sessions and credential row.
export async function deleteLogin(tx: Tx, authUserId: string): Promise<void> {
  await asAuth(tx, () => tx.delete(authUser).where(eq(authUser.id, authUserId)));
}
