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
  bigint,
  pgTable,
  type PgTableExtraConfigValue,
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
    // Where UPI and card money of this branch goes. A branch made without them takes the shop's oldest live account
    // (the trigger of drizzle/0017), so the default here only lets an insert leave them out.
    upiAccountId: uuid('upi_account_id').notNull().default(sql`null`),
    cardAccountId: uuid('card_account_id').notNull().default(sql`null`),
    createdAt: now(),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({ columns: [t.shopId, t.upiAccountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    foreignKey({ columns: [t.shopId, t.cardAccountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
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
    dashboard: jsonb('dashboard').$type<{ hidden: string[]; order: string[] }>(), // their cards; null: as they come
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
    returnMoney: boolean('return_money').notNull().default(true),
    returnExchange: boolean('return_exchange').notNull().default(true),
    returnCredit: boolean('return_credit').notNull().default(true),
    returnDays: integer('return_days'), // null: no time limit
    loyaltyEnabled: boolean('loyalty_enabled').notNull().default(false),
    earnPoints: integer('earn_points').notNull().default(1),
    earnPer: money('earn_per').notNull().default('100'),
    pointsPerRupee: integer('points_per_rupee').notNull().default(10),
    minPoints: integer('min_points').notNull().default(100),
    offerPercent: money('offer_percent').notNull().default('10'),
    offerCap: money('offer_cap').notNull().default('200'),
    staffSeeOwn: boolean('staff_see_own').notNull().default(true),
  },
  (t) => [
    check('shop_settings_low_stock_check', sql`${t.lowStockLevel} >= 0 and ${t.lowStockLevel} <> 'NaN'::numeric`),
    check('shop_settings_expiring_days_check', sql`${t.expiringSoonDays} between 0 and 365`),
    check('shop_settings_return_days_check', sql`${t.returnDays} between 1 and 365`),
    check(
      'shop_settings_loyalty_check',
      sql`${t.earnPoints} >= 0 and ${t.earnPer} > 0 and ${t.earnPer} <> 'NaN'::numeric and ${t.pointsPerRupee} > 0 and ${t.minPoints} >= 0 and ${t.offerPercent} between 0 and 100 and ${t.offerCap} >= 0 and ${t.offerCap} <> 'NaN'::numeric`,
    ),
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
    // Used in the shop. Neither: not counted.
    isUse: boolean('is_use').notNull().default(false),
    sortOrder: integer('sort_order').notNull(),
  },
  (t) => [
    check('stock_reason_kind_check', sql`not (${t.isLoss} and ${t.isUse})`),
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
    returnable: boolean('returnable').notNull().default(true),
    // For the shop's own use, not for sale: kept apart everywhere (own-use.ts).
    ownUse: boolean('own_use').notNull().default(false),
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
    check('product_own_use_check', sql`not ${t.ownUse} or ${t.countsStock}`),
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
    // The delivery that set costPrice; null: it was typed.
    costFrom: uuid('cost_from'),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({ columns: [t.shopId, t.costFrom], foreignColumns: [delivery.shopId, delivery.id] }),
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
    countedAt: timestamp('counted_at', { withTimezone: true }), // when the branch last counted it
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
    deliveryId: uuid('delivery_id').notNull(),
    expiryDate: date('expiry_date', { mode: 'string' }),
    qty: qty('qty').notNull(),
    looseQty: qty('loose_qty').notNull().default('0'),
    version: integer('version').notNull().default(1),
    createdAt: now(),
  },
  (t) => [
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    foreignKey({ columns: [t.shopId, t.deliveryId], foreignColumns: [delivery.shopId, delivery.id] }),
    unique('stock_batch_shop_delivery_expiry_key').on(t.shopId, t.deliveryId, t.expiryDate).nullsNotDistinct(),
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
    // Of one pack or unit, used while the delivery's cost is unknown. lossSaved: from before, lossValue is final.
    lossEach: money('loss_each'),
    lossSaved: boolean('loss_saved').notNull().default(false),
    source: text('source').notNull().default(''),
    notes: text('notes').notNull().default(''),
    // The bill's number on a sale or its cancellation, copied.
    billNumber: text('bill_number'),
    // Of 'used_back', and only there: the use it puts back.
    givesBack: uuid('gives_back'),
    // Who took it, from the Staff list. Only on 'used'.
    personId: uuid('person_id'),
    byCount: boolean('by_count').notNull().default(false),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    foreignKey({ columns: [t.shopId, t.givesBack], foreignColumns: [t.shopId, t.id] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    check('stock_movement_gives_back_check', sql`(${t.type} = 'used_back') = (${t.givesBack} is not null)`),
    check('stock_movement_person_check', sql`${t.personId} is null or ${t.type} = 'used'`),
    unique('stock_movement_shop_id_id_key').on(t.shopId, t.id),
    check('stock_movement_loss_each_check', sql`${t.lossEach} >= 0 and ${t.lossEach} <> 'NaN'::numeric`),
    index('stock_movement_shop_variant_created_at_idx').on(t.shopId, t.variantId, t.createdAt),
    check(
      'stock_movement_type_check',
      sql`${t.type} in ('opening', 'in', 'out', 'write_off', 'expiry_change', 'sale', 'sale_cancel', 'count', 'sale_return', 'used', 'used_back')`,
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
    // Day and month, "MM-DD", and the shop's day each was typed or changed.
    birthday: text('birthday'),
    birthdaySetOn: date('birthday_set_on', { mode: 'string' }),
    anniversary: text('anniversary'),
    anniversarySetOn: date('anniversary_set_on', { mode: 'string' }),
    version: integer('version').notNull().default(1),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: now(),
  },
  (t) => [
    unique('customer_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('customer_shop_phone_key').on(t.shopId, t.phone).where(sql`${t.archivedAt} is null`),
    check('customer_phone_check', sql`${t.phone} ~ '^[0-9]{10}$' or (${t.phone} = '' and ${t.archivedAt} is not null)`),
    check('customer_birthday_check', sql`${t.birthday} is null or (${t.birthday} ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' and ${t.birthdaySetOn} is not null)`),
    check('customer_anniversary_check', sql`${t.anniversary} is null or (${t.anniversary} ~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' and ${t.anniversarySetOn} is not null)`),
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
    // Whether the shop rounded bills then: a return of this one rounds the same way.
    rounded: boolean('rounded').notNull().default(false),
    // The return this bill is the exchange for. It is on the new bill, so that no return row is ever updated.
    exchangeReturnId: uuid('exchange_return_id'),
    // Loyalty. The offer and the points' worth are part of the lines' bill_discount. The rates are the shop's of the day.
    offerKind: text('offer_kind'),
    offerAmount: money('offer_amount').notNull().default('0'),
    pointsUsed: integer('points_used').notNull().default(0),
    pointsValue: money('points_value').notNull().default('0'),
    pointsEarned: integer('points_earned').notNull().default(0),
    // The customer's points just after this bill; null without an account or from before loyalty.
    // Where the bill has swap lines, what was paid for the other lines: its own points are earned on that.
    ownPaid: money('own_paid'),
    pointsAfter: integer('points_after'),
    pointsPerRupee: integer('points_per_rupee'),
    earnPoints: integer('earn_points'),
    earnPer: money('earn_per'),
  },
  // The return type is written out because bill and bill_return reference each other.
  (t): PgTableExtraConfigValue[] => [
    unique('bill_shop_id_id_key').on(t.shopId, t.id),
    unique('bill_shop_id_branch_id_id_key').on(t.shopId, t.branchId, t.id),
    unique('bill_shop_id_number_key').on(t.shopId, t.number),
    unique('bill_shop_exchange_return_key').on(t.shopId, t.exchangeReturnId),
    foreignKey({ columns: [t.shopId, t.branchId, t.exchangeReturnId], foreignColumns: [billReturn.shopId, billReturn.branchId, billReturn.id] }),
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
    // An exchange's new bill is not held to a rupee: swapped lines are not rounded again, and chains of them add up.
    check('bill_round_off_check', sql`${t.roundOff} <> 'NaN'::numeric and (${t.exchangeReturnId} is not null or ${t.roundOff} between -1 and 1)`),
    check('bill_balance_check', sql`${t.creditBalanceAfter} <> 'NaN'::numeric`),
    check(
      'bill_loyalty_check',
      sql`${t.offerKind} in ('birthday', 'anniversary') and ${t.offerAmount} >= 0 and ${t.offerAmount} <> 'NaN'::numeric and ${t.pointsUsed} >= 0 and ${t.pointsValue} >= 0 and ${t.pointsValue} <> 'NaN'::numeric and ${t.pointsEarned} >= 0 and ${t.earnPer} <> 'NaN'::numeric`,
    ),
    check('bill_own_paid_check', sql`${t.ownPaid} >= 0 and ${t.ownPaid} <> 'NaN'::numeric`),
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
    // True: from before deliveries, `cost` is final.
    costSaved: boolean('cost_saved').notNull().default(false),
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
    // On the new bill of an exchange: the same product back at the old price.
    swap: boolean('swap').notNull().default(false),
    // A swap line's share of the points of the bill it was swapped from, and the bill whose offer its goods hold.
    pointsUsed: integer('points_used').notNull().default(0),
    pointsEarned: integer('points_earned').notNull().default(0),
    offerBillId: uuid('offer_bill_id'),
  },
  (t) => [
    unique('bill_line_shop_bill_line_no_key').on(t.shopId, t.billId, t.lineNo),
    foreignKey({ columns: [t.shopId, t.branchId, t.billId], foreignColumns: [bill.shopId, bill.branchId, bill.id] }),
    // No cascade: a product on a bill is archived, never deleted.
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    index('bill_line_shop_branch_bill_at_idx').on(t.shopId, t.branchId, t.billAt),
    index('bill_line_shop_variant_idx').on(t.shopId, t.variantId),
    foreignKey({ columns: [t.shopId, t.offerBillId], foreignColumns: [bill.shopId, bill.id] }),
    index('bill_line_shop_offer_bill_idx').on(t.shopId, t.offerBillId).where(sql`${t.offerBillId} is not null`),
    check('bill_line_points_check', sql`${t.pointsUsed} >= 0 and ${t.pointsEarned} >= 0`),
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
    check('bill_payment_method_check', sql`${t.method} in ('cash', 'upi', 'card', 'udhaar', 'credit', 'exchange')`),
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
    returnId: uuid('return_id'),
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
    unique('customer_entry_shop_id_id_key').on(t.shopId, t.id),
    unique('customer_entry_shop_receipt_no_key').on(t.shopId, t.receiptNo),
    foreignKey({ columns: [t.shopId, t.customerId], foreignColumns: [customer.shopId, customer.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.billId], foreignColumns: [bill.shopId, bill.id] }),
    foreignKey({ columns: [t.shopId, t.returnId], foreignColumns: [billReturn.shopId, billReturn.id] }),
    // An entry of the same customer.
    foreignKey({ columns: [t.shopId, t.customerId, t.reverses], foreignColumns: [t.shopId, t.customerId, t.id] }),
    index('customer_entry_shop_customer_created_at_idx').on(t.shopId, t.customerId, t.createdAt),
    check(
      'customer_entry_type_check',
      sql`${t.type} in ('opening', 'bill', 'payment', 'write_off', 'bill_cancel', 'reversal', 'credit_used', 'credit_kept', 'refund', 'return', 'return_used')`,
    ),
    check(
      'customer_entry_amount_check',
      sql`${t.amount} <> 'NaN'::numeric and case
        when ${t.type} in ('opening', 'bill', 'credit_used', 'refund', 'return_used') then ${t.amount} > 0
        when ${t.type} in ('payment', 'write_off', 'bill_cancel', 'credit_kept', 'return') then ${t.amount} < 0
        else ${t.amount} <> 0 end`,
    ),
    check('customer_entry_method_check', sql`${t.method} in ('cash', 'upi', 'card')`),
    check('customer_entry_return_check', sql`${t.type} not in ('return', 'return_used') or (${t.returnId} is not null and ${t.billId} is not null)`),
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
    check('bill_counter_series_check', sql`${t.series} in ('gst', 'normal', 'receipt', 'return_gst', 'return', 'expense', 'purchase', 'supplier_payment', 'supplier_return', 'payslip', 'staff_payment')`),
    check('bill_counter_next_no_check', sql`${t.nextNo} >= 1`),
  ],
);

// ─── Returns ───────────────────────────────────────────────────────────────
// Append-only, lines too: the shop role may select and insert only (see drizzle/0010). The actor foreign key is
// `on delete set null (actor)`, so it is there as well.

export const billReturn = pgTable(
  'bill_return',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    // The bill's branch.
    branchId: uuid('branch_id').notNull(),
    billId: uuid('bill_id').notNull(),
    number: text('number').notNull(),
    kind: text('kind').notNull(), // the bill's
    returnDate: date('return_date', { mode: 'string' }).notNull(),
    createdAt: now(),
    customerId: uuid('customer_id'),
    // Copies of the number typed at the return to keep the credit, where that is not the bill's account.
    keptName: text('kept_name').notNull().default(''),
    keptPhone: text('kept_phone').notNull().default(''),
    goods: money('goods').notNull(),
    roundOff: money('round_off').notNull(),
    value: money('value').notNull(),
    taxable: money('taxable').notNull(),
    cgst: money('cgst').notNull(),
    sgst: money('sgst').notNull(),
    igst: money('igst').notNull(),
    // Where the value went. The six add up to it.
    lowered: money('lowered').notNull(),
    exchanged: money('exchanged').notNull(),
    givenMethod: text('given_method'),
    given: money('given').notNull(),
    kept: money('kept').notNull(),
    covered: money('covered').notNull(),
    lost: money('lost').notNull(),
    balanceAfter: money('balance_after'),
    everything: boolean('everything').notNull(),
    reason: text('reason').notNull().default(''),
    // Used points given back, earned points taken back, and the customer's points just after (null: none to show).
    pointsBack: integer('points_back').notNull().default(0),
    pointsTaken: integer('points_taken').notNull().default(0),
    pointsAfter: integer('points_after'),
    outsideRules: boolean('outside_rules').notNull().default(false),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
  },
  (t) => [
    unique('bill_return_shop_id_id_key').on(t.shopId, t.id),
    unique('bill_return_shop_id_branch_id_id_key').on(t.shopId, t.branchId, t.id),
    unique('bill_return_shop_id_id_bill_id_key').on(t.shopId, t.id, t.billId),
    unique('bill_return_shop_number_key').on(t.shopId, t.number),
    index('bill_return_shop_bill_idx').on(t.shopId, t.billId),
    index('bill_return_shop_branch_date_idx').on(t.shopId, t.branchId, t.returnDate),
    foreignKey({ columns: [t.shopId, t.branchId, t.billId], foreignColumns: [bill.shopId, bill.branchId, bill.id] }),
    foreignKey({ columns: [t.shopId, t.customerId], foreignColumns: [customer.shopId, customer.id] }),
    check('bill_return_kind_check', sql`${t.kind} in ('gst', 'normal', 'supply')`),
    check(
      'bill_return_money_check',
      sql.join(
        [t.goods, t.value, t.taxable, t.cgst, t.sgst, t.igst, t.lowered, t.exchanged, t.given, t.kept, t.covered, t.lost].map(
          (c) => sql`${c} >= 0 and ${c} <> 'NaN'::numeric`,
        ),
        sql` and `,
      ),
    ),
    // No range: a return of an exchange's new bill can be more than a rupee off its lines.
    check('bill_return_round_off_check', sql`${t.roundOff} <> 'NaN'::numeric`),
    check('bill_return_balance_check', sql`${t.balanceAfter} <> 'NaN'::numeric`),
    check('bill_return_sum_check', sql`${t.lowered} + ${t.exchanged} + ${t.given} + ${t.kept} + ${t.covered} + ${t.lost} = ${t.value}`),
    check('bill_return_given_method_check', sql`${t.givenMethod} in ('cash', 'upi', 'card')`),
    check('bill_return_given_check', sql`(${t.givenMethod} is null) = (${t.given} = 0)`),
    check('bill_return_reason_check', sql`not ${t.outsideRules} or ${t.reason} <> ''`),
  ],
);

// The five figures of returnFigures, for `qty` of a line of the bill. That all returns together do not pass what was
// sold is checked under the bill's lock, which no constraint can do.
export const billReturnLine = pgTable(
  'bill_return_line',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    returnId: uuid('return_id').notNull(),
    billId: uuid('bill_id').notNull(),
    lineNo: integer('line_no').notNull(),
    qty: qty('qty').notNull(),
    sellable: boolean('sellable').notNull(),
    // Why nothing was put back into stock; empty when it was.
    stockProblem: text('stock_problem').notNull().default(''),
    taxable: money('taxable').notNull(),
    cgst: money('cgst').notNull(),
    sgst: money('sgst').notNull(),
    igst: money('igst').notNull(),
    total: money('total').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.returnId, t.lineNo] }),
    // The bill of its return, and a line that bill has.
    foreignKey({ columns: [t.shopId, t.returnId, t.billId], foreignColumns: [billReturn.shopId, billReturn.id, billReturn.billId] }),
    foreignKey({ columns: [t.shopId, t.billId, t.lineNo], foreignColumns: [billLine.shopId, billLine.billId, billLine.lineNo] }),
    index('bill_return_line_shop_bill_idx').on(t.shopId, t.billId, t.lineNo),
    check('bill_return_line_qty_check', sql`${t.qty} > 0 and ${t.qty} <> 'NaN'::numeric`),
    check(
      'bill_return_line_money_check',
      sql.join(
        [t.taxable, t.cgst, t.sgst, t.igst, t.total].map((c) => sql`${c} >= 0 and ${c} <> 'NaN'::numeric`),
        sql` and `,
      ),
    ),
  ],
);

// A customer's points. Written once, under the customer's row lock; the balance is the sum and is stored nowhere else.
export const pointsEntry = pgTable(
  'points_entry',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    customerId: uuid('customer_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    billId: uuid('bill_id').notNull(),
    returnId: uuid('return_id'),
    type: text('type').notNull(),
    points: integer('points').notNull(), // signed
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    // The clock, not the transaction's start: one exchange writes several, and they keep their order.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('points_entry_shop_customer_idx').on(t.shopId, t.customerId, t.createdAt),
    foreignKey({ columns: [t.shopId, t.customerId], foreignColumns: [customer.shopId, customer.id] }),
    foreignKey({ columns: [t.shopId, t.branchId, t.billId], foreignColumns: [bill.shopId, bill.branchId, bill.id] }),
    foreignKey({ columns: [t.shopId, t.returnId, t.billId], foreignColumns: [billReturn.shopId, billReturn.id, billReturn.billId] }),
    check('points_entry_type_check', sql`${t.type} in ('earn', 'use', 'return', 'cancel')`),
    check('points_entry_points_check', sql`${t.points} <> 0`),
  ],
);

// ─── Cash book and expenses ────────────────────────────────────────────────
// Lines, counts and checks are append-only for the shop role (drizzle/0017). The actor foreign keys are
// `on delete set null (<column>)`, so they are there as well. A drawer is a branch and has no table of its own.

export const moneyAccount = pgTable(
  'money_account',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: now(),
  },
  (t) => [
    unique('money_account_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('money_account_shop_name_key').on(t.shopId, sql`lower(${t.name})`).where(sql`${t.archivedAt} is null`),
  ],
);

export const cashCount = pgTable(
  'cash_count',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    no: integer('no').notNull(),
    expected: money('expected'), // null for the first
    counted: money('counted').notNull(),
    difference: money('difference').notNull(),
    note: text('note').notNull().default(''),
    laterNote: text('later_note'),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    // The clock, not the transaction's start: the count may have waited for sales, which are before it.
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.branchId, t.no] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    check('cash_count_no_check', sql`${t.no} >= 1 and (${t.expected} is null) = (${t.no} = 1)`),
    check('cash_count_money_check', sql`${t.expected} <> 'NaN'::numeric and ${t.counted} >= 0 and ${t.counted} <> 'NaN'::numeric and ${t.difference} <> 'NaN'::numeric`),
  ],
);

export const bankCheck = pgTable(
  'bank_check',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    accountId: uuid('account_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    shown: money('shown').notNull(), // what the bank shows
    book: money('book'), // what the cash book had then; null for the first check
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('bank_check_shop_id_id_key').on(t.shopId, t.id),
    index('bank_check_shop_account_idx').on(t.shopId, t.accountId, t.createdAt),
    foreignKey({ columns: [t.shopId, t.accountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    check('bank_check_money_check', sql`${t.shown} <> 'NaN'::numeric and ${t.book} <> 'NaN'::numeric`),
  ],
);

// One line of the cash book: a drawer's (no account, in the period after `period` counts) or a bank account's.
export const cashLine = pgTable(
  'cash_line',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    seq: bigint('seq', { mode: 'bigint' }).generatedAlwaysAsIdentity(),
    // The drawer's branch, or for an account line the branch it was recorded in.
    branchId: uuid('branch_id').notNull(),
    accountId: uuid('account_id'),
    period: integer('period'),
    amount: money('amount').notNull(), // signed
    way: text('way'),
    kind: text('kind').notNull(),
    onDate: date('on_date', { mode: 'string' }).notNull(),
    note: text('note').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    // What the line belongs to.
    billId: uuid('bill_id'),
    returnId: uuid('return_id'),
    entryId: uuid('entry_id'),
    expenseId: uuid('expense_id'),
    countNo: integer('count_no'),
    checkId: uuid('check_id'),
    moveId: uuid('move_id'), // shared by the two lines of a move
    undoes: uuid('undoes'),
    covers: uuid('covers'), // of an "already counted" line: the line it takes back out of the balance
    supplierPaymentId: uuid('supplier_payment_id'),
    supplierReturnId: uuid('supplier_return_id'),
    staffPaymentId: uuid('staff_payment_id'),
    assetSaleId: uuid('asset_sale_id'),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('cash_line_shop_id_id_key').on(t.shopId, t.id),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.accountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    foreignKey({ columns: [t.shopId, t.billId], foreignColumns: [bill.shopId, bill.id] }),
    foreignKey({ columns: [t.shopId, t.returnId], foreignColumns: [billReturn.shopId, billReturn.id] }),
    foreignKey({ columns: [t.shopId, t.entryId], foreignColumns: [customerEntry.shopId, customerEntry.id] }),
    foreignKey({ columns: [t.shopId, t.expenseId], foreignColumns: [expense.shopId, expense.id] }),
    foreignKey({ columns: [t.shopId, t.branchId, t.countNo], foreignColumns: [cashCount.shopId, cashCount.branchId, cashCount.no] }),
    foreignKey({ columns: [t.shopId, t.checkId], foreignColumns: [bankCheck.shopId, bankCheck.id] }),
    foreignKey({ columns: [t.shopId, t.undoes], foreignColumns: [t.shopId, t.id] }),
    foreignKey({ columns: [t.shopId, t.covers], foreignColumns: [t.shopId, t.id] }),
    foreignKey({ columns: [t.shopId, t.supplierPaymentId], foreignColumns: [supplierPayment.shopId, supplierPayment.id] }),
    foreignKey({ columns: [t.shopId, t.supplierReturnId], foreignColumns: [supplierReturn.shopId, supplierReturn.id] }),
    foreignKey({ columns: [t.shopId, t.staffPaymentId], foreignColumns: [staffPayment.shopId, staffPayment.id] }),
    foreignKey({ columns: [t.shopId, t.assetSaleId], foreignColumns: [assetSale.shopId, assetSale.id] }),
    index('cash_line_shop_asset_sale_idx').on(t.shopId, t.assetSaleId).where(sql`${t.assetSaleId} is not null`),
    index('cash_line_shop_staff_payment_idx').on(t.shopId, t.staffPaymentId).where(sql`${t.staffPaymentId} is not null`),
    index('cash_line_shop_supplier_payment_idx').on(t.shopId, t.supplierPaymentId).where(sql`${t.supplierPaymentId} is not null`),
    index('cash_line_shop_supplier_return_idx').on(t.shopId, t.supplierReturnId).where(sql`${t.supplierReturnId} is not null`),
    index('cash_line_shop_drawer_period_idx').on(t.shopId, t.branchId, t.period).where(sql`${t.accountId} is null`),
    index('cash_line_shop_branch_date_idx').on(t.shopId, t.branchId, t.onDate, t.seq),
    index('cash_line_shop_account_date_idx').on(t.shopId, t.accountId, t.onDate, t.seq).where(sql`${t.accountId} is not null`),
    index('cash_line_shop_bill_idx').on(t.shopId, t.billId).where(sql`${t.billId} is not null`),
    index('cash_line_shop_return_idx').on(t.shopId, t.returnId).where(sql`${t.returnId} is not null`),
    index('cash_line_shop_entry_idx').on(t.shopId, t.entryId).where(sql`${t.entryId} is not null`),
    index('cash_line_shop_expense_idx').on(t.shopId, t.expenseId).where(sql`${t.expenseId} is not null`),
    index('cash_line_shop_move_idx').on(t.shopId, t.moveId).where(sql`${t.moveId} is not null`),
    index('cash_line_shop_covers_idx').on(t.shopId, t.covers).where(sql`${t.covers} is not null`),
    // A line can be undone once.
    uniqueIndex('cash_line_shop_undoes_key').on(t.shopId, t.undoes).where(sql`${t.undoes} is not null`),
    check('cash_line_amount_check', sql`${t.amount} <> 0 and ${t.amount} <> 'NaN'::numeric`),
    check('cash_line_period_check', sql`(${t.period} is null) = (${t.accountId} is not null) and ${t.period} >= 0`),
    check('cash_line_way_check', sql`${t.way} in ('cash', 'upi', 'card', 'transfer', 'cheque')`),
    check(
      'cash_line_kind_check',
      sql`${t.kind} in ('bill', 'cancel', 'return', 'payment', 'reversal', 'refund', 'expense', 'expense_undone', 'owner_in', 'loan_in', 'other_in', 'owner_out', 'loan_out', 'move', 'undo', 'start', 'count', 'bank_difference', 'already_counted', 'supplier', 'supplier_undone', 'supplier_back', 'supplier_back_undone', 'staff_pay', 'staff_pay_undone', 'staff_advance', 'staff_advance_undone', 'staff_back', 'staff_back_undone', 'asset_sold', 'asset_sold_undone')`,
    ),
  ],
);

export const expenseCategory = pgTable(
  'expense_category',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').notNull(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    unique('expense_category_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('expense_category_shop_name_key').on(t.shopId, sql`lower(${t.name})`).where(sql`${t.archivedAt} is null`),
  ],
);

export const expense = pgTable(
  'expense',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    number: text('number').notNull(),
    categoryId: uuid('category_id').notNull(),
    costDate: date('cost_date', { mode: 'string' }).notNull(),
    paidDate: date('paid_date', { mode: 'string' }),
    amount: money('amount').notNull(),
    gst: money('gst'), // inside the amount
    months: integer('months'), // spread over this many; null: the month of cost_date only
    gstClaimed: boolean('gst_claimed').notNull().default(false), // the branch charged GST when this was saved
    payee: text('payee').notNull().default(''),
    payeeBillNo: text('payee_bill_no').notNull().default(''),
    note: text('note').notNull().default(''),
    state: text('state').notNull(),
    // Waiting, and the cash was already taken from the drawer.
    taken: boolean('taken').notNull().default(false),
    reason: text('reason').notNull().default(''), // of a refusal or cancellation
    actor: uuid('actor'), // who recorded it
    actorName: text('actor_name').notNull(),
    decidedBy: uuid('decided_by'), // who paid, refused or cancelled it
    decidedByName: text('decided_by_name'),
    version: integer('version').notNull().default(1),
    createdAt: now(),
    // The asset it was for, and the job whose cost it is.
    assetId: uuid('asset_id'),
    assetJobId: uuid('asset_job_id'),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('expense_shop_id_id_key').on(t.shopId, t.id),
    unique('expense_shop_number_key').on(t.shopId, t.number),
    index('expense_shop_branch_date_idx').on(t.shopId, t.branchId, t.costDate),
    index('expense_shop_branch_waiting_idx').on(t.shopId, t.branchId).where(sql`${t.state} = 'waiting'`),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.categoryId], foreignColumns: [expenseCategory.shopId, expenseCategory.id] }),
    foreignKey({ columns: [t.shopId, t.assetId], foreignColumns: [asset.shopId, asset.id] }),
    // The job is one of that asset's.
    foreignKey({ columns: [t.shopId, t.assetJobId, t.assetId], foreignColumns: [assetJob.shopId, assetJob.id, assetJob.assetId] }),
    index('expense_shop_asset_idx').on(t.shopId, t.assetId).where(sql`${t.assetId} is not null`),
    // A job's cost is one expense; a refused or cancelled one leaves room for another.
    uniqueIndex('expense_shop_asset_job_key').on(t.shopId, t.assetJobId).where(sql`${t.state} in ('waiting', 'paid')`),
    check('expense_asset_job_check', sql`${t.assetJobId} is null or ${t.assetId} is not null`),
    check('expense_state_check', sql`${t.state} in ('waiting', 'paid', 'refused', 'cancelled')`),
    check('expense_months_check', sql`${t.months} between 2 and 120`),
    check('expense_money_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric and ${t.gst} >= 0 and ${t.gst} < ${t.amount}`),
  ],
);

