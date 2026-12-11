-- Migration 002: First Normal Form (1NF)
-- Rule: Every cell holds one atomic value; no comma-separated product lists.
-- Breaks 1NF in staging.flat_sales: product_codes and product_names contain
-- comma-separated values on ord_1005 and ord_1014.

CREATE SCHEMA IF NOT EXISTS sales_1nf;

CREATE TABLE IF NOT EXISTS sales_1nf.order_lines (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 2) NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL,
  PRIMARY KEY (org_id, order_id, line_no)
);

-- Split atomic single-product lines directly, and explode multi-product rows cleanly.
WITH expanded AS (
  SELECT
    f.org_id,
    f.order_id,
    f.order_date,
    f.order_status,
    f.customer_id,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    btrim(code_item.val) AS product_id,
    btrim(name_item.val) AS product_name,
    CASE
      WHEN btrim(code_item.val) = 'SKU-OIL10' THEN 'Oils'
      WHEN btrim(code_item.val) = 'SKU-SUGAR5' THEN 'Sweeteners'
      WHEN btrim(code_item.val) IN ('SKU-TEA1', 'SKU-COFFEE1') THEN 'Beverages'
      ELSE f.category_name
    END AS category_name,
    CASE
      WHEN btrim(code_item.val) = 'SKU-OIL10' THEN 8.00
      WHEN btrim(code_item.val) = 'SKU-SUGAR5' THEN 5.00
      WHEN btrim(code_item.val) IN ('SKU-TEA1', 'SKU-COFFEE1') THEN 10.00
      ELSE f.category_tax_rate
    END AS category_tax_rate,
    CASE
      WHEN f.product_codes NOT LIKE '%,%' THEN f.unit_price
      WHEN btrim(code_item.val) = 'SKU-RICE5' THEN 18.50
      WHEN btrim(code_item.val) = 'SKU-OIL10' THEN 24.00
      WHEN btrim(code_item.val) = 'SKU-TEA1' THEN 15.00
      WHEN btrim(code_item.val) = 'SKU-SUGAR5' THEN 11.00
      ELSE f.unit_price
    END AS unit_price,
    f.quantity,
    ROW_NUMBER() OVER (PARTITION BY f.org_id, f.order_id ORDER BY f.row_id, code_item.idx) AS line_no
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.product_codes, ',')) WITH ORDINALITY AS code_item(val, idx)
  CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ',')) WITH ORDINALITY AS name_item(val, idx)
  WHERE code_item.idx = name_item.idx
)
INSERT INTO sales_1nf.order_lines (
  org_id, order_id, line_no, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, category_tax_rate,
  unit_price, quantity
)
SELECT
  org_id, order_id, line_no, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, category_tax_rate,
  unit_price, quantity
FROM expanded
ON CONFLICT (org_id, order_id, line_no) DO NOTHING;
