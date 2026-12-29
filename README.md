# Vyom API

The backend for Vyom, a multi-shop store-management product. It is a Fastify app in TypeScript that talks to PostgreSQL through Drizzle and Better Auth. Each shop's data is kept apart by PostgreSQL row-level security, and every shop route gets its shop from the signed-in session, never from the request.

The browser never calls this API directly. The Next.js app in `vyom-ui` forwards `/api/*` here and sets the proxy headers described below.

## Requirements

- Node.js 24 or later. The code runs directly with Node's type stripping, so there is no build step.
- pnpm 11. The image pins 11.9.0, the version this repo is installed with.
- Docker, for the local PostgreSQL database and for the image.

## Setup from a fresh clone

```sh
pnpm install
cp .env.example .env        # local development values; they match compose.yaml and db/roles.sql
pnpm db:up                  # PostgreSQL 17 on 127.0.0.1:54329, with the four roles created on first start
pnpm db:migrate             # applies drizzle/*.sql as the owner role
pnpm create-platform-admin you@example.com "Your Name"   # prompts for a password twice, hidden
pnpm dev                    # http://localhost:4000, restarts on change
```

`pnpm start` runs the same server without watching for changes.

## Environment variables

Every variable is read once at start-up by `src/config.ts`. A missing or invalid one stops the process and names the variable, never its value.

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Connection string for the `vyom_app` role, used by shop routes. |
| `AUTH_DATABASE_URL` | yes | Connection string for the `vyom_auth` role, used for login rows and sessions. |
| `PLATFORM_DATABASE_URL` | yes | Connection string for the `vyom_platform` role, used by platform admin routes. |
| `MIGRATION_DATABASE_URL` | yes | Connection string for the `vyom_owner` role. Only migrations and the admin script use it. |
| `PROXY_SECRET` | yes | At least 32 characters. The Next.js proxy sends it in `x-proxy-secret`. Every route except `GET /health` rejects a request without it. |
| `BETTER_AUTH_SECRET` | yes | At least 32 characters. Signs Better Auth's session cookies. |
| `PORT` | no | Listening port. Defaults to `4000`. |
| `NODE_ENV` | no | `development`, `test` or `production`. Defaults to `development`. In `production` the session cookie is marked `Secure`. |
| `APP_POOL_MAX` | no | Connections the shop pool (`vyom_app`) may open per API process. Defaults to `20`. |
| `AUTH_POOL_MAX` | no | Connections the auth pool (`vyom_auth`) may open per process. Defaults to `10`. |
| `PLATFORM_POOL_MAX` | no | Connections the platform pool (`vyom_platform`) may open per process. Defaults to `5`. |
| `SHOP_POOL_MAX` | no | How many of the shop pool's connections one shop may hold at once. Defaults to `5`, and must be below `APP_POOL_MAX`. A call past that waits up to 5 seconds, then answers `BUSY`. |
| `ANTHROPIC_API_KEY` | no | Turns on Vyom AI. A key from the [Claude Console](https://platform.claude.com). Without it, everything else works and Vyom AI says that it isn't set up. |

The database URLs must not carry `options`, `lock_timeout`, `statement_timeout` or `idle_in_transaction_session_timeout` parameters: the pools set those time limits, and a URL parameter would replace them. The migration URL is exempt.

Generate the secrets with `openssl rand -base64 48`. Never commit `.env`, and never put real values in the image.

In `production`, the start-up check also refuses the development values published in `.env.example` (the two secrets and the four development database passwords). It names the variables that hold them, never the values. Set your own values before the first production start.

## Database roles

Four roles keep each kind of access separate. `db/roles.sql` creates them the first time the compose volume starts.

- **`vyom_owner`** owns the database and its tables. It runs migrations and the admin script. The server never connects as this role, so a bug in a route cannot change the schema.
- **`vyom_app`** serves shop routes. It is not a superuser and cannot bypass row-level security. Its grants are column-level where the shop must not change a value (for example `role`, `user_id` and `shop_id` on `app_user`). Each transaction calls `withShop`, which sets the current shop, and the policies compare every row against it. With no shop set, nothing matches.
- **`vyom_auth`** is the only role with access to Better Auth's tables. The app and platform roles can switch to it with `SET ROLE` inside a single transaction, and only in `asAuth`. Login rows and the login change, and the log entry for it, commit or roll back together.
- **`vyom_platform`** serves platform admin routes, which work across shops. It has no direct access to Better Auth's tables.

Splitting the roles means a shop route can never read or change login data directly, and a platform admin's session is refused by shop routes.

## Migrations

```sh
pnpm db:migrate             # apply pending migrations (uses MIGRATION_DATABASE_URL)
pnpm db:generate            # after changing src/db/schema.ts: write the next migration with drizzle-kit
```

Migrations under `drizzle/` are applied in order and recorded in `drizzle.__drizzle_migrations`. `0001` and `0002` are hand-written. They hold the row-level policies, the grants and the foreign keys that drizzle-kit cannot express, so do not regenerate over them. `db:generate` only adds new migrations.

Stop the API before running `pnpm db:migrate`, and start the new version afterwards. A migration locks shop tables until it commits, and an old version would create a shop without its settings, since the starter rows are written only by the new code.

### Changing data in a migration

Row-level security applies to the migration role too: `shop` and the shop-owned tables are forced, so the owner sees no rows through them. An `UPDATE` or `INSERT ... SELECT` over those tables then matches nothing and reports no error. Such a migration must:

1. `ALTER TABLE ... NO FORCE ROW LEVEL SECURITY` on the table it reads or writes.
2. Check that the lift took effect, and raise if it did not:

   ```sql
   DO $$
   BEGIN
     IF row_security_active('shop') THEN
       RAISE EXCEPTION 'row-level security still applies to shop';
     END IF;
   END $$;
   ```

3. Make the change.
4. Check the row count, and `RAISE EXCEPTION` if it is not what was expected, so the migration rolls back.
5. `ALTER TABLE ... FORCE ROW LEVEL SECURITY` again.

All five steps run in one transaction. `drizzle/0004_*.sql` is the example: it gives every existing shop its settings, units and reasons.

Why step 2 is needed and a count alone is not enough: if row-level security still hid the shops, the count of shops and the count of settings would both be 0, match, and the migration would pass having written nothing. `row_security_active` says whether the rows could be seen; the count says whether the change was written.

Backups must use a role that bypasses row-level security (for example a superuser, or a role with `BYPASSRLS`), or they will silently leave out every shop's rows.

## Updating an installation

Do these steps in this order, on every database the API uses:

1. Stop the running API, so nothing is saved after the backup.
2. Back up the database, with a role that bypasses row-level security (see above). For the local compose database:

   ```sh
   docker compose exec -T postgres pg_dump -U postgres -Fc vyom > ~/vyom-backup-$(date +%F-%H%M).dump
   ```

3. Run the migrations:

   ```sh
   pnpm db:migrate
   ```

   If the migration fails, nothing in the database was changed. Find the cause and run it again. The old version still works with this database, if you kept a copy of it.

4. Start the new version of the API, then check that it answers:

   ```sh
   curl http://127.0.0.1:4000/health
   ```

5. Stop the UI if it is running, then build and start it, in `vyom-ui`:

   ```sh
   pnpm build
   pnpm start
   ```

6. Check staff rights. Open Settings, Staff, and check each person's rights. Choose Storekeeper again for storekeepers: the role no longer includes the purchase price. Selling and udhaar have their own rights, and people you already have keep only the rights they had: tick for each person what they may do under Billing and Customers, including the new udhaar rights Give udhaar, Receive udhaar payments and Manage udhaar.

To go back to the backup in the local compose database, stop the API, then run the commands below. The first one **deletes the present database**, so restore the backup under another name first to see that it is good.

```sh
docker compose exec -T postgres psql -U postgres -d postgres -c "drop database vyom" -c "create database vyom owner vyom_owner"
docker compose exec -T postgres pg_restore -U postgres --exit-on-error -d vyom < ~/vyom-backup-<date>.dump
```

Why this order: the migration changes shop data and locks the shop tables until it commits. An old version still serving requests would create shops without their settings, because only the new code writes those rows. The new version reads tables that the migration creates, so starting it first makes its product and stock routes fail.

Migration `0003` creates the products and stock tables. `0004` gives every existing shop the "Any shop" starter list: its settings, units and stock reasons. It also adds the grants, row-level security and policies for the new tables. To existing data it only adds rows. `0005` adds the unit name to stock records.

### Updating to part 2a: selling

Part 2a adds billing, customers and udhaar. Its migrations are `0006` to `0008`, which follow `0005`. Follow the steps above: stop the API, back up, run `pnpm db:migrate`, start the new API, then the new UI. `0006` creates the tables for customers and bills and adds the new columns, `0007` adds their grants and row-level security, and `0008` adds indexes. Rows you already have keep their meaning: they only get the starting values of the new columns.

Then, the Owner:

- ticks the new udhaar rights for existing staff (step 6);
- chooses the GST scheme, Regular or Composition, for each branch that has a GSTIN, in the branch's form in Settings. Every branch starts as Regular;
- looks at the new settings, under Billing in Stock settings. Their starting values are in the table below.

### Updating to part 2b: returns and loyalty

Part 2b adds returns, exchanges and loyalty. Its migrations are `0009` to `0015`, which follow `0008`. The same steps apply: stop the API and the UI, back up, run `pnpm db:migrate`, start the new API, then build and start the new UI. `0009`, `0011`, `0012`, `0013` and `0015` add the tables and columns, and `0010` and `0014` add their grants and row-level security. Rows you already have keep their meaning: they only get the starting values of the new columns. Earlier bills can be returned, exchanged and cancelled like new ones, but they earn no points.

Then, the Owner:

- ticks the new rights for existing staff, in Settings, Staff: **Take returns and exchanges** (an exchange also needs Create bills), **Return outside the rules**, **Redeem loyalty points** and **Loyalty programme setup**. Nobody gets them by the update itself;
- sets the return rules, under Returns in Settings. Until then the shop takes goods back by money, exchange or credit, with no time limit;
- unticks **Can be returned** for products the shop does not take back. Every product starts ticked, and the import has a column for it;
- switches loyalty on, under Loyalty in Settings, if the shop wants it. It starts off, and nothing about points shows until then.

Not covered: returns of goods without a Vyom bill, returns at another branch than the one that sold them, loose pieces of a line sold as whole packs, undoing a return (make a new bill), paper vouchers, points that expire, customer levels, entering old points by hand, SMS, and returns to suppliers. Making a bill, a return or an exchange needs the connection.

### Updating to part 3a: cash book and expenses

Part 3a adds the cash book (a drawer for each branch, bank accounts for the shop, counting) and expenses. Its migrations are `0016` and `0017`, which follow `0015`. The same steps apply: stop the API and the UI, back up, run `pnpm db:migrate`, start the new API, then build and start the new UI. `0016` creates the tables and columns, and `0017` adds their grants and row-level security, gives every shop one bank account named "Bank" and a list of expense categories, and changes the old Cashier role (below). No cash book entry is made for anything saved before the update: the book starts from each drawer's first count and each account's first check.

**Rights that take effect with the update.** Check every person's rights before they use the new screens, in Settings, Staff:

- Cash book and expense rights that people already hold, for example through a ready-made role, start to count with the update.
- The update takes **View cash book** from staff who hold exactly the rights of the old Cashier role, so that whoever counts the drawer does not see beforehand what should be in it. Anyone whose rights differ from that role keeps what they had.
- **Bank accounts** (balances, bank lines and checking against the bank) is new, and only the Owner has it until it is ticked.

Then, the Owner, or someone given these rights:

- counts the drawer of each branch, in Cash book. The first count starts the drawer;
- types each account's balance as the bank shows it (Check against the bank). The first check starts the account;
- adds or renames accounts under Bank accounts in Settings, if the shop has more than one, and chooses in each branch's form where its UPI and card money goes. Until then every branch uses "Bank".

An account can be put away only when no branch uses it and it holds no money.

Not covered: suppliers and purchases, salaries, dashboards and exports, and reopening a count. Counting, expenses and cash book entries need the connection.

### Updating to part 3b: suppliers and purchases

Part 3b adds suppliers, purchases, goods made here, payments to suppliers and returns to them. Its migrations are `0018` to `0020`, which follow `0017`. The same steps apply: stop the API and the UI, **back up the database first**, run `pnpm db:migrate`, start the new API, then build and start the new UI.

What the update does to data you already have: the stock on hand becomes deliveries at each product's present cost price. A product without a cost price has no cost there.

Then, the Owner:

- gives each Storekeeper their role again, in Settings, Staff, so that they can record deliveries;
- checks what Admins and Managers hold. The rights to suppliers and purchases that they already have, for example through a ready-made role, count from now on;
- asks the accountant to confirm how GST is counted in the cost of goods: without GST in a branch that charges it (it has a GSTIN and the Regular scheme), with GST in all others.

### Updating to part 4: staff

Part 4 adds people, attendance, pay, payslips and advances. Its migrations are `0021` to `0023`, which follow `0020`. The same steps apply: stop the API and the UI, **back up the database first**, run `pnpm db:migrate`, start the new API, then build and start the new UI.

The update adds nobody and changes no figure. In Settings, "Staff" is now called "Logins and roles"; "Staff" in the menu is the new part.

Then, the Owner, or someone given these rights:

- checks what everyone holds, in Settings, Logins and roles. Attendance and pay rights that people already have, for example through a ready-made role, count from now on. Ready-made Admins and Managers can mark attendance; pay and advances stay with the Owner until given to someone;
- adds the people in Staff, People, by hand or from a login. "Pay counts from" is the day from which Vyom works out their pay; what was open before it is typed once under "Open from before Vyom";
- decides whether staff see their own attendance and pay (Settings, Shop). It starts switched on, and works for logins linked to a person.

**Don't enter the same pay twice.** Paying someone in Staff writes the cash book line by itself. The expense category "Salaries and wages" stays for shops that don't use this part.

Not covered: hourly pay, shifts and clocking in, yearly leave balances, PF, ESI and tax worked out by Vyom (enter them as deductions).

### Updating to part 5a: profit, dashboard and reports

Part 5a adds the Dashboard, the Reports with Excel files, the GST set for the accountant and the activity log (Settings, Activity). Its migration is `0024`, which follows `0023`. The same steps apply: stop the API and the UI, **back up the database first**, run `pnpm db:migrate`, start the new API, then build and start the new UI. The new API doesn't work on a database without `0024`.

The update changes no stored amount. It notes on each expense whether its branch charges GST now, and gives the log entries about pay a kind of their own, so that only people who may see pay read them.

Then, the Owner:

- checks what everyone holds, in Settings, Logins and roles. Rights to the dashboard, profit, reports, Excel files and the activity log that people already have count from now on. A ready-made Manager can open the sales, stock, customer, supplier, cash book and GST reports, download them and read the log, but doesn't see the Dashboard or profit;
- knows what some rights give away. Who sees profit, or what is owed to suppliers, can work out cost prices. Who sees the cash book or its reports sees what staff were paid from the drawer, without a name;
- sets "Covers __ months" on expenses such as insurance, so that their cost is spread;
- asks the accountant the questions below.

A figure of a past month can change: when a bill is cancelled, a purchase price is corrected, or a supplier doesn't give back all that returned goods were worth.

**What to ask the accountant** about the GST set (Reports, GST):

1. Are the layout of the eleven sheets and the limit of 1,00,000 right?
2. Which GST on purchases and expenses can be claimed? In a branch that charges GST, Vyom doesn't count the GST typed on an expense as a cost.
3. Sales above the limit to another state, to customers without a GSTIN, are in the grouped rows and also one by one. Should they be in one place only?
4. Purchases and expenses go by the GSTIN the branch has today, also from before it had one. Do those count? Do purchases without a bill, or from a supplier without a GSTIN?
5. Goods returned to a supplier are listed at their full worth, also when they were replaced or less was given back. Is that right?
6. A purchase cancelled, or a supplier return undone, after its month disappears from that month. Is that acceptable?
7. Does a customer's return after 30 November of the following year still lower the tax? Vyom takes it off.

Not covered: files for the GST portal, budgets and reports by email.

### Updating to part 5b: consumables and assets

Part 5b adds **Consumables** (products marked "For own use, not for sale") and **Assets** (the things the shop keeps). Its migrations are `0025` and `0026`, which follow `0024`.

The shop can't be used from step 1 until step 5 is done. The migration itself is short: about 1 second on a developer's machine with 164,000 test bills. If a step fails, or to go back, see "Updating an installation" above. In this order:

1. Stop the running API and the running UI. Before that, note last month's figures on the Dashboard, to compare afterwards.
2. **Back up the database**:

   ```sh
   docker compose exec -T postgres pg_dump -U postgres -Fc vyom > ~/vyom-backup-$(date +%F-%H%M).dump
   ```

3. In `vyom-api`, run `pnpm db:migrate`. Running it a second time changes nothing.
4. Start the new API with `pnpm start`, then check `curl http://127.0.0.1:4000/health`.
5. In `vyom-ui`, run `pnpm build`, then `pnpm start`.

To check that it worked: the health check answers `{"status":"ok"}`, the menu has **Consumables** and **Assets** (on a phone, under More), and earlier months show the figures you noted.

What the update does to data you already have: the ready-made reason **Used in the shop** becomes a use, if it still has that name and isn't a loss. **From now on, stock taken out with it lowers profit** and can be put back. What was taken out before the update stays as it was. A renamed one stays not counted; to change that, edit it in Settings, Products, under the reasons, and choose Used in the shop. The shop also gets a list of asset categories. No stored amount changes.

Then, the Owner:

- checks what everyone holds, in Settings, Logins and roles. Consumables and assets rights that people already have count from now on: a ready-made Admin gets all of them, a Manager all but removing, and a Storekeeper can see assets, and see, use, put back and count consumables. Nobody gains or loses a right by the update;
- knows that someone who may see Stock but not Consumables **doesn't see a product once it is marked for own use**. For such products the Consumables rights replace the Stock and Items rights, also in reports, on the Dashboard and in the activity log. One exception: a saved purchase names all its lines to whoever may open it;
- asks the accountant: a shop with a GSTIN may owe GST when it sells an asset. Vyom makes no tax invoice for it. How should it be billed and declared? The GST set has a new sheet, "Assets sold".

**A count typed wrong.** On the same day, count again with the right number, in one step: lowering it a second time books the rest as used. From the next day on, a count that was too low is still put right by counting again. A count that was too high is different: counting again books the difference as used, which lowers profit although those goods never existed. Open the item, **Put back** that use, then **Take out** the same amount with a reason that isn't counted, such as Correction. If the wrong count had only put earlier uses back (the item's History shows them as Put back), leave that: the new use replaces them.

