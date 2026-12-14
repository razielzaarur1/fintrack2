-- New scrape times: cards every 4 hours, banks every 6, between 08:00 and midnight. They are the new defaults, and
-- settings saved earlier are moved to them (recorded in the settings history, so it can be undone).
WITH old AS (SELECT user_id, value FROM settings WHERE grp = 'scrape'),
moved AS (
  UPDATE settings s SET updated_at = now(), value = jsonb_set(
    jsonb_set(s.value, '{intervalHours}', COALESCE(s.value->'intervalHours', '{}'::jsonb) || '{"bank":6,"credit_card":4}'::jsonb),
    '{allowedHours}', '{"from":"08:00","to":"00:00"}'::jsonb)
  FROM old WHERE s.user_id = old.user_id AND s.grp = 'scrape'
  RETURNING s.user_id, old.value AS was, s.value AS is_now
)
INSERT INTO settings_history(user_id, grp, before, after, actor) SELECT user_id, 'scrape', was, is_now, 'system' FROM moved;
