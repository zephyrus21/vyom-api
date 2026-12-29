import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { ROW_LOCK } from '../src/auth/credentials.ts';
import { asAuth, authDb, closeDb, withPlatform, withShop } from '../src/db/client.ts';
import { activityLog, appUser, authUser, branch, shop, userBranch } from '../src/db/schema.ts';
import { asSuperuser, rawAppQuery, rejectionText, resetDb, seedShop, seedStaff } from './helpers.ts';

afterAll(closeDb);

let a: Awaited<ReturnType<typeof seedShop>>;
let b: Awaited<ReturnType<typeof seedShop>>;

beforeEach(async () => {
  await resetDb();
  a = await seedShop('shop-a');
  b = await seedShop('shop-b');
});

describe('shop isolation in the database', () => {
  it("returns only the current shop's rows with no filter", async () => {
    const rows = await withShop(a.shopId, (tx) => tx.select().from(branch));
    expect(rows.map((r) => r.shopId)).toEqual([a.shopId]);
  });

  it('returns nothing when no shop is set', async () => {
    expect(await rawAppQuery('select * from branch')).toHaveLength(0);
  });

  it('does not leak the shop to the next transaction on the same connection', async () => {
    const inside = await withShop(a.shopId, async (tx) => {
      const rows = await tx.select().from(branch);
      const pid = await tx.execute(sql`select pg_backend_pid() as pid`);
      return { visible: rows.length, pid: pid.rows[0].pid };
    });
    expect(inside.visible).toBe(1);

    const [after] = await rawAppQuery(
      'select pg_backend_pid() as pid, (select count(*)::int from branch) as visible',
    );
    expect(after.pid).toBe(inside.pid);
    expect(after.visible).toBe(0);
  });

  it('cannot insert a row for another shop', async () => {
    const error = await rejectionText(
      withShop(a.shopId, (tx) =>
        tx.insert(branch).values({ shopId: b.shopId, name: 'Stolen', code: 'ST' }),
      ),
    );
    expect(error).toMatch(/row-level security/);
  });

  it("cannot point user_branch at another shop's branch", async () => {
    const error = await rejectionText(
      withShop(a.shopId, (tx) =>
        tx.insert(userBranch).values({ shopId: a.shopId, userId: a.ownerId, branchId: b.branchId }),
      ),
    );
    expect(error).toMatch(/foreign key/);
  });

  it('cannot read auth tables as the shop role', async () => {
    const error = await rejectionText(withShop(a.shopId, (tx) => tx.select().from(authUser)));
    expect(error).toMatch(/permission denied/);
  });

  it('can write auth tables inside asAuth and loses access after it', async () => {
    await withShop(a.shopId, async (tx) => {
      await asAuth(tx, () =>
        tx.insert(authUser).values({ name: 'Inside', email: 'inside@example.test' }),
      );
      const error = await rejectionText(
        tx.transaction((inner) => inner.select().from(authUser)),
      );
      expect(error).toMatch(/permission denied/);
    });

    const rows = await authDb.select().from(authUser).where(eq(authUser.email, 'inside@example.test'));
    expect(rows).toHaveLength(1);
  });

  it('rolls back asAuth writes when the transaction throws', async () => {
    await expect(
      withShop(a.shopId, async (tx) => {
        await asAuth(tx, () =>
          tx.insert(authUser).values({ name: 'Ghost', email: 'ghost@example.test' }),
        );
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const rows = await authDb.select().from(authUser).where(eq(authUser.email, 'ghost@example.test'));
    expect(rows).toHaveLength(0);
  });

  it('restores the shop role when a caught error leaves asAuth inside the same transaction', async () => {
    await withShop(a.shopId, async (tx) => {
      const thrown = await asAuth(tx, async () => {
        await tx.insert(authUser).values({ name: 'Caught', email: 'caught@example.test' });
        throw new Error('plain failure');
      }).then(() => null, (error: Error) => error);
      expect(thrown?.message).toBe('plain failure');

      const [{ who }] = (await tx.execute(sql`select current_user as who`)).rows as { who: string }[];
      expect(who).toBe('vyom_app');

      const rows = await tx.select().from(branch);
      expect(rows.map((r) => r.shopId)).toEqual([a.shopId]);

      const error = await rejectionText(tx.transaction((inner) => inner.select().from(authUser)));
      expect(error).toMatch(/permission denied/);
    });

    const rows = await authDb.select().from(authUser).where(eq(authUser.email, 'caught@example.test'));
    expect(rows).toHaveLength(0);
  });

  it('cannot change shop.status or shop.slug as the shop role', async () => {
    const status = await rejectionText(
      withShop(a.shopId, (tx) => tx.update(shop).set({ status: 'suspended' }).where(eq(shop.id, a.shopId))),
    );
    expect(status).toMatch(/permission denied/);

    const slug = await rejectionText(
      withShop(a.shopId, (tx) => tx.update(shop).set({ slug: 'renamed' }).where(eq(shop.id, a.shopId))),
    );
    expect(slug).toMatch(/permission denied/);
  });

  it('cannot update or delete activity_log as the shop role', async () => {
    await withShop(a.shopId, (tx) =>
      tx.insert(activityLog).values({ shopId: a.shopId, actor: a.ownerId, type: 'test' }),
    );

    const update = await rejectionText(
      withShop(a.shopId, (tx) => tx.update(activityLog).set({ type: 'changed' })),
    );
    expect(update).toMatch(/permission denied/);

    const remove = await rejectionText(withShop(a.shopId, (tx) => tx.delete(activityLog)));
    expect(remove).toMatch(/permission denied/);
  });

  const forbiddenColumns: [string, () => Record<string, unknown>][] = [
    ['role', () => ({ role: 'Staff' })],
    ['user_id', () => ({ userId: 'hijacked' })],
    ['shop_id', () => ({ shopId: b.shopId })],
    ['auth_user_id', () => ({ authUserId: randomUUID() })],
  ];
  for (const [column, change] of forbiddenColumns) {
    it(`cannot change ${column} on app_user as the shop role`, async () => {
      const error = await rejectionText(
        withShop(a.shopId, (tx) => tx.update(appUser).set(change()).where(eq(appUser.id, a.ownerId))),
      );
      expect(error).toMatch(/permission denied/);
    });
  }

  it('can change the columns staff routes write on app_user as the shop role', async () => {
    const [row] = await withShop(a.shopId, (tx) =>
      tx
        .update(appUser)
        .set({ name: 'Renamed', perms: ['bill.create'], mustChangePassword: true, archivedAt: new Date(), archivedBy: a.ownerId })
        .where(eq(appUser.id, a.ownerId))
        .returning(),
    );
    expect(row).toMatchObject({ name: 'Renamed', perms: ['bill.create'], mustChangePassword: true, archivedBy: a.ownerId });
    expect(row.archivedAt).toBeInstanceOf(Date);
  });

  it("can write a user's dashboard cards, only in its own shop", async () => {
    const cards = { hidden: ['bills'], order: ['sales', 'bills'] };
    const set = (ownerId: string) =>
      withShop(a.shopId, (tx) => tx.update(appUser).set({ dashboard: cards }).where(eq(appUser.id, ownerId)).returning());
    expect((await set(a.ownerId)).map((r) => r.dashboard)).toEqual([cards]);
    expect(await set(b.ownerId)).toEqual([]);
  });

  it('still lets the shop role lock an app_user row for update', async () => {
    const [row] = await withShop(a.shopId, (tx) =>
      tx.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, a.ownerId)).for(ROW_LOCK),
    );
    expect(row.id).toBe(a.ownerId);
  });

  it('keeps the log and clears actor when a user is deleted', async () => {
    await withShop(a.shopId, async (tx) => {
      await tx.insert(activityLog).values({ shopId: a.shopId, actor: a.ownerId, type: 'shop.created' });
      await tx.delete(appUser).where(eq(appUser.id, a.ownerId));
    });

    const logs = await withShop(a.shopId, (tx) => tx.select().from(activityLog));
    expect(logs).toHaveLength(1);
    expect(logs[0].actor).toBeNull();
  });

  it('allows one Owner per shop and the same user_id in two shops', async () => {
    // Both seeded shops already have an Owner with user_id 'owner'.
    const owners = await withPlatform((tx) =>
      tx.select({ shopId: appUser.shopId }).from(appUser).where(eq(appUser.userId, 'owner')),
    );
    expect(owners.map((o) => o.shopId).sort()).toEqual([a.shopId, b.shopId].sort());

    const error = await rejectionText(
      withShop(a.shopId, async (tx) => {
        const authUserId = await asAuth(tx, async () => {
          const [row] = await tx
            .insert(authUser)
            .values({ name: 'Second', email: 'second@example.test' })
            .returning({ id: authUser.id });
          return row.id;
        });
        await tx.insert(appUser).values({
          shopId: a.shopId,
          authUserId,
          userId: 'second',
          name: 'Second owner',
          role: 'Owner',
        });
      }),
    );
    expect(error).toMatch(/one_owner_per_shop/);
  });
});

// Counts and names of shop B's rows, read past row-level security, so a change by shop A shows up.
async function victimState(shopId: string) {
  const [row] = await asSuperuser(
    `select
       (select count(*)::int from shop where id = $1) as shops,
       (select count(*)::int from branch where shop_id = $1) as branches,
       (select count(*)::int from app_user where shop_id = $1) as users,
       (select count(*)::int from user_branch where shop_id = $1) as assignments,
       (select count(*)::int from activity_log where shop_id = $1) as logs,
       (select string_agg(name, ',' order by name) from shop where id = $1) as shop_names,
       (select string_agg(name, ',' order by name) from branch where shop_id = $1) as branch_names,
       (select string_agg(name, ',' order by name) from app_user where shop_id = $1) as user_names`,
    [shopId],
  );
  return row;
}

describe('each table with row-level security', () => {
  beforeEach(async () => {
    // user_branch and activity_log need a row in each shop before the checks mean anything.
    await seedStaff(a.shopId, { userId: 'a-staff', branchIds: [a.branchId] });
    await seedStaff(b.shopId, { userId: 'b-staff', branchIds: [b.branchId] });
    await withShop(a.shopId, (tx) => tx.insert(activityLog).values({ shopId: a.shopId, actor: a.ownerId, type: 'test' }));
    await withShop(b.shopId, (tx) => tx.insert(activityLog).values({ shopId: b.shopId, actor: b.ownerId, type: 'test' }));
  });

  it('shows shop A only its own rows in each table', async () => {
    const seen = await withShop(a.shopId, async (tx) => ({
      shop: (await tx.select().from(shop)).map((r) => r.id),
      branch: (await tx.select().from(branch)).map((r) => r.shopId),
      app_user: (await tx.select().from(appUser)).map((r) => r.shopId),
      user_branch: (await tx.select().from(userBranch)).map((r) => r.shopId),
      activity_log: (await tx.select().from(activityLog)).map((r) => r.shopId),
    }));
    for (const [table, shopIds] of Object.entries(seen)) {
      expect(shopIds.length, table).toBeGreaterThan(0);
      expect(shopIds.filter((id) => id !== a.shopId), table).toEqual([]);
    }
  });

  it('shows nothing in any of them when no shop is set', async () => {
    for (const table of ['shop', 'branch', 'app_user', 'user_branch', 'activity_log']) {
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it("updating shop B's rows affects nothing, where the role may update at all", async () => {
    const before = await victimState(b.shopId);

    const shopRows = await withShop(a.shopId, (tx) =>
      tx.update(shop).set({ name: 'Hijacked' }).where(eq(shop.id, b.shopId)).returning(),
    );
    const branchRows = await withShop(a.shopId, (tx) =>
      tx.update(branch).set({ name: 'Hijacked' }).where(eq(branch.id, b.branchId)).returning(),
    );
    const userRows = await withShop(a.shopId, (tx) =>
      tx.update(appUser).set({ name: 'Hijacked' }).where(eq(appUser.shopId, b.shopId)).returning(),
    );
    expect({ shopRows, branchRows, userRows }).toEqual({ shopRows: [], branchRows: [], userRows: [] });

    // The shop role has no UPDATE on these, so the statement is refused before any row is looked at.
    const assignments = await rejectionText(
      withShop(a.shopId, (tx) => tx.update(userBranch).set({ branchId: a.branchId }).where(eq(userBranch.shopId, b.shopId))),
    );
    expect(assignments).toMatch(/permission denied/);
    const logs = await rejectionText(
      withShop(a.shopId, (tx) => tx.update(activityLog).set({ type: 'changed' }).where(eq(activityLog.shopId, b.shopId))),
    );
    expect(logs).toMatch(/permission denied/);

    expect(await victimState(b.shopId)).toEqual(before);
  });

  it("deleting shop B's rows affects nothing, where the role may delete at all", async () => {
    const before = await victimState(b.shopId);

    const userRows = await withShop(a.shopId, (tx) => tx.delete(appUser).where(eq(appUser.shopId, b.shopId)).returning());
    const assignmentRows = await withShop(a.shopId, (tx) =>
      tx.delete(userBranch).where(eq(userBranch.shopId, b.shopId)).returning(),
    );
    expect({ userRows, assignmentRows }).toEqual({ userRows: [], assignmentRows: [] });

    // The shop role has no DELETE on these, so the statement is refused before any row is looked at.
    for (const [table, remove] of [
      ['shop', () => withShop(a.shopId, (tx) => tx.delete(shop).where(eq(shop.id, b.shopId)))],
      ['branch', () => withShop(a.shopId, (tx) => tx.delete(branch).where(eq(branch.shopId, b.shopId)))],
      ['activity_log', () => withShop(a.shopId, (tx) => tx.delete(activityLog).where(eq(activityLog.shopId, b.shopId)))],
    ] as const) {
      expect(await rejectionText(remove()), table).toMatch(/permission denied/);
    }

    expect(await victimState(b.shopId)).toEqual(before);
  });
});

// Starter lists, products, stock and the rest, written as raw SQL so the rules are checked without the ORM.
const NEW_SHOP_TABLES = [
  'shop_settings', 'category', 'unit', 'stock_reason', 'product', 'variant', 'product_photo',
  'stock', 'stock_batch', 'stock_movement', 'request_key',
];

// Writes one product, a variant, a photo, a batch and a movement as the shop itself. Returns the ids.
async function seedProducts(shopId: string, branchId: string, name = 'Tea', categoryName = 'Snacks') {
  return withShop(shopId, async (tx) => {
    const one = async (text: ReturnType<typeof sql>) => (await tx.execute(text)).rows[0] as Record<string, string>;
    const product = await one(sql`
      insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry)
      values (${shopId}, ${name}, (select id from unit where shop_id = ${shopId} and name = 'pcs'), 5, false)
      returning id`);
    const variant = await one(sql`
      insert into variant (shop_id, product_id, price, sort_order) values (${shopId}, ${product.id}, 10, 1) returning id`);
    await tx.execute(sql`
      insert into product_photo (shop_id, product_id, bytes, type, version)
      values (${shopId}, ${product.id}, ${Buffer.from('png')}, 'image/png', 1)`);
    await tx.execute(sql`insert into stock (shop_id, branch_id, variant_id) values (${shopId}, ${branchId}, ${variant.id})`);
    const delivery = await one(sql`
      insert into delivery (shop_id, branch_id, variant_id, kind, size, unit_name, came_on)
      values (${shopId}, ${branchId}, ${variant.id}, 'opening', 2, 'pcs', '2026-12-24') returning id`);
    await tx.execute(sql`
      insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty)
      values (${shopId}, ${branchId}, ${variant.id}, ${delivery.id}, 2, 0)`);
    const movement = await one(sql`
      insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name)
      values (${shopId}, ${branchId}, ${variant.id}, 'opening', 2, 'Owner') returning id`);
    await tx.execute(sql`insert into category (shop_id, name, sort_order) values (${shopId}, ${categoryName}, 1)`);
    await tx.execute(sql`insert into request_key (shop_id, key, scope, response) values (${shopId}, gen_random_uuid(), 'stock.in', '{}')`);
    return { productId: product.id, variantId: variant.id, movementId: movement.id, deliveryId: delivery.id };
  });
}

describe('starter lists, products and stock with row-level security', () => {
  let aProduct: Awaited<ReturnType<typeof seedProducts>>;
  let bProduct: Awaited<ReturnType<typeof seedProducts>>;

  beforeEach(async () => {
    aProduct = await seedProducts(a.shopId, a.branchId);
    bProduct = await seedProducts(b.shopId, b.branchId);
  });

  it("shows each new table only the current shop's rows, and none with no shop set", async () => {
    for (const table of NEW_SHOP_TABLES) {
      const shopIds = await withShop(a.shopId, async (tx) =>
        (await tx.execute(sql.raw(`select shop_id from ${table}`))).rows.map((r) => r.shop_id),
      );
      expect(shopIds.length, table).toBeGreaterThan(0);
      expect(shopIds.filter((id) => id !== a.shopId), table).toEqual([]);
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it("refuses a variant, batch or movement that points at another shop's row", async () => {
    const variant = await rejectionText(
      withShop(a.shopId, (tx) =>
        tx.execute(sql`insert into variant (shop_id, product_id, price, sort_order) values (${a.shopId}, ${bProduct.productId}, 1, 1)`),
      ),
    );
    expect(variant).toMatch(/foreign key/);

    const batch = await rejectionText(
      withShop(a.shopId, (tx) =>
        tx.execute(sql`
          insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty, loose_qty)
          values (${a.shopId}, ${a.branchId}, ${bProduct.variantId}, ${aProduct.deliveryId}, '2027-01-01', 1, 0)`),
      ),
    );
    expect(batch).toMatch(/foreign key/);

    const movement = await rejectionText(
      withShop(a.shopId, (tx) =>
        tx.execute(sql`
          insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name)
          values (${a.shopId}, ${b.branchId}, ${aProduct.variantId}, 'opening', 1, 'Owner')`),
      ),
    );
    expect(movement).toMatch(/foreign key/);

    const otherShopRow = await rejectionText(
      withShop(a.shopId, (tx) =>
        tx.execute(sql`insert into category (shop_id, name, sort_order) values (${b.shopId}, 'Stolen', 1)`),
      ),
    );
    expect(otherShopRow).toMatch(/row-level security/);
  });

  it('keeps a movement and clears only its actor when that person is deleted', async () => {
    await withShop(a.shopId, (tx) =>
      tx.execute(sql`
        insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor, actor_name)
        values (${a.shopId}, ${a.branchId}, ${aProduct.variantId}, 'in', 1, ${a.ownerId}, 'Owner')`),
    );
    await withShop(a.shopId, (tx) => tx.execute(sql`delete from app_user where id = ${a.ownerId}`));

    const rows = await asSuperuser('select actor, actor_name from stock_movement where shop_id = $1 order by created_at', [a.shopId]);
    // Both movements remain, with the name copied at the time and no actor.
    expect(rows).toEqual([
      { actor: null, actor_name: 'Owner' },
      { actor: null, actor_name: 'Owner' },
    ]);
  });

  it('refuses to update or delete a movement as vyom_app', async () => {
    const update = await rejectionText(
      withShop(a.shopId, (tx) => tx.execute(sql`update stock_movement set notes = 'changed'`)),
    );
    expect(update).toMatch(/permission denied/);

    const remove = await rejectionText(withShop(a.shopId, (tx) => tx.execute(sql`delete from stock_movement`)));
    expect(remove).toMatch(/permission denied/);
  });

  it('keeps what a use is put back to, and who took it, within the shop', async () => {
    const person = async (of: typeof a) => (await asSuperuser("insert into person (shop_id, branch_id, name) values ($1, $2, 'Ravi') returning id", [of.shopId, of.branchId]))[0]!.id as string;
    const [mine, theirs] = [await person(a), await person(b)];
    const move = (type: string, over: { gives?: string | null; person?: string | null } = {}) =>
      withShop(a.shopId, (tx) =>
        tx.execute(sql`
          insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name, gives_back, person_id)
          values (${a.shopId}, ${a.branchId}, ${aProduct.variantId}, ${type}, 1, 'Owner', ${over.gives ?? null}, ${over.person ?? null}) returning id`),
      );
    const use = (await move('used', { person: mine })).rows[0]!.id as string;
    await move('used_back', { gives: use });
    expect(await rejectionText(move('used_back', { gives: bProduct.movementId }))).toMatch(/foreign key/);
    expect(await rejectionText(move('used', { person: theirs }))).toMatch(/foreign key/);
    expect(await rejectionText(move('used_back'))).toMatch(/check constraint/);
    expect(await rejectionText(move('used', { gives: use }))).toMatch(/check constraint/);
    expect(await rejectionText(move('out', { person: mine }))).toMatch(/check constraint/);
    expect(await rejectionText(withShop(a.shopId, (tx) => tx.execute(sql`update stock_movement set by_count = true`)))).toMatch(/permission denied/);
  });

  it('refuses an own-use product that is not counted, and a reason that is both a loss and a use', async () => {
    for (const text of [sql`update product set own_use = true, counts_stock = false`, sql`update stock_reason set is_loss = true, is_use = true`]) {
      expect(await rejectionText(withShop(a.shopId, (tx) => tx.execute(text)))).toMatch(/check constraint/);
    }
  });

  // Each case is built when it runs: the product ids exist only after beforeEach.
  const badRows: [string, () => ReturnType<typeof sql>][] = [
    ['a product with no unit unless it is archived', () => sql`insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values (${a.shopId}, 'No unit', null, 5, false)`],
    ['a stock batch with a negative quantity', () => sql`insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty) values (${a.shopId}, ${a.branchId}, ${aProduct.variantId}, ${aProduct.deliveryId}, -1, 0)`],
    ['a stock-in movement of zero', () => sql`insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name) values (${a.shopId}, ${a.branchId}, ${aProduct.variantId}, 'in', 0, 'Owner')`],
    ['a movement type the design does not list', () => sql`insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name) values (${a.shopId}, ${a.branchId}, ${aProduct.variantId}, 'transfer', 1, 'Owner')`],
    ['a GST rate above 40', () => sql`insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values (${a.shopId}, 'Too taxed', (select id from unit where shop_id = ${a.shopId} and name = 'pcs'), 41, false)`],
    ['a photo that is not PNG, JPEG or WebP', () => sql`insert into product_photo (shop_id, product_id, bytes, type, version) values (${a.shopId}, ${aProduct.productId}, ${Buffer.from('gif')}, 'image/gif', 1)`],
    ['a stock batch with a NaN quantity', () => sql`insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty, loose_qty) values (${a.shopId}, ${a.branchId}, ${aProduct.variantId}, ${aProduct.deliveryId}, 'NaN', 0)`],
    ['a variant with a NaN price', () => sql`insert into variant (shop_id, product_id, price, sort_order) values (${a.shopId}, ${aProduct.productId}, 'NaN', 2)`],
  ];
  it.each(badRows)('refuses %s', async (_, build) => {
    const error = await rejectionText(withShop(a.shopId, (tx) => tx.execute(build())));
    expect(error).toMatch(/check constraint/);
  });

  it('refuses to archive a product without clearing its category, unit, pack and piece unit', async () => {
    const error = await rejectionText(
      withShop(a.shopId, (tx) => tx.execute(sql`update product set archived_at = now() where id = ${aProduct.productId}`)),
    );
    expect(error).toMatch(/product_archive_check/);
  });

  it("refuses another shop's branch, variant, category, unit, piece unit or product on the new tables", async () => {
    const [{ id: bUnit }] = await asSuperuser("select id from unit where shop_id = $1 and name = 'pcs'", [b.shopId]);
    const [{ id: bCategory }] = await asSuperuser('select id from category where shop_id = $1 limit 1', [b.shopId]);
    const cases: [string, ReturnType<typeof sql>][] = [
      ["a stock row with another shop's variant", sql`insert into stock (shop_id, branch_id, variant_id) values (${a.shopId}, ${a.branchId}, ${bProduct.variantId})`],
      ["a stock row with another shop's branch", sql`insert into stock (shop_id, branch_id, variant_id) values (${a.shopId}, ${b.branchId}, ${aProduct.variantId})`],
      ["a batch with another shop's branch", sql`insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, expiry_date, qty, loose_qty) values (${a.shopId}, ${b.branchId}, ${aProduct.variantId}, ${aProduct.deliveryId}, '2027-01-01', 1, 0)`],
      ["a product with another shop's category", sql`insert into product (shop_id, name, category_id, unit_id, gst_rate, tracks_expiry) values (${a.shopId}, 'Other category', ${bCategory}, (select id from unit where shop_id = ${a.shopId} and name = 'pcs'), 5, false)`],
      ["a product with another shop's unit", sql`insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values (${a.shopId}, 'Other unit', ${bUnit}, 5, false)`],
      ["a product with another shop's piece unit", sql`insert into product (shop_id, name, unit_id, pack_size, piece_unit_id, gst_rate, tracks_expiry) values (${a.shopId}, 'Other piece', (select id from unit where shop_id = ${a.shopId} and name = 'box'), 10, ${bUnit}, 5, false)`],
      ["a photo of another shop's product", sql`insert into product_photo (shop_id, product_id, bytes, type, version) values (${a.shopId}, ${bProduct.productId}, ${Buffer.from('png')}, 'image/png', 1)`],
    ];
    for (const [what, text] of cases) {
      expect(await rejectionText(withShop(a.shopId, (tx) => tx.execute(text))), what).toMatch(/foreign key/);
    }
  });

  it('refuses a second live product with the same name, ignoring case and outer spaces, until the first is archived', async () => {
    const duplicate = sql`insert into product (shop_id, name, unit_id, gst_rate, tracks_expiry) values (${a.shopId}, '  tea ', (select id from unit where shop_id = ${a.shopId} and name = 'pcs'), 5, false)`;
    expect(await rejectionText(withShop(a.shopId, (tx) => tx.execute(duplicate)))).toMatch(/product_shop_name_key/);

    await withShop(a.shopId, (tx) =>
      tx.execute(sql`update product set archived_at = now(), unit_id = null where id = ${aProduct.productId}`),
    );
    await withShop(a.shopId, (tx) => tx.execute(duplicate));
  });
});

// ─── Customers and bills ────────────────────────────────────────────────────
const BILLING_TABLES = ['customer', 'bill', 'bill_line', 'bill_payment', 'customer_entry', 'bill_counter'] as const;

const billSql = (shopId: string, branchId: string, number: string, customerId: string | null = null) => sql`
  insert into bill (shop_id, branch_id, number, invoice_type, bill_date, customer_id, seller, prices_include_gst,
    subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name)
  values (${shopId}, ${branchId}, ${number}, 'normal', '2026-12-24', ${customerId}, '{}', true, 10, 0, 10, 0, 0, 0, 0, 10, 0, 'Owner')
  returning id`;

const lineSql = (shopId: string, branchId: string, billId: string, variantId: string, unitId: string, lineNo = 1) => sql`
  insert into bill_line (shop_id, branch_id, bill_id, bill_at, line_no, variant_id, name, unit_name, in_pieces, qty, price,
    gst_rate, amount, line_discount, bill_discount, taxable, cgst, sgst, igst, total, counted, unit_id)
  values (${shopId}, ${branchId}, ${billId}, now(), ${lineNo}, ${variantId}, 'Tea', 'pcs', false, 1, 10,
    0, 10, 0, 0, 10, 0, 0, 0, 10, true, ${unitId})`;

const entrySql = (shopId: string, branchId: string, customerId: string, type: string, amount: string, more: { reverses?: string; receiptNo?: string; billId?: string } = {}) => sql`
  insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name, reverses, receipt_no, bill_id)
  values (${shopId}, ${customerId}, ${branchId}, ${type}, ${amount}, '2026-12-24', 'Owner', ${more.reverses ?? null}, ${more.receiptNo ?? null}, ${more.billId ?? null})
  returning id`;

async function seedBilling(shopId: string, branchId: string) {
  const product = await seedProducts(shopId, branchId, 'Soap', 'Cleaning');
  return withShop(shopId, async (tx) => {
    const one = async (text: ReturnType<typeof sql>) => (await tx.execute(text)).rows[0] as Record<string, string>;
    const [{ id: unitId }] = (await tx.execute(sql`select id from unit where shop_id = ${shopId} and name = 'pcs'`)).rows as { id: string }[];
    const customer = await one(sql`insert into customer (shop_id, phone, name) values (${shopId}, '9876543210', 'Asha') returning id`);
    const bill = await one(billSql(shopId, branchId, 'MN/N2627/0001', customer.id));
    await tx.execute(lineSql(shopId, branchId, bill.id, product.variantId, unitId));
    await tx.execute(sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${shopId}, ${bill.id}, 'udhaar', 10)`);
    const entry = await one(entrySql(shopId, branchId, customer.id, 'bill', '10', { billId: bill.id }));
    await tx.execute(sql`insert into bill_counter (shop_id, branch_id, series, year, next_no) values (${shopId}, ${branchId}, 'normal', 2026, 2)`);
    return { customerId: customer.id, billId: bill.id, entryId: entry.id, variantId: product.variantId, productId: product.productId, unitId };
  });
}

describe('customers and bills with row-level security', () => {
  let mine: Awaited<ReturnType<typeof seedBilling>>;
  let theirs: Awaited<ReturnType<typeof seedBilling>>;

  beforeEach(async () => {
    mine = await seedBilling(a.shopId, a.branchId);
    theirs = await seedBilling(b.shopId, b.branchId);
  });

  const run = (text: ReturnType<typeof sql>) => withShop(a.shopId, async (tx) => (await tx.execute(text)).rows);
  const refused = (text: ReturnType<typeof sql>) => rejectionText(run(text));
  const theirRows = async () => {
    const rows: Record<string, unknown[]> = {};
    for (const table of BILLING_TABLES) rows[table] = await asSuperuser(`select * from ${table} where shop_id = $1`, [b.shopId]);
    return rows;
  };

  it('shows only the current shop in all six tables, and nothing with no shop set', async () => {
    for (const table of BILLING_TABLES) {
      const shopIds = (await run(sql.raw(`select shop_id from ${table}`))).map((r) => r.shop_id);
      expect(shopIds, table).toEqual([a.shopId]);
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it("changes and deletes nothing of another shop's rows", async () => {
    const before = await theirRows();

    expect(await run(sql`update customer set name = 'Hijacked' where shop_id = ${b.shopId} returning id`)).toEqual([]);
    expect(await run(sql`update bill set cancelled_reason = 'Hijacked' where shop_id = ${b.shopId} returning id`)).toEqual([]);
    expect(await run(sql`update bill_counter set next_no = 99 where shop_id = ${b.shopId} returning shop_id`)).toEqual([]);
    for (const table of BILLING_TABLES) {
      expect(await refused(sql.raw(`delete from ${table}`)), table).toMatch(/permission denied/);
    }

    expect(await theirRows()).toEqual(before);
  });

  it("inserts nothing as another shop, or pointing at another shop's rows", async () => {
    const asThem: [string, ReturnType<typeof sql>][] = [
      ['customer', sql`insert into customer (shop_id, phone) values (${b.shopId}, '9000000000')`],
      ['bill', billSql(b.shopId, b.branchId, 'X/1')],
      ['bill_line', lineSql(b.shopId, b.branchId, theirs.billId, theirs.variantId, theirs.unitId, 2)],
      ['bill_payment', sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${b.shopId}, ${theirs.billId}, 'cash', 1)`],
      ['customer_entry', entrySql(b.shopId, b.branchId, theirs.customerId, 'payment', '-1')],
      ['bill_counter', sql`insert into bill_counter (shop_id, branch_id, series, year, next_no) values (${b.shopId}, ${b.branchId}, 'gst', 2026, 1)`],
    ];
    for (const [table, text] of asThem) expect(await refused(text), table).toMatch(/row-level security/);

    const atThem: [string, ReturnType<typeof sql>][] = [
      ['a bill in their branch', billSql(a.shopId, b.branchId, 'X/2')],
      ['a bill for their customer', billSql(a.shopId, a.branchId, 'X/3', theirs.customerId)],
      ['a line on their bill', lineSql(a.shopId, b.branchId, theirs.billId, mine.variantId, mine.unitId, 2)],
      ['a line of their variant', lineSql(a.shopId, a.branchId, mine.billId, theirs.variantId, mine.unitId, 2)],
      ['a payment on their bill', sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${a.shopId}, ${theirs.billId}, 'cash', 1)`],
      ['an entry of their customer', entrySql(a.shopId, a.branchId, theirs.customerId, 'payment', '-1')],
      ['an entry in their branch', entrySql(a.shopId, b.branchId, mine.customerId, 'payment', '-1')],
      ['an entry for their bill', entrySql(a.shopId, a.branchId, mine.customerId, 'bill', '1', { billId: theirs.billId })],
      ['a reversal of their entry', entrySql(a.shopId, a.branchId, mine.customerId, 'reversal', '-1', { reverses: theirs.entryId })],
      ['a counter of their branch', sql`insert into bill_counter (shop_id, branch_id, series, year, next_no) values (${a.shopId}, ${b.branchId}, 'gst', 2026, 1)`],
    ];
    for (const [what, text] of atThem) expect(await refused(text), what).toMatch(/foreign key/);
  });

  it('refuses a line whose branch is not the branch of its bill', async () => {
    const [{ id: second }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [a.shopId]);
    expect(await refused(lineSql(a.shopId, second as string, mine.billId, mine.variantId, mine.unitId, 2))).toMatch(/foreign key/);
  });

  it("refuses a reversal of another customer's entry", async () => {
    const [other] = await run(sql`insert into customer (shop_id, phone) values (${a.shopId}, '9000000000') returning id`);
    expect(await refused(entrySql(a.shopId, a.branchId, other.id as string, 'reversal', '-10', { reverses: mine.entryId }))).toMatch(/foreign key/);
    await run(entrySql(a.shopId, a.branchId, mine.customerId, 'reversal', '-10', { reverses: mine.entryId }));
  });

  it('keeps lines, payments and entries unchangeable, and changes only the cancellation of a bill', async () => {
    for (const table of ['bill_line', 'bill_payment', 'customer_entry']) {
      expect(await refused(sql.raw(`update ${table} set shop_id = shop_id`)), table).toMatch(/permission denied/);
    }
    for (const change of ['total = 1', "number = 'X'", 'customer_id = null', "actor_name = 'x'", 'short = 1']) {
      expect(await refused(sql.raw(`update bill set ${change}`)), change).toMatch(/permission denied/);
    }
    const [row] = await run(sql`
      update bill set cancelled_at = now(), cancelled_by = ${a.ownerId}, cancelled_by_name = 'Owner', cancelled_reason = 'Mistake',
        returned_method = 'cash', returned_amount = 10
      where id = ${mine.billId} returning id`);
    expect(row.id).toBe(mine.billId);
  });

  it('keeps the bill and the entry when a staff member is deleted, and clears who it was', async () => {
    const staff = await seedStaff(a.shopId, { userId: 'seller', branchIds: [a.branchId] });
    const [bill] = await run(billSql(a.shopId, a.branchId, 'MN/N2627/0002'));
    await asSuperuser('update bill set actor = $1, cancelled_by = $1 where id = $2', [staff, bill.id]);
    await run(sql`
      insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor, actor_name)
      values (${a.shopId}, ${mine.customerId}, ${a.branchId}, 'payment', -1, '2026-12-24', ${staff}, 'seller')`);

    await run(sql`delete from app_user where id = ${staff}`);

    expect(await asSuperuser('select actor, cancelled_by, actor_name from bill where id = $1', [bill.id]))
      .toEqual([{ actor: null, cancelled_by: null, actor_name: 'Owner' }]);
    expect(await asSuperuser("select actor, actor_name from customer_entry where shop_id = $1 and type = 'payment'", [a.shopId]))
      .toEqual([{ actor: null, actor_name: 'seller' }]);
  });

  it('gives two entries of one transaction different, ordered times', async () => {
    const times = await withShop(a.shopId, async (tx) => {
      for (const amount of ['-1', '-2']) await tx.execute(entrySql(a.shopId, a.branchId, mine.customerId, 'payment', amount));
      return (await tx.execute(sql`select amount from customer_entry where type = 'payment' order by created_at`)).rows;
    });
    expect(times.map((r) => r.amount)).toEqual(['-1.00', '-2.00']);
    const [{ n }] = await asSuperuser("select count(distinct created_at)::int as n from customer_entry where shop_id = $1 and type = 'payment'", [a.shopId]);
    expect(n).toBe(2);
  });

  it('keeps a phone number to one live customer, and allows none only on an archived one', async () => {
    const add = (phone: string, archived = false) =>
      sql`insert into customer (shop_id, phone, archived_at) values (${a.shopId}, ${phone}, ${archived ? new Date() : null})`;
    for (const phone of ['987654321', '98765432100', '98765-4321', '']) expect(await refused(add(phone)), phone).toMatch(/check constraint/);
    expect(await refused(add('9876543210'))).toMatch(/customer_shop_phone_key/);
    await run(add('', true));
    await run(add('', true));
    await run(add('9876543210', true));
    await run(sql`update customer set archived_at = now(), phone = '' where id = ${mine.customerId}`);
    await run(add('9876543210'));
  });

  it('keeps the sign of each entry type', async () => {
    const signs: [string, 1 | -1 | 0][] = [
      ['opening', 1], ['bill', 1], ['credit_used', 1], ['refund', 1],
      ['payment', -1], ['write_off', -1], ['bill_cancel', -1], ['credit_kept', -1],
      ['reversal', 0],
    ];
    for (const [type, sign] of signs) {
      for (const amount of ['5', '-5']) {
        const text = entrySql(a.shopId, a.branchId, mine.customerId, type, amount);
        if (sign === 0 || Math.sign(Number(amount)) === sign) await run(text);
        else expect(await refused(text), `${type} ${amount}`).toMatch(/customer_entry_amount_check/);
      }
      for (const amount of ['0', 'NaN']) {
        expect(await refused(entrySql(a.shopId, a.branchId, mine.customerId, type, amount)), `${type} ${amount}`).toMatch(/customer_entry_amount_check/);
      }
    }
  });

  const badRows: [string, () => ReturnType<typeof sql>][] = [
    ['an entry type the design does not list', () => entrySql(a.shopId, a.branchId, mine.customerId, 'gift', '1')],
    ['an entry paid by udhaar', () => sql`insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name, method) values (${a.shopId}, ${mine.customerId}, ${a.branchId}, 'payment', -1, '2026-12-24', 'Owner', 'udhaar')`],
    ['a negative credit limit', () => sql`update customer set credit_limit = -1`],
    ['a second bill with the same number', () => billSql(a.shopId, a.branchId, 'MN/N2627/0001')],
    ['a kind of bill that does not exist', () => sql`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name) values (${a.shopId}, ${a.branchId}, 'X/4', 'estimate', '2026-12-24', '{}', true, 1, 0, 1, 0, 0, 0, 0, 1, 0, 'Owner')`],
    ['a negative total', () => sql`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name) values (${a.shopId}, ${a.branchId}, 'X/5', 'normal', '2026-12-24', '{}', true, 1, 0, 1, 0, 0, 0, 0, -1, 0, 'Owner')`],
    ['a bill discount with a value and no kind', () => sql`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst, discount_value, subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name) values (${a.shopId}, ${a.branchId}, 'X/6', 'normal', '2026-12-24', '{}', true, 5, 1, 0, 1, 0, 0, 0, 0, 1, 0, 'Owner')`],
    ['money given back by udhaar', () => sql`update bill set returned_method = 'udhaar'`],
    ['a line of nothing', () => sql`insert into bill_line (shop_id, branch_id, bill_id, bill_at, line_no, variant_id, name, unit_name, in_pieces, qty, price, gst_rate, amount, line_discount, bill_discount, taxable, cgst, sgst, igst, total, counted, unit_id) values (${a.shopId}, ${a.branchId}, ${mine.billId}, now(), 2, ${mine.variantId}, 'Tea', 'pcs', false, 0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, true, ${mine.unitId})`],
    ['a payment of nothing', () => sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${a.shopId}, ${mine.billId}, 'cash', 0)`],
    ['a payment by a method that does not exist', () => sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${a.shopId}, ${mine.billId}, 'cheque', 1)`],
    ['a second payment row for one method', () => sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${a.shopId}, ${mine.billId}, 'udhaar', 1)`],
    ['a second line with the same number', () => lineSql(a.shopId, a.branchId, mine.billId, mine.variantId, mine.unitId)],
    ['a number series that does not exist', () => sql`insert into bill_counter (shop_id, branch_id, series, year, next_no) values (${a.shopId}, ${a.branchId}, 'quote', 2026, 1)`],
    ['a negative shortage', () => sql`update stock set short_qty = -1`],
    ['a negative loose shortage', () => sql`update stock set short_loose = -1`],
    ['asking the price of a counted product', () => sql`update product set asks_price = true`],
    ['a GST scheme that does not exist', () => sql`update branch set gst_scheme = 'other'`],
  ];
  it.each(badRows)('refuses %s', async (_, build) => {
    expect(await refused(build())).toMatch(/violates|duplicate key/);
  });

  // Run past the grants: the shop role may not update these columns at all, and the check must hold for anyone.
  const badChanges: [string, string][] = [
    ['bill_round_off_check', 'update bill set round_off = 2'],
    ['bill_balance_check', "update bill set credit_balance_after = 'NaN'"],
    ['bill_money_check', 'update bill set returned_amount = -1'],
    ['bill_line_money_check', 'update bill_line set price = -1'],
    ['bill_line_qty_check', 'update bill_line set short_qty = -1'],
    ['bill_line_discount_check', 'update bill_line set discount_value = 5'],
    ['bill_line_discount_check', "update bill_line set discount_kind = 'rupees', discount_value = 5"],
    ['bill_counter_next_no_check', 'update bill_counter set next_no = 0'],
  ];
  it.each(badChanges)('keeps %s: %s', async (name, text) => {
    expect(await rejectionText(asSuperuser(text))).toContain(name);
  });

  it('refuses the same receipt number twice in a shop, and allows it in another', async () => {
    await run(entrySql(a.shopId, a.branchId, mine.customerId, 'payment', '-1', { receiptNo: 'MN/R2627/0001' }));
    expect(await refused(entrySql(a.shopId, a.branchId, mine.customerId, 'payment', '-1', { receiptNo: 'MN/R2627/0001' }))).toMatch(/duplicate key/);
    await withShop(b.shopId, (tx) => tx.execute(entrySql(b.shopId, b.branchId, theirs.customerId, 'payment', '-1', { receiptNo: 'MN/R2627/0001' })));
  });

  it('starts stock, products and settings with their new values, and takes the new movement types', async () => {
    expect(await run(sql`select short_qty, short_loose from stock`)).toEqual([{ short_qty: '0.000', short_loose: '0.000' }]);
    expect(await run(sql`select counts_stock, asks_price from product`)).toEqual([{ counts_stock: true, asks_price: false }]);
    await run(sql`update product set counts_stock = false, asks_price = true`);
    for (const type of ['sale', 'sale_cancel', 'count']) {
      await run(sql`
        insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name, bill_number)
        values (${a.shopId}, ${a.branchId}, ${mine.variantId}, ${type}, 1, 'Owner', 'MN/N2627/0001')`);
    }
  });
});

