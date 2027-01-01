import { lockUserAdministration, revokeMailboxClients } from '../mailbox-credentials.js';
import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { pageNumber, queryInteger, pageTotal } from '../query-pagination.js';
import { config } from '../config.js';
import { scannerStatus } from '../mail/inbound-security.js';
import { asyncRoute, sendData, ApiError, boundRequestBody } from '../http.js';
import { requireAdmin } from '../auth.js';
import { pluginKeys, pluginOptions, plugins, publicPlugins } from '../plugins.js';
import { getSetting, getSettings, setSetting, setSettings } from '../settings.js';
import { applyPrivateSiteChange, preparePrivateSiteChange } from '../private-site.js';
import { normalizeDomain, normalizeMailboxLocalPart, generateDkim, encryptedDkim, dnsRecords, isUsableCatchAllMailbox } from '../domains.js';
import { encryptSecret, decryptSecret, hashUserPassword, hashAddressPassword, randomToken } from '../security.js';
import { audit } from '../audit.js';
import { deleteInbound, inboundLimits } from '../mail/inbound-storage.js';
import { assertMailboxCanSend, getDefaultMailboxPermissions } from '../mailbox-permissions.js';
import { requireSameCredentialOrigin } from '../credential-origin.js';
import { listAiModels, testAiConnection, validateAiBaseUrl } from '../ai.js';
import { TELEGRAM_COMMANDS, normalizeTelegramUserIds } from '../telegram-policy.js';
import { telegramApi } from '../telegram-api.js';
import {
  backupStatus, createBackup, validateBackupPassword, listLocalBackups, listRemoteBackups,
  readLocalBackup, restoreBackupPath, restoreLocalBackup, restoreRemoteBackup,
  testWebdavConnection, isPublicUrl, deleteBackups, safeBackupName, MAX_RESTORE_BYTES, LOCAL_BACKUP_RETENTION_DAYS
} from '../backup/service.js';
import { CloudflareSourceError, MAX_SOURCE_BYTES, migrateCloudflareBackup } from '../migration/cloudflare.js';
import { renderMailHtml, sendInlineImage } from '../mail/html.js';
import { remoteImagePath } from '../mail/remote-images.js';
import { extractStoredVerificationCode, previewOriginal, recoverMailHtml } from '../mail/parser.js';
import { receivedDetailFields } from '../mail/original.js';
import { MAX_MAIL_EXPORT_COUNT, MAX_MAIL_EXPORT_BYTES, emlFilename, loadEml, mailZip, sendMailDownload, withMailExport } from '../mail/export.js';

const router = express.Router();
router.use(requireAdmin);

const uploadStorage = multer.diskStorage({
  destination: async (req, file, callback) => {
    try {
      await fs.mkdir(config.backupDir, { recursive: true, mode: 0o700 });
      callback(null, config.backupDir);
    } catch (error) {
      callback(error);
    }
  },
  filename: (req, file, callback) => callback(null, `.upload-${crypto.randomUUID()}`)
});
const upload = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_SOURCE_BYTES, files: 1, fields: 6, fieldSize: 8192, parts: 8 }
});
const backupName = z.string().max(80).refine((name) => {
  try { return safeBackupName(name) === name; } catch { return false; }
}, '备份文件名无效');
const backupUpload = multer({
  storage: uploadStorage,
  limits: { fileSize: MAX_RESTORE_BYTES, files: 1, fields: 1, fieldSize: 2048, parts: 3 }
});

let backupUploadInProgress = false;
function receiveBackup(req, res, next) {
  if (Number(req.get('content-length')) > MAX_RESTORE_BYTES + 2 * 1024 * 1024) {
    return next(new ApiError(413, '上传文件超过备份恢复大小限制', 'file_too_large'));
  }
  if (backupUploadInProgress) return next(new ApiError(429, '已有备份上传或恢复任务正在进行', 'backup_busy'));
  backupUploadInProgress = true;
  boundRequestBody(req, res, 15 * 60_000);
  backupUpload.single('backup')(req, res, (error) => {
    if (error || !req.file?.path) backupUploadInProgress = false;
    next(error);
  });
}

async function removeUploadedFile(file) {
  if (file?.path) await fs.rm(file.path, { force: true }).catch(() => {});
}

router.get('/overview', asyncRoute(async (req, res) => {
  const { rows } = await query(`
    SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM users WHERE status='active') AS active_users,
      (SELECT count(*)::int FROM mailboxes WHERE deleted_at IS NULL) AS mailboxes,
      (SELECT count(*)::int FROM messages) AS messages,
      (SELECT size_bytes FROM inbound_storage WHERE scope='site') AS inbound_bytes,
      (SELECT count(*)::int FROM messages WHERE is_unread=true) AS unread_messages,
      (SELECT count(*)::int FROM sent_messages) AS sent_messages,
      (SELECT count(*)::int FROM outbound_queue WHERE status IN ('queued','retry','sending')) AS queued_outbound,
      (SELECT count(*)::int FROM outbound_queue WHERE status='uncertain') AS uncertain_outbound,
      (SELECT count(*)::int FROM domains WHERE status='active') AS active_domains,
      (SELECT coalesce(sum(size_bytes),0)::bigint FROM attachments) AS attachment_bytes,
      (SELECT CASE WHEN status='failed' THEN 1 ELSE 0 END FROM backup_jobs ORDER BY created_at DESC LIMIT 1) AS failed_backups
  `);
  const recent = await query('SELECT id,action,target_type,target_id,created_at FROM audit_logs ORDER BY created_at DESC LIMIT 8');
  sendData(res, { stats: rows[0], inboundLimits: inboundLimits(true), recentAudit: recent.rows, version: config.version });
}));

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, '日期格式必须为 YYYY-MM-DD');

router.get('/messages', asyncRoute(async (req, res) => {
  const input = z.object({
    recipient: z.string().trim().max(200).default(''),
    sender: z.string().trim().max(200).default(''),
    keyword: z.string().trim().max(300).default(''),
    from: dateOnly.optional(),
    to: dateOnly.optional(),
    folder: z.enum(['inbox', 'spam', 'trash', 'starred', 'all']).default('all'),
    page: pageNumber,
    limit: queryInteger(100).default(30)
  }).refine(input => !input.from || !input.to || input.from <= input.to, {
    message: '开始日期不能晚于结束日期', path: ['to']
  }).parse(req.query || {});

  const params = [];
  const where = [];
  if (input.recipient) {
    params.push(`%${input.recipient}%`);
    const i = params.length;
    where.push(`(
      mb.address ILIKE $${i}
      OR m.headers->>'deliveredTo' ILIKE $${i}
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(m.to_addresses) recipient
         WHERE recipient->>'address' ILIKE $${i}
      )
    )`);
  }
  if (input.sender) {
    params.push(`%${input.sender}%`);
    where.push(`(m.from_address ILIKE $${params.length} OR m.from_name ILIKE $${params.length})`);
  }
  if (input.keyword) {
    params.push(`%${input.keyword}%`);
    const i = params.length;
    where.push(`(
      m.subject ILIKE $${i}
      OR m.preview ILIKE $${i}
      OR m.text_body ILIKE $${i}
      OR m.from_address ILIKE $${i}
      OR m.from_name ILIKE $${i}
      OR m.verification_code ILIKE $${i}
    )`);
  }
  if (input.from) {
    params.push(input.from);
    where.push(`m.received_at >= $${params.length}::date`);
  }
  if (input.to) {
    params.push(input.to);
    where.push(`m.received_at < ($${params.length}::date + interval '1 day')`);
  }
  if (input.folder === 'starred') where.push('m.is_starred=true');
  else if (input.folder !== 'all') {
    params.push(input.folder);
    where.push(`m.folder=$${params.length}`);
  }

  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT m.id,m.mailbox_id,mb.address AS mailbox_address,mb.deleted_at AS mailbox_deleted_at,
            d.name AS domain,m.message_id,m.from_address,m.from_name,m.to_addresses,m.cc_addresses,
            m.subject,m.preview,m.verification_code,m.folder,m.is_unread,m.is_starred,
            m.size_bytes,m.received_at,
            (SELECT count(*)::int FROM attachments a WHERE a.message_id=m.id) AS attachment_count,
            (SELECT count(*)::int FROM messages m JOIN mailboxes mb ON mb.id=m.mailbox_id JOIN domains d ON d.id=mb.domain_id WHERE ${where.length ? where.join(' AND ') : '1=1'}) AS total
       FROM messages m
       JOIN mailboxes mb ON mb.id=m.mailbox_id
       JOIN domains d ON d.id=mb.domain_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY m.received_at DESC, m.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'messages m JOIN mailboxes mb ON mb.id=m.mailbox_id JOIN domains d ON d.id=mb.domain_id', where, params);
  sendData(res, { items: rows, total, page: input.page, limit: input.limit });
}));

router.patch('/messages/:id/spam', asyncRoute(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { isSpam } = z.object({ isSpam: z.boolean() }).parse(req.body || {});
  const folder = isSpam ? 'spam' : 'inbox';
  const { rows } = await query(
    "UPDATE messages SET folder=$2 WHERE id=$1 AND folder IN ('inbox','spam') RETURNING id,folder",
    [id, folder]
  );
  if (!rows[0]) {
    const existing = await query('SELECT folder FROM messages WHERE id=$1', [id]);
    if (!existing.rows[0]) throw new ApiError(404, '邮件不存在', 'not_found');
    throw new ApiError(409, '回收站邮件不能设置垃圾邮件状态', 'message_in_trash');
  }
  await audit(req, isSpam ? 'admin.message.mark_spam' : 'admin.message.mark_not_spam', {
    targetType: 'message', targetId: id
  });
  sendData(res, rows[0]);
}));

