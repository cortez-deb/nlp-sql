BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS cp_document_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES cp_documents(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES cp_companies(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  tf_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding vector(768),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS cp_document_chunks_company_idx
  ON cp_document_chunks (company_id, document_id);

CREATE INDEX IF NOT EXISTS cp_document_chunks_tf_gin_idx
  ON cp_document_chunks USING GIN (tf_json);

CREATE INDEX IF NOT EXISTS cp_document_chunks_embedding_hnsw_idx
  ON cp_document_chunks USING hnsw (embedding vector_cosine_ops);

COMMIT;
