import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { closeDb } from '../src/db/client.ts';
import { billShop, ok, q } from './bill-kit.ts';
import { loginAs } from './helpers.ts';
afterAll(async () => { await closeDb(); });
it('serves', async () => {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now - 75 * 86_400_000);
  const app = await buildApp();
  const k = await billShop(app);
  const cats = [] as string[];
  for (const [i, n] of ['Breads and rolls', 'Cakes', 'Biscuits', 'Drinks', 'Namkeen', 'Sweets', 'Gifts'].entries())
    cats.push((await q('insert into category (shop_id, name, sort_order) values ($1, $2, $3) returning id', [k.shop.shopId, n, i]))[0]!.id as string);
  const items = [];
  for (const [i, c] of cats.entries()) items.push(await k.item(`Item ${i + 1} of the long names`, { price: String(900 - i * 110), stock: '5000', categoryId: c, variant: { costPrice: String(500 - i * 60) } }));
  for (const n of ['Milk bread', 'Rusk', 'Cold coffee']) await k.item(n, { price: '45', stock: '2', categoryId: cats[0] });
  let r = 7;
  const rnd = (n: number) => ((r = (r * 48271) % 2147483647) % n);
  for (let d = 75; d >= 0; d--) {
    if (d % 11 === 5) continue;
    vi.setSystemTime(now - d * 86_400_000);
    const c = await loginAs(app, 'acme', 'owner');
    for (let b = 0; b < (d % 7 === 0 && d < 15 ? 14 : 2); b++) {
      const lines = Array.from({ length: 1 + rnd(3) }, () => k.line(items[Math.min(rnd(7), rnd(9))]!, { qty: String(1 + rnd(12)) }));
      const seen = new Map(lines.map((l) => [l.variantId, l]));
      const body = k.billBody([...seen.values()], { customer: k.person(`98765432${10 + rnd(12)}`, `Asha ${rnd(12)}`) });
      const total = body.seenTotal as string;
      const way = ['cash', 'upi', 'card', 'udhaar'][rnd(4)]!;
      ok(await c.post('/bills', { ...body, payments: { [way]: total } }, k.at()), 201);
    }
  }
  vi.useRealTimers();
  // Hours of the day for the charts: 9 to 17, today only what is past.
  await q(`update bill b set created_at = least(((b.bill_date + time '09:00' + (('x' || substr(md5(b.id::text), 1, 6))::bit(24)::int % 32400) * interval '1 second') at time zone 'Asia/Kolkata'), b.created_at)`);
  await q("update cash_line set created_at = created_at - interval '2 days'");
  const owner = await loginAs(app, 'acme', 'owner');
  const today = (await q("select (now() at time zone 'Asia/Kolkata')::date::text as d"))[0]!.d as string;
  for (const [n, amount] of [['Rent', '12000'], ['Electricity', '3400'], ['Tea', '900']] as const) {
    const c = (await q('select id from expense_category where name ilike $1 limit 1', [`%${n}%`]))[0];
    if (!c) continue;
    const r = await owner.post('/expenses', { requestKey: randomUUID(), categoryId: c.id, costDate: today, amount, gst: null, pay: { date: today, parts: [{ way: 'upi', accountId: null, amount }] } }, k.at());
    console.log(n, r.statusCode, r.statusCode === 201 ? '' : r.body);
  }
  for (const n of ['ravi', 'meena', 'sunil']) await k.staff(n, []);
  console.log('fill', (await owner.post('/attendance/fill', { date: today, mark: 'present' }, k.at())).body);
  await k.staff('newone', []);
  await app.listen({ port: 4731, host: '127.0.0.1' });
  console.log('READY');
  while (!existsSync(process.env.STOP_FILE!)) await new Promise((r) => setTimeout(r, 500));
  await app.close();
}, 3_600_000);