router.get('/messages/:id/download', asyncRoute(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  await withMailExport(async () => {
    const eml = await loadEml(id);
    await audit(req, 'admin.message.download', { targetType: 'message', targetId: id });
    await sendMailDownload(res, emlFilename(id), [eml], eml.length);
  });
}));

router.post('/messages/download', asyncRoute(async (req, res) => {
  const { ids } = z.object({ ids: z.array(z.uuid()).min(1).max(MAX_MAIL_EXPORT_COUNT) }).parse(req.body);
  await withMailExport(async () => {
    let limit = MAX_MAIL_EXPORT_BYTES;
    const entries = [];
    for (const id of new Set(ids)) {
      const data = await loadEml(id, { limit });
      limit -= data.length;
      entries.push({ id, data });
    }
    const zip = mailZip(entries);
    await audit(req, 'admin.message.bulk_download', {
      targetType: 'message', metadata: { ids: entries.map(({ id }) => id) }
    });
    await sendMailDownload(res, 'tempmail-messages.zip', zip.chunks, zip.length, 'application/zip');
  });
}));

router.post('/messages/bulk', asyncRoute(async (req, res) => {
  const input = z.object({
    ids: z.array(z.string().uuid()).min(1).max(500),
    action: z.enum(['trash', 'restore', 'delete'])
  }).parse(req.body || {});
  const ids = [...new Set(input.ids)];
  let rows;
  if (input.action === 'trash') {
    ({ rows } = await query(
      "UPDATE messages SET folder='trash' WHERE id=ANY($1::uuid[]) AND folder<>'trash' RETURNING id",
      [ids]
    ));
  } else if (input.action === 'restore') {
    ({ rows } = await query(
      "UPDATE messages SET folder='inbox' WHERE id=ANY($1::uuid[]) AND folder='trash' RETURNING id",
      [ids]
    ));
  } else {
    ({ rows } = await deleteInbound(ids, { adminTrashOnly: true }));
  }
  const actionName = { trash: 'bulk_trash', restore: 'bulk_restore', delete: 'bulk_delete' }[input.action];
  await audit(req, `admin.message.${actionName}`, {
    targetType: 'message',
    metadata: { requested: ids.length, affected: rows.length, ids: rows.map((row) => row.id) }
  });
  sendData(res, { action: input.action, affected: rows.length, ids: rows.map((row) => row.id) });
}));

async function activeAdminCount(db = query) {
  const { rows } = await db("SELECT count(*)::int AS count FROM users WHERE role='admin' AND status='active'");
  return rows[0].count;
}

async function requireRemainingAdmin(client, user) {
  if (user?.role === 'admin' && user.status === 'active' && await activeAdminCount(client.query.bind(client)) <= 1) {
    throw new ApiError(409, '至少保留一个启用的管理员账户', 'last_admin');
  }
}

