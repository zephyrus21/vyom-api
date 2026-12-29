// Vyom AI: a person's own chats, and the question that is answered as a stream of lines.
import { Readable } from 'node:stream';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { answer, toolsFor, type Look } from '../ai.ts';
import type { App } from '../app.ts';
import { branchesFor, requirePermission } from '../auth/guard.ts';
import { shopWrite } from '../auth/shop-write.ts';
import { shopToday, utc } from '../cashbook.ts';
import { config } from '../config.ts';
import { withShop, type Tx } from '../db/client.ts';
import { aiChat, aiMessage, aiUsage, shop } from '../db/schema.ts';
import { AI_DAILY, aiAskBody, aiChatResponse, aiChatsResponse, type AiEvent } from '../shared/ai-schemas.ts';
import { AppError } from '../shared/errors.ts';

const CHATS = 100; // shown in the history
const REMEMBERED = 20; // messages of a chat that go with the next question

const params = z.object({ id: z.string() });
/** The chat, if it is this person's own. Anyone else's is as good as none. */
function own(req: FastifyRequest, id: string) {
  if (!z.uuid().safeParse(id).success) throw new AppError('NOT_FOUND');
  return and(eq(aiChat.shopId, req.shop.shopId), eq(aiChat.userId, req.shop.user.id), eq(aiChat.id, id));
}

const messagesOf = (tx: Tx, shopId: string, chatId: string) =>
  tx.select({ role: aiMessage.role, text: aiMessage.text }).from(aiMessage).where(and(eq(aiMessage.shopId, shopId), eq(aiMessage.chatId, chatId)));

function titleOf(question: string): string {
  const line = [...question.split('\n')[0]!.trim()];
  return line.length > 60 ? `${line.slice(0, 59).join('')}…` : line.join('');
}

