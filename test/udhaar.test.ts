import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { nextNumber, numberBranch, type Series } from '../src/bill-number.ts';
import { addEntry, entriesOf } from '../src/customers.ts';
import { closeDb, withShop } from '../src/db/client.ts';
import { formatSignedMoney, parseMoney } from '../src/shared/decimal.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { accountOf, type EntryType } from '../src/shared/udhaar.ts';
import { asSuperuser, holdTransaction, loginAs, resetDb, seedShop, seedStaff, untilBlocked, type Client, type Reply } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let shop: Awaited<ReturnType<typeof seedShop>>;
let owner: Client;
let id: string; // a customer
beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  id = await customer('9876543210', 'Asha');
});

const at = (branch = shop.branchId) => ({ 'x-branch-id': branch });
function body(r: Reply, status: number): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply) => JSON.parse(r.body).error as { code: string; message: string };
async function customer(phone: string, name: string): Promise<string> {
  return body(await owner.post('/customers', { phone, name }), 201).id;
}
const today = () => todayIn('Asia/Kolkata');

const send = (path: string, b: Record<string, unknown>, c = owner, who = id) =>
  c.post(`/customers/${who}/${path}`, { requestKey: randomUUID(), ...b }, at());
const opening = async (amount: string, date = '2026-01-05', who = id) => body(await send('opening', { amount, date }, owner, who), 200).id as string;
const payment = (amount: string, who = id) => send('payments', { amount, method: 'upi' }, owner, who);
const pay = async (amount: string, who = id) => body(await payment(amount, who), 200);
const writeOff = async (amount: string) => body(await send('write-offs', { amount, reason: 'Moved away' }), 200).id as string;
const refund = (amount: string) => send('refunds', { amount, method: 'cash' });
const reverse = (entry: string) => send(`entries/${entry}/reverse`, { reason: 'Entered by mistake' });
const balance = async (who = id) => body(await owner.get(`/customers/${who}`), 200).balance as string;
const entries = async (c = owner, query = '') => body(await c.get(`/customers/${id}/entries${query}`), 200);
const logNotes = async () => (await asSuperuser("select notes from activity_log where shop_id = $1 and type = 'udhaar' order by created_at, id", [shop.shopId])).map((r) => r.notes as string);

async function bill(branchId = shop.branchId, number = 'MN/N2627/0001'): Promise<string> {
  const [row] = await asSuperuser(
    `insert into bill (shop_id, branch_id, number, invoice_type, bill_date, customer_id, seller, prices_include_gst,
       subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name)
     values ($1, $2, $3, 'normal', $4, $5, '{}', true, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'Owner') returning id`,
    [shop.shopId, branchId, number, today(), id],
  );
  return row.id;
}
// An entry that bills and cancels (later tasks) write.
const entry = (type: EntryType, amount: bigint, billId: string, extra: { reverses?: string; branchId?: string; customerId?: string } = {}) =>
  withShop(shop.shopId, (tx) =>
    addEntry(tx, { shopId: shop.shopId, customerId: id, branchId: shop.branchId, type, amount, billId, onDate: today(), actor: { id: shop.ownerId, name: 'Owner' }, ...extra }),
  );
const account = async (who = id) => accountOf(await withShop(shop.shopId, (tx) => entriesOf(tx, shop.shopId, who)));

