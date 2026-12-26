import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import { asyncRoute, sendData, ApiError, boundRequestBody, rateLimit } from '../http.js';
import { canAccessMailbox } from '../auth.js';
import { getSetting } from '../settings.js';
import { parseAddressList } from '../mail/mailer.js';
import { audit } from '../audit.js';
import { config } from '../config.js';
import { assertMailboxCanSend, resolveAuthorizedSender } from '../mailbox-permissions.js';
import { renderMailHtml, sanitizeOutboundHtml, sendInlineImage } from '../mail/html.js';
import { remoteImagePath } from '../mail/remote-images.js';
import { extractStoredVerificationCode, previewOriginal, recoverMailHtml } from '../mail/parser.js';
import { receivedDetailFields } from '../mail/original.js';
import { emlFilename, loadEml, sendMailDownload, withMailExport } from '../mail/export.js';
import { composeForward, legacyForwardNote, legacyReplyNote, snapshotForward, snapshotReply } from '../mail/forward.js';
import { normalizeWhitelistSender } from '../mail/inbound-security.js';
import { pageNumber, queryInteger, pageTotal } from '../query-pagination.js';

const router = express.Router();
for (const parameter of ['mailboxId', 'messageId', 'attachmentId']) {
  router.param(parameter, (req, res, next, value) => {
    const result = z.uuid().safeParse(value);
    next(result.success ? undefined : new ApiError(400, '编号格式无效', 'invalid_id'));
  });
}
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = config.maxUploadMb * 1024 * 1024;
export const MAX_UPLOAD_REQUEST_BYTES = MAX_ATTACHMENT_BYTES + 2 * 1024 * 1024;
const MAX_UPLOAD_FIELDS = 30;
const MAX_UPLOAD_PARTS = MAX_ATTACHMENTS + MAX_UPLOAD_FIELDS + 2;
const requestedConcurrentUploads = Math.max(1, Math.min(Number(process.env.MAX_CONCURRENT_UPLOADS) || 4, 32));
// Bound aggregate in-memory multipart payloads to roughly 120 MiB, including
// configurations which lower the per-message limit.
const MAX_CONCURRENT_UPLOADS = Math.min(requestedConcurrentUploads, Math.max(1, Math.floor(120 / config.maxUploadMb)));
let activeUploads = 0;
export function limitUploadStream(req, parser, maxBytes = MAX_UPLOAD_REQUEST_BYTES) {
  let bytes = 0;
  const limiter = new Transform({ transform(chunk, encoding, callback) {
    bytes += chunk.length;
    callback(bytes > maxBytes ? new ApiError(413, '上传请求超过总大小限制', 'request_too_large') : null, chunk);
  } });
  limiter.once('error', (error) => parser.destroy(error));
  parser.once('close', () => { req.unpipe(limiter); limiter.destroy(); });
  req.pipe(limiter).pipe(parser);
}
const upload = multer({
  storage: multer.memoryStorage(),
  streamHandler: limitUploadStream,
  limits: {
    fileSize: MAX_ATTACHMENT_BYTES,
    files: MAX_ATTACHMENTS,
    fields: MAX_UPLOAD_FIELDS,
    fieldSize: 1024 * 1024,
    parts: MAX_UPLOAD_PARTS
  }
});

async function mailboxForRequest(req, permission = 'read') {
  if (req.mailbox?.id === req.params.mailboxId) return req.mailbox;
  if (!(await canAccessMailbox(req.session, req.params.mailboxId, permission))) throw new ApiError(403, '无权访问该邮箱', 'forbidden');
  const { rows } = await query('SELECT m.*,d.name AS domain FROM mailboxes m JOIN domains d ON d.id=m.domain_id WHERE m.id=$1 AND m.deleted_at IS NULL', [req.params.mailboxId]);
  if (!rows[0]) throw new ApiError(404, '邮箱不存在', 'not_found');
  return rows[0];
}

export function assertUploadRequestSize(contentLength) {
  if (contentLength === undefined || contentLength === null || contentLength === '') return;
  const raw = String(contentLength).trim();
  if (!/^\d+$/.test(raw)) throw new ApiError(400, '请求体大小无效', 'invalid_content_length');
  const size = Number(raw);
  if (!Number.isSafeInteger(size)) throw new ApiError(400, '请求体大小无效', 'invalid_content_length');
  if (size > MAX_UPLOAD_REQUEST_BYTES) {
    throw new ApiError(413, `请求体超过 ${config.maxUploadMb + 2}MB 上限`, 'request_too_large');
  }
}

export function activeUploadCount() {
  return activeUploads;
}

function acquireUploadSlot() {
  if (activeUploads >= MAX_CONCURRENT_UPLOADS) {
    throw new ApiError(429, '附件上传任务过多，请稍后再试', 'upload_busy');
  }
  activeUploads += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeUploads = Math.max(0, activeUploads - 1);
  };
}

