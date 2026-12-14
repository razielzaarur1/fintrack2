-- One-off "pull history again" per login: the next scrape starts this many months back, then the value is cleared.
ALTER TABLE account_logins ADD COLUMN IF NOT EXISTS backfill_months int;
