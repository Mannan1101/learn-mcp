-- Migration 015: Transactional event outbox for Step 15 (MCP Events extension).
CREATE TABLE IF NOT EXISTS event_outbox (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_created
  ON event_outbox (org_id, created_at DESC);

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_event_outbox ON event_outbox;
CREATE POLICY tenant_isolation_event_outbox ON event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON event_outbox TO stockroom_app;
