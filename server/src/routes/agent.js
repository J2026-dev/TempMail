import express from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { asyncRoute, sendData, ApiError } from '../http.js';
import { getSetting } from '../settings.js';
import { agentAuth, requireScope } from '../middleware/agent-auth.js';
import { parseAddressList } from '../mail/mailer.js';
import { audit } from '../audit.js';
import { assertMailboxCanSend, agentScopeMailboxPermission, mailboxPermissionAllows } from '../mailbox-permissions.js';
import { sanitizeMailHtml, sanitizeOutboundHtml } from '../mail/html.js';
import { receivedDetailFields } from '../mail/original.js';
import { config } from '../config.js';
import { queryInteger } from '../query-pagination.js';

const router = express.Router();
const maxAttachmentBytes = Math.min(30, config.maxUploadMb) * 1024 * 1024;
export function decodeBase64Attachment(value) {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new ApiError(400, '附件 Base64 格式无效', 'invalid_attachment');
  }
  const data = Buffer.from(value, 'base64');
  if (!data.length || data.toString('base64') !== value) {
    throw new ApiError(400, '附件 Base64 格式无效', 'invalid_attachment');
  }
  return data;
}
const sendJson = express.json({ limit: Math.ceil(maxAttachmentBytes * 4 / 3) + 2 * 1024 * 1024, inflate: false });
let activeAgentSends = 0;
function limitAgentSends(req, res, next) {
  if (activeAgentSends >= 4) return next(new ApiError(429, 'Agent 发信请求过多，请稍后重试', 'upload_busy'));
  activeAgentSends++;
  let released = false;
  const release = () => { if (!released) { released = true; activeAgentSends--; } };
  res.once('finish', release);
  res.once('close', release);
  next();
}
router.use(agentAuth);

async function accessibleMailboxes(apiKey, scope = 'read', { address = '', first = false } = {}) {
  const requiredPermission = agentScopeMailboxPermission(scope);
  if (!requiredPermission) throw new ApiError(403, 'API Key 权限范围无效', 'scope_required');
  const memberPermissions = ['read', 'write', 'manage'].filter((permission) => mailboxPermissionAllows(permission, requiredPermission));
  if (apiKey.mailboxId) {
    const { rows } = await query(
      `SELECT m.id,m.address,m.label,m.expires_at,m.created_at,d.name AS domain
         FROM mailboxes m
         JOIN domains d ON d.id=m.domain_id
         LEFT JOIN mailbox_members mm ON mm.mailbox_id=m.id AND mm.user_id=$2
        WHERE m.id=$1 AND m.deleted_at IS NULL AND m.disabled=false AND (m.expires_at IS NULL OR m.expires_at>now()) AND d.status='active'
          AND (m.owner_user_id=$2 OR mm.permission=ANY($3::text[]))
          ${address ? 'AND lower(m.address)=$4' : ''}
        LIMIT 1`,
      [apiKey.mailboxId, apiKey.userId, memberPermissions, ...(address ? [address] : [])]
    );
    return rows;
  }
  const { rows } = await query(
    `SELECT m.id,m.address,m.label,m.expires_at,m.created_at,d.name AS domain
       FROM mailboxes m
       JOIN domains d ON d.id=m.domain_id
       LEFT JOIN mailbox_members mm ON mm.mailbox_id=m.id AND mm.user_id=$1
      WHERE m.deleted_at IS NULL AND m.disabled=false AND (m.expires_at IS NULL OR m.expires_at>now()) AND d.status='active'
        AND (m.owner_user_id=$1 OR mm.permission=ANY($2::text[]))
        ${address ? 'AND lower(m.address)=$3' : ''}
      ORDER BY m.created_at DESC,m.id DESC ${first ? 'LIMIT 1' : ''}`,
    [apiKey.userId, memberPermissions, ...(address ? [address] : [])]
  );
  return rows;
}

async function pickMailbox(req, scope = 'read') {
  const requested = z.string().trim().max(320).parse(req.query.address ?? req.body?.address ?? '').toLowerCase();
  const mailboxes = await accessibleMailboxes(req.apiKey, scope, { address: requested, first: true });
  if (requested) {
    const found = mailboxes[0];
    if (!found) throw new ApiError(403, 'API Key 无权访问该邮箱', 'mailbox_forbidden');
    return found;
  }
  if (req.apiKey.mailboxId) {
    if (!mailboxes[0]) throw new ApiError(403, '绑定邮箱不可用', 'mailbox_unavailable');
    return mailboxes[0];
  }
  if (!mailboxes[0]) throw new ApiError(404, '当前账户没有可用邮箱', 'mailbox_not_found');
  return mailboxes[0];
}

