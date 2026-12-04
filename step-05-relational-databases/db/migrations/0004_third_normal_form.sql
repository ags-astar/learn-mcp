-- 0004_third_normal_form.sql — 3NF: no fact depends on another non-key fact.
--
-- The rule: no column may depend on a column that is not the key. Each
-- fact lives once, in the table it describes.
--
-- What breaks it after 2NF: products.product_category is a fact about
-- the CATEGORY, repeated on every product in that category. The category
-- name is stored once per product, so it can drift ('Stationery' on
-- one product, 'stationery' on another), renaming a category means
-- updating many rows, and a category with no products yet has nowhere
-- to live — the same three anomalies, one level down. A category is a
-- thing of its own, with its own identity, so it gets its own table.
--
-- The fix: sales.categories, one row per category, and products keeps
-- only the category_id (a foreign key, org_id included, like every
-- other key). After this migration the design is:
--   categories (org_id, category_id) — 4 rows
--   products   (org_id, product_id) — 10 rows, category_id -> categories
--   customers  (org_id, customer_id) — 12 rows
--   orders     (org_id, order_id) — 363 rows, customer_id -> customers
--   order_items (org_id, order_id, product_id) — 368 rows, the sale
--     price kept as a deliberate copy (see the column comment in 0003).
--
-- Re-runnable: the categories insert is ON CONFLICT DO NOTHING, the
-- column is added IF NOT EXISTS, the backfill runs only while the old
-- column still exists (dynamic SQL, so a re-run after the column is
-- gone does not fail at plan time), SET NOT NULL is idempotent, the
-- foreign key is added in a DO block that swallows duplicate_object,
-- and the old column is dropped IF EXISTS.

CREATE TABLE IF NOT EXISTS sales.categories (
	org_id TEXT NOT NULL,
	category_id TEXT NOT NULL,
	category_name TEXT NOT NULL,
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, category_name)
);

COMMENT ON TABLE sales.categories IS
	'One row per product category. A category exists whether or not any product uses it yet.';

-- One category row per distinct category name in products.
INSERT INTO sales.categories
	(org_id, category_id, category_name)
SELECT DISTINCT
	'demo-stockroom',
	'cat-' || substr(md5(product_category), 1, 12),
	product_category
FROM sales.products
WHERE org_id = 'demo-stockroom'
ON CONFLICT (org_id, category_id) DO NOTHING;

-- Point every product at its category row.
ALTER TABLE sales.products ADD COLUMN IF NOT EXISTS category_id TEXT;

-- Backfill, but only while product_category still exists: on a re-run
-- the column is already gone, and the dynamic SQL keeps the re-run
-- from failing at plan time on the missing column.
DO $$ BEGIN
	IF EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'sales'
		AND table_name = 'products'
		AND column_name = 'product_category'
	) THEN
		EXECUTE $q$
			UPDATE sales.products p
			SET category_id = c.category_id
			FROM sales.categories c
			WHERE c.org_id = p.org_id
			AND c.category_name = p.product_category
		$q$;
	END IF;
END $$;

ALTER TABLE sales.products ALTER COLUMN category_id SET NOT NULL;

DO $$ BEGIN
	ALTER TABLE sales.products ADD CONSTRAINT products_category_fk
		FOREIGN KEY (org_id, category_id)
		REFERENCES sales.categories (org_id, category_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- The category name now lives only in categories. Dropping the column
-- is the step that makes the 3NF rule true instead of just intended.
ALTER TABLE sales.products DROP COLUMN IF EXISTS product_category;
