import { describe, expect, it } from "vitest";
import {
  ALL_PERMISSIONS,
  AVAILABLE_PERMISSIONS,
  PERMISSION_CATALOG,
  PRESET_ROLES,
  ROLE_PRESETS,
  hasPermission,
  isPermissionKey,
  permissionLabel,
  presetForPerms,
  roleLabel,
  type Access,
  type PermissionKey,
  type PresetRole,
} from "./permissions.ts";

const owner: Access = { role: "Owner", permissions: [] };
const staff = (permissions: PermissionKey[]): Access => ({ role: "Staff", permissions });
const preset = (role: PresetRole): Access => staff(ROLE_PRESETS[role]);

describe("hasPermission", () => {
  it("owner holds every key in the catalogue, with no permissions stored", () => {
    for (const key of ALL_PERMISSIONS) expect(hasPermission(owner, key), key).toBe(true);
  });
  it("null has nothing", () => {
    expect(hasPermission(null, "bill.create")).toBe(false);
  });
  it("staff hold exactly what they were granted", () => {
    const s = staff(["bill.create"]);
    expect(hasPermission(s, "bill.create")).toBe(true);
    expect(hasPermission(s, "bill.discount")).toBe(false);
    expect(hasPermission(s, "stock.view")).toBe(false);
  });
});

describe("catalogue", () => {
  it("has no duplicate keys across groups", () => {
    expect(new Set(ALL_PERMISSIONS).size).toBe(ALL_PERMISSIONS.length);
  });
  it("rejects unknown keys and non-strings", () => {
    expect(isPermissionKey("stock.view")).toBe(true);
    expect(isPermissionKey("stock.teleport")).toBe(false);
    expect(isPermissionKey(42)).toBe(false);
  });
  it("every preset grants only catalogue keys", () => {
    for (const role of PRESET_ROLES) {
      for (const key of ROLE_PRESETS[role]) {
        expect(isPermissionKey(key), `${role} → ${key}`).toBe(true);
      }
    }
  });
  it("shows the keys of the features built so far in the Settings grid, and no others", () => {
    expect(new Set(AVAILABLE_PERMISSIONS)).toEqual(
      new Set<PermissionKey>([
        "ai.use",
        "store.settings", "store.status", "store.lists", "staff.manage", "activity.view",
        "stock.view", "stock.in", "stock.out", "stock.expiry",
        "items.create", "items.edit", "items.delete", "items.cost",
        "bill.create", "bill.discount", "bill.print", "bill.cancel", "bill.history", "bill.return", "bill.return_any",
        "customers.view", "customers.edit", "credit.give", "credit.receive", "credit.manage",
        "loyalty.redeem", "loyalty.settings",
        "cashbook.view", "cashbook.entry", "cashbook.close", "cashbook.bank", "expense.view", "expense.create", "expense.pay", "expense.cancel",
        "suppliers.view", "suppliers.create", "suppliers.edit", "suppliers.status", "purchases.create", "purchases.pay", "purchases.return", "suppliers.financial",
        "attendance.view", "attendance.edit", "salary.view", "salary.edit", "salary.pay", "advance.view", "advance.approve",
        "dashboard.view", "dashboard.profit", "reports.view", "reports.export", "suppliers.reports", "cashbook.reports",
        "consumables.view", "consumables.create", "consumables.edit", "consumables.delete", "consumables.issue", "consumables.adjust", "consumables.reports",
        "assets.view", "assets.create", "assets.edit", "assets.delete", "assets.assign", "assets.maintain", "assets.reports",
      ]),
    );
    for (const key of AVAILABLE_PERMISSIONS) expect(ALL_PERMISSIONS).toContain(key);
  });
  it("every entry carries a label and a hint for the Settings grid", () => {
    for (const group of PERMISSION_CATALOG) {
      expect(group.title.length).toBeGreaterThan(0);
      expect(group.perms.length).toBeGreaterThan(0);
      for (const p of group.perms) {
        expect(p.label.length, p.key).toBeGreaterThan(0);
        expect(p.hint.length, p.key).toBeGreaterThan(0);
      }
    }
  });
  it("carries a human label for audit text", () => {
    expect(permissionLabel("loyalty.redeem")).toBe("Redeem loyalty points");
  });
});

describe("staff rights", () => {
  it("no longer offers the advance request step, and still knows its keys, so that stored roles keep them", () => {
    for (const key of ["advance.request", "advance.delete"] as const) {
      expect(AVAILABLE_PERMISSIONS).not.toContain(key);
      expect(isPermissionKey(key)).toBe(true);
    }
    expect(permissionLabel("advance.approve")).toBe("Give advances");
  });
});

