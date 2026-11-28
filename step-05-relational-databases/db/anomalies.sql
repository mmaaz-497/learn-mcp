-- The three anomalies a flat spreadsheet causes.
--
-- Run with:  npm run anomalies
--
-- Every query here only reads. Nothing is changed, so the staging table stays
-- exactly as migration 0001 created it and compare_designs keeps working.

-- ---------------------------------------------------------------------------
-- 1. UPDATE ANOMALY
-- One fact (a customer's city) is stored on every one of their rows. Edit some
-- rows and not others, and the business now has two answers to one question.
-- Nothing in this table forbids it.
-- ---------------------------------------------------------------------------
SELECT customer_name,
       customer_city,
       count(*) AS rows
FROM staging.flat_sales
WHERE customer_email = 'orders@karachifoods.example'
GROUP BY customer_name, customer_city
ORDER BY rows DESC;

-- ---------------------------------------------------------------------------
-- 2. INSERT ANOMALY
-- Stockroom starts stocking "Receipt Printer RP-80". There is nowhere to put
-- it: every row in this table needs an order_ref, an order_date and a
-- customer, so a product cannot exist until somebody buys it.
-- ---------------------------------------------------------------------------
SELECT 'Receipt Printer RP-80'                     AS new_product,
       count(*)                                    AS rows_we_could_write,
       'every row needs order_ref, order_date and a customer' AS why_not
FROM staging.flat_sales
WHERE products = 'Receipt Printer RP-80';

-- ---------------------------------------------------------------------------
-- 3. DELETE ANOMALY
-- Sukkur Supplies exists in this business only because of one order. Delete
-- that order and the customer vanishes: their name, email and city were never
-- stored anywhere else.
-- ---------------------------------------------------------------------------
SELECT customer_name,
       count(*)                      AS rows_for_this_customer,
       count(DISTINCT order_ref)     AS orders_for_this_customer,
       min(order_ref)                AS delete_this_order_and_the_customer_is_gone
FROM staging.flat_sales
WHERE customer_email = 'orders@sukkursupplies.example'
GROUP BY customer_name;
