-- Migration 0002 (D1 AUTH_DB): Tenant routing registry mapping each company org_id
-- to its isolation tier ("shared" | "dedicated") and Hyperdrive binding name.
CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" TEXT PRIMARY KEY NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL CHECK ("tier" IN ('shared', 'dedicated')) DEFAULT 'shared',
  "db_binding" TEXT NOT NULL CHECK ("db_binding" IN ('HYPERDRIVE', 'ENTERPRISE_HYPERDRIVE')) DEFAULT 'HYPERDRIVE',
  "created_at" INTEGER NOT NULL
);
