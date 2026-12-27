import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import { todayIn } from '../src/shared/stock-rules.ts';
import { asSuperuser, loginAs, resetDb, seedShop, seedStaff, type Client, type Reply } from './helpers.ts';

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
let second = '';
let third = '';
beforeEach(async () => {
  await resetDb();
  shop = await seedShop('acme');
  owner = await loginAs(app, 'acme', 'owner');
  second = await addBranch('Second', 'SD');
  third = await addBranch('Third', 'TD');
});

const addBranch = async (name: string, code: string) =>
  (await asSuperuser('insert into branch (shop_id, name, code) values ($1, $2, $3) returning id', [shop.shopId, name, code]))[0]!.id as string;
const at = (branchId = shop.branchId) => ({ 'x-branch-id': branchId });
function body(r: Reply, status = 200): any {
  expect(r.statusCode, r.body).toBe(status);
  return r.body ? JSON.parse(r.body) : {};
}
const error = (r: Reply) => JSON.parse(r.body).error;
const today = () => todayIn('Asia/Kolkata');
const tomorrow = () => new Date(Date.parse(today()) + 86_400_000).toISOString().slice(0, 10);

async function seedPerson(name: string, o: { branchId?: string; from?: string; to?: string | null; monthly?: string; daily?: string; daysOff?: number } = {}) {
  const [{ id }] = await asSuperuser('insert into person (shop_id, branch_id, name) values ($1, $2, $3) returning id', [shop.shopId, o.branchId ?? shop.branchId, name]);
  await asSuperuser('insert into person_stint (shop_id, person_id, from_day, to_day) values ($1, $2, $3, $4)', [shop.shopId, id, o.from ?? '2026-01-01', o.to ?? null]);
  const amount = o.monthly ?? o.daily;
  if (amount) {
    await asSuperuser(
      "insert into pay_rate (shop_id, person_id, from_day, kind, amount, days_off, holidays_paid, actor_name) values ($1, $2, $3, $4, $5, $6, true, 'Owner')",
      [shop.shopId, id, o.from ?? '2026-01-01', o.monthly ? 'monthly' : 'daily', amount, o.daysOff ?? 0],
    );
  }
  return id as string;
}
const staff = async (userId: string, perms: PermissionKey[], branchIds = [shop.branchId]) => {
  await seedStaff(shop.shopId, { userId, name: userId, perms, branchIds });
  return loginAs(app, 'acme', userId);
};

const day = async (date: string, branchId = shop.branchId, c = owner) => body(await c.get(`/attendance/day?date=${date}`, at(branchId)));
type Was = { mark: string; note: string } | null;
const put = (date: string, personId: string, mark: string | null, was: Was, o: { note?: string; branchId?: string; c?: Client } = {}) =>
  (o.c ?? owner).put('/attendance/day', { date, marks: [{ personId, mark, note: o.note ?? '', was }] }, at(o.branchId ?? shop.branchId));
const fill = (date: string, mark: string, branchId = shop.branchId, c = owner) => c.post('/attendance/fill', { date, mark }, at(branchId));
const was = (mark: string, note = ''): Was => ({ mark, note });
const logs = async () => (await asSuperuser("select notes from activity_log where shop_id = $1 and type = 'staff' order by created_at", [shop.shopId])).map((r) => r.notes);
const D = '2026-01-05';

