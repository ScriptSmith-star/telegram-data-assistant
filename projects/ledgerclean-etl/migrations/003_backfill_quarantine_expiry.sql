-- Backfill expires_at_ms for legacy rows created under migration 001 before retention TTL existed.
-- Uses the default 30-day retention window anchored to created_at_ms (2592000000 ms).
UPDATE quarantine_rows
SET expires_at_ms = CASE
    WHEN created_at_ms IS NOT NULL THEN created_at_ms + 2592000000
    ELSE CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 2592000000
END
WHERE expires_at_ms IS NULL;
