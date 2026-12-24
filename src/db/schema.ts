import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const now = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

// The three `on delete set null (<column>)` foreign keys are not declared here: drizzle-kit
// cannot express a column list in set null, and declaring them would null shop_id too.
// They live in the custom migration drizzle/0001_*.sql.

export const shop = pgTable(
  'shop',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    tagline: text('tagline'),
    currency: text('currency').notNull().default('₹'),
    timezone: text('timezone').notNull().default('Asia/Kolkata'),
    theme: jsonb('theme').notNull(),
    logo: bytea('logo'),
    logoType: text('logo_type'),
    logoVersion: text('logo_version'),
    status: text('status').notNull().default('active'),
    createdAt: now(),
  },
  (t) => [check('shop_status_check', sql`${t.status} in ('active', 'suspended')`)],
);

export const branch = pgTable(
  'branch',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    code: text('code').notNull(),
    address: text('address'),
    phone: text('phone'),
    gstin: text('gstin'),
    gstStateCode: text('gst_state_code'),
    gstScheme: text('gst_scheme').notNull().default('regular'),
    isOpen: boolean('is_open').notNull().default(true),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }),
    statusChangedBy: uuid('status_changed_by'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: now(),
  },
  (t) => [
    unique('branch_shop_id_id_key').on(t.shopId, t.id),
    unique('branch_shop_id_code_key').on(t.shopId, t.code),
    check('branch_gst_scheme_check', sql`${t.gstScheme} in ('regular', 'composition')`),
  ],
);

export const authUser = pgTable('auth_user', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: now(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const appUser = pgTable(
  'app_user',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    authUserId: uuid('auth_user_id').notNull().unique().references(() => authUser.id),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    role: text('role').notNull(),
    perms: text('perms').array().notNull().default(sql`'{}'`),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    archivedBy: uuid('archived_by'),
    createdAt: now(),
  },
  (t) => [
    unique('app_user_shop_id_id_key').on(t.shopId, t.id),
    unique('app_user_shop_id_user_id_key').on(t.shopId, t.userId),
    uniqueIndex('one_owner_per_shop').on(t.shopId).where(sql`${t.role} = 'Owner'`),
    check('app_user_role_check', sql`${t.role} in ('Owner', 'Staff')`),
  ],
);

export const userBranch = pgTable(
  'user_branch',
  {
    shopId: uuid('shop_id').notNull(),
    userId: uuid('user_id').notNull(),
    branchId: uuid('branch_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.userId, t.branchId] }),
    foreignKey({ columns: [t.shopId, t.userId], foreignColumns: [appUser.shopId, appUser.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }).onDelete('cascade'),
    index('user_branch_branch_id_idx').on(t.branchId),
  ],
);

export const activityLog = pgTable(
  'activity_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id'),
    actor: uuid('actor'),
    type: text('type').notNull(),
    notes: text('notes'),
    createdAt: now(),
  },
  (t) => [
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    index('activity_log_shop_id_created_at_idx').on(t.shopId, t.createdAt),
  ],
);

export const platformAdmin = pgTable('platform_admin', {
  id: uuid('id').primaryKey().defaultRandom(),
  authUserId: uuid('auth_user_id').notNull().unique().references(() => authUser.id),
  name: text('name').notNull(),
  createdAt: now(),
});

export const platformLog = pgTable('platform_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  actor: uuid('actor').notNull().references(() => platformAdmin.id),
  shopId: uuid('shop_id').references(() => shop.id),
  action: text('action').notNull(),
  createdAt: now(),
});

