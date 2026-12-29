// Using up what is for own use, putting it back, and counting. Quantities are decimal strings.
import { z } from "zod";
import { date, positiveQuantity, requestId, shortageClearBody, stockOutBody } from "./product-schemas.ts";

const notes = stockOutBody.shape.notes;
const amount = shortageClearBody.shape.seen; // { packs, loose }

export const useBody = z.strictObject({
  requestKey: requestId,
  variantId: requestId,
  qty: positiveQuantity,
  inPieces: z.boolean(),
  personId: requestId.nullish(), // who took it, from the Staff list
  notes,
});
export type UseBody = z.infer<typeof useBody>;

// `qty` is in what was used, packs or pieces.
export const putBackBody = z.strictObject({ requestKey: requestId, qty: positiveQuantity, notes });
export type PutBackBody = z.infer<typeof putBackBody>;

export const countBody = z.strictObject({
  requestKey: requestId,
  lines: z
    .array(z.strictObject({ variantId: requestId, seen: amount, found: amount }))
    .min(1, "Count at least one item.")
    .max(200, "Save up to 200 items at once.")
    .refine((lines) => new Set(lines.map((l) => l.variantId)).size === lines.length, "Each item can appear only once."),
});
export type CountBody = z.infer<typeof countBody>;
export const countResponse = z.object({ lines: z.array(z.object({ variantId: z.uuid(), state: z.enum(["saved", "same", "changed"]) })) });

export const countListResponse = z.object({
  items: z.array(
    z.object({
      variantId: z.uuid(),
      productId: z.uuid(),
      name: z.string(),
      categoryName: z.string().nullable(),
      barcode: z.string().nullable(),
      unitName: z.string(),
      unitDecimals: z.boolean(),
      pieceName: z.string().nullable(), // null: not counted in pieces
      pieceDecimals: z.boolean(),
      packSize: z.string().nullable(),
      packs: z.string(), // what is expected
      loose: z.string(),
    }),
  ),
});

export const usesQuery = z.strictObject({ variantId: requestId.optional(), from: date.optional(), to: date.optional(), before: requestId.optional() });
export const usesResponse = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      variantId: z.uuid(),
      name: z.string(),
      qty: z.string(),
      left: z.string(), // still to put back, in the same unit
      inPieces: z.boolean(),
      unitName: z.string(),
      byCount: z.boolean(),
      reason: z.string().nullable(),
      notes: z.string(),
      personName: z.string().nullable(),
      actorName: z.string(),
      createdAt: z.string(),
    }),
  ),
  next: z.uuid().nullable(),
});
