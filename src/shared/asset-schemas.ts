// Bodies and answers of the asset register. Money is decimal text; the shop never comes from a body.
import { z } from "zod";
import { ASSET_CONDITIONS, ASSET_DUE, ASSET_STATES, GONE_WHYS } from "./asset-rules.ts";
import { cashBack } from "./bill-schemas.ts";
import { cashWhen, seenCount } from "./cashbook-schemas.ts";
import { expenseBody, expenseState, expenseWay } from "./expense-schemas.ts";
import { date, money, positiveMoney, requestId } from "./product-schemas.ts";

const upTo = (max: number, what: string) => z.string().trim().max(max, `Use up to ${max} characters for the ${what}.`);
const MANY = "Enter a number from 1 to 50.";
const MONTHS = "Enter a number of months from 1 to 120.";

export const assetState = z.enum(ASSET_STATES);
const condition = z.enum(ASSET_CONDITIONS);
const why = z.enum(GONE_WHYS);

// ─── Requests ───────────────────────────────────────────────────────────────

const fields = {
  name: upTo(80, "name").min(1, "Enter a name."),
  categoryId: requestId.nullable(),
  place: upTo(80, "place"),
  make: upTo(80, "make and model"),
  serial: upTo(60, "serial number"),
  condition: condition.nullable(),
  warrantyUntil: date.nullable(),
  serviceMonths: z.int(MONTHS).min(1, MONTHS).max(120, MONTHS).nullable(),
  nextService: date.nullable(),
  note: upTo(500, "note"),
  price: money.nullable(), // of one; needs items.cost. A bought asset's price is its purchase's
  boughtOn: date.nullable(),
};

export const assetCreateBody = z.strictObject({
  requestKey: requestId,
  branchId: requestId,
  ...fields,
  categoryId: fields.categoryId.default(null),
  place: fields.place.default(""),
  make: fields.make.default(""),
  serial: fields.serial.default(""),
  condition: fields.condition.default(null),
  warrantyUntil: fields.warrantyUntil.default(null),
  serviceMonths: fields.serviceMonths.default(null),
  nextService: fields.nextService.default(null),
  note: fields.note.default(""),
  price: fields.price.default(null),
  boughtOn: fields.boughtOn.default(null),
  howMany: z.int(MANY).min(1, MANY).max(50, MANY).default(1),
});
export type AssetCreateBody = z.infer<typeof assetCreateBody>;

export const assetPatchBody = z.strictObject({ version: z.int().min(1), ...fields }).partial().required({ version: true });
export type AssetPatchBody = z.infer<typeof assetPatchBody>;

const note = upTo(200, "note").default("");

export const assetStepBody = z.strictObject({
  requestKey: requestId,
  version: z.int().min(1),
  to: assetState,
  onDay: date,
  personId: requestId.optional(), // to 'person'
  condition: condition.optional(),
  note,
  why: why.optional(), // to 'gone'
});
export type AssetStepBody = z.infer<typeof assetStepBody>;

export const assetBranchBody = z.strictObject({ requestKey: requestId, branchId: requestId, place: fields.place.default(""), onDay: date, note });
export type AssetBranchBody = z.infer<typeof assetBranchBody>;

// ─── Repairs, service and contracts ─────────────────────────────────────────

const jobKind = z.enum(["repair", "service", "contract"]);
// Left out: a finished service sets the next one by the asset's interval. null: no next one.
const after = { nextService: fields.nextService.optional(), condition: condition.optional() };

export const assetJobBody = z.strictObject({
  requestKey: requestId,
  kind: jobKind,
  sentOn: date,
  backOn: date.optional(),
  doneBy: upTo(80, "name of who does it").default(""),
  problem: upTo(200, "problem").default(""),
  done: upTo(200, "work done").default(""),
  ...after,
  expense: expenseBody.optional(), // needs expense.create; its own requestKey says nothing here
});
export type AssetJobBody = z.infer<typeof assetJobBody>;

export const assetJobPatchBody = z.strictObject({ requestKey: requestId, backOn: date.optional(), done: upTo(200, "work done").optional(), ...after });
export type AssetJobPatchBody = z.infer<typeof assetJobPatchBody>;

export const assetJobSaved = z.object({ jobId: z.uuid(), expenseId: z.uuid().optional(), belowZero: z.boolean().optional() });

// ─── Selling ────────────────────────────────────────────────────────────────

