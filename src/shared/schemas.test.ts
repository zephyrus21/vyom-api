import { describe, expect, expectTypeOf, it } from "vitest";
import {
  branchCreateBody,
  branchPatchBody,
  changePasswordBody,
  createShopBody,
  gstStateMismatch,
  loginBody,
  platformLoginBody,
  shopPatchBody,
  staffCreateBody,
  staffPatchBody,
  themeBody,
  userId,
  type BranchRow,
  type Me,
  type StaffRow,
  type Branding,
} from "./schemas.ts";

const GSTIN = "27AAAPL1234C1Z5"; // state code 27
const branch = { name: "Main", code: "mn", address: "", phone: "", gstin: "", gstStateCode: "" };
const uuid = "11111111-1111-4111-8111-111111111111";

describe("user ids", () => {
  it("normalises user ids", () => expect(userId.parse(" Asha ")).toBe("asha"));
  it.each([".asha", "a..b", "a@b", "ab"])("rejects user id %s", (value) => {
    expect(userId.safeParse(value).success).toBe(false);
  });
});

describe("login", () => {
  it("passes a malformed user id and a short password through, so the server answers BAD_LOGIN", () => {
    expect(loginBody.parse({ slug: " Bakers ", userId: " A@B ", password: "x" })).toEqual({
      slug: "bakers",
      userId: "a@b",
      password: "x",
    });
  });
  it("refuses an empty password", () => {
    expect(loginBody.safeParse({ slug: "bakers", userId: "asha", password: "" }).success).toBe(false);
  });
  it("limits the shop code to 40 characters", () => {
    expect(loginBody.safeParse({ slug: "a".repeat(41), userId: "asha", password: "x" }).success).toBe(false);
    expect(loginBody.safeParse({ slug: "a".repeat(40), userId: "asha", password: "x" }).success).toBe(true);
  });
});

describe("GST state code", () => {
  it("rejects a GSTIN whose state digits differ from the state code", () => {
    const r = branchCreateBody.safeParse({ ...branch, gstin: GSTIN, gstStateCode: "29" });
    expect(r.success).toBe(false);
    expect(gstStateMismatch(GSTIN, "29")).toBe(true);
  });
  it("accepts a state code that matches the GSTIN", () => {
    expect(branchCreateBody.safeParse({ ...branch, gstin: GSTIN, gstStateCode: "27" }).success).toBe(true);
    expect(gstStateMismatch(GSTIN, "27")).toBe(false);
  });
  it("lets an empty GSTIN take an empty code or any two-digit code", () => {
    expect(gstStateMismatch("", "")).toBe(false);
    expect(gstStateMismatch("", "29")).toBe(false);
    expect(branchCreateBody.safeParse({ ...branch, gstin: "", gstStateCode: "" }).success).toBe(true);
    expect(branchCreateBody.safeParse({ ...branch, gstin: "", gstStateCode: "29" }).success).toBe(true);
  });
  it("refuses a GSTIN without a state code, in the pure function too", () => {
    expect(gstStateMismatch(GSTIN, "")).toBe(true);
    expect(branchCreateBody.safeParse({ ...branch, gstin: GSTIN, gstStateCode: "" }).success).toBe(false);
  });
  it("refuses a create that leaves the state code out", () => {
    const { gstStateCode: _omitted, ...withoutCode } = { ...branch, gstin: GSTIN };
    expect(branchCreateBody.safeParse(withoutCode).success).toBe(false);
  });
  it("applies the rule to a PATCH only when both fields are present, even if empty", () => {
    expect(branchPatchBody.safeParse({ gstin: GSTIN, gstStateCode: "" }).success).toBe(false);
    expect(branchPatchBody.safeParse({ gstin: "", gstStateCode: "" }).success).toBe(true);
    expect(branchPatchBody.safeParse({ gstin: "", gstStateCode: "29" }).success).toBe(true);
    expect(branchPatchBody.safeParse({ gstin: GSTIN, gstStateCode: "27" }).success).toBe(true);
    expect(branchPatchBody.safeParse({ gstin: GSTIN, gstStateCode: "29" }).success).toBe(false);
  });
  it("lets a PATCH with only one of the two fields through, since the merged row is checked later", () => {
    expect(branchPatchBody.safeParse({ gstStateCode: "29" }).success).toBe(true);
    expect(branchPatchBody.safeParse({ gstin: GSTIN }).success).toBe(true);
  });
});

