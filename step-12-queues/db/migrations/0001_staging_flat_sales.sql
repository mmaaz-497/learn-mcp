-- Step 05, migration 1: the spreadsheet Stockroom's customer actually sent us.
--
-- One row per order line, with the customer's and the product's details
-- repeated on every single row. This is the "before" picture: everything the
-- next three migrations fix is already wrong in here.
--
-- Columns that will turn out to be problems:
--   products             sometimes holds two product names in one cell  (1NF)
--   customer_* / product fields  repeat on every line of the same order (2NF)
--   category_margin_pct  depends on the category, not on the order line (3NF)

CREATE SCHEMA IF NOT EXISTS staging;

DROP TABLE IF EXISTS staging.flat_sales;

CREATE TABLE staging.flat_sales (
  row_id              integer PRIMARY KEY,
  order_ref           text          NOT NULL,
  order_date          date          NOT NULL,
  customer_name       text          NOT NULL,
  customer_email      text          NOT NULL,
  customer_city       text          NOT NULL,
  products            text          NOT NULL,
  category            text          NOT NULL,
  category_margin_pct numeric(5,2)  NOT NULL,
  unit_price          numeric(10,2) NOT NULL,
  quantity            integer       NOT NULL,
  line_total          numeric(12,2) NOT NULL
);

COMMENT ON TABLE staging.flat_sales IS
  'The original flat spreadsheet, kept unchanged so compare_designs can show what it gets wrong.';

-- A year of order lines, built from a small catalogue so the data is
-- reproducible: run this migration on any branch and you get the same rows.
--
--   o = the order number, so both lines of one order share a customer and date
--   n = the line number, so the two lines of an order get different products
WITH customer_list (idx, name, email, city) AS (
  VALUES
    (0, 'Karachi Foods',    'orders@karachifoods.example',    'Karachi'),
    (1, 'Lahore Traders',   'buying@lahoretraders.example',   'Lahore'),
    (2, 'Multan Mills',     'accounts@multanmills.example',   'Multan'),
    (3, 'Faisalabad Mart',  'purchase@faisalabadmart.example','Faisalabad'),
    (4, 'Quetta Wholesale', 'orders@quettawholesale.example', 'Quetta')
),
product_list (idx, name, category, margin_pct, list_price) AS (
  VALUES
    (0, 'Thermal Receipt Rolls 80mm', 'Consumables', 35.00,   180.00),
    (1, 'Barcode Labels 50x25',       'Consumables', 35.00,   240.00),
    (2, 'Handheld Scanner HS-2',      'Hardware',    18.00,  8900.00),
    (3, 'Cash Drawer CD-410',         'Hardware',    18.00,  6400.00),
    (4, 'Label Printer LP-220',       'Hardware',    18.00, 15500.00),
    (5, 'Scanner Stand SS-1',         'Accessories', 25.00,  1250.00),
    (6, 'Printer Ribbon PR-9',        'Consumables', 35.00,   320.00),
    (7, 'USB Cable 2m',               'Accessories', 25.00,   450.00)
),
lines AS (
  SELECT
    n,
    (n - 1) / 2            AS o,          -- two lines per order
    (n * 3) % 8            AS product_idx -- the two lines never share a product
  FROM generate_series(1, 480) AS n
)
INSERT INTO staging.flat_sales
  (row_id, order_ref, order_date, customer_name, customer_email, customer_city,
   products, category, category_margin_pct, unit_price, quantity, line_total)
SELECT
  100 + l.n,
  'ORD-' || lpad((l.o + 1)::text, 4, '0'),
  DATE '2026-01-02' + (l.o * 3 / 4),
  c.name, c.email, c.city,
  p.name, p.category, p.margin_pct,
  -- Every seventh order ran on a promotion, so the price paid is NOT always
  -- the catalogue price. This is why the sale price gets its own column later.
  CASE WHEN l.o % 7 = 0 THEN round(p.list_price * 0.90, 2) ELSE p.list_price END,
  1 + (l.n % 5),
  CASE WHEN l.o % 7 = 0 THEN round(p.list_price * 0.90, 2) ELSE p.list_price END * (1 + (l.n % 5))
FROM lines l
JOIN customer_list c ON c.idx = l.o % 5
JOIN product_list  p ON p.idx = l.product_idx;

-- Four rows typed in by hand, the way a real spreadsheet grows. Each one is a
-- problem we will point at in db/anomalies.sql.

-- 1NF: two products crammed into one cell, so the quantity and the total
-- cannot be read per product any more.
INSERT INTO staging.flat_sales VALUES
  (1, 'ORD-0241', DATE '2026-11-18', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi',
   'Thermal Receipt Rolls 80mm, Printer Ribbon PR-9', 'Consumables', 35.00, 500.00, 2, 1000.00),
  (2, 'ORD-0242', DATE '2026-11-20', 'Lahore Traders', 'buying@lahoretraders.example', 'Lahore',
   'USB Cable 2m, Scanner Stand SS-1', 'Accessories', 25.00, 1700.00, 1, 1700.00);

-- Update anomaly: Karachi Foods moved office. Someone updated this row and
-- missed the other 95, so the spreadsheet now gives one customer two cities.
INSERT INTO staging.flat_sales VALUES
  (3, 'ORD-0243', DATE '2026-11-22', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi East',
   'Barcode Labels 50x25', 'Consumables', 35.00, 240.00, 3, 720.00);

-- Delete anomaly: this customer's only order. Delete the order and the
-- customer disappears from the business entirely.
INSERT INTO staging.flat_sales VALUES
  (4, 'ORD-0244', DATE '2026-11-24', 'Sukkur Supplies', 'orders@sukkursupplies.example', 'Sukkur',
   'Cash Drawer CD-410', 'Hardware', 18.00, 6400.00, 1, 6400.00);
