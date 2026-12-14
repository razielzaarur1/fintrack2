-- Gemini's opinion per transaction: a probability distribution over categories (not a single answer).
-- The classification engine adds it as one more piece of evidence, weighted together with the rest.
CREATE TABLE IF NOT EXISTS ai_opinions (
  txn_id      uuid PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
  candidates  jsonb NOT NULL,          -- [{categoryId, p}], p in 0..1, sorted
  reason      text,
  model       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Results of a full-history AI scan, grouped for the review queue. Manual classifications are never changed.
CREATE TABLE IF NOT EXISTS ai_scan_results (
  id               bigserial PRIMARY KEY,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scan_id          uuid NOT NULL,
  txn_id           uuid NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  kind             text NOT NULL,       -- newly_classified | changed | ai_boosted | manual_mismatch | ai_disagrees | still_unclassified
  before_category  uuid,
  before_source    text,
  before_conf      numeric,
  after_category   uuid,
  after_conf       numeric,
  ai_top           uuid,
  ai_p             numeric,
  status           text NOT NULL DEFAULT 'open',   -- open | accepted | kept | reverted
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_scan_results_open ON ai_scan_results(user_id, status, kind);
