import { describe, expect, it } from "vitest";
import { balanceOfDrawer, countResult, DAYS_BACK, LINE_KINDS } from "./cashbook.ts";

describe("counting a drawer", () => {
  it("works out what should be there, the difference and its line", () => {
    expect(countResult(200000n, 1040000n, 1235000n)).toEqual({ expected: 1240000n, difference: -5000n, line: -5000n });
    expect(countResult(200000n, 0n, 200100n)).toEqual({ expected: 200000n, difference: 100n, line: 100n });
  });
  it("has nothing to compare the first count with: its line brings the book to what was counted", () => {
    expect(countResult(null, 30000n, 100000n)).toEqual({ expected: null, difference: 0n, line: 70000n });
    expect(countResult(null, 100000n, 20000n)).toEqual({ expected: null, difference: 0n, line: -80000n });
  });
  it("writes no line for an exact count", () => {
    expect(countResult(200000n, -5000n, 195000n).line).toBe(0n);
  });
  it("keeps the balance as the last count plus what moved since", () => {
    expect(balanceOfDrawer(195000n, -200000n)).toBe(-5000n);
  });
  it("lists each kind of line once, and takes entries up to 30 days back", () => {
    expect(new Set(LINE_KINDS).size).toBe(23);
    expect(DAYS_BACK).toBe(30);
  });
});
