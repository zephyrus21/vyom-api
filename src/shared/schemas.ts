import { z } from "zod";
import { gstScheme } from "./bill-schemas.ts";
import { ALL_PERMISSIONS } from "./permissions.ts";
import { STARTER_KEYS } from "./starter-lists.ts";

// Login fields only check length. A malformed user ID or password must get the same
// BAD_LOGIN as a wrong one, so the format rules apply only where IDs and passwords are set.

// Messages are shown to shop staff, so they say what to type instead of quoting a pattern.
const SLUG_MSG = "Use 3 to 40 lowercase letters or numbers, with single hyphens between words, such as main-street-store.";
const USER_ID_MSG = "Use 3 to 32 letters or numbers. Dots, dashes or underscores may sit between them.";
const PASSWORD_MIN_MSG = "Passwords need at least 8 characters.";
const PASSWORD_MAX_MSG = "Passwords can be up to 128 characters.";
const NAME_MSG = "Enter a name of up to 80 characters.";

export const name = z.string().trim().min(1, "Please enter a name.").max(80, NAME_MSG);
const tagline = z.string().trim().max(120, "Taglines can be up to 120 characters.");
export const address = z.string().trim().max(300, "Addresses can be up to 300 characters.");
export const slug = z.string().min(3, SLUG_MSG).max(40, SLUG_MSG).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, SLUG_MSG);
export const userId = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, USER_ID_MSG)
  .max(32, USER_ID_MSG)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, USER_ID_MSG);
export const password = z.string().min(8, PASSWORD_MIN_MSG).max(128, PASSWORD_MAX_MSG);
const loginUserId = z.string().trim().toLowerCase().min(1, "Enter your user ID.").max(128, USER_ID_MSG);
const loginPassword = z.string().min(1, "Enter your password.").max(128, PASSWORD_MAX_MSG);
const branchCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{2,4}$/, "Use 2 to 4 letters or numbers for the branch code.");
const phone = z.string().trim().regex(/^(?:[0-9]{10})?$/, "Enter a 10-digit phone number, or leave it empty.");
export const gstin = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^(?:[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z])?$/, "Enter a 15-character GSTIN, or leave it empty.");
export const gstStateCode = z
  .string()
  .trim()
  .regex(/^(?:[0-9]{2})?$/, "Enter the 2-digit state code, or leave it empty.");
const colour = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^#[0-9a-f]{6}$/, "Enter a colour as # and six hex digits, such as #7c4a1e.");
const permissionKey = z.enum(ALL_PERMISSIONS, { error: "Choose permissions from the list." });
const unique = <T>(xs: T[]): T[] => [...new Set(xs)];
const permissionList = z.array(permissionKey).transform(unique);
const branchIdList = z.array(z.uuid({ error: "Choose branches from the list." })).transform(unique);

const hasAnyField = (o: Record<string, unknown>): boolean => Object.values(o).some((v) => v !== undefined);
const NOTHING_TO_CHANGE = "Send at least one field to change.";

/**
 * True when a GSTIN is given and the state code is not its first two digits. An empty
 * GSTIN allows any code, including none. Task 9 runs it on the merged row.
 */
export function gstStateMismatch(gstin: string, gstStateCode: string): boolean {
  return gstin !== "" && gstin.slice(0, 2) !== gstStateCode;
}

// A PATCH with only one of the two fields is checked later, on the merged row.
const gstAgrees = (b: { gstin?: string; gstStateCode?: string }): boolean =>
  b.gstin === undefined || b.gstStateCode === undefined || !gstStateMismatch(b.gstin, b.gstStateCode);
// Zod rewrites the params object it is given, so the handler reads the message from this string instead.
export const GST_STATE_MESSAGE = "The GST state code must match the first two digits of the GSTIN.";
const gstAgreesError = { path: ["gstStateCode"], message: GST_STATE_MESSAGE };

// ─── Login and own account ──────────────────────────────────────────────────

