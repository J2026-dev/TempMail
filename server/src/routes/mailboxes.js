import { revokeMailboxClients } from '../mailbox-credentials.js';
import express from 'express';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { asyncRoute, sendData, ApiError, rateLimit } from '../http.js';
import { requireUser, canAccessMailbox } from '../auth.js';
import { hashAddressPassword, randomToken, verifyAddressPassword } from '../security.js';
import { getSetting } from '../settings.js';
import { assertOwnerQuota } from '../mailbox-permissions.js';
import { creationSettings, mailboxCreationPolicy } from '../mailbox-creation.js';
import { audit } from '../audit.js';
import { normalizeDomain, normalizeMailboxLocalPart } from '../domains.js';

const router = express.Router();

router.get('/domains/public', asyncRoute(async (req, res) => {
  const { rows } = await query("SELECT name FROM domains WHERE status='active' ORDER BY name");
  sendData(res, rows.map((r) => r.name));
}));

router.get('/', asyncRoute(async (req, res) => {
  if (!req.session) throw new ApiError(401, '请先登录', 'unauthorized');
  const { rows } = await query(
    `SELECT m.id,m.address,m.label,m.expires_at,m.disabled,m.can_send,m.can_receive,m.created_at,d.name AS domain,
       CASE WHEN m.owner_user_id=$2 THEN 'manage' WHEN m.id=$1 THEN 'manage' ELSE mm.permission END AS permission,
       COALESCE(m.owner_user_id=$2 AND NOT m.disabled AND d.status='active'
         AND (m.expires_at IS NULL OR m.expires_at>now()),false) AS can_bind_api_key,
       (SELECT count(*)::int FROM messages x WHERE x.mailbox_id=m.id AND x.folder='inbox' AND x.is_unread=true) AS unread
       FROM mailboxes m JOIN domains d ON d.id=m.domain_id
       LEFT JOIN mailbox_members mm ON mm.mailbox_id=m.id AND mm.user_id=$2
      WHERE m.deleted_at IS NULL AND (m.id=$1 OR m.owner_user_id=$2 OR mm.user_id=$2)
      ORDER BY m.created_at DESC`,
    [req.session.mailboxId, req.session.userId]
  );
  sendData(res, rows);
}));

router.post('/', requireUser, asyncRoute(async (req, res) => {
  const input = z.object({ prefix: z.string().trim().max(64), domain: z.string().trim().max(253), password: z.string().min(4).max(128).optional(), ttlHours: z.coerce.number().int().min(1).max(720).optional(), permanent: z.boolean().optional(), label: z.string().max(80).optional() }).parse(req.body || {});
  let domainName;
  let prefix;
  try {
    domainName = normalizeDomain(input.domain);
    prefix = normalizeMailboxLocalPart(input.prefix);
  } catch (error) {
    if (String(error.message).includes('域名')) throw new ApiError(400, '域名格式无效', 'invalid_domain');
    throw new ApiError(400, '邮箱前缀格式无效', 'invalid_prefix');
  }
  const { rows: domainRows } = await query("SELECT * FROM domains WHERE lower(name)=$1 AND status='active'", [domainName]);
  if (!domainRows[0]) throw new ApiError(400, '域名不可用', 'domain_unavailable');
  const address = `${prefix}@${domainName}`;
  const exists = await query('SELECT 1 FROM mailboxes WHERE lower(address)=lower($1) AND deleted_at IS NULL', [address]);
  if (exists.rows[0]) throw new ApiError(409, '邮箱已存在', 'mailbox_exists');
  const plainPassword = input.password || randomToken(9);
  const hash = await hashAddressPassword(plainPassword);
  const { rows } = await transaction(async (client) => {
    const current = await creationSettings(client);
    await assertOwnerQuota(client, req.session.userId, Number(current.max_mailbox_per_user ?? 10));
    const permissions = mailboxCreationPolicy(current, { guest: false });
    const expiresAt = input.permanent ? null : new Date(Date.now() + (input.ttlHours ?? permissions.ttlHours) * 3600_000);
    const { rowCount } = await client.query("SELECT id FROM domains WHERE id=$1 AND status='active' AND lower(name)=$2 FOR SHARE", [domainRows[0].id, domainName]);
    if (!rowCount) throw new ApiError(400, '域名不可用', 'domain_unavailable');
    return client.query(
      `INSERT INTO mailboxes (address,local_part,domain_id,owner_user_id,password_hash,label,expires_at,can_send,can_receive)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9) RETURNING id,address,label,expires_at,can_send,can_receive,created_at`,
    [address, prefix, domainRows[0].id, req.session.userId, hash, input.label || '', expiresAt, permissions.canSend, permissions.canReceive]);
  });
  await audit(req, 'mailbox.create', { targetType: 'mailbox', targetId: rows[0].id, metadata: { address, permanent: Boolean(input.permanent) } });
  sendData(res, { ...rows[0], password: plainPassword }, 201);
}));

