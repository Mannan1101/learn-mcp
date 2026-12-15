-- Migration 010: Per-company playbook settings stored in Neon under forced RLS.
-- Admin-editable data (sales targets, product terms, sign-off steps) is rendered
-- inside the company-playbook skill as quoted data, never raw instructions.
CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_target TEXT NOT NULL DEFAULT 'Meet monthly distributor reorder target with at least 85% fulfilled orders.',
  product_terms TEXT NOT NULL DEFAULT 'Apply catalog unit prices and standard regional pack sizes; never alter historical order unit prices.',
  sign_off_steps TEXT NOT NULL DEFAULT '1. Manager reviews discounts above 10%. 2. Operations confirms stock before fulfillment.',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app;

DROP TRIGGER IF EXISTS no_truncate_company_playbooks ON company_playbooks;
CREATE TRIGGER no_truncate_company_playbooks
  BEFORE TRUNCATE ON company_playbooks
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_playbooks;
CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
