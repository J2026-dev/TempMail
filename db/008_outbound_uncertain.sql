-- A remote SMTP server may accept a recipient immediately before the local
-- delivery checkpoint fails. This state must not be retried automatically.
ALTER TABLE outbound_queue DROP CONSTRAINT IF EXISTS outbound_queue_status_check;
ALTER TABLE outbound_queue ADD CONSTRAINT outbound_queue_status_check
  CHECK (status IN ('queued', 'sending', 'retry', 'sent', 'failed', 'uncertain'));
ALTER TABLE sent_messages DROP CONSTRAINT IF EXISTS sent_messages_status_check;
ALTER TABLE sent_messages ADD CONSTRAINT sent_messages_status_check
  CHECK (status IN ('draft', 'queued', 'sending', 'sent', 'failed', 'uncertain'));
