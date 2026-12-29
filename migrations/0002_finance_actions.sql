CREATE TABLE IF NOT EXISTS agent_finance_actions (
  id TEXT PRIMARY KEY,
  resource TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'applied', 'declined', 'unknown', 'expired')),
  expires_at INTEGER NOT NULL
);
