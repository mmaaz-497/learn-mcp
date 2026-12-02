-- Step 07, migration 6: PER-COMPANY SETTINGS.
--
-- Each company runs its business a little differently: it sells in its own
-- currency, its financial year starts in its own month, and it calls a
-- different number a "big order". None of that belongs in the code, because
-- then every new client would mean a new branch of it (book lesson 19.11).
-- Rules are DATA: one row per company, read on the same code path for everyone.
--
-- The row lives in the company's own business database, under exactly the same
-- policy as every other business table, so the settings of one company are as
-- unreachable from another as its orders are.
--
-- NO SILENT DEFAULTS. A company with no row here is not quietly given someone
-- else's numbers: get_company_settings says which values are the server's
-- defaults and which the company has actually set, so an admin can see what is
-- still unset. update_company_settings writes the row.

CREATE TABLE sales.company_settings (
  org_id                  text NOT NULL PRIMARY KEY,
  -- ISO 4217, e.g. PKR, USD. Checked here as well as in the tool's schema:
  -- the tool says what we meant, the constraint holds even if a tool forgets.
  currency                text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- 1 to 12. Pakistan's financial year starts in July, so 7 is common here.
  fiscal_year_start_month int  NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order at or above this total counts as large, in the currency above.
  sales_threshold         numeric(12, 2) NOT NULL CHECK (sales_threshold >= 0),
  -- Who last changed it, and when. The user id comes from the verified token.
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL
);

-- Named in a GRANT below, and created by migration 0005 on a fresh branch.
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.company_settings TO stockroom_connector;

ALTER TABLE sales.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.company_settings FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.company_settings;

-- The same two halves as every other table. USING keeps a company from reading
-- or changing another's row; WITH CHECK keeps it from writing one.
CREATE POLICY tenant_isolation ON sales.company_settings
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());
