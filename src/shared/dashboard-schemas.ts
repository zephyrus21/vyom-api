// The dashboard's cards: their rights, the saved order, and what each card answers. Money is decimal strings.
import { z } from "zod";
import { billMethod } from "./bill-schemas.ts";
import { billSearchResponse } from "./billing-schemas.ts";
import type { PermissionKey } from "./permissions.ts";
import { date } from "./product-schemas.ts";

/** Every card, in the order a person first sees them. In an order a person has saved, a new one goes at the end. */
export const CARDS = ["figures", "attention", "days", "paid", "bills", "best", "earned", "categories", "money", "udhaar", "dues", "attendance", "consumables", "assets"] as const;
export type Card = (typeof CARDS)[number];

/** What a card needs, besides `dashboard.view`. Each line of "attention" has its own right. */
export const CARD_NEEDS: Record<Card, PermissionKey[]> = {
  figures: [],
  earned: ["dashboard.profit", "salary.view", "expense.view"],
  attention: [],
  days: [],
  paid: [],
  best: [],
  categories: [],
  bills: ["bill.history"],
  money: ["cashbook.view"],
  udhaar: ["customers.view"],
  dues: ["suppliers.financial"],
  attendance: ["attendance.view"],
  consumables: ["consumables.view"],
  assets: ["assets.view"],
};

export type CardPrefs = { hidden: Card[]; order: Card[] };

/** Saved names as today's cards: unknown and repeated ones are dropped, and cards the order lacks go at its end. */
export function cardPrefs(saved: { hidden: string[]; order: string[] }): CardPrefs {
  const known = (names: string[]) => [...new Set(names)].filter((n): n is Card => (CARDS as readonly string[]).includes(n));
  const order = known(saved.order);
  return { hidden: known(saved.hidden), order: [...order, ...CARDS.filter((c) => !order.includes(c))] };
}

const names = z.array(z.string().max(40)).max(100);
export const dashboardPrefsBody = z.strictObject({ hidden: names, order: names });
export const dashboardPrefs = z.object({ hidden: z.array(z.enum(CARDS)), order: z.array(z.enum(CARDS)) });

const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
export const dashboardQuery = z
  .strictObject({
    from: date,
    to: date,
    branch: z.uuid().optional(), // left out: all of one's own
    compare: z.enum(["days", "month"]).optional(), // "month": with the same days of the month before
  })
  .refine((q) => q.from >= "1900", "Choose a later year.")
  .refine((q) => q.from <= q.to, "The first day is after the last one.")
  .refine((q) => days(q.from, q.to) <= 366, "Choose 366 days or fewer.");

const before = { sales: z.string(), bills: z.number(), items: z.string() };
const branchOf = { branchId: z.string(), branchName: z.string() };

export const dashboardResponses = {
  figures: z.object({
    ...before,
    before: z.object({ ...before, profit: z.string().optional() }).nullable(), // null: nothing to compare with
    profit: z
      .object({ profit: z.string(), knownSales: z.string(), cost: z.string(), unknownSales: z.string(), notFinal: z.string() })
      .optional(),
  }),
  earned: z.object({
    month: z.string(),
    earned: z.string(),
    profit: z.string(),
    losses: z.string(),
    used: z.string(),
    expenses: z.string(),
    charges: z.string(),
    staff: z.string(),
    otherIncome: z.string(),
    notCounted: z.string(),
    unknownSales: z.string(),
    notFinal: z.string(), // of the goods' cost, what a delivery's price can still change
    // Beside `earned`, never part of it; only with items.cost.
    assetsBought: z.string().optional(),
    assetsSold: z.string().optional(),
    open: z.object({ monthOver: z.boolean(), unpaidPeople: z.number(), waitingExpenses: z.number(), lossesWithoutCost: z.number(), usedWithoutCost: z.number() }),
  }),
  attention: z.object({
    lines: z.array(
      z.object({
        kind: z.enum([
          "low_stock", "expiry", "expenses_waiting", "purchases_unpriced", "supplier_overdue", "attendance", "drawer",
          // Of own use, and of assets: each opens its list, narrowed to as many rows.
          "consumablesLow", "consumablesOut", "serviceDue", "warrantyEnds", "awayLong",
        ]),
        count: z.number(),
        branchId: z.string().nullable(), // null: of the whole shop
        branchName: z.string().nullable(),
        names: z.array(z.string()).optional(), // low_stock: up to 3 products, those out first
        amount: z.string().optional(), // drawer: what it should hold; supplier_overdue: the sum overdue
      }),
    ),
    // Who owes most among debts 30 days old or more. Only with customers.view; null: nobody.
    owing: z.object({ customerId: z.string(), name: z.string(), amount: z.string(), days: z.number() }).nullable().optional(),
  }),
  days: z.object({ unit: z.enum(["day", "week", "month"]), items: z.array(z.object({ from: z.string(), to: z.string(), sales: z.string(), before: z.string().nullable() })) }), // before: of the same days of the period before; null where that has none
  paid: z.object({ bills: z.number(), ways: z.array(z.object({ method: billMethod, amount: z.string() })) }), // as on the bills, GST included; only the ways used
  best: z.object({
    items: z.array(
      z.object({
        productId: z.string(),
        name: z.string(),
        unit: z.string(),
        qty: z.string(),
        sales: z.string(),
        profit: z.string().nullable().optional(), // null: no cost is known
        unknownSales: z.string().optional(),
      }),
    ),
  }),
  categories: z.object({
    items: z.array(
      z.object({
        categoryId: z.string().nullable(), // null: no category, or the round-off
        name: z.string(),
        sales: z.string(),
        profit: z.string().nullable().optional(),
        unknownSales: z.string().optional(),
      }),
    ),
  }),
  bills: z.object({ items: billSearchResponse.shape.items }),
  money: z.object({
    drawers: z.array(z.object({ ...branchOf, balance: z.string().nullable() })), // null: never counted
    banks: z.array(z.object({ id: z.string(), name: z.string(), balance: z.string() })).optional(),
  }),
  udhaar: z.object({ customers: z.number(), owed: z.string() }),
  dues: z.object({ suppliers: z.number(), owed: z.string(), overdue: z.string(), final: z.boolean() }),
  attendance: z.object({
    date: z.string(),
    present: z.number(),
    half: z.number(),
    off: z.number(),
    holiday: z.number(),
    notMarked: z.number(),
  }),
  // Of products for own use. `used`: this month, only with items.cost.
  consumables: z.object({ low: z.number(), out: z.number(), soon: z.number(), used: z.string().optional(), usedWithoutCost: z.number().int().optional() }),
  assets: z.object({ withPeople: z.number(), away: z.number(), serviceDue: z.number() }),
  // Not a card: it can't be hidden or ordered. `before`: the same weekday a week earlier, up to the same time of day;
  // null: nothing was sold that day. `hours`: of the shop's clock, `before` for the whole hour.
  today: z.object({ sales: z.string(), before: z.string().nullable(), hours: z.array(z.object({ hour: z.number(), sales: z.string(), before: z.string() })) }),
} satisfies Record<Card | "today", z.ZodType>;
export type DashboardResponse<C extends keyof typeof dashboardResponses> = z.infer<(typeof dashboardResponses)[C]>;
