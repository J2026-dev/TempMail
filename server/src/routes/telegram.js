import express from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { asyncRoute, sendData, ApiError } from '../http.js';
import { canAccessMailbox, mailboxAccessRowAllows } from '../auth.js';
import { audit } from '../audit.js';

import { lockMailbox, lockTelegramIssuance, revokeMailboxClients } from '../mailbox-credentials.js';
const router = express.Router();

// Serialize issuance and revocation with password edits.
async function lockManagedMailbox(client, req) {
  const locked = await lockMailbox(client, req.params.mailboxId);
  if (!locked) throw new ApiError(403, '无权操作该邮箱', 'forbidden');
  const { rows } = await client.query(`SELECT m.id,m.owner_user_id,m.disabled,m.expires_at,d.status AS domain_status,mm.permission
    FROM mailboxes m JOIN domains d ON d.id=m.domain_id
    LEFT JOIN mailbox_members mm ON mm.mailbox_id=m.id AND mm.user_id=$2
    WHERE m.id=$1 AND m.deleted_at IS NULL`, [req.params.mailboxId, req.session?.userId || null]);
  const sessions = await client.query(`SELECT s.id,s.mailbox_id,s.user_id,u.role,u.status FROM sessions s LEFT JOIN users u ON u.id=s.user_id
    WHERE s.id=$1 AND s.expires_at>now() AND (s.user_id IS NULL OR u.status='active')`, [req.session?.id || null]);
  if (!sessions.rows.length || !mailboxAccessRowAllows(rows[0], { mailboxId: sessions.rows[0].mailbox_id, userId: sessions.rows[0].user_id, role: sessions.rows[0].role }, 'manage')) {
    throw new ApiError(403, '无权操作该邮箱', 'forbidden');
  }
}

router.post('/:mailboxId/revoke-clients', asyncRoute(async (req, res) => {
  if (!req.session) throw new ApiError(401, '请先登录', 'unauthorized');
  await transaction(async client => {
    await lockManagedMailbox(client, req);
    await revokeMailboxClients(client, req.params.mailboxId);
  });
  await audit(req, 'mailbox.revoke_clients', { targetType: 'mailbox', targetId: req.params.mailboxId });
  sendData(res, { revoked: true });
}));

router.post('/:mailboxId/bind-code', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.mailboxId, 'manage'))) throw new ApiError(403, '无权绑定该邮箱', 'forbidden');
  const code = crypto.randomBytes(16).toString('hex').toUpperCase();
  await transaction(async client => {
    await lockTelegramIssuance(client);
    await lockManagedMailbox(client, req);
    await client.query('DELETE FROM telegram_bind_codes WHERE mailbox_id=$1 AND (used_at IS NOT NULL OR expires_at<now())', [req.params.mailboxId]);
    await client.query('INSERT INTO telegram_bind_codes(code,mailbox_id,created_by,expires_at) VALUES($1,$2,$3,now()+\'10 minutes\'::interval)', [code, req.params.mailboxId, req.session.userId || null]);
  });
  const username = await query("SELECT value FROM settings WHERE key='telegram_bot_username'");
  await audit(req, 'telegram.bind_code', { targetType: 'mailbox', targetId: req.params.mailboxId });
  res.set('Cache-Control', 'no-store');
  sendData(res, { code, expiresIn: 600, botUsername: username.rows[0]?.value || '' });
}));

router.get('/:mailboxId/status', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.mailboxId))) throw new ApiError(403, '无权查看该邮箱', 'forbidden');
  const { rows } = await query('SELECT id,telegram_user_id,telegram_username,notify_enabled,updated_at FROM telegram_links WHERE mailbox_id=$1 AND verified_binding', [req.params.mailboxId]);
  sendData(res, rows);
}));

router.delete('/:mailboxId/links/:linkId', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.mailboxId, 'manage'))) throw new ApiError(403, '无权操作', 'forbidden');
  await query('DELETE FROM telegram_links WHERE id=$1 AND mailbox_id=$2', [req.params.linkId, req.params.mailboxId]);
  sendData(res, { deleted: true });
}));

export default router;
