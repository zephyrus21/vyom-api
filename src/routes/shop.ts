import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { App } from '../app.ts';
import { logActivity } from '../audit.ts';
import { ROW_LOCK } from '../auth/credentials.ts';
import { requirePermission } from '../auth/guard.ts';
import { adminWrite } from '../auth/shop-write.ts';
import { imageType } from '../image-type.ts';
import { shop } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { shopPatchBody, shopResponse, type Theme } from '../shared/schemas.ts';
import { themeProblem } from '../shared/theme.ts';
import { shopView } from './me.ts';

const LOGO_MAX_BYTES = 204_800;
// Above the logo limit, so a slightly large file reaches the handler and gets LOGO_INVALID.
// Anything bigger is refused by Fastify with 413.
const LOGO_BODY_LIMIT = 262_144;

export function shopRoutes(app: App): void {
  // Every write starts with adminWrite, which locks the shop row first. ROW_LOCK explains why it is not FOR UPDATE.
  app.patch(
    '/shop',
    { config: { access: 'shop' }, schema: { body: shopPatchBody, response: { 200: shopResponse } } },
    async (req) => {
      requirePermission(req, 'store.settings');
      const { shopId, user } = req.shop;
      const { name, tagline, theme } = req.body;
      if (theme) {
        const problem = themeProblem(theme);
        if (problem) throw new AppError('THEME_UNREADABLE', problem);
      }
      return adminWrite(req, 'store.settings', async (tx) => {
        const [current] = await tx
          .select({ name: shop.name, tagline: shop.tagline, theme: shop.theme })
          .from(shop)
          .where(eq(shop.id, shopId))
          .for(ROW_LOCK);
        const changes: Partial<{ name: string; tagline: string; theme: Theme }> = {};
        const changed: string[] = [];
        if (name !== undefined && name !== current.name) {
          changes.name = name;
          changed.push('name');
        }
        if (tagline !== undefined && tagline !== (current.tagline ?? '')) {
          changes.tagline = tagline;
          changed.push('tagline');
        }
        const before = current.theme as Theme;
        if (theme && (theme.primary !== before.primary || theme.background !== before.background)) {
          changes.theme = theme;
          changed.push('colours');
        }
        if (changed.length > 0) {
          await tx.update(shop).set(changes).where(eq(shop.id, shopId));
          await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: `Changed the ${changed.join(', ')}.` });
        }
        return shopView(tx, shopId);
      });
    },
  );

  // Only this route takes raw image bodies. The parser sits in its own scope, so other routes still take JSON alone.
  // The inherited JSON and text parsers come out first: a PNG sent as application/json would otherwise be parsed as JSON.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.put(
      '/shop/logo',
      { config: { access: 'shop' }, bodyLimit: LOGO_BODY_LIMIT, schema: { response: { 200: shopResponse } } },
      async (req) => {
        requirePermission(req, 'store.settings');
        const { shopId, user } = req.shop;
        const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const type = bytes.length <= LOGO_MAX_BYTES ? imageType(bytes) : null;
        if (type === null) throw new AppError('LOGO_INVALID');
        const version = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
        return adminWrite(req, 'store.settings', async (tx) => {
          const [current] = await tx.select({ version: shop.logoVersion }).from(shop).where(eq(shop.id, shopId)).for(ROW_LOCK);
          if (current.version !== version) {
            await tx.update(shop).set({ logo: bytes, logoType: type, logoVersion: version }).where(eq(shop.id, shopId));
            await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: 'Changed the logo.' });
          }
          return shopView(tx, shopId);
        });
      },
    );
  });

  app.delete(
    '/shop/logo',
    { config: { access: 'shop' }, schema: { response: { 200: shopResponse } } },
    async (req) => {
      requirePermission(req, 'store.settings');
      const { shopId, user } = req.shop;
      return adminWrite(req, 'store.settings', async (tx) => {
        const [current] = await tx.select({ version: shop.logoVersion }).from(shop).where(eq(shop.id, shopId)).for(ROW_LOCK);
        if (current.version !== null) {
          await tx.update(shop).set({ logo: null, logoType: null, logoVersion: null }).where(eq(shop.id, shopId));
          await logActivity(tx, { shopId, actor: user.id, type: 'shop', notes: 'Removed the logo.' });
        }
        return shopView(tx, shopId);
      });
    },
  );
}
