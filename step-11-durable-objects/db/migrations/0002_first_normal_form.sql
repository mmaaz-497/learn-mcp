-- Step 05, migration 2: FIRST NORMAL FORM.
--
-- RULE: every cell holds one value, and there are no repeating groups.
--
-- BROKEN BY: staging.flat_sales.products, which in two rows holds two product
-- names in one cell ("Thermal Receipt Rolls 80mm, Printer Ribbon PR-9").
-- Nothing can be counted per product while that is true: "how many ribbons did
-- we sell?" has no answer, because the ribbon is hidden inside a sentence.
--
-- FIX: one row per product. After this, (order_ref, product_name) identifies
-- an order line, which the unique index below enforces.

DROP TABLE IF EXISTS staging.sales_1nf;

CREATE TABLE staging.sales_1nf AS
SELECT
  f.row_id,
  f.order_ref,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(item.product_name) AS product_name,
  f.category,
  f.category_margin_pct,
  -- The spreadsheet recorded ONE price for the whole cell, so the split
  -- between the two products in it is lost for good. Splitting it evenly is a
  -- guess. That is the real cost of breaking 1NF: no later migration can
  -- recover a fact the sheet never stored.
  round(f.unit_price / cardinality(string_to_array(f.products, ',')), 2) AS unit_price,
  f.quantity,
  round(f.unit_price / cardinality(string_to_array(f.products, ',')), 2) * f.quantity AS line_total
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(string_to_array(f.products, ',')) AS item(product_name);

-- Now that each cell holds one value, an order line can be identified. If this
-- index fails, the data still has a repeating group somewhere.
ALTER TABLE staging.sales_1nf
  ADD CONSTRAINT sales_1nf_pkey PRIMARY KEY (order_ref, product_name);

COMMENT ON TABLE staging.sales_1nf IS
  '1NF: one product per row. Customer and product details still repeat on every line.';
