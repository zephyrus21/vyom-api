// The bodies and answers of the cash book and bank account routes. Money is decimal text; `signed` may be below zero.
import { z } from "zod";
import { cashBack } from "./bill-schemas.ts";
import { LINE_KINDS } from "./cashbook.ts";
import { formatSignedMoney, parseMoney } from "./decimal.ts";
import { date, money, positiveMoney, requestId } from "./product-schemas.ts";

const memo = (what: string) => z.string().trim().max(200, `Use up to 200 characters for the ${what}.`);
const signedText = z.string();
// A balance as a bank shows it, which may be below zero.
export const signedMoney = z
  .string()
  .trim()
  .transform((input, ctx) => {
    try {
      const value = input.startsWith("-") ? -parseMoney(input.slice(1)) : parseMoney(input);
      if (value <= 999_999_999_999n && value >= -999_999_999_999n) return formatSignedMoney(value);
    } catch {
      // Reported below.
    }
    ctx.addIssue({ code: "custom", message: "Enter an amount such as 1999.50 or -500." });
    return z.NEVER;
  });

export const kind = z.enum(LINE_KINDS);
// The kinds a person picks for money in or out by hand.
export const moneyKind = z.enum(["owner_in", "loan_in", "other_in", "owner_out", "loan_out"]);
export const MONEY_IN_KINDS: readonly string[] = ["owner_in", "loan_in", "other_in"];
// When cash moved, asked for a drawer counted before. Left out means "now".
export const cashWhen = z.enum(["now", "before"]);
// The `lastCountAt` the form saw (null: never counted). Sent, a drawer counted since answers CASH_QUESTION.
export const seenCount = z.string().max(40).nullable().optional();

// ─── Lines ──────────────────────────────────────────────────────────────────

export const cashLineRow = z.object({
  id: z.uuid(),
  branchId: z.uuid(), // the drawer's branch; for a bank line, where it was recorded
  branchName: z.string(),
  accountId: z.uuid().nullable(), // null: the drawer
  accountName: z.string().nullable(),
  amount: signedText, // below zero: out
  way: z.enum(["cash", "upi", "card", "transfer", "cheque"]).nullable(),
  kind,
  onDate: z.string(),
  at: z.string(), // ISO, UTC
  by: z.string(),
  note: z.string(),
  // What the line belongs to, and its number (bill, return, receipt, expense, supplier payment or staff payment).
  ref: z.string().nullable(),
  billId: z.uuid().nullable(),
  returnId: z.uuid().nullable(),
  entryId: z.uuid().nullable(),
  customerId: z.uuid().nullable(),
  expenseId: z.uuid().nullable(),
  supplierPaymentId: z.uuid().nullable(),
  staffPaymentId: z.uuid().nullable(),
  personId: z.uuid().nullable(), // of a staff line: null for who may not see whose it is
  countNo: z.number().nullable(),
  checkId: z.uuid().nullable(),
  moveId: z.uuid().nullable(), // the lines of a move share it, their undo lines too
  undoes: z.uuid().nullable(),
  undone: z.boolean(),
  covers: z.uuid().nullable(), // of "already counted": the line it takes back out of the balance
  canUndo: z.boolean(), // the line can be undone by this person with cashbook.entry
});
export type CashLineRow = z.infer<typeof cashLineRow>;

// ─── Here ───────────────────────────────────────────────────────────────────

export const cashHereResponse = z.object({
  now: z.string(), // the server's time: send it as `openedAt` of a count
  today: z.string(), // the shop's day
  lastCountAt: z.string().nullable(), // null: this drawer was never counted
  accounts: z.array(z.object({ id: z.uuid(), name: z.string(), archived: z.boolean() })),
  upiAccountId: z.uuid(),
  cardAccountId: z.uuid(),
  waitingExpenses: z.number().optional(), // only with expense.pay
});

// ─── Drawer and counts ──────────────────────────────────────────────────────

export const drawerResponse = z.discriminatedUnion("counted", [
  z.object({ counted: z.literal(false) }),
  z.object({
    counted: z.literal(true),
    since: z.string(), // when it was last counted
    start: signedText, // what that count found
    // The open period, summed by kind and direction. start + these = balance.
    sums: z.array(z.object({ kind, amount: signedText })),
    balance: signedText,
  }),
]);

export const countBody = z.strictObject({
  requestKey: requestId,
  counted: money,
  note: memo("note").default(""),
  openedAt: z.iso.datetime({ offset: true }),
});

