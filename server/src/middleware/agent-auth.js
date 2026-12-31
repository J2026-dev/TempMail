import { query } from '../db.js';
import { sha256 } from '../security.js';
import { asyncRoute, ApiError } from '../http.js';
import { mailboxIsAvailable } from '../auth.js';

function bearerToken(req) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

export const agentAuth = asyncRoute(async (req, res, next) => {
  const token = bearerToken(req);
  if (!token || !token.startsWith('tm_')) throw new ApiError(401, '缺少 Agent API Key', 'api_key_required');
  const { rows } = await query(
    `SELECT k.id,k.user_id,k.mailbox_id,k.scopes,u.email AS user_email,u.role AS user_role,u.status AS user_status,
            m.owner_user_id,m.disabled,m.deleted_at,m.expires_at,d.status AS domain_status
       FROM api_keys k
       LEFT JOIN users u ON u.id=k.user_id
       LEFT JOIN mailboxes m ON m.id=k.mailbox_id
       LEFT JOIN domains d ON d.id=m.domain_id
      WHERE k.key_hash=$1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>now())
      LIMIT 1`,
    [sha256(token)]
  );
  const row = rows[0];
  if (!row || !row.user_id || row.user_status !== 'active') throw new ApiError(401, 'API Key 无效或已过期', 'invalid_api_key');
  if (row.mailbox_id && (row.owner_user_id !== row.user_id || !mailboxIsAvailable(row))) {
    throw new ApiError(403, 'API Key 绑定的邮箱不可用', 'mailbox_unavailable');
  }
  req.apiKey = {
    id: row.id,
    userId: row.user_id,
    mailboxId: row.mailbox_id,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    role: row.user_role,
    userEmail: row.user_email
  };
  // Polling still authenticates against current permissions on every request,
  // but usage telemetry needs at most one row rewrite per key per minute.
  await query(`UPDATE api_keys SET last_used_at=now() WHERE id=$1
    AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [row.id]).catch(() => {});
  next();
});

export function requireScope(scope) {
  return (req, res, next) => {
    if (!req.apiKey?.scopes?.includes(scope) && !(scope === 'read' && req.apiKey?.scopes?.includes('manage'))) {
      return next(new ApiError(403, `API Key 缺少 ${scope} 权限`, 'scope_required'));
    }
    next();
  };
}
