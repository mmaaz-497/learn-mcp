-- Step 12, migration 10: BACKGROUND ORDER IMPORTS.
--
-- bulk_import_orders records an import here, splits the CSV into batches and
-- puts each batch on the order-imports queue. The queue consumer writes the
-- orders later, in the background. These three tables are how the work is
-- tracked, and how a retried message is recognised.
--
--   imports        one row per import: who started it, how big it is, and
--                  whether it was refused part-way (the user was removed).
--   import_batches one row per batch that has been handled. THIS IS THE
--                  IDEMPOTENCY KEY. Queues deliver at least once, so the same
--                  batch can arrive twice. The consumer inserts the batch's row
--                  in the same transaction as its orders, with ON CONFLICT DO
--                  NOTHING: if the row was already there, the batch was already
--                  written and the second delivery changes nothing.
--   import_rows    one row per CSV row: saved (with the order it went into) or
--                  failed (with the reason), for get_import_status.
--
-- "Finished" is not stored: an import is finished when it has as many
-- import_batches rows as total_batches, or when it was refused. Nothing to keep
-- in step, so nothing to get out of step.
--
-- Every table carries org_id in its key and sits under the same row-level
-- security policy as the orders, so one company's imports are as unreachable
-- from another as its sales are.

CREATE TABLE sales.imports (
  org_id         text NOT NULL,
  import_id      uuid NOT NULL,
  -- The user from the verified token. get_import_status shows a user only
  -- their own imports, and the consumer checks the queue message agrees.
  started_by     text NOT NULL,
  total_rows     integer NOT NULL CHECK (total_rows > 0),
  total_batches  integer NOT NULL CHECK (total_batches > 0),
  -- Set when the consumer finds the user who started the import is no longer
  -- allowed to import. The batches still on the queue are then skipped.
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE sales.import_batches (
  org_id     text NOT NULL,
  import_id  uuid NOT NULL,
  batch_no   integer NOT NULL CHECK (batch_no >= 0),
  handled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, batch_no),
  FOREIGN KEY (org_id, import_id) REFERENCES sales.imports (org_id, import_id) ON DELETE CASCADE
);

CREATE TABLE sales.import_rows (
  org_id    text NOT NULL,
  import_id uuid NOT NULL,
  -- The row's line number in the CSV (the header is line 1), so a person can
  -- find it in their own file.
  row_no    integer NOT NULL CHECK (row_no >= 2),
  ok        boolean NOT NULL,
  order_ref text,
  error     text CHECK (error IS NULL OR length(error) <= 500),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES sales.imports (org_id, import_id) ON DELETE CASCADE,
  -- A saved row names its order; a failed row says why.
  CHECK ((ok AND order_ref IS NOT NULL) OR (NOT ok AND error IS NOT NULL))
);

CREATE INDEX imports_org_user_idx ON sales.imports (org_id, started_by, created_at DESC);

-- Least privilege. The connector may delete an import only because the tool
-- removes the row again when the queue refuses the messages; rows and batches
-- are only ever added.
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.imports        TO stockroom_connector;
GRANT SELECT, INSERT                 ON sales.import_batches TO stockroom_connector;
GRANT SELECT, INSERT                 ON sales.import_rows    TO stockroom_connector;

ALTER TABLE sales.imports        ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.imports        FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_batches FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales.import_rows    ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.import_rows    FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.imports;
DROP POLICY IF EXISTS tenant_isolation ON sales.import_batches;
DROP POLICY IF EXISTS tenant_isolation ON sales.import_rows;

CREATE POLICY tenant_isolation ON sales.imports
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());
CREATE POLICY tenant_isolation ON sales.import_batches
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());
CREATE POLICY tenant_isolation ON sales.import_rows
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());
