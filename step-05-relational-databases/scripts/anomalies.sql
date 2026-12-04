-- anomalies.sql — the three anomalies of the flat design, demonstrated.
--
-- Run on the DEV branch (never on the step-05 branch, which the grader
-- reads):
--   DATABASE_URL=<dev-branch pooled connection string> \
--     node scripts/run-sql.mjs scripts/anomalies.sql
-- (with psql the same file works as-is: psql "$DATABASE_URL" -f
-- scripts/anomalies.sql — but note the file deliberately uses no
-- BEGIN/ROLLBACK: the HTTPS transport runs one statement per request,
-- each its own transaction, so the demo restores data with compensating
-- statements instead of rolling back. With psql the same compensating
-- statements run and leave the data clean.)
--
-- What to look for in each result is stated above each query. To reset
-- the staging data afterwards, re-run the migration: npm run migrate
-- (0001 truncates first).

-- ===========================================================================
-- (a) UPDATE anomaly: the same fact, repeated on many rows, can be updated
--     on some rows and missed on others — and then the database
--     contradicts itself.
-- ===========================================================================
-- Lahore Traders moved from Lahore to Islamabad. The update below changes
-- the city on ONE of their order lines only (the way a partial update
-- happens when the same customer appears on ~30 rows). Read the result:
-- ONE customer, TWO cities.
UPDATE staging.flat_sales
SET customer_city = 'Islamabad'
WHERE order_id = (
	SELECT order_id FROM staging.flat_sales
	WHERE customer_name = 'Lahore Traders'
	ORDER BY order_id
	LIMIT 1
);

SELECT customer_name, customer_city, COUNT(*) AS order_lines
FROM staging.flat_sales
WHERE customer_name = 'Lahore Traders'
GROUP BY customer_name, customer_city
ORDER BY customer_city;
-- Expected: two rows — ('Lahore Traders', 'Islamabad', 1) and
-- ('Lahore Traders', 'Lahore', ~29). Which city is the customer in?
-- The table cannot answer: the fact lives in two places that disagree.
-- The same thing happens to prices: one product, two unit_prices, after
-- a price change is applied to some rows and not others.

-- Compensating restore: put the one row back, so the demo leaves the
-- staging data exactly as the migration loaded it.
UPDATE staging.flat_sales
SET customer_city = 'Lahore'
WHERE order_id = (
	SELECT order_id FROM staging.flat_sales
	WHERE customer_name = 'Lahore Traders'
	ORDER BY order_id
	LIMIT 1
);

SELECT customer_name, customer_city, COUNT(*) AS order_lines
FROM staging.flat_sales
WHERE customer_name = 'Lahore Traders'
GROUP BY customer_name, customer_city;
-- Expected: one row again — ('Lahore Traders', 'Lahore', ~30). The
-- restore proves the anomaly was the partial update, not the data.

-- ===========================================================================
-- (b) INSERT anomaly: a fact that belongs to no order has nowhere to live.
-- ===========================================================================
-- A product that has never been ordered exists only inside an order line.
-- This query lists the products held by the fewest lines — every product
-- here is one cancelled order away from disappearing (see (c)):
SELECT product_name, product_category, COUNT(*) AS order_lines
FROM staging.flat_sales
GROUP BY product_name, product_category
ORDER BY order_lines ASC, product_name
LIMIT 5;
-- Now try to record a NEW product — say 'Whiteboard Marker (Box of 10)',
-- Stationery, Rs 560 — before anyone orders it. The flat table has no
-- place for a product without an order: every column is NOT NULL, so the
-- only way is to invent a fake order row (a made-up order id, date,
-- customer and quantity) just to hold the product's name and price:
--   INSERT INTO staging.flat_sales
--     (order_id, order_date, customer_name, customer_email, customer_city,
--      product_name, product_category, unit_price, quantity)
--   VALUES ('ORD-FAKE', '2025-01-01', 'NO CUSTOMER', 'none@example.invalid',
--           'Nowhere', 'Whiteboard Marker (Box of 10)', 'Stationery', 560.00, 0);
-- That fake row then corrupts every revenue total and customer count.
-- (Deliberately NOT run: it would pollute the staging data.)
-- The same holds for a new customer with no orders yet: there is nowhere
-- to record them until they buy something.

-- ===========================================================================
-- (c) DELETE anomaly: deleting the last order line also deletes the only
--     record of the customer (or product) on it.
-- ===========================================================================
-- A one-off customer who has ordered exactly once:
INSERT INTO staging.flat_sales
	(order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, product_category, unit_price, quantity)
VALUES ('ORD-DEMO-1', '2025-06-15',
	'Gilgit Corner Store', 'owner@gilgitcorner.pk', 'Gilgit',
	'LED Desk Lamp', 'Electronics', 2400.00, 1);

-- The customer exists — but only inside this one order line:
SELECT customer_name, customer_city, COUNT(*) AS order_lines
FROM staging.flat_sales
WHERE customer_name = 'Gilgit Corner Store'
GROUP BY customer_name, customer_city;
-- Expected: one row, 1 order line.

-- The order is cancelled, so its line is deleted:
DELETE FROM staging.flat_sales WHERE order_id = 'ORD-DEMO-1';

-- And the customer is gone too — there is no other record of them:
SELECT customer_name FROM staging.flat_sales
WHERE customer_name = 'Gilgit Corner Store';
-- Expected: 0 rows. Deleting an order deleted the customer: the delete
-- anomaly. In the normalized design the customer lives in `customers`,
-- so deleting their last order leaves the customer (and their history)
-- intact.