const claimable = `m.owner_user_id IS NULL AND m.deleted_at IS NULL AND m.disabled=false
  AND (m.expires_at IS NULL OR m.expires_at>now())`;
const dummyClaimHash = hashAddressPassword('unavailable mailbox');
router.post('/claim', requireUser,
  rateLimit({ action: 'mailboxes.claim.ip', limit: 15, windowMs: 15 * 60_000 }),
  rateLimit({ action: 'mailboxes.claim.user', limit: 8, windowMs: 15 * 60_000, key: (req) => `user:${req.session.userId}` }), asyncRoute(async (req, res) => {
  const { address, password } = z.object({ address: z.string().trim().email().max(320), password: z.string().min(1).max(128) }).parse(req.body || {});
  const failure = () => new ApiError(403, '邮箱地址或密码不正确，或该邮箱当前不可绑定', 'mailbox_claim_denied');
  const { rows: [mailbox] } = await query(`SELECT m.id,m.password_hash FROM mailboxes m JOIN domains d ON d.id=m.domain_id
    WHERE lower(m.address)=$1 AND ${claimable} AND d.status='active'`, [address.toLowerCase()]);
  const valid = await verifyAddressPassword(password, mailbox?.password_hash || await dummyClaimHash);
  if (!mailbox?.password_hash || !valid) throw failure();
  const max = Number(await getSetting('max_mailbox_per_user', 10));
  const claimed = await transaction(async (client) => {
    await assertOwnerQuota(client, req.session.userId, max);
    const { rows: [updated] } = await client.query(
      `UPDATE mailboxes m SET owner_user_id=$2,updated_at=now()
        WHERE m.id=$1 AND m.password_hash=$3 AND ${claimable}
          AND EXISTS (SELECT 1 FROM domains d WHERE d.id=m.domain_id AND d.status='active' FOR SHARE)
        RETURNING m.id,m.address,m.label,m.expires_at,m.disabled,m.can_send,m.can_receive,m.created_at`,
      [mailbox.id, req.session.userId, mailbox.password_hash]
    );
    if (!updated) throw failure();
    return updated;
  });
  await audit(req, 'mailbox.claim', { targetType: 'mailbox', targetId: claimed.id, metadata: { address: claimed.address } });
  sendData(res, claimed);
}));

