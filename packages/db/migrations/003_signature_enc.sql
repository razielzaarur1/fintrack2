-- Encrypted plaintext signature (normalized merchant), so the engine can load history and do
-- fuzzy matching without re-normalizing every row. The blind index stays the lookup key.
ALTER TABLE transactions ADD COLUMN signature_enc text;
ALTER TABLE transactions ADD COLUMN legacy_external_id text;   -- id from the old FinTrack (import)
ALTER TABLE transactions ADD COLUMN source text NOT NULL DEFAULT 'scrape';  -- scrape | manual | csv | import
CREATE INDEX tx_legacy_open ON transactions(account_id, txn_date) WHERE legacy_external_id IS NOT NULL;
