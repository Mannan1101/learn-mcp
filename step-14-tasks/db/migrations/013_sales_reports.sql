-- Migration 013: Durable sales report runs managed by Cloudflare Workflows under forced RLS.
CREATE TABLE IF NOT EXISTS sales_reports (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'running' CHECK (
    status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed')
  ),
  current_step TEXT NOT NULL DEFAULT 'init',
  pages_processed INTEGER NOT NULL DEFAULT 0 CHECK (pages_processed >= 0),
  total_orders INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
  total_units INTEGER NOT NULL DEFAULT 0 CHECK (total_units >= 0),
  total_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
  summary_json JSONB,
  approved_by_user_id TEXT,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, run_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app;

DROP TRIGGER IF EXISTS no_truncate_sales_reports ON sales_reports;
CREATE TRIGGER no_truncate_sales_reports
  BEFORE TRUNCATE ON sales_reports
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON sales_reports;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