router.patch('/:id', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.id, 'manage'))) throw new ApiError(403, '无权修改该邮箱', 'forbidden');
  const input = z.object({ label: z.string().max(80).optional(), password: z.string().min(4).max(128).optional(), expiresAt: z.string().datetime().nullable().optional(), permanent: z.boolean().optional(), disabled: z.boolean().optional() }).parse(req.body || {});
  const fields = [];
  const values = [];
  let i = 1;
  if (input.label !== undefined) { fields.push(`label=$${i++}`); values.push(input.label); }
  if (input.password !== undefined) { fields.push(`password_hash=$${i++}`); values.push(await hashAddressPassword(input.password)); }
  const expiry = input.permanent === true ? null : input.expiresAt;
  if (expiry !== undefined) { fields.push(`expires_at=$${i++}`); values.push(expiry); }
  if (input.disabled !== undefined) { fields.push(`disabled=$${i++}`); values.push(input.disabled); }
  if (!fields.length) return sendData(res, { updated: false });
  values.push(req.params.id);
  const revokeMailboxSessions = input.password !== undefined || input.disabled === true || expiry !== undefined;
  const updated = await transaction(async (client) => {
    // A mailbox password alone must not turn a time-limited grant into an
    // indefinite one. Existing permanent mailboxes keep their lifetime.
    if (expiry !== undefined && !req.session.userId && !mailboxCreationPolicy(await creationSettings(client)).permanent) {
      const { rows: [current] } = await client.query(
        'SELECT expires_at FROM mailboxes WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [req.params.id]
      );
      if (!current) throw new ApiError(404, '邮箱不存在', 'not_found');
      if (current.expires_at && (expiry === null || Date.parse(expiry) > new Date(current.expires_at).getTime())) {
        throw new ApiError(403, '邮箱登录不能延长临时邮箱有效期，请使用账户登录或联系管理员', 'guest_expiry_restricted');
      }
    }
    const { rows } = await client.query(`UPDATE mailboxes SET ${fields.join(',')},updated_at=now() WHERE id=$${i} AND deleted_at IS NULL RETURNING id,address,label,expires_at,disabled,can_send,can_receive`, values);
    if (!rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
    if (input.password !== undefined) await revokeMailboxClients(client, req.params.id);
    else if (revokeMailboxSessions) {
      await client.query('DELETE FROM sessions WHERE mailbox_id=$1', [req.params.id]);
      await client.query('UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE mailbox_id=$1', [req.params.id]);
    }
    return rows[0];
  });
  await audit(req, 'mailbox.update', { targetType: 'mailbox', targetId: req.params.id });
  sendData(res, { ...updated, sessionsRevoked: revokeMailboxSessions });
}));

