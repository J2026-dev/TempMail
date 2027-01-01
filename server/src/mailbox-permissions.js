import { query } from './db.js';
import { ApiError } from './http.js';
import { getSettings } from './settings.js';

export async function assertOwnerQuota(client, userId, max) {
  const owner = await client.query("SELECT id FROM users WHERE id=$1 AND status='active' FOR NO KEY UPDATE", [userId]);
  if (!owner.rows[0]) throw new ApiError(403, '账户不可用', 'account_unavailable');
  const { rows: [{ n }] } = await client.query('SELECT count(*)::int AS n FROM mailboxes WHERE owner_user_id=$1 AND deleted_at IS NULL', [userId]);
  if (n >= max) throw new ApiError(429, '邮箱数量已达到上限', 'mailbox_quota');
}

export function resolveMailboxCreatePermissions(values = {}) {
  return {
    canReceive: values.default_mailbox_can_receive !== false,
    canSend: values.default_mailbox_can_send !== false
  };
}

export async function getDefaultMailboxPermissions() {
  return resolveMailboxCreatePermissions(await getSettings([
    'default_mailbox_can_receive',
    'default_mailbox_can_send'
  ]));
}

export function mailboxPermissionAllows(memberPermission, requiredPermission = 'read') {
  if (!['read', 'write', 'manage'].includes(requiredPermission)) return false;
  if (!['read', 'write', 'manage'].includes(memberPermission)) return false;
  if (requiredPermission === 'read') return true;
  if (requiredPermission === 'write') return ['write', 'manage'].includes(memberPermission);
  return memberPermission === 'manage';
}

export function agentScopeMailboxPermission(scope) {
  if (scope === 'read') return 'read';
  if (scope === 'send') return 'write';
  if (scope === 'manage') return 'manage';
  return null;
}

export function mailboxSendBlockReason(mailbox) {
  if (!mailbox) return { code: 'mailbox_not_found', message: '邮箱不存在' };
  if (mailbox.deleted_at) return { code: 'mailbox_not_found', message: '邮箱不存在' };
  if (mailbox.disabled) return { code: 'mailbox_disabled', message: '邮箱已停用' };
  if (mailbox.expires_at && new Date(mailbox.expires_at).getTime() <= Date.now()) {
    return { code: 'mailbox_expired', message: '邮箱已过期' };
  }
  if (mailbox.domain_status !== 'active') {
    return { code: 'domain_unavailable', message: '邮箱域名当前不可用' };
  }
  if (mailbox.can_send === false) return { code: 'mailbox_send_disabled', message: '该邮箱未开放发件权限' };
  return null;
}

export async function resolveAuthorizedSender(mailbox, value, db = query) {
  const sender = String(value || mailbox?.address || mailbox?.mailbox_address || '').trim().toLowerCase();
  const run = db?.query ? db.query.bind(db) : db;
  const mailboxId = mailbox?.mailbox_id || mailbox?.id;
  if (!mailboxId || !sender || sender.length > 320) throw new ApiError(403, '发件地址不属于当前邮箱', 'invalid_sender');
  if (sender === String(mailbox.address || mailbox.mailbox_address || '').toLowerCase()) return sender;
  const { rows } = await run(
    "SELECT a.address FROM aliases a JOIN domains d ON lower(d.name)=lower(split_part(a.address,'@',2)) WHERE lower(a.address)=$1 AND a.mailbox_id=$2 AND a.enabled=true AND d.status='active' LIMIT 1",
    [sender, mailboxId]
  );
  if (!rows[0]) throw new ApiError(403, '发件地址不属于当前邮箱或其域名不可用', 'invalid_sender');
  return String(rows[0].address).toLowerCase();
}
export async function assertMailboxCanSend(mailboxId, db = query) {
  const { rows } = await db(
    `SELECT m.id,m.address,m.deleted_at,m.disabled,m.expires_at,m.can_send,d.status AS domain_status
       FROM mailboxes m JOIN domains d ON d.id=m.domain_id
      WHERE m.id=$1 AND m.deleted_at IS NULL
      LIMIT 1`,
    [mailboxId]
  );
  const reason = mailboxSendBlockReason(rows[0]);
  if (reason) throw new ApiError(403, reason.message, reason.code);
  return rows[0];
}
