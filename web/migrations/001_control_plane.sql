BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS cp_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  platform_role TEXT NOT NULL DEFAULT 'admin' CHECK (platform_role IN ('platform_admin', 'admin')),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cp_companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  active BOOLEAN NOT NULL DEFAULT true,
  db_host TEXT,
  db_port INTEGER NOT NULL DEFAULT 3306,
  db_name TEXT,
  db_user TEXT,
  db_password_ciphertext TEXT,
  db_ssl BOOLEAN NOT NULL DEFAULT false,
  llm_provider TEXT NOT NULL DEFAULT 'gemini',
  llm_model TEXT NOT NULL DEFAULT 'gemini-3.5-flash-lite',
  llm_api_key_ciphertext TEXT,
  memory_enabled BOOLEAN NOT NULL DEFAULT false,
  catalog_enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cp_memberships (
  company_id UUID NOT NULL REFERENCES cp_companies(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES cp_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'company_admin' CHECK (role IN ('company_admin', 'company_viewer')),
  PRIMARY KEY (company_id, user_id)
);

CREATE TABLE IF NOT EXISTS cp_allowed_numbers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES cp_companies(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  phone_id TEXT NOT NULL,
  label TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, phone_id)
);

CREATE TABLE IF NOT EXISTS cp_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES cp_companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'indexed', 'failed', 'removed')),
  status_detail TEXT,
  uploaded_by UUID REFERENCES cp_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  indexed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS cp_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES cp_companies(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  question TEXT,
  row_count INTEGER,
  byte_size BIGINT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, relative_path)
);

CREATE TABLE IF NOT EXISTS cp_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID REFERENCES cp_companies(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES cp_users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cp_allowed_numbers_lookup_idx ON cp_allowed_numbers (phone_id, active);
CREATE INDEX IF NOT EXISTS cp_documents_company_idx ON cp_documents (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cp_reports_company_idx ON cp_reports (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cp_audit_company_idx ON cp_audit_log (company_id, created_at DESC);

COMMIT;