router.get('/users', asyncRoute(async (req, res) => {
  const input = z.object({ search: z.string().max(200).default(''), page: pageNumber, limit: queryInteger(100).default(30) }).parse(req.query || {});
  const params = [];
  let where = '1=1';
  if (input.search) { params.push(`%${input.search}%`); where += ` AND (u.email ILIKE $${params.length} OR u.display_name ILIKE $${params.length})`; }
  params.push(input.limit, (input.page - 1) * input.limit);
  const [{ rows }, activeAdmins] = await Promise.all([query(
    `SELECT u.id,u.email,u.role,u.status,u.display_name,u.last_login_at,u.created_at,
      (SELECT count(*)::int FROM mailboxes m WHERE m.owner_user_id=u.id AND m.deleted_at IS NULL) AS mailbox_count,
      (SELECT count(*)::int FROM users u WHERE ${where}) AS total
     FROM users u WHERE ${where} ORDER BY u.created_at DESC, u.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  ), activeAdminCount()]);
  const total = await pageTotal(rows, input.page, 'users u', where, params);
  sendData(res, { items: rows, total, page: input.page, activeAdmins });
}));

router.post('/users', asyncRoute(async (req, res) => {
  const input = z.object({ email: z.string().trim().max(254).email(), displayName: z.string().trim().max(80).default(''),
    password: z.string().min(10).max(256) }).strict().parse(req.body);
  const email = input.email.toLowerCase();
  const [local, domain] = email.split('@');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(local)) {
    throw new ApiError(400, '用户名须以英文字母或数字开头，允许点、下划线与短横线，最长 64 位', 'invalid_mailbox_prefix');
  }
  const [userPasswordHash, mailboxPasswordHash, permissions] = await Promise.all([
    hashUserPassword(input.password), hashAddressPassword(randomToken(24)), getDefaultMailboxPermissions()
  ]);
  const { user, mailbox } = await transaction(async (client) => {
    const { rows: [domainRow] } = await client.query("SELECT id FROM domains WHERE name=$1 AND status='active' FOR SHARE", [domain]);
    if (!domainRow) throw new ApiError(400, '请选择已启用的本地邮箱域名', 'domain_unavailable');
    const { rows: [user] } = await client.query(`INSERT INTO users(email,password_hash,display_name) VALUES($1,$2,$3)
      ON CONFLICT (lower(email)) DO NOTHING RETURNING id,email,display_name,role,status,created_at`,
    [email, userPasswordHash, input.displayName]);
    if (!user) throw new ApiError(409, '该登录邮箱已用于其他账户', 'user_exists');
    const { rows: [mailbox] } = await client.query(`INSERT INTO mailboxes(address,local_part,domain_id,owner_user_id,password_hash,label,expires_at,can_send,can_receive)
      VALUES($1,$2,$3,$4,$5,'',NULL,$6,$7) ON CONFLICT (lower(address)) WHERE deleted_at IS NULL DO NOTHING
      RETURNING id,address,owner_user_id,expires_at,can_send,can_receive`,
    [email, local, domainRow.id, user.id, mailboxPasswordHash, permissions.canSend, permissions.canReceive]);
    if (!mailbox) throw new ApiError(409, '同地址邮箱已存在，未创建账户或改动已有邮箱', 'mailbox_exists');
    return { user, mailbox };
  }).catch((error) => {
    if (error.code === '23505' && error.constraint === 'address_claims_pkey') {
      throw new ApiError(409, '同地址已被邮箱别名占用，未创建账户', 'mailbox_exists');
    }
    throw error;
  });
  await audit(req, 'admin.user.create', { targetType: 'user', targetId: user.id, metadata: { mailboxId: mailbox.id } });
  sendData(res, { ...user, mailbox }, 201);
}));

router.patch('/users/:id', asyncRoute(async (req, res) => {
  req.params.id = z.string().uuid().parse(req.params.id).toLowerCase();
  const input = z.object({
    role: z.enum(['admin', 'user']).optional(),
    status: z.enum(['active', 'disabled']).optional(),
    displayName: z.string().max(80).optional(),
    password: z.string().min(10).max(256).optional()
  }).parse(req.body || {});
  if (req.params.id === req.session.userId && input.role === 'user') throw new ApiError(400, '不能撤销自己的管理员权限', 'self_demote');
  if (req.params.id === req.session.userId && input.status === 'disabled') throw new ApiError(400, '不能停用当前账户', 'self_disable');
  const fields = [];
  const values = [];
  let i = 1;
  if (input.role) { fields.push(`role=$${i++}`); values.push(input.role); }
  if (input.status) { fields.push(`status=$${i++}`); values.push(input.status); }
  if (input.displayName !== undefined) { fields.push(`display_name=$${i++}`); values.push(input.displayName); }
  const passwordHash = input.password ? await hashUserPassword(input.password) : null;
  if (passwordHash) { fields.push(`password_hash=$${i++}`); values.push(passwordHash); }
  if (!fields.length) return sendData(res, { updated: false });
  values.push(req.params.id);
  const revokeSessions = Boolean(passwordHash || input.status === 'disabled');
  const user = await transaction(async (client) => {
    if (input.role !== undefined || input.status !== undefined) {
      await lockUserAdministration(client);
      if (input.role === 'user' || input.status === 'disabled') {
        const { rows: [target] } = await client.query('SELECT role,status FROM users WHERE id=$1 FOR UPDATE', [req.params.id]);
        await requireRemainingAdmin(client, target);
      }
    }
    const { rows } = await client.query(`UPDATE users SET ${fields.join(',')},updated_at=now() WHERE id=$${i} RETURNING id,email,role,status,display_name`, values);
    if (!rows[0]) throw new ApiError(404, '用户不存在', 'not_found');
    if (revokeSessions) {
      await client.query('DELETE FROM sessions WHERE user_id=$1', [req.params.id]);
      await client.query('UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE user_id=$1', [req.params.id]);
    }
    if (input.status === 'disabled' || input.role === 'user') {
      await client.query('DELETE FROM telegram_bind_codes WHERE created_by=$1 AND used_at IS NULL', [req.params.id]);
      await client.query('DELETE FROM telegram_links WHERE created_by=$1', [req.params.id]);
      await client.query('DELETE FROM telegram_link_trash WHERE created_by=$1', [req.params.id]);
    }
    return rows[0];
  });
  await audit(req, 'admin.user.update', { targetType: 'user', targetId: req.params.id, metadata: { role: input.role, status: input.status, passwordReset: Boolean(input.password) } });
  sendData(res, { ...user, sessionsRevoked: revokeSessions });
}));

router.delete('/users/:id', asyncRoute(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id).toLowerCase();
  const user = await transaction(async (client) => {
    await lockUserAdministration(client);
    const { rows: [target] } = await client.query('SELECT role,status FROM users WHERE id=$1 FOR UPDATE', [id]);
    if (!target) throw new ApiError(404, '用户不存在', 'not_found');
    await requireRemainingAdmin(client, target);
    if (id === req.session.userId) throw new ApiError(400, '不能删除当前登录账户，请使用另一位管理员账户操作', 'self_delete');
    await client.query('UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE user_id=$1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE owner_user_id=$1)', [id]);
    await client.query('DELETE FROM telegram_bind_codes WHERE created_by=$1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE owner_user_id=$1)', [id]);
    await client.query('DELETE FROM telegram_links WHERE created_by=$1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE owner_user_id=$1)', [id]);
    await client.query('DELETE FROM telegram_link_trash WHERE created_by=$1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE owner_user_id=$1)', [id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE owner_user_id=$1)', [id]);
    // Foreign keys detach owned mailboxes; the mailboxes and stored mail remain.
    await client.query('DELETE FROM users WHERE id=$1', [id]);
    return target;
  });
  await audit(req, 'admin.user.delete', { targetType: 'user', targetId: id, metadata: { role: user.role, status: user.status } });
  sendData(res, { deleted: true, id });
}));

async function domainDnsSettings() {
  return {
    smtpHostname: config.smtpHostname || String(await getSetting('smtp_hostname', '')),
    publicIp: config.publicIp || String(await getSetting('public_ip', ''))
  };
}

function domainResponse(row, { smtpHostname, publicIp }) {
  return {
    id: row.id, name: row.name, status: row.status, selector: row.dkim_selector,
    publicKey: row.dkim_public_key, dnsVerifiedAt: row.dns_verified_at ?? null,
    mailboxCount: row.mailbox_count ?? 0, messageCount: row.message_count ?? 0,
    catchAllMailboxId: row.catch_all_mailbox_id || null, catchAllAddress: row.catch_all_address || '',
    createdAt: row.created_at,
    records: dnsRecords(row.name, row.dkim_selector, row.dkim_public_key || '', smtpHostname, publicIp)
  };
}

router.get('/domains', asyncRoute(async (req, res) => {
  const dns = await domainDnsSettings();
  const { rows } = await query(`
    SELECT d.*, cm.address AS catch_all_address,
      (SELECT count(*)::int FROM mailboxes m WHERE m.domain_id=d.id AND m.deleted_at IS NULL) AS mailbox_count,
      (SELECT count(*)::int FROM messages x JOIN mailboxes m ON m.id=x.mailbox_id WHERE m.domain_id=d.id) AS message_count
    FROM domains d LEFT JOIN mailboxes cm ON cm.id=d.catch_all_mailbox_id
    ORDER BY d.created_at DESC`);
  sendData(res, rows.map((row) => domainResponse(row, dns)));
}));

router.post('/domains', asyncRoute(async (req, res) => {
  const input = z.object({ name: z.string().trim().min(3).max(253), status: z.enum(['active', 'pending', 'disabled']).default('pending') }).parse(req.body || {});
  let name;
  try { name = normalizeDomain(input.name); }
  catch { throw new ApiError(400, '请输入有效的域名，例如 example.com', 'invalid_domain'); }
  const dns = await domainDnsSettings();
  const keys = generateDkim();
  const { rows: [domain] } = await query(
    `INSERT INTO domains(name,status,dkim_selector,dkim_private_key_enc,dkim_public_key)
     VALUES($1,$2,'tempmail',$3,$4) ON CONFLICT (name) DO NOTHING
     RETURNING id,name,status,dkim_selector,dkim_public_key,created_at`,
    [name, input.status, encryptedDkim(keys), keys.publicKey]
  );
  if (!domain) throw new ApiError(409, '该域名已存在，请在列表中管理', 'domain_exists');
  await audit(req, 'admin.domain.create', { targetType: 'domain', targetId: domain.id, metadata: { name } });
  sendData(res, domainResponse(domain, dns), 201);
}));

router.get('/domains/:id/mailboxes', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT m.id,m.address,m.label,m.expires_at,m.can_receive
       FROM mailboxes m JOIN domains d ON d.id=m.domain_id
      WHERE d.id=$1 AND m.domain_id=d.id AND m.deleted_at IS NULL AND m.disabled=false
        AND m.can_receive=true
        AND (m.expires_at IS NULL OR m.expires_at > now())
      ORDER BY m.address`,
    [req.params.id]
  );
  sendData(res, rows);
}));

router.patch('/domains/:id', asyncRoute(async (req, res) => {
  const input = z.object({
    status: z.enum(['active', 'pending', 'disabled']).optional(),
    selector: z.string().regex(/^[a-z0-9-]{1,32}$/i).optional(),
    catchAllMailboxId: z.string().uuid().nullable().optional()
  }).parse(req.body || {});
  const fields = [];
  const values = [];
  let i = 1;
  if (input.status) { fields.push(`status=$${i++}`); values.push(input.status); }
  if (input.selector) { fields.push(`dkim_selector=$${i++}`); values.push(input.selector.toLowerCase()); }
  if (input.catchAllMailboxId !== undefined) {
    if (input.catchAllMailboxId) {
      const { rows } = await query(
        `SELECT m.id,m.domain_id,m.deleted_at,m.disabled,m.expires_at,m.can_receive
           FROM mailboxes m WHERE m.id=$1`,
        [input.catchAllMailboxId]
      );
      if (!rows[0] || !isUsableCatchAllMailbox(rows[0], req.params.id)) {
        throw new ApiError(400, 'Catch-all 目标必须是该域名下可用的邮箱', 'invalid_catch_all_mailbox');
      }
    }
    fields.push(`catch_all_mailbox_id=$${i++}`); values.push(input.catchAllMailboxId || null);
  }
  if (!fields.length) return sendData(res, { updated: false });
  values.push(req.params.id);
  const { rows } = await query(`UPDATE domains SET ${fields.join(',')},updated_at=now() WHERE id=$${i} RETURNING id,name,status,dkim_selector,catch_all_mailbox_id`, values);
  if (!rows[0]) throw new ApiError(404, '域名不存在', 'not_found');
  await audit(req, 'admin.domain.update', { targetType: 'domain', targetId: req.params.id, metadata: input });
  sendData(res, { ...rows[0], catchAllMailboxId: rows[0].catch_all_mailbox_id || null });
}));

router.delete('/domains/:id', asyncRoute(async (req, res) => {
  await transaction(async (client) => {
    const { rowCount } = await client.query('SELECT id FROM domains WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!rowCount) throw new ApiError(404, '域名不存在', 'not_found');
    const { rowCount: inUse } = await client.query('SELECT 1 FROM mailboxes WHERE domain_id=$1 LIMIT 1', [req.params.id]);
    if (inUse) throw new ApiError(409, '该域名仍有邮箱，不能删除；请先迁移或清理邮箱', 'domain_in_use');
    await client.query('DELETE FROM domains WHERE id=$1', [req.params.id]);
  });
  await audit(req, 'admin.domain.delete', { targetType: 'domain', targetId: req.params.id });
  sendData(res, { deleted: true });
}));

router.get('/mailboxes', asyncRoute(async (req, res) => {
  const input = z.object({ search: z.string().max(200).default(''), page: pageNumber, limit: queryInteger(100).default(30) }).parse(req.query || {});
  const params = [];
  let where = 'm.deleted_at IS NULL';
  if (input.search) { params.push(`%${input.search}%`); where += ` AND (m.address ILIKE $${params.length} OR m.label ILIKE $${params.length})`; }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT m.id,m.address,m.label,m.disabled,m.can_send,m.can_receive,m.expires_at,m.created_at,u.email AS owner_email,d.name AS domain,
      (SELECT count(*)::int FROM messages x WHERE x.mailbox_id=m.id) AS message_count,
      (SELECT count(*)::int FROM mailboxes m JOIN domains d ON d.id=m.domain_id WHERE ${where}) AS total
     FROM mailboxes m JOIN domains d ON d.id=m.domain_id LEFT JOIN users u ON u.id=m.owner_user_id
     WHERE ${where} ORDER BY m.created_at DESC, m.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'mailboxes m JOIN domains d ON d.id=m.domain_id', where, params);
  sendData(res, { items: rows, total, page: input.page });
}));

router.post('/mailboxes', asyncRoute(async (req, res) => {
  const input = z.object({
    prefix: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, '邮箱前缀只能使用英文字母、数字、点、下划线或短横线，且须以字母或数字开头'),
    domain: z.string().trim().max(253), ownerEmail: z.string().trim().max(254).email().optional(),
    label: z.string().trim().max(80).default(''), password: z.string().min(4).max(128).optional(),
    permanent: z.boolean().default(false), ttlHours: z.number().int().min(1).max(720).optional()
  }).strict().parse(req.body);
  let domain;
  try { domain = normalizeDomain(input.domain); }
  catch { throw new ApiError(400, '域名格式无效', 'invalid_domain'); }
  const prefix = normalizeMailboxLocalPart(input.prefix);
  const password = input.password || randomToken(15);
  const passwordHash = await hashAddressPassword(password);
  const permissions = await getDefaultMailboxPermissions();
  const hours = input.permanent ? 0 : input.ttlHours ?? Number(await getSetting('temp_mailbox_ttl_hours', 24));
  const expiresAt = input.permanent ? null : new Date(Date.now() + hours * 3600000);
  const mailbox = await transaction(async (client) => {
    const { rows: [domainRow] } = await client.query("SELECT id FROM domains WHERE name=$1 AND status='active' FOR SHARE", [domain]);
    if (!domainRow) throw new ApiError(400, '请选择已启用的邮箱域名', 'domain_unavailable');
    let owner = null;
    if (input.ownerEmail) {
      ({ rows: [owner] } = await client.query("SELECT id FROM users WHERE lower(email)=$1 AND status='active' FOR SHARE", [input.ownerEmail.toLowerCase()]));
      if (!owner) throw new ApiError(400, '没有找到启用的邮箱所有者账户', 'owner_unavailable');
    }
    const { rows: [mailbox] } = await client.query(`INSERT INTO mailboxes(address,local_part,domain_id,owner_user_id,password_hash,label,expires_at,can_send,can_receive)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (lower(address)) WHERE deleted_at IS NULL DO NOTHING
      RETURNING id,address,label,owner_user_id,expires_at,can_send,can_receive,created_at`,
    [`${prefix}@${domain}`, prefix, domainRow.id, owner?.id || null, passwordHash, input.label, expiresAt, permissions.canSend, permissions.canReceive]);
    if (!mailbox) throw new ApiError(409, '邮箱地址已存在', 'mailbox_exists');
    return mailbox;
  }).catch((error) => {
    if (error.code === '23505' && error.constraint === 'address_claims_pkey') {
      throw new ApiError(409, '邮箱地址已被另一个邮箱的别名占用', 'mailbox_exists');
    }
    throw error;
  });
  await audit(req, 'admin.mailbox.create', { targetType: 'mailbox', targetId: mailbox.id,
    metadata: { address: mailbox.address, permanent: input.permanent, ownerUserId: mailbox.owner_user_id } });
  res.set('Cache-Control', 'no-store');
  sendData(res, { ...mailbox, ...(input.password ? {} : { password }) }, 201);
}));

router.get('/mailboxes/deleted', asyncRoute(async (req, res) => {
  const input = z.object({
    search: z.string().max(200).default(''),
    page: pageNumber,
    limit: queryInteger(100).default(30)
  }).parse(req.query || {});
  const params = [];
  let where = "m.deleted_at IS NOT NULL AND m.deleted_at > now() - interval '30 days'";
  if (input.search) {
    params.push(`%${input.search}%`);
    where += ` AND (m.address ILIKE $${params.length} OR m.label ILIKE $${params.length})`;
  }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT m.id,m.address,m.label,m.deleted_at,m.deleted_reason,m.deleted_by_type,m.deleted_by_id,
            m.expires_at,m.created_at,u.email AS owner_email,d.name AS domain,
            (m.deleted_at + interval '30 days') AS restore_until,
            (SELECT count(*)::int FROM messages x WHERE x.mailbox_id=m.id) AS message_count,
            (SELECT count(*)::int FROM mailboxes m JOIN domains d ON d.id=m.domain_id WHERE ${where}) AS total
       FROM mailboxes m JOIN domains d ON d.id=m.domain_id LEFT JOIN users u ON u.id=m.owner_user_id
      WHERE ${where}
      ORDER BY m.deleted_at DESC, m.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'mailboxes m JOIN domains d ON d.id=m.domain_id', where, params);
  sendData(res, { items: rows, total, page: input.page, retentionDays: 30 });
}));

