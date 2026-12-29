CREATE TABLE agent_attachments (
  id TEXT PRIMARY KEY,
  resource TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  pages TEXT NOT NULL,
  linked INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX agent_attachments_owner ON agent_attachments(resource, thread_id, expires_at);