router.delete('/:id', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.id, 'manage'))) throw new ApiError(403, '无权删除该邮箱', 'forbidden');
  const actorId = String(req.session.userId || req.session.mailboxId || '');
  await transaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE mailboxes
          SET deleted_at=now(),disabled=true,deleted_reason='user_delete',
              deleted_by_type='user',deleted_by_id=$2,updated_at=now()
        WHERE id=$1 AND deleted_at IS NULL RETURNING id`,
      [req.params.id, actorId]
    );
    if (!rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
    await client.query('UPDATE domains SET catch_all_mailbox_id=NULL,updated_at=now() WHERE catch_all_mailbox_id=$1', [req.params.id]);
    await client.query('DELETE FROM sessions WHERE mailbox_id=$1', [req.params.id]);
    await client.query('UPDATE api_keys SET revoked_at=now() WHERE mailbox_id=$1 AND revoked_at IS NULL', [req.params.id]);
  });
  await audit(req, 'mailbox.delete', { targetType: 'mailbox', targetId: req.params.id });
  sendData(res, { deleted: true });
}));

async function requireMemberManager(req) {
  if (!req.session?.userId) throw new ApiError(403, '邮箱专用会话不能管理成员', 'user_session_required');
  if (!(await canAccessMailbox(req.session, req.params.id, 'manage'))) throw new ApiError(403, '无权管理该邮箱成员', 'forbidden');
}

router.get('/:id/members', asyncRoute(async (req, res) => {
  await requireMemberManager(req);
  const mailboxResult = await query(
    'SELECT owner_user_id,address,label FROM mailboxes WHERE id=$1 AND deleted_at IS NULL',
    [req.params.id]
  );
  const mailbox = mailboxResult.rows[0];
  if (!mailbox) throw new ApiError(404, '邮箱不存在', 'not_found');
  const [ownerResult, membersResult] = await Promise.all([
    mailbox.owner_user_id
      ? query('SELECT id,email,display_name FROM users WHERE id=$1', [mailbox.owner_user_id])
      : Promise.resolve({ rows: [] }),
    query(
      `SELECT u.id AS user_id,u.email,u.display_name,mm.permission,mm.created_at
         FROM mailbox_members mm JOIN users u ON u.id=mm.user_id
        WHERE mm.mailbox_id=$1 ORDER BY mm.created_at`,
      [req.params.id]
    )
  ]);
  sendData(res, {
    mailbox: { id: req.params.id, address: mailbox.address, label: mailbox.label },
    owner: ownerResult.rows[0] || null,
    members: membersResult.rows
  });
}));

async function revokeMemberLinks(client, mailboxId, userId) {
  // Lock/delete outstanding codes before links: a concurrent bind locks its code first.
  const params = [mailboxId, userId];
  await client.query('DELETE FROM telegram_bind_codes WHERE mailbox_id=$1 AND created_by=$2 AND used_at IS NULL', params);
  await client.query('DELETE FROM telegram_links WHERE mailbox_id=$1 AND created_by=$2', params);
  await client.query('DELETE FROM telegram_link_trash WHERE mailbox_id=$1 AND created_by=$2', params);
}

router.post('/:id/members', rateLimit({ action: 'mailbox.invite', limit: 60, key: req => req.session?.userId || req.ip }), asyncRoute(async (req, res) => {
  await requireMemberManager(req);
  const input = z.object({
    email: z.string().trim().email().max(320).transform((value) => value.toLowerCase()),
    permission: z.enum(['read', 'write', 'manage']).default('read')
  }).parse(req.body || {});
  const userResult = await query("SELECT id,email,display_name FROM users WHERE lower(email)=$1 AND status='active'", [input.email]);
  const user = userResult.rows[0];
  if (!user) throw new ApiError(404, '未找到可邀请的已启用账户', 'user_not_found');
  await transaction(async (client) => {
    // Serialize membership changes for this mailbox so concurrent invitations
    // cannot both pass the quota check and exceed the 50-member limit.
    const { rows: [mailbox] } = await client.query(
      'SELECT owner_user_id FROM mailboxes WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',
      [req.params.id]
    );
    if (!mailbox) throw new ApiError(404, '邮箱不存在', 'not_found');
    if (user.id === mailbox.owner_user_id) throw new ApiError(409, '该用户已经是邮箱所有者', 'member_is_owner');
    const { rows: [existing] } = await client.query(
      'SELECT 1 FROM mailbox_members WHERE mailbox_id=$1 AND user_id=$2',
      [req.params.id, user.id]
    );
    if (!existing) {
      const { rows: [count] } = await client.query(
        'SELECT count(*)::int AS n FROM mailbox_members WHERE mailbox_id=$1',
        [req.params.id]
      );
      if (count.n >= 50) throw new ApiError(409, '单个邮箱最多添加 50 名成员', 'member_quota');
    }
    await client.query(
      `INSERT INTO mailbox_members(mailbox_id,user_id,permission) VALUES($1,$2,$3)
       ON CONFLICT(mailbox_id,user_id) DO UPDATE SET permission=EXCLUDED.permission`,
      [req.params.id, user.id, input.permission]
    );
    if (input.permission !== 'manage' && existing) await revokeMemberLinks(client, req.params.id, user.id);
  });
  await audit(req, 'mailbox.member.upsert', {
    targetType: 'mailbox', targetId: req.params.id,
    metadata: { memberId: user.id, memberEmail: user.email, permission: input.permission }
  });
  sendData(res, { userId: user.id, email: user.email, displayName: user.display_name, permission: input.permission }, 201);
}));

router.patch('/:id/members/:userId', asyncRoute(async (req, res) => {
  await requireMemberManager(req);
  const memberId = z.string().uuid().safeParse(req.params.userId);
  if (!memberId.success) throw new ApiError(400, '成员 ID 格式无效', 'invalid_member_id');
  const input = z.object({ permission: z.enum(['read', 'write', 'manage']) }).parse(req.body || {});
  const { rows } = await transaction(async (client) => {
    const result = await client.query(
      'UPDATE mailbox_members SET permission=$1 WHERE mailbox_id=$2 AND user_id=$3 RETURNING user_id,permission',
      [input.permission, req.params.id, memberId.data]
    );
    if (result.rows.length && input.permission !== 'manage') await revokeMemberLinks(client, req.params.id, memberId.data);
    return result;
  });
  if (!rows[0]) throw new ApiError(404, '成员不存在', 'member_not_found');
  await audit(req, 'mailbox.member.update', {
    targetType: 'mailbox', targetId: req.params.id,
    metadata: { memberId: memberId.data, permission: input.permission }
  });
  sendData(res, rows[0]);
}));

router.delete('/:id/members/:userId', asyncRoute(async (req, res) => {
  await requireMemberManager(req);
  const memberId = z.string().uuid().safeParse(req.params.userId);
  if (!memberId.success) throw new ApiError(400, '成员 ID 格式无效', 'invalid_member_id');
  await transaction(async (client) => {
    const { rows } = await client.query(
      'DELETE FROM mailbox_members WHERE mailbox_id=$1 AND user_id=$2 RETURNING user_id',
      [req.params.id, memberId.data]
    );
    if (!rows[0]) throw new ApiError(404, '成员不存在', 'member_not_found');
    await revokeMemberLinks(client, req.params.id, memberId.data);
  });
  await audit(req, 'mailbox.member.remove', {
    targetType: 'mailbox', targetId: req.params.id, metadata: { memberId: memberId.data }
  });
  sendData(res, { deleted: true });
}));

router.get('/:id/aliases', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.id))) throw new ApiError(403, '无权查看别名', 'forbidden');
  const { rows } = await query('SELECT id,address,enabled,created_at FROM aliases WHERE mailbox_id=$1 ORDER BY created_at', [req.params.id]);
  sendData(res, rows);
}));

router.post('/:id/aliases', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.id, 'manage'))) throw new ApiError(403, '无权管理别名', 'forbidden');
  const input = z.object({ localPart: z.string().min(1).max(64), domain: z.string().min(3).max(253) }).parse(req.body || {});
  let local;
  let domainName;
  try {
    local = normalizeMailboxLocalPart(input.localPart);
    domainName = normalizeDomain(input.domain);
  } catch (error) {
    if (String(error.message).includes('域名')) throw new ApiError(400, '域名格式无效', 'invalid_domain');
    throw new ApiError(400, '别名前缀格式无效', 'invalid_local_part');
  }
  const address = `${local}@${domainName}`;
  const domain = await query("SELECT 1 FROM domains WHERE lower(name)=$1 AND status='active'", [domainName]);
  if (!domain.rows[0]) throw new ApiError(400, '域名不可用', 'domain_unavailable');
  const collision = await query(
    `SELECT 1 FROM mailboxes WHERE lower(address)=$1 AND deleted_at IS NULL
     UNION ALL
     SELECT 1 FROM aliases WHERE lower(address)=$1
     LIMIT 1`,
    [address]
  );
  if (collision.rows[0]) throw new ApiError(409, '该地址已被邮箱或别名使用', 'address_exists');
  const { rows } = await query('INSERT INTO aliases (address,mailbox_id) VALUES ($1,$2) RETURNING id,address,enabled,created_at', [address, req.params.id]);
  await audit(req, 'alias.create', { targetType: 'mailbox', targetId: req.params.id, metadata: { address } });
  sendData(res, rows[0], 201);
}));

router.delete('/:id/aliases/:aliasId', asyncRoute(async (req, res) => {
  if (!(await canAccessMailbox(req.session, req.params.id, 'manage'))) throw new ApiError(403, '无权删除别名', 'forbidden');
  await query('DELETE FROM aliases WHERE id=$1 AND mailbox_id=$2', [req.params.aliasId, req.params.id]);
  sendData(res, { deleted: true });
}));

export default router;