// How an expense is paid. Cash leaves the drawer; every other way, an account. Replaced while the expense waits.
export const expensePayment = pgTable(
  'expense_payment',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    expenseId: uuid('expense_id').notNull(),
    way: text('way').notNull(),
    accountId: uuid('account_id'),
    amount: money('amount').notNull(),
  },
  (t) => [
    unique('expense_payment_key').on(t.shopId, t.expenseId, t.way, t.accountId).nullsNotDistinct(),
    foreignKey({ columns: [t.shopId, t.expenseId], foreignColumns: [expense.shopId, expense.id] }),
    foreignKey({ columns: [t.shopId, t.accountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    check('expense_payment_way_check', sql`${t.way} in ('cash', 'upi', 'card', 'transfer', 'cheque') and (${t.way} = 'cash') = (${t.accountId} is null)`),
    check('expense_payment_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

export const expensePhoto = pgTable(
  'expense_photo',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    expenseId: uuid('expense_id').notNull(),
    no: integer('no').notNull(),
    bytes: bytea('bytes').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.expenseId, t.no] }),
    foreignKey({ columns: [t.shopId, t.expenseId], foreignColumns: [expense.shopId, expense.id] }),
    check('expense_photo_no_check', sql`${t.no} between 1 and 3`),
    check('expense_photo_type_check', sql`${t.type} in ('image/png', 'image/jpeg', 'image/webp')`),
  ],
);

// ─── Deliveries, suppliers and purchases ───────────────────────────────────
// Uses, supplier entries and the purchase history are append-only for the shop role (drizzle/0019). The actor foreign keys
// are `on delete set null (actor)`, so they are there as well. A "base" quantity counts pieces for a product with packs,
// else its unit, and has more digits than a count of packs.
const baseQty = (name: string) => numeric(name, { precision: 18, scale: 3 });
const seqId = () => bigint('seq', { mode: 'bigint' }).generatedAlwaysAsIdentity();

export const supplier = pgTable(
  'supplier',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    contact: text('contact').notNull().default(''),
    phone: text('phone').notNull().default(''),
    email: text('email').notNull().default(''),
    address: text('address').notNull().default(''),
    stateCode: text('state_code').notNull().default(''),
    gstin: text('gstin').notNull().default(''),
    daysToPay: integer('days_to_pay'),
    note: text('note').notNull().default(''),
    opening: money('opening').notNull().default('0'), // owed before Vyom
    openingDate: date('opening_date', { mode: 'string' }),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: now(),
  },
  (t) => [
    unique('supplier_shop_id_id_key').on(t.shopId, t.id),
    check('supplier_days_to_pay_check', sql`${t.daysToPay} >= 0`),
    check('supplier_opening_check', sql`${t.opening} >= 0 and ${t.opening} <> 'NaN'::numeric`),
  ],
);