const requireAttachmentUpload = ({ sending = false } = {}) => asyncRoute(async (req, res, next) => {
  assertUploadRequestSize(req.get('content-length'));
  const mailbox = await mailboxForRequest(req, 'write');
  req.mailbox = mailbox;
  if (sending) {
    if (!(await getSetting('outbound_enabled', true))) throw new ApiError(403, '发信功能已关闭', 'outbound_disabled');
    await assertMailboxCanSend(mailbox.id);
  }
  const release = acquireUploadSlot();
  boundRequestBody(req, res);
  res.once('finish', release);
  res.once('close', release);
  next();
});
router.get('/:mailboxId/messages', asyncRoute(async (req, res) => {
  const input = z.object({ folder: z.enum(['inbox', 'spam', 'trash', 'starred', 'all']).default('inbox'), search: z.string().max(200).default(''), unread: z.enum(['true', 'false']).optional(), page: pageNumber, limit: queryInteger(100).default(40) }).parse(req.query || {});
  const mailbox = await mailboxForRequest(req);
  const where = ['m.mailbox_id=$1'];
  const params = [mailbox.id];
  if (input.folder === 'starred') where.push('m.is_starred=true');
  else if (input.folder !== 'all') { params.push(input.folder); where.push(`m.folder=$${params.length}`); }
  if (input.unread === 'true') where.push('m.is_unread=true');
  else if (input.unread === 'false') where.push('m.is_unread=false');
  if (input.search) { params.push(`%${input.search}%`); where.push(`(m.subject ILIKE $${params.length} OR m.from_address ILIKE $${params.length} OR m.preview ILIKE $${params.length})`); }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT m.id,m.message_id,m.from_address,m.from_name,m.subject,m.preview,m.verification_code,m.is_unread,m.is_starred,m.folder,m.spam_score,m.security_tags,m.received_at,m.size_bytes,
      (SELECT count(*)::int FROM attachments a WHERE a.message_id=m.id) AS attachment_count,
      (SELECT count(*)::int FROM messages m WHERE ${where.join(' AND ')}) AS total
      FROM messages m WHERE ${where.join(' AND ')} ORDER BY m.received_at DESC, m.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const total = await pageTotal(rows, input.page, 'messages m', where, params);
  sendData(res, { items: rows, total, page: input.page, limit: input.limit, mailbox: { id: mailbox.id, address: mailbox.address } });
}));

for (const [collection, sent] of [['messages', false], ['sent', true]]) {
  router.get(`/:mailboxId/${collection}/:messageId/download`, asyncRoute(async (req, res) => {
    const mailbox = await mailboxForRequest(req);
    const id = z.uuid().parse(req.params.messageId);
    await withMailExport(async () => {
      const eml = await loadEml(id, { mailboxId: mailbox.id, sent });
      await sendMailDownload(res, emlFilename(id), [eml], eml.length);
    });
  }));
}

