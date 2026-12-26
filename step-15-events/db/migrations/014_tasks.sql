-- Migration 014: Extend sales_reports for MCP Tasks lifecycle (progress_pct, input_required, cancelled, date range).
ALTER TABLE sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN ('running', 'input_required', 'awaiting_approval', 'published', 'refused', 'failed', 'cancelled')
  );

ALTER TABLE sales_reports
  ADD COLUMN IF NOT EXISTS progress_pct INTEGER NOT NULL DEFAULT 10 CHECK (progress_pct BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS start_date TEXT,
  ADD COLUMN IF NOT EXISTS end_date TEXT,
  ADD COLUMN IF NOT EXISTS status_message TEXT;
