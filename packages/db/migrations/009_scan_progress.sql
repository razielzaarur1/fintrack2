-- Which full scan already reported on this transaction – lets an interrupted scan continue where it stopped.
ALTER TABLE ai_opinions ADD COLUMN IF NOT EXISTS scan_id uuid;