export function aiRoutes(app: App): void {
  app.get('/ai/chats', { config: { access: 'shop' }, schema: { response: { 200: aiChatsResponse } } }, async (req) => {
    requirePermission(req, 'ai.use');
    const { shopId, user } = req.shop;
    return withShop(shopId, async (tx) => {
      const today = await shopToday(tx, shopId);
      const [used] = await tx.select({ count: aiUsage.count }).from(aiUsage).where(and(eq(aiUsage.shopId, shopId), eq(aiUsage.userId, user.id), eq(aiUsage.day, today)));
      const chats = await tx
        .select({ id: aiChat.id, title: aiChat.title, updatedAt: utc(aiChat.updatedAt).mapWith(String) })
        .from(aiChat)
        .where(and(eq(aiChat.shopId, shopId), eq(aiChat.userId, user.id)))
        .orderBy(desc(aiChat.updatedAt), desc(aiChat.id))
        .limit(CHATS);
      return { ready: Boolean(config.ANTHROPIC_API_KEY), left: Math.max(0, AI_DAILY - (used?.count ?? 0)), chats };
    });
  });

  app.get('/ai/chats/:id', { config: { access: 'shop' }, schema: { params, response: { 200: aiChatResponse } } }, async (req) => {
    requirePermission(req, 'ai.use');
    const { shopId } = req.shop;
    const mine = own(req, req.params.id);
    return withShop(shopId, async (tx) => {
      const [chat] = await tx.select({ id: aiChat.id, title: aiChat.title }).from(aiChat).where(mine);
      if (!chat) throw new AppError('NOT_FOUND');
      return { ...chat, messages: await messagesOf(tx, shopId, chat.id).orderBy(asc(aiMessage.id)) };
    });
  });

  app.delete('/ai/chats/:id', { config: { access: 'shop' }, schema: { params, response: { 204: z.null() } } }, async (req, reply) => {
    const mine = own(req, req.params.id);
    await shopWrite(req, 'ai.use', async (tx) => {
      const gone = await tx.delete(aiChat).where(mine).returning({ id: aiChat.id });
      if (gone.length === 0) throw new AppError('NOT_FOUND');
    });
    return reply.code(204).send(null);
  });

  app.post('/ai/ask', { config: { access: 'shop', branch: true }, schema: { body: aiAskBody } }, async (req, reply) => {
    requirePermission(req, 'ai.use');
    if (!config.ANTHROPIC_API_KEY) throw new AppError('AI_OFF');
    const { shopId, user } = req.shop;
    const { branchId } = req;
    const { chatId, question } = req.body;

    const begun = await shopWrite(req, 'ai.use', async (tx) => {
      const today = await shopToday(tx, shopId);
      // One statement, so questions asked at once can't pass the limit together.
      const counted = await tx
        .insert(aiUsage)
        .values({ shopId, userId: user.id, day: today, count: 1 })
        .onConflictDoUpdate({ target: [aiUsage.shopId, aiUsage.userId, aiUsage.day], set: { count: sql`${aiUsage.count} + 1` }, setWhere: sql`${aiUsage.count} < ${AI_DAILY}` })
        .returning({ count: aiUsage.count });
      if (counted.length === 0) throw new AppError('AI_LIMIT');
      const [chat] = chatId
        ? await tx.update(aiChat).set({ updatedAt: sql`now()` }).where(own(req, chatId)).returning({ id: aiChat.id, title: aiChat.title })
        : await tx.insert(aiChat).values({ shopId, userId: user.id, title: titleOf(question) }).returning({ id: aiChat.id, title: aiChat.title });
      if (!chat) throw new AppError('NOT_FOUND');
      await tx.insert(aiMessage).values({ shopId, chatId: chat.id, role: 'user', text: question });
      const history = (await messagesOf(tx, shopId, chat.id).orderBy(desc(aiMessage.id)).limit(REMEMBERED)).reverse();
      while (history[0]!.role !== 'user') history.shift();
      const [s] = await tx.select({ shop: shop.name, currency: shop.currency, timezone: shop.timezone }).from(shop).where(eq(shop.id, shopId));
      const branches = (await branchesFor(tx, user)).filter((b) => user.branchIds.includes(b.id)).map(({ id, name }) => ({ id, name }));
      return { chat, history, setting: { ...s!, today, branches, branchId } };
    });

    // Every lookup is a request of its own with this person's login, so the routes check their rights as always.
    const look: Look = async ({ method = 'GET', url, branch = branchId, body }) => {
      const pass = Object.fromEntries(['cookie', 'x-proxy-secret', 'x-client-ip'].flatMap((h) => (req.headers[h] ? [[h, req.headers[h] as string]] : [])));
      const res = await app.inject({ method, url, headers: { ...pass, 'x-branch-id': branch }, payload: body });
      return { ok: res.statusCode === 200, data: JSON.parse(res.body) };
    };
    const reports = await look({ url: '/reports' });

    const left = new AbortController();
    reply.raw.on('close', () => left.abort());

    async function* lines(): AsyncGenerator<string> {
      const line = (event: AiEvent) => `${JSON.stringify(event)}\n`;
      let text = '';
      // Before the last line goes out, so that the next question finds it; or when it was left. The chat may be deleted by then.
      const keep = async () => {
        const kept = text;
        text = '';
        if (!kept.trim()) return;
        await withShop(shopId, (tx) => tx.insert(aiMessage).values({ shopId, chatId: begun.chat.id, role: 'assistant', text: kept })).catch(() => req.log.warn('Vyom AI: the answer could not be kept'));
      };
      try {
        yield line({ type: 'chat', ...begun.chat });
        const pieces = answer({
          setting: begun.setting,
          tools: toolsFor(user, reports.ok ? reports.data.reports : []),
          history: begun.history,
          look,
          signal: left.signal,
          // The status and kind only: a message can repeat what was asked.
          failed: (error) => req.log.error({ name: (error as Error)?.name, status: (error as { status?: number })?.status, type: (error as { type?: string })?.type }, 'Vyom AI failed'),
        });
        for await (const event of pieces) {
          if (event.type === 'text') text += event.text;
          // Nothing came of it, so it doesn't count.
          if (event.type === 'error' && !text) {
            await withShop(shopId, (tx) => tx.update(aiUsage).set({ count: sql`${aiUsage.count} - 1` }).where(and(eq(aiUsage.shopId, shopId), eq(aiUsage.userId, user.id), eq(aiUsage.day, begun.setting.today))));
          }
          if (event.type === 'done' || event.type === 'error') await keep();
          yield line(event);
        }
      } finally {
        await keep();
      }
    }
    return reply.header('content-type', 'application/x-ndjson; charset=utf-8').send(Readable.from(lines()));
  });
}
