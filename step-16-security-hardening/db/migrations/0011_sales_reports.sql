-- Step 13, migration 11: YEAR-END SALES REPORTS, built by a Workflow.
--
-- start_sales_report records a report here and starts one instance of the
-- SalesReportWorkflow with the SAME id (report_id is the Workflow instance
-- id). The Workflow then reads the year's orders in pages, computes the
-- totals, saves them in `summary`, waits for an admin's approval and finally
-- publishes the report.
--
-- This row is two things at once:
--   1. The report itself, owned by the company and the user who started it.
--   2. The PROOF OF OWNERSHIP of the Workflow instance. A Workflow instance
--      has no company of its own: anyone holding its id could ask Cloudflare
--      about it. So the tools look the id up HERE first, under row-level
--      security, and only touch the instance when this company's row exists.
--
-- `status` moves one way only:
--   running -> awaiting_approval -> published
--          \-> refused  (the starter or the approver lost the right)
--          \-> expired  (nobody approved in time)
--          \-> failed   (a step kept failing after its retries)
-- Every write in the Workflow says which status it expects to move FROM, so a
-- step that is retried, or runs twice, changes nothing the second time.

CREATE TABLE sales.reports (
  org_id         text NOT NULL,
  report_id      uuid NOT NULL,
  -- The user from the verified token. Members see only their own reports;
  -- admins see the company's, because they are the ones who approve them.
  started_by     text NOT NULL,
  year           integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status         text NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- A short, human description of what the Workflow is doing now, for
  -- get_report_status ("reading orders, page 3").
  current_step   text NOT NULL DEFAULT 'queued' CHECK (length(current_step) <= 200),
  -- The finished totals: small on purpose (months, top products, top
  -- customers), because get_report_status puts them in the model's context.
  summary        jsonb,
  approved_by    text,
  published_at   timestamptz,
  refused_reason text CHECK (refused_reason IS NULL OR length(refused_reason) <= 500),
  error          text CHECK (error IS NULL OR length(error) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  -- A published report names its approver and its time.
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND published_at IS NOT NULL AND summary IS NOT NULL))
);

CREATE INDEX reports_org_created_idx ON sales.reports (org_id, created_at DESC);

-- Least privilege. DELETE only because start_sales_report removes the row
-- again when Cloudflare refuses to create the Workflow instance.
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.reports TO stockroom_connector;

ALTER TABLE sales.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.reports FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.reports;

CREATE POLICY tenant_isolation ON sales.reports
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());
