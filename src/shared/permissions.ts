/** Every permission key. The API's requirePermission guard enforces them on each route. */
export type PermissionKey =
  // Vyom AI
  | "ai.use"
  // Dashboard
  | "dashboard.view"
  | "dashboard.profit"
  // Billing
  | "bill.create"
  | "bill.discount"
  | "bill.print"
  | "bill.cancel"
  | "bill.delete"
  | "bill.history"
  | "bill.return"
  | "bill.return_any"
  | "loyalty.redeem"
  // Inventory
  | "stock.view"
  | "stock.in"
  | "stock.out"
  | "stock.expiry"
  | "items.create"
  | "items.edit"
  | "items.delete"
  | "items.cost"
  // Customers
  | "customers.view"
  | "customers.edit"
  | "credit.give"
  | "credit.receive"
  | "credit.manage"
  // Loyalty
  | "loyalty.settings"
  // Reports
  | "reports.view"
  | "reports.export"
  // Attendance
  | "attendance.view"
  | "attendance.edit"
  // Salary
  | "salary.view"
  | "salary.edit"
  | "salary.pay"
  // Advances
  | "advance.view"
  | "advance.request"
  | "advance.approve"
  | "advance.delete"
  // Suppliers & Purchasing
  | "suppliers.view"
  | "suppliers.create"
  | "suppliers.edit"
  | "suppliers.status"
  | "purchases.create"
  | "purchases.pay"
  | "purchases.return"
  | "suppliers.financial"
  | "suppliers.reports"
  // Cashbook
  | "cashbook.view"
  | "cashbook.entry"
  | "cashbook.close"
  | "cashbook.reopen"
  | "cashbook.reports"
  | "cashbook.bank"
  // Expenses
  | "expense.view"
  | "expense.create"
  | "expense.pay"
  | "expense.cancel"
  // Assets
  | "assets.view"
  | "assets.create"
  | "assets.edit"
  | "assets.delete"
  | "assets.assign"
  | "assets.maintain"
  | "assets.reports"
  // Consumables
  | "consumables.view"
  | "consumables.create"
  | "consumables.edit"
  | "consumables.delete"
  | "consumables.issue"
  | "consumables.adjust"
  | "consumables.reports"
  // Store admin
  | "store.settings"
  | "store.status"
  | "store.lists"
  | "staff.manage"
  | "activity.view";

/** Who is acting: the Owner holds everything, staff hold exactly `permissions`. */
export type Access = { role: "Owner" | "Staff"; permissions: PermissionKey[] };

export function hasPermission(who: Access | null, key: PermissionKey): boolean {
  if (!who) return false;
  if (who.role === "Owner") return true;
  return who.permissions.includes(key);
}

export interface PermissionMeta {
  key: PermissionKey;
  label: string;
  hint: string;
}

export interface PermissionGroup {
  title: string;
  perms: PermissionMeta[];
}

