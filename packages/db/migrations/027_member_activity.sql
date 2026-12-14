-- What the additional users open, next to what they change: the owner sees all of it in one list.
-- Rows about looking are written as already handled, so no message is sent about them.
ALTER TABLE member_events ADD COLUMN device_id uuid REFERENCES member_devices(id) ON DELETE SET NULL;
ALTER TABLE member_events ADD COLUMN txn_id uuid REFERENCES transactions(id) ON DELETE SET NULL;
CREATE INDEX member_events_by_member ON member_events(member_id, created_at DESC);
CREATE INDEX member_events_by_txn ON member_events(txn_id) WHERE txn_id IS NOT NULL;