describe('marking a day', () => {
  it('fill marks only those without a mark, of this branch and on the staff that day, and answers how many', async () => {
    const ravi = await seedPerson('Ravi');
    await seedPerson('Sunita');
    await seedPerson('Gone', { to: '2026-01-02' });
    await seedPerson('Later', { from: '2026-02-01' });
    await seedPerson('Elsewhere', { branchId: second });
    body(await put(D, ravi, 'off', null));

    expect(body(await fill(D, 'present'))).toEqual({ marked: 1 });
    expect(body(await fill(D, 'holiday'))).toEqual({ marked: 0 });

    const d = await day(D);
    expect(d.notMarked).toBe(0);
    expect(d.people.map((p: any) => [p.name, p.mark, p.by, p.changed])).toEqual([
      ['Ravi', 'off', 'Owner', false],
      ['Sunita', 'present', 'Owner', false],
    ]);
    expect((await day(D, second)).notMarked).toBe(1);
  });

  it("refuses a future day, one before the first and one after the last, and saves a request's marks together or not at all", async () => {
    const ravi = await seedPerson('Ravi', { from: '2026-01-02', to: '2026-01-10' });
    const sunita = await seedPerson('Sunita');
    for (const date of ['2026-01-01', '2026-01-11']) expect(error(await put(date, ravi, 'present', null)).code).toBe('VALIDATION');
    expect(error(await put(tomorrow(), sunita, 'present', null)).message).toBe('You can mark today or an earlier day.');
    expect(error(await fill(tomorrow(), 'present')).code).toBe('VALIDATION');
    const both = { date: '2026-01-11', marks: [sunita, ravi].map((personId) => ({ personId, mark: 'present', was: null })) };
    expect(error(await owner.put('/attendance/day', both, at())).message).toBe("Ravi wasn't on the staff on 11 Jan 2026.");
    expect(await asSuperuser('select 1 from attendance')).toEqual([]);
    body(await put(today(), sunita, 'present', null));
  });

  it('works while the branch is closed', async () => {
    const ravi = await seedPerson('Ravi');
    await seedPerson('Sunita');
    await asSuperuser('update branch set is_open = false where id = $1', [shop.branchId]);
    const c = await staff('clerk', ['attendance.view', 'attendance.edit']);
    body(await put(D, ravi, 'holiday', null, { c }));
    expect(body(await fill(D, 'holiday', shop.branchId, c))).toEqual({ marked: 1 });
  });

  it("lets another branch mark a person, their own branch change it, and a third not; only the names of others are given", async () => {
    const ravi = await seedPerson('Ravi', { monthly: '12345.67', daysOff: 4 });
    await seedPerson('Sunita');
    await seedPerson('Gone', { to: '2026-01-02' });

    const others = body(await owner.get('/attendance/others?search=rav', at(second)));
    expect(others).toEqual({ people: [{ id: ravi, name: 'Ravi', home: { branchId: shop.branchId, name: 'Main' } }] });

    body(await put(D, ravi, 'present', null, { branchId: second }));
    const there = await day(D, second);
    expect(there.notMarked).toBe(0);
    expect(there.people).toEqual([
      { id: ravi, name: 'Ravi', kind: null, home: { branchId: shop.branchId, name: 'Main' }, mark: 'present', note: '', by: 'Owner', markedIn: null, changed: false, mayChange: true },
    ]);
    const home = await day(D);
    expect(home.people.find((p: any) => p.id === ravi)).toMatchObject({ markedIn: { branchId: second, name: 'Second' }, mayChange: true });

    // The third branch is told who marked it, but not what.
    const refused = await put(D, ravi, 'off', null, { branchId: third });
    expect(error(refused)).toMatchObject({ code: 'FORBIDDEN', message: 'Ravi is already marked for this day by Second. Only Second or their own branch can change it.' });
    expect(error(refused).details).toBeUndefined();
    expect((await day(D, third)).people).toEqual([]);

    body(await put(D, ravi, 'half', was('present')));
    expect((await day(D)).people.find((p: any) => p.id === ravi)).toMatchObject({ mark: 'half', markedIn: null, changed: true });
    expect(error(await put(D, ravi, 'present', was('half'), { branchId: second })).code).toBe('FORBIDDEN');
  });

  it('gives the second of two people the new state, for the mark and for the note', async () => {
    const ravi = await seedPerson('Ravi');
    const sunita = await seedPerson('Sunita');
    body(await put(D, ravi, 'present', null));
    body(await put(D, ravi, 'half', was('present'), { note: 'left early' }));

    const marks = [
      { personId: sunita, mark: 'present', was: null },
      { personId: ravi, mark: 'off', was: was('present') },
    ];
    const late = await owner.put('/attendance/day', { date: D, marks }, at());
    expect(late.statusCode).toBe(409);
    expect(error(late).code).toBe('ATTENDANCE_CHANGED');
    expect(error(late).details.rows).toMatchObject([{ id: ravi, mark: 'half', note: 'left early', by: 'Owner' }]);
    expect(error(await put(D, ravi, 'half', was('half'), { note: 'new' })).code).toBe('ATTENDANCE_CHANGED');
    expect((await day(D)).people.map((p: any) => p.mark)).toEqual(['half', null]);
  });

  it('counts a mark that is already as sent as saved, whatever the screen had', async () => {
    const ravi = await seedPerson('Ravi');
    body(await put(D, ravi, 'present', null));
    body(await put(D, ravi, 'present', null));
    body(await put(D, ravi, 'off', was('present'), { note: 'ill' }));
    body(await put(D, ravi, 'off', was('present'), { note: 'ill' }));
    body(await put(D, ravi, null, was('off', 'ill')));
    body(await put(D, ravi, null, was('off', 'ill')));
    expect(await logs()).toHaveLength(2);
  });

  it('logs a change and a clearing with the old and the new mark, not a first mark or a repeat', async () => {
    const ravi = await seedPerson('Ravi');
    body(await put(D, ravi, 'present', null));
    body(await put(D, ravi, 'present', was('present')));
    body(await put(D, ravi, 'present', was('present'), { note: 'came late' }));
    expect(await logs()).toEqual([]);
    expect((await day(D)).people[0]).toMatchObject({ note: 'came late', changed: false });

    body(await put(D, ravi, 'off', was('present', 'came late')));
    body(await put(D, ravi, null, was('off')));
    body(await put(D, ravi, null, null));
    expect(await logs()).toEqual([
      'Changed the attendance of Ravi on 5 Jan 2026 from Present to Day off.',
      'Cleared the attendance of Ravi on 5 Jan 2026. It was Day off.',
    ]);
    expect((await day(D)).people[0]).toMatchObject({ mark: null, by: null, note: '' });
  });
});