describe('the indexes the bill pages use', () => {
  it('has bills by customer and by branch and time', async () => {
    const rows = await asSuperuser("select indexdef from pg_indexes where tablename = 'bill'");
    const columns = rows.map((r) => (r.indexdef as string).replace(/^.*USING btree /, ''));
    expect(columns).toContain('(shop_id, customer_id)');
    expect(columns).toContain('(shop_id, branch_id, created_at)');
  });
});

const returnSql = (shopId: string, branchId: string, billId: string, number: string, more: Record<string, unknown> = {}) => {
  const row: Record<string, unknown> = {
    shop_id: shopId, branch_id: branchId, bill_id: billId, number, kind: 'normal', return_date: '2026-12-24', goods: 10, round_off: 0,
    value: 10, taxable: 10, cgst: 0, sgst: 0, igst: 0, lowered: 10, exchanged: 0, given: 0, kept: 0, covered: 0, lost: 0,
    everything: true, actor_name: 'Owner', ...more,
  };
  return sql`insert into bill_return (${sql.raw(Object.keys(row).join(', '))})
    values (${sql.join(Object.values(row).map((v) => sql`${v}`), sql`, `)}) returning id`;
};

const returnLineSql = (shopId: string, returnId: string, billId: string, lineNo = 1, more: { qty?: string; taxable?: string } = {}) => sql`
  insert into bill_return_line (shop_id, return_id, bill_id, line_no, qty, sellable, taxable, cgst, sgst, igst, total)
  values (${shopId}, ${returnId}, ${billId}, ${lineNo}, ${more.qty ?? '1'}, true, ${more.taxable ?? '10'}, 0, 0, 0, 10)`;

