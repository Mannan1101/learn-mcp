-- Migration 004: Third Normal Form (3NF)
-- Rule: No non-key column may depend on another non-key column.
-- Breaks 3NF in sales_2nf:
--   - In sales_2nf.orders, customer_name / customer_email / customer_city depend on customer_id, not order_id.
--   - In sales_2nf.products, category_tax_rate depends on category_name, not product_id.
-- Copy kept on purpose:
--   - order_items.unit_price stays on each line item so historical invoice totals
--     do not change when products.catalog_price is updated later.
-- Multi-tenancy:
--   - Every table includes org_id in its primary key and every foreign key includes org_id
--     so no row can ever reference a row belonging to another company.

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  tax_rate NUMERIC(5, 2) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  catalog_price NUMERIC(10, 2) NOT NULL CHECK (catalog_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'fulfilled', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Populate canonical 3NF tables from sales_2nf for org_stockroom_demo.
INSERT INTO categories (org_id, category_id, name, tax_rate)
SELECT DISTINCT ON (org_id, category_name)
  org_id,
  'cat_' || lower(regexp_replace(category_name, '[^a-zA-Z0-9]+', '_', 'g')),
  category_name,
  category_tax_rate
FROM sales_2nf.products
ON CONFLICT (org_id, category_id) DO NOTHING;

-- Canonicalize customer city using their earliest/primary city ("Karachi" for Karachi Foods).
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM sales_2nf.orders
ORDER BY org_id, customer_id, order_date ASC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price)
SELECT
  p.org_id,
  p.product_id,
  'cat_' || lower(regexp_replace(p.category_name, '[^a-zA-Z0-9]+', '_', 'g')),
  p.product_id,
  p.product_name,
  p.catalog_price
FROM sales_2nf.products p
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
SELECT
  org_id,
  order_id,
  customer_id,
  order_date,
  order_status
FROM sales_2nf.orders
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  org_id,
  order_id,
  product_id,
  quantity,
  unit_price
FROM sales_2nf.order_items
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