describe('payments', () => {
  it('answers with everything a printed receipt needs', async () => {
    await asSuperuser("update branch set address = 'Road 1', phone = '9123456780', gstin = '27ABCDE1234F1Z5' where id = $1", [shop.branchId]);
    await asSuperuser("update shop set tagline = 'Since 1990' where id = $1", [shop.shopId]);
    await asSuperuser("update shop_settings set receipt_footer = 'Thank you' where shop_id = $1", [shop.shopId]);
    await opening('300');
    const receipt = await pay('100');
    const year = Number(today().slice(0, 4)) - (today().slice(5, 7) < '04' ? 1 : 0);
    const fy = `${String(year % 100).padStart(2, '0')}${String((year + 1) % 100).padStart(2, '0')}`;
    expect(receipt).toEqual({
      id: expect.any(String),
      receiptNo: `MN/R${fy}/0001`,
      date: today(),
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
      amount: '100.00',
      method: 'upi',
      balanceAfter: '200.00',
      staffName: 'Owner',
      customer: { name: 'Asha', phone: '9876543210' },
      shop: { name: 'acme', tagline: 'Since 1990', currency: '₹', receiptFooter: 'Thank you' },
      branch: { name: 'Main', code: 'MN', address: 'Road 1', phone: '9123456780', gstin: '27ABCDE1234F1Z5' },
    });
    expect(await balance()).toBe('200.00');
    expect((await pay('200')).receiptNo).toBe(`MN/R${fy}/0002`);
  });

  it('refuses a payment above what is owed, and zero', async () => {
    expect(error(await payment('1')).message).toBe('Nothing is owed on this account.');
    await opening('300');
    expect(error(await payment('300.01')).message).toBe('Only 300.00 is owed. Enter that or less.');
    expect((await payment('0')).statusCode).toBe(400);
    expect(await balance()).toBe('300.00');
    expect((await asSuperuser('select count(*)::int as n from bill_counter'))[0].n).toBe(0);
  });

  it('refuses the second of two payments that arrive together and pass the balance', async () => {
    await opening('300');
    const other = await holdTransaction([['select id from customer where id = $1 for update', [id]]]);
    const both = [payment('200'), payment('200')];
    await untilBlocked(2);
    await other.commit();
    const replies = await Promise.all(both);
    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect(await balance()).toBe('100.00');
  });

  it('pays once for the same key, also sent twice at once, and keeps the balance of that moment', async () => {
    await opening('300');
    const requestKey = randomUUID();
    const once = () => owner.post(`/customers/${id}/payments`, { requestKey, amount: '100', method: 'cash' }, at());
    const [a, b] = await Promise.all([once(), once()]);
    expect(body(a, 200)).toEqual(body(b, 200));
    await pay('50');
    expect(body(await once(), 200)).toEqual(body(a, 200));
    expect(await balance()).toBe('150.00');
    const other = await customer('9000000001', 'Ravi');
    await opening('300', '2026-01-05', other);
    const reused = await owner.post(`/customers/${other}/payments`, { requestKey, amount: '100', method: 'cash' }, at());
    expect(reused.statusCode).toBe(400);
  });

  it('is taken in a closed branch; other account actions there are for the Owner', async () => {
    await opening('300');
    await seedStaff(shop.shopId, { userId: 'cashier', perms: ['credit.receive', 'credit.manage'], branchIds: [shop.branchId] });
    const staff = await loginAs(app, 'acme', 'cashier');
    await asSuperuser('update branch set is_open = false where id = $1', [shop.branchId]);
    body(await send('payments', { amount: '10', method: 'cash' }, staff), 200);
    for (const [path, b] of [['write-offs', { amount: '1', reason: 'x' }], ['refunds', { amount: '1', method: 'cash' }], ['opening', { amount: '1', date: '2026-01-05' }]] as const) {
      expect(error(await send(path, b, staff)).code, path).toBe('BRANCH_CLOSED');
    }
    body(await send('write-offs', { amount: '1', reason: 'x' }), 200);
  });
});

describe('opening balance, write-off and refund', () => {
  it('takes one opening balance while none is in force, with a date that is not in the future', async () => {
    expect(error(await send('opening', { amount: '10', date: '2999-01-01' })).message).toBe("The date can't be in the future.");
    expect((await send('opening', { amount: '0', date: '2026-01-05' })).statusCode).toBe(400);
    const first = await opening('300', '2026-01-05');
    expect(error(await send('opening', { amount: '1', date: '2026-01-05' })).message).toBe('An opening balance is already entered. Reverse it before you enter another.');
    body(await reverse(first), 200);
    await opening('200');
    expect(await balance()).toBe('200.00');
    // Above the limit: an old debt is a fact, not new udhaar.
    const other = await customer('9000000001', 'Ravi');
    body(await owner.put(`/customers/${other}/limit`, { limit: '10' }), 204);
    await opening('500', '2026-01-05', other);
  });

  it('does not write off more than is owed, nor hand back more than the credit', async () => {
    const first = await opening('300');
    expect(error(await send('write-offs', { amount: '301', reason: 'x' })).message).toBe('Only 300.00 is owed. Enter that or less.');
    expect((await send('write-offs', { amount: '1', reason: ' ' })).statusCode).toBe(400);
    expect(error(await refund('1')).message).toBe("The shop holds none of this customer's money.");
    await pay('300');
    expect(error(await send('write-offs', { amount: '1', reason: 'x' })).message).toBe('Nothing is owed on this account.');
    body(await reverse(first), 200);
    expect(await balance()).toBe('-300.00');
    expect(error(await refund('300.01')).message).toBe("The shop holds only 300.00 of this customer's money.");
    expect(body(await refund('200'), 200).balance).toBe('-100.00');
    expect(body(await refund('100'), 200).balance).toBe('0.00');
    expect((await account()).open).toEqual([]);
  });

  it('writes off once for the same key and answers as the first time', async () => {
    await opening('300');
    const requestKey = randomUUID();
    const once = () => owner.post(`/customers/${id}/write-offs`, { requestKey, amount: '100', reason: 'x' }, at());
    const first = body(await once(), 200);
    await pay('50');
    expect(body(await once(), 200)).toEqual(first);
    expect(first.balance).toBe('200.00');
    expect(await balance()).toBe('150.00');
  });

  it('refuses a second write-off that arrives with the first and passes the balance', async () => {
    await opening('300');
    const other = await holdTransaction([['select id from customer where id = $1 for update', [id]]]);
    const both = [send('write-offs', { amount: '200', reason: 'x' }), send('write-offs', { amount: '200', reason: 'x' })];
    await untilBlocked(2);
    await other.commit();
    expect((await Promise.all(both)).map((r) => r.statusCode).sort()).toEqual([200, 400]);
  });
});

