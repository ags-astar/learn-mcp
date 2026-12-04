-- 0003_second_normal_form.sql — 2NF: every fact depends on the WHOLE key.
--
-- The rule: in a table with a composite key, every other column must
-- depend on the whole key, not on part of it.
--
-- What breaks it in sales.lines_1nf, whose key is
-- (org_id, order_id, product_name):
--   customer_name, customer_email, customer_city depend only on the
--   customer — which the order identifies, not the (order, product)
--   pair. The same customer is repeated on ~30 lines.
--   product_category and the catalog price depend only on
--   product_name — not on the (order, product) pair. The same product
--   is repeated on ~36 lines.
-- So a customer's city and a product's price each live in dozens of
-- places, and a partial update makes them disagree (the update anomaly
-- in scripts/anomalies.sql).
--
-- The fix: extract the facts into the tables they belong to, keyed by
-- their own ids, and leave only the ids behind:
--   sales.customers — one row per customer (id from the email, which
--     is unique per customer in this data; md5 makes the id
--     deterministic, so this migration is re-runnable).
--   sales.products — one row per product (id from the product name),
--     still carrying product_category here: at 2NF the category
--     depends on the whole product key, so it may stay. 3NF moves it.
--   sales.orders — one row per order, pointing at its customer.
--   sales.order_items — one row per (order, product), pointing at its
--     order and its product. unit_price here is the SALE price, copied
--     from the order line (see the column comment: a copy on purpose).
--
-- Every key starts with org_id, and every foreign key includes org_id,
-- so no row can point at another company's row. Counts after this
-- migration: 12 customers, 10 products, 363 orders, 368 order items.
--
-- Re-runnable: tables are created IF NOT EXISTS and rows are inserted
-- ON CONFLICT DO NOTHING, so re-applying this file converges instead
-- of failing on duplicates.

CREATE TABLE IF NOT EXISTS sales.customers (
	org_id TEXT NOT NULL,
	customer_id TEXT NOT NULL,
	customer_name TEXT NOT NULL,
	customer_email TEXT NOT NULL,
	customer_city TEXT NOT NULL,
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, customer_email)
);

CREATE TABLE IF NOT EXISTS sales.products (
	org_id TEXT NOT NULL,
	product_id TEXT NOT NULL,
	product_name TEXT NOT NULL,
	product_category TEXT NOT NULL,
	catalog_unit_price NUMERIC(10,2) NOT NULL CHECK (catalog_unit_price >= 0),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, product_name)
);

CREATE TABLE IF NOT EXISTS sales.orders (
	org_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	order_date DATE NOT NULL,
	customer_id TEXT NOT NULL,
	PRIMARY KEY (org_id, order_id),
	FOREIGN KEY (org_id, customer_id)
		REFERENCES sales.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS sales.order_items (
	org_id TEXT NOT NULL,
	order_id TEXT NOT NULL,
	product_id TEXT NOT NULL,
	unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price >= 0),
	quantity INTEGER NOT NULL CHECK (quantity > 0),
	PRIMARY KEY (org_id, order_id, product_id),
	FOREIGN KEY (org_id, order_id)
		REFERENCES sales.orders (org_id, order_id),
	FOREIGN KEY (org_id, product_id)
		REFERENCES sales.products (org_id, product_id)
);

COMMENT ON TABLE sales.customers IS
	'One row per customer. A customer exists whether or not they have an order — the insert anomaly is gone.';
COMMENT ON TABLE sales.products IS
	'One row per product, at its catalog price. product_category still lives here; 3NF moves it out.';
COMMENT ON TABLE sales.orders IS
	'One row per order, pointing at its customer.';
COMMENT ON TABLE sales.order_items IS
	'One row per (order, product). unit_price is the price charged on this order line.';
COMMENT ON COLUMN sales.order_items.unit_price IS
	'Copy on purpose: the sale price at the time of the order. It must NOT change when the catalog price in products changes, so it is stored on the line even though it duplicates the catalog price.';

-- Customers: one row per distinct customer in the 1NF lines.
INSERT INTO sales.customers
	(org_id, customer_id, customer_name, customer_email, customer_city)
SELECT DISTINCT
	'demo-stockroom',
	'cust-' || substr(md5(customer_email), 1, 12),
	customer_name,
	customer_email,
	customer_city
FROM sales.lines_1nf
WHERE org_id = 'demo-stockroom'
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- Products: one row per distinct product, at its catalog price.
INSERT INTO sales.products
	(org_id, product_id, product_name, product_category, catalog_unit_price)
SELECT DISTINCT
	'demo-stockroom',
	'prod-' || substr(md5(product_name), 1, 12),
	product_name,
	product_category,
	unit_price
FROM sales.lines_1nf
WHERE org_id = 'demo-stockroom'
ON CONFLICT (org_id, product_id) DO NOTHING;

-- Orders: one row per distinct order, pointing at its customer.
INSERT INTO sales.orders
	(org_id, order_id, order_date, customer_id)
SELECT DISTINCT
	l.org_id,
	l.order_id,
	l.order_date,
	c.customer_id
FROM sales.lines_1nf l
JOIN sales.customers c
	ON c.org_id = l.org_id
	AND c.customer_email = l.customer_email
WHERE l.org_id = 'demo-stockroom'
ON CONFLICT (org_id, order_id) DO NOTHING;

-- Order items: one row per 1NF line, pointing at its order and product.
INSERT INTO sales.order_items
	(org_id, order_id, product_id, unit_price, quantity)
SELECT
	l.org_id,
	l.order_id,
	p.product_id,
	l.unit_price,
	l.quantity
FROM sales.lines_1nf l
JOIN sales.products p
	ON p.org_id = l.org_id
	AND p.product_name = l.product_name
WHERE l.org_id = 'demo-stockroom'
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