router.get('/:mailboxId/messages/:messageId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  const { rows } = await query(`SELECT ${receivedDetailFields}, m.headers, ${previewOriginal},
    (SELECT json_agg(json_build_object('id',a.id,'filename',a.filename,'content_type',a.content_type,'size_bytes',a.size_bytes,'content_id',a.content_id)) FROM attachments a WHERE a.message_id=m.id) AS attachments
    FROM messages m WHERE m.id=$1 AND m.mailbox_id=$2`, [req.params.messageId, mailbox.id]);
  if (!rows[0]) throw new ApiError(404, '邮件不存在', 'not_found');
  const tags = await query('SELECT mt.tag FROM message_tags mt JOIN messages m ON m.id=mt.message_id WHERE mt.message_id=$1 AND m.mailbox_id=$2', [req.params.messageId, mailbox.id]);
  const { preview_original: original, ...mail } = rows[0];
  const html = await recoverMailHtml(mail.html_body, original, mail.headers);
  const parsedCode = extractStoredVerificationCode(mail.subject, mail.text_body, html);
  if ((mail.verification_code || null) !== (parsedCode || null)) {
    mail.verification_code = parsedCode;
    await query('UPDATE messages SET verification_code=$1 WHERE id=$2', [parsedCode, mail.id]);
  }
  sendData(res, { ...mail, html_body: renderMailHtml(html, mail.attachments, (id) => `/api/${mailbox.id}/attachments/${id}?inline=1`, (url) => remoteImagePath(url, req.session?.id)), tags: tags.rows.map((x) => x.tag) });
}));

router.get('/:mailboxId/sender-whitelist', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  const { rows } = await query('SELECT sender,created_at FROM sender_whitelist WHERE mailbox_id=$1 ORDER BY created_at DESC LIMIT 500', [mailbox.id]);
  sendData(res, rows);
}));

router.post('/:mailboxId/sender-whitelist', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  const sender = normalizeWhitelistSender(z.string().max(320).parse(req.body?.sender));
  if (!sender) throw new ApiError(400, '请输入完整邮箱地址或 @example.com 域名', 'invalid_sender');
  await query('INSERT INTO sender_whitelist(mailbox_id,sender) VALUES($1,$2) ON CONFLICT DO NOTHING', [mailbox.id, sender]);
  await audit(req, 'mail.whitelist.add', { targetType: 'mailbox', targetId: mailbox.id, metadata: { sender } });
  sendData(res, { sender }, 201);
}));

router.delete('/:mailboxId/sender-whitelist', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  const sender = z.string().max(320).parse(req.body?.sender);
  await query('DELETE FROM sender_whitelist WHERE mailbox_id=$1 AND sender=$2', [mailbox.id, sender]);
  await audit(req, 'mail.whitelist.remove', { targetType: 'mailbox', targetId: mailbox.id, metadata: { sender } });
  sendData(res, { removed: true });
}));

router.post('/:mailboxId/messages/:messageId/not-spam', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  const { rememberSender } = z.object({ rememberSender: z.boolean().default(true) }).parse(req.body || {});
  await transaction(async client => {
    const { rows: [mail] } = await client.query('SELECT from_address,folder FROM messages WHERE id=$1 AND mailbox_id=$2 FOR UPDATE', [req.params.messageId, mailbox.id]);
    if (!mail) throw new ApiError(404, '邮件不存在', 'not_found');
    if (mail.folder !== 'spam') throw new ApiError(409, '该邮件已经不在垃圾箱', 'not_in_spam');
    await client.query("UPDATE messages SET folder='inbox' WHERE id=$1 AND mailbox_id=$2", [req.params.messageId, mailbox.id]);
    const sender = normalizeWhitelistSender(mail.from_address);
    if (rememberSender && sender) await client.query('INSERT INTO sender_whitelist(mailbox_id,sender) VALUES($1,$2) ON CONFLICT DO NOTHING', [mailbox.id, sender]);
  });
  await audit(req, 'mail.not_spam', { targetType: 'message', targetId: req.params.messageId, metadata: { rememberSender } });
  sendData(res, { folder: 'inbox' });
}));

router.patch('/:mailboxId/messages/:messageId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  const input = z.object({ isUnread: z.boolean().optional(), isStarred: z.boolean().optional(), folder: z.enum(['inbox', 'spam', 'trash']).optional(), tags: z.array(z.string().max(30)).max(20).optional() }).parse(req.body || {});
  await transaction(async (client) => {
    const owned = await client.query('SELECT id FROM messages WHERE id=$1 AND mailbox_id=$2 FOR UPDATE', [req.params.messageId, mailbox.id]);
    if (!owned.rows[0]) throw new ApiError(404, '邮件不存在', 'not_found');
    const fields = [];
    const values = [];
    let i = 1;
    if (input.isUnread !== undefined) { fields.push(`is_unread=$${i++}`); values.push(input.isUnread); }
    if (input.isStarred !== undefined) { fields.push(`is_starred=$${i++}`); values.push(input.isStarred); }
    if (input.folder !== undefined) { fields.push(`folder=$${i++}`); values.push(input.folder); }
    if (fields.length) {
      values.push(req.params.messageId, mailbox.id);
      await client.query(`UPDATE messages SET ${fields.join(',')} WHERE id=$${i++} AND mailbox_id=$${i}`, values);
    }
    if (input.tags) {
      await client.query('DELETE FROM message_tags WHERE message_id=$1', [req.params.messageId]);
      for (const tag of [...new Set(input.tags.map((x) => x.trim()).filter(Boolean))]) {
        await client.query('INSERT INTO message_tags(message_id,tag) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.params.messageId, tag]);
      }
    }
  });
  sendData(res, { updated: true });
}));
router.delete('/:mailboxId/messages/:messageId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  if (req.query.permanent === 'true') await query('DELETE FROM messages WHERE id=$1 AND mailbox_id=$2', [req.params.messageId, mailbox.id]);
  else await query("UPDATE messages SET folder='trash' WHERE id=$1 AND mailbox_id=$2", [req.params.messageId, mailbox.id]);
  sendData(res, { deleted: true });
}));

router.post('/:mailboxId/messages/bulk', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  const input = z.object({ ids: z.array(z.string().uuid()).min(1).max(200), action: z.enum(['read', 'unread', 'trash', 'delete', 'spam']) }).parse(req.body || {});
  if (input.action === 'delete') await query('DELETE FROM messages WHERE mailbox_id=$1 AND id=ANY($2::uuid[])', [mailbox.id, input.ids]);
  else if (input.action === 'trash') await query("UPDATE messages SET folder='trash' WHERE mailbox_id=$1 AND id=ANY($2::uuid[])", [mailbox.id, input.ids]);
  else if (input.action === 'spam') await query("UPDATE messages SET folder='spam' WHERE mailbox_id=$1 AND id=ANY($2::uuid[])", [mailbox.id, input.ids]);
  else await query('UPDATE messages SET is_unread=$3 WHERE mailbox_id=$1 AND id=ANY($2::uuid[])', [mailbox.id, input.ids, input.action === 'unread']);
  sendData(res, { updated: input.ids.length });
}));

router.get('/:mailboxId/attachments/:attachmentId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  const { rows } = await query('SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id WHERE a.id=$1 AND m.mailbox_id=$2', [req.params.attachmentId, mailbox.id]);
  if (!rows[0]) throw new ApiError(404, '附件不存在', 'not_found');
  const item = rows[0];
  if (req.query.inline === '1') return sendInlineImage(res, item);
  const filename = String(item.filename || 'attachment.bin').replace(/[\r\n"\\/]/g, '_');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(item.data);
}));

router.get('/:mailboxId/sent-attachments/:attachmentId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  const { rows } = await query(
    'SELECT a.* FROM attachments a JOIN sent_messages sm ON sm.id=a.sent_message_id WHERE a.id=$1 AND sm.mailbox_id=$2',
    [req.params.attachmentId, mailbox.id]
  );
  if (!rows[0]) throw new ApiError(404, '附件不存在', 'not_found');
  const item = rows[0];
  if (req.query.inline === '1') return sendInlineImage(res, item);
  const filename = String(item.filename || 'attachment.bin').replace(/[\r\n"\\/]/g, '_');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(item.data);
}));
router.get('/:mailboxId/sent', asyncRoute(async (req, res) => {
  const paginated = ['folder', 'search', 'page', 'limit'].some((key) => req.query[key] !== undefined);
  const input = z.object({ folder: z.enum(['sent', 'draft', 'all']).default('all'), search: z.string().max(200).default(''),
    page: pageNumber, limit: queryInteger(100).default(100) }).parse(req.query);
  const mailbox = await mailboxForRequest(req);
  const where = ['sm.mailbox_id=$1'];
  const params = [mailbox.id];
  if (input.folder === 'draft') where.push("sm.status='draft'");
  if (input.folder === 'sent') where.push("sm.status<>'draft'");
  if (input.search) {
    params.push(`%${input.search}%`);
    const i = params.length;
    where.push(`(sm.subject ILIKE $${i} OR sm.from_address ILIKE $${i} OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(sm.to_addresses) AS recipient(value)
      WHERE coalesce(recipient.value->>'address', recipient.value #>> '{}') ILIKE $${i}
        OR recipient.value->>'name' ILIKE $${i}))`);
  }
  params.push(input.limit, (input.page - 1) * input.limit);
  const { rows } = await query(
    `SELECT sm.id,sm.from_address,sm.to_addresses,sm.subject,sm.status,sm.error,sm.created_at,sm.sent_at,
       (SELECT count(*)::int FROM attachments a WHERE a.sent_message_id=sm.id) AS attachment_count
       ${paginated ? `, (SELECT count(*)::int FROM sent_messages sm WHERE ${where.join(' AND ')}) AS total` : ''}
       FROM sent_messages sm WHERE ${where.join(' AND ')}
       ORDER BY sm.created_at DESC, sm.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  if (!paginated) return sendData(res, rows);
  const total = await pageTotal(rows, input.page, 'sent_messages sm', where, params);
  sendData(res, { items: rows, total, page: input.page, limit: input.limit });
}));

