// Messages are shown to shop staff: short, plain and polite. They never say whether
// another shop or user exists. Where a value is taken, they say "can't be used".

export const ERROR_STATUS = {
  VALIDATION: 400,
  WRONG_CURRENT_PASSWORD: 400,
  LOGO_INVALID: 400,
  THEME_UNREADABLE: 400,
  UNAUTHENTICATED: 401,
  BAD_PROXY_SECRET: 403,
  BAD_LOGIN: 401,
  FORBIDDEN: 403,
  SHOP_SUSPENDED: 403,
  USER_ARCHIVED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  BRANCH_NOT_ALLOWED: 403,
  BRANCH_CLOSED: 409,
  OWNER_PROTECTED: 403,
  CANNOT_EDIT_SELF: 403,
  CANNOT_GRANT: 403,
  STAFF_HAS_MORE_ACCESS: 403,
  STAFF_CHANGED: 409,
  NOT_FOUND: 404,
  SHOP_NOT_FOUND: 404,
  SLUG_TAKEN: 409,
  USER_ID_TAKEN: 409,
  BRANCH_CODE_TAKEN: 409,
  LAST_BRANCH: 409,
  ARCHIVE_FIRST: 409,
  NOT_ENOUGH_STOCK: 409,
  PRODUCT_CHANGED: 409,
  PRODUCT_NAME_TAKEN: 409,
  BARCODE_TAKEN: 409,
  LIST_NAME_TAKEN: 409,
  IN_USE: 409,
  HAS_STOCK: 409,
  STOCK_CHANGED: 409,
  PRICE_CHANGED: 409,
  HSN_MISSING: 409,
  CREDIT_LIMIT: 409,
  NOT_ENOUGH_CREDIT: 409,
  CUSTOMER_PHONE_TAKEN: 409,
  CUSTOMER_CHANGED: 409,
  ALREADY_CANCELLED: 409,
  CANCEL_CHANGED: 409,
  HAS_BALANCE: 409,
  BRANCH_CODE_LOCKED: 409,
  PHOTO_INVALID: 400,
  IMPORT_INVALID: 400,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  BUSY: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION: "Please check the highlighted fields and try again.",
  WRONG_CURRENT_PASSWORD: "The current password isn't right.",
  LOGO_INVALID: "Please use a PNG, JPEG or WebP image of 200 KB or less.",
  THEME_UNREADABLE: "These colours are hard to read together. Try a lighter background or a stronger main colour.",
  UNAUTHENTICATED: "Please log in to continue.",
  BAD_PROXY_SECRET: "Something went wrong. Please try again.",
  BAD_LOGIN: "The user ID or password isn't right.",
  FORBIDDEN: "You don't have permission to do that.",
  SHOP_SUSPENDED: "This shop is suspended at the moment. Please contact support.",
  USER_ARCHIVED: "This account is no longer active. Please ask the shop owner for help.",
  PASSWORD_CHANGE_REQUIRED: "Please choose a new password to continue.",
  BRANCH_NOT_ALLOWED: "You can't use that branch.",
  BRANCH_CLOSED: "This branch is closed. Open it to change its stock.",
  OWNER_PROTECTED: "The owner's account can't be changed here.",
  CANNOT_EDIT_SELF: "You can't change your own access here.",
  CANNOT_GRANT: "You can't give that permission.",
  STAFF_HAS_MORE_ACCESS: "This person has more access than you can change.",
  STAFF_CHANGED: "This person was changed by someone else. Check the details and save again.",
  NOT_FOUND: "We couldn't find that. It may have been removed.",
  SHOP_NOT_FOUND: "We couldn't find a shop with that code. Check the code and try again.",
  SLUG_TAKEN: "That shop code can't be used. Try another.",
  USER_ID_TAKEN: "That user ID can't be used in this shop. Try another.",
  BRANCH_CODE_TAKEN: "That branch code can't be used. Try another.",
  LAST_BRANCH: "The last active branch can't be archived. Add or restore another branch first.",
  ARCHIVE_FIRST: "Archive this person before you delete them.",
  NOT_ENOUGH_STOCK: "There isn't that much in stock. Check the amount and try again.",
  PRODUCT_CHANGED: "This product was changed by someone else. Reload it, check the details and save again.",
  PRODUCT_NAME_TAKEN: "A product with that name already exists. Open it, or choose another name.",
  BARCODE_TAKEN: "That barcode belongs to another product. Check the barcode, or remove it from that product first.",
  LIST_NAME_TAKEN: "That name is already in this list. Try another.",
  IN_USE: "Some products still use this. Change those products first, then try again.",
  HAS_STOCK: "This still has stock in one or more branches. Take it out with Stock out first.",
  STOCK_CHANGED: "The stock changed while you were working. Check the amounts and try again.",
  PRICE_CHANGED: "Something on this bill changed while you were making it. Check the new figures before you take payment.",
  HSN_MISSING: "Some products need an HSN code before they can go on a GST invoice.",
  CREDIT_LIMIT: "This would take the customer past their udhaar limit.",
  NOT_ENOUGH_CREDIT: "The shop holds less of this customer's money than that. Use less, and take the rest another way.",
  CUSTOMER_PHONE_TAKEN: "Another customer already has that phone number.",
  CUSTOMER_CHANGED: "This customer was changed by someone else. Reload, check the details and save again.",
  ALREADY_CANCELLED: "This bill is already cancelled. Reload it to see who cancelled it and why.",
  CANCEL_CHANGED: "The figures on this bill changed while you were looking at it. Check them, then cancel it again.",
  HAS_BALANCE: "There is still udhaar or credit on this account. Settle it first.",
  BRANCH_CODE_LOCKED: "This branch's code can't change, because it has given bill or receipt numbers in this financial year.",
  PHOTO_INVALID: "Please use a PNG, JPEG or WebP picture of 100 KB or less.",
  IMPORT_INVALID: "The file has problems. Fix the rows listed and upload it again.",
  RATE_LIMITED: "Too many attempts. Please wait a few minutes and try again.",
  INTERNAL: "Something went wrong. Please try again.",
  BUSY: "Vyom is busy right now. Please try again in a moment.",
};

// Carries a stable code. Routes and the guard throw it; the app's error handler turns it into the standard body.
export class AppError extends Error {
  readonly code: ErrorCode;
  // Sent in the error body, for a form that has to show more than the message.
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string = ERROR_MESSAGES[code], details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
