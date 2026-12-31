import express from 'express';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { config } from '../config.js';
import { authenticateUser } from '../bootstrap.js';
import { canCreateMailboxFromSession } from '../auth.js';
import {
  asyncRoute, sendData, ApiError, rateLimit, sessionCookieOptions,
  newCsrfToken, csrfValid, hashSessionToken
} from '../http.js';
import { hashAddressPassword, verifyAddressPassword, randomToken, hashUserPassword } from '../security.js';
import { getSetting } from '../settings.js';
import { assertOwnerQuota } from '../mailbox-permissions.js';
import { assertMayCreateMailbox, creationSettings, mailboxCreationPolicy } from '../mailbox-creation.js';
import { audit } from '../audit.js';
import { normalizeDomain, normalizeMailboxLocalPart } from '../domains.js';

const router = express.Router();

export async function createSession(res, { userId = null, mailboxId = null, req, verifiedHash, upgradedHash }) {
  const token = randomToken(32);
  const csrf = newCsrfToken();
  const ttlHours = config.sessionTtlHours;
  const insert = db => db(
    `INSERT INTO sessions (token_hash, csrf_token, user_id, mailbox_id, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,now()+($7 || ' hours')::interval)`,
    [hashSessionToken(token), csrf, userId, mailboxId, req.ip || '', String(req.get('user-agent') || '').slice(0, 500), String(ttlHours)]
  );
  if (verifiedHash !== undefined) {
    await transaction(async client => {
      const current = userId
        ? await client.query("SELECT password_hash FROM users WHERE id=$1 AND status='active' FOR UPDATE", [userId])
        : await client.query(`SELECT m.password_hash FROM mailboxes m JOIN domains d ON d.id=m.domain_id
          WHERE m.id=$1 AND m.deleted_at IS NULL AND NOT m.disabled AND d.status='active'
            AND (m.expires_at IS NULL OR m.expires_at>now()) FOR UPDATE OF m`, [mailboxId]);
      if (current.rows[0]?.password_hash !== verifiedHash) throw new ApiError(401, '账户或密码错误', 'invalid_credentials');
      if (upgradedHash) await client.query(`UPDATE ${userId ? 'users' : 'mailboxes'} SET password_hash=$2,updated_at=now() WHERE id=$1`, [userId || mailboxId, upgradedHash]);
      await insert(client.query.bind(client));
    });
  } else await insert(query);
  res.cookie('tm_session', token, sessionCookieOptions(ttlHours));
  return csrf;
}

const dummyLoginHash = hashAddressPassword('unavailable mailbox');
async function rejectLogin(req, type) {
  await audit(req, 'auth.login_failed', { actorType: 'anonymous', metadata: { type } });
  throw new ApiError(401, '账户或密码错误', 'invalid_credentials');
}

