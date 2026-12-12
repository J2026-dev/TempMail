ALTER TABLE messages ADD COLUMN IF NOT EXISTS raw_bytes BYTEA;
ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS forward_draft JSONB;

CREATE TABLE IF NOT EXISTS outbound_delivered_recipients (
  queue_id UUID NOT NULL REFERENCES outbound_queue(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  PRIMARY KEY (queue_id, address)
);

CREATE TABLE IF NOT EXISTS telegram_processed_updates (
  bot_fingerprint TEXT NOT NULL,
  update_id BIGINT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_fingerprint, update_id)
);
CREATE INDEX IF NOT EXISTS telegram_processed_updates_age_idx ON telegram_processed_updates(claimed_at);
