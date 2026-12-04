-- 0002_first_normal_form.sql — 1NF: one value per cell, no repeating groups.
--
-- The rule: every cell holds a single value. A row must not bundle a
-- list of things into one column.
--
-- What breaks it in staging.flat_sales: three rows put several products
-- in ONE product_name cell, separated by '; ':
--   ORD-9001: 'A4 Paper Ream 80gsm; Ballpoint Pens (Box of 50); Spiral Notebook A5 (Pack of 6)'
--   ORD-9002: 'USB-C Cable 1m; Wireless Mouse'
--   ORD-9003: 'Cooking Oil 5L; Basmati Rice 10kg; Tea Bags (Box of 100)'
-- The quantity and unit price on those rows are ambiguous by design:
-- quantity 2 of WHAT, and a unit price that is a bundle total, not a
-- per-product price. No query can tell which products sold, or how many
-- of each.
--
-- The fix: sales.lines_1nf, one row per (order, product). Each bundled
-- row is split with string_to_table() on '; ' into one row per product
-- named in the cell. The split has to make one documented assumption,
-- because the bundle's own numbers are meaningless per product: each
-- split line takes quantity 1 at the product's catalog price (looked up
-- from the single-product rows, where each product has exactly one
-- price). The bundle's line total is therefore NOT preserved — 1NF
-- forces the ambiguity into the open instead of hiding it in one cell.
-- Single-product rows pass through unchanged (their quantity and price
-- are already per-product facts).
--
-- Result: 360 generated rows + 3 + 2 + 3 split rows = 368 rows.
-- Every row is owned by the demo company (org_id 'demo-stockroom',
-- the tenant from step 4 — see 0003 for where the id comes from).
--
-- Re-runnable: the table is truncated first, so re-applying this file
-- restores the 1NF snapshot.

CREATE SCHEMA IF NOT EXISTS sales;

CREATE TABLE IF NOT EXISTS sales.lines_1nf (
	org_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	order_date DATE NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	product_name TEXT NOT NULL,
	product_category TEXT NOT NULL,
	unit_price NUMERIC(10,2) NOT NULL,
	quantity INTEGER NOT NULL CHECK (quantity > 0),
	PRIMARY KEY (org_id, order_id, product_name)
);

COMMENT ON TABLE sales.lines_1nf IS
	'1NF snapshot of the flat import: one row per (order, product), atomic cells. Intermediate stage — the 2NF migration reads from here.';

TRUNCATE sales.lines_1nf;

WITH catalog AS (
	-- Each product's one catalog price, from the rows that name it alone.
	SELECT DISTINCT product_name, product_category, unit_price
	FROM staging.flat_sales
	WHERE product_name NOT LIKE '%;%'
),
split AS (
	-- One row per product named in the cell: a single-product cell
	-- yields one row; a bundled cell yields one row per product.
	SELECT
		f.order_id,
		f.order_date,
		f.customer_name,
		f.customer_email,
		f.customer_city,
		trim(p.product_name) AS product_name,
		f.unit_price AS bundle_price,
		f.quantity AS bundle_quantity,
		f.product_name LIKE '%;%' AS is_bundled
	FROM staging.flat_sales f
	CROSS JOIN LATERAL string_to_table(f.product_name, '; ') AS p(product_name)
)
INSERT INTO sales.lines_1nf
	(org_id, order_id, order_date, customer_name, customer_email,
	 customer_city, product_name, product_category, unit_price, quantity)
SELECT
	'demo-stockroom',
	s.order_id,
	s.order_date,
	s.customer_name,
	s.customer_email,
	s.customer_city,
	s.product_name,
	c.product_category,
	-- A bundled line is re-priced at the catalog price: the bundle's
	-- own price was a total, not a per-product price. A normal line
	-- keeps its own price (which equals the catalog price anyway).
	c.unit_price,
	-- A bundled line becomes one unit of each product it named; a
	-- normal line keeps its quantity.
	CASE WHEN s.is_bundled THEN 1 ELSE s.bundle_quantity END
FROM split s
JOIN catalog c ON c.product_name = s.product_name;
