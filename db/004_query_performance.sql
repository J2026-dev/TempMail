-- Sidebar counts touch only unread inbox entries.
CREATE INDEX IF NOT EXISTS messages_inbox_unread_mailbox_idx
  ON messages (mailbox_id) WHERE folder = 'inbox' AND is_unread = true;
-- Support stable ordering without sorting equal timestamps.
CREATE INDEX IF NOT EXISTS messages_mailbox_order_idx
  ON messages (mailbox_id, received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS messages_starred_order_idx
  ON messages (mailbox_id, received_at DESC, id DESC) WHERE is_starred = true;
CREATE INDEX IF NOT EXISTS sent_messages_mailbox_order_idx
  ON sent_messages (mailbox_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sent_messages_draft_order_idx
  ON sent_messages (mailbox_id, created_at DESC, id DESC) WHERE status = 'draft';
CREATE INDEX IF NOT EXISTS attachments_sent_message_idx
  ON attachments (sent_message_id) WHERE sent_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mailbox_members_user_mailbox_idx
  ON mailbox_members (user_id, mailbox_id);
