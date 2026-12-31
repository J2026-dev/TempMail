import express from 'express';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { asyncRoute, sendData, ApiError } from '../http.js';
import { mailboxIsAvailable, requireUser } from '../auth.js';
import { sha256, randomToken } from '../security.js';
import { audit } from '../audit.js';

const router = express.Router();
router.use(requireUser);

router.get('/', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT k.id,k.name,k.prefix,k.scopes,k.last_used_at,k.expires_at,k.revoked_at,k.created_at,
       k.mailbox_id IS NOT NULL AS mailbox_bound, m.address AS mailbox_address,
       k.mailbox_id IS NULL OR COALESCE(NOT m.disabled AND d.status='active'
         AND (m.expires_at IS NULL OR m.expires_at>now()),false) AS mailbox_available
     FROM api_keys k LEFT JOIN mailboxes m ON m.id=k.mailbox_id AND m.owner_user_id=k.user_id AND m.deleted_at IS NULL
     LEFT JOIN domains d ON d.id=m.domain_id
     WHERE k.user_id=$1 ORDER BY k.created_at DESC`,
    [req.session.userId]
  );
  sendData(res, rows);
}));

router.post('/', asyncRoute(async (req, res) => {
  const input = z.object({
    name: z.string().trim().min(1).max(80),
    mailboxId: z.string().uuid().nullable().optional(),
    scopes: z.array(z.enum(['read', 'send', 'manage'])).min(1).max(3).default(['read']),
    expiresInDays: z.coerce.number().int().min(1).max(3650).optional()
  }).parse(req.body || {});
  const secret = `tm_${randomToken(32)}`;
  const prefix = secret.slice(0, 12);
  const { rows } = await transaction(async client => {
    // Synchronize issuance with account and mailbox credential revocation.
    const account = await client.query("SELECT id FROM users WHERE id=$1 AND status='active' FOR UPDATE", [req.session.userId]);
    if (!account.rows.length) throw new ApiError(401, '请重新登录', 'unauthorized');
    if (input.mailboxId) {
      const { rows: [mailbox] } = await client.query(
        `SELECT m.disabled,m.expires_at,d.status AS domain_status
           FROM mailboxes m JOIN domains d ON d.id=m.domain_id
          WHERE m.id=$1 AND m.owner_user_id=$2 AND m.deleted_at IS NULL
          FOR UPDATE OF m FOR SHARE OF d`,
        [input.mailboxId, req.session.userId]
      );
      if (!mailbox) throw new ApiError(403, '只能为本人邮箱创建 API Key', 'mailbox_forbidden');
      if (!mailboxIsAvailable(mailbox)) throw new ApiError(403, 'API Key 绑定的邮箱不可用', 'mailbox_unavailable');
    }
    const session = await client.query('SELECT id FROM sessions WHERE id=$1 AND user_id=$2 AND expires_at>now()', [req.session.id, req.session.userId]);
    if (!session.rows.length) throw new ApiError(401, '请重新登录', 'unauthorized');
    return client.query(
      `INSERT INTO api_keys(user_id,mailbox_id,name,prefix,key_hash,scopes,expires_at)
       VALUES($1,$2,$3,$4,$5,$6::jsonb,now()+($7 || ' days')::interval)
       RETURNING id,name,prefix,scopes,expires_at,created_at`,
      [req.session.userId, input.mailboxId || null, input.name, prefix, sha256(secret), JSON.stringify([...new Set(input.scopes)]), String(input.expiresInDays || 365)]
    );
  });
  await audit(req, 'api_key.create', { targetType: 'api_key', targetId: rows[0].id, metadata: { name: input.name, scopes: input.scopes, mailboxId: input.mailboxId || null } });
  sendData(res, { ...rows[0], key: secret, warning: '密钥只显示一次，请立即妥善保存。' }, 201);
}));

router.delete('/:id', asyncRoute(async (req, res) => {
  const { rows } = await query('UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL RETURNING id', [req.params.id, req.session.userId]);
  if (!rows[0]) throw new ApiError(404, 'API Key 不存在或已撤销', 'not_found');
  await audit(req, 'api_key.revoke', { targetType: 'api_key', targetId: req.params.id });
  sendData(res, { revoked: true });
}));

export default router;
