import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { App } from '../app.ts';
import { authDb } from '../db/client.ts';
import { shop } from '../db/schema.ts';
import { AppError } from '../shared/errors.ts';
import { brandingResponse, slug as shopSlug, type Branding } from '../shared/schemas.ts';
import { logoUrlFor } from './me.ts';

const params = z.object({ slug: z.string() });

// A malformed code is refused before it reaches PostgreSQL, so a NUL byte in the URL is not a database error.
function checkedSlug(raw: string): string {
  if (!shopSlug.safeParse(raw).success) throw new AppError('SHOP_NOT_FOUND');
  return raw;
}

// Anyone can read these, so they select only the columns they return. Suspended shops still show their branding.
export function publicRoutes(app: App): void {
  app.get(
    '/public/shops/:slug',
    { config: { access: 'public' }, schema: { params, response: { 200: brandingResponse } } },
    async (req): Promise<Branding> => {
      const [row] = await authDb
        .select({
          slug: shop.slug,
          name: shop.name,
          tagline: shop.tagline,
          theme: shop.theme,
          logoVersion: shop.logoVersion,
          hasLogo: sql<boolean>`${shop.logo} is not null`,
        })
        .from(shop)
        .where(eq(shop.slug, checkedSlug(req.params.slug)))
        .limit(1);
      if (!row) throw new AppError('SHOP_NOT_FOUND');
      return {
        slug: row.slug,
        name: row.name,
        tagline: row.tagline ?? '',
        theme: row.theme as Branding['theme'],
        logoUrl: logoUrlFor(row.slug, row.hasLogo, row.logoVersion),
      };
    },
  );

  // Only a URL naming the current logo version may be kept for a year. Any other URL gets the default no-store.
  app.get('/public/shops/:slug/logo', { config: { access: 'public' }, schema: { params } }, async (req, reply) => {
    const [row] = await authDb
      .select({ logo: shop.logo, logoType: shop.logoType, logoVersion: shop.logoVersion })
      .from(shop)
      .where(eq(shop.slug, checkedSlug(req.params.slug)))
      .limit(1);
    if (!row) throw new AppError('SHOP_NOT_FOUND');
    if (!row.logo || !row.logoType) throw new AppError('NOT_FOUND');
    const { v } = req.query as { v?: unknown };
    if (row.logoVersion !== null && v === row.logoVersion) {
      reply.header('cache-control', 'public, max-age=31536000, immutable');
    }
    return reply.type(row.logoType).send(row.logo);
  });
}