const draftRate = rateLimit({ action: 'mail.draft', limit: 60, key: req => req.params.mailboxId.toLowerCase() });

// Serialize quota checks across concurrent creates and edits, including copied attachments.
async function lockDraftQuota(client, mailboxId) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['draft:' + mailboxId]);
}
export async function checkDraftQuota(client, mailboxId) {
  const { rows: [usage] } = await client.query(
    `SELECT count(*) AS drafts, COALESCE(sum(pg_column_size(sm)::bigint +
        COALESCE((SELECT sum(a.size_bytes) FROM attachments a WHERE a.sent_message_id=sm.id),0)),0) AS bytes
       FROM sent_messages sm WHERE sm.mailbox_id=$1 AND sm.status='draft'`, [mailboxId]);
  if (Number(usage.drafts) > 200 || Number(usage.bytes) > 128 * 1024 * 1024) {
    throw new ApiError(429, '草稿超过 200 封或 128 MiB，请清理后重试', 'draft_quota');
  }
}

export async function checkReplyTarget(client, mailboxId, value) {
  if (value == null || value === '') return null;
  const id = z.uuid().parse(value);
  const { rows } = await client.query('SELECT id FROM messages WHERE id=$1 AND mailbox_id=$2 FOR SHARE', [id, mailboxId]);
  if (!rows.length) throw new ApiError(404, '原邮件不存在', 'not_found');
  return id;
}

