// The cash book's own routes: the drawer, counts, money by hand, the bank accounts. Every figure is worked out by hand.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { billShop, ok, q, refused, type Body, type Item, type Kit } from './bill-kit.ts';
import { allLines, inDrawer } from './cash-kit.ts';
import { holdTransaction, untilBlocked, type Client, type Reply } from './helpers.ts';

let app: App;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app?.close();
  await closeDb();
});

let k: Kit;
let ring: Item; // 500.00
let bank: string;
beforeEach(async () => {
  k = await billShop(app);
  ring = await k.item('Ring', { price: '500', stock: '100' });
  bank = (await q('select upi_account_id as id from branch where id = $1', [k.shop.branchId]))[0]!.id;
});

const main = () => k.shop.branchId;
const day = async (back = 0) => (await q("select ((now() at time zone 'Asia/Kolkata')::date - $1::int)::text as d", [back]))[0]!.d as string;
const bill = (qty = 1, pay?: Body) => k.make([k.line(ring, { qty: String(qty) })], pay ? { pay } : {});
const here = async (c: Client = k.owner, branch = main()) => ok(await c.get('/cashbook/here', k.at(branch)));
const drawer = async (branch = main()) => ok(await k.owner.get('/cashbook/drawer', k.at(branch)));
const countNow = async (counted: string, o: Body = {}, c: Client = k.owner, branch = main()) =>
  c.post('/cashbook/counts', { requestKey: randomUUID(), counted, openedAt: (await here(k.owner, branch)).now, ...o }, k.at(branch));
const count = async (counted: string, branch = main()) => ok(await countNow(counted, {}, k.owner, branch), 201);
const money = async (kind: string, amount: string, o: Body = {}, c: Client = k.owner) =>
  c.post('/cashbook/money', { requestKey: randomUUID(), kind, amount, accountId: null, date: await day(), note: 'n', ...o }, k.at());
const move = async (from: Body, to: Body, amount: string, o: Body = {}, c: Client = k.owner) =>
  c.post('/cashbook/moves', { requestKey: randomUUID(), from, to, amount, date: await day(), ...o }, k.at());
const undo = (id: string, o: Body = {}, c: Client = k.owner, branch = main()) =>
  c.post(`/cashbook/lines/${id}/undo`, { requestKey: randomUUID(), reason: 'wrong', ...o }, k.at(branch));
const till = () => ({ branchId: main() });
const toBank = () => ({ accountId: bank });
const search = async (body: Body = {}, c: Client = k.owner, branch = main()) => ok(await c.post('/cashbook/lines/search', body, k.at(branch)));
const balanceOf = async (id: string) => ok(await k.owner.get('/cashbook/banks')).accounts.find((a: Body) => a.id === id)?.balance;
const logged = async () => (await q("select notes from activity_log where type = 'cashbook' order by created_at")).map((r) => r.notes as string);

