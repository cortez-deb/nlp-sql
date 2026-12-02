ALTER TABLE cp_documents
  ADD COLUMN IF NOT EXISTS notify_phone_id TEXT;
