import { z } from "zod";

export const billKind = z.enum(["gst", "normal", "supply"]); // as BillKind in bill-math.ts
// "exchange": what a return paid towards the new bill. The server sets it; no request may.
export const billMethod = z.enum(["cash", "upi", "card", "udhaar", "credit", "exchange"]);
// Money that changes hands: a payment on an account, a refund, what is given back for a cancelled bill.
export const moneyMethod = billMethod.extract(["cash", "upi", "card"]);
// Asked when something is put right and a count already covered its cash: was it handed over now, or entered wrong?
export const cashBack = z.enum(["now", "wrong"]);
export const discountKind = z.enum(["percent", "amount"]);
export const gstScheme = z.enum(["regular", "composition"]);

// The kinds of bill a branch can make; the first is the one a new bill starts on.
export function kindsFor(b: { gstin: string | null; gstStateCode: string | null; gstScheme: string }): z.infer<typeof billKind>[] {
  if (!b.gstin) return ['normal'];
  if (b.gstScheme === 'composition') return ['supply'];
  return b.gstStateCode ? ['gst', 'normal'] : ['normal'];
}