/** Everything an Owner can hand out, grouped the way the Settings grid shows it. */
export const PERMISSION_CATALOG: PermissionGroup[] = [
  {
    title: "Vyom AI",
    perms: [
      { key: "ai.use", label: "Use Vyom AI", hint: "Ask the assistant; it sees only what this person may see" },
    ],
  },
  {
    title: "Dashboard",
    perms: [
      { key: "dashboard.view", label: "View dashboard", hint: "Sales KPIs, charts and stock health" },
      { key: "dashboard.profit", label: "View profit & margins", hint: "Cost of goods, profit and margin figures" },
    ],
  },
  {
    title: "Billing",
    perms: [
      { key: "bill.create", label: "Create bills", hint: "Ring up sales at the counter" },
      { key: "bill.discount", label: "Apply discounts", hint: "Reduce a bill by a percentage or flat amount" },
      { key: "bill.print", label: "Print receipts", hint: "Print and reprint thermal receipts" },
      { key: "bill.cancel", label: "Cancel bills", hint: "Void a bill and return its stock" },
      { key: "bill.delete", label: "Delete bills", hint: "Permanently remove a bill — leaves no trail" },
      { key: "bill.history", label: "View bill history", hint: "Browse and search past bills" },
      { key: "bill.return", label: "Take returns and exchanges", hint: "Take goods back or swap them, within the shop's return rules" },
      { key: "bill.return_any", label: "Return outside the rules", hint: "Take back past the time limit, or a product that can't be returned" },
      { key: "loyalty.redeem", label: "Redeem loyalty points", hint: "Apply a customer's points as money off a bill" },
    ],
  },
  {
    title: "Inventory",
    perms: [
      { key: "stock.view", label: "View stock & quantities", hint: "Open the Stock page and see levels of goods for sale" },
      { key: "stock.in", label: "Add stock", hint: "Receive deliveries of goods for sale" },
      { key: "stock.out", label: "Remove stock", hint: "Record wastage, damage and use of goods for sale" },
      { key: "stock.expiry", label: "Manage expiry & write-offs", hint: "Edit expiry dates and write off expired goods for sale" },
      { key: "items.create", label: "Create items", hint: "Add new products for sale" },
      { key: "items.edit", label: "Edit items", hint: "Change products for sale and prices, for every branch" },
      { key: "items.delete", label: "Delete items", hint: "Permanently remove a product for sale" },
      { key: "items.cost", label: "View & set purchase price", hint: "See and enter what was paid to the supplier, for consumables too" },
    ],
  },
  {
    title: "Customers",
    perms: [
      { key: "customers.view", label: "View customers", hint: "Browse the customer directory and spend" },
      { key: "customers.edit", label: "Add & edit customers", hint: "Create and update customer records" },
      { key: "credit.give", label: "Give udhaar", hint: "Put a bill, or part of it, on a customer's account" },
      { key: "credit.receive", label: "Receive udhaar payments", hint: "Take money against what a customer owes" },
      { key: "credit.manage", label: "Manage udhaar", hint: "Limits, old balances, write-offs, reversals and handing back credit" },
    ],
  },
  {
    title: "Reports",
    perms: [
      { key: "reports.view", label: "View reports", hint: "Open the Reports page" },
      { key: "reports.export", label: "Export to Excel", hint: "Download report workbooks" },
    ],
  },
  {
    title: "Attendance",
    perms: [
      { key: "attendance.view", label: "View attendance", hint: "See who was present, on a day off or on holiday, and days off used" },
      { key: "attendance.edit", label: "Record & edit attendance", hint: "Mark the day, and change or clear marks; also needs View attendance" },
    ],
  },
  {
    title: "Salary",
    perms: [
      { key: "salary.view", label: "View salaries & payroll", hint: "See pay, payslips, payments and advances" },
      { key: "salary.edit", label: "Set salaries & run payroll", hint: "Set pay, confirm and undo payslips; also needs View salaries & payroll" },
      { key: "salary.pay", label: "Record payments", hint: "Pay someone, and undo a payment; also needs View salaries & payroll" },
    ],
  },
  {
    title: "Advances",
    perms: [
      { key: "advance.view", label: "View advances & balances", hint: "See what each employee owes and their advance history, without their pay" },
      { key: "advance.request", label: "Record advances", hint: "Put in a request for an advance against salary" },
      { key: "advance.approve", label: "Give advances", hint: "Give an advance, take one back in money and undo both; also needs a right to see them" },
      { key: "advance.delete", label: "Delete decided advances", hint: "Undo a mistaken approval or refusal — leaves no trail" },
    ],
  },
  {
    title: "Suppliers & Purchasing",
    perms: [
      { key: "suppliers.view", label: "View suppliers", hint: "See suppliers, what was bought from them, and the branch's purchases" },
      { key: "suppliers.create", label: "Add suppliers", hint: "Add a new supplier" },
      { key: "suppliers.edit", label: "Edit suppliers", hint: "Change name, contact, address, GSTIN or days to pay" },
      { key: "suppliers.status", label: "Activate & deactivate suppliers", hint: "Put a supplier away without losing their history" },
      { key: "purchases.create", label: "Record purchases", hint: "Record, change and cancel purchases and goods made here" },
      { key: "purchases.pay", label: "Record supplier payments", hint: "Pay a supplier, and undo a payment" },
      { key: "purchases.return", label: "Raise purchase returns", hint: "Return goods to a supplier; also needs View & set purchase price" },
      { key: "suppliers.financial", label: "View supplier money", hint: "What is owed, due and unpaid bills, and payments" },
      { key: "suppliers.reports", label: "Supplier reports", hint: "The six purchase reports and their exports" },
    ],
  },
  {
    title: "Cashbook",
    perms: [
      { key: "cashbook.view", label: "View cash book", hint: "The branch's drawer balance, its lines and counts" },
      { key: "cashbook.entry", label: "Money in, out and moves", hint: "Record money put in or taken out, move it between drawer and bank, and undo those entries" },
      { key: "cashbook.close", label: "Count the drawer", hint: "Count the cash and see whether any is missing or extra" },
      { key: "cashbook.bank", label: "Bank accounts", hint: "Balances and lines of the shop's bank accounts, and checking them against the bank" },
      { key: "cashbook.reopen", label: "Reopen a closed day", hint: "Unlock a day that was already counted — needs a written reason" },
      { key: "cashbook.reports", label: "Financial reports", hint: "Day book, cash flow, expense and discrepancy reports" },
    ],
  },
  {
    title: "Expenses",
    perms: [
      { key: "expense.view", label: "View expenses", hint: "All of the branch's expenses; without this, only those one recorded" },
      { key: "expense.create", label: "Record expenses", hint: "Record what was spent; without the pay right it waits for approval" },
      { key: "expense.pay", label: "Approve & pay expenses", hint: "Record an expense as paid, or approve and refuse others'" },
      { key: "expense.cancel", label: "Cancel paid expenses", hint: "Cancel a paid expense and put the money back" },
    ],
  },
  {
    title: "Assets",
    perms: [
      { key: "assets.view", label: "View assets", hint: "The asset register, who has what, and the history" },
      { key: "assets.create", label: "Add assets", hint: "Register a new machine, device or vehicle" },
      { key: "assets.edit", label: "Edit assets", hint: "Change details, and mark one out of order, lost or found" },
      { key: "assets.delete", label: "Retire & remove assets", hint: "Mark one as gone and undo that; delete one entered by mistake" },
      { key: "assets.assign", label: "Issue, return & transfer", hint: "Give an asset to someone, take it back, pass it on, move it to another branch" },
      { key: "assets.maintain", label: "Repairs & servicing", hint: "Send for repair, take back from repair, and record service" },
      { key: "assets.reports", label: "Asset reports", hint: "The reports on assets" },
    ],
  },
  {
    title: "Consumables",
    perms: [
      { key: "consumables.view", label: "View consumables", hint: "See stock, uses and warnings of products for own use" },
      { key: "consumables.create", label: "Add consumables", hint: "Add products for own use" },
      { key: "consumables.edit", label: "Edit consumables", hint: "Change products for own use" },
      { key: "consumables.delete", label: "Remove consumables", hint: "Put products for own use away for good" },
      { key: "consumables.issue", label: "Receive, issue & return stock", hint: "Use them up and put back, and add stock that arrives" },
      { key: "consumables.adjust", label: "Adjust, wastage & expiry", hint: "Count, and take out what is wasted or expired" },
      { key: "consumables.reports", label: "Consumable reports", hint: "The reports on products for own use" },
    ],
  },
  {
    title: "Store admin",
    perms: [
      { key: "store.settings", label: "Store profile & tax", hint: "Name, address, GST, tax rate, thresholds, logo" },
      { key: "store.status", label: "Open & close store", hint: "Toggle whether the store is trading" },
      { key: "store.lists", label: "Manage lists", hint: "Categories, units and stock-out reasons" },
      { key: "loyalty.settings", label: "Loyalty programme setup", hint: "Turn the programme on or off and set earn, redemption and occasion rates" },
      { key: "staff.manage", label: "Manage staff", hint: "Add logins and change their permissions; add, change and put away people" },
      { key: "activity.view", label: "View activity log", hint: "Who changed stock, when and why" },
    ],
  },
];

