-- Step 20, migration 15: PLANS AND PAYMENTS.
--
-- Three tables, in their own schema, because they are Stockroom's record ABOUT
-- each company (what it pays for), not the company's own sales data.
--
-- WHERE THEY LIVE. In the SHARED database, for every company, on both tiers:
-- the Stripe webhook has no token and no tenant, so it must know where to look
-- before it knows which company an event is for. The migration runner applies
-- every file to every tenant database, so a dedicated (enterprise) database
-- gets these tables too; they simply stay empty there.
--
-- ROW-LEVEL SECURITY, as on every business table. Each table has the usual
-- tenant_isolation policy. Two tables also have a narrow SELECT-only policy for
-- the webhook: it may see ONE row, the one whose Stripe id it already holds
-- from a signed Stripe event, by setting that id for its transaction. That is
-- how it finds the company without anything the client sent, and it can never
-- list or change another row.

CREATE SCHEMA IF NOT EXISTS billing;
GRANT USAGE ON SCHEMA billing TO stockroom_connector;

-- The company's current plan. No row means Free.
CREATE TABLE billing.company_plans (
  org_id                 text PRIMARY KEY,
  plan                   text NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  -- Stripe's subscription status: active, past_due, canceled, ...
  status                 text NOT NULL CHECK (length(status) <= 40),
  stripe_customer_id     text CHECK (length(stripe_customer_id) <= 255),
  stripe_subscription_id text UNIQUE CHECK (length(stripe_subscription_id) <= 255),
  -- When Stripe CREATED the event this row was last changed by. An event
  -- created earlier than this is out of date and is ignored.
  last_event_at          timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session the server created, and for whom. The webhook finds
-- the company HERE, from the session id, never from the session's metadata.
CREATE TABLE billing.checkout_sessions (
  session_id   text PRIMARY KEY CHECK (length(session_id) <= 255),
  org_id       text NOT NULL,
  plan         text NOT NULL CHECK (plan IN ('pro', 'team')),
  -- The owner or admin who asked for it (from the verified token).
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX checkout_sessions_org_idx ON billing.checkout_sessions (org_id, created_at DESC);

-- Every Stripe event applied, once. Stripe delivers at least once and may
-- retry for days, so the event id is the key: a second delivery finds its row
-- and changes nothing.
CREATE TABLE billing.stripe_events (
  event_id      text PRIMARY KEY CHECK (length(event_id) <= 255),
  org_id        text NOT NULL,
  type          text NOT NULL CHECK (length(type) <= 100),
  event_created timestamptz NOT NULL,
  -- applied, or stale (older than the plan change already applied)
  outcome       text NOT NULL CHECK (outcome IN ('applied', 'stale')),
  received_at   timestamptz NOT NULL DEFAULT now()
);

-- Least privilege: nothing is ever deleted.
GRANT SELECT, INSERT, UPDATE ON billing.company_plans     TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON billing.checkout_sessions TO stockroom_connector;
GRANT SELECT, INSERT         ON billing.stripe_events     TO stockroom_connector;

ALTER TABLE billing.company_plans     ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.company_plans     FORCE  ROW LEVEL SECURITY;
ALTER TABLE billing.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.checkout_sessions FORCE  ROW LEVEL SECURITY;
ALTER TABLE billing.stripe_events     ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.stripe_events     FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON billing.company_plans
  USING (org_id = sales.current_tenant()) WITH CHECK (org_id = sales.current_tenant());
CREATE POLICY tenant_isolation ON billing.checkout_sessions
  USING (org_id = sales.current_tenant()) WITH CHECK (org_id = sales.current_tenant());
CREATE POLICY tenant_isolation ON billing.stripe_events
  USING (org_id = sales.current_tenant()) WITH CHECK (org_id = sales.current_tenant());

-- The webhook's lookups: read ONE row by the exact Stripe id it holds.
CREATE POLICY webhook_lookup ON billing.checkout_sessions FOR SELECT
  USING (session_id = current_setting('app.checkout_session', true));
CREATE POLICY webhook_lookup ON billing.company_plans FOR SELECT
  USING (stripe_subscription_id = current_setting('app.stripe_subscription', true));
