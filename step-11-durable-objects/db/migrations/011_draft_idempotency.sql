-- Migration 011: Support idempotent submit_draft retries via optional per-org draft_id.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS draft_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_draft_id
  ON orders (org_id, draft_id)
  WHERE draft_id IS NOT NULL;
