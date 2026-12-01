-- Step 15, migration 13: BUSINESS EVENTS.
--
-- Until now the model only learned something when it asked. Step 15 lets the
-- server say "something happened": a new order (order.created) or a month's
-- sales reaching the company's monthly target (sales.threshold_reached).
--
-- sales.events is the company's event log. The queue consumer writes each
-- event here once, and every way of reading events uses it:
--   events/poll         (the MCP Events extension, poll mode)
--   list_recent_events  (the plain tool for clients without the extension)
-- Webhook deliveries are sent by the consumer from the same row.
--
-- WHY event_id IS PART OF THE KEY. The queue delivers at least once, so the
-- same event can reach the consumer twice. The second INSERT hits the primary
-- key, writes nothing, and the consumer then knows it is a copy and sends
-- nothing again. The company is in the key too, like every key in this schema.
--
-- WHY seq. A poll cursor needs an order that only ever grows. seq gives one;
-- it is never shown to a model as a number to reason about, only inside an
-- opaque cursor.
--
-- WHAT IS NOT HERE. `data` holds small payloads with ids and totals only:
-- never an email, a phone number or a full record (book lesson 17.7).

CREATE TABLE sales.events (
  org_id       text        NOT NULL,
  event_id     text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  seq          bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb       NOT NULL,
  occurred_at  timestamptz NOT NULL,
  -- The tenant envelope of the request that caused the event, for the audit trail.
  caused_by    text        NOT NULL,
  request_id   text        NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

-- Polling reads "this company's events after seq N", newest-first listing reads
-- the same index backwards.
CREATE INDEX events_org_seq ON sales.events (org_id, seq);

-- Events are a log: the code only ever adds and reads them, never changes one.
-- (`npm run create:role` later grants the connector the same rights on every
-- sales table, so this line is for a branch where it has already run.)
GRANT SELECT, INSERT ON sales.events TO stockroom_connector;

ALTER TABLE sales.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.events FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON sales.events;
CREATE POLICY tenant_isolation ON sales.events
  USING (org_id = sales.current_tenant())
  WITH CHECK (org_id = sales.current_tenant());

-- The monthly target behind sales.threshold_reached. A separate setting from
-- sales_threshold, which means "a large ORDER"; this one is a whole MONTH's
-- sales. NULL means the company has not set one, and the server's default
-- applies (shown as such by get_company_settings).
ALTER TABLE sales.company_settings
  ADD COLUMN monthly_target numeric(14, 2) CHECK (monthly_target IS NULL OR monthly_target >= 0);
