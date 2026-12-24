import * as readline from 'node:readline';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { logPlatform } from '../src/audit.ts';
import { createLogin, hashPassword, setPassword } from '../src/auth/credentials.ts';
import { config } from '../src/config.ts';
import { uniqueViolation } from '../src/db/constraints.ts';
import * as schema from '../src/db/schema.ts';
import { name, password } from '../src/shared/schemas.ts';
import { eq } from 'drizzle-orm';

// Usage: pnpm create-platform-admin <email> <name>
//        pnpm create-platform-admin --reset <email>
// The password is typed twice at the terminal with echo off, or read once from standard input when that is not a terminal.
// --reset sets a new password for an existing platform admin and ends all of that admin's sessions.
// Runs as the owner role, because only that role may write platform_admin.

const adminEmail = z
  .email({ error: 'Enter a valid email address.' })
  .max(254, 'Email addresses can be up to 254 characters.')
  .refine((address) => !address.endsWith('.vyom.local'), 'Addresses ending in .vyom.local belong to shop users.');

async function readStdinLine(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0] ?? '';
}

// Only Enter, Backspace and Ctrl-C act. Any other control character is dropped, so an arrow key cannot add text.
const CONTROL = /[\u0000-\u001f\u007f]/;

function readHidden(label: string): Promise<string> {
  return new Promise((resolve) => {
    const { stdin } = process;
    let typed = '';
    readline.emitKeypressEvents(stdin);
    // Echo is off before the prompt is printed, so a key typed at once cannot show on the screen.
    stdin.setRawMode(true);
    process.stderr.write(`${label}: `);
    const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
      if (key.ctrl && key.name === 'c') {
        stdin.setRawMode(false);
        process.exit(130);
      }
      if (key.name === 'return' || key.name === 'enter') {
        stdin.setRawMode(false);
        stdin.off('keypress', onKey);
        stdin.pause();
        process.stderr.write('\n');
        resolve(typed);
      } else if (key.name === 'backspace') {
        typed = typed.slice(0, -1);
      } else if (text && !CONTROL.test(text)) {
        typed += text;
      }
    };
    stdin.on('keypress', onKey);
    stdin.resume();
  });
}

// The driver's code (for example 23502) says what kind of failure it was. Its message and parameters are never printed.
function databaseCode(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const { code } = e as { code?: unknown };
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function fail(message: string): number {
  console.error(message);
  return 1;
}

// Asks for the password the way create does: twice at a terminal, once from standard input otherwise.
async function askPassword(): Promise<string | undefined> {
  let entered: string;
  if (process.stdin.isTTY) {
    entered = await readHidden('Password (typing is hidden)');
    if (entered !== (await readHidden('Type the password again'))) return undefined;
  } else {
    entered = await readStdinLine();
  }
  return entered;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const reset = args[0] === '--reset';
  const [rawEmail = '', rawName = ''] = reset ? [args[1] ?? ''] : args;
  const email = adminEmail.safeParse(rawEmail.trim().toLowerCase());
  if (!email.success) return fail(email.error.issues[0].message);
  const adminName = reset ? null : name.safeParse(rawName);
  if (adminName && !adminName.success) return fail(adminName.error.issues[0].message);

  const pool = new pg.Pool({ connectionString: config.MIGRATION_DATABASE_URL, max: 1 });
  const db = drizzle(pool, { schema });
  try {
    if (reset) return await resetAdmin(db, email.data);

    const entered = await askPassword();
    if (entered === undefined) return fail('The two passwords do not match. Nothing was created.');
    const pw = password.safeParse(entered);
    if (!pw.success) return fail(pw.error.issues[0].message);

    const hashedPassword = await hashPassword(pw.data, null);
    await db.transaction(async (tx) => {
      const authUserId = await createLogin(tx, { email: email.data, name: adminName!.data, password: hashedPassword });
      const [{ id: adminId }] = await tx
        .insert(schema.platformAdmin)
        .values({ authUserId, name: adminName!.data })
        .returning({ id: schema.platformAdmin.id });
      await logPlatform(tx, { actor: adminId, action: 'created platform admin' });
    });
    console.log(`Created platform admin ${email.data}.`);
    return 0;
  } catch (error) {
    if (uniqueViolation(error) !== undefined) {
      return fail(`A login with that address already exists. To set a new password for it, run: pnpm create-platform-admin --reset ${email.data}`);
    }
    const code = databaseCode(error);
    const detail = code === undefined ? '' : ` (database error ${code})`;
    return fail(`Could not create the platform admin${detail}. Check the database settings and try again.`);
  } finally {
    await pool.end();
  }
}

// Refuses an address that is not a platform admin before asking for anything, so nothing changes for it.
// setPassword ends every session the admin has, so a reset also signs out whoever holds one.
async function resetAdmin(db: ReturnType<typeof drizzle<typeof schema>>, email: string): Promise<number> {
  const [admin] = await db
    .select({ id: schema.platformAdmin.id, authUserId: schema.platformAdmin.authUserId })
    .from(schema.platformAdmin)
    .innerJoin(schema.authUser, eq(schema.authUser.id, schema.platformAdmin.authUserId))
    .where(eq(schema.authUser.email, email))
    .limit(1);
  if (!admin) return fail('That address is not a platform admin. Nothing was changed.');

  const entered = await askPassword();
  if (entered === undefined) return fail('The two passwords do not match. Nothing was changed.');
  const pw = password.safeParse(entered);
  if (!pw.success) return fail(pw.error.issues[0].message);

  const hashedPassword = await hashPassword(pw.data, null);
  await db.transaction(async (tx) => {
    await setPassword(tx, admin.authUserId, hashedPassword);
    await logPlatform(tx, { actor: admin.id, action: 'reset platform admin password and ended sessions' });
  });
  console.log(`Reset the password for platform admin ${email}. Their sessions have ended.`);
  return 0;
}

process.exitCode = await main();
