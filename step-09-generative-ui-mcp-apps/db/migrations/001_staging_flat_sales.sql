-- Migration 001: Load a year of messy flat sales spreadsheet rows into staging.flat_sales.
-- Intentional spreadsheet flaws demonstrated here:
-- 1) 1NF violation: some rows pack multiple products in product_codes / product_names.
-- 2) Update anomaly: Karachi Foods appears with two different cities ("Karachi" vs "Karachi South").
-- 3) 3NF / price drift: category_tax_rate repeats on every row, and unit_price changes mid-year.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_codes TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5, 2) NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_codes, product_names, category_name, category_tax_rate,
  unit_price, quantity
)
SELECT * FROM (
  VALUES
    ('org_stockroom_demo', 'ord_1001', DATE '2026-01-12', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'SKU-RICE5', '5kg Basmati Rice', 'Grains', 5.00, 18.50, 20),
    ('org_stockroom_demo', 'ord_1001', DATE '2026-01-12', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'SKU-OIL10', '10L Cooking Oil', 'Oils', 8.00, 24.00, 10),
    ('org_stockroom_demo', 'ord_1002', DATE '2026-01-25', 'fulfilled', 'cust_lt', 'Lahore Traders', 'sara@lahoretraders.pk', 'Lahore', 'SKU-FLOUR10', '10kg Wheat Flour', 'Grains', 5.00, 12.00, 35),
    ('org_stockroom_demo', 'ord_1003', DATE '2026-02-08', 'fulfilled', 'cust_im', 'Islamabad Mart', 'omar@isbmart.pk', 'Islamabad', 'SKU-TEA1', '1kg Black Tea', 'Beverages', 10.00, 15.00, 25),
    ('org_stockroom_demo', 'ord_1004', DATE '2026-02-19', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi South', 'SKU-SUGAR5', '5kg Cane Sugar', 'Sweeteners', 5.00, 11.00, 30),
    -- 1NF violation: multiple products packed into one spreadsheet cell!
    ('org_stockroom_demo', 'ord_1005', DATE '2026-03-04', 'fulfilled', 'cust_lt', 'Lahore Traders', 'sara@lahoretraders.pk', 'Lahore', 'SKU-RICE5, SKU-OIL10', '5kg Basmati Rice, 10L Cooking Oil', 'Grains', 5.00, 42.50, 8),
    ('org_stockroom_demo', 'ord_1006', DATE '2026-03-18', 'fulfilled', 'cust_ps', 'Peshawar Supply', 'bilal@peshawarsupply.pk', 'Peshawar', 'SKU-LENTIL5', '5kg Red Lentils', 'Grains', 5.00, 14.00, 40),
    ('org_stockroom_demo', 'ord_1007', DATE '2026-04-06', 'fulfilled', 'cust_qd', 'Quetta Depot', 'hina@quettadepot.pk', 'Quetta', 'SKU-OIL10', '10L Cooking Oil', 'Oils', 8.00, 24.00, 18),
    ('org_stockroom_demo', 'ord_1008', DATE '2026-04-21', 'cancelled', 'cust_mw', 'Multan Wholesale', 'zain@multanwholesale.pk', 'Multan', 'SKU-TEA1', '1kg Black Tea', 'Beverages', 10.00, 15.00, 12),
    ('org_stockroom_demo', 'ord_1009', DATE '2026-05-09', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'SKU-RICE5', '5kg Basmati Rice', 'Grains', 5.00, 18.50, 50),
    ('org_stockroom_demo', 'ord_1010', DATE '2026-05-24', 'fulfilled', 'cust_im', 'Islamabad Mart', 'omar@isbmart.pk', 'Islamabad', 'SKU-COFFEE1', '1kg Roast Coffee', 'Beverages', 10.00, 28.00, 15),
    ('org_stockroom_demo', 'ord_1011', DATE '2026-06-11', 'fulfilled', 'cust_lt', 'Lahore Traders', 'sara@lahoretraders.pk', 'Lahore', 'SKU-OIL10', '10L Cooking Oil', 'Oils', 8.00, 25.50, 22),
    ('org_stockroom_demo', 'ord_1012', DATE '2026-06-27', 'fulfilled', 'cust_mw', 'Multan Wholesale', 'zain@multanwholesale.pk', 'Multan', 'SKU-FLOUR10', '10kg Wheat Flour', 'Grains', 5.00, 12.00, 45),
    ('org_stockroom_demo', 'ord_1013', DATE '2026-07-14', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi South', 'SKU-RICE5', '5kg Basmati Rice', 'Grains', 5.00, 21.00, 60),
    -- 1NF violation #2: repeating group in one cell
    ('org_stockroom_demo', 'ord_1014', DATE '2026-07-29', 'fulfilled', 'cust_ps', 'Peshawar Supply', 'bilal@peshawarsupply.pk', 'Peshawar', 'SKU-TEA1, SKU-SUGAR5', '1kg Black Tea, 5kg Cane Sugar', 'Beverages', 10.00, 26.00, 10),
    ('org_stockroom_demo', 'ord_1015', DATE '2026-08-10', 'fulfilled', 'cust_im', 'Islamabad Mart', 'omar@isbmart.pk', 'Islamabad', 'SKU-OIL10', '10L Cooking Oil', 'Oils', 8.00, 25.50, 30),
    ('org_stockroom_demo', 'ord_1016', DATE '2026-08-23', 'fulfilled', 'cust_qd', 'Quetta Depot', 'hina@quettadepot.pk', 'Quetta', 'SKU-LENTIL5', '5kg Red Lentils', 'Grains', 5.00, 14.50, 32),
    ('org_stockroom_demo', 'ord_1017', DATE '2026-09-07', 'fulfilled', 'cust_lt', 'Lahore Traders', 'sara@lahoretraders.pk', 'Lahore', 'SKU-COFFEE1', '1kg Roast Coffee', 'Beverages', 10.00, 28.00, 20),
    ('org_stockroom_demo', 'ord_1018', DATE '2026-09-22', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'SKU-OIL10', '10L Cooking Oil', 'Oils', 8.00, 25.50, 35),
    ('org_stockroom_demo', 'ord_1019', DATE '2026-10-05', 'fulfilled', 'cust_mw', 'Multan Wholesale', 'zain@multanwholesale.pk', 'Multan', 'SKU-RICE5', '5kg Basmati Rice', 'Grains', 5.00, 21.00, 40),
    ('org_stockroom_demo', 'ord_1020', DATE '2026-10-19', 'fulfilled', 'cust_im', 'Islamabad Mart', 'omar@isbmart.pk', 'Islamabad', 'SKU-SUGAR5', '5kg Cane Sugar', 'Sweeteners', 5.00, 11.50, 50),
    ('org_stockroom_demo', 'ord_1021', DATE '2026-11-08', 'fulfilled', 'cust_kf', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'SKU-RICE5', '5kg Basmati Rice', 'Grains', 5.00, 21.00, 70),
    ('org_stockroom_demo', 'ord_1022', DATE '2026-11-21', 'pending', 'cust_lt', 'Lahore Traders', 'sara@lahoretraders.pk', 'Lahore', 'SKU-TEA1', '1kg Black Tea', 'Beverages', 10.00, 15.50, 28),
    ('org_stockroom_demo', 'ord_1023', DATE '2026-12-02', 'fulfilled', 'cust_ps', 'Peshawar Supply', 'bilal@peshawarsupply.pk', 'Peshawar', 'SKU-FLOUR10', '10kg Wheat Flour', 'Grains', 5.00, 12.50, 55)
) AS seed(
  org_id, order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_codes, product_names, category_name, category_tax_rate,
  unit_price, quantity
)
WHERE NOT EXISTS (
  SELECT 1 FROM staging.flat_sales WHERE org_id = 'org_stockroom_demo'
);
