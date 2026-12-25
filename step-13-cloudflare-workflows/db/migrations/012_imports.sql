-- Migration 012: Background CSV bulk order imports + per-row error reporting + idempotent order keys.
CREATE TABLE IF NOT EXISTS imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')
  ),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  rows_done INTEGER NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS import_row_errors (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  raw_summary TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_row_number INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_import_row
  ON orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON imports TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON import_row_errors TO stockroom_app;
REVOKE TRUNCATE ON imports, import_row_errors FROM PUBLIC, stockroom_app;

DROP TRIGGER IF EXISTS no_truncate_imports ON imports;
CREATE TRIGGER no_truncate_imports
  BEFORE TRUNCATE ON imports
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_import_row_errors ON import_row_errors;
CREATE TRIGGER no_truncate_import_row_errors
  BEFORE TRUNCATE ON import_row_errors
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON imports;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE import_row_errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_row_errors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON import_row_errors;
CREATE POLICY tenant_isolation ON import_row_errors
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