describe("presets", () => {
  it("Admin holds everything grantable except the Owner-only keys (and purchases.pay)", () => {
    const ownerOnly = [
      "staff.manage", "salary.view", "salary.edit", "salary.pay",
      "advance.view", "advance.request", "advance.approve", "advance.delete",
    ];
    expect(new Set(ROLE_PRESETS.Admin)).toEqual(
      new Set([...ALL_PERMISSIONS.filter((k) => !ownerOnly.includes(k)), "purchases.pay"]),
    );
  });

  it("no preset grants staff.manage, salary or advance keys", () => {
    const ownerOnly = [
      "staff.manage", "salary.view", "salary.edit", "salary.pay",
      "advance.view", "advance.request", "advance.approve", "advance.delete",
    ] as const;
    for (const role of PRESET_ROLES) {
      for (const key of ownerOnly) {
        expect(ROLE_PRESETS[role].includes(key), `${role} → ${key}`).toBe(false);
      }
    }
    for (const key of ownerOnly) expect(hasPermission(owner, key), key).toBe(true);
  });

  it("Cashier runs the counter: bill, discount, cancel", () => {
    const c = preset("Cashier");
    expect(hasPermission(c, "bill.create")).toBe(true);
    expect(hasPermission(c, "bill.discount")).toBe(true);
    expect(hasPermission(c, "bill.cancel")).toBe(true);
  });

  it("Cashier sees no cost, no profit, no stock page, and cannot delete", () => {
    const c = preset("Cashier");
    expect(hasPermission(c, "bill.delete")).toBe(false);
    expect(hasPermission(c, "items.cost")).toBe(false);
    expect(hasPermission(c, "dashboard.profit")).toBe(false);
    expect(hasPermission(c, "dashboard.view")).toBe(false);
    expect(hasPermission(c, "stock.view")).toBe(false);
  });

  it("Storekeeper moves stock, never sees cost, profit or the till", () => {
    const s = preset("Storekeeper");
    expect(hasPermission(s, "stock.in")).toBe(true);
    expect(hasPermission(s, "items.cost")).toBe(false);
    expect(hasPermission(s, "dashboard.profit")).toBe(false);
    expect(hasPermission(s, "bill.create")).toBe(false);
    expect(hasPermission(s, "customers.view")).toBe(false);
  });

  it("Manager owns the stockroom, customers, reports and store status", () => {
    const m = preset("Manager");
    expect(hasPermission(m, "stock.in")).toBe(true);
    expect(hasPermission(m, "items.cost")).toBe(true);
    expect(hasPermission(m, "customers.edit")).toBe(true);
    expect(hasPermission(m, "reports.view")).toBe(true);
    expect(hasPermission(m, "store.status")).toBe(true);
    expect(hasPermission(m, "store.lists")).toBe(true);
  });

  it("Manager has no dashboard, no till and cannot configure or staff", () => {
    const m = preset("Manager");
    expect(hasPermission(m, "dashboard.view")).toBe(false);
    expect(hasPermission(m, "dashboard.profit")).toBe(false);
    expect(hasPermission(m, "bill.create")).toBe(false);
    expect(hasPermission(m, "bill.discount")).toBe(false);
    expect(hasPermission(m, "bill.cancel")).toBe(false);
    expect(hasPermission(m, "bill.history")).toBe(false);
    expect(hasPermission(m, "store.settings")).toBe(false);
    expect(hasPermission(m, "staff.manage")).toBe(false);
  });

  it("Cashier and Manager overlap exactly on customers, cashbook counting and logging expenses", () => {
    const shared = ROLE_PRESETS.Cashier.filter((k) => ROLE_PRESETS.Manager.includes(k));
    expect(shared.sort()).toEqual([
      "cashbook.close",
      "credit.receive",
      "customers.edit",
      "customers.view",
      "expense.create",
      "expense.view",
    ]);
  });

  it("a Cashier logs an expense but cannot pay or void one", () => {
    const c = preset("Cashier");
    expect(hasPermission(c, "expense.view")).toBe(true);
    expect(hasPermission(c, "expense.create")).toBe(true);
    expect(hasPermission(c, "expense.pay")).toBe(false);
    expect(hasPermission(c, "expense.cancel")).toBe(false);
  });

  it("a Manager approves and pays, but voiding a paid expense is Admin only", () => {
    const m = preset("Manager");
    expect(hasPermission(m, "expense.pay")).toBe(true);
    expect(hasPermission(m, "expense.cancel")).toBe(false);
    expect(hasPermission(preset("Admin"), "expense.cancel")).toBe(true);
    expect(hasPermission(owner, "expense.cancel")).toBe(true);
  });

  it("Storekeeper has no expense access at all", () => {
    const s = preset("Storekeeper");
    for (const k of ["expense.view", "expense.create", "expense.pay", "expense.cancel"] as const) {
      expect(hasPermission(s, k), k).toBe(false);
    }
  });

  it("a Cashier counts and closes the drawer but cannot reopen a day or adjust entries", () => {
    const c = preset("Cashier");
    expect(hasPermission(c, "cashbook.close")).toBe(true);
    expect(hasPermission(c, "cashbook.reopen")).toBe(false);
    expect(hasPermission(c, "cashbook.entry")).toBe(false);
  });

  it("reopening a closed day is Admin and Owner only", () => {
    expect(hasPermission(preset("Admin"), "cashbook.reopen")).toBe(true);
    expect(hasPermission(owner, "cashbook.reopen")).toBe(true);
    expect(hasPermission(preset("Manager"), "cashbook.reopen")).toBe(false);
    expect(hasPermission(preset("Cashier"), "cashbook.reopen")).toBe(false);
    expect(hasPermission(preset("Storekeeper"), "cashbook.reopen")).toBe(false);
  });

  it("Storekeeper never sees the cashbook", () => {
    const s = preset("Storekeeper");
    expect(hasPermission(s, "cashbook.view")).toBe(false);
    expect(hasPermission(s, "cashbook.entry")).toBe(false);
    expect(hasPermission(s, "cashbook.close")).toBe(false);
  });

  it("Admin and Manager can both write cashbook entries", () => {
    expect(hasPermission(preset("Admin"), "cashbook.entry")).toBe(true);
    expect(hasPermission(preset("Manager"), "cashbook.entry")).toBe(true);
  });

  it("attendance is supervisory: Admin and Manager only", () => {
    expect(hasPermission(preset("Admin"), "attendance.view")).toBe(true);
    expect(hasPermission(preset("Manager"), "attendance.edit")).toBe(true);
    expect(hasPermission(preset("Cashier"), "attendance.view")).toBe(false);
    expect(hasPermission(preset("Storekeeper"), "attendance.view")).toBe(false);
  });

  it("the activity log is supervisory: Admin and Manager only", () => {
    expect(hasPermission(preset("Admin"), "activity.view")).toBe(true);
    expect(hasPermission(preset("Manager"), "activity.view")).toBe(true);
    expect(hasPermission(preset("Cashier"), "activity.view")).toBe(false);
    expect(hasPermission(preset("Storekeeper"), "activity.view")).toBe(false);
  });

  it("no preset below Admin can delete bills or items", () => {
    for (const role of ["Manager", "Cashier", "Storekeeper"] as PresetRole[]) {
      expect(hasPermission(preset(role), "bill.delete"), role).toBe(false);
      expect(hasPermission(preset(role), "items.delete"), role).toBe(false);
    }
  });

  it("advance keys are in no preset, Admin included, and the Owner still holds them", () => {
    for (const role of PRESET_ROLES) {
      for (const k of ["advance.view", "advance.request", "advance.approve", "advance.delete"] as const) {
        expect(ROLE_PRESETS[role], `${role} → ${k}`).not.toContain(k);
      }
    }
    expect(hasPermission(owner, "advance.approve")).toBe(true);
    expect(hasPermission(owner, "advance.delete")).toBe(true);
  });

  it("cashbook reports are supervisory: Admin, Manager and Owner", () => {
    expect(hasPermission(preset("Admin"), "cashbook.reports")).toBe(true);
    expect(hasPermission(preset("Manager"), "cashbook.reports")).toBe(true);
    expect(hasPermission(owner, "cashbook.reports")).toBe(true);
    expect(hasPermission(preset("Cashier"), "cashbook.reports")).toBe(false);
    expect(hasPermission(preset("Storekeeper"), "cashbook.reports")).toBe(false);
  });

  it("suppliers: Manager gets the data keys but never the money keys", () => {
    for (const k of [
      "suppliers.view", "suppliers.create", "suppliers.edit",
      "suppliers.status", "purchases.create", "suppliers.reports",
    ] as PermissionKey[]) {
      expect(ROLE_PRESETS.Manager, k).toContain(k);
    }
    expect(ROLE_PRESETS.Manager).not.toContain("purchases.pay");
    expect(ROLE_PRESETS.Manager).not.toContain("suppliers.financial");
    expect(ROLE_PRESETS.Manager).not.toContain("purchases.return");
  });

  it("suppliers: a Cashier gets nothing, a Storekeeper records quantities only", () => {
    const keys = ALL_PERMISSIONS.filter((p) => p.startsWith("suppliers.") || p.startsWith("purchases."));
    for (const k of keys) expect(ROLE_PRESETS.Cashier, k).not.toContain(k);
    expect(keys.filter((k) => ROLE_PRESETS.Storekeeper.includes(k))).toEqual(["suppliers.view", "purchases.create"]);
  });

  it("loyalty: a Cashier redeems but cannot configure; Admin has both", () => {
    expect(ROLE_PRESETS.Cashier).toContain("loyalty.redeem");
    expect(ROLE_PRESETS.Cashier).not.toContain("loyalty.settings");
    expect(ROLE_PRESETS.Admin).toContain("loyalty.settings");
    expect(ROLE_PRESETS.Admin).toContain("loyalty.redeem");
    for (const role of ["Manager", "Storekeeper"] as const) {
      expect(ROLE_PRESETS[role]).not.toContain("loyalty.settings");
      expect(ROLE_PRESETS[role]).not.toContain("loyalty.redeem");
    }
  });
});