export const loginBody = z.strictObject({
  slug: z.string().trim().toLowerCase().min(1, "Enter the shop code.").max(40, "Shop codes can be up to 40 characters."),
  userId: loginUserId,
  password: loginPassword,
});

export const changePasswordBody = z
  .strictObject({ current: loginPassword, next: password })
  .refine((b) => b.current !== b.next, {
    path: ["next"],
    message: "Choose a password that is different from your current one.",
  });

// ─── Shop and theme ─────────────────────────────────────────────────────────

export const themeBody = z.strictObject({ primary: colour, background: colour });

export const shopPatchBody = z
  .strictObject({ name: name.optional(), tagline: tagline.optional(), theme: themeBody.optional() })
  .refine(hasAnyField, NOTHING_TO_CHANGE);

// ─── Branches ───────────────────────────────────────────────────────────────

const branchFields = { name, code: branchCode, address, phone };

// A missing GST field counts as empty on create. A default here would break PATCH, so it stays create-only.
export const branchCreateBody = z
  .strictObject({ ...branchFields, gstin: gstin.default(""), gstStateCode: gstStateCode.default(""), gstScheme: gstScheme.optional() })
  .refine(gstAgrees, gstAgreesError);

export const branchPatchBody = z
  // The two accounts say where the branch's UPI and card money goes.
  .strictObject({ ...branchFields, gstin, gstStateCode, gstScheme, upiAccountId: z.uuid(), cardAccountId: z.uuid() })
  .partial()
  .refine(gstAgrees, gstAgreesError)
  .refine(hasAnyField, NOTHING_TO_CHANGE);

export const archiveBody = z.strictObject({ archived: z.boolean() });

export const branchStatusBody = z.strictObject({ isOpen: z.boolean() });

// ─── Staff ──────────────────────────────────────────────────────────────────

export const staffCreateBody = z.strictObject({
  userId,
  name,
  password,
  permissions: permissionList,
  branchIds: branchIdList,
});

// An expected list says what the person held when the form was read. It is only meaningful with the list it guards.
export const staffPatchBody = z
  .strictObject({
    name: name.optional(),
    permissions: permissionList.optional(),
    branchIds: branchIdList.optional(),
    expectedPermissions: permissionList.optional(),
    expectedBranchIds: branchIdList.optional(),
    password: password.optional(),
  })
  .refine(hasAnyField, NOTHING_TO_CHANGE)
  .refine((b) => b.expectedPermissions === undefined || b.permissions !== undefined, {
    path: ['expectedPermissions'],
    message: 'Send expectedPermissions only with permissions.',
  })
  .refine((b) => b.expectedBranchIds === undefined || b.branchIds !== undefined, {
    path: ['expectedBranchIds'],
    message: 'Send expectedBranchIds only with branchIds.',
  });

// ─── Platform ───────────────────────────────────────────────────────────────

export const platformLoginBody = z.strictObject({
  email: z.string().trim().toLowerCase().min(1, "Enter an email address.").max(254, "Email addresses can be up to 254 characters."),
  password: loginPassword,
});

export const createShopBody = z.strictObject({
  name,
  slug,
  branch: z.strictObject({ name, code: branchCode }),
  owner: z.strictObject({ name, userId, password }),
  starter: z.enum(STARTER_KEYS).default("any"),
});

export const platformShopPatchBody = z
  .strictObject({
    name: name.optional(),
    slug: slug.optional(),
    status: z.enum(["active", "suspended"], { error: "Choose active or suspended." }).optional(),
  })
  .refine(hasAnyField, NOTHING_TO_CHANGE);

export const ownerPatchBody = z
  .strictObject({ name: name.optional(), userId: userId.optional() })
  .refine(hasAnyField, NOTHING_TO_CHANGE);

export const ownerPasswordBody = z.strictObject({ password });

// ─── Responses ──────────────────────────────────────────────────────────────

export const idResponse = z.object({ id: z.uuid() });

export const shopResponse = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  tagline: z.string(),
  currency: z.string(),
  timezone: z.string(),
  theme: themeBody,
  logoUrl: z.string().nullable(),
});

