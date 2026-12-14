-- Non-blocking OTP (plan §6.2): a code typed in the web UI is stored briefly (encrypted) and used
-- by the next scrape attempt; the scrape itself never waits for a human.
ALTER TABLE account_logins ADD COLUMN otp_code_enc text;
ALTER TABLE account_logins ADD COLUMN otp_code_at timestamptz;
ALTER TABLE account_logins ADD COLUMN otp_notified_at timestamptz;
CREATE INDEX job_runs_job ON job_runs(job, started_at DESC);