export const authSession = pgTable('auth_session', {
  id: uuid('id').primaryKey().defaultRandom(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  token: text('token').notNull().unique(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: uuid('user_id').notNull().references(() => authUser.id, { onDelete: 'cascade' }),
  createdAt: now(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('auth_session_user_id_idx').on(t.userId)]);

export const authAccount = pgTable('auth_account', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: uuid('user_id').notNull().references(() => authUser.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
  scope: text('scope'),
  password: text('password'),
  createdAt: now(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('auth_account_user_id_idx').on(t.userId)]);

export const authVerification = pgTable('auth_verification', {
  id: uuid('id').primaryKey().defaultRandom(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: now(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// ─── Starter lists, products and stock ─────────────────────────────────────
// Money is numeric(12,2), quantities numeric(12,3). The movement's loss value multiplies the two, so it has more digits.

const money = (name: string) => numeric(name, { precision: 12, scale: 2 });
const qty = (name: string) => numeric(name, { precision: 12, scale: 3 });

export const shopSettings = pgTable(
  'shop_settings',
  {
    shopId: uuid('shop_id').primaryKey().references(() => shop.id),
    usesOptions: boolean('uses_options').notNull(),
    usesExpiry: boolean('uses_expiry').notNull(),
    usesPacks: boolean('uses_packs').notNull(),
    pricesIncludeGst: boolean('prices_include_gst').notNull(),
    lowStockLevel: qty('low_stock_level').notNull(),
    expiringSoonDays: integer('expiring_soon_days').notNull(),
    sellWithoutStock: boolean('sell_without_stock').notNull().default(true),
    showTiles: boolean('show_tiles').notNull().default(true),
    roundBills: boolean('round_bills').notNull().default(true),
    receiptFooter: text('receipt_footer').notNull().default(''),
  },
  (t) => [
    check('shop_settings_low_stock_check', sql`${t.lowStockLevel} >= 0 and ${t.lowStockLevel} <> 'NaN'::numeric`),
    check('shop_settings_expiring_days_check', sql`${t.expiringSoonDays} between 0 and 365`),
  ],
);

export const category = pgTable(
  'category',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').notNull(),
  },
  (t) => [
    unique('category_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('category_shop_name_key').on(t.shopId, sql`lower(${t.name})`),
  ],
);

export const unit = pgTable(
  'unit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    allowsDecimals: boolean('allows_decimals').notNull(),
    sortOrder: integer('sort_order').notNull(),
  },
  (t) => [
    unique('unit_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('unit_shop_name_key').on(t.shopId, sql`lower(${t.name})`),
  ],
);

export const stockReason = pgTable(
  'stock_reason',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    isLoss: boolean('is_loss').notNull(),
    sortOrder: integer('sort_order').notNull(),
  },
  (t) => [
    unique('stock_reason_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('stock_reason_shop_name_key').on(t.shopId, sql`lower(${t.name})`),
  ],
);

// Archiving clears category, unit, pack and piece unit, so none of them block a list entry from being deleted.
// Lists are protected by their foreign keys: no cascade, no set null.
export const product = pgTable(
  'product',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    categoryId: uuid('category_id'),
    unitId: uuid('unit_id'),
    hsn: text('hsn'),
    gstRate: numeric('gst_rate', { precision: 4, scale: 2 }).notNull(),
    tracksExpiry: boolean('tracks_expiry').notNull(),
    lowStockLevel: qty('low_stock_level'),
    packSize: qty('pack_size'),
    pieceUnitId: uuid('piece_unit_id'),
    optionNames: text('option_names').array().notNull().default(sql`'{}'`),
    details: jsonb('details').notNull().default(sql`'[]'`),
    // Off: a service or the like, with no stock. Only then can its price be typed on the bill.
    countsStock: boolean('counts_stock').notNull().default(true),
    asksPrice: boolean('asks_price').notNull().default(false),
    version: integer('version').notNull().default(1),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: now(),
  },
  (t) => [
    unique('product_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('product_shop_name_key')
      .on(t.shopId, sql`lower(btrim(${t.name}))`)
      .where(sql`${t.archivedAt} is null`),
    foreignKey({ columns: [t.shopId, t.categoryId], foreignColumns: [category.shopId, category.id] }),
    foreignKey({ columns: [t.shopId, t.unitId], foreignColumns: [unit.shopId, unit.id] }),
    foreignKey({ columns: [t.shopId, t.pieceUnitId], foreignColumns: [unit.shopId, unit.id] }),
    check('product_unit_check', sql`${t.unitId} is not null or ${t.archivedAt} is not null`),
    check('product_gst_rate_check', sql`${t.gstRate} between 0 and 40`),
    check('product_pack_size_check', sql`${t.packSize} is null or (${t.packSize} > 1 and ${t.packSize} <> 'NaN'::numeric)`),
    check('product_low_stock_check', sql`${t.lowStockLevel} >= 0 and ${t.lowStockLevel} <> 'NaN'::numeric`),
    check(
      'product_archive_check',
      sql`${t.archivedAt} is null or (${t.categoryId} is null and ${t.unitId} is null and ${t.packSize} is null and ${t.pieceUnitId} is null)`,
    ),
    check('product_pack_pair_check', sql`(${t.packSize} is null) = (${t.pieceUnitId} is null)`),
    check('product_option_names_check', sql`cardinality(${t.optionNames}) <= 3`),
    check('product_asks_price_check', sql`not (${t.asksPrice} and ${t.countsStock})`),
  ],
);

// Archived variants keep their rows; the barcode index ignores them, so a barcode can be reused.
export const variant = pgTable(
  'variant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    productId: uuid('product_id').notNull(),
    optionValues: text('option_values').array().notNull().default(sql`'{}'`),
    price: money('price').notNull(),
    costPrice: money('cost_price'),
    piecePrice: money('piece_price'),
    barcode: text('barcode'),
    sortOrder: integer('sort_order').notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: now(),
  },
  (t) => [
    unique('variant_shop_id_id_key').on(t.shopId, t.id),
    foreignKey({ columns: [t.shopId, t.productId], foreignColumns: [product.shopId, product.id] }).onDelete('cascade'),
    uniqueIndex('variant_shop_barcode_key')
      .on(t.shopId, t.barcode)
      .where(sql`${t.archivedAt} is null and ${t.barcode} is not null`),
    index('variant_shop_id_product_id_idx').on(t.shopId, t.productId),
    check(
      'variant_money_check',
      sql`${t.price} >= 0 and ${t.price} <> 'NaN'::numeric and ${t.costPrice} >= 0 and ${t.costPrice} <> 'NaN'::numeric and ${t.piecePrice} >= 0 and ${t.piecePrice} <> 'NaN'::numeric`,
    ),
  ],
);

export const productPhoto = pgTable(
  'product_photo',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    productId: uuid('product_id').notNull(),
    bytes: bytea('bytes').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.productId] }),
    foreignKey({ columns: [t.shopId, t.productId], foreignColumns: [product.shopId, product.id] }).onDelete('cascade'),
    check('product_photo_type_check', sql`${t.type} in ('image/png', 'image/jpeg', 'image/webp')`),
  ],
);

// The row stock changes lock. It holds no stock on hand, which is the sum of the batches: only what was sold without
// stock, in packs (or units) and in loose pieces.
export const stock = pgTable(
  'stock',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    shortQty: qty('short_qty').notNull().default('0'),
    shortLoose: qty('short_loose').notNull().default('0'),
  },
  (t) => [
    check(
      'stock_short_check',
      sql`${t.shortQty} >= 0 and ${t.shortQty} <> 'NaN'::numeric and ${t.shortLoose} >= 0 and ${t.shortLoose} <> 'NaN'::numeric`,
    ),
    primaryKey({ columns: [t.shopId, t.branchId, t.variantId] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }).onDelete('cascade'),
  ],
);

// Batches and movements do not cascade from variant: a product with history cannot be deleted by mistake.
export const stockBatch = pgTable(
  'stock_batch',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    expiryDate: date('expiry_date', { mode: 'string' }),
    qty: qty('qty').notNull(),
    looseQty: qty('loose_qty').notNull().default('0'),
    version: integer('version').notNull().default(1),
    createdAt: now(),
  },
  (t) => [
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    index('stock_batch_shop_branch_variant_idx').on(t.shopId, t.branchId, t.variantId),
    check(
      'stock_batch_qty_check',
      sql`${t.qty} >= 0 and ${t.qty} <> 'NaN'::numeric and ${t.looseQty} >= 0 and ${t.looseQty} <> 'NaN'::numeric`,
    ),
  ],
);

// Append-only: the shop role may select and insert only (see drizzle/0004). Movement actor is
// `on delete set null (actor)`, which drizzle-kit cannot express, so it is in drizzle/0004.
export const stockMovement = pgTable(
  'stock_movement',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    type: text('type').notNull(),
    qty: qty('qty').notNull(),
    inPieces: boolean('in_pieces').notNull().default(false),
    // The name of the unit "qty" counts, as it was then. Null on rows written before the column.
    unitName: text('unit_name'),
    reason: text('reason'),
    isLoss: boolean('is_loss').notNull().default(false),
    lossValue: numeric('loss_value', { precision: 20, scale: 2 }),
    source: text('source').notNull().default(''),
    notes: text('notes').notNull().default(''),
    // The bill's number on a sale or its cancellation, copied.
    billNumber: text('bill_number'),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    index('stock_movement_shop_variant_created_at_idx').on(t.shopId, t.variantId, t.createdAt),
    check(
      'stock_movement_type_check',
      sql`${t.type} in ('opening', 'in', 'out', 'write_off', 'expiry_change', 'sale', 'sale_cancel', 'count')`,
    ),
    check('stock_movement_qty_check', sql`(${t.qty} > 0 or ${t.type} = 'expiry_change') and ${t.qty} <> 'NaN'::numeric`),
    check('stock_movement_loss_value_check', sql`${t.lossValue} >= 0 and ${t.lossValue} <> 'NaN'::numeric`),
  ],
);

