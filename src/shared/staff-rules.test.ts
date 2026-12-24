import { describe, expect, it } from "vitest";
import { ALL_PERMISSIONS, ROLE_PRESETS } from "./permissions.ts";
import { assignDenial, canSeeStaff, editDenial, grantableBy, type Actor, type Target } from "./staff-rules.ts";

const owner: Actor = { id: "o", name: "Owner", role: "Owner", permissions: [], branchIds: [], archivedBranchIds: [] };
const manager: Actor = {
  id: "m",
  name: "Manager",
  role: "Staff",
  permissions: [...ROLE_PRESETS.Manager, "staff.manage"],
  branchIds: ["b1"],
  archivedBranchIds: [],
};
const cashier: Target = {
  id: "c",
  role: "Staff",
  permissions: ROLE_PRESETS.Cashier,
  branchIds: ["b1"],
  archivedBranchIds: [],
};

describe("staff managers", () => {
  it("lets a manager add a cashier to their branch", () => {
    expect(assignDenial(manager, { permissions: ROLE_PRESETS.Cashier, branchIds: ["b1"] })).toBeNull();
  });

  it.each(["salary.view", "bill.delete", "purchases.pay"] as const)("refuses to grant %s", (k) => {
    expect(assignDenial(manager, { permissions: [k], branchIds: ["b1"] })).toBe("CANNOT_GRANT");
  });

  it("lets a manager grant staff.manage, which they hold themselves", () => {
    expect(assignDenial(manager, { permissions: ["staff.manage"], branchIds: ["b1"] })).toBeNull();
  });

  it("refuses a branch outside their own, and refuses no branch", () => {
    expect(assignDenial(manager, { permissions: ROLE_PRESETS.Cashier, branchIds: ["b2"] })).toBe(
      "BRANCH_NOT_ALLOWED",
    );
    expect(assignDenial(manager, { permissions: ROLE_PRESETS.Cashier, branchIds: [] })).toBe(
      "BRANCH_NOT_ALLOWED",
    );
  });

  it("refuses to edit an Admin in the same branch", () => {
    const admin: Target = { ...cashier, id: "a", permissions: ROLE_PRESETS.Admin };
    expect(editDenial(manager, admin)).toBe("STAFF_HAS_MORE_ACCESS");
  });

  it("lets a manager edit a cashier in their branch", () => {
    expect(editDenial(manager, cashier)).toBeNull();
  });

  it("hides staff with no branches, or with one outside the manager's", () => {
    const unassigned: Target = { ...cashier, id: "u", branchIds: [] };
    const mixed: Target = { ...cashier, id: "x", branchIds: ["b1", "b2"] };
    expect(editDenial(manager, unassigned)).toBe("NOT_FOUND");
    expect(editDenial(manager, mixed)).toBe("NOT_FOUND");
  });

  it("hides a person who had an archived branch the manager does not share", () => {
    const restorable: Target = { ...cashier, id: "r", archivedBranchIds: ["b2"] };
    expect(canSeeStaff(manager, restorable)).toBe(false);
    expect(editDenial(manager, restorable)).toBe("NOT_FOUND");
  });

  it("keeps a person manageable when the manager shares their archived branch too", () => {
    const sharesArchived: Actor = { ...manager, archivedBranchIds: ["b2"] };
    const restorable: Target = { ...cashier, id: "r", archivedBranchIds: ["b2"] };
    expect(canSeeStaff(sharesArchived, restorable)).toBe(true);
    expect(editDenial(sharesArchived, restorable)).toBeNull();
  });

  it("checks visibility before permissions, so an Admin in another branch is NOT_FOUND", () => {
    const admin: Target = { ...cashier, id: "a", branchIds: ["b2"], permissions: ROLE_PRESETS.Admin };
    expect(editDenial(manager, admin)).toBe("NOT_FOUND");
  });

  it("does not show anyone to a staff actor without staff.manage", () => {
    const noManage: Actor = { ...manager, permissions: ROLE_PRESETS.Manager };
    expect(canSeeStaff(noManage, cashier)).toBe(false);
    expect(editDenial(noManage, cashier)).toBe("NOT_FOUND");
  });

  it("protects the Owner, and refuses editing yourself", () => {
    const ownerTarget: Target = { id: "o", role: "Owner", permissions: [], branchIds: [], archivedBranchIds: [] };
    const self: Target = { ...cashier, id: "m", permissions: manager.permissions };
    expect(editDenial(manager, ownerTarget)).toBe("OWNER_PROTECTED");
    expect(editDenial(manager, self)).toBe("CANNOT_EDIT_SELF");
  });

  it("grants their own keys plus the Manager, Cashier and Storekeeper presets, and nothing else", () => {
    const grantable = grantableBy(manager);
    expect(grantable.has("bill.create")).toBe(true);
    expect(grantable.has("staff.manage")).toBe(true);
    expect(grantable.has("salary.view")).toBe(false);
    expect(grantable.has("bill.delete")).toBe(false);
    expect(grantable.has("purchases.pay")).toBe(false);
  });
});

describe("the Owner", () => {
  it("can edit any staff member, including an Admin and one with an archived branch", () => {
    const admin: Target = { ...cashier, id: "a", branchIds: [], permissions: ROLE_PRESETS.Admin };
    const restorable: Target = { ...cashier, id: "r", archivedBranchIds: ["b2"] };
    expect(editDenial(owner, admin)).toBeNull();
    expect(editDenial(owner, restorable)).toBeNull();
    expect(canSeeStaff(owner, restorable)).toBe(true);
  });

  it("grants any permission, with no branches", () => {
    expect(assignDenial(owner, { permissions: ALL_PERMISSIONS, branchIds: [] })).toBeNull();
  });

  it("still cannot edit the Owner's own record here", () => {
    const ownerTarget: Target = { id: "o", role: "Owner", permissions: [], branchIds: [], archivedBranchIds: [] };
    expect(editDenial(owner, ownerTarget)).toBe("OWNER_PROTECTED");
  });

  it("grants everything", () => {
    expect(grantableBy(owner).size).toBe(ALL_PERMISSIONS.length);
  });
});