router.post('/mailboxes/:id/restore', asyncRoute(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const restored = await transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT m.id,m.address,m.deleted_at,m.expires_at,d.status AS domain_status,
              (m.deleted_at + interval '30 days') AS restore_until
         FROM mailboxes m JOIN domains d ON d.id=m.domain_id
        WHERE m.id=$1 FOR UPDATE OF m`,
      [id]
    );
    const mailbox = rows[0];
    if (!mailbox) throw new ApiError(404, '邮箱不存在', 'not_found');
    if (!mailbox.deleted_at) throw new ApiError(409, '该邮箱当前不在回收站中', 'not_deleted');
    if (new Date(mailbox.restore_until).getTime() <= Date.now()) {
      throw new ApiError(410, '该邮箱已超过 30 天恢复期限', 'restore_expired');
    }
    if (mailbox.domain_status !== 'active') {
      throw new ApiError(409, '邮箱域名当前不可用，请先启用域名后再恢复', 'domain_unavailable');
    }
    const collision = await client.query(
      `SELECT 1 FROM mailboxes WHERE lower(address)=lower($1) AND deleted_at IS NULL
       UNION ALL
       SELECT 1 FROM aliases WHERE lower(address)=lower($1)
       LIMIT 1`,
      [mailbox.address]
    );
    if (collision.rows[0]) throw new ApiError(409, '该邮箱地址已被重新占用，无法恢复', 'address_in_use');
    const updated = await client.query(
      `UPDATE mailboxes
          SET deleted_at=NULL,disabled=false,deleted_reason='',deleted_by_type='',deleted_by_id='',updated_at=now()
        WHERE id=$1 AND deleted_at IS NOT NULL
        RETURNING id,address,label,expires_at,disabled,created_at,updated_at`,
      [id]
    );
    if (!updated.rows[0]) throw new ApiError(409, '邮箱状态已变化，请刷新后重试', 'mailbox_state_changed');
    return updated.rows[0];
  });
  await audit(req, 'admin.mailbox.restore', {
    targetType: 'mailbox', targetId: id, metadata: { address: restored.address }
  });
  sendData(res, { ...restored, restored: true });
}));

router.get('/mailboxes/:id', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT m.id,m.address,m.local_part,m.label,m.disabled,m.can_send,m.can_receive,m.expires_at,m.created_at,m.updated_at,
            u.id AS owner_user_id,u.email AS owner_email,d.id AS domain_id,d.name AS domain,d.status AS domain_status,
            (SELECT count(*)::int FROM messages x WHERE x.mailbox_id=m.id) AS message_count,
            (SELECT count(*)::int FROM messages x WHERE x.mailbox_id=m.id AND x.is_unread=true) AS unread_count,
            (SELECT count(*)::int FROM sent_messages x WHERE x.mailbox_id=m.id) AS sent_count,
            (SELECT count(*)::int FROM aliases x WHERE x.mailbox_id=m.id) AS alias_count,
            (SELECT count(*)::int FROM telegram_links x WHERE x.mailbox_id=m.id AND x.verified_binding) AS telegram_link_count
       FROM mailboxes m JOIN domains d ON d.id=m.domain_id LEFT JOIN users u ON u.id=m.owner_user_id
      WHERE m.id=$1 AND m.deleted_at IS NULL`,
    [req.params.id]
  );
  if (!rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
  sendData(res, { ...rows[0], permanent: !rows[0].expires_at });
}));

