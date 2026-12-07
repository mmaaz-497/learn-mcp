-- Stockroom Inventory, migration 1: THE INVENTORY SCHEMA.
--
-- Normalized to 3NF (step 05):
--   suppliers               one row per supplier
--   products                one row per product; its supplier is a key, not a copied name
--   stock_movements         every change to stock (opening count, receipt, sale, adjustment)
--   purchase_orders         one row per order to a supplier
--   purchase_order_lines    one row per product on a purchase order
--   company_settings        one row per company
--   audit_log               one row per tool call (append-only)
--
-- STOCK ON HAND IS NOT STORED. It is the sum of a product's movements, so it can
-- never disagree with the history that explains it (no update anomaly). The
-- view inventory.stock_levels computes it.
--
-- MULTI-TENANCY (step 06 and 07). Every table carries org_id, and every key and
-- foreign key starts with org_id. A product can therefore only point at a
-- supplier of the SAME company, and a purchase order line only at a product of
-- the same company: a cross-company reference cannot even be written. Row-level
-- security is ENABLED and FORCED on every table, with USING and WITH CHECK on
-- the company the server sets per transaction (src/db.ts, forTenant).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector LOGIN NOBYPASSRLS;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS inventory;
GRANT USAGE ON SCHEMA inventory TO stockroom_connector;

-- Every policy reads the company the same way. NULL when nothing is set, and
-- org_id = NULL is never true, so a forgotten set_config sees nothing.
CREATE OR REPLACE FUNCTION inventory.current_tenant() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT current_setting('app.tenant_id', true) $$;
REVOKE ALL ON FUNCTION inventory.current_tenant() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION inventory.current_tenant() TO stockroom_connector;

-- Free text typed by people (supplier terms, notes) is bounded and has no
-- control characters, here AND in the tool schemas: two guards (step 16).
CREATE DOMAIN inventory.note_text AS text
  CHECK (VALUE IS NULL OR (length(VALUE) BETWEEN 1 AND 500 AND VALUE !~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]'));

CREATE TABLE inventory.suppliers (
  org_id          text    NOT NULL,
  supplier_id     integer GENERATED ALWAYS AS IDENTITY,
  name            text    NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text    NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+$' AND length(email) <= 254),
  lead_time_days  integer NOT NULL CHECK (lead_time_days BETWEEN 0 AND 365),
  terms           inventory.note_text,
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE inventory.products (
  org_id         text          NOT NULL,
  product_id     integer       GENERATED ALWAYS AS IDENTITY,
  sku            text          NOT NULL CHECK (sku ~ '^[A-Z0-9-]{2,30}$'),
  name           text          NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit           text          NOT NULL CHECK (unit IN ('each', 'box', 'carton', 'kg', 'litre')),
  unit_cost      numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point  integer       NOT NULL CHECK (reorder_point >= 0),
  reorder_qty    integer       NOT NULL CHECK (reorder_qty > 0),
  supplier_id    integer       NOT NULL,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, supplier_id) REFERENCES inventory.suppliers (org_id, supplier_id)
);

CREATE TABLE inventory.purchase_orders (
  org_id        text        NOT NULL,
  po_id         integer     GENERATED ALWAYS AS IDENTITY,
  po_ref        text        NOT NULL CHECK (po_ref ~ '^PO-[0-9]{4,10}$'),
  supplier_id   integer     NOT NULL,
  status        text        NOT NULL CHECK (status IN ('pending_approval', 'approved', 'received', 'cancelled')),
  note          inventory.note_text,
  created_by    text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_by    text,
  decided_at    timestamptz,
  received_at   timestamptz,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_ref),
  FOREIGN KEY (org_id, supplier_id) REFERENCES inventory.suppliers (org_id, supplier_id)
);
CREATE INDEX purchase_orders_status ON inventory.purchase_orders (org_id, status, created_at DESC);

CREATE TABLE inventory.purchase_order_lines (
  org_id      text          NOT NULL,
  po_id       integer       NOT NULL,
  product_id  integer       NOT NULL,
  quantity    integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed when the order was raised, so a later price change does
  -- not rewrite history. This is a fact about the line, not a copy of
  -- products.unit_cost, so it does not break 3NF.
  unit_cost   numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES inventory.purchase_orders (org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES inventory.products (org_id, product_id)
);

CREATE TABLE inventory.stock_movements (
  org_id       text        NOT NULL,
  movement_id  bigint      GENERATED ALWAYS AS IDENTITY,
  product_id   integer     NOT NULL,
  qty_change   integer     NOT NULL CHECK (qty_change <> 0 AND qty_change BETWEEN -100000 AND 100000),
  kind         text        NOT NULL CHECK (kind IN ('opening', 'receipt', 'sale', 'adjustment')),
  -- Set for the receipt of a purchase order, so receiving twice is refused.
  po_id        integer,
  note         inventory.note_text,
  created_by   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES inventory.products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES inventory.purchase_orders (org_id, po_id),
  UNIQUE (org_id, po_id, product_id)
);
CREATE INDEX stock_movements_product ON inventory.stock_movements (org_id, product_id, created_at DESC);

CREATE TABLE inventory.company_settings (
  org_id              text          PRIMARY KEY,
  currency            text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Purchase orders at or below this total are approved at once; above it a
  -- manager must approve. 0 means every order needs a manager.
  auto_approve_limit  numeric(14,2) NOT NULL CHECK (auto_approve_limit >= 0),
  updated_at          timestamptz   NOT NULL DEFAULT now(),
  updated_by          text          NOT NULL
);

CREATE TABLE inventory.audit_log (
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
CREATE INDEX audit_log_org_at ON inventory.audit_log (org_id, at DESC);

-- Stock on hand per product. security_invoker makes the view run with the
-- CALLER's rights, so the row-level security of the tables underneath applies.
CREATE VIEW inventory.stock_levels WITH (security_invoker = true) AS
SELECT p.org_id, p.product_id, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, p.supplier_id,
       COALESCE(sum(m.qty_change), 0)::int AS on_hand
FROM inventory.products p
LEFT JOIN inventory.stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
GROUP BY p.org_id, p.product_id;

-- Row-level security on every table, forced so even the owner obeys it.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'company_settings', 'audit_log']
  LOOP
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE inventory.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON inventory.%I USING (org_id = inventory.current_tenant()) WITH CHECK (org_id = inventory.current_tenant())', t);
  END LOOP;
END $$;

-- Least privilege for the Worker's role. `npm run create:role` repeats these.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA inventory TO stockroom_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA inventory TO stockroom_connector;
-- History is append-only: movements and the audit log are never rewritten.
REVOKE UPDATE, DELETE, TRUNCATE ON inventory.stock_movements, inventory.audit_log FROM stockroom_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA inventory FROM stockroom_connector;
