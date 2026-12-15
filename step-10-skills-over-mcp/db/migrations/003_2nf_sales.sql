-- Migration 003: Second Normal Form (2NF)
-- Rule: Every non-key column must depend on the WHOLE composite key (org_id, order_id, product_id),
-- not just part of it.
-- Breaks 2NF in sales_1nf.order_lines:
--   - order_date, order_status, customer_* depend only on (org_id, order_id).
--   - product_name, category_name, category_tax_rate depend only on (org_id, product_id).

CREATE SCHEMA IF NOT EXISTS sales_2nf;

CREATE TABLE IF NOT EXISTS sales_2nf.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS sales_2nf.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 2) NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL,
  PRIMARY KEY (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS sales_2nf.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL,
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES sales_2nf.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES sales_2nf.products (org_id, product_id)
);

INSERT INTO sales_2nf.orders (
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city
FROM sales_1nf.order_lines
ORDER BY org_id, order_id, line_no
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO sales_2nf.products (
  org_id, product_id, product_name, category_name, category_tax_rate, catalog_price
)
SELECT DISTINCT ON (org_id, product_id)
  org_id, product_id, product_name, category_name, category_tax_rate, unit_price
FROM sales_1nf.order_lines
ORDER BY org_id, product_id, order_date DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO sales_2nf.order_items (
  org_id, order_id, product_id, unit_price, quantity
)
SELECT
  org_id, order_id, product_id, unit_price, quantity
FROM sales_1nf.order_lines
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
