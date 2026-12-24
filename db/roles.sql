-- Runs once, when the compose volume is first created. Local development passwords only.
-- Cluster-level objects: login roles and role memberships. Table grants live in migrations.

create role vyom_owner    login password 'vyom_owner_dev';
create role vyom_app      login password 'vyom_app_dev'      nobypassrls;
create role vyom_auth     login password 'vyom_auth_dev'     nobypassrls;
create role vyom_platform login password 'vyom_platform_dev' nobypassrls;

alter database vyom owner to vyom_owner;

-- Access to auth tables is a deliberate switch (set role), never inherited.
grant vyom_auth to vyom_app, vyom_platform, vyom_owner with inherit false, set true;