async function createOutbound(req, res, { draft = false, replyTo = null, quote = null } = {}) {
  const mailbox = await mailboxForRequest(req);
  if (!(await canAccessMailbox(req.session, mailbox.id, 'write'))) throw new ApiError(403, '该邮箱仅可查看', 'read_only');
  if (!draft && !(await getSetting('outbound_enabled', true))) throw new ApiError(403, '发信功能已关闭', 'outbound_disabled');
  if (!draft) await assertMailboxCanSend(mailbox.id);
  const body = req.body || {};
  const to = parseAddressList(body.to);
  const cc = parseAddressList(body.cc);
  const bcc = parseAddressList(body.bcc);
  if (!draft && !to.length) throw new ApiError(400, '至少需要一个有效收件人', 'invalid_recipient');
  if (to.length + cc.length + bcc.length > 20) throw new ApiError(400, '单封邮件收件人过多', 'too_many_recipients');
  const fromAddress = await resolveAuthorizedSender(mailbox, body.from);
  const subject = String(body.subject || '').slice(0, 500);
  const note = String(quote ? (quote.snapshot.mode === 'reply'
    ? body.replyNote ?? legacyReplyNote(body.text)
    : body.forwardNote ?? legacyForwardNote(body.text)) : (body.text || '')).slice(0, 200000);
  const content = quote ? composeForward(quote.snapshot, note) : { text: note, html: sanitizeOutboundHtml(body.html) };
  const { html } = content;
  const text = draft && quote ? note : content.text;
  if (!draft && !subject && !text && !html) throw new ApiError(400, '邮件内容不能为空', 'empty_message');
  const files = req.files || [];
  const originals = quote?.attachments || [];
  if (files.length + originals.length > MAX_ATTACHMENTS) throw new ApiError(400, `附件最多 ${MAX_ATTACHMENTS} 个（含原邮件附件）`, 'too_many_attachments');
  let totalAttachments = originals.reduce((sum, file) => sum + Number(file.size_bytes), 0);
  if (totalAttachments > MAX_ATTACHMENT_BYTES) throw new ApiError(413, `原邮件附件总大小超过 ${config.maxUploadMb}MB`, 'attachments_too_large');
  for (const file of files) {
    totalAttachments += file.size;
    if (totalAttachments > MAX_ATTACHMENT_BYTES) throw new ApiError(413, `附件总大小超过 ${config.maxUploadMb}MB`, 'attachments_too_large');
  }
  const messageId = `<${crypto.randomUUID()}@${mailbox.domain}>`;
  const dailyLimit = draft ? null : Number(await getSetting('outbound_daily_limit', 100));
  // The existing snapshot column also holds reply quotes; mode distinguishes them.
  const result = await transaction(async (client) => {
    if (draft) await lockDraftQuota(client, mailbox.id);
    if (quote) await checkReplyTarget(client, mailbox.id, quote.id);
    const replyId = replyTo || await checkReplyTarget(client, mailbox.id, body.replyToMessageId);
    if (!draft) {
      const usage = await client.query(
        `INSERT INTO outbound_usage(mailbox_id,day,sent_count) VALUES($1,CURRENT_DATE,1)
         ON CONFLICT(mailbox_id,day) DO UPDATE SET sent_count=outbound_usage.sent_count+1
         WHERE outbound_usage.sent_count < $2 RETURNING sent_count`,
        [mailbox.id, dailyLimit]
      );
      if (!usage.rows[0]) throw new ApiError(429, '今日发信额度已用完', 'outbound_quota');
    }
    const { rows } = await client.query(
      `INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,cc_addresses,bcc_addresses,subject,text_body,html_body,status,message_id,reply_to_message_id,forward_draft)
       VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,$12) RETURNING id,status`,
      [mailbox.id, fromAddress, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject, text, html, draft ? 'draft' : 'queued', messageId, replyId, draft ? quote?.snapshot ?? null : null]
    );
    if (originals.length) {
      const copy = await client.query(`INSERT INTO attachments(sent_message_id,filename,content_type,content_id,size_bytes,data)
        SELECT $1,filename,content_type,content_id,size_bytes,data FROM attachments WHERE message_id=$2 AND id=ANY($3::uuid[])`,
      [rows[0].id, quote.id, originals.map((item) => item.id)]);
      if (copy.rowCount !== originals.length) throw new ApiError(409, '原邮件附件已变化，请重新打开后重试', 'forward_attachment_changed');
    }
    for (const file of files) {
      await client.query('INSERT INTO attachments(sent_message_id,filename,content_type,size_bytes,data) VALUES($1,$2,$3,$4,$5)', [rows[0].id, String(file.originalname || 'attachment.bin').replace(/[\r\n"\\/]/g, '_').slice(0,255), file.mimetype || 'application/octet-stream', file.size, file.buffer]);
    }
    if (draft) await checkDraftQuota(client, mailbox.id);
    else await client.query("INSERT INTO outbound_queue(sent_message_id,status,next_attempt_at) VALUES($1,'queued',now())", [rows[0].id]);
    return rows[0];
  });
  await audit(req, draft ? 'mail.draft' : 'mail.send', { targetType: 'sent_message', targetId: result.id, metadata: { from: fromAddress, recipients: to.length + cc.length + bcc.length } });
  sendData(res, { id: result.id, status: result.status, messageId }, 201);
}

router.post('/:mailboxId/send', requireAttachmentUpload({ sending: true }), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute((req, res) => createOutbound(req, res)));
router.post('/:mailboxId/drafts', draftRate, requireAttachmentUpload(), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute((req, res) => createOutbound(req, res, { draft: true })));

router.post('/:mailboxId/reply/:messageId', requireAttachmentUpload({ sending: true }), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute((req, res) => quoteOutbound(req, res, false, 'reply')));

async function quoteOutbound(req, res, draft, mode = 'forward') {
  const mailbox = await mailboxForRequest(req, 'write');
  const { rows: [original] } = await query(`SELECT m.id,m.from_address,m.subject,m.text_body,m.html_body,m.headers,${previewOriginal},
    (SELECT json_agg(json_build_object('id',a.id,'size_bytes',a.size_bytes,'content_id',a.content_id)) FROM attachments a WHERE a.message_id=m.id) AS attachments
    FROM messages m WHERE m.id=$1 AND m.mailbox_id=$2`, [z.uuid().parse(req.params.messageId), mailbox.id]);
  if (!original) throw new ApiError(404, '原邮件不存在', 'not_found');
  req.body ??= {};
  const replying = mode === 'reply';
  if (replying) {
    req.body.to = original.from_address;
    req.body.subject = /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`;
  } else req.body.subject ||= `Fwd: ${original.subject}`;
  const html = await recoverMailHtml(original.html_body, original.preview_original, original.headers);
  const attachments = (original.attachments || []).filter(item => !replying || item.content_id);
  return createOutbound(req, res, { draft, replyTo: replying ? original.id : null,
    quote: { id: original.id, snapshot: replying ? snapshotReply(original, html) : snapshotForward(original, html), attachments } });
}

router.post('/:mailboxId/forward/:messageId', requireAttachmentUpload({ sending: true }), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute((req, res) => quoteOutbound(req, res, false)));

router.post('/:mailboxId/reply/:messageId/drafts', draftRate, requireAttachmentUpload(), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute((req, res) => quoteOutbound(req, res, true, 'reply')));

router.post('/:mailboxId/forward/:messageId/drafts', draftRate, requireAttachmentUpload(), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute((req, res) => quoteOutbound(req, res, true)));

router.get('/:mailboxId/sent/:sentId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  const { rows } = await query(`SELECT sm.*,q.status AS queue_status,q.attempts,q.last_error,
      (SELECT json_agg(json_build_object('id',a.id,'filename',a.filename,'content_type',a.content_type,'size_bytes',a.size_bytes,'content_id',a.content_id)) FROM attachments a WHERE a.sent_message_id=sm.id) AS attachments
      FROM sent_messages sm LEFT JOIN outbound_queue q ON q.sent_message_id=sm.id WHERE sm.id=$1 AND sm.mailbox_id=$2`, [req.params.sentId, mailbox.id]);
  if (!rows[0]) throw new ApiError(404, '发件记录不存在', 'not_found');
  const { forward_draft: forwardDraft, ...mail } = rows[0];
  const note = forwardDraft ? mail.text_body : undefined;
  const replying = forwardDraft?.mode === 'reply';
  sendData(res, { ...mail, is_forward_draft: Boolean(forwardDraft) && !replying, is_reply_draft: replying,
    forward_note: replying ? undefined : note, reply_note: replying ? note : undefined,
    text_body: forwardDraft ? composeForward(forwardDraft, note).text : mail.text_body,
    html_body: renderMailHtml(mail.html_body, mail.attachments, (id) => `/api/${mailbox.id}/sent-attachments/${id}?inline=1`, (url) => remoteImagePath(url, req.session?.id)) });
}));


async function loadDraft(mailboxId, sentId, client) {
  const { rows } = await client.query("SELECT * FROM sent_messages WHERE id=$1 AND mailbox_id=$2 AND status='draft' FOR UPDATE", [sentId, mailboxId]);
  if (!rows[0]) throw new ApiError(404, '草稿不存在', 'draft_not_found');
  return rows[0];
}

async function validateSender(mailbox, value) { return resolveAuthorizedSender(mailbox, value); }

function composeHtml(value) {
  return sanitizeOutboundHtml(value);
}

async function updateDraft(client, draft, body, files, fromAddress) {
  const fields = [];
  const values = [];
  let i = 1;
  if (body.to !== undefined) { fields.push(`to_addresses=$${i++}::jsonb`); values.push(JSON.stringify(parseAddressList(body.to))); }
  if (body.cc !== undefined) { fields.push(`cc_addresses=$${i++}::jsonb`); values.push(JSON.stringify(parseAddressList(body.cc))); }
  if (body.bcc !== undefined) { fields.push(`bcc_addresses=$${i++}::jsonb`); values.push(JSON.stringify(parseAddressList(body.bcc))); }
  if (fromAddress !== undefined) { fields.push(`from_address=$${i++}`); values.push(fromAddress); }
  if (body.subject !== undefined) { fields.push(`subject=$${i++}`); values.push(String(body.subject).slice(0, 500)); }
  if (body.text !== undefined) { fields.push(`text_body=$${i++}`); values.push(String(body.text).slice(0, 200000)); }
  if (draft.forward_draft && body.text !== undefined) {
    fields.push(`html_body=$${i++}`); values.push(composeForward(draft.forward_draft, String(body.text).slice(0, 200000)).html);
  } else if (!draft.forward_draft && body.html !== undefined) { fields.push(`html_body=$${i++}`); values.push(composeHtml(body.html)); }
  let removeIds = [];
  if (body.removeAttachmentIds) {
    try { removeIds = JSON.parse(body.removeAttachmentIds); } catch { removeIds = []; }
    if (!Array.isArray(removeIds) || removeIds.some((id) => !z.string().uuid().safeParse(id).success)) throw new ApiError(400, '待删除附件编号无效', 'invalid_attachment_id');
  }
  const existing = await client.query(
    `SELECT count(*)::int AS count, coalesce(sum(size_bytes),0)::bigint AS total
       FROM attachments WHERE sent_message_id=$1 AND NOT (id = ANY($2::uuid[]))`,
    [draft.id, removeIds]
  );
  if (existing.rows[0].count + files.length > MAX_ATTACHMENTS) throw new ApiError(400, `附件最多 ${MAX_ATTACHMENTS} 个`, 'too_many_attachments');
  if (Number(existing.rows[0].total) + files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(413, `附件总大小超过 ${config.maxUploadMb}MB`, 'attachments_too_large');
  }
  if (fields.length) {
    values.push(draft.id);
    await client.query(`UPDATE sent_messages SET ${fields.join(',')},updated_at=now() WHERE id=$${i}`, values);
  }
  if (removeIds.length) await client.query('DELETE FROM attachments WHERE sent_message_id=$1 AND id=ANY($2::uuid[])', [draft.id, removeIds]);
  for (const file of files) {
    await client.query('INSERT INTO attachments(sent_message_id,filename,content_type,size_bytes,data) VALUES($1,$2,$3,$4,$5)', [draft.id, String(file.originalname || 'attachment.bin').replace(/[\r\n"\\/]/g, '_').slice(0, 255), file.mimetype || 'application/octet-stream', file.size, file.buffer]);
  }
}

router.patch('/:mailboxId/drafts/:sentId', draftRate, requireAttachmentUpload(), upload.array('attachments', MAX_ATTACHMENTS), asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req, 'write');
  const body = req.body || {};
  const from = body.from === undefined ? undefined : await validateSender(mailbox, body.from);
  const draft = await transaction(async (client) => {
    await lockDraftQuota(client, mailbox.id);
    const current = await loadDraft(mailbox.id, req.params.sentId, client);
    if (from === undefined) await resolveAuthorizedSender(mailbox, current.from_address, client);
    await updateDraft(client, current, body, req.files || [], from);
    await checkDraftQuota(client, mailbox.id);
    return current;
  });
  await audit(req, 'mail.draft.update', { targetType: 'sent_message', targetId: draft.id });
  sendData(res, { updated: true });
}));

router.delete('/:mailboxId/drafts/:sentId', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  if (!(await canAccessMailbox(req.session, mailbox.id, 'write'))) throw new ApiError(403, '该邮箱仅可查看', 'read_only');
  const result = await query("DELETE FROM sent_messages WHERE id=$1 AND mailbox_id=$2 AND status='draft' RETURNING id", [req.params.sentId, mailbox.id]);
  if (!result.rows[0]) throw new ApiError(404, '草稿不存在', 'draft_not_found');
  await audit(req, 'mail.draft.delete', { targetType: 'sent_message', targetId: req.params.sentId });
  sendData(res, { deleted: true });
}));

router.post('/:mailboxId/drafts/:sentId/send', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  if (!(await canAccessMailbox(req.session, mailbox.id, 'write'))) throw new ApiError(403, '该邮箱仅可查看', 'read_only');
  if (!(await getSetting('outbound_enabled', true))) throw new ApiError(403, '发信功能已关闭', 'outbound_disabled');
  await assertMailboxCanSend(mailbox.id);
  const dailyLimit = Number(await getSetting('outbound_daily_limit', 100));
  const { draft, recipients, messageId } = await transaction(async (client) => {
    const draft = await loadDraft(mailbox.id, req.params.sentId, client);
    await resolveAuthorizedSender(mailbox, draft.from_address, client);
    const recipients = [...(draft.to_addresses || []), ...(draft.cc_addresses || []), ...(draft.bcc_addresses || [])];
    if (!(draft.to_addresses || []).length) throw new ApiError(400, '至少需要一个有效收件人', 'invalid_recipient');
    if (recipients.length > 20) throw new ApiError(400, '单封邮件收件人过多', 'too_many_recipients');
    if (!draft.subject && !draft.text_body && !draft.html_body && !draft.forward_draft) throw new ApiError(400, '邮件内容不能为空', 'empty_message');
    const messageId = draft.message_id || `<${crypto.randomUUID()}@${mailbox.domain}>`;
    const content = draft.forward_draft ? composeForward(draft.forward_draft, draft.text_body) : { text: draft.text_body, html: draft.html_body };
    await client.query("UPDATE sent_messages SET status='queued',message_id=$2,text_body=$3,html_body=$4,forward_draft=NULL,updated_at=now(),error=NULL WHERE id=$1", [draft.id, messageId, content.text, content.html]);
    const usage = await client.query(
      `INSERT INTO outbound_usage(mailbox_id,day,sent_count) VALUES($1,CURRENT_DATE,1)
       ON CONFLICT(mailbox_id,day) DO UPDATE SET sent_count=outbound_usage.sent_count+1
       WHERE outbound_usage.sent_count < $2 RETURNING sent_count`,
      [mailbox.id, dailyLimit]
    );
    if (!usage.rows[0]) throw new ApiError(429, '今日发信额度已用完', 'outbound_quota');
    await client.query("INSERT INTO outbound_queue(sent_message_id,status,next_attempt_at) VALUES($1,'queued',now()) ON CONFLICT(sent_message_id) DO UPDATE SET status='queued',next_attempt_at=now(),updated_at=now()", [draft.id]);
    return { draft, recipients, messageId };
  });
  await audit(req, 'mail.send_draft', { targetType: 'sent_message', targetId: draft.id, metadata: { recipients: recipients.length } });
  sendData(res, { id: draft.id, status: 'queued', messageId }, 202);
}));

router.post('/:mailboxId/sent/:sentId/resend', asyncRoute(async (req, res) => {
  const mailbox = await mailboxForRequest(req);
  if (!(await canAccessMailbox(req.session, mailbox.id, 'write'))) throw new ApiError(403, '该邮箱仅可查看', 'read_only');
  if (!(await getSetting('outbound_enabled', true))) throw new ApiError(403, '发信功能已关闭', 'outbound_disabled');
  await assertMailboxCanSend(mailbox.id);
  const source = (await query("SELECT * FROM sent_messages WHERE id=$1 AND mailbox_id=$2 AND status<>'draft'", [req.params.sentId, mailbox.id])).rows[0];
  if (!source) throw new ApiError(404, '发件记录不存在', 'not_found');
  await resolveAuthorizedSender(mailbox, source.from_address);
  const recipients = [...(source.to_addresses || []), ...(source.cc_addresses || []), ...(source.bcc_addresses || [])];
  if (!recipients.length) throw new ApiError(400, '原邮件没有有效收件人', 'invalid_recipient');
  const messageId = `<${crypto.randomUUID()}@${mailbox.domain}>`;
  const copy = await transaction(async (client) => {
    const dailyLimit = Number(await getSetting('outbound_daily_limit', 100));
    const usage = await client.query(
      `INSERT INTO outbound_usage(mailbox_id,day,sent_count) VALUES($1,CURRENT_DATE,1)
       ON CONFLICT(mailbox_id,day) DO UPDATE SET sent_count=outbound_usage.sent_count+1
       WHERE outbound_usage.sent_count < $2 RETURNING sent_count`,
      [mailbox.id, dailyLimit]
    );
    if (!usage.rows[0]) throw new ApiError(429, '今日发信额度已用完', 'outbound_quota');
    const inserted = await client.query(
      `INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,cc_addresses,bcc_addresses,subject,text_body,html_body,status,message_id,reply_to_message_id)
       VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8,'queued',$9,$10) RETURNING id`,
      [mailbox.id, source.from_address, JSON.stringify(source.to_addresses), JSON.stringify(source.cc_addresses), JSON.stringify(source.bcc_addresses), source.subject, source.text_body, source.html_body, messageId, source.reply_to_message_id]
    );
    await client.query('INSERT INTO attachments(sent_message_id,filename,content_type,content_id,size_bytes,data) SELECT $1,filename,content_type,content_id,size_bytes,data FROM attachments WHERE sent_message_id=$2', [inserted.rows[0].id, source.id]);
    await client.query("INSERT INTO outbound_queue(sent_message_id,status,next_attempt_at) VALUES($1,'queued',now())", [inserted.rows[0].id]);
    return inserted.rows[0];
  });
  await audit(req, 'mail.resend', { targetType: 'sent_message', targetId: copy.id, metadata: { sourceId: source.id } });
  sendData(res, { id: copy.id, status: 'queued', messageId }, 202);
}));
export default router;