describe('reversing', () => {
  it('reverses each of opening, payment and write-off once', async () => {
    const first = await opening('300');
    const paid = (await pay('100')).id;
    const forgiven = await writeOff('50');
    for (const [e, after] of [[forgiven, '200.00'], [paid, '300.00'], [first, '0.00']] as const) {
      expect(body(await reverse(e), 200).balance).toBe(after);
      expect(error(await reverse(e)).message).toBe('That entry has already been reversed.');
    }
    const items = (await entries()).items;
    expect(items.filter((i: any) => i.type === 'reversal').map((i: any) => [i.amount, i.reverses, i.note])).toEqual([
      ['-300.00', first, 'Entered by mistake'],
      ['100.00', paid, 'Entered by mistake'],
      ['50.00', forgiven, 'Entered by mistake'],
    ]);
    expect(error(await reverse(items[0].id)).message).toBe('Only an opening balance, a payment or a write-off can be reversed.');
    expect((await reverse(randomUUID())).statusCode).toBe(404);
    const other = await customer('9000000001', 'Ravi');
    const theirs = await opening('10', '2026-01-05', other);
    expect((await reverse(theirs)).statusCode).toBe(404);
  });

  it('reverses only what a cancel has not reversed already', async () => {
    const billId = await bill();
    await entry('bill', 10_000n, billId);
    const forgiven = await writeOff('100');
    await entry('reversal', 4_000n, billId, { reverses: forgiven });
    await entry('bill_cancel', -10_000n, billId);
    expect(await balance()).toBe('-60.00');
    expect((await entries()).items.find((i: any) => i.id === forgiven).reversible).toBe('60.00');
    expect(body(await reverse(forgiven), 200).balance).toBe('0.00');
    expect((await reverse(forgiven)).statusCode).toBe(400);
  });

  it('refuses an opening balance while part of it is written off', async () => {
    const first = await opening('300');
    const forgiven = await writeOff('10');
    expect(error(await reverse(first)).message).toBe('Part of this opening balance was written off. Reverse the write-off first.');
    body(await reverse(forgiven), 200);
    body(await reverse(first), 200);
  });

  it('says so in the plural where the credit went on several bills', async () => {
    const first = await opening('100');
    const paid = (await pay('100')).id;
    body(await reverse(first), 200);
    const bills = [await bill(), await bill(shop.branchId, 'MN/N2627/0002')];
    for (const id of bills) await entry('credit_used', 5_000n, id);
    expect(error(await reverse(paid)).message).toBe('The credit this would take away was already used on bills. Cancel those bills first.');

    const back = async (billId: string) => asSuperuser(
      `insert into bill_return (shop_id, branch_id, bill_id, number, kind, return_date, goods, round_off, value, taxable, cgst, sgst, igst,
        lowered, exchanged, given, kept, covered, lost, everything, actor_name)
       select shop_id, branch_id, id, 'R/' || left(id::text, 8), 'normal', current_date, 1, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, false, 'Owner' from bill where id = $1`,
      [billId],
    );
    await back(bills[0]!);
    expect(error(await reverse(paid)).message).toBe(
      'The credit this would take away was already used on bills. Cancel one of them first, if nothing on it was returned.',
    );
    await back(bills[1]!);
    expect(error(await reverse(paid)).message).toBe(
      "The credit this would take away paid for bills that have returns. Those bills can't be cancelled, so this can't be reversed.",
    );
  });

  it('refuses a reversal that would take away credit already used on a bill', async () => {
    const first = await opening('100');
    const paid = (await pay('100')).id;
    body(await reverse(first), 200); // 100.00 of credit
    const billId = await bill();
    await entry('credit_used', 10_000n, billId);
    expect(error(await reverse(paid)).message).toBe('The credit this would take away was already used on a bill. Cancel that bill first.');
    expect(await balance()).toBe('0.00');
  });
});

