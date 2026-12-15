ALTER TABLE quarantine_rows ADD COLUMN expires_at_ms INTEGER;
CREATE INDEX IF NOT EXISTS idx_lc_quarantine_expires ON quarantine_rows(expires_at_ms);