describe("return rights", () => {
  const RIGHTS = ["bill.return", "bill.return_any"] as const;
  const held = (role: PresetRole) => RIGHTS.filter((k) => ROLE_PRESETS[role].includes(k));

  it("are both in Admin, the plain one only in Cashier, none elsewhere", () => {
    expect(held("Admin")).toEqual([...RIGHTS]);
    expect(held("Cashier")).toEqual(["bill.return"]);
    expect(held("Manager")).toEqual([]);
    expect(held("Storekeeper")).toEqual([]);
  });

  it("sit in the Billing group with their labels", () => {
    expect(PERMISSION_CATALOG.find((g) => g.title === "Billing")!.perms.map((p) => p.key)).toEqual(expect.arrayContaining([...RIGHTS]));
    expect(RIGHTS.map(permissionLabel)).toEqual(["Take returns and exchanges", "Return outside the rules"]);
  });
});

describe("cash book rights", () => {
  const has = (role: PresetRole, k: PermissionKey) => ROLE_PRESETS[role].includes(k);
  it("keep the drawer's balance from whoever counts it", () => {
    expect([has("Cashier", "cashbook.view"), has("Cashier", "cashbook.close"), has("Cashier", "expense.create"), has("Cashier", "expense.view")]).toEqual([false, true, true, true]);
  });
  it("give bank accounts to Admin only", () => {
    expect([has("Admin", "cashbook.bank"), has("Manager", "cashbook.bank"), has("Cashier", "cashbook.bank"), has("Manager", "cashbook.view")]).toEqual([true, false, false, true]);
  });
});

