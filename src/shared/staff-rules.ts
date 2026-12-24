import type { ErrorCode } from "./errors.ts";
import { ALL_PERMISSIONS, ROLE_PRESETS, hasPermission, type Access, type PermissionKey } from "./permissions.ts";

/**
 * The signed-in user. `branchIds` are their active branches; `archivedBranchIds` are
 * archived ones they are still assigned to.
 */
export type Actor = Access & { id: string; name: string; branchIds: string[]; archivedBranchIds: string[] };

/** The person being viewed or edited, with the same two lists for their own assignments. */
export type Target = {
  id: string;
  role: "Owner" | "Staff";
  permissions: PermissionKey[];
  branchIds: string[];
  archivedBranchIds: string[];
};

const MANAGED_PRESETS = ["Manager", "Cashier", "Storekeeper"] as const;

/** What someone may hand out: the Owner anything; staff their own keys plus the lower presets. */
export function grantableBy(actor: Access): ReadonlySet<PermissionKey> {
  if (actor.role === "Owner") return new Set(ALL_PERMISSIONS);
  return new Set([...actor.permissions, ...MANAGED_PRESETS.flatMap((r) => ROLE_PRESETS[r])]);
}

/**
 * A staff manager sees a person only when the person has an active branch, all of
 * them are the manager's, and every archived branch they hold is also the manager's.
 * Otherwise restoring that branch would give the manager reach they were never given.
 */
export function canSeeStaff(actor: Actor, target: Target): boolean {
  if (actor.role === "Owner") return true;
  if (!hasPermission(actor, "staff.manage")) return false;
  const activeInside =
    target.branchIds.length > 0 && target.branchIds.every((b) => actor.branchIds.includes(b));
  const archivedInside = target.archivedBranchIds.every((b) => actor.archivedBranchIds.includes(b));
  return activeInside && archivedInside;
}

/** Why `actor` may not edit or reset `target`, or null if they may. Checked in this order. */
export function editDenial(actor: Actor, target: Target): ErrorCode | null {
  if (target.role === "Owner") return "OWNER_PROTECTED";
  if (actor.role === "Owner") return null;
  if (actor.id === target.id) return "CANNOT_EDIT_SELF";
  if (!canSeeStaff(actor, target)) return "NOT_FOUND";
  // Editing someone who holds more than you could grant would let you log in as them.
  const grantable = grantableBy(actor);
  if (target.permissions.some((k) => !grantable.has(k))) return "STAFF_HAS_MORE_ACCESS";
  return null;
}

/** Why `actor` may not give `next` to someone, or null if they may. Uses active branches only. */
export function assignDenial(
  actor: Actor,
  next: { permissions: PermissionKey[]; branchIds: string[] },
): ErrorCode | null {
  // The Owner is not limited by branches, so they may assign any or none.
  if (actor.role === "Owner") return null;
  const grantable = grantableBy(actor);
  if (next.permissions.some((k) => !grantable.has(k))) return "CANNOT_GRANT";
  if (next.branchIds.length === 0 || next.branchIds.some((b) => !actor.branchIds.includes(b))) {
    return "BRANCH_NOT_ALLOWED";
  }
  return null;
}