export const purchase = pgTable(
  'purchase',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    number: text('number').notNull(),
    kind: text('kind').notNull(),
    supplierId: uuid('supplier_id'), // null exactly for "Made here"
    billNo: text('bill_no').notNull().default(''),
    billState: text('bill_state').notNull(),
    billDate: date('bill_date', { mode: 'string' }).notNull(),
    dueDate: date('due_date', { mode: 'string' }),
    pricesWithGst: boolean('prices_with_gst').notNull(),
    costWithGst: boolean('cost_with_gst').notNull(),
    discount: money('discount').notNull().default('0'),
    charges: money('charges').notNull().default('0'),
    typedTotal: money('typed_total'),
    note: text('note').notNull().default(''),
    state: text('state').notNull().default('live'),
    reason: text('reason').notNull().default(''), // of a cancellation
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    version: integer('version').notNull().default(1),
    createdAt: now(),
  },
  (t) => [
    unique('purchase_shop_id_id_key').on(t.shopId, t.id),
    unique('purchase_shop_number_key').on(t.shopId, t.number),
    index('purchase_shop_branch_date_idx').on(t.shopId, t.branchId, t.billDate),
    index('purchase_shop_supplier_idx').on(t.shopId, t.supplierId, t.billDate),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.supplierId], foreignColumns: [supplier.shopId, supplier.id] }),
    check('purchase_kind_check', sql`${t.kind} in ('purchase', 'made', 'assets')`),
    // A bill of assets has no discount, charges or total of its own, so nothing of it can reach profit.
    check('purchase_assets_check', sql`${t.kind} <> 'assets' or (${t.pricesWithGst} and ${t.discount} = 0 and ${t.charges} = 0 and ${t.typedTotal} is null)`),
    check('purchase_supplier_check', sql`(${t.supplierId} is null) = (${t.kind} = 'made')`),
    check('purchase_bill_state_check', sql`${t.billState} in ('has', 'later', 'none')`),
    check('purchase_state_check', sql`${t.state} in ('live', 'cancelled')`),
    check(
      'purchase_money_check',
      sql.join(
        [t.discount, t.charges, t.typedTotal].map((c) => sql`${c} >= 0 and ${c} <> 'NaN'::numeric`),
        sql` and `,
      ),
    ),
  ],
);

