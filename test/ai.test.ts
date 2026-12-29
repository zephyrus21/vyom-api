// Vyom AI against a stand-in for Claude on this machine: nothing is sent out. The stand-in plays the replies it is given
// and keeps what it was asked, so the tests see exactly what would leave the shop.
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.ts';
import type { PermissionKey } from '../src/shared/permissions.ts';
import type { Client } from './helpers.ts';
import type { Kit } from './bill-kit.ts';

type Block = { text: string } | { tool: string; input: unknown };
type Turn = { blocks: Block[]; stop?: string } | { status: number; type: string } | { hang: string };
let turns: Turn[] = [];
let asked: any[] = [];
let dropped = 0;

const send = (res: ServerResponse, type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const claude = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  asked.push(JSON.parse(body));
  const turn = turns.shift() ?? { blocks: [{ text: 'Nothing more.' }] };
  if ('status' in turn) {
    res.writeHead(turn.status, { 'content-type': 'application/json', 'x-should-retry': 'false' });
    return res.end(JSON.stringify({ type: 'error', error: { type: turn.type, message: 'secret detail' } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send(res, 'message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  const blocks = 'hang' in turn ? [{ text: turn.hang }] : turn.blocks;
  blocks.forEach((b, index) => {
    const isText = 'text' in b;
    send(res, 'content_block_start', { index, content_block: isText ? { type: 'text', text: '' } : { type: 'tool_use', id: `toolu_${asked.length}_${index}`, name: b.tool, input: {} } });
    send(res, 'content_block_delta', { index, delta: isText ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    if (!('hang' in turn)) send(res, 'content_block_stop', { index });
  });
  if ('hang' in turn) return void res.on('close', () => dropped++);
  send(res, 'message_delta', { delta: { stop_reason: turn.stop ?? (blocks.some((b) => 'tool' in b) ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: 5 } });
  send(res, 'message_stop', {});
  res.end();
});

let app: App;
let k: Kit;
let kit: typeof import('./bill-kit.ts');
let config: { ANTHROPIC_API_KEY?: string };
let closeDb: () => Promise<void>;

beforeAll(async () => {
  await new Promise<void>((done) => claude.listen(0, '127.0.0.1', done));
  // Read when the modules load, so they load after this.
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(claude.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  ({ config } = await import('../src/config.ts'));
  ({ closeDb } = await import('../src/db/client.ts'));
  kit = await import('./bill-kit.ts');
  app = await (await import('../src/app.ts')).buildApp();
  k = await kit.billShop(app);
  const tea = await k.item('Tea', { price: '100', variant: { costPrice: '60' } });
  await k.make([k.line(tea, { qty: '2' })], { customer: k.person(), pay: { udhaar: '200' } });
});
afterAll(async () => {
  await app.close();
  await closeDb();
  claude.closeAllConnections();
  claude.close();
});
beforeEach(async () => {
  turns = [];
  asked = [];
  await kit.q('delete from ai_usage');
});

const ask = (question: string, chatId: string | null = null, c: Client = k.owner) => c.post('/ai/ask', { chatId, question }, k.at());
const events = (r: { statusCode: number; body: string }) => {
  expect(r.statusCode, r.body).toBe(200);
  return r.body.trim().split('\n').map((l) => JSON.parse(l));
};
const textOf = (list: any[]) => list.filter((e) => e.type === 'text').map((e) => e.text).join('');
/** What the tools gave back, in the request numbered `n`. */
const results = (n: number) => asked[n].messages.at(-1).content.map((b: any) => b.content as string);

describe('Vyom AI', () => {
  it('answers, keeps the chat, and sends the earlier messages with the next question', async () => {
    turns = [{ blocks: [{ text: 'Hello ' }, { text: 'there.' }] }, { blocks: [{ text: 'Again.' }] }];
    const first = events(await ask('  Good morning\nsecond line  '));
    expect(first[0]).toMatchObject({ type: 'chat', title: 'Good morning' });
    expect(textOf(first)).toBe('Hello there.');
    expect(first.at(-1)).toEqual({ type: 'done' });
    const id = first[0].id as string;

    events(await ask('And now?', id));
    expect(asked[1].messages.map((m: any) => [m.role, m.content])).toEqual([
      ['user', 'Good morning\nsecond line'],
      ['assistant', 'Hello there.'],
      ['user', 'And now?'],
    ]);
    const chat = kit.ok(await k.owner.get(`/ai/chats/${id}`));
    expect(chat.messages).toEqual([
      { role: 'user', text: 'Good morning\nsecond line' },
      { role: 'assistant', text: 'Hello there.' },
      { role: 'user', text: 'And now?' },
      { role: 'assistant', text: 'Again.' },
    ]);
    expect(kit.ok(await k.owner.get('/ai/chats')).chats[0]).toMatchObject({ id, title: 'Good morning' });
  });

  it("looks up the shop's figures, and no phone number leaves the shop", async () => {
    const phone = (await kit.q('select phone from customer'))[0]!.phone as string;
    turns = [
      { blocks: [{ tool: 'report', input: { report: 'sales-product' } }, { tool: 'report', input: { report: 'customers-udhaar' } }, { tool: 'udhaar', input: {} }, { tool: 'products', input: { search: 'tea' } }] },
      { blocks: [{ text: 'Tea sold best.' }] },
    ];
    const list = events(await ask('What sells best?'));
    expect(list.filter((e) => e.type === 'look')).toHaveLength(4);
    expect(textOf(list)).toBe('Tea sold best.');
    const [sales, udhaar, customers, products] = results(1);
    expect(sales).toContain('Tea');
    expect(udhaar).toContain('200.00');
    expect(customers).toContain('200.00');
    expect(customers).toContain('"since"');
    expect(products).toContain('Tea');
    expect(JSON.stringify(asked)).not.toContain(phone);
  });

  it('takes mobile numbers out of typed text, and leaves amounts, codes and days', async () => {
    const { forClaude } = await import('../src/ai.ts');
    for (const text of ['Mob.9876543210', 'Call 9876543210.', 'Ph.98765 43210', '987 654 3210', '+91-98765-43210', '09876543210', 'Asha9876543210']) {
      expect(forClaude(text, 1), text).not.toMatch(/\d/);
    }
    for (const text of ['9876543210.00', '1234567.89', '2026-12-29', '98,76,543.21', '890123456789012']) expect(forClaude(text, 1)).toBe(text);
    expect(forClaude({ name: 'Asha', loyalty: { birthday: '1990-01-02', points: 5 }, barcode: '9876543210' }, 1)).toEqual({ name: 'Asha', loyalty: { points: 5 }, barcode: '9876543210' });
  });

  it('does not count a question that Claude could not answer', async () => {
    turns = [{ status: 529, type: 'overloaded_error' }, { blocks: [{ text: 'Half' }], stop: 'max_tokens' }];
    events(await ask('x'));
    expect(kit.ok(await k.owner.get('/ai/chats')).left).toBe(30);
    events(await ask('x'));
    expect(kit.ok(await k.owner.get('/ai/chats')).left).toBe(29);
  });

  it("gives a person only what their own rights show", async () => {
    const perms: PermissionKey[] = ['ai.use', 'reports.view'];
    const clerk = await k.staff('aiclerk', perms, [k.shop.branchId]);
    turns = [
      { blocks: [{ tool: 'report', input: { report: 'profit-product' } }, { tool: 'customers', input: {} }, { tool: 'report', input: { report: 'sales-product' } }] },
      { blocks: [{ text: 'You may not see that.' }] },
    ];
    events(await ask('Profit?', null, clerk));
    expect(asked[0].tools.map((t: any) => t.name)).toEqual(['report']);
    expect(JSON.stringify(asked[0])).not.toContain('profit-product');
    const [profit, customers, sales] = results(1);
    for (const refusedText of [profit, customers]) expect(refusedText).not.toMatch(/Tea|200\.00/);
    expect(sales).toContain('Tea');
  });

  it('shows the purchase price only to who may see it', async () => {
    const clerk = await k.staff('nocost', ['ai.use', 'reports.view', 'stock.view'], [k.shop.branchId]);
    for (const [who, there] of [[k.owner, true], [clerk, false]] as const) {
      asked = [];
      turns = [{ blocks: [{ tool: 'report', input: { report: 'stock-now' } }] }, { blocks: [{ text: 'ok' }] }];
      events(await ask('Price of tea?', null, who));
      expect(results(1)[0]).toContain('Tea');
      expect(results(1)[0]!.includes('"Worth"')).toBe(there); // the stock at its purchase price
    }
  });

  it('is for the Owner, an Admin and whoever holds the right', async () => {
    const none = await k.staff('noai', ['reports.view'], [k.shop.branchId]);
    kit.refused(await ask('Hello', null, none), 'FORBIDDEN');
    kit.refused(await none.get('/ai/chats'), 'FORBIDDEN');
    expect(asked).toHaveLength(0);
  });

  it("never shows a chat to another person of the same shop", async () => {
    const id = events(await ask('Private'))[0].id as string;
    const other = await k.staff('otherai', ['ai.use'], [k.shop.branchId]);
    kit.refused(await other.get(`/ai/chats/${id}`), 'NOT_FOUND');
    kit.refused(await ask('Mine?', id, other), 'NOT_FOUND');
    kit.refused(await other.del(`/ai/chats/${id}`), 'NOT_FOUND');
    expect(kit.ok(await other.get('/ai/chats')).chats).toEqual([]);
    expect((await k.owner.del(`/ai/chats/${id}`)).statusCode).toBe(204);
    kit.refused(await k.owner.get(`/ai/chats/${id}`), 'NOT_FOUND');
  });

  it('stops at the daily number of questions, also when they come at once', async () => {
    await kit.q("insert into ai_usage (shop_id, user_id, day, count) select shop_id, id, (now() at time zone 'Asia/Kolkata')::date, 28 from app_user where user_id = 'owner'");
    const all = await Promise.all([1, 2, 3, 4].map((n) => ask(`Question ${n}`)));
    expect(all.map((r) => r.statusCode).sort()).toEqual([200, 200, 429, 429]);
    expect(kit.ok(await k.owner.get('/ai/chats')).left).toBe(0);
  });

  it('says so plainly when Claude refuses, fails or was cut off, and leaks no detail', async () => {
    turns = [{ blocks: [], stop: 'refusal' }];
    expect(events(await ask('x')).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining("can't help") });
    for (const [status, type] of [[401, 'authentication_error'], [429, 'rate_limit_error'], [529, 'overloaded_error'], [400, 'invalid_request_error']] as const) {
      turns = [{ status, type }];
      const last = events(await ask('x')).at(-1);
      expect(last.type).toBe('error');
      expect(last.message).not.toContain('secret detail');
    }
    turns = [{ blocks: [{ text: 'Half' }], stop: 'max_tokens' }];
    expect(events(await ask('x')).at(-1).type).toBe('error');
  });

  it('runs no lookup of a reply that was cut off, and stops looking after a while', async () => {
    turns = [{ blocks: [{ tool: 'products', input: {} }], stop: 'max_tokens' }];
    events(await ask('x'));
    expect(asked).toHaveLength(1);
    asked = [];
    turns = Array.from({ length: 20 }, () => ({ blocks: [{ tool: 'products', input: {} }] }));
    events(await ask('x'));
    expect(asked.length).toBeLessThanOrEqual(9);
    expect(asked.at(-1).tool_choice).toEqual({ type: 'none' });
  });

  it('refuses a lookup with wrong or invented input, and tells Claude', async () => {
    turns = [{ blocks: [{ tool: 'report', input: { report: '../activity' } }, { tool: 'nothing', input: {} }, { tool: 'products', input: { branch: 'b' } }] }, { blocks: [{ text: 'ok' }] }];
    events(await ask('x'));
    expect(asked[1].messages.at(-1).content.map((b: any) => b.is_error)).toEqual([true, true, true]);
  });

  it('stops Claude when the person leaves, and keeps what had come', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    const { cookieFrom, OWNER_PASSWORD } = await import('./helpers.ts');
    const secret = { 'x-proxy-secret': process.env.PROXY_SECRET!, 'x-client-ip': '10.99.0.1' };
    const login = await app.inject({ method: 'POST', url: '/auth/login', headers: secret, payload: { slug: 'acme', userId: 'owner', password: OWNER_PASSWORD } });
    turns = [{ hang: 'Half an answer' }];
    const leave = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/ai/ask`, {
      method: 'POST',
      headers: { ...secret, 'content-type': 'application/json', cookie: cookieFrom(login.headers['set-cookie']), ...k.at() },
      body: JSON.stringify({ chatId: null, question: 'Leaving' }),
      signal: leave.signal,
    });
    const reader = res.body!.getReader();
    let got = '';
    while (!got.includes('Half')) got += new TextDecoder().decode((await reader.read()).value);
    leave.abort();
    await expect.poll(() => dropped, { timeout: 5000 }).toBe(1);
    await expect.poll(async () => (await kit.q("select text from ai_message where role = 'assistant' order by id desc limit 1"))[0]?.text, { timeout: 5000 }).toBe('Half an answer');
  });

  it('says it is not set up when there is no key', async () => {
    const key = config.ANTHROPIC_API_KEY;
    config.ANTHROPIC_API_KEY = undefined;
    try {
      expect(kit.ok(await k.owner.get('/ai/chats')).ready).toBe(false);
      kit.refused(await ask('x'), 'AI_OFF');
    } finally {
      config.ANTHROPIC_API_KEY = key;
    }
  });
});