describe('reading attendance', () => {
  it('shows a month by day with totals and days off, and no amount of pay', async () => {
    const ravi = await seedPerson('Ravi', { monthly: '12345.67', daysOff: 4, from: '2026-11-21' });
    const imran = await seedPerson('Imran', { daily: '765.43' });
    await seedPerson('New', { from: '2026-12-01' });
    body(await put('2026-11-21', ravi, 'off', null));
    body(await put('2026-11-22', ravi, 'off', null));
    body(await put('2026-11-23', ravi, 'half', null));
    body(await put('2026-11-23', imran, 'present', null, { branchId: second }));

    const d = await owner.get('/attendance/day?date=2026-11-23', at());
    // 10 of 30 days: 4 paid days off become 1½.
    expect(body(d).people.map((p: any) => [p.name, p.kind, p.daysOff])).toEqual([
      ['Imran', 'daily', undefined],
      ['Ravi', 'monthly', { used: '2.5', paid: '1.5' }],
    ]);

    const m = await owner.get('/attendance/month?month=2026-11', at());
    const month = body(m);
    expect(month.people.map((p: any) => p.name)).toEqual(['Imran', 'Ravi']);
    expect(month.people[1]).toMatchObject({
      stretches: [{ from: '2026-11-21', to: null }],
      totals: { present: 0, half: 1, off: 2, holiday: 0 },
      daysOff: { used: '2.5', paid: '1.5' },
    });
    expect(month.people[1].days.map((x: any) => [x.date, x.mark])).toEqual([['2026-11-21', 'off'], ['2026-11-22', 'off'], ['2026-11-23', 'half']]);
    expect(month.people[0].days).toEqual([
      { date: '2026-11-23', mark: 'present', note: '', by: 'Owner', markedIn: { branchId: second, name: 'Second' }, changed: false },
    ]);

    const one = await owner.get(`/attendance/person/${ravi}?month=2026-11`);
    expect(body(one)).toEqual({ month: '2026-11', person: month.people[1] });
    for (const r of [d, m, one]) expect(r.body).not.toMatch(/12345|765\.43/);
  });

  it('lists others who were on the staff on the asked day', async () => {
    await seedPerson('Left', { to: '2026-01-05' });
    await seedPerson('Joined', { from: today() });
    const names = async (query: string) => body(await owner.get(`/attendance/others${query}`, at(second))).people.map((p: any) => p.name);
    expect(await names('?date=2026-01-05')).toEqual(['Left']);
    expect(await names('')).toEqual(['Joined']);
  });

  it('needs attendance.view to read and attendance.edit to write, and shows a person only to their branches', async () => {
    const ravi = await seedPerson('Ravi');
    const none = await staff('none', ['staff.manage']);
    const viewer = await staff('viewer', ['attendance.view']);
    const away = await staff('away', ['attendance.view'], [second]);
    for (const url of ['/attendance/day', '/attendance/month?month=2026-01', `/attendance/person/${ravi}?month=2026-01`]) {
      expect((await none.get(url, at())).statusCode).toBe(403);
      body(await viewer.get(url, at()));
    }
    expect((await put(D, ravi, 'present', null, { c: viewer })).statusCode).toBe(403);
    expect((await fill(D, 'present', shop.branchId, viewer)).statusCode).toBe(403);
    expect((await viewer.get('/attendance/others', at())).statusCode).toBe(403);
    const editor = await staff('editor', ['attendance.edit']);
    expect((await put(D, ravi, 'present', null, { c: editor })).statusCode).toBe(403);
    expect((await fill(D, 'present', shop.branchId, editor)).statusCode).toBe(403);
    expect((await away.get(`/attendance/person/${ravi}?month=2026-01`)).statusCode).toBe(404);
  });

  it('answers a month of 200 people with three years of marks within 500 ms', async () => {
    await asSuperuser("insert into person (shop_id, branch_id, name) select $1, $2, 'Person ' || n from generate_series(1, 200) n", [shop.shopId, shop.branchId]);
    await asSuperuser("insert into person_stint (shop_id, person_id, from_day) select shop_id, id, '2024-01-01' from person", []);
    await asSuperuser(
      "insert into pay_rate (shop_id, person_id, from_day, kind, amount, days_off, holidays_paid, actor_name) select shop_id, id, '2024-01-01', 'monthly', 12000, 4, true, 'Owner' from person",
    );
    await asSuperuser(
      "insert into attendance (shop_id, person_id, day, branch_id, mark, actor_name) select p.shop_id, p.id, d::date, p.branch_id, 'present', 'Owner' from person p, generate_series('2024-01-01'::date, '2026-12-25'::date, '1 day') d",
    );
    await asSuperuser('analyze');
    const started = performance.now();
    const r = await owner.get('/attendance/month?month=2026-11', at());
    const ms = Math.round(performance.now() - started);
    console.log(`attendance month, 200 people: ${ms} ms`);
    expect(body(r).people).toHaveLength(200);
    expect(ms).toBeLessThan(500);
  });
});
