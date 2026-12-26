-- Migration 008: Enable pgvector, create multi-tenant policy_documents and
-- policy_passages (vector(1024) matching @cf/baai/bge-m3) with forced RLS, and add
-- semantic product descriptions + description_embedding to products.

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024),
  ADD COLUMN IF NOT EXISTS description_embed_model TEXT NOT NULL DEFAULT '';

-- Add a Cold Chain category and thermal vaccine box to demo products alongside
-- clear one-sentence descriptions for every existing SKU.
INSERT INTO categories (org_id, category_id, name, tax_rate)
VALUES ('org_stockroom_demo', 'cat_cold', 'Cold Chain', 5.00)
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, sku, name, catalog_price, description)
VALUES (
  'org_stockroom_demo',
  'SKU-COLD20',
  'cat_cold',
  'SKU-COLD20',
  '20L Insulated Vaccine Carrier',
  145.00,
  'Insulated thermal cold storage carrier engineered for keeping vaccines, biologics, and medicines chilled between 2C and 8C during transit.'
)
ON CONFLICT (org_id, product_id) DO UPDATE SET description = excluded.description;

UPDATE products
SET description = CASE product_id
  WHEN 'SKU-RICE5' THEN 'Long-grain aged basmati rice packed in 5kg moisture-barrier sacks for restaurants and retail shelves.'
  WHEN 'SKU-OIL10' THEN 'Refined sunflower and canola cooking oil in 10L food-grade jerrycans for commercial kitchens.'
  WHEN 'SKU-FLOUR10' THEN 'Fine-milled whole wheat flour in 10kg commercial bakery bags suited for chapatis and bread.'
  WHEN 'SKU-TEA1' THEN 'Strong Kenyan and Assam black tea leaf blend in 1kg foil pouches for chai stalls and offices.'
  WHEN 'SKU-SUGAR5' THEN 'Fine white refined cane sugar in 5kg sealed distributor packs for bakeries and groceries.'
  WHEN 'SKU-LENTIL5' THEN 'Cleaned red split masoor lentils in 5kg bags ready for wholesale dry pantry supply.'
  ELSE description
END
WHERE org_id = 'org_stockroom_demo' AND description = '';

CREATE TABLE IF NOT EXISTS policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_name TEXT NOT NULL,
  embed_model TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  passage_id TEXT NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  PRIMARY KEY (org_id, document_id, line_number),
  UNIQUE (org_id, passage_id),
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE
  ON policy_documents, policy_passages
  TO stockroom_app;

REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app;

DROP TRIGGER IF EXISTS no_truncate_policy_documents ON policy_documents;
CREATE TRIGGER no_truncate_policy_documents
  BEFORE TRUNCATE ON policy_documents
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

DROP TRIGGER IF EXISTS no_truncate_policy_passages ON policy_passages;
CREATE TRIGGER no_truncate_policy_passages
  BEFORE TRUNCATE ON policy_passages
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_business_truncate();

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