router.get('/me', asyncRoute(async (req, res) => {
  sendData(res, {
    user: { id: req.apiKey.userId, email: req.apiKey.userEmail, role: req.apiKey.role },
    scopes: req.apiKey.scopes,
    mailboxId: req.apiKey.mailboxId
  });
}));

router.get('/mailboxes', requireScope('read'), asyncRoute(async (req, res) => {
  sendData(res, await accessibleMailboxes(req.apiKey));
}));

router.get('/inbox', requireScope('read'), asyncRoute(async (req, res) => {
  const input = z.object({
    folder: z.enum(['inbox', 'spam', 'trash', 'starred', 'all']).default('inbox'),
    unread: z.enum(['true', 'false']).optional(),
    search: z.string().max(200).default(''),
    limit: queryInteger(100).default(20)
  }).parse(req.query || {});
  const mailbox = await pickMailbox(req);
  const where = ['mailbox_id=$1'];
  const params = [mailbox.id];
  if (input.folder === 'starred') where.push('is_starred=true');
  else if (input.folder !== 'all') { params.push(input.folder); where.push(`folder=$${params.length}`); }
  if (input.unread === 'true') where.push('is_unread=true');
  else if (input.unread === 'false') where.push('is_unread=false');
  if (input.search) { params.push(`%${input.search}%`); where.push(`(subject ILIKE $${params.length} OR from_address ILIKE $${params.length} OR preview ILIKE $${params.length})`); }
  params.push(input.limit);
  const { rows } = await query(
    `SELECT id,message_id,from_address,from_name,to_addresses,subject,preview,verification_code,magic_link,is_unread,is_starred,folder,size_bytes,received_at
       FROM messages WHERE ${where.join(' AND ')} ORDER BY received_at DESC,id DESC LIMIT $${params.length}`,
    params
  );
  sendData(res, { mailbox, items: rows, count: rows.length });
}));

router.get('/latest', requireScope('read'), asyncRoute(async (req, res) => {
  const mailbox = await pickMailbox(req);
  const { rows } = await query(
    `SELECT id,message_id,from_address,from_name,to_addresses,subject,preview,verification_code,magic_link,is_unread,is_starred,folder,received_at
       FROM messages WHERE mailbox_id=$1 AND folder IN ('inbox','spam') ORDER BY received_at DESC,id DESC LIMIT 1`,
    [mailbox.id]
  );
  sendData(res, { mailbox, message: rows[0] || null });
}));

router.get('/code', requireScope('read'), asyncRoute(async (req, res) => {
  const mailbox = await pickMailbox(req);
  const { rows } = await query(
    `SELECT id,subject,from_address,verification_code,magic_link,received_at
       FROM messages WHERE mailbox_id=$1 AND folder IN ('inbox','spam') AND (verification_code IS NOT NULL OR magic_link IS NOT NULL)
       ORDER BY received_at DESC,id DESC LIMIT 1`,
    [mailbox.id]
  );
  sendData(res, { mailbox: mailbox.address, code: rows[0]?.verification_code || null, magicLink: rows[0]?.magic_link || null, message: rows[0] || null });
}));

router.get('/messages/:id', requireScope('read'), asyncRoute(async (req, res) => {
  const mailbox = await pickMailbox(req);
  const id = z.string().uuid().parse(req.params.id);
  const { rows } = await query(
    `SELECT ${receivedDetailFields}, (SELECT json_agg(json_build_object('id',a.id,'filename',a.filename,'content_type',a.content_type,'size_bytes',a.size_bytes)) FROM attachments a WHERE a.message_id=m.id) AS attachments
       FROM messages m WHERE m.id=$1 AND m.mailbox_id=$2`,
    [id, mailbox.id]
  );
  if (!rows[0]) throw new ApiError(404, '邮件不存在', 'not_found');
  const message = rows[0];
  sendData(res, { mailbox: mailbox.address, message: { ...message, html_body: sanitizeMailHtml(message.html_body) } });
}));

router.get('/messages/:id/attachments/:attachmentId', requireScope('read'), asyncRoute(async (req, res) => {
  const mailbox = await pickMailbox(req);
  const input = z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() }).parse(req.params);
  const { rows } = await query(
    'SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id WHERE a.id=$1 AND m.id=$2 AND m.mailbox_id=$3',
    [input.attachmentId, input.id, mailbox.id]
  );
  if (!rows[0]) throw new ApiError(404, '附件不存在', 'not_found');
  const filename = String(rows[0].filename || 'attachment.bin').replace(/[\r\n"\\/]/g, '_');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(rows[0].data);
}));

