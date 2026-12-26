-- Track who created a Telegram link or a Telegram-created mailbox so removing a
-- web member or deleting an account can revoke the independent Telegram
-- credential. Preserve unverified historical links for administrative removal,
-- but only newly issued or renewed bindings authorize Telegram access.
ALTER TABLE telegram_links ADD COLUMN IF NOT EXISTS verified_binding BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE telegram_links ALTER COLUMN verified_binding SET DEFAULT TRUE;
ALTER TABLE telegram_link_trash ADD COLUMN IF NOT EXISTS verified_binding BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE telegram_link_trash ALTER COLUMN verified_binding SET DEFAULT TRUE;
UPDATE telegram_bind_codes SET expires_at=now() WHERE used_at IS NULL AND expires_at>now();
ALTER TABLE telegram_links ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS telegram_links_created_by_idx ON telegram_links(created_by, mailbox_id);

ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS created_by_type TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS created_by_id TEXT NOT NULL DEFAULT '';

ALTER TABLE telegram_link_trash ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS telegram_trash_creator_idx ON telegram_link_trash(created_by, mailbox_id);
-- A legacy label cannot prove which Telegram account created a mailbox.
-- Do not grant delete rights from a mutable label or from a later binding.