router.patch('/mailboxes/:id', asyncRoute(async (req, res) => {
  const input = z.object({
    label: z.string().max(80).optional(),
    disabled: z.boolean().optional(),
    canSend: z.boolean().optional(),
    canReceive: z.boolean().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
    permanent: z.boolean().optional(),
    password: z.string().min(4).max(128).optional()
  }).strict().parse(req.body || {});
  const fields = [];
  const values = [];
  let i = 1;
  if (input.label !== undefined) { fields.push(`label=$${i++}`); values.push(input.label); }
  if (input.disabled !== undefined) { fields.push(`disabled=$${i++}`); values.push(input.disabled); }
  if (input.canSend !== undefined) { fields.push(`can_send=$${i++}`); values.push(input.canSend); }
  if (input.canReceive !== undefined) { fields.push(`can_receive=$${i++}`); values.push(input.canReceive); }
  if (input.password !== undefined) { fields.push(`password_hash=$${i++}`); values.push(await hashAddressPassword(input.password)); }
  if (input.permanent === true) { fields.push(`expires_at=$${i++}`); values.push(null); }
  else if (input.expiresAt !== undefined) { fields.push(`expires_at=$${i++}`); values.push(input.expiresAt); }
  if (!fields.length) return sendData(res, { updated: false });
  values.push(req.params.id);
  const revokeSessions = input.password !== undefined || input.disabled === true || input.expiresAt !== undefined || input.permanent === true;
  const updated = await transaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE mailboxes SET ${fields.join(',')},updated_at=now()
        WHERE id=$${i} AND deleted_at IS NULL
        RETURNING id,address,label,disabled,can_send,can_receive,expires_at,updated_at`,
      values
    );
    if (!rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
    if (input.password !== undefined) await revokeMailboxClients(client, req.params.id);
    else if (revokeSessions) {
      await client.query('DELETE FROM sessions WHERE mailbox_id=$1', [req.params.id]);
      await client.query('UPDATE api_keys SET revoked_at=now() WHERE mailbox_id=$1 AND revoked_at IS NULL', [req.params.id]);
    }
    return rows[0];
  });
  await audit(req, 'admin.mailbox.update', {
    targetType: 'mailbox',
    targetId: req.params.id,
    metadata: {
      address: updated.address,
      disabled: input.disabled,
      canSend: input.canSend,
      canReceive: input.canReceive,
      permanent: input.permanent,
      expiresAt: input.expiresAt,
      passwordReset: input.password !== undefined
    }
  });
  sendData(res, { ...updated, permanent: !updated.expires_at, sessionsRevoked: revokeSessions });
}));

router.get('/mailboxes/:id/messages', asyncRoute(async (req, res) => {
  const input = z.object({
    folder: z.enum(['inbox', 'spam', 'trash', 'starred', 'all']).default('inbox'),
    search: z.string().max(200).default(''),
    page: pageNumber,
    limit: queryInteger(100).default(30)
  }).parse(req.query || {});
  const mailbox = await query('SELECT id,address FROM mailboxes WHERE id=$1 AND deleted_at IS NULL', [req.params.id]);
  if (!mailbox.rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
  const params = [req.params.id];
  const where = ['m.mailbox_id=$1'];
  if (input.folder === 'starred') where.push('m.is_starred=true');
  else if (input.folder !== 'all') { params.push(input.folder); where.push(`m.folder=$${params.length}`); }
  if (input.search) {
    params.push(`%${input.search}%`);
    where.push(`(m.subject ILIKE $${params.length} OR m.from_address ILIKE $${params.length} OR m.preview ILIKE $${params.length})`);
  }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT m.id,m.message_id,m.from_address,m.from_name,m.to_addresses,m.subject,m.preview,
            m.verification_code,m.is_unread,m.is_starred,m.folder,m.received_at,m.size_bytes,
            (SELECT count(*)::int FROM attachments a WHERE a.message_id=m.id) AS attachment_count,
            (SELECT count(*)::int FROM messages m WHERE ${where.join(' AND ')}) AS total
       FROM messages m WHERE ${where.join(' AND ')}
      ORDER BY m.received_at DESC, m.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'messages m', where, params);
  sendData(res, { items: rows, total, page: input.page, mailbox: mailbox.rows[0] });
}));

router.get('/mailboxes/:id/messages/:messageId', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT ${receivedDetailFields}, m.headers, ${previewOriginal},
      (SELECT json_agg(json_build_object('id',a.id,'filename',a.filename,'content_type',a.content_type,'size_bytes',a.size_bytes,'content_id',a.content_id))
         FROM attachments a WHERE a.message_id=m.id) AS attachments
       FROM messages m WHERE m.id=$1 AND m.mailbox_id=$2`,
    [req.params.messageId, req.params.id]
  );
  if (!rows[0]) throw new ApiError(404, '邮件不存在', 'not_found');
  const tags = await query('SELECT mt.tag FROM message_tags mt JOIN messages m ON m.id=mt.message_id WHERE mt.message_id=$1 AND m.mailbox_id=$2', [req.params.messageId, req.params.id]);
  const { preview_original: original, html_body, ...mail } = rows[0];
  const html = await recoverMailHtml(html_body, original, mail.headers);
  const parsedCode = extractStoredVerificationCode(mail.subject, mail.text_body, html);
  if ((mail.verification_code || null) !== (parsedCode || null)) {
    mail.verification_code = parsedCode;
    await query('UPDATE messages SET verification_code=$1 WHERE id=$2', [parsedCode, mail.id]);
  }
  const safeHtmlBody = renderMailHtml(html, mail.attachments, (id) => `/api/admin/mailboxes/${mail.mailbox_id}/messages/${mail.id}/attachments/${id}?inline=1`, (url) => remoteImagePath(url, req.session?.id));
  sendData(res, { ...mail, html_body: safeHtmlBody, tags: tags.rows.map((x) => x.tag) });
}));

router.get('/mailboxes/:id/messages/:messageId/attachments/:attachmentId', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id
      WHERE a.id=$1 AND m.id=$2 AND m.mailbox_id=$3`,
    [req.params.attachmentId, req.params.messageId, req.params.id]
  );
  if (!rows[0]) throw new ApiError(404, '附件不存在', 'not_found');
  if (req.query.inline === '1') return sendInlineImage(res, rows[0]);
  const filename = String(rows[0].filename || 'attachment.bin').replace(/[\r\n"\\/]/g, '_');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(rows[0].data);
}));

router.get('/mailboxes/:id/sent', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT sm.id,sm.from_address,sm.to_addresses,sm.subject,sm.status,sm.error,sm.created_at,sm.sent_at,
            (SELECT count(*)::int FROM attachments a WHERE a.sent_message_id=sm.id) AS attachment_count
       FROM sent_messages sm WHERE sm.mailbox_id=$1 ORDER BY sm.created_at DESC LIMIT 100`,
    [req.params.id]
  );
  sendData(res, rows);
}));

router.get('/mailboxes/:id/sent/:sentId', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT sm.*,q.status AS queue_status,q.attempts,q.last_error,
            (SELECT json_agg(json_build_object('id',a.id,'filename',a.filename,'content_type',a.content_type,'size_bytes',a.size_bytes,'content_id',a.content_id))
               FROM attachments a WHERE a.sent_message_id=sm.id) AS attachments
       FROM sent_messages sm LEFT JOIN outbound_queue q ON q.sent_message_id=sm.id
      WHERE sm.id=$1 AND sm.mailbox_id=$2`,
    [req.params.sentId, req.params.id]
  );
  if (!rows[0]) throw new ApiError(404, '发件记录不存在', 'not_found');
  const mail = rows[0];
  sendData(res, { ...mail, html_body: renderMailHtml(mail.html_body, mail.attachments, (id) => `/api/admin/mailboxes/${mail.mailbox_id}/sent/${mail.id}/attachments/${id}?inline=1`, (url) => remoteImagePath(url, req.session?.id)) });
}));

router.get('/mailboxes/:id/sent/:sentId/attachments/:attachmentId', asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT a.* FROM attachments a JOIN sent_messages sm ON sm.id=a.sent_message_id
      WHERE a.id=$1 AND sm.id=$2 AND sm.mailbox_id=$3`,
    [req.params.attachmentId, req.params.sentId, req.params.id]
  );
  if (!rows[0]) throw new ApiError(404, '附件不存在', 'not_found');
  if (req.query.inline === '1') return sendInlineImage(res, rows[0]);
  const filename = String(rows[0].filename || 'attachment.bin').replace(/[\r\n"\\/]/g, '_');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(rows[0].data);
}));

