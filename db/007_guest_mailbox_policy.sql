-- Preserve the existing anonymous service on configured sites. For a fresh
-- database (before bootstrap) guest mailboxes start temporary and receive-only.
-- Mailbox-password renewal used to be independent of anonymous creation.
-- Preserve that ability for sites with existing mailboxes, even when closed.
WITH previous AS (
  SELECT EXISTS (SELECT 1 FROM settings WHERE key='anonymous_mailbox_enabled' AND value='true'::jsonb) AS anonymous,
    EXISTS (SELECT 1 FROM settings WHERE key='setup_completed' AND value='true'::jsonb) AS configured,
    EXISTS (SELECT 1 FROM users) AS has_users,
    EXISTS (SELECT 1 FROM mailboxes) AS has_mailboxes,
    COALESCE((SELECT value='true'::jsonb FROM settings WHERE key='default_mailbox_can_send'), true) AS can_send
), policy AS (
  SELECT anonymous AND (configured OR has_users OR has_mailboxes) AS guests_enabled,
         has_mailboxes, can_send FROM previous
)
INSERT INTO settings(key, value)
SELECT 'anonymous_permanent_mailbox_enabled', to_jsonb(guests_enabled OR has_mailboxes) FROM policy
UNION ALL
SELECT 'anonymous_mailbox_can_send', to_jsonb(guests_enabled AND can_send) FROM policy
ON CONFLICT (key) DO NOTHING;