describe('the activity log', () => {
  it('holds every change made with credit.manage, with ids and amounts only', async () => {
    const first = await opening('300');
    body(await owner.put(`/customers/${id}/limit`, { limit: '500' }), 204);
    body(await owner.put(`/customers/${id}/limit`, { limit: '500' }), 204);
    body(await owner.put(`/customers/${id}/limit`, { limit: null }), 204);
    await writeOff('100');
    await pay('200');
    const forgiven = (await entries()).items.find((i: any) => i.type === 'write_off').id;
    body(await reverse(forgiven), 200);
    body(await reverse(first), 200);
    body(await refund('200'), 200);
    expect(await logNotes()).toEqual([
      `Entered an opening balance of 300.00 for customer ${id}.`,
      `Changed the udhaar limit of customer ${id} from none to 500.00.`,
      `Changed the udhaar limit of customer ${id} from 500.00 to none.`,
      `Wrote off 100.00 for customer ${id}.`,
      `Reversed a write-off of 100.00 for customer ${id}.`,
      `Reversed an opening balance of 300.00 for customer ${id}.`,
      `Handed back 200.00 to customer ${id}.`,
    ]);
  });

  it('sets a limit below the balance', async () => {
    await opening('300');
    body(await owner.put(`/customers/${id}/limit`, { limit: '100' }), 204);
    expect(body(await owner.post('/customers/lookup', { phone: '9876543210' }), 200).customer.limitLeft).toBe('0.00');
  });
});

