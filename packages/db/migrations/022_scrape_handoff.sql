-- A live view the owner uses to pass a screen the scraper cannot (a CAPTCHA, a popup before the login).
-- The worker writes covered pictures and reads the owner's clicks; nothing else passes through here.
CREATE TABLE scrape_handoffs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login_id    uuid NOT NULL REFERENCES account_logins(id) ON DELETE CASCADE,
  kind        text NOT NULL,                      -- captcha | screen
  status      text NOT NULL DEFAULT 'waiting',    -- waiting | moved | done | cancelled | expired | unsafe | error
  frame_enc   text,                               -- the latest covered picture (encrypted); emptied when the view ends
  frame_at    timestamptz,
  width       int NOT NULL,
  height      int NOT NULL,
  clicks      jsonb NOT NULL DEFAULT '[]',
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE INDEX scrape_handoffs_waiting ON scrape_handoffs(user_id) WHERE status = 'waiting';
