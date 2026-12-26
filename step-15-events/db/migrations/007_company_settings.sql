-- Migration 007: Per-company settings stored in Neon under forced RLS and cached
-- in Workers KV under tenantKey(ctx, "settings").
CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'EUR', 'GBP')),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  high_value_order_threshold NUMERIC(12, 2) NOT NULL DEFAULT 50000.00 CHECK (high_value_order_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app;

DROP TRIGGER IF EXISTS no_truncate_company_settings ON company_settings;
CREATE TRIGGER no_truncate_company_settings
  BEFORE TRUNCATE ON company_settings
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_settings;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