// A line is never deleted, only marked removed.
export const purchaseLine = pgTable(
  'purchase_line',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    purchaseId: uuid('purchase_id').notNull(),
    lineNo: integer('line_no').notNull(),
    variantId: uuid('variant_id').notNull(),
    qty: qty('qty').notNull(), // in packs or units, or in pieces
    inPieces: boolean('in_pieces').notNull().default(false),
    price: money('price'), // null: missing
    gstRate: numeric('gst_rate', { precision: 4, scale: 2 }).notNull(),
    expiryDate: date('expiry_date', { mode: 'string' }),
    removed: boolean('removed').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.purchaseId, t.lineNo] }),
    index('purchase_line_shop_variant_idx').on(t.shopId, t.variantId),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }),
    check('purchase_line_qty_check', sql`${t.qty} > 0 and ${t.qty} <> 'NaN'::numeric`),
    check('purchase_line_money_check', sql`${t.price} >= 0 and ${t.price} <> 'NaN'::numeric and ${t.gstRate} between 0 and 40`),
  ],
);

export const purchasePhoto = pgTable(
  'purchase_photo',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    purchaseId: uuid('purchase_id').notNull(),
    no: integer('no').notNull(),
    bytes: bytea('bytes').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.purchaseId, t.no] }),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    check('purchase_photo_no_check', sql`${t.no} between 1 and 3`),
    check('purchase_photo_type_check', sql`${t.type} in ('image/png', 'image/jpeg', 'image/webp')`),
  ],
);

