-- Copies made from links before the page reader opened the hidden parts of a page are incomplete:
-- sending such a link again reads it anew.
ALTER TABLE receipts ADD COLUMN reread boolean NOT NULL DEFAULT false;
UPDATE receipts SET reread = true WHERE url_enc IS NOT NULL;
