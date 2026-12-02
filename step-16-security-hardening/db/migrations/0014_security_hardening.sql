-- Step 16, migration 14: SECURITY HARDENING.
--
-- Two additions.
--
-- 1. sales.audit_log: one row per tool call. Who (user_id, from the verified
--    token), which tool, when, the outcome and how long it took. It answers a
--    security questionnaire's "can you show who did what?". It holds NO tool
--    arguments and NO results, because those can carry personal data, and no
--    token or secret. Like every business table it carries org_id, sits under
--    forced row-level security, and lives in each company's own database (an
--    enterprise company's log is in its dedicated database).
--
-- 2. sales.orders.note: a short free-text note a rep can attach to an order
--    ("deliver after 5 pm"). It is the clearest example of text from outside
--    the server reaching the model: whatever a person typed is shown back
--    later by list_orders. The server returns it as DATA, inside an untrusted
--    block, and no read can turn into a write (book lesson 17.7). The limit
--    and the ban on control characters are checked here as well as in the
--    tool's schema: two guards.

CREATE TABLE sales.audit_log (
  org_id       text        NOT NULL,
  audit_id     bigint      GENERATED ALWAYS AS IDENTITY,
  at           timestamptz NOT NULL DEFAULT now(),
  user_id      text        NOT NULL CHECK (length(user_id) BETWEEN 1 AND 200),
  request_id   text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
  tool         text        NOT NULL CHECK (tool ~ '^[a-z_]{1,64}$'),
  outcome      text        NOT NULL CHECK (outcome IN ('ok', 'error', 'denied', 'confirm_asked', 'failed')),
  duration_ms  integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX audit_log_org_at ON sales.audit_log (org_id, at DESC);

ALTER TABLE sales.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.audit_log FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.audit_log;
CREATE POLICY tenant_isolation ON sales.audit_log
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

-- APPEND-ONLY. The server may add audit rows and read them, never change or
-- delete one, so a compromised Worker cannot cover its tracks. The same holds
-- for the event log from step 15. `npm run create:role` revokes these again
-- after its broad grants, so a re-run cannot give them back.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    GRANT  SELECT, INSERT          ON sales.audit_log TO   stockroom_connector;
    REVOKE UPDATE, DELETE, TRUNCATE ON sales.audit_log FROM stockroom_connector;
    REVOKE UPDATE, DELETE, TRUNCATE ON sales.events    FROM stockroom_connector;
    GRANT  USAGE, SELECT ON ALL SEQUENCES IN SCHEMA sales TO stockroom_connector;
  END IF;
END
$$;

ALTER TABLE sales.orders
  ADD COLUMN note text CHECK (
    note IS NULL OR (length(note) BETWEEN 1 AND 500 AND note !~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]')
  );