/** Every grantable key, in catalogue order. */
export const ALL_PERMISSIONS: PermissionKey[] = PERMISSION_CATALOG.flatMap((g) =>
  g.perms.map((p) => p.key),
);

const LABELS = new Map<PermissionKey, string>(
  PERMISSION_CATALOG.flatMap((g) => g.perms.map((p) => [p.key, p.label] as const)),
);

/** Human label for a key, for audit entries and summaries. */
export const permissionLabel = (key: PermissionKey): string => LABELS.get(key) ?? key;

/** True if `value` is a catalogue key. Input validation uses this. */
export const isPermissionKey = (value: unknown): value is PermissionKey =>
  typeof value === "string" && LABELS.has(value as PermissionKey);

/** Keys whose feature exists so far. The rest stay in the catalogue for later stages. */
export const AVAILABLE_PERMISSIONS: PermissionKey[] = [
  "ai.use",
  "store.settings",
  "store.status",
  "store.lists",
  "staff.manage",
  "activity.view",
  "stock.view",
  "stock.in",
  "stock.out",
  "stock.expiry",
  "items.create",
  "items.edit",
  "items.delete",
  "items.cost",
  "bill.create",
  "bill.discount",
  "bill.print",
  "bill.cancel",
  "bill.history",
  "bill.return",
  "bill.return_any",
  "customers.view",
  "customers.edit",
  "credit.give",
  "credit.receive",
  "credit.manage",
  "loyalty.redeem",
  "loyalty.settings",
  "cashbook.view",
  "cashbook.entry",
  "cashbook.close",
  "cashbook.bank",
  "expense.view",
  "expense.create",
  "expense.pay",
  "expense.cancel",
  "suppliers.view",
  "suppliers.create",
  "suppliers.edit",
  "suppliers.status",
  "purchases.create",
  "purchases.pay",
  "purchases.return",
  "suppliers.financial",
  "attendance.view",
  "attendance.edit",
  "salary.view",
  "salary.edit",
  "salary.pay",
  "advance.view",
  "advance.approve",
  "dashboard.view",
  "dashboard.profit",
  "reports.view",
  "reports.export",
  "suppliers.reports",
  "cashbook.reports",
  "consumables.view",
  "consumables.create",
  "consumables.edit",
  "consumables.delete",
  "consumables.issue",
  "consumables.adjust",
  "consumables.reports",
  "assets.view",
  "assets.create",
  "assets.edit",
  "assets.delete",
  "assets.assign",
  "assets.maintain",
  "assets.reports",
];

