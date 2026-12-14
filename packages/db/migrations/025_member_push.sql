-- Push messages about new transactions to a connected device of an additional user. Each device turns them on for itself.
CREATE TABLE member_push (
  device_id  uuid PRIMARY KEY REFERENCES member_devices(id) ON DELETE CASCADE,
  sub_enc    text NOT NULL,                        -- the browser's address for messages, and its keys
  since      timestamptz NOT NULL DEFAULT now()    -- nothing from before it was turned on
);
CREATE TABLE member_push_sent (
  device_id  uuid NOT NULL REFERENCES member_push(device_id) ON DELETE CASCADE,
  txn_id     uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, txn_id)
);
-- The one "secret" a browser must be given: the public half of the key that signs the messages.
CREATE VIEW member.secrets AS SELECT name, value_enc FROM public.secrets WHERE name = 'vapid_public';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_worker') THEN
    REVOKE ALL ON member_push, member_push_sent FROM fintrack_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fintrack_member') THEN
    GRANT SELECT ON member.secrets TO fintrack_member;
    GRANT SELECT (device_id), INSERT (device_id, sub_enc), UPDATE (sub_enc), DELETE ON member_push TO fintrack_member;
  END IF;
END $$;
