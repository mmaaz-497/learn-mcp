-- Step 07: the tenant catalog.
--
-- One row per company that is NOT on the default shared tier. It says which
-- tier the company is on and which Hyperdrive binding reaches its business
-- database. A company with no row here is on the shared tier.
--
-- Why in D1 and not in Neon: the tenant router must know a company's tier
-- BEFORE it can pick a Neon database, so the catalog cannot live inside one of
-- the databases it chooses between. It is routing data about the company, not
-- business data, and it is read in the same query that re-checks membership
-- and role on every request (see src/tenant.ts). No sales data goes in D1.
create table "tenant" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  -- The name of a Hyperdrive binding in wrangler.jsonc. The router checks it
  -- against the bindings it knows and refuses anything else (fails closed).
  "db_binding" text not null default 'HYPERDRIVE',
  "created_at" text not null default (datetime('now'))
);