export const assetSellBody = z.strictObject({
  requestKey: requestId,
  version: z.int().min(1),
  onDay: date,
  amount: positiveMoney,
  way: expenseWay,
  accountId: requestId.nullable().default(null), // null: the branch's own, or the drawer
  lastCountAt: seenCount,
  cash: cashWhen.optional(),
  buyer: upTo(80, "buyer's name").default(""),
});
export type AssetSellBody = z.infer<typeof assetSellBody>;
export const assetSold = z.object({ saleId: z.uuid() });

export const assetSaleUndoBody = z.strictObject({ requestKey: requestId, reason: upTo(200, "reason").min(1, "Say why."), cashBack: cashBack.optional() });
export type AssetSaleUndoBody = z.infer<typeof assetSaleUndoBody>;
export const assetSaleUndone = z.object({ belowZero: z.boolean() });

export const assetListQuery = z.strictObject({
  search: upTo(120, "search").optional(), // name, make, serial, place, or an asset number such as A-0007
  state: assetState.optional(),
  due: z.enum(ASSET_DUE).optional(), // service due, warranty ends soon, away too long; never what is gone
  category: requestId.optional(),
  person: requestId.optional(),
  branch: requestId.optional(),
  before: z.coerce.number().int().min(1).max(2_147_483_647).optional(), // the `next` of the page before
});
export type AssetListQuery = z.infer<typeof assetListQuery>;
export const assetTilesQuery = z.strictObject({ branch: requestId.optional() });
export const assetFileQuery = z.strictObject({ name: upTo(120, "file name").optional() });

// ─── Responses ──────────────────────────────────────────────────────────────
// `price` is left out without items.cost.

const row = z.object({
  id: z.uuid(),
  no: z.int(),
  name: z.string(),
  branchId: z.uuid(),
  branchName: z.string(),
  categoryId: z.uuid().nullable(),
  categoryName: z.string().nullable(),
  place: z.string(),
  make: z.string(),
  serial: z.string(),
  condition: condition.nullable(),
  state: assetState,
  personId: z.uuid().nullable(),
  personName: z.string().nullable(),
  awaySince: z.string().nullable(),
  warrantyUntil: z.string().nullable(),
  nextService: z.string().nullable(),
  price: z.string().nullable().optional(),
});
export const assetListResponse = z.object({ assets: z.array(row), next: z.int().nullable() });

const stepRow = z.object({
  kind: z.enum(["state", "branch"]),
  onDay: z.string(),
  from: assetState,
  to: assetState,
  personName: z.string(), // who it was given to; "" on every other step
  fromName: z.string(), // who had it before this step; "" if nobody
  toBranchName: z.string().nullable(),
  condition: condition.nullable(),
  note: z.string(),
  why: why.nullable(),
  actorName: z.string(),
});
const jobRow = z.object({
  id: z.uuid(),
  kind: jobKind,
  sentOn: z.string(),
  backOn: z.string().nullable(),
  doneBy: z.string(),
  problem: z.string(),
  done: z.string(),
  actorName: z.string(),
  // The cost that waits or is paid. Its amount only with items.cost and expense.view.
  expense: z.object({ id: z.uuid(), number: z.string(), state: expenseState, amount: z.string().optional() }).nullable(),
});
const saleRow = z.object({ id: z.uuid(), onDay: z.string(), buyer: z.string(), way: expenseWay, accountName: z.string().nullable(), amount: z.string().optional() });

export const assetDetail = row.extend({
  jobs: z.array(jobRow), // newest first
  repairCost: z.string().optional(), // paid costs of all jobs; only with items.cost and expense.view
  totalCost: z.string().optional(), // the price and repairCost
  sale: saleRow.nullable(), // the sale that stands
  serviceMonths: z.int().nullable(),
  note: z.string(),
  boughtOn: z.string().nullable(),
  purchaseId: z.uuid().nullable(),
  version: z.int(),
  steps: z.array(stepRow), // newest first
  files: z.array(z.object({ no: z.int(), name: z.string(), type: z.string(), size: z.int() })),
});

const serialUsedBy = z.object({ no: z.int(), name: z.string().optional() }).optional(); // another asset with this serial number; its name only with assets.view
export const assetCreated = z.object({ assets: z.array(z.object({ id: z.uuid(), no: z.int() })), serialUsedBy });
export const assetSaved = z.object({ serialUsedBy });
export const assetTiles = z.object({ shop: z.int(), person: z.int(), repair: z.int(), serviceDue: z.int(), warrantyEnds: z.int() });
export const assetPeople = z.object({ people: z.array(z.object({ id: z.uuid(), name: z.string() })) });
export const myAssetsResponse = z.object({
  assets: z.array(z.object({ no: z.int(), name: z.string(), since: z.string().nullable(), condition: condition.nullable() })),
});
