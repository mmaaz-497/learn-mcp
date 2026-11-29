-- Step 06, migration 5: ROW-LEVEL SECURITY.
--
-- Until now, every company's rows stayed apart because every query we wrote
-- remembered to filter on org_id. That holds until the first bug. From here
-- the database enforces it too, so a missing WHERE clause returns nothing
-- instead of another company's orders.
--
-- How it works:
--
--   ENABLE  turns policies on for the table.
--   FORCE   applies them to the table's OWNER as well. Without FORCE, the
--           owner silently skips every policy, which is exactly the role that
--           runs migrations and seeds.
--   USING       decides which existing rows a SELECT, UPDATE or DELETE can see.
--   WITH CHECK  decides which rows an INSERT or UPDATE may leave behind, so a
--               write cannot create a row belonging to another company.
--
-- The current company comes from `current_setting('app.tenant_id', true)`,
-- which the server sets inside each tool call's transaction (see forTenant in
-- src/tenant-db.ts) with the company id from the verified token.
--
-- FAILING CLOSED: the second argument to current_setting is `missing_ok`. When
-- nothing has been set, it returns NULL, and `org_id = NULL` is never true, so
-- a query that forgot to set the company sees zero rows. The safe direction.

-- The connector role must exist before it can be named in a GRANT. Creating it
-- here keeps `npm run migrate` working on a brand-new branch;
-- `npm run create:role` then sets its password and its exact privileges.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOBYPASSRLS;
  END IF;
END $$;

-- A helper so every policy reads the same way. STABLE, not SECURITY DEFINER:
-- it runs as the caller and reads only the transaction's own setting.
CREATE OR REPLACE FUNCTION sales.current_tenant() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT current_setting('app.tenant_id', true) $$;

REVOKE ALL ON FUNCTION sales.current_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sales.current_tenant() TO stockroom_connector;

ALTER TABLE sales.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.categories  FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.customers;
DROP POLICY IF EXISTS tenant_isolation ON sales.categories;
DROP POLICY IF EXISTS tenant_isolation ON sales.products;
DROP POLICY IF EXISTS tenant_isolation ON sales.orders;
DROP POLICY IF EXISTS tenant_isolation ON sales.order_items;

CREATE POLICY tenant_isolation ON sales.customers
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

CREATE POLICY tenant_isolation ON sales.categories
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

CREATE POLICY tenant_isolation ON sales.products
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

CREATE POLICY tenant_isolation ON sales.orders
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

CREATE POLICY tenant_isolation ON sales.order_items
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

-- The gaps row-level security does NOT close (book lesson 19.10):
--
--   TRUNCATE ignores policies entirely, so the connector role is never granted
--   it (see scripts/create-connector-role.ts).
--
--   The staging schema holds the original flat spreadsheet, which has no
--   org_id at all, so no policy could protect it. The connector role is
--   granted nothing there, and step 05's compare_designs tool, the only thing
--   that read it, is gone from this step: a production tool has no business
--   reading a table that cannot be scoped to a company.
--
--   SECURITY DEFINER functions and views that are not security_invoker run as
--   their owner and would skip these policies. There are none, and the test
--   suite checks that none appear.
