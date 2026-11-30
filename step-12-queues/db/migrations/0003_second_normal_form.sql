-- Step 05, migration 3: SECOND NORMAL FORM.
--
-- RULE: with a composite key, every other column must depend on the WHOLE key.
--
-- The key of staging.sales_1nf is (order_ref, product_name). Two groups of
-- columns depend on only HALF of it:
--
--   order_date, customer_name, customer_email, customer_city
--       depend on order_ref alone. They are copied onto every line of the
--       same order, which is why one order can end up with two customers.
--
--   category, category_margin_pct, and the catalogue price
--       depend on product_name alone. They are copied onto every line that
--       ever sold that product.
--
-- FIX: give each half of the key its own table, and leave in the line table
-- only what really depends on both: how many, and at what price.

DROP TABLE IF EXISTS staging.order_items_2nf;
DROP TABLE IF EXISTS staging.orders_2nf;
DROP TABLE IF EXISTS staging.products_2nf;

-- Depends on order_ref alone.
CREATE TABLE staging.orders_2nf AS
SELECT DISTINCT ON (order_ref)
  order_ref,
  order_date,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY order_ref, row_id;

ALTER TABLE staging.orders_2nf
  ADD CONSTRAINT orders_2nf_pkey PRIMARY KEY (order_ref);

-- Depends on product_name alone. The catalogue price is the price this product
-- is normally sold at: `mode()` picks the most common one, so the promotional
-- lines (every seventh order) do not drag the catalogue price down.
CREATE TABLE staging.products_2nf AS
SELECT
  product_name,
  min(category)                                   AS category,
  min(category_margin_pct)                        AS category_margin_pct,
  mode() WITHIN GROUP (ORDER BY unit_price)       AS list_price
FROM staging.sales_1nf
GROUP BY product_name;

ALTER TABLE staging.products_2nf
  ADD CONSTRAINT products_2nf_pkey PRIMARY KEY (product_name);

-- What truly depends on both halves of the key.
CREATE TABLE staging.order_items_2nf AS
SELECT
  order_ref,
  product_name,
  quantity,
  -- The price actually paid on this line. It is NOT always the catalogue
  -- price, which is exactly why it has to live here.
  unit_price
FROM staging.sales_1nf;

ALTER TABLE staging.order_items_2nf
  ADD CONSTRAINT order_items_2nf_pkey PRIMARY KEY (order_ref, product_name);

COMMENT ON TABLE staging.orders_2nf IS
  '2NF: one row per order. Customer details still repeat for every order the customer places.';
COMMENT ON TABLE staging.products_2nf IS
  '2NF: one row per product. The category margin still repeats for every product in a category.';
