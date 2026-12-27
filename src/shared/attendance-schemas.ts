// Bodies and answers of attendance. Days are the shop's days; days off are decimal text ("1.5"). No answer holds an amount of pay.
import { z } from "zod";
import { date, requestId } from "./product-schemas.ts";

export const attendanceMark = z.enum(["present", "half", "off", "holiday"]);
const note = z.string().trim().max(200, "Use up to 200 characters for the note.");
const month = z.string().regex(/^[0-9]{4}-(?:0[1-9]|1[0-2])$/, "Enter a month as YYYY-MM, such as 2027-04.");

// ─── Requests ───────────────────────────────────────────────────────────────

export const attendanceDayQuery = z.object({ date: date.optional() }); // left out: today
export const attendanceMonthQuery = z.object({ month });
export const attendanceOthersQuery = z.object({ search: z.string().trim().max(80).default(""), date: date.optional() }); // date left out: today
export const attendancePutBody = z.strictObject({
  date,
  marks: z
    .array(
      z.strictObject({
        personId: requestId,
        mark: attendanceMark.nullable(), // null clears it
        note: note.default(""),
        was: z.strictObject({ mark: attendanceMark, note: z.string() }).nullable(), // what was on the screen
      }),
    )
    .min(1)
    .max(200, "Save up to 200 marks at a time.")
    .refine((m) => new Set(m.map((x) => x.personId)).size === m.length, "Send each person once."),
});
export const attendanceFillBody = z.strictObject({ date, mark: z.enum(["present", "holiday"]) });

// ─── Answers ────────────────────────────────────────────────────────────────

const branchName = z.object({ branchId: z.uuid(), name: z.string() });
const kind = z.enum(["monthly", "daily"]).nullable();
const daysOff = z.object({ used: z.string(), paid: z.string() }).optional(); // monthly people only
const person = { id: z.uuid(), name: z.string(), kind, home: branchName };
const marked = {
  note: z.string(),
  by: z.string().nullable(), // who marked
  markedIn: branchName.nullable(), // set when another branch marked it
  changed: z.boolean(),
};

const dayPerson = z.object({ ...person, ...marked, mark: attendanceMark.nullable(), mayChange: z.boolean(), daysOff });
export const attendanceDayResponse = z.object({ date: z.string(), people: z.array(dayPerson), notMarked: z.number() });
export const attendanceFillResponse = z.object({ marked: z.number() });

const monthPerson = z.object({
  ...person,
  stretches: z.array(z.object({ from: z.string(), to: z.string().nullable() })), // the days they are on the staff
  days: z.array(z.object({ date: z.string(), mark: attendanceMark, ...marked })), // marked days only
  totals: z.object({ present: z.number(), half: z.number(), off: z.number(), holiday: z.number() }),
  daysOff,
});
export const attendanceMonthResponse = z.object({ month: z.string(), people: z.array(monthPerson) });
export const attendancePersonResponse = z.object({ month: z.string(), person: monthPerson });
export const attendanceOthersResponse = z.object({ people: z.array(z.object({ id: z.uuid(), name: z.string(), home: branchName })) });