export const requestKey = pgTable(
  'request_key',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    key: uuid('key').notNull(),
    scope: text('scope').notNull(),
    response: jsonb('response').notNull(),
    createdAt: now(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.key] }),
    index('request_key_shop_id_created_at_idx').on(t.shopId, t.createdAt),
  ],
);

// ─── Customers and bills ───────────────────────────────────────────────────
// Actor columns are `on delete set null (<column>)`, so those foreign keys are in drizzle/0007, with the grants.

// Archiving (deleting a customer) blanks the number, so only a live customer must have one.
export const customer = pgTable(
  'customer',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    phone: text('phone').notNull(),
    name: text('name').notNull().default(''),
    gstin: text('gstin').notNull().default(''),
    stateCode: text('state_code').notNull().default(''),
    address: text('address').notNull().default(''),
    note: text('note').notNull().default(''),
    creditLimit: money('credit_limit'),
    version: integer('version').notNull().default(1),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: now(),
  },
  (t) => [
    unique('customer_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('customer_shop_phone_key').on(t.shopId, t.phone).where(sql`${t.archivedAt} is null`),
    check('customer_phone_check', sql`${t.phone} ~ '^[0-9]{10}$' or (${t.phone} = '' and ${t.archivedAt} is not null)`),
    check('customer_credit_limit_check', sql`${t.creditLimit} >= 0 and ${t.creditLimit} <> 'NaN'::numeric`),
  ],
);

