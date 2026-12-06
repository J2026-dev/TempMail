import express from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import { asyncRoute, sendData, ApiError } from '../http.js';
import { canAccessMailbox } from '../auth.js';
import { randomToken } from '../security.js';
import { audit } from '../audit.js';

const router = express.Router();

router.post('/:mailboxId/bind-code', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.mailboxId, 'manage'))) throw new ApiError(403, '无权绑定该邮箱', 'forbidden');
  const code = randomToken(6).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase();
  await query('DELETE FROM telegram_bind_codes WHERE mailbox_id=$1 AND (used_at IS NOT NULL OR expires_at<now())', [req.params.mailboxId]);
  await query('INSERT INTO telegram_bind_codes(code,mailbox_id,created_by,expires_at) VALUES($1,$2,$3,now()+\'10 minutes\'::interval)', [code, req.params.mailboxId, req.session.userId || null]);
  const username = await query("SELECT value FROM settings WHERE key='telegram_bot_username'");
  await audit(req, 'telegram.bind_code', { targetType: 'mailbox', targetId: req.params.mailboxId });
  res.set('Cache-Control', 'no-store');
  sendData(res, { code, expiresIn: 600, botUsername: username.rows[0]?.value || '' });
}));

router.get('/:mailboxId/status', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.mailboxId))) throw new ApiError(403, '无权查看该邮箱', 'forbidden');
  const { rows } = await query('SELECT id,telegram_user_id,telegram_username,notify_enabled,updated_at FROM telegram_links WHERE mailbox_id=$1', [req.params.mailboxId]);
  sendData(res, rows);
}));

router.delete('/:mailboxId/links/:linkId', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.mailboxId, 'manage'))) throw new ApiError(403, '无权操作', 'forbidden');
  await query('DELETE FROM telegram_links WHERE id=$1 AND mailbox_id=$2', [req.params.linkId, req.params.mailboxId]);
  sendData(res, { deleted: true });
}));

export default router;
