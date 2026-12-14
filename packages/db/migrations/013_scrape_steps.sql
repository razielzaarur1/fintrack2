-- The live progress of a scrape: [{key, status, at, ms, detail}]. Details hold counts only – no names, no amounts.
ALTER TABLE scrape_runs ADD COLUMN IF NOT EXISTS steps jsonb NOT NULL DEFAULT '[]';