router.delete('/mailboxes/:id', asyncRoute(async (req, res) => {
  const deleted = await transaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE mailboxes
          SET deleted_at=now(),disabled=true,deleted_reason='admin_delete',
              deleted_by_type='admin',deleted_by_id=$2,updated_at=now()
        WHERE id=$1 AND deleted_at IS NULL RETURNING address`,
      [req.params.id, String(req.session.userId || '')]
    );
    if (!rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
    await client.query('UPDATE domains SET catch_all_mailbox_id=NULL,updated_at=now() WHERE catch_all_mailbox_id=$1', [req.params.id]);
    await revokeMailboxClients(client, req.params.id);
    return rows[0];
  });
  await audit(req, 'admin.mailbox.delete', { targetType: 'mailbox', targetId: req.params.id, metadata: { address: deleted.address } });
  sendData(res, { deleted: true });
}));

router.get('/queue', asyncRoute(async (req, res) => {
  const input = z.object({ status: z.string().max(20).optional(), page: pageNumber, limit: queryInteger(100).default(30) }).parse(req.query || {});
  const params = [];
  let where = '1=1';
  if (input.status) { params.push(input.status); where += ` AND q.status=$${params.length}`; }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT q.id,q.status,q.attempts,q.max_attempts,q.next_attempt_at,q.last_error,q.created_at,q.updated_at,
      sm.id AS sent_message_id,sm.from_address,sm.to_addresses,sm.subject,sm.sent_at,sm.message_id,
      (SELECT count(*)::int FROM outbound_queue q JOIN sent_messages sm ON sm.id=q.sent_message_id WHERE ${where}) AS total
     FROM outbound_queue q JOIN sent_messages sm ON sm.id=q.sent_message_id
     WHERE ${where} ORDER BY q.created_at DESC, q.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'outbound_queue q JOIN sent_messages sm ON sm.id=q.sent_message_id', where, params);
  const paused = await getSetting('outbound_queue_paused', true) !== false;
  sendData(res, { items: rows, total, page: input.page, paused });
}));

router.patch('/queue/pause', asyncRoute(async (req, res) => {
  const { paused } = z.object({ paused: z.boolean() }).strict().parse(req.body);
  await transaction(async client => {
    await setSetting('outbound_queue_paused', paused, client.query.bind(client));
    await audit(req, 'admin.queue.pause', { targetType: 'outbound_queue', metadata: { paused } }, client);
  });
  sendData(res, { paused });
}));

router.post('/queue/:id/retry', asyncRoute(async (req, res) => {
  const pending = await query(
    `SELECT sm.mailbox_id FROM outbound_queue q
       JOIN sent_messages sm ON sm.id=q.sent_message_id
      WHERE q.id=$1 AND q.status IN ('failed','retry')`,
    [req.params.id]
  );
  if (!pending.rows[0]) throw new ApiError(409, '该任务当前不可重试', 'queue_not_retryable');
  await assertMailboxCanSend(pending.rows[0].mailbox_id);
  await transaction(async client => {
    // The guarded update locks the queue row first, matching the worker's claim
    // order. If the worker already claimed it, never overwrite 'sending'.
    const { rows } = await client.query(
      `UPDATE outbound_queue SET status='queued',attempts=0,next_attempt_at=now(),last_error=NULL,locked_at=NULL,updated_at=now()
       WHERE id=$1 AND status IN ('failed','retry') RETURNING sent_message_id`,
      [req.params.id]
    );
    if (!rows[0]) throw new ApiError(409, '该任务当前不可重试', 'queue_not_retryable');
    await client.query("UPDATE sent_messages SET status='queued',error=NULL,updated_at=now() WHERE id=$1", [rows[0].sent_message_id]);
  });
  await audit(req, 'admin.queue.retry', { targetType: 'outbound_queue', targetId: req.params.id });
  sendData(res, { queued: true });
}));

router.post('/queue/:id/cancel', asyncRoute(async (req, res) => {
  await transaction(async client => {
    const { rows } = await client.query(
      `UPDATE outbound_queue SET status='failed',last_error='管理员取消发送',locked_at=NULL,updated_at=now()
       WHERE id=$1 AND status IN ('queued','retry') RETURNING sent_message_id`,
      [req.params.id]
    );
    if (!rows[0]) throw new ApiError(409, '仅排队中的任务可以取消', 'queue_not_cancellable');
    await client.query("UPDATE sent_messages SET status='failed',error='管理员取消发送',updated_at=now() WHERE id=$1", [rows[0].sent_message_id]);
  });
  await audit(req, 'admin.queue.cancel', { targetType: 'outbound_queue', targetId: req.params.id });
  sendData(res, { cancelled: true });
}));

router.post('/queue/:id/resolve', asyncRoute(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { outcome } = z.object({ outcome: z.enum(['sent', 'failed', 'retry']) }).strict().parse(req.body);
  const resolved = await transaction(async client => {
    const { rows: [job] } = await client.query(
      `SELECT q.sent_message_id,sm.mailbox_id FROM outbound_queue q
         JOIN sent_messages sm ON sm.id=q.sent_message_id
        WHERE q.id=$1 AND q.status='uncertain' FOR UPDATE OF q`, [id]
    );
    if (!job) throw new ApiError(409, '该任务不是待人工核对状态', 'queue_not_uncertain');
    if (outcome === 'retry') await assertMailboxCanSend(job.mailbox_id, client.query.bind(client));
    const status = outcome === 'retry' ? 'queued' : outcome;
    const error = outcome === 'failed' ? '管理员核对后标记为失败' : null;
    await client.query(
      `UPDATE outbound_queue SET status=$2, last_error=$3, locked_at=NULL, updated_at=now(),
         attempts=CASE WHEN $2='queued' THEN 0 ELSE attempts END,
         next_attempt_at=CASE WHEN $2='queued' THEN now() ELSE next_attempt_at END WHERE id=$1`,
      [id, status, error]);
    await client.query(
      `UPDATE sent_messages SET status=$2, error=$3, updated_at=now(),
         sent_at=CASE WHEN $2='sent' THEN COALESCE(sent_at,now()) ELSE sent_at END WHERE id=$1`,
      [job.sent_message_id, status, error]);
    await audit(req, 'admin.queue.resolve', { targetType: 'outbound_queue', targetId: id, metadata: { outcome } }, client);
    return job;
  });
  sendData(res, { resolved: true, outcome, sentMessageId: resolved.sent_message_id });
}));

router.get('/audit', asyncRoute(async (req, res) => {
  const input = z.object({ action: z.string().max(100).default(''), page: pageNumber, limit: queryInteger(200).default(50) }).parse(req.query || {});
  const params = [];
  let where = '1=1';
  if (input.action) { params.push(`%${input.action}%`); where += ` AND action ILIKE $${params.length}`; }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT a.*,(SELECT count(*)::int FROM audit_logs WHERE ${where}) AS total FROM audit_logs a WHERE ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'audit_logs', where, params);
  sendData(res, { items: rows, total, page: input.page });
}));

router.delete('/audit', asyncRoute(async (req, res) => {
  const result = await transaction(async client => {
    const result = await client.query('DELETE FROM audit_logs');
    await audit(req, 'admin.audit.clear', { targetType: 'audit_logs', metadata: { deleted: result.rowCount } }, client);
    return result;
  });
  sendData(res, { deleted: result.rowCount });
}));

router.delete('/audit/older', asyncRoute(async (req, res) => {
  const input = z.object({ days: z.coerce.number().int().min(1).max(3650) }).parse(req.query || {});
  const result = await transaction(async client => {
    const result = await client.query(
      "DELETE FROM audit_logs WHERE created_at < now() - ($1 || ' days')::interval",
      [String(input.days)]
    );
    await audit(req, 'admin.audit.prune', { targetType: 'audit_logs', metadata: { days: input.days, deleted: result.rowCount } }, client);
    return result;
  });
  sendData(res, { deleted: result.rowCount, days: input.days });
}));

const settingKeys = [
  'app_name', 'registration_enabled', 'anonymous_mailbox_enabled',
  'anonymous_permanent_mailbox_enabled', 'anonymous_mailbox_can_send', 'temp_mailbox_ttl_hours',
  'max_mailbox_per_user', 'max_message_size_mb', 'outbound_enabled', 'outbound_daily_limit', 'outbound_site_daily_limit',
  'default_mailbox_can_send', 'default_mailbox_can_receive', 'mail_auto_load_remote_images',
  'telegram_enabled', 'telegram_global_chat_id', 'telegram_privileged_user_ids', 'telegram_auto_summarize_long_mail', 'telegram_forward_remote_images',
  'telegram_default_mailbox_mode', 'telegram_default_ttl_hours', 'backup_enabled', 'backup_encryption_enabled',
  'webdav_allow_http', 'backup_schedule', 'backup_location', 'backup_retention_days', 'backup_local_retention_days', 'web_domain', 'public_ip',
  'private_site_enabled', 'ai_enabled', 'ai_base_url', 'ai_model', 'ai_system_prompt'
];

router.get('/plugins', asyncRoute(async (req, res) => {
  sendData(res, publicPlugins(await getSettings(pluginKeys)));
}));

router.patch('/plugins/:id', asyncRoute(async (req, res) => {
  const plugin = plugins.get(req.params.id);
  if (!plugin) throw new ApiError(404, '插件不存在', 'unknown_plugin');
  const patch = plugin.schema.partial().parse(req.body);
  if (!Object.keys(patch).length) throw new ApiError(400, '请提供要修改的插件设置', 'empty_plugin_patch');
  const options = await transaction(async client => {
    // Lock a real row even on first use. Merge only the fields changed by this admin.
    await client.query('INSERT INTO settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING',
      [plugin.key, JSON.stringify(plugin.defaults)]);
    const { rows } = await client.query('SELECT value FROM settings WHERE key = $1 FOR UPDATE', [plugin.key]);
    const updated = plugin.schema.parse({ ...pluginOptions(plugin, rows[0].value), ...patch });
    await setSetting(plugin.key, updated, client.query.bind(client));
    await audit(req, 'admin.plugin.update', {
      targetType: 'plugin', targetId: req.params.id, metadata: updated
    }, client);
    return updated;
  });
  sendData(res, options);
}));

router.get('/spam-policy', asyncRoute(async (req, res) => {
  const stored = await getSetting('spam_policy', {});
  const policy = {
    scanner: scannerStatus(),
    enabled: typeof stored?.enabled === 'boolean' ? stored.enabled : true,
    threshold: Number.isInteger(stored?.threshold) && stored.threshold >= 1 && stored.threshold <= 20 ? stored.threshold : 6
  };
  sendData(res, policy);
}));

router.patch('/spam-policy', asyncRoute(async (req, res) => {
  const policy = z.object({ enabled: z.boolean(), threshold: z.number().int().min(1).max(20) }).strict().parse(req.body || {});
  await setSetting('spam_policy', policy);
  await audit(req, 'admin.spam_policy.update', { targetType: 'settings', metadata: policy });
  sendData(res, policy);
}));

router.get('/settings', asyncRoute(async (req, res) => {
  const values = await getSettings([
    ...settingKeys, 'telegram_token_enc', 'telegram_bot_username', 'webdav_url', 'webdav_username',
    'webdav_password_enc', 'backup_password_enc', 'private_site_password_hash', 'ai_api_key_enc'
  ]);
  const settings = Object.fromEntries(settingKeys.map((key) => [key, values[key]]));
  sendData(res, {
    settings,
    secrets: {
      telegramTokenConfigured: Boolean(values.telegram_token_enc),
      telegramBotUsername: values.telegram_bot_username || '',
      webdavUrl: values.webdav_url || '',
      webdavUsername: values.webdav_username || '',
      webdavPasswordConfigured: Boolean(values.webdav_password_enc),
      backupPasswordConfigured: Boolean(values.backup_password_enc),
      privateSitePasswordConfigured: Boolean(values.private_site_password_hash),
      aiApiKeyConfigured: Boolean(values.ai_api_key_enc)
    }
  });
}));

router.patch('/settings', asyncRoute(async (req, res) => {
  const input = z.object({
    app_name: z.string().trim().min(1).max(80).optional(),
    registration_enabled: z.boolean().optional(),
    anonymous_mailbox_enabled: z.boolean().optional(),
    anonymous_permanent_mailbox_enabled: z.boolean().optional(),
    anonymous_mailbox_can_send: z.boolean().optional(),
    temp_mailbox_ttl_hours: z.coerce.number().int().min(1).max(720).optional(),
    max_mailbox_per_user: z.coerce.number().int().min(1).max(100).optional(),
    max_message_size_mb: z.coerce.number().int().min(1).max(100).optional(),
    outbound_enabled: z.boolean().optional(),
    outbound_site_daily_limit: z.number().int().min(0).max(10000000).optional(),
    outbound_daily_limit: z.coerce.number().int().min(1).max(10000).optional(),
    default_mailbox_can_send: z.boolean().optional(),
    default_mailbox_can_receive: z.boolean().optional(),
    mail_auto_load_remote_images: z.boolean().optional(),
    telegram_enabled: z.boolean().optional(),
    telegram_auto_summarize_long_mail: z.boolean().optional(),
    telegram_forward_remote_images: z.boolean().optional(),
    telegram_global_chat_id: z.string().max(80).optional(),
    telegram_privileged_user_ids: z.union([z.array(z.string().max(30)).max(200), z.string().max(2000)]).optional(),
    telegram_default_mailbox_mode: z.enum(['temporary', 'permanent']).optional(),
    telegram_default_ttl_hours: z.coerce.number().int().min(1).max(720).optional(),
    telegram_bot_token: z.string().max(300).optional(),
    backup_enabled: z.boolean().optional(),
    backup_encryption_enabled: z.boolean().optional(),
    webdav_allow_http: z.boolean().optional(),
    webdav_url: z.string().max(500).optional(),
    webdav_username: z.string().max(200).optional(),
    webdav_password: z.string().max(500).optional(),
    backup_password: z.string().max(500).optional(),
    backup_schedule: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    backup_location: z.enum(['local', 'webdav']).optional(),
    backup_retention_days: z.coerce.number().int().min(1).max(365).optional(),
    backup_local_retention_days: z.literal(LOCAL_BACKUP_RETENTION_DAYS).optional(),
    private_site_enabled: z.boolean().optional(),
    private_site_password: z.string().max(256).optional(),
    ai_enabled: z.boolean().optional(),
    ai_base_url: z.string().max(500).optional(),
    ai_model: z.string().max(160).optional(),
    ai_api_key: z.string().max(500).optional(),
    ai_system_prompt: z.string().max(2000).optional()
  }).strict().parse(req.body || {});

  const values = {};
  for (const key of settingKeys) if (key !== 'private_site_enabled' && input[key] !== undefined) values[key] = input[key];
  if (input.telegram_privileged_user_ids !== undefined) {
    values.telegram_privileged_user_ids = normalizeTelegramUserIds(input.telegram_privileged_user_ids);
  }
  if (input.telegram_bot_token !== undefined) {
    values.telegram_token_enc = input.telegram_bot_token ? encryptSecret(input.telegram_bot_token) : null;
    if (!input.telegram_bot_token) values.telegram_enabled = false;
  }
  if (input.webdav_url !== undefined) {
    if (input.webdav_url) {
      const allowHttp = input.webdav_allow_http ?? (await getSetting('webdav_allow_http', false) === true);
      await isPublicUrl(input.webdav_url, { allowHttp });
      values.webdav_url = input.webdav_url.replace(/\/$/, '');
    } else values.webdav_url = '';
  }
  if (input.webdav_username !== undefined) values.webdav_username = input.webdav_username;
  if (input.webdav_password !== undefined) values.webdav_password_enc = input.webdav_password ? encryptSecret(input.webdav_password) : null;
  validateBackupPassword(input.backup_password);
  if (input.backup_password !== undefined) values.backup_password_enc = input.backup_password ? encryptSecret(input.backup_password) : null;
  if (input.ai_base_url !== undefined) {
    const nextBaseUrl = input.ai_base_url ? await validateAiBaseUrl(input.ai_base_url) : '';
    values.ai_base_url = nextBaseUrl;
  }
  if (input.ai_api_key !== undefined) values.ai_api_key_enc = input.ai_api_key ? encryptSecret(input.ai_api_key) : null;

  if (values.telegram_enabled === true) {
    const token = input.telegram_bot_token || await getSetting('telegram_token_enc', '');
    if (!token) throw new ApiError(400, '请先填写 Telegram Bot Token', 'telegram_token_required');
  }
  if (values.backup_location === 'webdav' || values.backup_enabled === true) {
    const target = values.backup_location ?? await getSetting('backup_location', 'local');
    const url = values.webdav_url ?? await getSetting('webdav_url', '');
    if (target === 'webdav' && !url) throw new ApiError(400, '使用 WebDAV 备份前请先配置 WebDAV 地址', 'webdav_required');
  }
  if (values.ai_enabled === true) {
    const baseUrl = values.ai_base_url ?? await getSetting('ai_base_url', '');
    const model = input.ai_model ?? await getSetting('ai_model', '');
    const apiKeyConfigured = input.ai_api_key !== undefined
      ? Boolean(input.ai_api_key)
      : Boolean(await getSetting('ai_api_key_enc', ''));
    if (!baseUrl || !model || !apiKeyConfigured) {
      throw new ApiError(400, '启用 AI 前请完整配置 Base URL、模型和 API Key', 'ai_config_incomplete');
    }
  }

  const privateSite = await preparePrivateSiteChange({ enabled: input.private_site_enabled, password: input.private_site_password });
  const updated = Object.keys(values);
  if (privateSite.enabled !== undefined) updated.push('private_site_enabled');
  if (privateSite.passwordHash !== undefined) updated.push('private_site_password');
  const revokeSiteSessions = await transaction(async (client) => {
    const revoked = await applyPrivateSiteChange(client, privateSite);
    for (const [service, urlKey, secretKey] of [['ai', 'ai_base_url', 'ai_api_key'], ['webdav', 'webdav_url', 'webdav_password']]) {
      if (input[urlKey] === undefined && input[secretKey] === undefined) continue;
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['settings.' + service]);
      const encKey = secretKey + '_enc';
      if (values[urlKey] !== undefined && input[secretKey] !== '') {
        const { rows } = await client.query('SELECT key,value FROM settings WHERE key=ANY($1::text[])', [[urlKey, encKey]]);
        const saved = Object.fromEntries(rows.map(row => [row.key, row.value]));
        requireSameCredentialOrigin(saved[urlKey], values[urlKey], saved[encKey], input[secretKey], service);
      }
    }
    if (Object.keys(values).length) await setSettings(values, client);
    return revoked;
  });

  await audit(req, 'admin.settings.update', {
    targetType: 'settings',
    metadata: {
      keys: updated,
      secretUpdated: Boolean(input.telegram_bot_token || input.webdav_password || input.backup_password || input.ai_api_key || input.private_site_password)
    }
  });
  sendData(res, {
    updated,
    siteSessionsRevoked: revokeSiteSessions
  });
}));

function aiRouteError(error, fallbackCode) {
  const upstreamStatus = Number(error?.status);
  const status = upstreamStatus >= 400 && upstreamStatus <= 599 ? upstreamStatus : 502;
  return new ApiError(status, error?.message || 'AI 服务请求失败', error?.code || fallbackCode);
}

router.post('/ai/models', asyncRoute(async (req, res) => {
  const input = z.object({
    baseUrl: z.string().max(500).optional(),
    apiKey: z.string().max(500).optional()
  }).parse(req.body || {});
  try {
    const result = await listAiModels(input);
    await audit(req, 'admin.ai.models', { targetType: 'settings', metadata: { count: result.models.length } });
    sendData(res, result);
  } catch (error) {
    throw aiRouteError(error, 'ai_models_failed');
  }
}));

router.post('/ai/test', asyncRoute(async (req, res) => {
  const input = z.object({
    baseUrl: z.string().max(500).optional(),
    model: z.string().max(160).optional(),
    apiKey: z.string().max(500).optional()
  }).parse(req.body || {});
  try {
    const result = await testAiConnection(input);
    await audit(req, 'admin.ai.test', { targetType: 'settings', metadata: { model: result.model } });
    sendData(res, { connected: true, ...result });
  } catch (error) {
    throw aiRouteError(error, 'ai_test_failed');
  }
}));

router.post('/telegram/test', asyncRoute(async (req, res) => {
  const input = z.object({ token: z.string().max(300).optional(), chatId: z.string().max(80).optional() }).parse(req.body || {});
  const savedToken = decryptSecret(await getSetting('telegram_token_enc', ''));
  const token = input.token || savedToken;
  if (!token) throw new ApiError(400, '尚未配置 Bot Token', 'telegram_token_required');
  const call = (method, payload) => telegramApi(token, method, payload, 15_000);
  let bot;
  try { bot = await call('getMe'); }
  catch (error) {
    throw new ApiError(400, error.code === 'token_invalid' ? 'Bot Token 无效' : '无法连接 Telegram，请检查服务器到 api.telegram.org 的网络', 'telegram_test_failed');
  }
  const saved = token === savedToken;
  if (saved && bot.username) await setSetting('telegram_bot_username', bot.username);
  const [webhook, menuSynced, testMessageSent] = await Promise.all([
    call('getWebhookInfo').catch(() => null),
    call('setMyCommands', { commands: TELEGRAM_COMMANDS }).catch(() => false),
    input.chatId
      ? call('sendMessage', { chat_id: input.chatId, text: 'Temp Mail 通知测试成功。', disable_web_page_preview: true }).then(() => true, () => false)
      : null
  ]);
  const enabled = saved && await getSetting('telegram_enabled', false);
  const receiver = req.app.locals.telegram?.commandPollingState(token) || 'waiting';
  const polling = webhook?.url ? 'webhook_active' : !saved ? 'unsaved' : !enabled ? 'disabled'
    : receiver === 'webhook_active' && webhook ? 'waiting' : receiver;
  sendData(res, { connected: true, bot, polling, menuSynced, testMessageSent, canTakeOver: enabled && Boolean(webhook?.url) });
}));

router.post('/telegram/take-over', asyncRoute(async (req, res) => {
  const token = decryptSecret(await getSetting('telegram_token_enc', ''));
  if (!token || !(await getSetting('telegram_enabled', false))) {
    throw new ApiError(400, '请先启用 Telegram 并保存 Bot Token', 'telegram_not_enabled');
  }
  try { await telegramApi(token, 'deleteWebhook', { drop_pending_updates: false }, 15_000); }
  catch { throw new ApiError(400, '无法解除 Webhook，请检查 Bot Token 和服务器网络后重试', 'telegram_webhook_remove_failed'); }
  await audit(req, 'admin.telegram.take_over', { targetType: 'settings' });
  sendData(res, { polling: 'waiting' });
}));

router.post('/webdav/test', asyncRoute(async (req, res) => {
  const input = z.object({
    allowHttp: z.boolean().optional(),
    url: z.string().max(500).optional(),
    username: z.string().max(200).optional(),
    password: z.string().max(500).optional()
  }).parse(req.body || {});
  const stored = await getSettings(['webdav_url', 'webdav_username', 'webdav_password_enc', 'webdav_allow_http']);
  const rawUrl = input.url || stored.webdav_url;
  if (!rawUrl) throw new ApiError(400, '尚未配置 WebDAV 地址', 'webdav_required');
  requireSameCredentialOrigin(stored.webdav_url, rawUrl, stored.webdav_password_enc, input.password, 'webdav');
  const username = input.username ?? stored.webdav_username ?? '';
  const password = input.password ?? decryptSecret(stored.webdav_password_enc);
  try {
    const result = await testWebdavConnection({
      url: rawUrl,
      username,
      password,
      allowHttp: stored.webdav_allow_http === true && input.allowHttp !== false
    });
    sendData(res, result);
  } catch (error) {
    throw new ApiError(502, error.message || 'WebDAV 连接失败', 'webdav_test_failed');
  }
}));
router.get('/backups', asyncRoute(async (req, res) => {
  const [status, local, remote] = await Promise.all([backupStatus(), listLocalBackups(), listRemoteBackups()]);
  sendData(res, { ...status, local, remote });
}));

router.post('/backups', asyncRoute(async (req, res) => {
  const input = z.object({ destination: z.enum(['local', 'webdav']).optional(), password: z.string().max(500).optional() }).parse(req.body || {});
  const destination = input.destination || await getSetting('backup_location', 'local');
  const encryptEnabled = Boolean(await getSetting('backup_encryption_enabled', false));
  const password = input.password || (encryptEnabled ? decryptSecret(await getSetting('backup_password_enc', '')) : '');
  if (encryptEnabled && !password) throw new ApiError(400, '已启用备份加密，但未设置备份密码', 'backup_password_required');
  const result = await createBackup({ createdBy: req.session.userId, destination, encryptionPassword: password });
  await audit(req, 'admin.backup.create', { targetType: 'backup', targetId: result.id, metadata: { destination, encrypted: result.encrypted } });
  sendData(res, result, 201);
}));

router.get('/backups/local/:filename', asyncRoute(async (req, res) => {
  const full = readLocalBackup(backupName.parse(req.params.filename));
  const stat = await fs.lstat(full).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (!stat?.isFile()) throw new ApiError(404, '备份文件不存在', 'not_found');
  await audit(req, 'admin.backup.download', { targetType: 'backup', metadata: { filename: req.params.filename } });
  res.download(full, req.params.filename, { headers: { 'Cache-Control': 'private, no-store' } });
}));

async function deleteSelectedBackups(req, destination, filenames) {
  const result = await deleteBackups(destination, filenames);
  if (!result) throw new ApiError(409, '备份、清理或恢复任务正在运行，请稍后重试', 'backup_busy');
  await audit(req, 'admin.backup.delete', { targetType: 'backup', metadata: { destination, ...result } });
  return result;
}

router.post('/backups/bulk-delete', asyncRoute(async (req, res) => {
  const { destination, filenames } = z.object({ destination: z.enum(['local', 'webdav']),
    filenames: z.array(backupName).min(1).max(100) }).strict().parse(req.body);
  sendData(res, await deleteSelectedBackups(req, destination, filenames));
}));

router.delete('/backups/local/:filename', asyncRoute(async (req, res) => {
  const result = await deleteSelectedBackups(req, 'local', [backupName.parse(req.params.filename)]);
  if (result.failed.length) throw new ApiError(500, '备份删除失败', 'backup_delete_failed');
  sendData(res, { deleted: true });
}));

router.post('/backups/local/:filename/restore', asyncRoute(async (req, res) => {
  const input = z.object({ password: z.string().max(500).optional() }).parse(req.body || {});
  const expectedGeneration = await req.restoreGate?.upgrade();
  const result = await restoreLocalBackup(req.params.filename, input.password || '', req.session.userId, { expectedGeneration });
  sendData(res, {
    restored: true,
    safetyBackup: result.safetyBackup,
    message: '恢复完成。旧会话、API Key 和 Telegram 绑定已撤销，请重新登录，并建议重启 tempmail-app。'
  });
}));

router.post('/backups/webdav/:filename/restore', asyncRoute(async (req, res) => {
  const input = z.object({ password: z.string().max(500).optional() }).parse(req.body || {});
  const expectedGeneration = await req.restoreGate?.upgrade();
  const result = await restoreRemoteBackup(req.params.filename, input.password || '', req.session.userId, { expectedGeneration });
  sendData(res, {
    restored: true,
    safetyBackup: result.safetyBackup,
    message: '恢复完成。旧会话、API Key 和 Telegram 绑定已撤销，请重新登录，并建议重启 tempmail-app。'
  });
}));
router.post('/backups/restore', receiveBackup, asyncRoute(async (req, res) => {
  if (!req.file?.path) throw new ApiError(400, '请选择备份文件', 'backup_required');
  try {
    const { password } = z.object({ password: z.string().max(500).default('') }).strict().parse(req.body || {});
    const expectedGeneration = await req.restoreGate?.upgrade();
    const result = await restoreBackupPath(req.file.path, { password, createdBy: req.session.userId, expectedGeneration });
    sendData(res, {
      restored: true, safetyBackup: result.safetyBackup,
      message: '恢复完成，请重新登录并建议重启 tempmail-app。'
    });
  } finally {
    await removeUploadedFile(req.file);
    backupUploadInProgress = false;
  }
}));

async function saveMigrationJob(req, report, status, error = null) {
  if (req.params.jobId) {
    await query('UPDATE migration_jobs SET status=$2,report=$3::jsonb,error=$4,completed_at=now() WHERE id=$1', [req.params.jobId, status, JSON.stringify(report), error]).catch(() => {});
    return req.params.jobId;
  }
  const { rows } = await query(
    'INSERT INTO migration_jobs(source,filename,status,report,created_by,completed_at) VALUES($1,$2,$3,$4::jsonb,$5,now()) RETURNING id',
    ['cloudflare_temp_email', report.fileName || 'unknown', status, JSON.stringify({ ...report, error }), req.session.userId]
  );
  return rows[0].id;
}

const cloudflareMigrationHandler = (dryRun) => asyncRoute(async (req, res) => {
  if (!req.file?.path) throw new ApiError(400, '请选择 Cloudflare Temp Email 导出文件', 'file_required');
  try {
    const report = await migrateCloudflareBackup(req.file.path, { fileName: req.file.originalname, dryRun });
    const id = await saveMigrationJob(req, report, dryRun ? 'analyzed' : 'completed');
    await audit(req, dryRun ? 'admin.migration.analyze' : 'admin.migration.import', { targetType: 'migration_job', targetId: id, metadata: { fileName: req.file.originalname, hasFailures: report.hasFailures } });
    sendData(res, { id, report });
  } catch (error) {
    if (error instanceof CloudflareSourceError) throw new ApiError(400, error.message, 'invalid_cloudflare_export');
    throw error;
  } finally {
    await removeUploadedFile(req.file);
  }
});

function boundMigration(req, res, next) {
  boundRequestBody(req, res, 5 * 60_000);
  next();
}
router.post('/migration/analyze', boundMigration, upload.single('file'), cloudflareMigrationHandler(true));
router.post('/migration/import', boundMigration, upload.single('file'), cloudflareMigrationHandler(false));

router.get('/migration/jobs', asyncRoute(async (req, res) => {
  const { rows } = await query('SELECT id,source,filename,status,report,created_at,completed_at FROM migration_jobs ORDER BY created_at DESC LIMIT 30');
  sendData(res, rows);
}));

export default router;
