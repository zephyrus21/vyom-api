// Report column shapes, shared by the report builders and the Excel writer. Money, quantity and percent cells are
// decimal strings, a count is a whole number, dates are "YYYY-MM-DD" and times "YYYY-MM-DD HH:MM" in the shop's time.
import { z } from "zod";

export const columnKind = z.enum(["text", "money", "qty", "count", "date", "time", "percent"]);
export const column = z.object({ key: z.string(), label: z.string(), kind: columnKind });
export type Column = z.infer<typeof column>;
export type Cell = string | number | null;

export const reportGroup = z.enum(["Sales", "Profit", "Stock", "Assets", "Customers", "Money", "Suppliers", "Staff", "GST"]);
export type Group = z.infer<typeof reportGroup>;
/** What a report can be asked for. "period" is from and to, "month" one month, "branch" one or all of one's own,
 * "use" goods for sale, own use or all, "show" purchases of goods, of assets or all. */
export const reportChoice = z.enum(["period", "month", "branch", "gstin", "use", "show"]);
export type Choice = z.infer<typeof reportChoice>;

export const reportListResponse = z.object({
  reports: z.array(
    z.object({ key: z.string(), group: reportGroup, title: z.string(), choices: z.array(reportChoice), gstins: z.array(z.string()).optional() }),
  ),
});

// The database has no year 0, and no shop has figures from before 1900.
const YEAR = /^(19|[2-9]\d)/;
export const reportQuery = z.object({
  from: z.iso.date().regex(YEAR).optional(),
  to: z.iso.date().regex(YEAR).optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).regex(YEAR).optional(),
  branch: z.string().optional(), // none: all of one's own
  gstin: z.string().optional(),
  use: z.enum(["all", "sale", "own"]).optional(),
  show: z.enum(["goods", "assets", "all"]).optional(), // as in the purchases list
});

const cell = z.union([z.string(), z.number(), z.null()]);
/** A figure above the tables, formatted by its kind like a cell. */
export const summaryItem = z.object({ label: z.string(), value: z.string(), kind: columnKind });
export type Summary = z.infer<typeof summaryItem>;

export const reportResponse = z.object({
  key: z.string(),
  title: z.string(),
  // Only what the report's choices use.
  from: z.string().optional(),
  to: z.string().optional(),
  month: z.string().optional(),
  branches: z.string(), // "All branches", or their names
  madeAt: z.string(), // "YYYY-MM-DD HH:MM" in the shop's time
  summary: z.array(summaryItem),
  tables: z.array(
    z.object({
      name: z.string(),
      columns: z.array(column),
      rows: z.array(z.array(cell)),
      total: z.array(cell).optional(), // of all rows, also those not shown
      note: z.string().optional(),
      more: z.number().int(), // rows not shown
    }),
  ),
});
export type ReportAnswer = z.infer<typeof reportResponse>;
