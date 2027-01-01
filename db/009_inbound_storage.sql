-- Logical inbound storage: one copy of the original MIME plus each retained
-- decoded attachment. Include trash and archived mail until permanent deletion.
-- An older restored dump may leave this derived table behind: rebuild it once.
LOCK TABLE messages, attachments IN SHARE MODE;
CREATE TABLE IF NOT EXISTS inbound_storage (
  scope TEXT PRIMARY KEY,
  message_count BIGINT NOT NULL CHECK (message_count >= 0),
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0)
);
TRUNCATE inbound_storage;
INSERT INTO inbound_storage(scope, message_count, size_bytes)
SELECT COALESCE(m.mailbox_id::text, 'site'), COUNT(*),
       COALESCE(SUM(GREATEST(m.size_bytes, octet_length(m.raw_bytes), octet_length(m.raw))::bigint
                    + COALESCE(a.bytes, 0)), 0)
  FROM messages m LEFT JOIN (
    SELECT message_id, SUM(size_bytes) AS bytes FROM attachments
     WHERE message_id IS NOT NULL GROUP BY message_id
  ) a ON a.message_id=m.id
 GROUP BY GROUPING SETS ((m.mailbox_id), ());
