-- Several additional users: same site, same rights. The code a device was connected with says whose it is.
DROP INDEX members_one_active;
-- The name tells them apart in alerts and in the history.
CREATE UNIQUE INDEX members_active_name ON members(user_id, lower(name)) WHERE removed_at IS NULL;
-- One Telegram account belongs to one of them.
CREATE UNIQUE INDEX members_active_telegram ON members(telegram_user_id) WHERE removed_at IS NULL AND telegram_user_id IS NOT NULL;
-- Who did it; empty for strangers.
ALTER TABLE member_events ADD COLUMN member_id uuid REFERENCES members(id) ON DELETE SET NULL;