// Everything printed is a copy, so a bill never changes when a product, customer or branch does. The shop role may
// update only the cancellation columns (see drizzle/0007).
export const bill = pgTable(
  'bill',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    number: text('number').notNull(),
    kind: text('invoice_type').notNull(),
    // The day in the shop's timezone.
    billDate: date('bill_date', { mode: 'string' }).notNull(),
    createdAt: now(),
    customerId: uuid('customer_id'),
    customerName: text('customer_name').notNull().default(''),
    customerPhone: text('customer_phone').notNull().default(''),
    customerGstin: text('customer_gstin').notNull().default(''),
    customerAddress: text('customer_address').notNull().default(''),
    placeOfSupply: text('place_of_supply').notNull().default(''),
    interstate: boolean('interstate').notNull().default(false),
    // The shop and branch as they were: names, address, phone, GSTIN and state.
    seller: jsonb('seller').notNull(),
    pricesIncludeGst: boolean('prices_include_gst').notNull(),
    discountKind: text('discount_kind'),
    discountValue: money('discount_value'),
    subtotal: money('subtotal').notNull(),
    discount: money('discount').notNull(),
    taxable: money('taxable').notNull(),
    cgst: money('cgst').notNull(),
    sgst: money('sgst').notNull(),
    igst: money('igst').notNull(),
    roundOff: money('round_off').notNull(),
    total: money('total').notNull(),
    short: money('short').notNull(),
    shortNote: text('short_note').notNull().default(''),
    cashReceived: money('cash_received'),
    // The customer's balance just after this bill. Below zero: the shop holds their money.
    creditBalanceAfter: money('credit_balance_after'),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by'),
    cancelledByName: text('cancelled_by_name'),
    cancelledReason: text('cancelled_reason'),
    returnedMethod: text('returned_method'),
    returnedAmount: money('returned_amount').notNull().default('0'),
  },
  (t) => [
    unique('bill_shop_id_id_key').on(t.shopId, t.id),
    unique('bill_shop_id_branch_id_id_key').on(t.shopId, t.branchId, t.id),
    unique('bill_shop_id_number_key').on(t.shopId, t.number),
    index('bill_shop_customer_idx').on(t.shopId, t.customerId),
    index('bill_shop_branch_created_at_idx').on(t.shopId, t.branchId, t.createdAt),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.customerId], foreignColumns: [customer.shopId, customer.id] }),
    check('bill_invoice_type_check', sql`${t.kind} in ('gst', 'normal', 'supply')`),
    check('bill_discount_check', sql`(${t.discountKind} is null) = (${t.discountValue} is null) and ${t.discountKind} in ('percent', 'amount') and ${t.discountValue} >= 0 and ${t.discountValue} <> 'NaN'::numeric`),
    check(
      'bill_money_check',
      sql.join(
        [t.subtotal, t.discount, t.taxable, t.cgst, t.sgst, t.igst, t.total, t.short, t.cashReceived, t.returnedAmount].map(
          (c) => sql`${c} >= 0 and ${c} <> 'NaN'::numeric`,
        ),
        sql` and `,
      ),
    ),
    check('bill_round_off_check', sql`${t.roundOff} between -1 and 1`),
    check('bill_balance_check', sql`${t.creditBalanceAfter} <> 'NaN'::numeric`),
    check('bill_returned_method_check', sql`${t.returnedMethod} in ('cash', 'upi', 'card')`),
  ],
);

