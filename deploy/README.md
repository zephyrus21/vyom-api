# Deploy: Cloud Run + Neon, both in Singapore

The API runs on Cloud Run in `asia-southeast1`, next to a Neon PostgreSQL 18 database (project `vyom-api`) in `aws-ap-southeast-1`. The `make` targets use the gcloud configuration named `personal`; override with `make deploy GCLOUD_CONFIG=... GCP_PROJECT=...`.

## One-time setup

1. **Neon.** Create a PostgreSQL 18 project in Singapore. In its SQL editor, create the four roles and the database, with your own passwords. Do not create the roles in the console: those can bypass row-level security, which would break the separation between shops.

   ```sql
   create role vyom_owner    login password '<owner password>'    nobypassrls;
   create role vyom_app      login password '<app password>'      nobypassrls;
   create role vyom_auth     login password '<auth password>'     nobypassrls;
   create role vyom_platform login password '<platform password>' nobypassrls;
   grant vyom_auth to vyom_app, vyom_platform, vyom_owner with inherit false, set true;
   grant vyom_owner to current_user with inherit true, set true;
   create database vyom owner vyom_owner;
   ```

2. **Settings.** Create `.env.production` (gitignored, never uploaded) with the variables of `.env.example`, `NODE_ENV=production` and new secrets. Leave out `PORT`: Cloud Run sets it. Use Neon's **direct** host, without `-pooler`, because the pools send their time limits as start-up options and Neon's pooler refuses those: `postgres://vyom_app:<password>@ep-<endpoint>.ap-southeast-1.aws.neon.tech/vyom?sslmode=verify-full`.
3. **Google Cloud.** Run `make gcp-setup` on a project with billing enabled.
4. **First release.** Run `make migrate-prod`, `make deploy`, then `make deploy-health`.
5. **First admin.** Run `node --env-file=.env.production scripts/create-platform-admin.ts you@example.com "Your Name"`.

The UI needs the URL from `make deploy-url` as `API_URL`, and the same `PROXY_SECRET`.

## Updating

- **No new migration:** `make deploy`.
- **With a migration:** `make close`, back up (a Neon branch or snapshot, or `pg_dump` as Neon's own admin role, which bypasses row-level security), `make migrate-prod`, then `make deploy`, which opens the API again.

`make deploy-logs` shows the last 50 log lines. `make deploy MIN_INSTANCES=1` keeps one instance warm, which costs more; without it the first request after a quiet time is slow.