describe('counting the drawer', () => {
  it('starts with the first count, then says what is missing, and starts the next period with what was there', async () => {
    await bill(); // before the first count: already in the drawer that is counted
    expect(await drawer()).toEqual({ counted: false });
    const first = await count('2000');
    expect([first.no, first.expected, first.counted, first.difference, first.start, first.moved]).toEqual([1, null, '2000.00', '0.00', null, null]);
    expect((await allLines()).at(-1)).toMatchObject({ kind: 'start', amount: '1500.00', period: 0 });
    expect(await drawer()).toMatchObject({ counted: true, start: '2000.00', sums: [], balance: '2000.00', since: first.at });

    await bill(21); // 10,500
    ok(await money('owner_out', '100'), 201);
    expect((await drawer()).sums).toEqual([
      { kind: 'bill', amount: '10500.00' },
      { kind: 'owner_out', amount: '-100.00' },
    ]);
    expect((await drawer()).balance).toBe('12400.00');
    const second = ok(await countNow('12350', { note: 'asked at the counter' }), 201);
    expect([second.start, second.moved, second.expected, second.counted, second.difference, second.note]).toEqual([
      '2000.00', '10400.00', '12400.00', '12350.00', '-50.00', 'asked at the counter',
    ]);
    expect((await allLines()).at(-1)).toMatchObject({ kind: 'count', amount: '-50.00', period: 1 });
    expect(await drawer()).toMatchObject({ start: '12350.00', balance: '12350.00' });
    expect(await logged()).toEqual(['Count 2 of the drawer: 50.00 missing.']);

    const lines = (await allLines()).length;
    expect((await count('12350')).difference).toBe('0.00');
    expect(await allLines()).toHaveLength(lines);
    // A wrong figure is put right by counting again.
    expect((await count('1235')).difference).toBe('-11115.00');
    expect((await count('12350')).difference).toBe('11115.00');
    expect(await inDrawer(main())).toBe('12350.00');
    const list = ok(await k.owner.get('/cashbook/counts', k.at()));
    expect([list.more, list.counts.map((c: Body) => c.no)]).toEqual([false, [5, 4, 3, 2, 1]]);
    const detail = ok(await k.owner.get('/cashbook/counts/2', k.at()));
    expect([detail.start, detail.moved, detail.lines.map((l: Body) => l.kind)]).toEqual(['2000.00', '10400.00', ['count', 'owner_out', 'bill']]);
    // The note once.
    expect(ok(await k.owner.post('/cashbook/counts/3/note', { note: 'later' }, k.at())).laterNote).toBe('later');
    expect(refused(await k.owner.post('/cashbook/counts/3/note', { note: 'again' }, k.at()), 'VALIDATION').message).toMatch(/already/);
  });

  it('names what was saved while the count was open', async () => {
    await count('0');
    const openedAt = (await here()).now;
    const late = await bill();
    ok(await money('loan_in', '20'), 201);
    const result = ok(await k.owner.post('/cashbook/counts', { requestKey: randomUUID(), counted: '0', openedAt }, k.at()), 201);
    expect(result.after.map((l: Body) => [l.kind, l.amount, l.ref])).toEqual([['loan_in', '20.00', null], ['bill', '500.00', late.number]]);
    expect([result.afterSum, result.difference]).toEqual(['520.00', '-520.00']);
  });

  it('puts each line in one period while bills and counts run at once, and counts once per request key', async () => {
    await count('0');
    const openedAt = (await here()).now;
    const body = { requestKey: randomUUID(), counted: '100', openedAt };
    const counts = [body, body, { ...body, requestKey: randomUUID() }, { ...body, requestKey: randomUUID() }];
    await Promise.all([
      ...Array.from({ length: 20 }, () => bill()),
      ...counts.map(async (b) => ok(await k.owner.post('/cashbook/counts', b, k.at()), 201)),
    ]);
    expect(await q('select count(*)::int as n from cash_count')).toEqual([{ n: 4 }]);
    expect(
      await q(`select c.no from cash_count c join cash_count p on p.branch_id = c.branch_id and p.no = c.no - 1
        where p.counted + coalesce((select sum(amount) from cash_line l where l.account_id is null and l.period = c.no - 1), 0) <> c.counted`),
    ).toEqual([]);
    expect(await q("select count(*)::int as n from cash_line where kind = 'bill'")).toEqual([{ n: 20 }]);
  });

  it('keeps the drawer where it was for money recorded as from before the count, and lists it under that count', async () => {
    await count('1000');
    // Tea of 50 was paid and not recorded.
    expect((await count('950')).difference).toBe('-50.00');
    const tea = ok(await money('owner_out', '50', { cash: 'before', note: 'Tea' }), 201);
    expect(tea.lines.map((l: Body) => [l.kind, l.amount])).toEqual([['owner_out', '-50.00'], ['already_counted', '50.00']]);
    expect((await drawer()).balance).toBe('950.00');
    const later = async (no: number) => ok(await k.owner.get(`/cashbook/counts/${no}`, k.at())).later.map((l: Body) => [l.note, l.amount]);
    expect(await later(2)).toEqual([['Tea', '-50.00']]);

    // 5,000 was taken to the bank and not recorded.
    await count('6000');
    await count('1000');
    ok(await move(till(), toBank(), '5000', { cashFrom: 'before' }), 201);
    expect((await drawer()).balance).toBe('1000.00');
    expect(await balanceOf(bank)).toBe('5000.00');
    expect((await logged()).filter((n) => n.includes('before the last count'))).toHaveLength(2);
  });
});