// Append-only, as bill_payment and customer_entry are.
export const billLine = pgTable(
  'bill_line',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    billId: uuid('bill_id').notNull(),
    // The bill's time, copied, for "sold most in this branch lately".
    billAt: timestamp('bill_at', { withTimezone: true }).notNull(),
    lineNo: integer('line_no').notNull(),
    variantId: uuid('variant_id').notNull(),
    name: text('name').notNull(),
    unitName: text('unit_name').notNull(),
    inPieces: boolean('in_pieces').notNull(),
    qty: qty('qty').notNull(),
    price: money('price').notNull(),
    cost: money('cost'),
    hsn: text('hsn').notNull().default(''),
    gstRate: numeric('gst_rate', { precision: 4, scale: 2 }).notNull(),
    discountKind: text('discount_kind'),
    discountValue: money('discount_value'),
    amount: money('amount').notNull(),
    lineDiscount: money('line_discount').notNull(),
    billDiscount: money('bill_discount').notNull(),
    taxable: money('taxable').notNull(),
    cgst: money('cgst').notNull(),
    sgst: money('sgst').notNull(),
    igst: money('igst').notNull(),
    total: money('total').notNull(),
    // The product as it was sold, so that a cancel can tell whether the quantity still means the same. No foreign
    // keys: a unit may be deleted later.
    counted: boolean('counted').notNull(),
    unitId: uuid('unit_id').notNull(),
    pieceUnitId: uuid('piece_unit_id'),
    packSize: qty('pack_size'),
    taken: jsonb('taken').$type<{ expiryDate: string | null; qty: string }[]>().notNull().default(sql`'[]'`),
    shortQty: qty('short_qty').notNull().default('0'),
  },
  (t) => [
    unique('bill_line_shop_bill_line_no_key').on(t.shopId, t.billId, t.lineNo),
    foreignKey({ columns: [t.shopId, t.branchId, t.billId], foreignColumns: [bill.shopId, bill.branchId, bill.id] }),
    // No cascade: a product on a bill is archived, never deleted.
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    index('bill_line_shop_branch_bill_at_idx').on(t.shopId, t.branchId, t.billAt),
    index('bill_line_shop_variant_idx').on(t.shopId, t.variantId),
    check('bill_line_qty_check', sql`${t.qty} > 0 and ${t.qty} <> 'NaN'::numeric and ${t.shortQty} >= 0 and ${t.shortQty} <> 'NaN'::numeric`),
    check('bill_line_discount_check', sql`(${t.discountKind} is null) = (${t.discountValue} is null) and ${t.discountKind} in ('percent', 'amount') and ${t.discountValue} >= 0 and ${t.discountValue} <> 'NaN'::numeric`),
    check(
      'bill_line_money_check',
      sql.join(
        [t.price, t.cost, t.amount, t.lineDiscount, t.billDiscount, t.taxable, t.cgst, t.sgst, t.igst, t.total].map(
          (c) => sql`${c} >= 0 and ${c} <> 'NaN'::numeric`,
        ),
        sql` and `,
      ),
    ),
  ],
);

