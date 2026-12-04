-- 0001_staging_flat_sales.sql
--
-- First migration for step 05: the flat sales spreadsheet, as it arrived
-- from Stockroom's customers — one row per order line, with the customer's
-- name, email and city and the product's name, category and price repeated
-- on every row. There is deliberately NO primary key and NO separate
-- customer or product table: this is the messy starting point the later
-- migrations normalize (1NF, 2NF, 3NF).
--
-- The bulk of the year is generated deterministically (generate_series
-- with fixed arithmetic), so re-running this file always produces the
-- same 360 rows. On top of that, three EXPLICIT rows put several products
-- in one cell (the 1NF violation the next migration fixes): the quantity
-- and unit price of a bundled cell are ambiguous by design — that is the
-- point.
--
-- This migration is written to be re-runnable: it truncates the staging
-- table first, so re-applying it (e.g. after running scripts/anomalies.sql)
-- restores the canonical seed data. The runner records each file once in
-- public.schema_migrations, so in normal use it runs exactly once.
--
-- Usage: npm run migrate   (DATABASE_URL in .dev.vars, or in the environment)

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
	order_id TEXT NOT NULL,
	order_date DATE NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	product_name TEXT NOT NULL,
	product_category TEXT NOT NULL,
	unit_price NUMERIC(10,2) NOT NULL,
	quantity INTEGER NOT NULL,
	line_total NUMERIC(12,2) GENERATED ALWAYS AS (unit_price * quantity) STORED
);

COMMENT ON TABLE staging.flat_sales IS
	'Flat import of one year of Stockroom sales (2025), one row per order line. Customer and product facts repeat on every row; a few rows bundle several products in one cell. Staging only — the normalized tables are built by later migrations.';

TRUNCATE staging.flat_sales;

-- A year of sales: 360 order lines, spread across 2025. The customer and
-- product for row i are picked by fixed arithmetic, so the data is the
-- same on every run. Each product has ONE price everywhere (its catalog
-- price) — a partial update that changes the price on only some rows is
-- what creates the inconsistency scripts/anomalies.sql demonstrates.
WITH customers (idx, customer_name, customer_email, customer_city) AS (
	VALUES
		(1, 'Karachi Foods & General Store', 'aamir@karachifoods.pk', 'Karachi'),
		(2, 'Lahore Traders', 'bilal@lahoretraders.pk', 'Lahore'),
		(3, 'Ravi Electronics', 'usman@ravielectronics.pk', 'Lahore'),
		(4, 'Punjab Stationers', 'fatima@punjabstationers.pk', 'Rawalpindi'),
		(5, 'Sindh Wholesale Mart', 'sana@sindhwholesale.pk', 'Hyderabad'),
		(6, 'Islamabad Office Supplies', 'hamza@isloffice.pk', 'Islamabad'),
		(7, 'Multan General Store', 'ayesha@multangeneral.pk', 'Multan'),
		(8, 'Faisalabad Textile Traders', 'omar@faisalabadtextile.pk', 'Faisalabad'),
		(9, 'Hyderabad Electronics Centre', 'zainab@hyderabadelectronics.pk', 'Hyderabad'),
		(10, 'Rawalpindi Book Depot', 'hassan@rwpbookdepot.pk', 'Rawalpindi'),
		(11, 'Quetta General Traders', 'mariam@quettageneral.pk', 'Quetta'),
		(12, 'Sialkot Sports & Stationery', 'danish@sialkotstationery.pk', 'Sialkot')
),
products (idx, product_name, product_category, unit_price) AS (
	VALUES
		(1, 'A4 Paper Ream 80gsm', 'Stationery', 950.00),
		(2, 'Ballpoint Pens (Box of 50)', 'Stationery', 420.00),
		(3, 'Spiral Notebook A5 (Pack of 6)', 'Stationery', 780.00),
		(4, 'USB-C Cable 1m', 'Electronics', 650.00),
		(5, 'Wireless Mouse', 'Electronics', 1850.00),
		(6, 'LED Desk Lamp', 'Electronics', 2400.00),
		(7, 'Cooking Oil 5L', 'FMCG', 3250.00),
		(8, 'Basmati Rice 10kg', 'FMCG', 2980.00),
		(9, 'Tea Bags (Box of 100)', 'FMCG', 890.00),
		(10, 'Printer Cartridge Black', 'Office', 4750.00)
),
series AS (
	SELECT generate_series(1, 360) AS i
)
INSERT INTO staging.flat_sales
	(order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, product_category, unit_price, quantity)
SELECT
	'ORD-' || lpad(s.i::text, 4, '0'),
	DATE '2025-01-01' + make_interval(days => (s.i * 37) % 365),
	c.customer_name,
	c.customer_email,
	c.customer_city,
	p.product_name,
	p.product_category,
	p.unit_price,
	1 + ((s.i * 13) % 24)
FROM series s
JOIN customers c ON c.idx = ((s.i * 7) % 12) + 1
JOIN products p ON p.idx = ((s.i * 11) % 10) + 1;

-- Three rows that break first normal form on purpose: several products in
-- ONE cell, separated by "; ". The quantity (2 of what?) and the unit
-- price (the bundle total, not a per-product price) are ambiguous — a
-- query can no longer tell which products sold, or how many of each.
INSERT INTO staging.flat_sales
	(order_id, order_date, customer_name, customer_email, customer_city,
	 product_name, product_category, unit_price, quantity)
VALUES
	('ORD-9001', '2025-03-14',
		'Karachi Foods & General Store', 'aamir@karachifoods.pk', 'Karachi',
		'A4 Paper Ream 80gsm; Ballpoint Pens (Box of 50); Spiral Notebook A5 (Pack of 6)',
		'Stationery', 2150.00, 2),
	('ORD-9002', '2025-07-22',
		'Ravi Electronics', 'usman@ravielectronics.pk', 'Lahore',
		'USB-C Cable 1m; Wireless Mouse',
		'Electronics', 2500.00, 1),
	('ORD-9003', '2025-11-05',
		'Sindh Wholesale Mart', 'sana@sindhwholesale.pk', 'Hyderabad',
		'Cooking Oil 5L; Basmati Rice 10kg; Tea Bags (Box of 100)',
		'FMCG', 7120.00, 3);