describe('the account and who owes', () => {
  it('lists entries newest first with running balances; bills of other branches without a link', async () => {
    const [{ id: far }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Far', 'FR') returning id", [shop.shopId]);
    const near = await bill();
    const away = await bill(far, 'FR/N2627/0001');
    await opening('100', '2026-01-05');
    await entry('bill', 5_000n, near);
    await entry('bill', 2_500n, away, { branchId: far });
    await pay('30');

    const all = (await entries()).items;
    expect(all.map((i: any) => [i.type, i.amount, i.balance, i.branchName, i.billId, i.billNumber])).toEqual([
      ['payment', '-30.00', '145.00', 'Main', null, null],
      ['bill', '25.00', '175.00', 'Far', away, 'FR/N2627/0001'],
      ['bill', '50.00', '150.00', 'Main', near, 'MN/N2627/0001'],
      ['opening', '100.00', '100.00', 'Main', null, null],
    ]);
    expect(all[0]).toMatchObject({ method: 'upi', receiptNo: expect.stringMatching(/^MN\/R/), actorName: 'Owner', reversible: '30.00', on: today() });
    expect(all[3]).toMatchObject({ on: '2026-01-05', method: null, receiptNo: null });

    const viewer = async (userId: string, perms: ('customers.view' | 'bill.history')[]) => {
      await seedStaff(shop.shopId, { userId, perms, branchIds: [shop.branchId] });
      return (await entries(await loginAs(app, 'acme', userId))).items;
    };
    const historian = await viewer('historian', ['customers.view', 'bill.history']);
    expect(historian.map((i: any) => i.billId)).toEqual([null, null, near, null]);
    expect(historian.map((i: any) => i.billNumber)[1]).toBe('FR/N2627/0001');
    expect(historian.map((i: any) => i.reversible)).toEqual([null, null, null, null]);
    const plain = await viewer('viewer', ['customers.view']);
    expect(plain.map((i: any) => i.billId)).toEqual([null, null, null, null]);
  });

  it('pages 50 at a time by cursor, with running balances across pages', async () => {
    for (let i = 1; i <= 51; i++) await entry('bill', 100n, await bill(shop.branchId, `B${i}`));
    const first = await entries();
    expect([first.items.length, first.items[0].balance, first.items[49].balance]).toEqual([50, '51.00', '2.00']);
    const rest = await entries(owner, `?before=${first.next}`);
    expect([rest.items.length, rest.items[0].balance, rest.next]).toEqual([1, '1.00', null]);
    expect((await owner.get(`/customers/${id}/entries?before=${randomUUID()}`)).statusCode).toBe(400);
  });

  it('says what was paid back this month, by anyone, less the payments undone', async () => {
    const paidBack = async () => body(await owner.get('/customers/owing?sort=amount&offset=0'), 200).paidBack;
    expect(await paidBack()).toBe('0.00');
    await opening('1000.00');
    const other = await customer('9876500009', 'Bina');
    await opening('500.00', '2026-01-05', other);
    await pay('300.00');
    // Bina owes nothing any more, and still paid.
    await pay('500.00', other);
    const wrong = (await pay('50.00')).id as string;
    expect(await paidBack()).toBe('850.00');
    body(await reverse(wrong), 200);
    expect(await paidBack()).toBe('800.00');
    // One of an earlier month does not count.
    await asSuperuser("update customer_entry set on_date = (date_trunc('month', on_date) - interval '1 day')::date where type = 'payment' and amount = -300");
    expect(await paidBack()).toBe('500.00');
  });

  it('lists who owes with the total, by amount or by the age of the oldest open debt, as accountOf has it', async () => {
    const ravi = await customer('9000000001', 'Ravi');
    const mina = await customer('9000000002', 'Mina');
    const paidUp = await customer('9000000003', 'Zed');
    await opening('100', '2026-01-05');
    await opening('900', '2026-02-05', ravi);
    await opening('500', '2026-03-05', mina);
    await pay('400', mina);
    await opening('50', '2025-01-01', paidUp);
    await pay('50', paidUp);
    // Asha's old debt is paid and a new one taken: the age is that of the new one.
    await pay('100');
    await entry('bill', 70_000n, await bill());
    // Mina has two open debts: the age is that of the older.
    await entry('bill', 1_000n, await bill(shop.branchId, 'MN/N2627/0002'), { customerId: mina });

    const owing = async (sort: string) => body(await owner.get(`/customers/owing?sort=${sort}&offset=0`), 200);
    const byAmount = await owing('amount');
    expect([byAmount.total, byAmount.owed]).toEqual([3, '1710.00']);
    expect(byAmount.items.map((i: any) => [i.name, i.balance])).toEqual([['Ravi', '900.00'], ['Asha', '700.00'], ['Mina', '110.00']]);
    const byAge = await owing('age');
    expect(byAge.items.map((i: any) => [i.name, i.since])).toEqual([['Ravi', '2026-02-05'], ['Mina', '2026-03-05'], ['Asha', today()]]);
    for (const item of byAge.items) {
      const a = await account(item.id);
      expect(item.balance).toBe(formatSignedMoney(a.balance));
      expect(item.since).toBe(a.open.map((d) => d.since).sort()[0]);
      expect(item.days).toBe((Date.parse(today()) - Date.parse(item.since)) / 86_400_000);
    }
    expect(parseMoney(byAge.owed)).toBe(byAge.items.reduce((s: bigint, i: any) => s + parseMoney(i.balance), 0n));
    const past = body(await owner.get('/customers/owing?sort=amount&offset=50'), 200);
    expect([past.total, past.owed, past.items]).toEqual([3, '1710.00', []]);
  });
});

describe("a return's entries", () => {
  it('are read back with the return they belong to', async () => {
    const billId = await bill();
    const [r] = await asSuperuser(
      `insert into bill_return (shop_id, branch_id, bill_id, number, kind, return_date, goods, round_off, value, taxable, cgst, sgst, igst,
         lowered, exchanged, given, kept, covered, lost, everything, actor_name)
       values ($1, $2, $3, 'MN/NC2627/0001', 'normal', $4, 10, 0, 10, 10, 0, 0, 0, 10, 0, 0, 0, 0, 0, false, 'Owner') returning id`,
      [shop.shopId, shop.branchId, billId, today()],
    );
    await entry('bill', 1_000n, billId);
    await withShop(shop.shopId, (tx) =>
      addEntry(tx, { shopId: shop.shopId, customerId: id, branchId: shop.branchId, type: 'return', amount: -1_000n, billId, returnId: r!.id, onDate: today(), actor: { id: shop.ownerId, name: 'Owner' } }),
    );

    const got = await withShop(shop.shopId, (tx) => entriesOf(tx, shop.shopId, id));
    expect(got.sort((x, y) => x.type.localeCompare(y.type)).map((e) => [e.type, e.amount, e.returnId])).toEqual([['bill', 1_000n, null], ['return', -1_000n, r!.id]]);
    expect((await entries()).items.map((i: any) => i.type)).toEqual(['return', 'bill']);
  });
});

describe('numbers', () => {
  const take = (branchId: string, series: Series, date: string, fail = false) =>
    withShop(shop.shopId, async (tx) => {
      const number = await nextNumber(tx, await numberBranch(tx, shop.shopId, branchId), series, date);
      if (fail) throw new Error('the bill failed');
      return number;
    });

  it('gives 100 numbers at once from two branches: none twice, none missing', async () => {
    const [{ id: far }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Far', 'FR') returning id", [shop.shopId]);
    const got = await Promise.all(Array.from({ length: 100 }, (_, i) => take(i % 2 ? far : shop.branchId, 'gst', '2026-12-24')));
    const want = ['FR', 'MN'].flatMap((c) => Array.from({ length: 50 }, (_, i) => `${c}/2627/${String(i + 1).padStart(4, '0')}`));
    expect(got.sort()).toEqual(want);
  });

  it('leaves no gap after a rollback, keeps the series apart, and grows beyond 9999', async () => {
    await expect(take(shop.branchId, 'gst', '2026-12-24', true)).rejects.toThrow('the bill failed');
    expect(await take(shop.branchId, 'gst', '2026-12-24')).toBe('MN/2627/0001');
    expect(await take(shop.branchId, 'normal', '2026-12-24')).toBe('MN/N2627/0001');
    expect(await take(shop.branchId, 'receipt', '2026-12-24')).toBe('MN/R2627/0001');
    await asSuperuser("update bill_counter set next_no = 9999 where series = 'gst'");
    expect([await take(shop.branchId, 'gst', '2026-12-24'), await take(shop.branchId, 'gst', '2026-12-24')]).toEqual(['MN/2627/9999', 'MN/2627/10000']);
  });

  it('gives returns series of their own, within 16 characters for a GST one', async () => {
    expect(await take(shop.branchId, 'gst', '2026-12-24')).toBe('MN/2627/0001');
    expect(await take(shop.branchId, 'return_gst', '2026-12-24')).toBe('MN/C2627/0001');
    expect(await take(shop.branchId, 'return', '2026-12-24')).toBe('MN/NC2627/0001');
    expect(await take(shop.branchId, 'return_gst', '2026-12-24')).toBe('MN/C2627/0002');
    await asSuperuser("update branch set code = 'ABCD' where id = $1", [shop.branchId]);
    await asSuperuser("update bill_counter set next_no = 99999 where series = 'return_gst'");
    const longest = await take(shop.branchId, 'return_gst', '2026-12-24');
    expect([longest, longest.length]).toEqual(['ABCD/C2627/99999', 16]);
  });

  it("starts again on 1 April in the shop's timezone", async () => {
    const before = todayIn('Asia/Kolkata', new Date('2027-03-31T18:29:00Z'));
    const after = todayIn('Asia/Kolkata', new Date('2027-03-31T18:31:00Z'));
    expect(await take(shop.branchId, 'gst', before)).toBe('MN/2627/0001');
    expect(await take(shop.branchId, 'gst', after)).toBe('MN/2728/0001');
    expect(await take(shop.branchId, 'gst', before)).toBe('MN/2627/0002');
    const years = await asSuperuser('select year from bill_counter order by year');
    expect(years.map((r) => r.year)).toEqual([2026, 2027]);
  });

  it('waits for a change of the branch code and uses the new one', async () => {
    const change = await holdTransaction([["update branch set code = 'NW' where id = $1", [shop.branchId]]]);
    const taken = take(shop.branchId, 'gst', '2026-12-24');
    await untilBlocked(1);
    await change.commit();
    expect(await taken).toBe('NW/2627/0001');
  });
});
