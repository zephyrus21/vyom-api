// The activity log: its filters and its answer.
import { z } from "zod";
import { date, requestId } from "./product-schemas.ts";

export const ACTIVITY_KINDS = ["stock", "consumables", "assets", "bills", "customers", "money", "purchases", "staff", "settings"] as const;
export const activityKind = z.enum(ACTIVITY_KINDS);
export type ActivityKind = z.infer<typeof activityKind>;

export const activityQuery = z.strictObject({
  person: requestId.optional(),
  branch: requestId.optional(),
  from: date.optional(), // days of the shop, both included
  to: date.optional(),
  kind: activityKind.optional(),
  before: requestId.optional(), // the `next` of the page before
});

const entry = z.object({
  id: z.uuid(),
  at: z.string(),
  who: z.string().nullable(), // null: the login was deleted
  branch: z.string().nullable(), // null: of the whole shop
  kind: activityKind,
  text: z.string(),
});

export const activityResponse = z.object({
  items: z.array(entry),
  next: z.uuid().nullable(),
  // Whom the person filter offers. With the first page only.
  people: z.array(z.object({ id: z.uuid(), name: z.string() })).optional(),
});
