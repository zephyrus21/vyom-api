// The states of an asset, which step leads from one to another and who may take it. Used by the API and the page.
import type { PermissionKey } from "./permissions.ts";

export const ASSET_STATES = ["shop", "person", "repair", "broken", "lost", "gone"] as const;
export type AssetState = (typeof ASSET_STATES)[number];

export const STEPS: Record<AssetState, AssetState[]> = {
  shop: ["person", "repair", "broken", "lost", "gone"],
  person: ["shop", "person", "repair", "broken", "lost"], // person to person: passed on
  repair: ["shop", "broken", "gone"],
  broken: ["shop", "repair", "gone"],
  lost: ["shop", "gone"], // to the shop: found
  gone: ["shop"], // only to undo a mistake
};

/** The right a step needs: that of where it leads; back in the shop, that of where it comes from. */
export function stepRight(from: AssetState, to: AssetState): PermissionKey {
  const key = to === "shop" ? from : to;
  if (key === "person") return "assets.assign";
  if (key === "repair") return "assets.maintain";
  return key === "gone" ? "assets.delete" : "assets.edit";
}

export const ASSET_CONDITIONS = ["new", "good", "worn", "poor"] as const;
// 'sold' and 'cancelled' are written only with a sale and with a cancelled purchase.
export const GONE_WHYS = ["sold", "scrapped", "given", "stolen", "cancelled"] as const;
export type GoneWhy = (typeof GONE_WHYS)[number];

export const SERVICE_DUE_DAYS = 14; // "service due": within these, or overdue
export const WARRANTY_SOON_DAYS = 30;
export const AWAY_LONG_DAYS = 14; // "away too long": at a repair for more than these
// What the list can be narrowed to, by the same rules as the counts.
export const ASSET_DUE = ["service", "warranty", "away"] as const;
export type AssetDue = (typeof ASSET_DUE)[number];
export const MAX_ASSET_FILES = 10;
export const PDF_MAX_BYTES = 1_048_576;

export const assetNo = (no: number): string => `A-${String(no).padStart(4, "0")}`;

/** The number in what was typed or scanned, such as A-0007; null if it is no asset number. */
export function parseAssetNo(text: string): number | null {
  const found = /^a-?([0-9]{1,9})$/i.exec(text.trim());
  return found ? Number(found[1]) : null;
}
