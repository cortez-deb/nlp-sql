-- Extend cp_document_chunks with structured metadata from the advanced processor.
-- All new columns are optional (NULL-able) so the migration is non-destructive.

ALTER TABLE cp_document_chunks
  ADD COLUMN IF NOT EXISTS content_types  TEXT,          -- e.g. "text", "text+table", "text+image"
  ADD COLUMN IF NOT EXISTS page_number    INTEGER,       -- originating page (PDF / structured docs)
  ADD COLUMN IF NOT EXISTS has_table      BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS has_image      BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tables_html    TEXT,          -- JSON-encoded array of HTML table strings
  ADD COLUMN IF NOT EXISTS image_refs     TEXT,          -- comma-separated image storage keys
  ADD COLUMN IF NOT EXISTS raw_text       TEXT;          -- rawText before AI enhancement (for BM25)