export type PresetRole = "Admin" | "Manager" | "Cashier" | "Storekeeper";

// ─── Presets ────────────────────────────────────────────────────────────────

/**
 * Starting points, not authorities. Choosing a preset copies its full set into
 * the user's permissions, which can then be edited. The role badge is derived
 * from the set, so it can never contradict the grants.
 *
 * The two staff roles are disjoint by design: Cashier owns the counter, Manager
 * owns the stockroom, customers, reports and store operations but never the
 * till or the dashboard. Storekeeper is Manager narrowed to stock and to receiving
 * goods, without what the shop paid (`items.cost`): with the price it shows the margin.
 *
 * The activity log and attendance are supervisory, so only Admin and Manager
 * get them. No preset below Admin gets `*.delete`: cancelling and writing off
 * leave an audit trail, deleting does not.
 */
/** Keys no preset grants — delegated one person at a time, or not at all. */
const OWNER_BY_DEFAULT: PermissionKey[] = [
  "staff.manage",
  "salary.view",
  "salary.edit",
  "salary.pay",
  // Advances are money against a salary, so they get the same treatment.
  "advance.view",
  "advance.request",
  "advance.approve",
  "advance.delete",
  // Paying a supplier is money leaving the till, so it gets the same treatment
  // as payroll: grantable, but in no preset.
  "purchases.pay",
];

export const ROLE_PRESETS: Record<PresetRole, PermissionKey[]> = {
  // Admin is the one preset trusted with supplier payments; every other
  // OWNER_BY_DEFAULT key stays delegated one person at a time.
  Admin: [
    ...ALL_PERMISSIONS.filter((k) => !OWNER_BY_DEFAULT.includes(k)),
    "purchases.pay",
  ],
  Manager: [
    "stock.view",
    "stock.in",
    "stock.out",
    "stock.expiry",
    "items.create",
    "items.edit",
    "items.cost",
    "customers.view",
    "customers.edit",
    "credit.receive",
    "credit.manage",
    "reports.view",
    "reports.export",
    "store.status",
    "store.lists",
    "activity.view",
    "suppliers.view",
    "suppliers.create",
    "suppliers.edit",
    "suppliers.status",
    "purchases.create",
    "suppliers.reports",
    "attendance.view",
    "attendance.edit",
    "cashbook.view",
    "cashbook.entry",
    "cashbook.close",
    "cashbook.reports",
    "expense.view",
    "expense.create",
    "expense.pay",
    // The register and the stockroom, but neither
    // retiring an asset nor removing an item — those are `*.delete`.
    "assets.view",
    "assets.create",
    "assets.edit",
    "assets.assign",
    "assets.maintain",
    "assets.reports",
    "consumables.view",
    "consumables.create",
    "consumables.edit",
    "consumables.issue",
    "consumables.adjust",
    "consumables.reports",
  ],
  Cashier: [
    "bill.create",
    "bill.discount",
    "bill.print",
    "bill.cancel",
    "bill.history",
    "bill.return",
    "loyalty.redeem",
    "customers.view",
    "customers.edit",
    "credit.receive",
    // Not cashbook.view: whoever counts the drawer should not see beforehand what should be in it.
    "cashbook.close",
    "expense.view",
    "expense.create",
  ],
  Storekeeper: [
    "stock.view",
    "stock.in",
    "stock.out",
    "stock.expiry",
    "items.create",
    "items.edit",
    // Records what came in: quantities only, without `items.cost`.
    "suppliers.view",
    "purchases.create",
    // Sees the register and moves consumable stock, but never issues an asset.
    "assets.view",
    "consumables.view",
    "consumables.issue",
    "consumables.adjust",
  ],
};

export const PRESET_ROLES = Object.keys(ROLE_PRESETS) as PresetRole[];

const sameSet = (a: PermissionKey[], b: PermissionKey[]): boolean =>
  a.length === b.length && a.every((k) => b.includes(k));

/** The preset a permission set matches exactly, or `Custom`. */
export function presetForPerms(perms: PermissionKey[]): PresetRole | "Custom" {
  return PRESET_ROLES.find((r) => sameSet(perms, ROLE_PRESETS[r])) ?? "Custom";
}

/** The badge to show: Owner, a preset name, Custom, or No access. */
export function roleLabel(who: Access): string {
  if (who.role === "Owner") return "Owner";
  if (who.permissions.length === 0) return "No access";
  return presetForPerms(who.permissions);
}