**Assets.** Selling one, or recording a repair or service or its cost, always counts for the branch the asset is in, also when another is chosen; cash goes into or comes out of that branch's drawer. A purchase of assets can be cancelled like a purchase of goods, but not while one of its assets is with a person, away for repair or sold. An asset with no history, repair or file is then removed; any other is kept as gone, "purchase cancelled". What was already paid stays on the supplier's account.

Not covered: yearly depreciation, interest and EMI plans, recipes or raw materials, requests for supplies, and bringing in assets from a file.

### Updating to Vyom AI

Vyom AI is an assistant inside Vyom that answers questions about the shop, using Claude by Anthropic. Its migration is `0027`, which follows `0026`.

1. Make an API key in the [Claude Console](https://platform.claude.com) and add it to `.env` in `vyom-api` as `ANTHROPIC_API_KEY=...`. Set a monthly spend limit there as well.
2. Follow "Updating an installation" above: stop, back up, run `pnpm db:migrate`, start the new API, then build and start the new UI.

**Who may use it.** The Owner, and people with exactly the ready-made Admin rights, get **Use Vyom AI** with the update. For anyone else, tick it in Settings, Logins and roles. It shows a person only what their other rights show them.

**What leaves the shop.** The question, the earlier messages of that chat, the shop's name and branches, and the figures looked up for the answer go to Anthropic, including names of products, customers and staff. Phone numbers, addresses, birthdays and anniversaries are taken out of what is looked up, and so are Indian mobile numbers written into names and notes. A landline in a note, and whatever a person types into the chat, are sent as they are.

**What it costs.** Every question is billed to the key. The model is Claude Sonnet 5.6 ($2 per million tokens read, $10 per million written); it is one line, `MODEL`, in `src/ai.ts`. A person may ask 30 questions a day, by the shop's date (`AI_DAILY` in `src/shared/ai-schemas.ts`). One that Claude couldn't answer at all doesn't count.

It only reads: it can't make a bill or change anything. Chats are kept until the person deletes them, and only that person can open them. If Claude's safety check stops a question, another Claude model is tried (`fallbacks` in `src/ai.ts`).

## Shop settings and limits

`GET /shop/settings` reads a shop's settings, and `PATCH /shop/settings` changes them. It needs `loyalty.settings` for the loyalty settings and `store.settings` for all others. The start values below are those of "Any shop". Other starter lists differ in the three switches and in the warning days (`expiringSoonDays`).

| Setting | Meaning | Start |
|---|---|---|
| `usesOptions` | Offer sizes, colours and other options in the product form | on |
| `usesExpiry` | Offer expiry tracking | on |
| `usesPacks` | Offer packs sold by the piece | on |
| `pricesIncludeGst` | Whether a selling price includes GST | on |
| `lowStockLevel` | Level for products that set none | 5 |
| `expiringSoonDays` | How many days early the expiry warning starts | 7 |
| `sellWithoutStock` | Sell what the stock does not show, and record it as sold without stock. Off: such a bill is refused | on |
| `showTiles` | Show product tiles on the billing screen | on |
| `roundBills` | Round a bill to the nearest rupee | on |
| `receiptFooter` | A line at the bottom of receipts | empty |
| `returnMoney` | Give money back for returned goods | on |
| `returnExchange` | Exchange goods | on |
| `returnCredit` | Keep the value as credit for next time | on |
| `returnDays` | Days after the sale in which goods come back, 1 to 365 | no limit |
| `loyaltyEnabled` | Points and the birthday and anniversary offer | off |
| `earnPoints`, `earnPer` | Points for every full amount of a bill | 1 for every 100 |
| `pointsPerRupee` | Points that are worth 1 rupee | 10 |
| `minPoints` | Fewest points that can be used | 100 |
| `offerPercent`, `offerCap` | Birthday and anniversary offer: percent off, and at most. 0% switches it off | 10%, at most 200 |
| `staffSeeOwn` | Staff with a linked login see their own attendance and pay | on |

With all three of `returnMoney`, `returnExchange` and `returnCredit` off, the shop takes nothing back.

A switch only hides its section of the product form. A product already using that feature keeps it. Turning expiry off also hides the Expiring tile on the Stock screen.

Limits:

- **Connections per shop:** `SHOP_POOL_MAX`, which is 5 by default, out of the `APP_POOL_MAX` of 20 in each API process. A request that finds all of its shop's connections in use waits up to 5 seconds, then gets `BUSY`.
- **Import file:** at most 2,000 rows and 1 MB (1,000,000 bytes). A file with one bad row creates nothing, so send a corrected file again.
- **Product photo:** PNG, JPEG or WebP, at most 100 KB (102,400 bytes). The request body is capped at 112,640 bytes.

## Preparing a new production database

Use PostgreSQL 17, the version in `compose.yaml`. Connect as a superuser and create the roles with passwords of your own. Do not reuse the development passwords. These statements follow `db/roles.sql`:

```sql
create role vyom_owner    login password '<owner password>';
create role vyom_app      login password '<app password>'      nobypassrls;
create role vyom_auth     login password '<auth password>'     nobypassrls;
create role vyom_platform login password '<platform password>' nobypassrls;

create database vyom;
alter database vyom owner to vyom_owner;

-- Access to the auth tables is a deliberate switch (SET ROLE), never inherited.
grant vyom_auth to vyom_app, vyom_platform, vyom_owner with inherit false, set true;
```

The roles must exist before the first migration, because `drizzle/0001` grants table access to them. Then point the four connection strings at this database and run `pnpm db:migrate` with `MIGRATION_DATABASE_URL`.

`db/roles.sql` holds development passwords only. The compose database runs it once, on an empty volume. Do not run it against a production database.

## Creating the first platform admin

```sh
pnpm create-platform-admin you@example.com "Your Name"
```

The password is typed twice with echo off. When standard input is not a terminal, the script reads one line of it instead, which suits automation. The email is lower-cased. Platform admins are created only by this script, because only the owner role may write `platform_admin`. If the address already exists, the script says so and names the reset command below.

## Resetting a platform admin's password, or locking out a leaked login

```sh
pnpm create-platform-admin --reset you@example.com
```

The new password is typed twice with echo off, or piped in as one line. In one transaction the script sets the new password, ends every session that admin has, and writes a `platform_log` entry. An address that is not a platform admin is refused before anything is asked, and nothing changes.

- **Forgotten password:** run the reset and choose a new password.
- **Leaked login:** run the reset with a new password nobody else has. The old password stops working and every session of that admin ends at once. Then check the `platform_log` for any action the leaked login took.

## Running tests

```sh
pnpm db:up                  # the tests need the compose database
pnpm test                   # the whole suite, against real PostgreSQL
pnpm typecheck
```

Each Vitest worker gets its own database, `vyom_test_<pool id>` (two runs at once need a prefix each: `TEST_DB_PREFIX=vyom_test_b pnpm test`), which `test/setup.ts` drops and recreates for every test file, using the compose superuser. Those databases are never the development database. The isolation tests are in `test/isolation-db.test.ts` (the database rules) and `test/isolation-http.test.ts` (every shop route, over HTTP).

## Building and running the image

```sh
docker build -t vyom-api .
docker run --rm -p 4000:4000 --env-file /path/to/production.env vyom-api
```

The image is `node:24-slim`. It has only production dependencies: `.pnpmfile.cjs` drops better-auth's optional dev peers (vitest, drizzle-kit), so pnpm does not install them. It runs as the `node` user, and starts `node src/server.ts` as PID 1, so SIGTERM triggers a clean shutdown. `.dockerignore` keeps `.env`, `.git`, `.superpowers`, `docs`, tests and `node_modules` out of the build.

Inside a container, `localhost` is the container itself. Point the database URLs at a host name the container can reach, such as `host.docker.internal` on Docker Desktop, or put the container on the compose network and use the service name `postgres`.

The same image runs the migrations and the admin script:

```sh
docker run --rm --env-file /path/to/production.env vyom-api node scripts/migrate.ts
docker run --rm -it --env-file /path/to/production.env vyom-api node scripts/create-platform-admin.ts you@example.com "Your Name"
```

Use `-it` so the password is typed with echo off. Without a terminal, pipe the password in with `-i` instead.

## Deploying

Deploy the API before the UI. Keep each API release compatible with the UI release before it, so the UI can be rolled out after the API without a break.

Production runs on Cloud Run and Neon. The steps are in `deploy/README.md`.

## How requests reach the API

- Every call needs `x-proxy-secret` set to `PROXY_SECRET`. `GET /health` is the only exception.
- The proxy must overwrite `x-client-ip` with the client address reported by the hosting edge, so a value the browser sent never reaches the API. The API uses the header only when the secret is correct, and otherwise uses the socket address.
- A wrong `PROXY_SECRET` gets `BAD_PROXY_SECRET` (403). A call with no secret at all gets `UNAUTHENTICATED` (401). The proxy's own log names the cause.
- Database waits are limited: a lock wait stops after 5 s, a statement after 15 s, an idle transaction after 15 s, and getting a connection after 5 s. A request that hits one of these gets `BUSY` (503). So does one whose connection Postgres ends (`57P01` to `57P03`, class `08`). Scripts make their own connections and have none of these limits.
- A runtime database URL (`DATABASE_URL`, `AUTH_DATABASE_URL`, `PLATFORM_DATABASE_URL`) with an `options` parameter is refused at start-up, because it would replace the time limits. The message names the variable only.
- Each request's log lines carry `clientIp`: the address the proxy reported when the secret is correct, and the socket's address otherwise. They carry the path, never the query string, cookies, secrets or bodies.
- Login and password-change rate limits are kept in memory, per process. Each API instance counts separately, and a restart clears them. Move them to a shared store before running more than one instance.

## Adding a shop route

1. Declare the route with `config: { access: 'shop' }`. A route with no `access` setting is refused at start-up.
2. Read the shop from `req.shop.shopId`. Do database work inside `withShop(shopId, ...)` only.
3. Check access with `requirePermission` or `requireOwner`. For a route that needs a branch, declare `config: { access: 'shop', branch: true }`. The guard then sets `req.branchId` from the `X-Branch-Id` header, trusted only when it is one of the user's active branches. Writes go through `shopWrite`, `branchWrite` or `adminWrite` in `src/auth/shop-write.ts`.
4. Add cases for the route to `CASES` in `test/isolation-http.test.ts`. The suite fails until every shop route has a case, and fails again when a case has no route.
   - An id in the path: the case sends another shop's id there, and the test checks that it is refused exactly like an unknown id. The coverage test enforces that every route with an id in its path has such a case.
   - An id in the body (for example `branchIds`) or in `X-Branch-Id`: the coverage test does not see these. Write a case by hand that puts another shop's id there, and set `victim` so the refusal is compared with an unknown id.
   - Archive and delete routes on people need a case for another shop's Staff member and another shop's Owner.
   - Where the route is open to staff, run the case as a staff manager as well as the Owner.

## Layout

- `src/app.ts`: builds the Fastify app, with the security hooks, error mapping and route registration.
- `src/routes/`: one module per area (`auth`, `me`, `shop`, `settings`, `lists`, `branches`, `staff`, `products`, `stock`, `import`, `billing`, `bills`, `returns`, `customers`, `cashbook`, `expenses`, `ai`, `platform`, `public`).
- `src/auth/`: the session guard, login and password handling, and the rate limits.
- `src/db/`: the connection pools, `withShop`, `withPlatform`, `asAuth`, and the schema.
- `src/shared/`: validation schemas, permissions and error codes. Code both the API and the UI need lives here.
- `scripts/`: migrations and the platform admin script.
- `drizzle/`: migrations. `db/roles.sql`: the roles. `compose.yaml`: the local database.
