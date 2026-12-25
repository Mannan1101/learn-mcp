-- Migration 005: Least-privilege connector role, forced Row-Level Security,
-- Lesson 19.10 hardening (no TRUNCATE, no schema DDL, no SECURITY DEFINER leaks),
-- and indexes for paginated list_orders queries.

-- 1. Create the connector role in SQL with NOBYPASSRLS (never via Neon Console,
-- which would enroll the role in neon_superuser and grant BYPASSRLS).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      WITH LOGIN NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  ELSE
    ALTER ROLE stockroom_app
      WITH LOGIN NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

-- 2. Least-privilege schema & table permissions (read/write rows only; no DDL).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

REVOKE ALL ON schema_migrations FROM PUBLIC, stockroom_app;

GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, customers, products, orders, order_items
  TO stockroom_app;

GRANT SELECT, INSERT
  ON staging.flat_sales
  TO stockroom_app;

-- 3. Lesson 19.10: RLS does not apply to TRUNCATE. Revoke TRUNCATE and add
-- BEFORE TRUNCATE guards so neither the connector role nor owner can wipe tables.
REVOKE TRUNCATE ON categories, customers, products, orders, order_items FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON staging.flat_sales FROM PUBLIC, stockroom_app;

CREATE OR REPLACE FUNCTION forbid_business_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is disabled on multi-tenant table %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS no_truncate_categories ON categories;
CREATE TRIGGER no_truncate_categories
  BEFORE TRUNCATE ON categories
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_customers ON customers;
CREATE TRIGGER no_truncate_customers
  BEFORE TRUNCATE ON customers
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_products ON products;
CREATE TRIGGER no_truncate_products
  BEFORE TRUNCATE ON products
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_orders ON orders;
CREATE TRIGGER no_truncate_orders
  BEFORE TRUNCATE ON orders
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_order_items ON order_items;
CREATE TRIGGER no_truncate_order_items
  BEFORE TRUNCATE ON order_items
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_flat_sales ON staging.flat_sales;
CREATE TRIGGER no_truncate_flat_sales
  BEFORE TRUNCATE ON staging.flat_sales
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

-- 4. Enable and FORCE Row-Level Security for ALL roles on every business table.
-- Omitting a TO <role> target applies the policy to every role, failing closed
-- when app.tenant_id is unset or empty.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON categories;
CREATE POLICY tenant_isolation ON categories
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON customers;
CREATE POLICY tenant_isolation ON customers
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON orders;
CREATE POLICY tenant_isolation ON orders
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON order_items;
CREATE POLICY tenant_isolation ON order_items
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- 5. Supporting indexes for tenant-scoped pagination and filter queries.
CREATE INDEX IF NOT EXISTS idx_orders_org_date_id
  ON orders (org_id, order_date DESC, order_id DESC);

CREATE INDEX IF NOT EXISTS idx_orders_org_status_customer
  ON orders (org_id, status, customer_id);

CREATE INDEX IF NOT EXISTS idx_order_items_org_product
  ON order_items (org_id, product_id);
