import { query } from './db.js';
import { hashSessionToken } from './http.js';

export async function loadSession(req, res, next) {
  try {
    const token = req.cookies?.tm_session;
    if (!token) return next();
    const { rows } = await query(
      `SELECT s.id, s.token_hash, s.csrf_token, s.user_id, s.mailbox_id,
              u.email AS user_email, u.role AS user_role, u.status AS user_status, u.display_name,
              m.address AS mailbox_address, m.disabled, m.deleted_at, m.expires_at, d.status AS domain_status
         FROM sessions s
         LEFT JOIN users u ON u.id = s.user_id
         LEFT JOIN mailboxes m ON m.id = s.mailbox_id
         LEFT JOIN domains d ON d.id = m.domain_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [hashSessionToken(token)]
    );
    if (!rows[0]) {
      res.clearCookie('tm_session');
      return next();
    }
    const row = rows[0];
    if ((row.user_id && row.user_status !== 'active') || (row.mailbox_id && !mailboxIsAvailable(row))) {
      res.clearCookie('tm_session');
      await query('DELETE FROM sessions WHERE token_hash = $1', [row.token_hash]);
      return next();
    }
    req.session = {
      id: row.id,
      csrf_token: row.csrf_token,
      userId: row.user_id,
      mailboxId: row.mailbox_id,
      userEmail: row.user_email,
      role: row.user_role,
      displayName: row.display_name,
      mailboxAddress: row.mailbox_address
    };
    next();
  } catch (error) { next(error); }
}

export function requireAuth(req, res, next) {
  if (!req.session) return res.status(401).json({ ok: false, error: { code: 'unauthorized', message: '请先登录' } });
  next();
}

export function requireUser(req, res, next) {
  if (!req.session?.userId) return res.status(401).json({ ok: false, error: { code: 'user_required', message: '请使用账户登录' } });
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.session?.userId || req.session.role !== 'admin') {
    return res.status(403).json({ ok: false, error: { code: 'admin_required', message: '需要管理员权限' } });
  }
  next();
}

export function requireMailbox(req, res, next) {
  if (!req.session?.mailboxId && !req.session?.userId) {
    return res.status(401).json({ ok: false, error: { code: 'mailbox_required', message: '需要邮箱或账户登录' } });
  }
  next();
}

export function canCreateMailboxFromSession(session) {
  return !session?.mailboxId || Boolean(session.userId);
}

export function mailboxPermissionAllows(memberPermission, requiredPermission = 'read') {
  if (!['read', 'write', 'manage'].includes(requiredPermission)) return false;
  if (!['read', 'write', 'manage'].includes(memberPermission)) return false;
  if (requiredPermission === 'read') return true;
  if (requiredPermission === 'write') return ['write', 'manage'].includes(memberPermission);
  return memberPermission === 'manage';
}

export function mailboxIsAvailable(row) {
  if (!row || row.deleted_at || row.disabled || row.domain_status !== 'active') return false;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return false;
  return true;
}

export function mailboxAccessRowAllows(row, session, requiredPermission = 'read') {
  if (!session || !mailboxIsAvailable(row)) return false;
  if (session.mailboxId === row.id) return true;
  if (!session.userId) return false;
  if (session.role === 'admin') return true;
  if (row.owner_user_id === session.userId) return true;
  return mailboxPermissionAllows(row.permission, requiredPermission);
}

export async function canAccessMailbox(session, mailboxId, permission = 'read') {
  if (!session || !mailboxId) return false;
  const { rows } = await query(
    `SELECT m.id,m.owner_user_id,m.disabled,m.expires_at,d.status AS domain_status,mm.permission
       FROM mailboxes m JOIN domains d ON d.id=m.domain_id
      LEFT JOIN mailbox_members mm ON mm.mailbox_id = m.id AND mm.user_id = $2
      WHERE m.id = $1 AND m.deleted_at IS NULL
      LIMIT 1`,
    [mailboxId, session.userId]
  );
  return mailboxAccessRowAllows(rows[0], session, permission);
}