describe('the "Already counted" table, with a real expense', () => {
  it('rows 1 and 2: tea paid and not recorded, recorded two counts later, then cancelled as entered wrong', async () => {
    await count('1000');
    expect((await count('950')).difference).toBe('-50.00');
    await count('950');
    const category = (await q("select id from expense_category where name = 'Other'"))[0]!.id;
    const d = await day();
    const pay = { date: d, parts: [{ way: 'cash', accountId: null, amount: '50' }], cash: 'before' };
    const tea = ok(await k.owner.post('/expenses', { requestKey: randomUUID(), categoryId: category, costDate: d, amount: '50', gst: null, payee: 'Tea', pay }, k.at()), 201);
    expect((await drawer()).balance).toBe('950.00');
    // "Recorded later" names the thing.
    expect(ok(await k.owner.get('/cashbook/counts/3', k.at())).later.map((l: Body) => [l.note, l.amount])).toEqual([['Tea', '-50.00']]);
    ok(await k.owner.post(`/expenses/${tea.id}/cancel`, { requestKey: randomUUID(), version: tea.version, reason: 'x', cashBack: 'wrong' }, k.at()));
    expect((await drawer()).balance).toBe('950.00');
  });
});

describe('money by hand', () => {
  it('records money in and out and moves, warns below zero, and undoes a line once', async () => {
    await count('100');
    expect(ok(await money('other_in', '50'), 201).belowZero).toBe(false);
    const out = ok(await money('owner_out', '500'), 201);
    expect(out.belowZero).toBe(true);
    const id = out.lines[0].id;
    const back = ok(await undo(id), 201);
    expect(back.lines).toMatchObject([{ kind: 'undo', amount: '500.00', undoes: id, note: 'wrong', onDate: await day() }]);
    expect(refused(await undo(id), 'VALIDATION').message).toMatch(/already undone/);
    expect(refused(await undo(back.lines[0].id), 'VALIDATION').message).toMatch(/can't be undone/);

    const moved = ok(await move(till(), toBank(), '150'), 201);
    expect(moved.lines.map((l: Body) => [l.kind, l.amount, l.accountId])).toEqual([['move', '-150.00', null], ['move', '150.00', bank]]);
    const undone = ok(await undo(moved.lines[1].id), 201);
    expect(undone.lines.map((l: Body) => [l.kind, l.amount])).toEqual([['undo', '150.00'], ['undo', '-150.00']]);
    expect([await inDrawer(main()), await balanceOf(bank)]).toEqual(['150.00', '0.00']);
    expect((await search({ kinds: ['move'] })).lines.map((l: Body) => [l.undone, l.canUndo])).toEqual([[true, false], [true, false]]);
    expect((await logged()).filter((n) => n.startsWith('Undid'))).toHaveLength(2);

    // Two drawers: each asked for itself.
    const se = await k.secondBranch();
    await count('0', se);
    ok(await move(till(), { branchId: se }, '40', { cashTo: 'before' }), 201);
    expect([await inDrawer(main()), await inDrawer(se)]).toEqual(['110.00', '0.00']);
  });

  it('asks about cash a count covered before undoing', async () => {
    await count('0');
    const made = ok(await money('owner_in', '10'), 201);
    await count('10');
    expect(refused(await undo(made.lines[0].id), 'CASH_QUESTION').details.lastCountAt).toBeTruthy();
    expect(ok(await undo(made.lines[0].id, { cashBack: 'wrong' }), 201).lines.map((l: Body) => l.kind)).toEqual(['undo', 'already_counted']);
    expect(await inDrawer(main())).toBe('10.00');
    expect((await logged()).at(-1)).toBe("Undid a cash book entry of 10.00. The drawer's balance is unchanged.");
  });

  it('refuses what cannot be, saying what to do', async () => {
    const says = async (r: Promise<Reply>, what: RegExp) => expect(refused(await r, 'VALIDATION').message).toMatch(what);
    await says(money('owner_in', '10', { date: await day(-1) }), /last 30 days/);
    await says(money('owner_in', '10', { date: await day(31) }), /last 30 days/);
    ok(await money('owner_in', '10', { date: await day(30) }), 201);
    await says(money('owner_in', '0'), /above zero/);
    await says(money('other_in', '10', { note: '' }), /note/);
    await says(move(till(), till(), '10'), /different places/);
    await bill();
    await count('600');
    const [billLine] = (await search({ kinds: ['bill'] })).lines;
    const [countLine] = (await search({ kinds: ['start'] })).lines;
    await says(undo(billLine.id), /bill/);
    await says(undo(countLine.id), /Count the drawer again/);
  });

  it('writes one set for a repeated request', async () => {
    const body = { requestKey: randomUUID(), kind: 'owner_in', amount: '10', accountId: null, date: await day() };
    const one = ok(await k.owner.post('/cashbook/money', body, k.at()), 201);
    expect(ok(await k.owner.post('/cashbook/money', body, k.at()), 201)).toEqual(one);
    expect(await allLines()).toHaveLength(1);
  });
});

describe('searching', () => {
  it('gives the days newest first, fifty a page, with the totals of the filter', async () => {
    ok(await money('owner_in', '1000', { date: await day(2) }), 201);
    for (let i = 0; i < 50; i++) ok(await money('owner_out', '1'), 201);
    const page = await search();
    expect([page.lines.length, page.more, page.totalIn, page.totalOut]).toEqual([50, true, '1000.00', '-50.00']);
    const next = await search({ before: page.lines[49].id });
    expect([next.lines.map((l: Body) => l.amount), next.more, next.totalIn]).toEqual([['1000.00'], false, '1000.00']);
    expect((await search({ direction: 'in' })).totalOut).toBe('0.00');
    expect((await search({ from: await day(2), to: await day(1) })).lines).toHaveLength(1);
    expect((await search({ place: 'bank' })).lines).toEqual([]);
    expect((await search({ place: bank })).lines).toEqual([]);
  });
});

describe('bank accounts', () => {
  const account = async (name: string) => ok(await k.owner.post('/bank-accounts', { name }), 201).id as string;
  const patch = (id: string, body: Body) => k.owner.patch(`/bank-accounts/${id}`, body);
  const check = async (shown: string) => ok(await k.owner.post(`/cashbook/banks/${bank}/checks`, { requestKey: randomUUID(), shown }, k.at()), 201);
  const record = (id: string) => k.owner.post(`/cashbook/checks/${id}/difference`, { requestKey: randomUUID(), note: 'fees' }, k.at());

  it('starts with the first check, then records a difference once', async () => {
    await bill(1, { upi: '500.00' });
    const first = await check('1200');
    expect([first.check.book, first.check.difference, first.balance]).toEqual([null, null, '1200.00']);
    expect((await allLines()).at(-1)).toMatchObject({ kind: 'start', amount: '700.00', account_id: bank });
    refused(await record(first.check.id), 'VALIDATION');
    const second = await check('1180.50');
    expect([second.check.book, second.check.difference, second.check.recorded, second.balance]).toEqual(['1200.00', '-19.50', false, '1200.00']);
    const done = ok(await record(second.check.id), 201);
    expect([done.balance, done.check.recorded]).toEqual(['1180.50', true]);
    expect(refused(await record(second.check.id), 'VALIDATION').message).toMatch(/already/);
    const third = await check('-5');
    await check('0');
    expect(refused(await record(third.check.id), 'VALIDATION').message).toMatch(/newer/);
    expect(ok(await k.owner.get('/cashbook/banks')).accounts).toMatchObject([{ id: bank, name: 'Bank', balance: '1180.50', lastCheck: { shown: '0.00' } }]);
  });

  it('is put away only when unused and empty, and is listed again when a late line reaches it', async () => {
    const paytm = await account('Paytm');
    refused(await k.owner.post('/bank-accounts', { name: 'paytm' }), 'LIST_NAME_TAKEN');
    expect(refused(await patch(bank, { archived: true }), 'IN_USE').message).toMatch(/branch still uses/);
    const byUpi = await bill(1, { upi: '500.00' });
    ok(await k.owner.patch(`/branches/${main()}`, { upiAccountId: paytm, cardAccountId: paytm }));
    expect(ok(await k.owner.get('/bank-accounts')).branches).toEqual([{ id: main(), name: 'Main', upiAccountId: paytm, cardAccountId: paytm }]);
    expect(refused(await patch(bank, { archived: true }), 'IN_USE').message).toMatch(/money/);
    ok(await move(toBank(), { accountId: paytm }, '500'), 201);
    ok(await patch(bank, { archived: true }));
    const ids = async () => (await here()).accounts.map((a: Body) => a.id);
    expect(await ids()).toEqual([paytm]);
    refused(await k.owner.patch(`/branches/${main()}`, { upiAccountId: bank }), 'VALIDATION');
    expect(refused(await money('owner_in', '1', { accountId: bank }), 'VALIDATION').message).toMatch(/put away/);
    // The bill's UPI goes back out of the account it went into.
    const seen = ok(await k.owner.get(`/bills/${byUpi.id}/cancel`, k.at()));
    ok(await k.owner.post(`/bills/${byUpi.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'upi', seenGiveBack: seen.giveBack }, k.at()));
    expect(await ids()).toEqual([bank, paytm]);
    expect(await balanceOf(bank)).toBe('-500.00');
    ok(await patch(bank, { name: 'Old bank' }));
    expect((await q("select count(*)::int as n from activity_log where notes like '%bank account%'"))[0]!.n).toBe(3);
  });
});

describe('rights', () => {
  it('lets each right do its part, refuses the rest, and keeps a closed branch for the Owner', async () => {
    await count('0');
    const made = ok(await money('owner_in', '10'), 201);
    const d = await day();
    const calls: [PermissionKey, (c: Client) => Promise<Reply>][] = [
      ['cashbook.view', (c) => c.get('/cashbook/drawer', k.at())],
      ['cashbook.close', (c) => c.post('/cashbook/counts', { requestKey: randomUUID(), counted: '10', openedAt: new Date().toISOString() }, k.at())],
      ['cashbook.entry', (c) => c.post('/cashbook/money', { requestKey: randomUUID(), kind: 'owner_in', amount: '1', accountId: null, date: d }, k.at())],
      ['cashbook.entry', (c) => c.post('/cashbook/moves', { requestKey: randomUUID(), from: till(), to: toBank(), amount: '1', date: d }, k.at())],
      ['cashbook.entry', (c) => undo(made.lines[0].id, { cashBack: 'now' }, c)],
      ['cashbook.bank', (c) => c.get('/cashbook/banks')],
      ['cashbook.bank', (c) => c.post(`/cashbook/banks/${bank}/checks`, { requestKey: randomUUID(), shown: '1' }, k.at())],
      ['store.settings', (c) => c.get('/bank-accounts')],
      ['store.settings', (c) => c.post('/bank-accounts', { name: 'X' })],
      ['store.settings', (c) => c.patch(`/branches/${main()}`, { upiAccountId: bank })],
    ];
    const nobody = await k.staff('nobody', []);
    for (const [i, [right, call]] of calls.entries()) {
      refused(await call(nobody), 'FORBIDDEN');
      const reply = await call(await k.staff(`user${i}`, [right]));
      expect(reply.statusCode, `${right}: ${reply.body}`).toBeLessThan(300);
    }
    for (const url of ['/cashbook/here', '/cashbook/counts']) refused(await nobody.get(url, k.at()), 'FORBIDDEN');
    refused(await nobody.post('/cashbook/lines/search', {}, k.at()), 'FORBIDDEN');
    // Whoever pays money out or takes it in needs the accounts and the last count for the form.
    for (const [i, right] of (['credit.receive', 'expense.create', 'salary.pay', 'advance.approve', 'purchases.pay', 'purchases.return'] as const).entries()) await here(await k.staff(`helper${i}`, [right]));
    expect((await here()).waitingExpenses).toBe(0);
    const clerk = await k.staff('clerk', ['cashbook.entry', 'cashbook.close', 'cashbook.view']);
    expect((await here(clerk)).waitingExpenses).toBeUndefined();
    await q('update branch set is_open = false');
    refused(await money('owner_in', '1', {}, clerk), 'BRANCH_CLOSED');
    refused(await countNow('1', {}, clerk), 'BRANCH_CLOSED');
    ok(await clerk.get('/cashbook/drawer', k.at()));
    ok(await money('owner_in', '1'), 201);
  });

  it('shows bank lines of other branches and account balances only with cashbook.bank', async () => {
    const se = await k.secondBranch();
    const made = ok(await k.owner.post('/cashbook/money', { requestKey: randomUUID(), kind: 'owner_in', amount: '7', accountId: bank, date: await day() }, k.at(se)), 201);
    const viewer = await k.staff('viewer', ['cashbook.view', 'cashbook.entry']);
    expect((await search({}, viewer)).lines).toEqual([]);
    refused(await undo(made.lines[0].id, {}, viewer), 'NOT_FOUND');
    // Another branch's drawer is not theirs to move to.
    refused(await move(till(), { branchId: se }, '1', {}, viewer), 'NOT_FOUND');
    const banker = await k.staff('banker', ['cashbook.bank']);
    ok(await money('owner_in', '3'), 201);
    expect((await search({}, banker)).lines.map((l: Body) => [l.amount, l.accountId])).toEqual([['7.00', bank]]);
    // Below zero, but not told to who may not see the balance.
    const entry = await k.staff('entry', ['cashbook.entry']);
    expect(ok(await money('owner_out', '100', { accountId: bank }, entry), 201).belowZero).toBe(false);
  });

  it('tells whoever only counts nothing of what should be there', async () => {
    await count('100');
    await bill();
    const counter = await k.staff('counter', ['cashbook.close']);
    const seen = await here(counter);
    expect(Object.keys(seen).sort()).toEqual(['accounts', 'cardAccountId', 'lastCountAt', 'now', 'today', 'upiAccountId']);
    expect(Object.keys(seen.accounts[0]).sort()).toEqual(['archived', 'id', 'name']);
    refused(await counter.get('/cashbook/drawer', k.at()), 'FORBIDDEN');
    refused(await counter.post('/cashbook/lines/search', {}, k.at()), 'FORBIDDEN');
    refused(await counter.post('/expenses/search', {}, k.at()), 'FORBIDDEN');
    refused(await counter.get('/expenses/payees', k.at()), 'FORBIDDEN');
    expect(ok(await counter.get('/cashbook/counts', k.at())).counts).toEqual([]);
    refused(await counter.get('/cashbook/counts/1', k.at()), 'NOT_FOUND');
    refused(await counter.post('/cashbook/counts/1/note', { note: 'x' }, k.at()), 'NOT_FOUND');
    for (const body of [{}, { requestKey: randomUUID(), counted: '-1', openedAt: seen.now }]) {
      const reply = await counter.post('/cashbook/counts', body, k.at());
      refused(reply, 'VALIDATION');
      expect(reply.body.replace(/"requestId":"[^"]*"/, '')).not.toMatch(/600|500/);
    }
    const own = ok(await countNow('590', {}, counter), 201);
    expect([own.expected, own.difference, own.mine]).toEqual(['600.00', '-10.00', true]);
    expect(ok(await counter.get('/cashbook/counts', k.at())).counts.map((c: Body) => c.no)).toEqual([2]);
    expect(ok(await counter.get('/cashbook/counts/2', k.at())).lines).toBeUndefined();
    ok(await counter.post('/cashbook/counts/2/note', { note: 'x' }, k.at()));
  });
});

describe('after the final review', () => {
  it('keeps the lines of a bank check from whoever may not see the balance, in the list, totals and pages', async () => {
    const check = async (shown: string) => ok(await k.owner.post(`/cashbook/banks/${bank}/checks`, { requestKey: randomUUID(), shown }, k.at()), 201);
    await check('485000');
    const second = await check('485010');
    ok(await k.owner.post(`/cashbook/checks/${second.check.id}/difference`, { requestKey: randomUUID() }, k.at()), 201);
    ok(await money('owner_out', '5', { accountId: bank }), 201);
    const viewer = await k.staff('viewer', ['cashbook.view']);
    for (const filter of [{}, { place: 'bank' }, { place: bank }]) {
      const seen = await search(filter, viewer);
      expect([seen.lines.map((l: Body) => l.kind), seen.totalIn, seen.totalOut]).toEqual([['owner_out'], '0.00', '-5.00']);
    }
    const all = await search();
    expect(all.lines.map((l: Body) => l.kind).sort()).toEqual(['bank_difference', 'owner_out', 'start']);
    const start = all.lines.find((l: Body) => l.kind === 'start');
    refused(await viewer.post('/cashbook/lines/search', { before: start.id }, k.at()), 'VALIDATION');
    expect((await logged()).join(' ')).not.toContain('10.00');
  });

  it('asks again when the drawer was counted after the form was opened', async () => {
    const opened = async () => (await here()).lastCountAt as string | null;
    const never = await opened();
    await count('1000');
    const asked = refused(await money('owner_out', '50', { lastCountAt: never }), 'CASH_QUESTION');
    const first = await opened();
    expect(asked.details.lastCountAt).toBe(first);
    const body = { requestKey: randomUUID(), kind: 'owner_out', amount: '50', accountId: null, date: await day(), lastCountAt: first };
    const saved = ok(await k.owner.post('/cashbook/money', body, k.at()), 201);
    await count('950');
    expect(ok(await k.owner.post('/cashbook/money', body, k.at()), 201)).toEqual(saved); // the same key, the first answer
    // An answer given for the count before is asked again.
    refused(await money('owner_out', '1', { lastCountAt: first, cash: 'before' }), 'CASH_QUESTION');
    ok(await money('owner_out', '1', { lastCountAt: await opened(), cash: 'before' }), 201);
    refused(await move(till(), toBank(), '1', { lastCountAt: first }), 'CASH_QUESTION');
    ok(await move(toBank(), { accountId: ok(await k.owner.post('/bank-accounts', { name: 'B2' }), 201).id }, '1', { lastCountAt: first }), 201);
    ok(await money('owner_out', '1', { accountId: bank, lastCountAt: first }), 201); // no cash, nothing to ask
    const id = await k.customerRow();
    ok(await k.account(id, 'opening', { amount: '10', date: await day() }));
    refused(await k.account(id, 'payments', { amount: '1', method: 'cash', lastCountAt: first }), 'CASH_QUESTION');
    ok(await k.account(id, 'payments', { amount: '1', method: 'upi', lastCountAt: first }));
    ok(await k.account(id, 'payments', { amount: '1', method: 'cash', lastCountAt: await opened() }));
  });

  it('refuses a count that waited while its branch was archived', async () => {
    const se = await k.secondBranch();
    const held = await holdTransaction([
      ['select 1 from branch where id = $1 for update', [se]],
      ['update branch set archived_at = now() where id = $1', [se]],
    ]);
    const sent = countNow('0', {}, k.owner, se);
    await untilBlocked(1);
    await held.commit();
    refused(await sent, 'BRANCH_NOT_ALLOWED');
    expect(await q('select 1 from cash_count where branch_id = $1', [se])).toEqual([]);
  });

  it("offers no undo of a move whose other drawer isn't the person's", async () => {
    const se = await k.secondBranch();
    ok(await move(till(), { branchId: se }, '5'), 201);
    const viewer = await k.staff('viewer', ['cashbook.view', 'cashbook.entry']);
    expect((await search({}, viewer)).lines.map((l: Body) => l.canUndo)).toEqual([false]);
    expect((await search()).lines.map((l: Body) => l.canUndo)).toEqual([true]);
  });

  it('names the branch that still uses an account', async () => {
    expect(refused(await k.owner.patch(`/bank-accounts/${bank}`, { archived: true }), 'IN_USE').message).toContain('Main');
    const se = await k.secondBranch();
    const id = ok(await k.owner.post('/bank-accounts', { name: 'Paytm' }), 201).id;
    ok(await k.owner.patch(`/branches/${se}`, { upiAccountId: id }));
    ok(await k.owner.post(`/branches/${se}/archive`, { archived: true }));
    expect(refused(await k.owner.patch(`/bank-accounts/${id}`, { archived: true }), 'IN_USE').message).toContain('archived Second branch');
  });
});

describe('the balance of each line, and the figures of the page', () => {
  it('gives every line the balance of its place, whatever the filter', async () => {
    await bill(); // 500, before the first count
    expect((await search()).lines.map((l: Body) => l.balance)).toEqual([null]);
    await count('2000');
    ok(await money('owner_out', '100'), 201);
    await bill(21); // 10,500
    ok(await money('owner_in', '30', { date: await day(1) }), 201); // dated yesterday, recorded last
    const lines = (await search()).lines;
    expect(lines[0].balance).toBe((await drawer()).balance);
    expect(lines.slice(3).map((l: Body) => l.balance)).toEqual([null, null]); // the bill and the money before the start
    for (const [i, line] of lines.entries()) {
      const older = lines[i + 1];
      if (older && older.balance !== null) expect(Number(line.balance)).toBeCloseTo(Number(older.balance) + Number(line.amount), 2);
    }
    expect((await search({ direction: 'out' })).lines.map((l: Body) => [l.kind, l.balance])).toEqual([['owner_out', lines[1].balance]]);
    expect((await search({ before: lines[1].id })).lines.map((l: Body) => l.balance)).toEqual(lines.slice(2).map((l: Body) => l.balance));
  });

  it("gives an account's balance only with cashbook.bank", async () => {
    ok(await k.owner.post(`/cashbook/banks/${bank}/checks`, { requestKey: randomUUID(), shown: '1200' }, k.at()), 201);
    ok(await move(till(), toBank(), '300'), 201);
    const se = await k.secondBranch();
    ok(await k.owner.post('/cashbook/money', { requestKey: randomUUID(), kind: 'owner_in', amount: '7', accountId: bank, date: await day() }, k.at(se)), 201);
    const seen = (await search({ place: bank })).lines;
    expect(seen.map((l: Body) => [l.kind, l.balance])).toEqual([['owner_in', '1507.00'], ['move', '1500.00'], ['start', '1200.00']]);
    expect(seen[0].balance).toBe(await balanceOf(bank));
    const viewer = await k.staff('viewer', ['cashbook.view']);
    const mine = (await search({}, viewer)).lines.filter((l: Body) => l.accountId === bank);
    expect(mine.map((l: Body) => [l.kind, l.balance])).toEqual([['move', null]]);
  });

  it('sums sales and expenses of the dates, not of the other filters', async () => {
    await bill(1, { cash: '300.00', upi: '200.00' });
    const gone = await bill(1, { upi: '500.00' });
    const seen = ok(await k.owner.get(`/bills/${gone.id}/cancel`, k.at()));
    ok(await k.owner.post(`/bills/${gone.id}/cancel`, { requestKey: randomUUID(), reason: 'x', money: 'give_back', method: 'upi', seenGiveBack: seen.giveBack }, k.at()));
    const category = (await q("select id from expense_category where name = 'Other'"))[0]!.id;
    const d = await day();
    ok(await k.owner.post('/expenses', { requestKey: randomUUID(), categoryId: category, costDate: d, amount: '75', gst: null, payee: 'Tea', pay: { date: d, parts: [{ way: 'cash', accountId: null, amount: '75' }] } }, k.at()), 201);
    ok(await money('owner_in', '40'), 201);

    expect([(await search()).sales, (await search()).expenses]).toEqual(['500.00', '75.00']);
    expect((await search({ kinds: ['owner_in'], place: 'drawer', direction: 'in' })).sales).toBe('500.00');
    expect([(await search({ to: await day(1) })).sales, (await search({ to: await day(1) })).expenses]).toEqual(['0.00', '0.00']);
    expect((await search({ from: await day() })).sales).toBe('500.00');
    expect((await search({}, k.owner, await k.secondBranch())).sales).toBe('0.00');
    const viewer = await k.staff('viewer', ['cashbook.view']);
    expect([(await search({}, viewer)).sales, (await search({}, viewer)).expenses]).toEqual(['500.00', '75.00']);
    const banker = await k.staff('banker', ['cashbook.bank']);
    expect([(await search({}, banker)).sales, (await search({}, banker)).expenses]).toEqual([null, null]);
  });
});