export const purchaseChange = pgTable(
  'purchase_change',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    purchaseId: uuid('purchase_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    what: jsonb('what').$type<{ line?: number; field: string; old: unknown; new: unknown }[]>().notNull(),
  },
  (t) => [
    index('purchase_change_shop_purchase_idx').on(t.shopId, t.purchaseId, t.at),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
  ],
);

// One product that came into one branch at one price. Goes only with its variant, which only a never sold product does.
export const delivery = pgTable(
  'delivery',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    seq: seqId(), // its age
    branchId: uuid('branch_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    kind: text('kind').notNull(),
    size: baseQty('size').notNull(),
    value: numeric('value', { precision: 20, scale: 2 }), // of the whole size; null: unknown
    // The product as it was then.
    packSize: qty('pack_size'),
    unitName: text('unit_name').notNull(),
    pieceName: text('piece_name'),
    // Which units those were, so that a renamed unit is still the same one. Null on deliveries from before.
    unitId: uuid('unit_id'),
    pieceUnitId: uuid('piece_unit_id'),
    purchaseId: uuid('purchase_id'),
    lineNo: integer('line_no'),
    cameOn: date('came_on', { mode: 'string' }).notNull(),
    createdAt: now(),
  },
  // Written out because delivery and variant reference each other.
  (t): PgTableExtraConfigValue[] => [
    unique('delivery_shop_id_id_key').on(t.shopId, t.id),
    index('delivery_shop_variant_idx').on(t.shopId, t.variantId, t.branchId),
    index('delivery_shop_purchase_idx').on(t.shopId, t.purchaseId).where(sql`${t.purchaseId} is not null`),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    foreignKey({ columns: [t.shopId, t.purchaseId, t.lineNo], foreignColumns: [purchaseLine.shopId, purchaseLine.purchaseId, purchaseLine.lineNo] }),
    check('delivery_kind_check', sql`${t.kind} in ('purchase', 'made', 'in', 'opening', 'before', 'back', 'replacement')`),
    check('delivery_amount_check', sql`${t.size} >= 0 and ${t.size} <> 'NaN'::numeric and ${t.value} >= 0 and ${t.value} <> 'NaN'::numeric`),
  ],
);

// Where goods went: signed rows that name a delivery, or wait (sold without stock), or are closed (the count was
// corrected). Written once.
export const deliveryUse = pgTable(
  'delivery_use',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    seq: seqId(),
    branchId: uuid('branch_id').notNull(),
    variantId: uuid('variant_id').notNull(),
    place: text('place').notNull(),
    deliveryId: uuid('delivery_id'),
    expiryDate: date('expiry_date', { mode: 'string' }),
    qty: baseQty('qty').notNull(),
    inPieces: boolean('in_pieces').notNull().default(false),
    waited: boolean('waited').notNull().default(false), // this part was sold before it came
    // What it belongs to: a bill line, a movement or a supplier return line. None: a shortage no bill explains.
    billId: uuid('bill_id'),
    lineNo: integer('line_no'),
    movementId: uuid('movement_id'),
    supplierReturnId: uuid('supplier_return_id'),
    createdAt: now(),
  },
  (t): PgTableExtraConfigValue[] => [
    index('delivery_use_shop_bill_idx').on(t.shopId, t.billId, t.lineNo).where(sql`${t.billId} is not null`),
    index('delivery_use_shop_delivery_idx').on(t.shopId, t.deliveryId).where(sql`${t.deliveryId} is not null`),
    index('delivery_use_shop_waiting_idx').on(t.shopId, t.branchId, t.variantId, t.seq).where(sql`${t.place} = 'waiting'`),
    index('delivery_use_shop_movement_idx').on(t.shopId, t.movementId).where(sql`${t.movementId} is not null`),
    index('delivery_use_shop_return_idx').on(t.shopId, t.supplierReturnId).where(sql`${t.supplierReturnId} is not null`),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.variantId], foreignColumns: [variant.shopId, variant.id] }).onDelete('cascade'),
    foreignKey({ columns: [t.shopId, t.deliveryId], foreignColumns: [delivery.shopId, delivery.id] }),
    foreignKey({ columns: [t.shopId, t.billId, t.lineNo], foreignColumns: [billLine.shopId, billLine.billId, billLine.lineNo] }),
    foreignKey({ columns: [t.shopId, t.movementId], foreignColumns: [stockMovement.shopId, stockMovement.id] }),
    foreignKey({ columns: [t.shopId, t.supplierReturnId, t.lineNo], foreignColumns: [supplierReturnLine.shopId, supplierReturnLine.returnId, supplierReturnLine.lineNo] }),
    check('delivery_use_place_check', sql`${t.place} in ('delivery', 'waiting', 'closed') and (${t.place} = 'delivery') = (${t.deliveryId} is not null)`),
    check('delivery_use_qty_check', sql`${t.qty} <> 0 and ${t.qty} <> 'NaN'::numeric`),
    check(
      'delivery_use_source_check',
      sql`num_nonnulls(${t.billId}, ${t.movementId}, ${t.supplierReturnId}) <= 1 and (${t.lineNo} is null) = (${t.billId} is null and ${t.supplierReturnId} is null)`,
    ),
  ],
);