export const brandingResponse = z.object({
  slug: z.string(),
  name: z.string(),
  tagline: z.string(),
  theme: themeBody,
  logoUrl: z.string().nullable(),
});

export const meResponse = z.object({
  user: z.object({
    id: z.uuid(),
    userId: z.string(),
    name: z.string(),
    role: z.enum(["Owner", "Staff"]),
    permissions: z.array(permissionKey),
    mustChangePassword: z.boolean(),
  }),
  shop: shopResponse,
  branches: z.array(z.object({ id: z.uuid(), name: z.string(), code: z.string(), isOpen: z.boolean() })),
  linked: z.boolean(), // their login is a person on the staff: what they hold is theirs to see
  ownPay: z.boolean(), // whether "My attendance and pay" is there for them
  dashboard: z.object({ hidden: z.array(z.string()), order: z.array(z.string()) }).nullable(), // their cards, see cardPrefs; null: as they come
});

export const branchRow = z.object({
  id: z.uuid(),
  name: z.string(),
  code: z.string(),
  address: z.string(),
  phone: z.string(),
  gstin: z.string(),
  gstStateCode: z.string(),
  gstScheme,
  isOpen: z.boolean(),
  statusChangedAt: z.iso.datetime().nullable(),
  statusChangedByName: z.string(),
  archivedAt: z.iso.datetime().nullable(),
});

export const branchesResponse = z.array(branchRow);

export const staffRow = z.object({
  id: z.uuid(),
  userId: z.string(),
  name: z.string(),
  role: z.enum(["Owner", "Staff"]),
  permissions: z.array(permissionKey),
  branchIds: z.array(z.uuid()),
  archivedAt: z.iso.datetime().nullable(),
  canEdit: z.boolean(),
});

export const staffListResponse = z.array(staffRow);

export const platformMeResponse = z.object({ name: z.string(), email: z.string() });

export const platformShopRow = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  status: z.enum(["active", "suspended"]),
  branchCount: z.number().int(),
  createdAt: z.iso.datetime(),
});

export const platformShopsResponse = z.array(platformShopRow);

export const platformShopDetail = platformShopRow.extend({
  owner: z.object({ name: z.string(), userId: z.string() }),
});

// ─── Types for the routes and the UI ────────────────────────────────────────
// Output types: what a handler receives after trimming, lowercasing and defaults.

export type LoginBody = z.infer<typeof loginBody>;
export type ChangePasswordBody = z.infer<typeof changePasswordBody>;
export type Theme = z.infer<typeof themeBody>;
export type ShopPatchBody = z.infer<typeof shopPatchBody>;
export type BranchCreateBody = z.infer<typeof branchCreateBody>;
export type BranchPatchBody = z.infer<typeof branchPatchBody>;
export type ArchiveBody = z.infer<typeof archiveBody>;
export type BranchStatusBody = z.infer<typeof branchStatusBody>;
export type StaffCreateBody = z.infer<typeof staffCreateBody>;
export type StaffPatchBody = z.infer<typeof staffPatchBody>;
export type PlatformLoginBody = z.infer<typeof platformLoginBody>;
export type CreateShopBody = z.infer<typeof createShopBody>;
export type PlatformShopPatchBody = z.infer<typeof platformShopPatchBody>;
export type OwnerPatchBody = z.infer<typeof ownerPatchBody>;
export type OwnerPasswordBody = z.infer<typeof ownerPasswordBody>;

export type Id = z.infer<typeof idResponse>;
export type Shop = z.infer<typeof shopResponse>;
export type Branding = z.infer<typeof brandingResponse>;
export type Me = z.infer<typeof meResponse>;
export type BranchRow = z.infer<typeof branchRow>;
export type StaffRow = z.infer<typeof staffRow>;
export type PlatformMe = z.infer<typeof platformMeResponse>;
export type PlatformShopRow = z.infer<typeof platformShopRow>;
export type PlatformShopDetail = z.infer<typeof platformShopDetail>;
