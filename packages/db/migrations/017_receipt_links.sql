-- Receipts that wait for their transaction.
ALTER TABLE receipts ADD COLUMN auto_match boolean NOT NULL DEFAULT true;  -- false after you detached it yourself
ALTER TABLE receipts ADD COLUMN asked_at timestamptz;                      -- when Telegram asked which transaction it is
CREATE INDEX receipts_txn ON receipts(txn_id);
CREATE INDEX receipts_hash ON receipts(user_id, sha256);
