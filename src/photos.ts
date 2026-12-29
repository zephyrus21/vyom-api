import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { logActivity } from './audit.ts';
import type { Tx } from './db/client.ts';
import { product, productPhoto } from './db/schema.ts';
import { imageType } from './image-type.ts';
import { need } from './own-use.ts';
import { AppError } from './shared/errors.ts';
import type { Actor } from './shared/staff-rules.ts';

// This module is the only place that reads or writes product_photo. The product route only calls it.
export const PHOTO_MAX_BYTES = 102_400;
// Above the photo limit, so a slightly large file reaches the handler and gets PHOTO_INVALID. Anything bigger is refused by Fastify with 413.
export const PHOTO_BODY_LIMIT = 112_640;

export type Photo = { bytes: Buffer; type: string; version: number };

// A positive 31-bit integer from the SHA-256 of the bytes. A counter would repeat after a delete and an upload, and the year-long
// cache would then show the old photo. The same bytes always give the same version.
function versionOf(bytes: Buffer): number {
  return (createHash('sha256').update(bytes).digest().readUInt32BE(0) % 0x7fffffff) + 1;
}

// Checks the bytes before any database work. The type comes from the bytes, not from the request.
export function photoOf(bytes: Buffer): Photo {
  const type = bytes.length <= PHOTO_MAX_BYTES ? imageType(bytes) : null;
  if (type === null) throw new AppError('PHOTO_INVALID');
  return { bytes, type, version: versionOf(bytes) };
}

export async function getPhoto(tx: Tx, productId: string): Promise<Photo | undefined> {
  const [row] = await tx
    .select({ bytes: productPhoto.bytes, type: productPhoto.type, version: productPhoto.version })
    .from(productPhoto)
    .where(eq(productPhoto.productId, productId))
    .limit(1);
  return row;
}

// Locks the product row, so an upload and an archive cannot both finish: the one that runs second sees the other's result.
// Refused without the edit right of the product's use. Returns what the activity log needs.
async function lockLiveProduct(tx: Tx, actor: Actor, productId: string): Promise<{ name: string; type: 'product' | 'consumable' }> {
  const [current] = await tx
    .select({ name: product.name, ownUse: product.ownUse, archivedAt: product.archivedAt })
    .from(product)
    .where(eq(product.id, productId))
    .for('update');
  if (!current || current.archivedAt !== null) throw new AppError('NOT_FOUND');
  need(actor, current.ownUse, 'edit');
  return { name: current.name, type: current.ownUse ? 'consumable' : 'product' };
}

// Writes the photo and logs it, unless the same bytes are already stored. The product's version does not change.
export async function putPhoto(tx: Tx, shopId: string, actor: Actor, productId: string, photo: Photo): Promise<void> {
  const { name, type } = await lockLiveProduct(tx, actor, productId);
  const before = await getPhoto(tx, productId);
  if (before?.bytes.equals(photo.bytes)) return;
  await tx
    .insert(productPhoto)
    .values({ shopId, productId, bytes: photo.bytes, type: photo.type, version: photo.version })
    .onConflictDoUpdate({
      target: [productPhoto.shopId, productPhoto.productId],
      set: { bytes: photo.bytes, type: photo.type, version: photo.version },
    });
  const notes = before ? `Replaced the photo of ${name}.` : `Added a photo to ${name}.`;
  await logActivity(tx, { shopId, actor: actor.id, type, notes });
}

// The photo DELETE route: logs a removal only when there was a photo to remove.
export async function removePhoto(tx: Tx, shopId: string, actor: Actor, productId: string): Promise<void> {
  const { name, type } = await lockLiveProduct(tx, actor, productId);
  if ((await getPhoto(tx, productId)) === undefined) return;
  await deletePhoto(tx, productId);
  await logActivity(tx, { shopId, actor: actor.id, type, notes: `Removed the photo of ${name}.` });
}

// Used when a product is archived: the caller has locked the product and writes its own log entry.
export async function deletePhoto(tx: Tx, productId: string): Promise<void> {
  await tx.delete(productPhoto).where(eq(productPhoto.productId, productId));
}

// The photo version of the product in the same row, as a scalar subquery. The product detail keeps its statement count.
export const photoVersionColumn = sql<number | null>`(select ${productPhoto.version} from ${productPhoto} where ${productPhoto.shopId} = ${product.shopId} and ${productPhoto.productId} = ${product.id})`;

// The photo version of the product named p in a raw query, as a scalar subquery. A raw list query uses it in place of a join.
export const photoVersionOfListRow = sql<number | null>`(select ph.version from product_photo ph where ph.shop_id = p.shop_id and ph.product_id = p.id)`;