describe("presetForPerms / roleLabel", () => {
  it("round-trips every preset regardless of key order", () => {
    for (const role of PRESET_ROLES) {
      expect(presetForPerms(ROLE_PRESETS[role])).toBe(role);
      expect(presetForPerms([...ROLE_PRESETS[role]].reverse())).toBe(role);
    }
  });
  it("a set that matches no preset is Custom, and removing one key leaves a preset", () => {
    expect(presetForPerms(["bill.create", "store.settings"])).toBe("Custom");
    expect(presetForPerms(ROLE_PRESETS.Cashier.slice(1))).toBe("Custom");
  });
  it("labels Owner, presets, Custom and No access distinctly", () => {
    expect(roleLabel(owner)).toBe("Owner");
    expect(roleLabel(preset("Manager"))).toBe("Manager");
    expect(roleLabel(staff(["bill.create", "store.lists"]))).toBe("Custom");
    expect(roleLabel(staff([]))).toBe("No access");
  });
});

describe("udhaar rights", () => {
  const CREDIT = ["credit.give", "credit.receive", "credit.manage"] as const;
  const held = (role: PresetRole) => CREDIT.filter((k) => ROLE_PRESETS[role].includes(k));

  it("sit in the Customers group", () => {
    const group = PERMISSION_CATALOG.find((g) => g.title === "Customers")!;
    expect(group.perms.map((p) => p.key)).toEqual(["customers.view", "customers.edit", ...CREDIT]);
  });

  it("are all in Admin, receiving and managing in Manager, receiving only in Cashier", () => {
    expect(held("Admin")).toEqual([...CREDIT]);
    expect(held("Manager")).toEqual(["credit.receive", "credit.manage"]);
    expect(held("Cashier")).toEqual(["credit.receive"]);
    expect(held("Storekeeper")).toEqual([]);
  });

  it("leave deleting bills unavailable", () => {
    expect(AVAILABLE_PERMISSIONS).not.toContain("bill.delete");
  });
});

describe("loyalty rights", () => {
  it("can both be ticked, now that loyalty exists", () => {
    expect(AVAILABLE_PERMISSIONS).toEqual(expect.arrayContaining(["loyalty.redeem", "loyalty.settings"]));
  });
});
