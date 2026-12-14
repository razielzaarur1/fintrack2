-- A transaction you took OUT of a trip must not be tagged into it again automatically.
CREATE TABLE IF NOT EXISTS trip_exclusions (
  trip_id  uuid NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  txn_id   uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  PRIMARY KEY (trip_id, txn_id)
);
