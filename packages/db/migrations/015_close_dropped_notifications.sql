-- Retries now go on longer (8 attempts instead of 5). Messages that the earlier version had already given up
-- on must not suddenly arrive now, weeks late: close them without sending.
UPDATE notifications_outbox SET sent_at = now(), error = 'skipped' WHERE sent_at IS NULL AND attempts >= 5;