describe("branch fields", () => {
  it("uppercases the branch code and refuses a one-letter code", () => {
    expect(branchCreateBody.parse(branch).code).toBe("MN");
    expect(branchCreateBody.safeParse({ ...branch, code: "M" }).success).toBe(false);
  });
  it("accepts an empty phone or ten digits only", () => {
    expect(branchCreateBody.safeParse({ ...branch, phone: "9876543210" }).success).toBe(true);
    expect(branchCreateBody.safeParse({ ...branch, phone: "12345" }).success).toBe(false);
  });
  it("refuses a PATCH with no fields and one with an unknown key", () => {
    expect(branchPatchBody.safeParse({}).success).toBe(false);
    expect(branchPatchBody.safeParse({ name: "Main", bogus: 1 }).success).toBe(false);
  });
});

describe("theme", () => {
  it("lowercases colours", () => {
    expect(themeBody.parse({ primary: "#7C4A1E", background: "#FDF6EE" })).toEqual({
      primary: "#7c4a1e",
      background: "#fdf6ee",
    });
  });
  it.each(["7c4a1e", "#abc", "#zz0000"])("rejects colour %s", (c) => {
    expect(themeBody.safeParse({ primary: c, background: "#fdf6ee" }).success).toBe(false);
  });
});

describe("staff", () => {
  const create = { userId: "asha", name: "Asha", password: "password-1", branchIds: [uuid] };
  it("removes duplicate permissions", () => {
    const r = staffCreateBody.parse({ ...create, permissions: ["bill.create", "bill.create"] });
    expect(r.permissions).toEqual(["bill.create"]);
  });
  it("rejects an unknown permission key", () => {
    expect(staffCreateBody.safeParse({ ...create, permissions: ["stock.teleport"] }).success).toBe(false);
  });
  it("refuses a PATCH with no fields", () => {
    expect(staffPatchBody.safeParse({}).success).toBe(false);
  });
  it("refuses a password under 8 characters", () => {
    expect(staffCreateBody.safeParse({ ...create, permissions: [], password: "1234567" }).success).toBe(false);
  });
});

describe("change own password", () => {
  it("refuses a new password equal to the current one", () => {
    expect(changePasswordBody.safeParse({ current: "password-1", next: "password-1" }).success).toBe(false);
  });
  it("accepts a current password of any length, since it is only checked against the stored hash", () => {
    expect(changePasswordBody.safeParse({ current: "x", next: "password-2" }).success).toBe(true);
  });
});

describe("messages shown to shop staff", () => {
  const messagesOf = (r: { success: boolean; error?: { issues: { message: string }[] } }): string[] =>
    r.success ? [] : r.error!.issues.map((i) => i.message);

  it("never shows a pattern or a regular expression", () => {
    const failures = [
      messagesOf(userId.safeParse("a@b")),
      messagesOf(userId.safeParse("ab")),
      messagesOf(createShopBody.safeParse({
        name: "",
        slug: "Bad Slug",
        branch: { name: "Main", code: "M" },
        owner: { name: "Owner", userId: "owner", password: "short" },
      })),
      messagesOf(branchCreateBody.safeParse({ ...branch, code: "M", phone: "12", gstin: "xx", gstStateCode: "2" })),
      messagesOf(themeBody.safeParse({ primary: "red", background: "#fff" })),
      messagesOf(staffCreateBody.safeParse({ userId: "a@b", name: "", password: "x", permissions: ["stock.teleport"], branchIds: ["not-a-uuid"] })),
      messagesOf(shopPatchBody.safeParse({})),
      messagesOf(loginBody.safeParse({ slug: "", userId: "", password: "" })),
      messagesOf(platformLoginBody.safeParse({ email: "", password: "" })),
    ].flat();
    expect(failures.length).toBeGreaterThan(10);
    for (const message of failures) {
      expect(message, message).not.toMatch(/pattern|regex|regular expression|\^|\[|\\d/i);
    }
  });

  it("gives the slug and user ID rules a plain sentence", () => {
    expect(messagesOf(userId.safeParse("a@b"))[0]).toMatch(/letters or numbers/);
  });
});

describe("exported types", () => {
  it("types the fields the UI reads", () => {
    expectTypeOf<Me["shop"]["theme"]>().toEqualTypeOf<{ primary: string; background: string }>();
    expectTypeOf<Branding["logoUrl"]>().toEqualTypeOf<string | null>();
    expectTypeOf<BranchRow["isOpen"]>().toEqualTypeOf<boolean>();
    expectTypeOf<StaffRow["canEdit"]>().toEqualTypeOf<boolean>();
  });
});