export const supplierPayment = pgTable(
  'supplier_payment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    number: text('number').notNull(),
    paidOn: date('paid_on', { mode: 'string' }).notNull(),
    amount: money('amount').notNull(),
    note: text('note').notNull().default(''),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneReason: text('undone_reason').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('supplier_payment_shop_id_id_key').on(t.shopId, t.id),
    unique('supplier_payment_shop_number_key').on(t.shopId, t.number),
    index('supplier_payment_shop_supplier_idx').on(t.shopId, t.supplierId, t.paidOn),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.supplierId], foreignColumns: [supplier.shopId, supplier.id] }),
    check('supplier_payment_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

export const supplierPaymentPart = pgTable(
  'supplier_payment_part',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    paymentId: uuid('payment_id').notNull(),
    way: text('way').notNull(),
    accountId: uuid('account_id'),
    amount: money('amount').notNull(),
  },
  (t) => [
    unique('supplier_payment_part_key').on(t.shopId, t.paymentId, t.way, t.accountId).nullsNotDistinct(),
    foreignKey({ columns: [t.shopId, t.paymentId], foreignColumns: [supplierPayment.shopId, supplierPayment.id] }),
    foreignKey({ columns: [t.shopId, t.accountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    check('supplier_payment_part_way_check', sql`${t.way} in ('cash', 'upi', 'card', 'transfer', 'cheque') and (${t.way} = 'cash') = (${t.accountId} is null)`),
    check('supplier_payment_part_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

export const supplierPaymentPick = pgTable(
  'supplier_payment_pick',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    paymentId: uuid('payment_id').notNull(),
    purchaseId: uuid('purchase_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.paymentId, t.purchaseId] }),
    index('supplier_payment_pick_shop_purchase_idx').on(t.shopId, t.purchaseId),
    foreignKey({ columns: [t.shopId, t.paymentId], foreignColumns: [supplierPayment.shopId, supplierPayment.id] }),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
  ],
);

export const supplierReturn = pgTable(
  'supplier_return',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    purchaseId: uuid('purchase_id').notNull(),
    number: text('number').notNull(),
    onDate: date('on_date', { mode: 'string' }).notNull(),
    settle: text('settle').notNull(),
    valueOff: money('value_off').notNull().default('0'), // taken off what was paid for the goods
    note: text('note').notNull().default(''),
    reason: text('reason').notNull().default(''),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneReason: text('undone_reason').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('supplier_return_shop_id_id_key').on(t.shopId, t.id),
    unique('supplier_return_shop_number_key').on(t.shopId, t.number),
    index('supplier_return_shop_purchase_idx').on(t.shopId, t.purchaseId),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    check('supplier_return_settle_check', sql`${t.settle} in ('less', 'money', 'replacement')`),
    check('supplier_return_value_off_check', sql`${t.valueOff} >= 0 and ${t.valueOff} <> 'NaN'::numeric`),
  ],
);

export const supplierReturnLine = pgTable(
  'supplier_return_line',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    returnId: uuid('return_id').notNull(),
    lineNo: integer('line_no').notNull(),
    deliveryId: uuid('delivery_id').notNull(),
    qty: baseQty('qty').notNull(),
    inPieces: boolean('in_pieces').notNull().default(false),
    // What these goods were worth: their share of the purchase line's total. Null while the line has no price.
    value: money('value'),
    // Of a replacement: what has come, and what will not.
    arrived: baseQty('arrived').notNull().default('0'),
    givenUp: baseQty('given_up').notNull().default('0'),
  },
  (t): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [t.shopId, t.returnId, t.lineNo] }),
    index('supplier_return_line_shop_delivery_idx').on(t.shopId, t.deliveryId),
    foreignKey({ columns: [t.shopId, t.returnId], foreignColumns: [supplierReturn.shopId, supplierReturn.id] }),
    foreignKey({ columns: [t.shopId, t.deliveryId], foreignColumns: [delivery.shopId, delivery.id] }),
    check('supplier_return_line_qty_check', sql`${t.qty} > 0 and ${t.qty} <> 'NaN'::numeric and ${t.arrived} >= 0 and ${t.arrived} <> 'NaN'::numeric and ${t.givenUp} >= 0 and ${t.givenUp} <> 'NaN'::numeric`),
  ],
);

export const supplierEntry = pgTable(
  'supplier_entry',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    seq: seqId(),
    supplierId: uuid('supplier_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    kind: text('kind').notNull(),
    amount: money('amount').notNull(), // signed: + is owed
    onDate: date('on_date', { mode: 'string' }).notNull(),
    purchaseId: uuid('purchase_id'),
    paymentId: uuid('payment_id'),
    supplierReturnId: uuid('supplier_return_id'),
    note: text('note').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    index('supplier_entry_shop_supplier_idx').on(t.shopId, t.supplierId, t.seq),
    index('supplier_entry_shop_purchase_idx').on(t.shopId, t.purchaseId).where(sql`${t.purchaseId} is not null`),
    foreignKey({ columns: [t.shopId, t.supplierId], foreignColumns: [supplier.shopId, supplier.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    foreignKey({ columns: [t.shopId, t.paymentId], foreignColumns: [supplierPayment.shopId, supplierPayment.id] }),
    foreignKey({ columns: [t.shopId, t.supplierReturnId], foreignColumns: [supplierReturn.shopId, supplierReturn.id] }),
    check(
      'supplier_entry_kind_check',
      sql`${t.kind} in ('opening', 'purchase', 'payment', 'payment_undone', 'return', 'money_back', 'return_undone', 'money_back_undone')`,
    ),
    check('supplier_entry_amount_check', sql`${t.amount} <> 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

// ─── Staff ─────────────────────────────────────────────────────────────────
// Payslip lines and person entries are append-only for the shop role; a payslip, a settling or a payment only takes its undo
// mark (drizzle/0022). The actor foreign keys and person.app_user_id are `on delete set null (<column>)`, so they are there too.

// Deleted only when nothing refers to them: their stretches and pay rates go with them.
export const person = pgTable(
  'person',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    name: text('name').notNull(),
    phone: text('phone').notNull().default(''),
    note: text('note').notNull().default(''),
    appUserId: uuid('app_user_id'), // their login, if any
    version: integer('version').notNull().default(1),
    createdAt: now(),
  },
  (t) => [
    unique('person_shop_id_id_key').on(t.shopId, t.id),
    unique('person_shop_app_user_key').on(t.shopId, t.appUserId),
    index('person_shop_branch_idx').on(t.shopId, t.branchId),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
  ],
);

// When they worked here. Stretches never overlap: checked under the person's lock.
export const personStint = pgTable(
  'person_stint',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    personId: uuid('person_id').notNull(),
    fromDay: date('from_day', { mode: 'string' }).notNull(),
    toDay: date('to_day', { mode: 'string' }), // null: still here
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.personId, t.fromDay] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }).onDelete('cascade'),
    check('person_stint_days_check', sql`${t.toDay} >= ${t.fromDay}`),
  ],
);

export const payRate = pgTable(
  'pay_rate',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    personId: uuid('person_id').notNull(),
    fromDay: date('from_day', { mode: 'string' }).notNull(),
    kind: text('kind').notNull(),
    amount: money('amount').notNull(), // a month's, or a day's
    daysOff: numeric('days_off', { precision: 3, scale: 1 }).notNull(), // paid ones a month
    holidaysPaid: boolean('holidays_paid').notNull(),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.personId, t.fromDay] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }).onDelete('cascade'),
    check('pay_rate_kind_check', sql`${t.kind} in ('monthly', 'daily')`),
    check('pay_rate_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
    check('pay_rate_days_off_check', sql`${t.daysOff} between 0 and 31 and ${t.daysOff} * 2 = trunc(${t.daysOff} * 2)`),
    check('pay_rate_by_kind_check', sql`case when ${t.kind} = 'daily' then ${t.daysOff} = 0 else ${t.holidaysPaid} end`),
  ],
);

export const attendance = pgTable(
  'attendance',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    personId: uuid('person_id').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    branchId: uuid('branch_id').notNull(), // where it was marked
    mark: text('mark').notNull(),
    note: text('note').notNull().default(''),
    changed: boolean('changed').notNull().default(false),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.personId, t.day] }),
    index('attendance_shop_branch_day_idx').on(t.shopId, t.branchId, t.day),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    check('attendance_mark_check', sql`${t.mark} in ('present', 'half', 'off', 'holiday')`),
  ],
);

export const payslip = pgTable(
  'payslip',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    personId: uuid('person_id').notNull(),
    number: text('number').notNull(),
    kind: text('kind').notNull(),
    fromDay: date('from_day', { mode: 'string' }), // both null for a correction
    toDay: date('to_day', { mode: 'string' }),
    earned: money('earned').notNull(),
    rounding: money('rounding').notNull(),
    total: money('total').notNull(), // to the rupee, before the advance is taken back
    takenBack: money('taken_back').notNull(), // of the total; the rest is to pay
    basis: jsonb('basis').notNull(), // rates, stretches, marks and counts as used
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneReason: text('undone_reason').notNull().default(''),
    undoneBy: uuid('undone_by'),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('payslip_shop_id_id_key').on(t.shopId, t.id),
    unique('payslip_shop_number_key').on(t.shopId, t.number),
    uniqueIndex('payslip_shop_person_month_key')
      .on(t.shopId, t.personId, sql`date_trunc('month', ${t.fromDay}::timestamp)`)
      .where(sql`${t.kind} = 'monthly' and ${t.undoneAt} is null`),
    index('payslip_shop_person_idx').on(t.shopId, t.personId, t.fromDay),
    index('payslip_shop_branch_idx').on(t.shopId, t.branchId, t.fromDay),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    check('payslip_kind_check', sql`${t.kind} in ('monthly', 'daily', 'correction')`),
    check(
      'payslip_days_check',
      sql`(${t.fromDay} is null) = (${t.kind} = 'correction') and (${t.toDay} is null) = (${t.kind} = 'correction') and ${t.toDay} >= ${t.fromDay}`,
    ),
    check(
      'payslip_money_check',
      sql`${t.earned} >= 0 and ${t.earned} <> 'NaN'::numeric and ${t.rounding} <> 'NaN'::numeric and ${t.total} >= 0 and ${t.total} <> 'NaN'::numeric and ${t.takenBack} >= 0 and ${t.takenBack} <= ${t.total}`,
    ),
  ],
);

export const payslipLine = pgTable(
  'payslip_line',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    payslipId: uuid('payslip_id').notNull(),
    lineNo: integer('line_no').notNull(),
    kind: text('kind').notNull(),
    forPayslipId: uuid('for_payslip_id'), // the payslip a correction puts right
    reason: text('reason').notNull(),
    amount: money('amount').notNull(), // signed
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.payslipId, t.lineNo] }),
    index('payslip_line_shop_for_idx').on(t.shopId, t.forPayslipId).where(sql`${t.forPayslipId} is not null`),
    foreignKey({ columns: [t.shopId, t.payslipId], foreignColumns: [payslip.shopId, payslip.id] }),
    foreignKey({ columns: [t.shopId, t.forPayslipId], foreignColumns: [payslip.shopId, payslip.id] }),
    check('payslip_line_kind_check', sql`${t.kind} in ('extra', 'deduction', 'correction') and (${t.kind} = 'correction') = (${t.forPayslipId} is not null)`),
    check('payslip_line_amount_check', sql`${t.amount} <> 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

// A difference of a payslip that was ended: turned into an advance, or let go.
export const paySettled = pgTable(
  'pay_settled',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    personId: uuid('person_id').notNull(),
    payslipId: uuid('payslip_id').notNull(), // the one that differs
    kind: text('kind').notNull(),
    amount: money('amount').notNull(), // signed
    reason: text('reason').notNull(),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneReason: text('undone_reason').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('pay_settled_shop_id_id_key').on(t.shopId, t.id),
    index('pay_settled_shop_person_idx').on(t.shopId, t.personId),
    index('pay_settled_shop_payslip_idx').on(t.shopId, t.payslipId),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    foreignKey({ columns: [t.shopId, t.payslipId], foreignColumns: [payslip.shopId, payslip.id] }),
    check('pay_settled_kind_check', sql`${t.kind} in ('advance', 'let_go')`),
    check('pay_settled_amount_check', sql`${t.amount} <> 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

export const staffPayment = pgTable(
  'staff_payment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    personId: uuid('person_id').notNull(),
    number: text('number').notNull(),
    kind: text('kind').notNull(),
    paidOn: date('paid_on', { mode: 'string' }).notNull(),
    amount: money('amount').notNull(),
    toAdvance: money('to_advance').notNull().default('0'), // of pay: what was more than due
    note: text('note').notNull().default(''),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneReason: text('undone_reason').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('staff_payment_shop_id_id_key').on(t.shopId, t.id),
    unique('staff_payment_shop_number_key').on(t.shopId, t.number),
    index('staff_payment_shop_person_idx').on(t.shopId, t.personId, t.paidOn),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    check('staff_payment_kind_check', sql`${t.kind} in ('pay', 'advance', 'back')`),
    check('staff_payment_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
    check('staff_payment_to_advance_check', sql`${t.toAdvance} >= 0 and ${t.toAdvance} <= ${t.amount} and (${t.kind} = 'pay' or ${t.toAdvance} = 0)`),
  ],
);

export const staffPaymentPart = pgTable(
  'staff_payment_part',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    paymentId: uuid('payment_id').notNull(),
    way: text('way').notNull(),
    accountId: uuid('account_id'),
    amount: money('amount').notNull(),
  },
  (t) => [
    unique('staff_payment_part_key').on(t.shopId, t.paymentId, t.way, t.accountId).nullsNotDistinct(),
    foreignKey({ columns: [t.shopId, t.paymentId], foreignColumns: [staffPayment.shopId, staffPayment.id] }),
    foreignKey({ columns: [t.shopId, t.accountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    check('staff_payment_part_way_check', sql`${t.way} in ('cash', 'upi', 'card', 'transfer', 'cheque') and (${t.way} = 'cash') = (${t.accountId} is null)`),
    check('staff_payment_part_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

// A person's two figures, "still to pay" and "advance to get back", are the sums of these.
export const personEntry = pgTable(
  'person_entry',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    seq: seqId(),
    personId: uuid('person_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    kind: text('kind').notNull(),
    due: money('due').notNull(), // signed
    advance: money('advance').notNull(), // signed
    onDate: date('on_date', { mode: 'string' }).notNull(),
    payslipId: uuid('payslip_id'),
    paymentId: uuid('payment_id'),
    settledId: uuid('settled_id'),
    undoes: uuid('undoes'),
    note: text('note').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('person_entry_shop_id_id_key').on(t.shopId, t.id),
    index('person_entry_shop_person_idx').on(t.shopId, t.personId, t.seq),
    // An entry can be undone once.
    uniqueIndex('person_entry_shop_undoes_key').on(t.shopId, t.undoes).where(sql`${t.undoes} is not null`),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.payslipId], foreignColumns: [payslip.shopId, payslip.id] }),
    foreignKey({ columns: [t.shopId, t.paymentId], foreignColumns: [staffPayment.shopId, staffPayment.id] }),
    foreignKey({ columns: [t.shopId, t.settledId], foreignColumns: [paySettled.shopId, paySettled.id] }),
    foreignKey({ columns: [t.shopId, t.undoes], foreignColumns: [t.shopId, t.id] }),
    check(
      'person_entry_kind_check',
      sql`${t.kind} in ('opening', 'payslip', 'payslip_undone', 'pay', 'pay_undone', 'advance', 'advance_undone', 'back', 'back_undone', 'let_go', 'let_go_undone', 'overpaid', 'overpaid_undone')`,
    ),
    check('person_entry_amounts_check', sql`${t.due} <> 'NaN'::numeric and ${t.advance} <> 'NaN'::numeric and (${t.due} <> 0 or ${t.advance} <> 0)`),
  ],
);

// ─── The asset register ─────────────────────────────────────────────────────

export const assetCategory = pgTable(
  'asset_category',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    name: text('name').notNull(),
    sortOrder: integer('sort_order').notNull(),
  },
  (t) => [
    unique('asset_category_shop_id_id_key').on(t.shopId, t.id),
    uniqueIndex('asset_category_shop_name_key').on(t.shopId, sql`lower(${t.name})`),
  ],
);

// One thing the shop owns. Its state and who has it change only in assets.ts, with a step.
export const asset = pgTable(
  'asset',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    branchId: uuid('branch_id').notNull(),
    no: integer('no').notNull(),
    name: text('name').notNull(),
    categoryId: uuid('category_id'),
    place: text('place').notNull().default(''),
    make: text('make').notNull().default(''),
    serial: text('serial').notNull().default(''),
    condition: text('condition').$type<'new' | 'good' | 'worn' | 'poor'>(),
    state: text('state').notNull().default('shop').$type<'shop' | 'person' | 'repair' | 'broken' | 'lost' | 'gone'>(),
    personId: uuid('person_id'),
    awaySince: date('away_since', { mode: 'string' }),
    warrantyUntil: date('warranty_until', { mode: 'string' }),
    serviceMonths: integer('service_months'),
    nextService: date('next_service', { mode: 'string' }),
    note: text('note').notNull().default(''),
    price: money('price'), // only without a purchase, which otherwise holds it
    boughtOn: date('bought_on', { mode: 'string' }),
    purchaseId: uuid('purchase_id'),
    lineNo: integer('line_no'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('asset_shop_id_id_key').on(t.shopId, t.id),
    unique('asset_shop_no_key').on(t.shopId, t.no),
    index('asset_shop_branch_idx').on(t.shopId, t.branchId),
    index('asset_shop_person_idx').on(t.shopId, t.personId),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.categoryId], foreignColumns: [assetCategory.shopId, assetCategory.id] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    foreignKey({ columns: [t.shopId, t.purchaseId, t.lineNo], foreignColumns: [purchaseAsset.shopId, purchaseAsset.purchaseId, purchaseAsset.lineNo] }),
    index('asset_shop_purchase_idx').on(t.shopId, t.purchaseId).where(sql`${t.purchaseId} is not null`),
    check('asset_state_check', sql`${t.state} in ('shop', 'person', 'repair', 'broken', 'lost', 'gone')`),
    // One person per asset, so one open stretch with a person.
    check('asset_person_check', sql`(${t.state} = 'person') = (${t.personId} is not null)`),
    check('asset_condition_check', sql`${t.condition} in ('new', 'good', 'worn', 'poor')`),
    check('asset_service_months_check', sql`${t.serviceMonths} between 1 and 120`),
    check('asset_price_check', sql`${t.price} >= 0 and ${t.price} <> 'NaN'::numeric and (${t.price} is null or ${t.purchaseId} is null)`),
  ],
);

// A line of a purchase of assets: `howMany` alike at one price, with GST. Never removed.
export const purchaseAsset = pgTable(
  'purchase_asset',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    purchaseId: uuid('purchase_id').notNull(),
    lineNo: integer('line_no').notNull(),
    name: text('name').notNull(),
    howMany: integer('how_many').notNull(),
    price: money('price').notNull(), // of one
    gstRate: numeric('gst_rate', { precision: 4, scale: 2 }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.purchaseId, t.lineNo] }),
    foreignKey({ columns: [t.shopId, t.purchaseId], foreignColumns: [purchase.shopId, purchase.id] }),
    check('purchase_asset_how_many_check', sql`${t.howMany} between 1 and 50`),
    check('purchase_asset_money_check', sql`${t.price} >= 0 and ${t.price} <> 'NaN'::numeric and ${t.gstRate} between 0 and 40`),
  ],
);

// A repair, a service or a yearly contract of an asset. Its cost is an expense that names it.
export const assetJob = pgTable(
  'asset_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    assetId: uuid('asset_id').notNull(),
    kind: text('kind').notNull().$type<'repair' | 'service' | 'contract'>(),
    sentOn: date('sent_on', { mode: 'string' }).notNull(),
    backOn: date('back_on', { mode: 'string' }),
    doneBy: text('done_by').notNull().default(''),
    problem: text('problem').notNull().default(''),
    done: text('done').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('asset_job_shop_id_id_asset_key').on(t.shopId, t.id, t.assetId),
    index('asset_job_shop_asset_idx').on(t.shopId, t.assetId),
    // One repair at a time: it is closed when the asset leaves 'repair' (assets.ts).
    uniqueIndex('asset_job_shop_open_repair_key').on(t.shopId, t.assetId).where(sql`${t.kind} = 'repair' and ${t.backOn} is null`),
    foreignKey({ columns: [t.shopId, t.assetId], foreignColumns: [asset.shopId, asset.id] }),
    check('asset_job_kind_check', sql`${t.kind} in ('repair', 'service', 'contract')`),
    check('asset_job_days_check', sql`${t.backOn} >= ${t.sentOn}`),
  ],
);

// What an asset was sold for, and where the money went. Undone, never deleted.
export const assetSale = pgTable(
  'asset_sale',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    assetId: uuid('asset_id').notNull(),
    branchId: uuid('branch_id').notNull(), // whose drawer or books the money went into
    onDay: date('on_day', { mode: 'string' }).notNull(),
    amount: money('amount').notNull(),
    way: text('way').notNull(),
    accountId: uuid('account_id'),
    buyer: text('buyer').notNull().default(''),
    undoneAt: timestamp('undone_at', { withTimezone: true }),
    undoneReason: text('undone_reason').notNull().default(''),
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
    createdAt: now(),
  },
  (t) => [
    unique('asset_sale_shop_id_id_key').on(t.shopId, t.id),
    index('asset_sale_shop_branch_day_idx').on(t.shopId, t.branchId, t.onDay),
    uniqueIndex('asset_sale_shop_live_key').on(t.shopId, t.assetId).where(sql`${t.undoneAt} is null`),
    foreignKey({ columns: [t.shopId, t.assetId], foreignColumns: [asset.shopId, asset.id] }),
    foreignKey({ columns: [t.shopId, t.branchId], foreignColumns: [branch.shopId, branch.id] }),
    foreignKey({ columns: [t.shopId, t.accountId], foreignColumns: [moneyAccount.shopId, moneyAccount.id] }),
    check('asset_sale_way_check', sql`${t.way} in ('cash', 'upi', 'card', 'transfer', 'cheque') and (${t.way} = 'cash') = (${t.accountId} is null)`),
    check('asset_sale_amount_check', sql`${t.amount} > 0 and ${t.amount} <> 'NaN'::numeric`),
  ],
);

// The last asset number the shop has given. Taken last.
export const assetCounter = pgTable('asset_counter', {
  shopId: uuid('shop_id').primaryKey().references(() => shop.id),
  last: integer('last').notNull(),
});

// What happened to an asset, in order. Never changed or deleted.
export const assetStep = pgTable(
  'asset_step',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    assetId: uuid('asset_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull().$type<'state' | 'branch'>(), // 'branch': a move to another branch, which leaves the state
    onDay: date('on_day', { mode: 'string' }).notNull(),
    fromState: text('from_state').notNull().$type<'shop' | 'person' | 'repair' | 'broken' | 'lost' | 'gone'>(),
    toState: text('to_state').notNull().$type<'shop' | 'person' | 'repair' | 'broken' | 'lost' | 'gone'>(),
    personId: uuid('person_id'), // who it was given to
    personName: text('person_name').notNull().default(''),
    toBranchId: uuid('to_branch_id'),
    condition: text('condition').$type<'new' | 'good' | 'worn' | 'poor'>(),
    note: text('note').notNull().default(''),
    why: text('why').$type<'sold' | 'scrapped' | 'given' | 'stolen' | 'cancelled'>(), // of 'gone'
    actor: uuid('actor'),
    actorName: text('actor_name').notNull(),
  },
  (t) => [
    unique('asset_step_shop_asset_seq_key').on(t.shopId, t.assetId, t.seq),
    index('asset_step_shop_person_idx').on(t.shopId, t.personId),
    foreignKey({ columns: [t.shopId, t.assetId], foreignColumns: [asset.shopId, asset.id] }),
    foreignKey({ columns: [t.shopId, t.personId], foreignColumns: [person.shopId, person.id] }),
    foreignKey({ columns: [t.shopId, t.toBranchId], foreignColumns: [branch.shopId, branch.id] }),
    check('asset_step_kind_check', sql`${t.kind} in ('state', 'branch')`),
    check('asset_step_states_check', sql`${t.fromState} in ('shop', 'person', 'repair', 'broken', 'lost', 'gone') and ${t.toState} in ('shop', 'person', 'repair', 'broken', 'lost', 'gone')`),
    check('asset_step_person_check', sql`(${t.personId} is not null) = (${t.kind} = 'state' and ${t.toState} = 'person')`),
    check('asset_step_why_check', sql`(${t.why} is not null) = (${t.kind} = 'state' and ${t.toState} = 'gone')`),
    check('asset_step_why_word_check', sql`${t.why} in ('sold', 'scrapped', 'given', 'stolen', 'cancelled')`),
    check('asset_step_branch_check', sql`(${t.toBranchId} is not null) = (${t.kind} = 'branch')`),
    check('asset_step_condition_check', sql`${t.condition} in ('new', 'good', 'worn', 'poor')`),
  ],
);

export const assetFile = pgTable(
  'asset_file',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    assetId: uuid('asset_id').notNull(),
    no: integer('no').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    bytes: bytea('bytes').notNull(),
    size: integer('size').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.assetId, t.no] }),
    foreignKey({ columns: [t.shopId, t.assetId], foreignColumns: [asset.shopId, asset.id] }),
    check('asset_file_no_check', sql`${t.no} between 1 and 10`),
    check('asset_file_type_check', sql`${t.type} in ('image/png', 'image/jpeg', 'image/webp', 'application/pdf')`),
  ],
);

// ─── Vyom AI ────────────────────────────────────────────────────────────────
// A chat belongs to the login that began it, and goes with it. Nobody else is shown it.
export const aiChat = pgTable(
  'ai_chat',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    userId: uuid('user_id').notNull(),
    title: text('title').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('ai_chat_shop_id_id_key').on(t.shopId, t.id),
    index('ai_chat_user_idx').on(t.shopId, t.userId, t.updatedAt),
    foreignKey({ columns: [t.shopId, t.userId], foreignColumns: [appUser.shopId, appUser.id] }).onDelete('cascade'),
  ],
);

export const aiMessage = pgTable(
  'ai_message',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(), // their order
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    chatId: uuid('chat_id').notNull(),
    role: text('role').notNull().$type<'user' | 'assistant'>(),
    text: text('text').notNull(),
    createdAt: now(),
  },
  (t) => [
    index('ai_message_chat_idx').on(t.shopId, t.chatId, t.id),
    foreignKey({ columns: [t.shopId, t.chatId], foreignColumns: [aiChat.shopId, aiChat.id] }).onDelete('cascade'),
    check('ai_message_role_check', sql`${t.role} in ('user', 'assistant')`),
  ],
);

// Questions asked on a day. Its own table, so that deleting chats gives none back.
export const aiUsage = pgTable(
  'ai_usage',
  {
    shopId: uuid('shop_id').notNull().references(() => shop.id),
    userId: uuid('user_id').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    count: integer('count').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.userId, t.day] }),
    foreignKey({ columns: [t.shopId, t.userId], foreignColumns: [appUser.shopId, appUser.id] }).onDelete('cascade'),
  ],
);