const pointsSql = (shopId: string, branchId: string, customerId: string, billId: string, returnId: string | null = null, points = 5) => sql`
  insert into points_entry (shop_id, customer_id, branch_id, bill_id, return_id, type, points, actor_name)
  values (${shopId}, ${customerId}, ${branchId}, ${billId}, ${returnId}, 'earn', ${points}, 'Owner')`;

async function seedReturn(shopId: string, branchId: string) {
  const billing = await seedBilling(shopId, branchId);
  const returnId = await withShop(shopId, async (tx) => {
    const [row] = (await tx.execute(returnSql(shopId, branchId, billing.billId, 'MN/NC2627/0001', { customer_id: billing.customerId }))).rows;
    const id = row!.id as string;
    await tx.execute(returnLineSql(shopId, id, billing.billId));
    await tx.execute(pointsSql(shopId, branchId, billing.customerId, billing.billId, id));
    return id;
  });
  return { ...billing, returnId };
}

describe('returns with row-level security', () => {
  let mine: Awaited<ReturnType<typeof seedReturn>>;
  let theirs: Awaited<ReturnType<typeof seedReturn>>;

  beforeEach(async () => {
    mine = await seedReturn(a.shopId, a.branchId);
    theirs = await seedReturn(b.shopId, b.branchId);
  });

  const run = (text: ReturnType<typeof sql>) => withShop(a.shopId, async (tx) => (await tx.execute(text)).rows);
  const refused = (text: ReturnType<typeof sql>) => rejectionText(run(text));
  const TABLES = ['bill_return', 'bill_return_line', 'points_entry'];
  const secondBill = async (branchId = a.branchId) => (await run(billSql(a.shopId, branchId, 'MN/N2627/0002')))[0]!.id as string;

  it('shows only the current shop, and nothing with no shop set', async () => {
    for (const table of TABLES) {
      expect((await run(sql.raw(`select shop_id from ${table}`))).map((r) => r.shop_id), table).toEqual([a.shopId]);
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it('can be written and read, but never changed or deleted', async () => {
    for (const table of TABLES) {
      expect(await refused(sql.raw(`update ${table} set shop_id = shop_id`)), table).toMatch(/permission denied/);
      expect(await refused(sql.raw(`delete from ${table}`)), table).toMatch(/permission denied/);
    }
    for (const change of [sql`update bill set rounded = true`, sql`update bill set exchange_return_id = ${mine.returnId}`, sql`update bill_line set swap = true`, sql`update customer_entry set return_id = ${mine.returnId}`]) {
      expect(await refused(change)).toMatch(/permission denied/);
    }
  });

  it("inserts nothing as another shop, or pointing at another shop's rows", async () => {
    const second = await secondBill();
    const empty = (await run(returnSql(a.shopId, a.branchId, mine.billId, 'X/9')))[0]!.id as string;
    // The second bill has the line, so only the pairing with the return is wrong.
    await run(lineSql(a.shopId, a.branchId, second, mine.variantId, mine.unitId));
    const asThem: [string, ReturnType<typeof sql>][] = [
      ['bill_return', returnSql(b.shopId, b.branchId, theirs.billId, 'X/1')],
      ['bill_return_line', returnLineSql(b.shopId, theirs.returnId, theirs.billId, 1)],
      ['points_entry', pointsSql(b.shopId, b.branchId, theirs.customerId, theirs.billId)],
    ];
    for (const [table, text] of asThem) expect(await refused(text), table).toMatch(/row-level security/);

    const atThem: [string, ReturnType<typeof sql>][] = [
      ['points of their customer', pointsSql(a.shopId, a.branchId, theirs.customerId, mine.billId)],
      ['points in their branch', pointsSql(a.shopId, b.branchId, mine.customerId, mine.billId)],
      ['points for their bill', pointsSql(a.shopId, a.branchId, mine.customerId, theirs.billId)],
      ['points for their return', pointsSql(a.shopId, a.branchId, mine.customerId, mine.billId, theirs.returnId)],
      ['a return of their bill', returnSql(a.shopId, a.branchId, theirs.billId, 'X/2')],
      ['a return in their branch', returnSql(a.shopId, b.branchId, mine.billId, 'X/3')],
      ['a return for their customer', returnSql(a.shopId, a.branchId, mine.billId, 'X/4', { customer_id: theirs.customerId })],
      ['a line of their return', returnLineSql(a.shopId, theirs.returnId, mine.billId)],
      ['a line on their bill', returnLineSql(a.shopId, empty, theirs.billId)],
      ['a line of another bill than the return', returnLineSql(a.shopId, empty, second)],
      ['a line the bill does not have', returnLineSql(a.shopId, empty, mine.billId, 2)],
      ['an entry of their return', sql`insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name, bill_id, return_id)
        values (${a.shopId}, ${mine.customerId}, ${a.branchId}, 'return', -1, '2026-12-24', 'Owner', ${mine.billId}, ${theirs.returnId})`],
      ['a bill exchanged for their return', sql`insert into bill (shop_id, branch_id, number, invoice_type, bill_date, seller, prices_include_gst,
        subtotal, discount, taxable, cgst, sgst, igst, round_off, total, short, actor_name, exchange_return_id)
        values (${a.shopId}, ${a.branchId}, 'X/5', 'normal', '2026-12-24', '{}', true, 1, 0, 1, 0, 0, 0, 0, 1, 0, 'Owner', ${theirs.returnId})`],
    ];
    for (const [what, text] of atThem) expect(await refused(text), what).toMatch(/foreign key/);
  });

  it("refuses a return in another branch than its bill's, and a new bill in another branch than the return", async () => {
    const [{ id: second }] = await asSuperuser("insert into branch (shop_id, name, code) values ($1, 'Second', 'SE') returning id", [a.shopId]);
    expect(await refused(returnSql(a.shopId, second as string, mine.billId, 'X/1'))).toMatch(/foreign key/);
    const away = await secondBill(second as string);
    expect(await rejectionText(asSuperuser('update bill set exchange_return_id = $1 where id = $2', [mine.returnId, away]))).toMatch(/foreign key/);
  });

  it('refuses points that move nothing', async () => {
    expect(await refused(pointsSql(a.shopId, a.branchId, mine.customerId, mine.billId, null, 0))).toMatch(/points_entry_points_check/);
  });

  it('lets one bill only be the exchange of a return', async () => {
    const second = await secondBill();
    await asSuperuser('update bill set exchange_return_id = $1 where id = $2', [mine.returnId, mine.billId]);
    expect(await rejectionText(asSuperuser('update bill set exchange_return_id = $1 where id = $2', [mine.returnId, second]))).toMatch(/bill_shop_exchange_return_key/);
  });

  it('keeps the return when a staff member is deleted, and clears who it was', async () => {
    const staff = await seedStaff(a.shopId, { userId: 'seller', branchIds: [a.branchId] });
    await run(returnSql(a.shopId, a.branchId, mine.billId, 'MN/NC2627/0002', { actor: staff }));
    await run(sql`delete from app_user where id = ${staff}`);
    expect(await asSuperuser("select actor, actor_name from bill_return where shop_id = $1 and number = 'MN/NC2627/0002'", [a.shopId]))
      .toEqual([{ actor: null, actor_name: 'Owner' }]);
  });

  it('keeps the sign of the two new entry types, which name a return and a bill', async () => {
    const add = (type: string, amount: string, billId: string | null, returnId: string | null) => sql`
      insert into customer_entry (shop_id, customer_id, branch_id, type, amount, on_date, actor_name, bill_id, return_id)
      values (${a.shopId}, ${mine.customerId}, ${a.branchId}, ${type}, ${amount}, '2026-12-24', 'Owner', ${billId}, ${returnId})`;
    for (const [type, good, bad] of [['return', '-5', '5'], ['return_used', '5', '-5']] as const) {
      await run(add(type, good, mine.billId, mine.returnId));
      for (const amount of [bad, '0', 'NaN']) expect(await refused(add(type, amount, mine.billId, mine.returnId)), `${type} ${amount}`).toMatch(/customer_entry_amount_check/);
      expect(await refused(add(type, good, mine.billId, null)), type).toMatch(/customer_entry_return_check/);
      expect(await refused(add(type, good, null, mine.returnId)), type).toMatch(/customer_entry_return_check/);
    }
  });

  it('takes the new payment method, number series and movement type', async () => {
    await run(sql`insert into bill_payment (shop_id, bill_id, method, amount) values (${a.shopId}, ${mine.billId}, 'exchange', 1)`);
    for (const series of ['return_gst', 'return']) {
      await run(sql`insert into bill_counter (shop_id, branch_id, series, year, next_no) values (${a.shopId}, ${a.branchId}, ${series}, 2026, 1)`);
    }
    await run(sql`insert into stock_movement (shop_id, branch_id, variant_id, type, qty, actor_name) values (${a.shopId}, ${a.branchId}, ${mine.variantId}, 'sale_return', 1, 'Owner')`);
    expect(await run(sql`select rounded, exchange_return_id from bill`)).toEqual([{ rounded: false, exchange_return_id: null }]);
    expect(await run(sql`select swap from bill_line`)).toEqual([{ swap: false }]);
    expect(await run(sql`select returnable from product`)).toEqual([{ returnable: true }]);
    expect(await run(sql`select return_money, return_exchange, return_credit, return_days from shop_settings`))
      .toEqual([{ return_money: true, return_exchange: true, return_credit: true, return_days: null }]);
  });

  // What the sum check needs: 10 = lowered + exchanged + given + kept + covered + lost.
  const badReturns: [string, Record<string, unknown>][] = [
    ['bill_return_sum_check', { lowered: 9 }],
    ['bill_return_money_check', { goods: -1 }],
    ['bill_return_money_check', { taxable: 'NaN' }],
    ['bill_return_money_check', { lowered: -5, lost: 15 }],
    ['bill_return_round_off_check', { round_off: 'NaN' }],
    ['bill_return_balance_check', { balance_after: 'NaN' }],
    ['bill_return_kind_check', { kind: 'estimate' }],
    ['bill_return_given_check', { lowered: 0, given: 10 }],
    ['bill_return_given_check', { given_method: 'cash' }],
    ['bill_return_given_method_check', { lowered: 0, given: 10, given_method: 'udhaar' }],
    ['bill_return_reason_check', { outside_rules: true }],
    ['bill_return_shop_number_key', { number: 'MN/NC2627/0001' }],
  ];
  it.each(badReturns)('keeps %s: %o', async (name, more) => {
    expect(await refused(returnSql(a.shopId, a.branchId, mine.billId, 'MN/NC2627/0009', more))).toContain(name);
  });

  it('takes money given, a balance below zero and a return outside the rules with a reason', async () => {
    await run(returnSql(a.shopId, a.branchId, mine.billId, 'X/1', { lowered: 0, given: 10, given_method: 'upi', balance_after: -5, outside_rules: true, reason: 'Kept too long', round_off: -1 }));
  });

  // Swapped lines of an exchange are not rounded again, so its bill and the returns of it can pass a rupee.
  it('holds only a bill that is no exchange to a rupee of round off, and never takes NaN', async () => {
    await run(returnSql(a.shopId, a.branchId, mine.billId, 'X/1', { round_off: -2.5 }));
    const change = (round: string) => asSuperuser(`update bill set exchange_return_id = $1, round_off = ${round} where id = $2`, [mine.returnId, mine.billId]);
    await change('2.5');
    expect(await rejectionText(change("'NaN'"))).toContain('bill_round_off_check');
  });

  const badLines: [string, { qty?: string; taxable?: string }][] = [
    ['bill_return_line_qty_check', { qty: '0' }],
    ['bill_return_line_qty_check', { qty: 'NaN' }],
    ['bill_return_line_money_check', { taxable: '-1' }],
    ['bill_return_line_money_check', { taxable: 'NaN' }],
  ];
  it.each(badLines)('keeps %s: %o', async (name, more) => {
    const [r] = await run(returnSql(a.shopId, a.branchId, mine.billId, 'X/1'));
    expect(await refused(returnLineSql(a.shopId, r!.id as string, mine.billId, 1, more))).toContain(name);
  });

  it('has a line of the bill once in a return', async () => {
    expect(await refused(returnLineSql(a.shopId, mine.returnId, mine.billId))).toMatch(/duplicate key/);
  });

  it('keeps the return days from 1 to 365', async () => {
    for (const days of [1, 365]) await run(sql`update shop_settings set return_days = ${days}`);
    for (const days of [0, 366]) expect(await refused(sql`update shop_settings set return_days = ${days}`), String(days)).toMatch(/shop_settings_return_days_check/);
  });

  it('has returns by bill and by branch and day', async () => {
    const rows = await asSuperuser("select indexdef from pg_indexes where tablename = 'bill_return'");
    const columns = rows.map((r) => (r.indexdef as string).replace(/^.*USING btree /, ''));
    expect(columns).toContain('(shop_id, bill_id)');
    expect(columns).toContain('(shop_id, branch_id, return_date)');
  });
});

describe('the cash book tables', () => {
  const run = (text: ReturnType<typeof sql>) => withShop(a.shopId, async (tx) => (await tx.execute(text)).rows);
  const refused = (text: ReturnType<typeof sql>) => rejectionText(run(text));
  const add = async (shopId: string, branchId: string) =>
    withShop(shopId, async (tx) => {
      await tx.execute(sql`insert into cash_count (shop_id, branch_id, no, counted, difference, opened_at, actor_name)
        values (${shopId}, ${branchId}, 1, 100, 0, now(), 'Owner')`);
      await tx.execute(sql`insert into cash_line (shop_id, branch_id, period, amount, way, kind, on_date, actor_name)
        values (${shopId}, ${branchId}, 1, 100, 'cash', 'owner_in', '2026-12-24', 'Owner')`);
      await tx.execute(sql`insert into bank_check (shop_id, account_id, branch_id, shown, actor_name)
        select ${shopId}, id, ${branchId}, 100, 'Owner' from money_account`);
    });

  it('are written once: the shop role changes nothing but a later note, once, and sees no other shop', async () => {
    await add(a.shopId, a.branchId);
    await add(b.shopId, b.branchId);
    for (const table of ['cash_line', 'cash_count', 'bank_check', 'money_account', 'expense_category']) {
      expect((await run(sql.raw(`select distinct shop_id from ${table}`))).map((r) => r.shop_id), table).toEqual([a.shopId]);
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
    for (const table of ['cash_line', 'cash_count', 'bank_check']) {
      expect(await refused(sql.raw(`update ${table} set shop_id = shop_id`)), table).toMatch(/permission denied/);
      expect(await refused(sql.raw(`delete from ${table}`)), table).toMatch(/permission denied/);
    }
    expect(await run(sql`update cash_count set later_note = 'seen' returning no`)).toHaveLength(1);
    expect(await run(sql`update cash_count set later_note = 'again' returning no`)).toHaveLength(0);
    expect(await refused(sql`update cash_count set counted = 1`)).toMatch(/permission denied/);
    // Another shop's branch or account.
    expect(await refused(sql`insert into cash_line (shop_id, branch_id, period, amount, kind, on_date, actor_name)
      values (${a.shopId}, ${b.branchId}, 0, 1, 'owner_in', '2026-12-24', 'x')`)).toMatch(/violates foreign key/);
  });

  it('keep a drawer line in a period and an account line out of one, and take no amount of nothing', async () => {
    const line = (period: number | null, amount: number) => sql`insert into cash_line (shop_id, branch_id, period, amount, kind, on_date, actor_name)
      values (${a.shopId}, ${a.branchId}, ${period}, ${amount}, 'owner_in', '2026-12-24', 'x')`;
    expect(await refused(line(null, 1))).toMatch(/cash_line_period_check/);
    expect(await refused(line(0, 0))).toMatch(/cash_line_amount_check/);
  });
});

// ─── Deliveries, suppliers and purchases ────────────────────────────────────
const PURCHASE_TABLES = [
  'delivery', 'delivery_use', 'supplier', 'purchase', 'purchase_line', 'purchase_photo', 'purchase_change', 'supplier_entry',
  'supplier_payment', 'supplier_payment_part', 'supplier_payment_pick', 'supplier_return', 'supplier_return_line',
];

// A purchase of the seeded product with its delivery, a use of it, a payment and a return. Returns the ids.
async function seedPurchases(shopId: string, branchId: string) {
  const product = await seedProducts(shopId, branchId);
  return withShop(shopId, async (tx) => {
    const one = async (text: ReturnType<typeof sql>) => (await tx.execute(text)).rows[0] as Record<string, string>;
    const supplier = await one(sql`insert into supplier (shop_id, name) values (${shopId}, 'Sharma') returning id`);
    const purchase = await one(sql`
      insert into purchase (shop_id, branch_id, number, kind, supplier_id, bill_state, bill_date, prices_with_gst, cost_with_gst, actor_name)
      values (${shopId}, ${branchId}, 'MN/P2627/0001', 'purchase', ${supplier.id}, 'none', '2026-12-24', true, true, 'Owner') returning id`);
    await tx.execute(sql`insert into purchase_line (shop_id, purchase_id, line_no, variant_id, qty, gst_rate) values (${shopId}, ${purchase.id}, 1, ${product.variantId}, 2, 5)`);
    const delivery = await one(sql`
      insert into delivery (shop_id, branch_id, variant_id, kind, size, unit_name, purchase_id, line_no, came_on)
      values (${shopId}, ${branchId}, ${product.variantId}, 'purchase', 2, 'pcs', ${purchase.id}, 1, '2026-12-24') returning id`);
    await tx.execute(sql`update variant set cost_from = ${delivery.id} where id = ${product.variantId}`);
    await tx.execute(sql`insert into delivery_use (shop_id, branch_id, variant_id, place, delivery_id, qty, movement_id)
      values (${shopId}, ${branchId}, ${product.variantId}, 'delivery', ${delivery.id}, 1, ${product.movementId})`);
    await tx.execute(sql`insert into purchase_photo (shop_id, purchase_id, no, bytes, type, version) values (${shopId}, ${purchase.id}, 1, ${Buffer.from('png')}, 'image/png', 1)`);
    await tx.execute(sql`insert into purchase_change (shop_id, purchase_id, actor_name, what) values (${shopId}, ${purchase.id}, 'Owner', '[]')`);
    const payment = await one(sql`
      insert into supplier_payment (shop_id, branch_id, supplier_id, number, paid_on, amount, actor_name)
      values (${shopId}, ${branchId}, ${supplier.id}, 'MN/PP2627/0001', '2026-12-24', 10, 'Owner') returning id`);
    await tx.execute(sql`insert into supplier_payment_part (shop_id, payment_id, way, amount) values (${shopId}, ${payment.id}, 'cash', 10)`);
    await tx.execute(sql`insert into supplier_payment_pick (shop_id, payment_id, purchase_id) values (${shopId}, ${payment.id}, ${purchase.id})`);
    const back = await one(sql`
      insert into supplier_return (shop_id, branch_id, purchase_id, number, on_date, settle, actor_name)
      values (${shopId}, ${branchId}, ${purchase.id}, 'MN/PR2627/0001', '2026-12-24', 'less', 'Owner') returning id`);
    await tx.execute(sql`insert into supplier_return_line (shop_id, return_id, line_no, delivery_id, qty) values (${shopId}, ${back.id}, 1, ${delivery.id}, 1)`);
    await tx.execute(sql`insert into supplier_entry (shop_id, supplier_id, branch_id, kind, amount, on_date, purchase_id, actor, actor_name)
      values (${shopId}, ${supplier.id}, ${branchId}, 'purchase', 10, '2026-12-24', ${purchase.id},
        (select id from app_user where role = 'Owner'), 'Owner')`);
    for (const [kind, column, ref] of [['supplier', 'supplier_payment_id', payment.id], ['supplier_back', 'supplier_return_id', back.id]] as const) {
      await tx.execute(sql`insert into cash_line (shop_id, branch_id, period, amount, kind, on_date, actor_name, ${sql.raw(column)})
        values (${shopId}, ${branchId}, 0, 1, ${kind}, '2026-12-24', 'Owner', ${ref})`);
    }
    for (const series of ['purchase', 'supplier_payment', 'supplier_return']) {
      await tx.execute(sql`insert into bill_counter (shop_id, branch_id, series, year, next_no) values (${shopId}, ${branchId}, ${series}, 2026, 2)`);
    }
    return { ...product, supplierId: supplier.id, purchaseId: purchase.id, deliveryId: delivery.id, paymentId: payment.id, returnId: back.id };
  });
}

describe('deliveries, suppliers and purchases with row-level security', () => {
  let mine: Awaited<ReturnType<typeof seedPurchases>>;
  let theirs: Awaited<ReturnType<typeof seedPurchases>>;
  const run = (text: ReturnType<typeof sql>) => withShop(a.shopId, async (tx) => (await tx.execute(text)).rows);
  const refused = (text: ReturnType<typeof sql>) => rejectionText(run(text));

  beforeEach(async () => {
    mine = await seedPurchases(a.shopId, a.branchId);
    theirs = await seedPurchases(b.shopId, b.branchId);
  });

  it('shows only the current shop, and nothing with no shop set', async () => {
    for (const table of PURCHASE_TABLES) {
      expect((await run(sql.raw(`select distinct shop_id from ${table}`))).map((r) => r.shop_id), table).toEqual([a.shopId]);
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it('gives the shop role no more than later work needs', async () => {
    const denied = [
      ...['delivery_use', 'supplier_entry', 'purchase_change', 'supplier_payment_part', 'supplier_payment_pick'].flatMap((t) => [`update ${t} set shop_id = shop_id`, `delete from ${t}`]),
      ...['delivery', 'purchase', 'purchase_line', 'supplier_payment', 'supplier_return', 'supplier_return_line'].map((t) => `delete from ${t}`),
      'update delivery set variant_id = variant_id', 'update delivery set kind = kind', 'update supplier_payment set amount = 1',
      'update supplier_return set settle = settle', 'update supplier_return_line set qty = 1',
    ];
    for (const text of denied) expect(await refused(sql.raw(text)), text).toMatch(/permission denied/);
    for (const text of [
      'update delivery set size = 3, value = 30', 'update supplier set name = name', 'update purchase set version = 2', 'update purchase_line set removed = true',
      'update supplier_payment set undone_at = now(), undone_reason = \'x\'', 'update supplier_return set undone_at = now(), undone_reason = \'x\', value_off = 1',
      'update supplier_return_line set arrived = 1, given_up = 0', 'update purchase_photo set version = 2', 'delete from purchase_photo',
    ]) {
      await run(sql.raw(text));
    }
    await run(sql`insert into supplier (shop_id, name) values (${a.shopId}, 'Never used')`);
    expect(await run(sql`delete from supplier where name = 'Never used' returning id`)).toHaveLength(1);
  });

  it("points at no row of another shop", async () => {
    const use = (column: string, value: string) => sql`insert into delivery_use (shop_id, branch_id, variant_id, place, qty, ${sql.raw(column)})
      values (${a.shopId}, ${a.branchId}, ${mine.variantId}, 'waiting', 1, ${value})`;
    const cases: [string, ReturnType<typeof sql>][] = [
      ['movement', use('movement_id', theirs.movementId!)],
      ['batch', sql`update stock_batch set delivery_id = ${theirs.deliveryId}`],
      ['cost_from', sql`update variant set cost_from = ${theirs.deliveryId}`],
      ['purchase', sql`insert into purchase_change (shop_id, purchase_id, actor_name, what) values (${a.shopId}, ${theirs.purchaseId}, 'x', '[]')`],
      ['supplier', sql`insert into supplier_entry (shop_id, supplier_id, branch_id, kind, amount, on_date, actor_name)
        values (${a.shopId}, ${theirs.supplierId}, ${a.branchId}, 'opening', 1, '2026-12-24', 'x')`],
    ];
    for (const [what, text] of cases) expect(await refused(text), what).toMatch(/foreign key/);
  });

  const use = (place: string, delivery: boolean, qty: number, more = sql``, value = sql``) => () =>
    sql`insert into delivery_use (shop_id, branch_id, variant_id, place, delivery_id, qty${more})
      values (${a.shopId}, ${a.branchId}, ${mine.variantId}, ${place}, ${delivery ? mine.deliveryId : null}, ${qty}${value})`;
  const badRows: [string, () => ReturnType<typeof sql>][] = [
    ['a use in a delivery that names none', use('delivery', false, 1)],
    ['a waiting use that names a delivery', use('waiting', true, 1)],
    ['a use of nothing', use('closed', false, 0)],
    ['a line number without a bill or return', use('waiting', false, 1, sql`, line_no`, sql`, 1`)],
    ['a delivery of less than nothing', () => sql`update delivery set size = -1`],
    ['a value below zero', () => sql`update delivery set value = -1`],
    ["a purchase without a supplier", () => sql`update purchase set supplier_id = null`],
    ['"Made here" with a supplier', () => sql`update purchase set kind = 'made'`],
    ['an entry of nothing', () => sql`insert into supplier_entry (shop_id, supplier_id, branch_id, kind, amount, on_date, actor_name)
      values (${a.shopId}, ${mine.supplierId}, ${a.branchId}, 'opening', 0, '2026-12-24', 'x')`],
    ['an opening below zero', () => sql`update supplier set opening = -1`],
    ['an arrival below zero', () => sql`update supplier_return_line set arrived = -1`],
  ];
  it.each(badRows)('refuses %s', async (_, build) => {
    expect(await refused(build())).toMatch(/check constraint/);
  });

  it('keeps one pile per delivery and date, also without a date', async () => {
    expect(await refused(sql`insert into stock_batch (shop_id, branch_id, variant_id, delivery_id, qty)
      select shop_id, branch_id, variant_id, delivery_id, 1 from stock_batch limit 1`)).toMatch(/duplicate key/);
  });

  it('keeps a supplier entry and clears only its actor when that person is deleted', async () => {
    await run(sql`delete from app_user where id = ${a.ownerId}`);
    expect(await run(sql`select actor, actor_name from supplier_entry`)).toEqual([{ actor: null, actor_name: 'Owner' }]);
  });

  it('lets a product that was never sold be deleted, with its deliveries and their uses', async () => {
    const product = await seedProducts(a.shopId, a.branchId, 'Gone', 'Other');
    await run(sql`insert into delivery_use (shop_id, branch_id, variant_id, place, delivery_id, qty)
      values (${a.shopId}, ${a.branchId}, ${product.variantId}, 'delivery', ${product.deliveryId}, 1)`);
    // Only its opening movement stands for history here; the route archives a product that has any.
    await asSuperuser('delete from stock_movement where variant_id = $1', [product.variantId]);
    await run(sql`update variant set cost_from = ${product.deliveryId} where id = ${product.variantId}`);
    await run(sql`delete from stock_batch where variant_id = ${product.variantId}`);
    await run(sql`delete from product where id = ${product.productId}`);
    expect(await asSuperuser('select 1 from delivery where id = $1 union all select 1 from delivery_use where variant_id = $2', [product.deliveryId, product.variantId])).toEqual([]);
  });
});

// ─── Staff ──────────────────────────────────────────────────────────────────
const STAFF_TABLES = ['person', 'person_stint', 'pay_rate', 'attendance', 'payslip', 'payslip_line', 'pay_settled', 'staff_payment', 'staff_payment_part', 'person_entry'];

const personSql = (shopId: string, branchId: string, login: string | null = null) =>
  sql`insert into person (shop_id, branch_id, name, app_user_id) values (${shopId}, ${branchId}, 'Ravi', ${login}) returning id`;

// A valid row of the table with `over` laid on it.
const insertSql = (table: string, row: Record<string, unknown>) =>
  sql`insert into ${sql.raw(table)} (${sql.raw(Object.keys(row).join(', '))}) values (${sql.join(Object.values(row).map((v) => sql`${v}`), sql`, `)}) returning *`;

async function seedPeople(shopId: string, branchId: string) {
  return withShop(shopId, async (tx) => {
    const one = async (text: ReturnType<typeof sql>) => (await tx.execute(text)).rows[0] as Record<string, string>;
    const at = { shop_id: shopId, actor_name: 'Owner' };
    const person = (await one(personSql(shopId, branchId))).id!;
    const [{ id: account }] = (await tx.execute(sql`select id from money_account limit 1`)).rows as { id: string }[];
    const stint = { shop_id: shopId, person_id: person, from_day: '2026-01-01' };
    const rate = { ...at, person_id: person, from_day: '2026-01-01', kind: 'monthly', amount: '12000', days_off: '4', holidays_paid: true };
    const mark = { ...at, person_id: person, branch_id: branchId, day: '2026-12-01', mark: 'present' };
    await tx.execute(insertSql('person_stint', stint));
    await tx.execute(insertSql('pay_rate', rate));
    await tx.execute(insertSql('attendance', mark));
    const slip = { ...at, branch_id: branchId, person_id: person, number: 'MN/PS2627/0001', kind: 'monthly', from_day: '2026-12-01', to_day: '2026-12-31',
      earned: '12000', rounding: '0', total: '12000', taken_back: '2000', basis: '{}' };
    const payslip = (await one(insertSql('payslip', slip))).id!;
    const line = { shop_id: shopId, payslip_id: payslip, line_no: 1, kind: 'extra', reason: 'Bonus', amount: '10' };
    await tx.execute(insertSql('payslip_line', line));
    const settle = { ...at, person_id: person, payslip_id: payslip, kind: 'let_go', amount: '-400', reason: 'x' };
    const settled = (await one(insertSql('pay_settled', settle))).id!;
    const pay = { ...at, branch_id: branchId, person_id: person, number: 'MN/SP2627/0001', kind: 'pay', paid_on: '2026-12-31', amount: '500', to_advance: '100' };
    const payment = (await one(insertSql('staff_payment', pay))).id!;
    const part = { shop_id: shopId, payment_id: payment, way: 'upi', account_id: account, amount: '500' };
    await tx.execute(insertSql('staff_payment_part', part));
    const entry = { ...at, person_id: person, branch_id: branchId, kind: 'payslip', due: '10000', advance: '-2000', on_date: '2026-12-31', payslip_id: payslip };
    const entryId = (await one(insertSql('person_entry', entry))).id!;
    await tx.execute(insertSql('cash_line', { ...at, branch_id: branchId, account_id: account, amount: '-500', way: 'upi', kind: 'staff_pay', on_date: '2026-12-31', staff_payment_id: payment }));
    await tx.execute(insertSql('bill_counter', { shop_id: shopId, branch_id: branchId, series: 'payslip', year: 2026, next_no: 2 }));
    await tx.execute(insertSql('bill_counter', { shop_id: shopId, branch_id: branchId, series: 'staff_payment', year: 2026, next_no: 2 }));
    return { person, payslip, payment, settled, entryId, account, rows: { stint, rate, mark, slip, line, settle, pay, part, entry } };
  });
}

describe('staff tables with row-level security', () => {
  let mine: Awaited<ReturnType<typeof seedPeople>>;
  let theirs: Awaited<ReturnType<typeof seedPeople>>;

  beforeEach(async () => {
    mine = await seedPeople(a.shopId, a.branchId);
    theirs = await seedPeople(b.shopId, b.branchId);
  });

  const run = (text: ReturnType<typeof sql>) => withShop(a.shopId, async (tx) => (await tx.execute(text)).rows);
  const refused = (text: ReturnType<typeof sql>) => rejectionText(run(text));

  it('shows only the current shop, and nothing with no shop set', async () => {
    for (const table of STAFF_TABLES) {
      expect((await run(sql.raw(`select shop_id from ${table}`))).map((r) => r.shop_id), table).toEqual([a.shopId]);
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it("inserts nothing as another shop, or pointing at another shop's rows", async () => {
    const { rows } = theirs;
    expect(await refused(personSql(b.shopId, b.branchId))).toMatch(/row-level security/);
    expect(await refused(insertSql('attendance', { ...rows.mark, day: '2026-12-02' }))).toMatch(/row-level security/);

    const m = mine.rows;
    const atThem: [string, ReturnType<typeof sql>][] = [
      ['a person in their branch', personSql(a.shopId, b.branchId)],
      ['a person with their login', personSql(a.shopId, a.branchId, b.ownerId)],
      ['a stretch of their person', insertSql('person_stint', { ...m.stint, person_id: theirs.person, from_day: '2027-01-01' })],
      ['a rate of their person', insertSql('pay_rate', { ...m.rate, person_id: theirs.person, from_day: '2027-01-01' })],
      ['a mark in their branch', insertSql('attendance', { ...m.mark, day: '2026-12-02', branch_id: b.branchId })],
      ['a payslip of their person', insertSql('payslip', { ...m.slip, number: 'X', person_id: theirs.person })],
      ['a line on their payslip', insertSql('payslip_line', { ...m.line, line_no: 2, payslip_id: theirs.payslip })],
      ['a correction of their payslip', insertSql('payslip_line', { ...m.line, line_no: 2, kind: 'correction', for_payslip_id: theirs.payslip })],
      ['a settling of their payslip', insertSql('pay_settled', { ...m.settle, payslip_id: theirs.payslip })],
      ['a payment to their person', insertSql('staff_payment', { ...m.pay, number: 'X', person_id: theirs.person })],
      ['a part of their payment', insertSql('staff_payment_part', { ...m.part, payment_id: theirs.payment })],
      ['a part from their account', insertSql('staff_payment_part', { ...m.part, way: 'card', account_id: theirs.account })],
      ['an entry of their person', insertSql('person_entry', { ...m.entry, person_id: theirs.person })],
      ['an entry for their payslip', insertSql('person_entry', { ...m.entry, payslip_id: theirs.payslip })],
      ['an entry for their payment', insertSql('person_entry', { ...m.entry, payment_id: theirs.payment })],
      ['an entry for their settling', insertSql('person_entry', { ...m.entry, settled_id: theirs.settled })],
      ['an undo of their entry', insertSql('person_entry', { ...m.entry, undoes: theirs.entryId })],
      ['a cash line of their payment', sql`insert into cash_line (shop_id, branch_id, period, amount, kind, on_date, actor_name, staff_payment_id)
        values (${a.shopId}, ${a.branchId}, 0, -1, 'staff_pay', '2026-12-31', 'Owner', ${theirs.payment})`],
    ];
    for (const [what, text] of atThem) expect(await refused(text), what).toMatch(/foreign key/);
  });

  it('keeps entries and lines unchangeable, and changes only the undo mark of a payslip, a settling or a payment', async () => {
    for (const table of ['person_entry', 'payslip_line', 'staff_payment_part']) {
      expect(await refused(sql.raw(`update ${table} set shop_id = shop_id`)), table).toMatch(/permission denied/);
    }
    for (const table of ['person_entry', 'payslip_line', 'staff_payment_part', 'payslip', 'pay_settled', 'staff_payment']) {
      expect(await refused(sql.raw(`delete from ${table}`)), table).toMatch(/permission denied/);
    }
    const frozen: [string, string[]][] = [
      ['payslip', ['shop_id', 'person_id', 'number', 'from_day', 'earned', 'rounding', 'total', 'taken_back', 'basis', 'actor_name']],
      ['pay_settled', ['shop_id', 'payslip_id', 'kind', 'amount', 'reason']],
      ['staff_payment', ['shop_id', 'person_id', 'number', 'paid_on', 'amount', 'to_advance', 'note']],
    ];
    for (const [table, columns] of frozen) {
      for (const column of columns) expect(await refused(sql.raw(`update ${table} set ${column} = ${column}`)), `${table}.${column}`).toMatch(/permission denied/);
    }
    await run(sql`update payslip set undone_at = now(), undone_reason = 'x', undone_by = ${a.ownerId}`);
    await run(sql`update pay_settled set undone_at = now(), undone_reason = 'x'`);
    await run(sql`update staff_payment set undone_at = now(), undone_reason = 'x'`);
  });

  it('changes and deletes a person and their marks, and keeps one that something refers to', async () => {
    expect(await refused(sql`delete from person where id = ${mine.person}`)).toMatch(/foreign key/);
    for (const table of ['person', 'person_stint', 'pay_rate', 'attendance']) {
      expect(await run(sql.raw(`update ${table} set shop_id = shop_id returning shop_id`)), table).toHaveLength(1);
    }
    expect(await run(sql`delete from attendance returning day`)).toHaveLength(1);

    const [{ id }] = (await run(personSql(a.shopId, a.branchId))) as { id: string }[];
    await run(insertSql('person_stint', { ...mine.rows.stint, person_id: id }));
    await run(insertSql('pay_rate', { ...mine.rows.rate, person_id: id }));
    await run(sql`delete from person where id = ${id}`);
    expect(await asSuperuser('select (select count(*) from person_stint where person_id = $1)::int + (select count(*) from pay_rate where person_id = $1)::int as n', [id])).toEqual([{ n: 0 }]);
  });

  it('gives a login to one person only, and keeps the person when the login is deleted', async () => {
    const login = await seedStaff(a.shopId, { userId: 'ravi', branchIds: [a.branchId] });
    const [{ id }] = (await run(personSql(a.shopId, a.branchId, login))) as { id: string }[];
    expect(await refused(personSql(a.shopId, a.branchId, login))).toMatch(/duplicate key/);
    await run(sql`delete from app_user where id = ${login}`);
    expect(await asSuperuser('select app_user_id, shop_id from person where id = $1', [id])).toEqual([{ app_user_id: null, shop_id: a.shopId }]);
  });

  it('keeps one live payslip per person and month', async () => {
    // Another part of the same month counts as that month.
    const second = () => insertSql('payslip', { ...mine.rows.slip, number: 'MN/PS2627/0002', from_day: '2026-12-21', taken_back: '0' });
    expect(await refused(second())).toMatch(/payslip_shop_person_month_key/);
    await run(insertSql('payslip', { ...mine.rows.slip, number: 'X/1', kind: 'daily', taken_back: '0' }));
    await run(insertSql('payslip', { ...mine.rows.slip, number: 'X/2', from_day: '2027-01-01', to_day: '2027-01-31', taken_back: '0' }));
    await run(insertSql('payslip', { ...mine.rows.slip, number: 'X/3', kind: 'correction', from_day: null, to_day: null, taken_back: '0' }));
    await run(sql`update payslip set undone_at = now() where id = ${mine.payslip}`);
    await run(second());
  });

  it('refuses figures and words that cannot be', async () => {
    const m = mine.rows;
    const slip = { ...m.slip, number: 'X/9', kind: 'daily', from_day: '2027-02-01', to_day: '2027-02-01' };
    const bad: [string, Record<string, unknown>, Record<string, unknown>[]][] = [
      ['person_stint', m.stint, [{ from_day: '2027-03-02', to_day: '2027-03-01' }]],
      ['pay_rate', { ...m.rate, from_day: '2027-03-01' }, [{ amount: '0' }, { amount: 'NaN' }, { kind: 'hourly' }, { days_off: '1.3' }, { days_off: '31.5' }, { days_off: '-1' }, { kind: 'daily', holidays_paid: false }, { holidays_paid: false }]],
      ['attendance', { ...m.mark, day: '2027-03-01' }, [{ mark: 'late' }]],
      ['payslip', slip, [{ kind: 'weekly' }, { kind: 'correction' }, { from_day: null }, { to_day: null }, { from_day: null, to_day: null }, { to_day: '2027-01-31' }, { total: '-1', taken_back: '0' }, { taken_back: '-1' }, { taken_back: '12000.01' }, { earned: '-1' }, { earned: 'NaN' }, { rounding: 'NaN' }]],
      ['payslip_line', { ...m.line, line_no: 9 }, [{ kind: 'bonus' }, { amount: '0' }, { amount: 'NaN' }, { kind: 'correction' }, { for_payslip_id: mine.payslip }]],
      ['pay_settled', m.settle, [{ kind: 'forgot' }, { amount: '0' }, { amount: 'NaN' }]],
      ['staff_payment', { ...m.pay, number: 'X/9' }, [{ kind: 'gift', to_advance: '0' }, { amount: '0', to_advance: '0' }, { amount: 'NaN', to_advance: '0' }, { to_advance: '501' }, { to_advance: '-1' }, { kind: 'advance' }, { kind: 'back' }]],
      ['staff_payment_part', { ...m.part, way: 'card' }, [{ way: 'cash' }, { account_id: null }, { amount: '0' }]],
      ['person_entry', m.entry, [{ kind: 'gift' }, { kind: 'opening_undone' }, { due: '0', advance: '0' }, { due: 'NaN' }, { advance: 'NaN' }]],
    ];
    for (const [table, row, changes] of bad) {
      for (const change of changes) expect(await refused(insertSql(table, { ...row, ...change })), `${table} ${JSON.stringify(change)}`).toMatch(/check constraint/);
    }
    const kinds = ['opening', ...['payslip', 'pay', 'advance', 'back', 'let_go', 'overpaid'].flatMap((k) => [k, `${k}_undone`])];
    for (const kind of kinds) await run(insertSql('person_entry', { ...m.entry, kind }));
    for (const kind of ['staff_pay_undone', 'staff_advance', 'staff_advance_undone', 'staff_back', 'staff_back_undone']) {
      await run(insertSql('cash_line', { shop_id: a.shopId, branch_id: a.branchId, period: 0, amount: '1', kind, on_date: '2026-12-31', actor_name: 'Owner' }));
    }
  });

  it('undoes an entry once', async () => {
    const undo = () => insertSql('person_entry', { ...mine.rows.entry, kind: 'payslip_undone', due: '-10000', advance: '2000', undoes: mine.entryId });
    await run(undo());
    expect(await refused(undo())).toMatch(/person_entry_shop_undoes_key/);
  });
});

// ─── The asset register ─────────────────────────────────────────────────────
const ASSET_TABLES = ['asset_category', 'asset', 'asset_counter', 'asset_step', 'asset_file', 'purchase_asset', 'asset_job', 'asset_sale'];

async function seedAssets(shopId: string, branchId: string) {
  return withShop(shopId, async (tx) => {
    const one = async (text: ReturnType<typeof sql>) => (await tx.execute(text)).rows[0] as Record<string, string>;
    const person = (await one(personSql(shopId, branchId))).id!;
    const [{ id: category }] = (await tx.execute(sql`select id from asset_category order by sort_order limit 1`)).rows as { id: string }[];
    const asset = { shop_id: shopId, branch_id: branchId, no: 1, name: 'Scale', category_id: category };
    const id = (await one(insertSql('asset', asset))).id!;
    await tx.execute(insertSql('asset_counter', { shop_id: shopId, last: 1 }));
    const step = { shop_id: shopId, asset_id: id, seq: 1, kind: 'state', on_day: '2026-12-01', from_state: 'shop', to_state: 'broken', actor_name: 'Owner' };
    await tx.execute(insertSql('asset_step', step));
    const file = { shop_id: shopId, asset_id: id, no: 1, name: 'x', type: 'application/pdf', bytes: Buffer.from('%PDF-'), size: 5 };
    await tx.execute(insertSql('asset_file', file));
    const supplier = (await one(insertSql('supplier', { shop_id: shopId, name: 'Fittings Co' }))).id!;
    const purchase = (await one(insertSql('purchase', { shop_id: shopId, branch_id: branchId, number: 'P/1', kind: 'assets', supplier_id: supplier, bill_state: 'later', bill_date: '2026-12-01', prices_with_gst: true, cost_with_gst: true, actor_name: 'Owner' }))).id!;
    const line = { shop_id: shopId, purchase_id: purchase, line_no: 1, name: 'Scale', how_many: 1, price: '10.00', gst_rate: '0' };
    await tx.execute(insertSql('purchase_asset', line));
    const job = { shop_id: shopId, asset_id: id, kind: 'repair', sent_on: '2026-12-01', actor_name: 'Owner' };
    const jobId = (await one(insertSql('asset_job', job))).id!;
    const sale = { shop_id: shopId, asset_id: id, branch_id: branchId, on_day: '2026-12-01', amount: '5.00', way: 'cash', actor_name: 'Owner' };
    await tx.execute(insertSql('asset_sale', sale));
    return { person, category, id, purchase, jobId, rows: { asset, step, file, line, job, sale } };
  });
}

describe('the asset tables with row-level security', () => {
  let mine: Awaited<ReturnType<typeof seedAssets>>;
  let theirs: Awaited<ReturnType<typeof seedAssets>>;

  beforeEach(async () => {
    mine = await seedAssets(a.shopId, a.branchId);
    theirs = await seedAssets(b.shopId, b.branchId);
  });

  const run = (text: ReturnType<typeof sql>) => withShop(a.shopId, async (tx) => (await tx.execute(text)).rows);
  const refused = (text: ReturnType<typeof sql>) => rejectionText(run(text));

  it('shows only the current shop, and nothing with no shop set', async () => {
    for (const table of ASSET_TABLES) {
      expect(new Set((await run(sql.raw(`select shop_id from ${table}`))).map((r) => r.shop_id)), table).toEqual(new Set([a.shopId]));
      expect(await rawAppQuery(`select * from ${table}`), table).toHaveLength(0);
    }
  });

  it("inserts nothing as another shop, or pointing at another shop's rows", async () => {
    const m = mine.rows;
    expect(await refused(insertSql('asset', { ...theirs.rows.asset, no: 2 }))).toMatch(/row-level security/);
    const atThem: [string, ReturnType<typeof sql>][] = [
      ['an asset in their branch', insertSql('asset', { ...m.asset, no: 2, branch_id: b.branchId })],
      ['an asset of their category', insertSql('asset', { ...m.asset, no: 2, category_id: theirs.category })],
      ['an asset with their person', insertSql('asset', { ...m.asset, no: 2, state: 'person', person_id: theirs.person })],
      ['a step of their asset', insertSql('asset_step', { ...m.step, asset_id: theirs.id, seq: 2 })],
      ['a step with their person', insertSql('asset_step', { ...m.step, seq: 2, to_state: 'person', person_id: theirs.person })],
      ['a step to their branch', insertSql('asset_step', { ...m.step, seq: 2, kind: 'branch', to_branch_id: b.branchId })],
      ['a file of their asset', insertSql('asset_file', { ...m.file, asset_id: theirs.id, no: 2 })],
      ['a line of their purchase', insertSql('purchase_asset', { ...m.line, purchase_id: theirs.purchase, line_no: 2 })],
      ['a job of their asset', insertSql('asset_job', { ...m.job, asset_id: theirs.id })],
      ['a sale of their asset', insertSql('asset_sale', { ...m.sale, asset_id: theirs.id })],
      ['a sale in their branch', insertSql('asset_sale', { ...m.sale, branch_id: b.branchId, undone_at: '2026-12-02' })],
    ];
    for (const [what, text] of atThem) expect(await refused(text), what).toMatch(/foreign key/);
  });

  it('never changes or removes a step, and keeps it when its author goes', async () => {
    expect(await refused(sql`update asset_step set note = 'x'`)).toMatch(/permission denied/);
    expect(await refused(sql`delete from asset_step`)).toMatch(/permission denied/);
    expect(await refused(sql`delete from asset where id = ${mine.id}`)).toMatch(/foreign key/);
    const login = await seedStaff(a.shopId, { userId: 'clerk', branchIds: [a.branchId] });
    await run(insertSql('asset_step', { ...mine.rows.step, seq: 2, actor: login }));
    await run(sql`delete from app_user where id = ${login}`);
    expect(await asSuperuser('select actor from asset_step where asset_id = $1 and seq = 2', [mine.id])).toEqual([{ actor: null }]);
  });

  it('changes only what closes a job, puts a price right or undoes a sale', async () => {
    for (const text of [
      sql`update purchase_asset set name = 'x'`, sql`update purchase_asset set how_many = 2`, sql`delete from purchase_asset`,
      sql`update asset_job set problem = 'x'`, sql`delete from asset_job`,
      sql`update asset_sale set amount = 1`, sql`delete from asset_sale`,
    ]) expect(await refused(text)).toMatch(/permission denied/);
    await run(sql`update purchase_asset set price = 11, gst_rate = 5`);
    await run(sql`update asset_job set back_on = '2026-12-02', done = 'x'`);
    await run(sql`update asset_sale set undone_at = now(), undone_reason = 'x'`);
  });

  it('refuses figures and words that cannot be', async () => {
    const m = mine.rows;
    const bad: [string, Record<string, unknown>, Record<string, unknown>[]][] = [
      ['purchase_asset', { ...m.line, line_no: 2 }, [{ how_many: 0 }, { how_many: 51 }, { price: '-1' }, { price: 'NaN' }, { gst_rate: '41' }]],
      ['asset_job', { ...m.job, kind: 'service' }, [{ kind: 'wash' }, { back_on: '2026-11-30' }]],
      ['asset_sale', { ...m.sale, undone_at: '2026-12-02' }, [{ amount: '0' }, { way: 'barter' }, { way: 'upi' }]],
      ['asset', { ...m.asset, no: 9 }, [{ state: 'sold' }, { state: 'person' }, { person_id: mine.person }, { service_months: 0 }, { service_months: 121 }, { condition: 'fine' }, { price: '-1' }, { price: 'NaN' }]],
      ['asset_step', { ...m.step, seq: 9 }, [{ kind: 'move' }, { to_state: 'sold' }, { to_state: 'person' }, { person_id: mine.person }, { to_state: 'gone' }, { why: 'sold' }, { to_state: 'gone', why: 'burnt' }, { kind: 'branch' }, { to_branch_id: a.branchId }]],
      ['asset_file', { ...m.file, no: 2 }, [{ no: 0 }, { no: 11 }, { type: 'image/gif' }]],
    ];
    for (const [table, row, changes] of bad) {
      for (const change of changes) expect(await refused(insertSql(table, { ...row, ...change })), `${table} ${JSON.stringify(change)}`).toMatch(/check constraint/);
    }
    expect(await refused(insertSql('asset', m.asset))).toMatch(/asset_shop_no_key/);
    expect(await refused(insertSql('asset_step', m.step))).toMatch(/duplicate key/);
  });
});
