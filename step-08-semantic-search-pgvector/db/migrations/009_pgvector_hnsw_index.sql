-- Migration 009: HNSW vector indexes (cosine distance) and full-text GIN index
-- on policy_passages and products. Note: at small row counts Postgres's planner
-- prefers fast exact sequential scans; HNSW starts paying off as passage count grows.
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_hnsw
  ON products
  USING hnsw (description_embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_policy_passages_search_tsv
  ON policy_passages
  USING gin (search_tsv);
