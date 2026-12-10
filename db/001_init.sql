CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  display_name TEXT NOT NULL DEFAULT '',
  quota_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (lower(email));

CREATE TABLE IF NOT EXISTS domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'disabled')),
  catch_all_mailbox_id UUID,
  dkim_selector TEXT NOT NULL DEFAULT 'tempmail',
  dkim_private_key_enc TEXT,
  dkim_public_key TEXT,
  dns_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address TEXT NOT NULL,
  local_part TEXT NOT NULL,
  domain_id UUID NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  password_hash TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  disabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  deleted_reason TEXT NOT NULL DEFAULT '',
  deleted_by_type TEXT NOT NULL DEFAULT '',
  deleted_by_id TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS mailboxes_address_lower_idx ON mailboxes (lower(address)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS mailboxes_owner_idx ON mailboxes(owner_user_id);
CREATE INDEX IF NOT EXISTS mailboxes_expiry_idx ON mailboxes(expires_at) WHERE deleted_at IS NULL;

ALTER TABLE domains DROP CONSTRAINT IF EXISTS domains_catch_all_mailbox_fk;
ALTER TABLE domains ADD CONSTRAINT domains_catch_all_mailbox_fk FOREIGN KEY (catch_all_mailbox_id) REFERENCES mailboxes(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS mailbox_members (
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission TEXT NOT NULL DEFAULT 'read' CHECK (permission IN ('read', 'write', 'manage')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, user_id)
);

CREATE TABLE IF NOT EXISTS aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address TEXT NOT NULL,
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS aliases_address_lower_idx ON aliases (lower(address));

-- A single normalized address namespace across primary mailboxes and aliases.
-- Application-level pre-checks are intentionally not treated as a security boundary.
CREATE TABLE IF NOT EXISTS address_claims (
  address TEXT PRIMARY KEY,
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('mailbox', 'alias')),
  alias_id UUID UNIQUE REFERENCES aliases(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((source = 'mailbox' AND alias_id IS NULL) OR (source = 'alias' AND alias_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS address_claims_mailbox_idx ON address_claims(mailbox_id);

DO $$
DECLARE
  conflict_address TEXT;
BEGIN
  SELECT normalized
    INTO conflict_address
    FROM (
      SELECT lower(btrim(address)) AS normalized, 'mailbox' AS source
        FROM mailboxes WHERE deleted_at IS NULL
      UNION ALL
      SELECT lower(btrim(address)) AS normalized, 'alias' AS source
        FROM aliases
    ) occupied
   GROUP BY normalized
  HAVING count(DISTINCT source) > 1
   LIMIT 1;
  IF conflict_address IS NOT NULL THEN
    RAISE EXCEPTION '地址占用冲突：% 同时被主邮箱和别名使用，请先人工处理', conflict_address;
  END IF;
END $$;

INSERT INTO address_claims(address, mailbox_id, source)
SELECT lower(btrim(address)), id, 'mailbox'
  FROM mailboxes
 WHERE deleted_at IS NULL
ON CONFLICT (address) DO NOTHING;

INSERT INTO address_claims(address, mailbox_id, source, alias_id)
SELECT lower(btrim(address)), mailbox_id, 'alias', id
  FROM aliases
ON CONFLICT (address) DO NOTHING;

CREATE OR REPLACE FUNCTION tempmail_claim_mailbox_address() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  claimed_mailbox UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL
     AND (OLD.address IS DISTINCT FROM NEW.address OR NEW.deleted_at IS NOT NULL) THEN
    DELETE FROM address_claims
     WHERE address = lower(btrim(OLD.address)) AND source = 'mailbox' AND mailbox_id = OLD.id;
  END IF;
  IF NEW.deleted_at IS NULL THEN
    INSERT INTO address_claims(address, mailbox_id, source)
    VALUES (lower(btrim(NEW.address)), NEW.id, 'mailbox')
    ON CONFLICT (address) DO NOTHING
    RETURNING mailbox_id INTO claimed_mailbox;
    IF claimed_mailbox IS NULL THEN
      RAISE EXCEPTION '邮箱地址已被其他邮箱或别名占用：%', lower(btrim(NEW.address))
        USING ERRCODE = '23505', CONSTRAINT = 'address_claims_pkey';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS tempmail_mailbox_address_claim ON mailboxes;
CREATE TRIGGER tempmail_mailbox_address_claim
AFTER INSERT OR UPDATE OF address, deleted_at ON mailboxes
FOR EACH ROW EXECUTE FUNCTION tempmail_claim_mailbox_address();

CREATE OR REPLACE FUNCTION tempmail_claim_alias_address() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  claimed_mailbox UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM address_claims WHERE alias_id = OLD.id;
  END IF;
  INSERT INTO address_claims(address, mailbox_id, source, alias_id)
  VALUES (lower(btrim(NEW.address)), NEW.mailbox_id, 'alias', NEW.id)
  ON CONFLICT (address) DO NOTHING
  RETURNING mailbox_id INTO claimed_mailbox;
  IF claimed_mailbox IS NULL THEN
    RAISE EXCEPTION '别名地址已被其他邮箱或别名占用：%', lower(btrim(NEW.address))
      USING ERRCODE = '23505', CONSTRAINT = 'address_claims_pkey';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS tempmail_alias_address_claim ON aliases;
CREATE TRIGGER tempmail_alias_address_claim
AFTER INSERT OR UPDATE OF address, mailbox_id ON aliases
FOR EACH ROW EXECUTE FUNCTION tempmail_claim_alias_address();

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id UUID REFERENCES mailboxes(id) ON DELETE CASCADE,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR mailbox_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  message_id TEXT,
  thread_id TEXT,
  from_address TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  to_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
  cc_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
  subject TEXT NOT NULL DEFAULT '',
  preview TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL DEFAULT '',
  html_body TEXT,
  raw TEXT NOT NULL DEFAULT '',
  headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  verification_code TEXT,
  magic_link TEXT,
  folder TEXT NOT NULL DEFAULT 'inbox' CHECK (folder IN ('inbox', 'spam', 'trash')),
  is_unread BOOLEAN NOT NULL DEFAULT true,
  is_starred BOOLEAN NOT NULL DEFAULT false,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe_idx ON messages(mailbox_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_mailbox_received_idx ON messages(mailbox_id, received_at DESC);
CREATE INDEX IF NOT EXISTS messages_unread_idx ON messages(mailbox_id, is_unread) WHERE is_unread = true;
CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(thread_id) WHERE thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS message_tags (
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (message_id, tag)
);

CREATE TABLE IF NOT EXISTS attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID REFERENCES messages(id) ON DELETE CASCADE,
  sent_message_id UUID,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  content_id TEXT,
  size_bytes INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_message_idx ON attachments(message_id);

CREATE TABLE IF NOT EXISTS sent_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  from_address TEXT NOT NULL,
  to_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
  cc_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
  bcc_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
  subject TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL DEFAULT '',
  html_body TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('draft', 'queued', 'sending', 'sent', 'failed')),
  error TEXT,
  message_id TEXT,
  reply_to_message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);
ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_sent_message_fk;
ALTER TABLE attachments ADD CONSTRAINT attachments_sent_message_fk FOREIGN KEY (sent_message_id) REFERENCES sent_messages(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS sent_messages_mailbox_idx ON sent_messages(mailbox_id, created_at DESC);

CREATE TABLE IF NOT EXISTS outbound_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sent_message_id UUID NOT NULL REFERENCES sent_messages(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'retry', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT,
  locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outbound_queue_due_idx ON outbound_queue(status, next_attempt_at);
CREATE UNIQUE INDEX IF NOT EXISTS outbound_queue_sent_unique_idx ON outbound_queue(sent_message_id);

CREATE TABLE IF NOT EXISTS telegram_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id TEXT NOT NULL,
  telegram_username TEXT NOT NULL DEFAULT '',
  mailbox_id UUID REFERENCES mailboxes(id) ON DELETE CASCADE,
  notify_enabled BOOLEAN NOT NULL DEFAULT true,
  bind_code TEXT,
  bind_code_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_user_mailbox_idx ON telegram_links(telegram_user_id, mailbox_id);
CREATE INDEX IF NOT EXISTS telegram_bind_idx ON telegram_links(bind_code) WHERE bind_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id UUID REFERENCES mailboxes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes JSONB NOT NULL DEFAULT '["read"]'::jsonb,
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR mailbox_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  ip TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backup_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  destination TEXT NOT NULL DEFAULT 'local',
  filename TEXT,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  checksum TEXT,
  error TEXT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS migration_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source TEXT NOT NULL,
  filename TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('analyzed', 'running', 'completed', 'failed')),
  report JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS outbound_usage (
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  day DATE NOT NULL DEFAULT CURRENT_DATE,
  sent_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mailbox_id, day)
);

INSERT INTO settings (key, value) VALUES
  ('app_name', '"Temp Mail"'::jsonb),
  ('setup_completed', 'false'::jsonb),
  ('default_domain', '""'::jsonb),
  ('anonymous_mailbox_enabled', 'true'::jsonb),
  ('registration_enabled', 'false'::jsonb),
  ('temp_mailbox_ttl_hours', '24'::jsonb),
  ('max_mailbox_per_user', '10'::jsonb),
  ('max_message_size_mb', '15'::jsonb),
  ('outbound_enabled', 'true'::jsonb),
  ('outbound_daily_limit', '100'::jsonb),
  ('default_mailbox_can_send', 'true'::jsonb),
  ('default_mailbox_can_receive', 'true'::jsonb),
  ('telegram_enabled', 'false'::jsonb),
  ('telegram_global_chat_id', '""'::jsonb),
  ('telegram_privileged_user_ids', '[]'::jsonb),
  ('backup_enabled', 'false'::jsonb),
  ('backup_encryption_enabled', 'false'::jsonb),
  ('webdav_allow_http', 'false'::jsonb),
  ('backup_schedule', '"03:00"'::jsonb),
  ('backup_location', '"local"'::jsonb),
  ('backup_retention_days', '14'::jsonb),
  ('backup_local_retention_days', '0'::jsonb),
  ('backup_last_at', 'null'::jsonb)
ON CONFLICT (key) DO NOTHING;

INSERT INTO schema_migrations(version) VALUES ('001_init') ON CONFLICT DO NOTHING;
UPDATE settings
SET value = to_jsonb('Temp Mail'::text)
WHERE key = 'app_name'
  AND value IN (to_jsonb('墨邮 Tempmail'::text), to_jsonb('墨邮 TempMail'::text));
CREATE TABLE IF NOT EXISTS telegram_bind_codes (
  code TEXT PRIMARY KEY,
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_bind_codes_expiry_idx ON telegram_bind_codes(expires_at);

-- Runtime upgrades are kept idempotent for existing installations.
ALTER TABLE migration_jobs ADD COLUMN IF NOT EXISTS error TEXT;
-- Older rows retain their legacy text source; new deliveries write only the binary original.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS raw_bytes BYTEA;
CREATE INDEX IF NOT EXISTS api_keys_user_idx ON api_keys(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_links_mailbox_idx ON telegram_links(mailbox_id) WHERE notify_enabled = true;
CREATE INDEX IF NOT EXISTS messages_cleanup_idx ON messages(received_at) WHERE folder = 'trash';
CREATE INDEX IF NOT EXISTS backup_jobs_created_idx ON backup_jobs(created_at DESC);
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS deleted_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS deleted_by_type TEXT NOT NULL DEFAULT '';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS deleted_by_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS mailboxes_deleted_idx ON mailboxes(deleted_at DESC) WHERE deleted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS telegram_link_trash (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id TEXT NOT NULL,
  telegram_username TEXT NOT NULL DEFAULT '',
  mailbox_id UUID REFERENCES mailboxes(id) ON DELETE SET NULL,
  address TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  restore_until TIMESTAMPTZ NOT NULL DEFAULT now() + interval '30 days',
  restored_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS telegram_link_trash_user_idx
  ON telegram_link_trash(telegram_user_id, deleted_at DESC) WHERE restored_at IS NULL;

-- Per-recipient-domain delivery checkpoints prevent duplicate delivery when a
-- multi-domain outbound message is retried after a partial failure.
CREATE TABLE IF NOT EXISTS outbound_delivery_targets (
  queue_id UUID NOT NULL REFERENCES outbound_queue(id) ON DELETE CASCADE,
  recipient_domain TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'delivered' CHECK (status IN ('delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 1,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (queue_id, recipient_domain)
);
CREATE INDEX IF NOT EXISTS outbound_delivery_targets_status_idx
  ON outbound_delivery_targets(queue_id, status);

-- Mailbox send/receive permissions and standalone private-site access sessions.
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS can_send BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS can_receive BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS site_access_sessions (
  token_hash TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS site_access_sessions_expiry_idx
  ON site_access_sessions(expires_at);
