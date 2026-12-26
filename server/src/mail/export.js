import nodemailer from 'nodemailer';
import { crc32 } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ApiError } from '../http.js';
import { query } from '../db.js';
import { originalSize, originalData } from './original.js';
import { composeForward } from './forward.js';

export const MAX_MAIL_EXPORT_COUNT = 100;
export const MAX_MAIL_EXPORT_BYTES = 64 * 1024 * 1024;
let activeExports = 0;

export async function withMailExport(run) {
  if (activeExports >= 2) throw new ApiError(429, '邮件下载任务过多，请稍后重试', 'mail_export_busy');
  activeExports++;
  try { return await run(); } finally { activeExports--; }
}

export function assertExportSize(size, limit) {
  if (size > limit) throw new ApiError(413, '下载内容超过 64 MiB，请减少选中的邮件数量', 'mail_export_too_large');
}

function mailboxAddress(item) {
  if (typeof item === 'string') return item;
  if (typeof item?.address === 'string') return { name: String(item.name || ''), address: item.address };
  return null;
}

export async function buildEml(mail, attachments) {
  // This transport only builds MIME locally. It cannot read files or fetch URLs.
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows', disableFileAccess: true, disableUrlAccess: true });
  const recipients = (items) => Array.isArray(items) ? items.map(mailboxAddress).filter(Boolean) : [];
  const { message } = await transport.sendMail({
    from: mailboxAddress({ name: mail.from_name, address: mail.from_address }),
    to: recipients(mail.to_addresses), cc: recipients(mail.cc_addresses), bcc: recipients(mail.bcc_addresses),
    subject: mail.subject, messageId: mail.message_id || undefined, keepBcc: true,
    date: mail.received_at || mail.sent_at || mail.created_at,
    text: mail.text_body || '', html: mail.html_body || undefined,
    attachments: attachments.map((item) => ({ filename: item.filename, content: item.data,
      contentType: item.content_type, cid: item.content_id || undefined }))
  });
  return message;
}

export async function loadEml(id, { mailboxId = null, sent = false, limit = MAX_MAIL_EXPORT_BYTES } = {}) {
  const table = sent ? 'sent_messages' : 'messages';
  const find = mailboxId ? 'id=$1 AND mailbox_id=$2' : 'id=$1';
  const params = mailboxId ? [id, mailboxId] : [id];
  // Read size before fetching payloads. Never load an oversized raw message or attachment into Node.
  if (!sent) {
    const { rows: [mail] } = await query(`SELECT ${originalSize} AS raw_size,
        CASE WHEN ${originalSize} <= $${params.length + 1} THEN ${originalData} END AS original
      FROM messages m WHERE ${find}`, [...params, limit]);
    if (!mail) throw new ApiError(404, '邮件不存在，请刷新列表后重试', 'not_found');
    assertExportSize(mail.raw_size, limit);
    if (mail.original?.length) return mail.original;
  }

  const sizeExpr = `octet_length(text_body) + coalesce(octet_length(html_body),0)
    ${sent ? "+ coalesce(octet_length(forward_draft->>'quoteText'),0)" : ''}
    + octet_length(to_addresses::text) + octet_length(cc_addresses::text) + octet_length(subject)
    + octet_length(from_address) + ${sent ? 'octet_length(bcc_addresses::text)' : 'octet_length(from_name)'}`;
  const sendFields = sent ? "bcc_addresses,sent_at,forward_draft->>'quoteText' AS forward_quote_text" : 'from_name,received_at';
  const { rows: [mail] } = await query(`SELECT from_address,to_addresses,cc_addresses,subject,text_body,html_body,message_id,created_at,
      ${sendFields}, (${sizeExpr}) AS content_size
    FROM ${table} WHERE ${find} AND (${sizeExpr}) <= $${params.length + 1}`, [...params, limit]);
  if (!mail) {
    if ((await query(`SELECT 1 FROM ${table} WHERE ${find}`, params)).rowCount) assertExportSize(limit + 1, limit);
    throw new ApiError(404, '邮件不存在，请刷新列表后重试', 'not_found');
  }
  // MIME transfer encoding can expand bodies and attachments. Reserve room before materializing data.
  const attachmentKey = sent ? 'sent_message_id' : 'message_id';
  const { rows: attachments } = await query(`SELECT filename,content_type,content_id,total_bytes,
      CASE WHEN 2 * (total_bytes + $2::bigint) <= $3::bigint THEN data END AS data
    FROM (SELECT filename,content_type,content_id,data,created_at,
      sum(octet_length(data) + octet_length(filename) + octet_length(content_type) + coalesce(octet_length(content_id),0)) OVER () AS total_bytes
      FROM attachments WHERE ${attachmentKey}=$1) AS candidates ORDER BY created_at`, [id, mail.content_size, limit]);
  assertExportSize((mail.content_size + Number(attachments[0]?.total_bytes || 0)) * 2, limit);
  if (mail.forward_quote_text) mail.text_body = composeForward({ quoteText: mail.forward_quote_text }, mail.text_body).text;
  const message = await buildEml(mail, attachments);
  assertExportSize(message.length, limit);
  return message;
}

export const emlFilename = (id) => `mail-${id}.eml`;

// ZIP stored entries (no recompression). The caller supplies bounded payloads and UUID filenames.
export function mailZip(entries) {
  const body = [];
  const central = [];
  let offset = 0;
  let directoryBytes = 0;
  for (const { id, data } of entries) {
    const name = Buffer.from(emlFilename(id));
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12); // 1980-01-01 (DOS date)
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4, 28);
    record.writeUInt32LE(offset, 42);
    body.push(local, name, data);
    central.push(record, name);
    offset += local.length + name.length + data.length;
    directoryBytes += record.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(offset, 16);
  return { chunks: [...body, ...central, end], length: offset + directoryBytes + end.length };
}

export function sendMailDownload(res, filename, chunks, length, type = 'application/octet-stream') {
  res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Length': length });
  const signal = AbortSignal.timeout(120_000);
  const idle = () => res.destroy();
  res.setTimeout?.(30_000, idle);
  return pipeline(Readable.from(chunks), res, { signal }).finally(() => {
    res.off('timeout', idle);
    if (res.socket) res.setTimeout?.(0);
  });
}