router.post('/send', requireScope('send'), limitAgentSends, sendJson, asyncRoute(async (req, res) => {
  const mailbox = await pickMailbox(req, 'send');
  if (!(await getSetting('outbound_enabled', true))) throw new ApiError(403, '发信功能已关闭', 'outbound_disabled');
  await assertMailboxCanSend(mailbox.id);
  const input = z.object({
    from: z.string().max(320).optional(),
    to: z.union([z.string(), z.array(z.string())]),
    cc: z.union([z.string(), z.array(z.string())]).optional(),
    bcc: z.union([z.string(), z.array(z.string())]).optional(),
    subject: z.string().max(500).default(''),
    text: z.string().max(200000).default(''),
    html: z.string().max(500000).optional(),
    attachments: z.array(z.object({ filename: z.string().min(1).max(255), contentType: z.string().max(200).optional(), contentBase64: z.string().min(1) })).max(10).optional()
  }).parse(req.body || {});
  const to = parseAddressList(input.to);
  const cc = parseAddressList(input.cc || []);
  const bcc = parseAddressList(input.bcc || []);
  if (!to.length) throw new ApiError(400, '至少需要一个有效收件人', 'invalid_recipient');
  if (to.length + cc.length + bcc.length > 20) throw new ApiError(400, '单封邮件收件人过多', 'too_many_recipients');
  if (!input.subject && !input.text && !input.html) throw new ApiError(400, '邮件内容不能为空', 'empty_message');
  const fromAddress = String(input.from || mailbox.address).toLowerCase();
  if (fromAddress !== mailbox.address.toLowerCase()) {
    const alias = await query('SELECT 1 FROM aliases WHERE lower(address)=$1 AND mailbox_id=$2 AND enabled=true', [fromAddress, mailbox.id]);
    if (!alias.rows[0]) throw new ApiError(403, '发件地址不属于当前邮箱', 'invalid_sender');
  }
  const files = [];
  let total = 0;
  for (const item of input.attachments || []) {
    const data = decodeBase64Attachment(item.contentBase64);
    if (!data.length || data.length > 15 * 1024 * 1024) throw new ApiError(413, '单个附件大小无效', 'invalid_attachment');
    total += data.length;
    if (total > maxAttachmentBytes) throw new ApiError(413, `附件总大小超过 ${maxAttachmentBytes / 1024 / 1024}MB`, 'attachments_too_large');
    files.push({ filename: item.filename.replace(/[\r\n"\\/]/g, '_'), contentType: item.contentType || 'application/octet-stream', data });
  }
  const messageId = `<${crypto.randomUUID()}@${mailbox.domain}>`;
  const html = sanitizeOutboundHtml(input.html);
  const dailyLimit = Number(await getSetting('outbound_daily_limit', 100));
  const result = await transaction(async (client) => {
    const usage = await client.query(
      `INSERT INTO outbound_usage(mailbox_id,day,sent_count) VALUES($1,CURRENT_DATE,1)
       ON CONFLICT(mailbox_id,day) DO UPDATE SET sent_count=outbound_usage.sent_count+1
       WHERE outbound_usage.sent_count < $2 RETURNING sent_count`,
      [mailbox.id, dailyLimit]
    );
    if (!usage.rows[0]) throw new ApiError(429, '今日发信额度已用完', 'outbound_quota');
    const inserted = await client.query(
      `INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,cc_addresses,bcc_addresses,subject,text_body,html_body,status,message_id)
       VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8,'queued',$9) RETURNING id`,
      [mailbox.id, fromAddress, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), input.subject, input.text, html, messageId]
    );
    for (const file of files) {
      await client.query('INSERT INTO attachments(sent_message_id,filename,content_type,size_bytes,data) VALUES($1,$2,$3,$4,$5)', [inserted.rows[0].id, file.filename, file.contentType, file.data.length, file.data]);
    }
    await client.query("INSERT INTO outbound_queue(sent_message_id,status,next_attempt_at) VALUES($1,'queued',now())", [inserted.rows[0].id]);
    return inserted.rows[0];
  });
  await audit(req, 'agent.mail.send', { targetType: 'sent_message', targetId: result.id, metadata: { mailbox: mailbox.address, recipients: to.length + cc.length + bcc.length } });
  sendData(res, { id: result.id, status: 'queued', messageId }, 202);
}));

export default router;
