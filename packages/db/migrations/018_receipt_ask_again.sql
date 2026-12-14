-- A question about a receipt could be lost when reading it took more than five minutes. Ask again where it is still open.
UPDATE receipts SET asked_at = NULL WHERE txn_id IS NULL AND asked_at IS NOT NULL AND source = 'telegram';
