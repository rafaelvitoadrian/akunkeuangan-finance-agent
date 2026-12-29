ALTER TABLE agent_finance_actions ADD COLUMN reason TEXT;
CREATE INDEX agent_finance_actions_expiry ON agent_finance_actions(expires_at);
CREATE TABLE agent_daily_usage (
  resource TEXT NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (resource, day)
);
CREATE TABLE agent_model_health (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  checked_at INTEGER NOT NULL,
  ok INTEGER,
  code TEXT
);
CREATE TABLE agent_identities (
  identity TEXT PRIMARY KEY,
  resource TEXT NOT NULL UNIQUE
);