export const countRow = z.object({
  no: z.number(),
  at: z.string(),
  by: z.string(),
  expected: signedText.nullable(), // null for the first count, which writes "Start"
  counted: signedText,
  difference: signedText, // below zero: missing
  note: z.string(),
  laterNote: z.string().nullable(),
  mine: z.boolean(),
});
export const countResponse = countRow.extend({
  start: signedText.nullable(), // what the count before found
  moved: signedText.nullable(), // in less out since; null for the first
  // Money recorded between opening the form and saving: a likely reason for a difference.
  after: z.array(cashLineRow),
  afterSum: signedText,
});
export const countsQuery = z.object({ before: z.coerce.number().int().positive().optional() });
export const countsResponse = z.object({ counts: z.array(countRow), more: z.boolean() });
export const countDetailResponse = countRow.extend({
  start: signedText.nullable(),
  moved: signedText.nullable(),
  later: z.array(cashLineRow), // recorded after this count, for the time before it
  lines: z.array(cashLineRow).optional(), // the period's lines, newest first, 500 at most; only with cashbook.view
  moreLines: z.boolean().optional(),
});
export const laterNoteBody = z.strictObject({ note: memo("note").min(1, "Write the note.") });

// ─── Search ─────────────────────────────────────────────────────────────────

export const linesBody = z.strictObject({
  from: date.optional(),
  to: date.optional(),
  place: z.union([z.literal("drawer"), z.literal("bank"), z.uuid()]).optional(), // an account id, any account, the drawer
  direction: z.enum(["in", "out"]).optional(),
  kinds: z.array(kind).max(LINE_KINDS.length).optional(),
  before: z.uuid().optional(), // the last line of the page before
});
export const linesResponse = z.object({
  // Newest day first, 50 at most. `balance`: of the line's drawer or account up to this line, whatever the filters; null
  // before the drawer's first count, and for an account without cashbook.bank.
  lines: z.array(cashLineRow.extend({ balance: signedText.nullable() })),
  more: z.boolean(),
  totalIn: signedText,
  totalOut: signedText, // below zero
  // This branch's money from bills (less cancels and returns) and its expenses, of the dates only; null without cashbook.view.
  sales: signedText.nullable(),
  expenses: signedText.nullable(),
});

// ─── By hand ────────────────────────────────────────────────────────────────

export const moneyBody = z.strictObject({
  requestKey: requestId,
  kind: moneyKind,
  amount: positiveMoney,
  accountId: z.uuid().nullable(), // null: this branch's drawer
  date,
  note: memo("note").default(""),
  cash: cashWhen.optional(),
  lastCountAt: seenCount,
});

export const place = z.union([z.strictObject({ branchId: z.uuid() }), z.strictObject({ accountId: z.uuid() })]);
export type Place = z.infer<typeof place>;
export const moveBody = z.strictObject({
  requestKey: requestId,
  from: place,
  to: place,
  amount: positiveMoney,
  date,
  note: memo("note").default(""),
  cashFrom: cashWhen.optional(),
  cashTo: cashWhen.optional(),
  lastCountAt: seenCount, // of this branch's drawer
});

export const undoBody = z.strictObject({
  requestKey: requestId,
  reason: memo("reason").min(1, "Please give a reason."),
  cashBack: cashBack.optional(), // needed only after CASH_QUESTION
});

export const writtenResponse = z.object({
  lines: z.array(cashLineRow),
  // Set when a place the person may see the balance of is now below zero. The entry was saved all the same.
  belowZero: z.boolean(),
});

// ─── Banks ──────────────────────────────────────────────────────────────────

export const checkRow = z.object({
  id: z.uuid(),
  at: z.string(),
  by: z.string(),
  shown: signedText,
  book: signedText.nullable(), // null for the first check, which writes "Start"
  difference: signedText.nullable(),
  recorded: z.boolean(), // the difference has its line
});
export const banksResponse = z.object({
  accounts: z.array(
    z.object({ id: z.uuid(), name: z.string(), archived: z.boolean(), balance: signedText, lastCheck: checkRow.nullable() }),
  ),
});
export const checkBody = z.strictObject({ requestKey: requestId, shown: signedMoney });
export const checkResponse = z.object({ check: checkRow, balance: signedText });
export const differenceBody = z.strictObject({ requestKey: requestId, note: memo("note").default("") });

// ─── Accounts (settings) ────────────────────────────────────────────────────

const accountName = z.string().trim().min(1, "Please enter a name.").max(40, "Use up to 40 characters for the name.");
export const accountBody = z.strictObject({ name: accountName });
export const accountPatchBody = z
  .strictObject({ name: accountName.optional(), archived: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, "There is nothing to change.");
export const bankAccountsResponse = z.object({
  accounts: z.array(z.object({ id: z.uuid(), name: z.string(), archived: z.boolean(), inUse: z.boolean() })),
  // The person's branches, with the accounts their UPI and card money goes to.
  branches: z.array(z.object({ id: z.uuid(), name: z.string(), upiAccountId: z.uuid(), cardAccountId: z.uuid() })),
});
