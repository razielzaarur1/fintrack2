-- Amounts you fixed in the budget plan ("daycare is 3,300 now"): the planner keeps them and fits the rest around them.
CREATE TABLE IF NOT EXISTS budget_pins (
  category_id  uuid PRIMARY KEY REFERENCES categories(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount       numeric(14,2) NOT NULL CHECK (amount >= 0),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