router.post('/login', rateLimit({ action: 'auth.login', windowMs: 15 * 60_000, limit: 20 }),
  rateLimit({ action: 'auth.login.identity', windowMs: 15 * 60_000, limit: 30, key: req => {
    const email = req.body?.email;
    return typeof email === 'string' ? email.trim().toLowerCase().slice(0, 320) : '';
  } }), asyncRoute(async (req, res) => {
  const input = z.object({ type: z.enum(['user', 'mailbox']).default('user'), email: z.string().trim().min(3).max(320), password: z.string().min(1).max(256) }).parse(req.body || {});
  let session;
  if (input.type === 'user') {
    const user = await authenticateUser(input.email, input.password);
    if (!user) return rejectLogin(req, input.type);
    const csrf = await createSession(res, { userId: user.id, req, verifiedHash: user.password_hash,
      upgradedHash: String(user.password_hash).startsWith('scrypt$') ? null : await hashUserPassword(input.password) });
    await query('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
    session = { userId: user.id, role: user.role, email: user.email, csrf };
  } else {
    const address = input.email.toLowerCase();
    const { rows } = await query(
      `SELECT m.* FROM mailboxes m JOIN domains d ON d.id=m.domain_id
        WHERE lower(m.address)=$1 AND m.deleted_at IS NULL AND m.disabled=false
          AND (m.expires_at IS NULL OR m.expires_at>now()) AND d.status='active'`,
      [address]
    );
    const mailbox = rows[0];
    const valid = await verifyAddressPassword(input.password, mailbox?.password_hash || await dummyLoginHash);
    if (!mailbox?.password_hash || !valid) return rejectLogin(req, input.type);
    const csrf = await createSession(res, { mailboxId: mailbox.id, req, verifiedHash: mailbox.password_hash,
      upgradedHash: String(mailbox.password_hash).startsWith('scrypt$') ? null : await hashAddressPassword(input.password) });
    session = { mailboxId: mailbox.id, address: mailbox.address, csrf };
  }
  await audit(req, 'auth.login', { metadata: { type: input.type } });
  sendData(res, session);
}));

router.post('/register', rateLimit({ action: 'auth.register', windowMs: 60 * 60_000, limit: 5 }), asyncRoute(async (req, res) => {
  const enabled = await getSetting('registration_enabled', false);
  if (enabled !== true) throw new ApiError(403, '当前未开放账户注册', 'registration_disabled');
  const input = z.object({ email: z.string().email().max(320), password: z.string().min(10).max(256), displayName: z.string().max(80).optional() }).parse(req.body || {});
  const passwordHash = await hashUserPassword(input.password);
  let rows;
  try {
    ({ rows } = await transaction(async client => {
      // Registration may have closed while the password was being hashed.
      const { rows: [setting] } = await client.query('SELECT value FROM settings WHERE key=$1 FOR SHARE', ['registration_enabled']);
      if (setting?.value !== true) throw new ApiError(403, '当前未开放账户注册', 'registration_disabled');
      return client.query(
        'INSERT INTO users (email,password_hash,display_name) VALUES ($1,$2,$3) ON CONFLICT (lower(email)) DO NOTHING RETURNING id,email,role',
        [input.email.toLowerCase(), passwordHash, input.displayName || '']
      );
    }));
  } catch (error) {
    if (error.code === '23505') throw new ApiError(409, '该邮箱账户已存在', 'email_exists');
    throw error;
  }
  if (!rows[0]) throw new ApiError(409, '该邮箱账户已存在', 'email_exists');
  const csrf = await createSession(res, { userId: rows[0].id, req });
  sendData(res, { userId: rows[0].id, email: rows[0].email, role: rows[0].role, csrf }, 201);
}));

router.post('/temp', rateLimit({ action: 'auth.temp', windowMs: 60 * 60_000, limit: 15 }), asyncRoute(async (req, res) => {
  if (!canCreateMailboxFromSession(req.session)) {
    throw new ApiError(403, '邮箱专用会话不能创建新邮箱，请退出后以匿名访客身份创建，或使用账户登录', 'mailbox_session_create_forbidden');
  }
  const userId = req.session?.userId || null;
  const settings = await creationSettings(null, ['default_domain']);
  const policy = mailboxCreationPolicy(settings, { guest: !userId });
  assertMayCreateMailbox(policy, req.body?.permanent === true);
  const input = z.object({
    prefix: z.string().trim().max(64).optional().default(''),
    domain: z.string().trim().max(253).optional().default(''),
    ttlHours: z.coerce.number().int().min(1).max(720).optional(),
    permanent: z.boolean().optional(),
    password: z.string().min(4).max(128).optional()
  }).parse(req.body || {});
  const defaultDomain = String(settings.default_domain ?? process.env.DEFAULT_DOMAIN ?? '').toLowerCase();
  let domainName;
  try { domainName = normalizeDomain(input.domain || defaultDomain); }
  catch { throw new ApiError(400, '邮箱域名格式无效', 'invalid_domain'); }
  const domains = await query("SELECT * FROM domains WHERE lower(name)=$1 AND status='active'", [domainName]);
  const domain = domains.rows[0];
  if (!domain) throw new ApiError(400, '邮箱域名不可用', 'domain_unavailable');
  let prefix;
  try {
    prefix = input.prefix
      ? normalizeMailboxLocalPart(input.prefix)
      : randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
  } catch {
    throw new ApiError(400, '邮箱前缀格式无效', 'invalid_prefix');
  }
  const address = `${prefix}@${domainName}`;
  const exists = await query('SELECT 1 FROM mailboxes WHERE lower(address)=$1 AND deleted_at IS NULL', [address]);
  if (exists.rows[0]) throw new ApiError(409, '该邮箱已存在', 'mailbox_exists');
  const plainPassword = input.password || randomToken(9);
  const hash = await hashAddressPassword(plainPassword);
  const { rows } = await transaction(async (client) => {
    const current = await creationSettings(client);
    if (userId) await assertOwnerQuota(client, userId, Number(current.max_mailbox_per_user ?? 10));
    const permissions = mailboxCreationPolicy(current, { guest: !userId });
    assertMayCreateMailbox(permissions, input.permanent);
    const expiresAt = input.permanent ? null : new Date(Date.now() + (input.ttlHours ?? permissions.ttlHours) * 3600_000);
    const { rowCount } = await client.query("SELECT id FROM domains WHERE id=$1 AND status='active' AND lower(name)=$2 FOR SHARE", [domain.id, domainName]);
    if (!rowCount) throw new ApiError(400, '邮箱域名不可用', 'domain_unavailable');
    return client.query(`INSERT INTO mailboxes (address, local_part, domain_id, owner_user_id, password_hash, label, expires_at, can_send, can_receive)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9) RETURNING id,expires_at,can_send,can_receive`,
    [address, prefix, domain.id, userId, hash, '', expiresAt, permissions.canSend, permissions.canReceive]);
  });
  let csrf = req.session?.csrf_token;
  if (!req.session) csrf = await createSession(res, { mailboxId: rows[0].id, req });
  await audit(req, 'mailbox.create_temp', { targetType: 'mailbox', targetId: rows[0].id, metadata: { address, permanent: Boolean(input.permanent) } });
  sendData(res, { mailbox: { id: rows[0].id, address, expiresAt: rows[0].expires_at, permanent: !rows[0].expires_at, canSend: rows[0].can_send, canReceive: rows[0].can_receive }, password: plainPassword, csrf }, 201);
}));

router.get('/me', asyncRoute(async (req, res) => {
  if (!req.session) return sendData(res, { authenticated: false });
  const mailboxes = req.session.userId
    ? (await query(`SELECT id,address,label,expires_at,disabled,can_send,can_receive,created_at FROM mailboxes WHERE owner_user_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC`, [req.session.userId])).rows
    : (await query(`SELECT id,address,label,expires_at,disabled,can_send,can_receive,created_at FROM mailboxes WHERE id=$1 AND deleted_at IS NULL`, [req.session.mailboxId])).rows;
  // Keep the database session ID and any future internal fields server-side.
  const { userId, mailboxId, role, userEmail, displayName, mailboxAddress, csrf_token } = req.session;
  sendData(res, { authenticated: true, session: { userId, mailboxId, role, userEmail, displayName, mailboxAddress, csrf_token }, mailboxes });
}));

router.post('/logout', asyncRoute(async (req, res) => {
  if (req.session) await query('DELETE FROM sessions WHERE id=$1', [req.session.id]);
  const { maxAge, ...options } = sessionCookieOptions();
  res.clearCookie('tm_session', options);
  sendData(res, { loggedOut: true });
}));

router.post('/csrf-check', asyncRoute(async (req, res) => {
  if (!req.session || !csrfValid(req.session, req.get('x-csrf-token'))) throw new ApiError(403, 'CSRF 校验失败', 'csrf_failed');
  sendData(res, { valid: true });
}));

export default router;