export const billPayment = pgTable(
  'bill_payment',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    billId: uuid('bill_id').notNull(),
    method: text('method').notNull(),
    amount: money('amount').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.billId, t.method] }),
    foreignKey({ columns: [t.shopId, t.billId], foreignColumns: [bill.shopId, bill.id] }),
    check('bill_payment_method_check', sql`${t.method} in ('cash', 'upi', 'card', 'udhaar', 'credit')`),
    check('bill_payment_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

// A customer's account: the balance is the sum, stored nowhere else. shared/udhaar.ts explains the types and signs.
export const customerEntry = pgTable(
  'customer_entry',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    type: text('type').notNull(),
    amount: money('amount').notNull(),
    billId: uuid('bill_id'),
    reverses: uuid('reverses'),
    onDate: date('on_date', { mode: 'string' }).notNull(),
    method: text('method'),
    note: text('note').notNull().default(''),
    receiptNo: text('receipt_no'),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    // Not now(): the entries of one transaction need different times, in the order they were written.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    unique('customer_entry_shop_customer_id_key').on(t.shopId, t.customerId, t.id),
    unique('customer_entry_shop_receipt_no_key').on(t.shopId, t.receiptNo),
    foreignKey({ columns: [t.shopId, t.customerId], foreignColumns: [customer.shopId, customer.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.billId], foreignColumns: [bill.shopId, bill.id] }),
    // An entry of the same customer.
    foreignKey({ columns: [t.shopId, t.customerId, t.reverses], foreignColumns: [t.shopId, t.customerId, t.id] }),
    index('customer_entry_shop_customer_created_at_idx').on(t.shopId, t.customerId, t.createdAt),
    check(
      'customer_entry_type_check',
      sql`${t.type} in ('opening', 'bill', 'payment', 'write_off', 'bill_cancel', 'reversal', 'credit_used', 'credit_kept', 'refund')`,
    ),
    check(
      'customer_entry_amount_check',
      sql`${t.amount} <> 'NaN'::numeric and case
        when ${t.type} in ('opening', 'bill', 'credit_used', 'refund') then ${t.amount} > 0
        when ${t.type} in ('payment', 'write_off', 'bill_cancel', 'credit_kept') then ${t.amount} < 0
        else ${t.amount} <> 0 end`,
    ),
    check('customer_entry_method_check', sql`${t.method} in ('cash', 'upi', 'card')`),
  ],
);

// The last number lock a bill or receipt takes: one row per branch, series and financial year.
export const billCounter = pgTable(
  'bill_counter',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    series: text('series').notNull(),
    year: integer('year').notNull(),
    nextNo: integer('next_no').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.branchId, t.series, t.year] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    check('bill_counter_series_check', sql`${t.series} in ('gst', 'normal', 'receipt')`),
    check('bill_counter_next_no_check', sql`${t.nextNo} >= 1`),
  ],
);
