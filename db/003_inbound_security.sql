-- Received mail is stored in messages (folder already exists on existing installs).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS folder TEXT NOT NULL DEFAULT 'inbox'
  CHECK (folder IN ('inbox', 'spam', 'trash'));
ALTER TABLE messages ADD COLUMN IF NOT EXISTS spam_score DOUBLE PRECISION;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS security_tags JSONB NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(security_tags) = 'array');
ALTER TABLE messages ADD COLUMN IF NOT EXISTS auth_summary JSONB NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(auth_summary) = 'object');
CREATE INDEX IF NOT EXISTS messages_mailbox_folder_received_idx
  ON messages (mailbox_id, folder, received_at DESC, id DESC);

-- Mailbox-scoped exceptions; entries never trust an unverified RFC5322 From alone.
CREATE TABLE IF NOT EXISTS sender_whitelist (
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (length(sender) BETWEEN 3 AND 320 AND sender = lower(sender)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, sender)
);
