import { assertMimeSize } from './limits.js';
import { canStoreInbound, chargeInbound } from './inbound-storage.js';
import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';
import { query, transaction } from '../db.js';
import { eventBus } from '../events.js';
import { sanitizeMailHtml, htmlToText } from './html.js';
import { originalSize, originalData } from './original.js';
import { scanInboundMail, uncheckedSecurity, canTrustWhitelistedSender } from './inbound-security.js';

const MAX_TEXT = 2_000_000;
const MAX_PREVIEW_RECOVERY_BYTES = 8 * 1024 * 1024;
const MAIL_HTML_LAYOUT_VERSION = 5;
const MAX_STORED_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const ATTACHMENT_BATCH_ROWS = 100;
const ATTACHMENT_BATCH_BYTES = 4 * 1024 * 1024;
// PostgreSQL text/JSONB cannot store NUL. Clean only derived fields, never the MIME.
const pgText = (value) => String(value ?? '').replaceAll('\0', '');
function pgJsonValue(value) {
  if (typeof value === 'string') return pgText(value);
  if (Array.isArray(value)) return value.map(pgJsonValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [pgText(key), pgJsonValue(item)]));
  return value;
}

// Only older HTML layouts need to fetch the original MIME for preview recovery.
export const previewOriginal = `CASE WHEN m.html_body <> ''
  AND (m.headers->'mailHtmlLayoutVersion') IS DISTINCT FROM '${MAIL_HTML_LAYOUT_VERSION}'::jsonb
  AND ${originalSize} <= ${MAX_PREVIEW_RECOVERY_BYTES} THEN ${originalData} END AS preview_original`;

function addressList(value) {
  if (!value) return [];
  return Array.isArray(value) ? value.flatMap(addressList) : (value.value || []).flatMap((item) => item.group
    ? addressList({ value: item.group })
    : item.address ? [{ name: pgText(item.name), address: pgText(item.address).toLowerCase() }] : []);
}

function serializableHeaderValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.slice(0, 4096);
  if (Array.isArray(value)) return value.map(serializableHeaderValue).join(', ').slice(0, 4096);
  if (typeof value === 'object') {
    try { return JSON.stringify(value).slice(0, 4096); } catch { return ''; }
  }
  return String(value).slice(0, 4096);
}

function parsedHeaderObject(headers) {
  const output = {};
  if (!headers || typeof headers.forEach !== 'function') return output;
  headers.forEach((value, key) => {
    const name = pgText(key).trim();
    if (!name || ['authorization', 'x-api-key', 'cookie'].includes(name.toLowerCase())) return;
    output[name] = pgText(serializableHeaderValue(value));
  });
  return output;
}

const VERIFICATION_MARKER = /(?:验证码|校验码|动态码|安全码|确认码|登录码|兑换码|verification\s*code|security\s*code|access\s*code|login\s*code|authentication\s*code|one[-\s]*time\s*(?:code|password)|redeem(?:ption)?\s*code|wallet\s*code|\botp\b|\bpasscode\b)/gi;
const FORWARDED_HEADER = /^(?:from|to|cc|bcc|date|subject|reply-to|sender|发件人|收件人|抄送|密送|日期|时间|主题)\s*[:：]/i;

function verificationSource(subject, text) {
  const body = String(text || '').slice(0, 55_000)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => FORWARDED_HEADER.test(line.trim()) ? '' : line)
    .join('\n')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}/gi, ' ');
  return `${String(subject || '')}\n${body}`.slice(0, 50000);
}

function isPlausibleVerificationToken(token) {
  if (!token || !/\d/.test(token)) return false;
  if (/^\d+$/.test(token)) {
    if (token.length < 4 || token.length > 8) return false;
    const numeric = Number(token);
    if (numeric >= 1900 && numeric <= 2099) return false;
  }
  return /^[A-Za-z0-9]{4,10}$/.test(token);
}

function verificationCandidate(subject, text) {
  const source = verificationSource(subject, text);
  const markers = [...source.matchAll(VERIFICATION_MARKER)];
  const candidates = new Map();
  const tokens = [...source.matchAll(/(?<![A-Za-z0-9_-])(?:[A-Z0-9]{4,6}(?:-[A-Z0-9]{4,6}){2}|[a-fA-F0-9]{16,32}|[A-Za-z0-9]{4,10})(?![A-Za-z0-9_-])/g)];
  let firstMarker = 0;
  for (const match of tokens) {
    const [token] = match;
    const absoluteIndex = match.index;
    const grouped = token.includes('-') && /[A-Z]/.test(token) && /\d/.test(token);
    const longHex = /^[a-f0-9]{16,32}$/i.test(token) && /[a-f]/i.test(token) && /\d/.test(token);
    if (!grouped && !longHex && !isPlausibleVerificationToken(token)) continue;
    const lineStart = source.lastIndexOf('\n', absoluteIndex - 1) + 1;
    const nextBreak = source.indexOf('\n', absoluteIndex + token.length);
    const line = source.slice(lineStart, nextBreak < 0 ? source.length : nextBreak).trim();
    while (firstMarker < markers.length && markers[firstMarker].index + markers[firstMarker][0].length < absoluteIndex - 220) firstMarker++;
    for (let i = firstMarker; i < markers.length && markers[i].index <= absoluteIndex + token.length + 80; i++) {
      const marker = markers[i];
      const markerEnd = marker.index + marker[0].length;
      if (absoluteIndex < markerEnd && absoluteIndex + token.length > marker.index) continue;
      const follows = absoluteIndex >= markerEnd;
      const distance = absoluteIndex >= markerEnd
        ? absoluteIndex - markerEnd
        : Math.max(0, marker.index - (absoluteIndex + token.length));
      const connector = follows && /^(?:[\s:：=，。！!是为您的·*“”"'<>]|\b(?:is|equals)\b)*$/iu.test(source.slice(markerEnd, absoluteIndex));
      if (longHex && (!connector || distance > 24)) continue;
      if (grouped && !connector && (line !== token || distance > 150)) continue;
      let score = 0;
      if (line === token) score += 100;
      if (connector && distance <= 32) score += 115;
      if (grouped || longHex) score += 45;
      if (distance <= 12) score += 90;
      else if (distance <= 32) score += 60;
      else if (distance <= 80) score += 30;
      if (/^\d{6}$/.test(token)) score += 35;
      else if (/^\d+$/.test(token)) score += 20;
      else score += 25;
      if (/^0\d+$/.test(token)) score += 10;
      const previous = candidates.get(absoluteIndex);
      if (!previous || score > previous.score) candidates.set(absoluteIndex, { token, score });
    }
  }
  const best = [...candidates.values()].sort((a, b) => b.score - a.score)[0];
  if (best) return best;
  const standalone = [...source.matchAll(/^\s*([0-9]{4,8})\s*$/gm)]
    .map((match) => match[1])
    .find(isPlausibleVerificationToken);
  return standalone ? { token: standalone, score: 0 } : null;
}

export function extractVerificationCode(subject, text) {
  return verificationCandidate(subject, text)?.token ?? null;
}

export function extractStoredVerificationCode(subject, text, html) {
  const plain = verificationCandidate(subject, text);
  const formatted = html ? verificationCandidate(subject, htmlToText(html.slice(0, 250_000), { includeLinks: false, includeImages: false })) : null;
  return (formatted && (!plain || formatted.score > plain.score) ? formatted : plain)?.token ?? null;
}

function extractMagicLink(html, text) {
  const source = `${text || ''}\n${html || ''}`;
  const match = source.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const url = match[0].replace(/&amp;/gi, '&').replace(/[).,;!]+$/, '');
  return /verify|confirm|magic|login|signin|auth|token|reset/i.test(url) ? url.slice(0, 2048) : null;
}

export function cleanHtml(html) {
  return sanitizeMailHtml(html);
}

// Legacy HTML has already lost styles and may also have lost CID references.
// Recover from the retained MIME on demand without modifying stored messages.
// The caller must render the recovered HTML through renderMailHtml.
export async function recoverMailHtml(html, raw, headers) {
  if (!html || !raw || headers?.mailHtmlLayoutVersion === MAIL_HTML_LAYOUT_VERSION
      || raw.length > MAX_PREVIEW_RECOVERY_BYTES || Buffer.byteLength(raw) > MAX_PREVIEW_RECOVERY_BYTES) return html;
  try {
    const parsed = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
    return parsed.html || html;
  } catch { return html; }
}

export async function resolveMailboxes(addresses) {
  const normalized = [...new Set(addresses.map(address => String(address || '').trim().toLowerCase()).filter(Boolean))];
  if (!normalized.length) return new Map();
  const { rows } = await query(
    `WITH requested(address) AS (
       SELECT DISTINCT lower(btrim(value)) FROM unnest($1::text[]) AS input(value) WHERE btrim(value) <> ''
     ), candidates AS (
       SELECT r.address AS requested_address, 1 AS priority, m.*, d.name AS domain_name, d.status AS domain_status
         FROM requested r JOIN mailboxes m ON lower(m.address)=r.address JOIN domains d ON d.id=m.domain_id
        WHERE m.deleted_at IS NULL AND m.disabled=false AND m.can_receive=true AND d.status='active'
          AND (m.expires_at IS NULL OR m.expires_at>now())
       UNION ALL
       SELECT r.address, 2, m.*, d.name, d.status
         FROM requested r JOIN aliases a ON lower(a.address)=r.address JOIN mailboxes m ON m.id=a.mailbox_id
         JOIN domains d ON d.id=m.domain_id
         JOIN domains ad ON lower(ad.name)=regexp_replace(r.address, '^.*@', '') AND ad.status='active'
        WHERE a.enabled=true AND m.deleted_at IS NULL AND m.disabled=false AND m.can_receive=true AND d.status='active'
          AND (m.expires_at IS NULL OR m.expires_at>now())
       UNION ALL
       SELECT r.address, 3, m.*, d.name, d.status
         FROM requested r JOIN domains d ON lower(d.name)=regexp_replace(r.address, '^.*@', '')
         JOIN mailboxes m ON m.id=d.catch_all_mailbox_id
        WHERE d.status='active' AND m.deleted_at IS NULL AND m.disabled=false AND m.can_receive=true
          AND m.domain_id=d.id AND (m.expires_at IS NULL OR m.expires_at>now())
     )
     SELECT DISTINCT ON (requested_address) * FROM candidates
      ORDER BY requested_address, priority`,
    [normalized]
  );
  return new Map(rows.map(({ requested_address: address, priority, ...mailbox }) => [address, { mailbox, originalAddress: address }]));
}

export async function resolveMailbox(address) {
  const normalized = String(address || '').trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at < 1) return null;
  const domainName = normalized.slice(at + 1);
  const direct = await query(
    `SELECT m.*, d.name AS domain_name, d.status AS domain_status
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id
      WHERE lower(m.address) = $1 AND m.deleted_at IS NULL AND m.disabled = false AND d.status = 'active'
        AND m.can_receive = true
        AND (m.expires_at IS NULL OR m.expires_at > now())`,
    [normalized]
  );
  if (direct.rows[0]) return { mailbox: direct.rows[0], originalAddress: normalized };
  const alias = await query(
    `SELECT m.*, d.name AS domain_name, d.status AS domain_status
       FROM aliases a JOIN mailboxes m ON m.id = a.mailbox_id JOIN domains d ON d.id = m.domain_id
       JOIN domains ad ON lower(ad.name) = $2 AND ad.status = 'active'
      WHERE lower(a.address) = $1 AND a.enabled = true AND m.deleted_at IS NULL AND m.disabled = false AND d.status = 'active'
        AND m.can_receive = true
        AND (m.expires_at IS NULL OR m.expires_at > now())`,
    [normalized, domainName]
  );
  if (alias.rows[0]) return { mailbox: alias.rows[0], originalAddress: normalized };
  const catchAll = await query(
    `SELECT m.*, d.name AS domain_name, d.status AS domain_status
       FROM domains d JOIN mailboxes m ON m.id = d.catch_all_mailbox_id
      WHERE lower(d.name) = $1 AND d.status = 'active' AND m.deleted_at IS NULL AND m.disabled = false
        AND m.can_receive = true
        AND m.domain_id = d.id AND (m.expires_at IS NULL OR m.expires_at > now())`,
    [domainName]
  );
  if (catchAll.rows[0]) return { mailbox: catchAll.rows[0], originalAddress: normalized };
  return null;
}

export async function parseMailMime(rawBuffer) {
  return simpleParser(rawBuffer, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true });
}

function prepareReceivedMail(parsed, envelope, fallbackMessageId = '') {
  const html = cleanHtml(pgText(parsed.html || '') || null);
  const text = pgText(parsed.text).slice(0, MAX_TEXT);
  const subject = (pgText(parsed.subject) || '(无主题)').slice(0, 500);
  const fromAddress = pgText(parsed.from?.value?.[0]?.address || envelope.mailFrom).toLowerCase();
  const fromName = pgText(parsed.from?.value?.[0]?.name);
  const messageId = pgText(parsed.messageId || fallbackMessageId).slice(0, 998) || null;
  const references = Array.isArray(parsed.references) ? parsed.references : [parsed.references].filter(Boolean);
  const threadId = pgText(references[0] || messageId).slice(0, 998) || null;
  const code = extractStoredVerificationCode(subject, text, html);
  const magicLink = extractMagicLink(html, text);
  const preview = String(text || htmlToText(html)).replace(/\s+/g, ' ').trim().slice(0, 240);
  const headerObj = parsedHeaderObject(parsed.headers);
  const spam = /^(yes|true|spam)$/i.test(String(parsed.headers?.get?.('x-spam-status') || '')) || /\[(?:spam|广告|垃圾邮件)\]/i.test(subject);
  const toAddresses = addressList(parsed.to);
  return { subject, fromAddress, fromName, messageId, threadId, preview, text, html, code, magicLink,
    headerObj, spam, toAddresses, ccAddresses: addressList(parsed.cc), attachments: parsed.attachments, date: parsed.date };
}

function retainedAttachments(attachments) {
  const retained = [];
  let bytes = 0;
  for (const attachment of attachments || []) {
    if (retained.length >= 300) break;
    if (!attachment.content || attachment.content.length > MAX_STORED_ATTACHMENT_BYTES) continue;
    if (bytes + attachment.content.length > 30 * 1024 * 1024) continue;
    retained.push(attachment);
    bytes += attachment.content.length;
  }
  return { retained, bytes };
}

async function insertReceivedAttachments(client, messageId, attachments) {
  let values = [];
  let rows = [];
  let bytes = 0;
  const flush = async () => {
    if (!rows.length) return;
    await client.query(`INSERT INTO attachments (message_id, filename, content_type, content_id, size_bytes, data) VALUES ${rows.join(',')}`, values);
    values = [];
    rows = [];
    bytes = 0;
  };
  for (const attachment of attachments) {
    const filename = (pgText(attachment.filename) || 'attachment.bin').slice(0, 255);
    const contentType = pgText(attachment.contentType) || 'application/octet-stream';
    const contentId = pgText(attachment.cid) || null;
    const itemBytes = attachment.content.length + Buffer.byteLength(filename)
      + Buffer.byteLength(contentType) + Buffer.byteLength(contentId || '');
    if (rows.length && (rows.length >= ATTACHMENT_BATCH_ROWS || bytes + itemBytes > ATTACHMENT_BATCH_BYTES)) await flush();
    const offset = values.length;
    rows.push(`($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4},$${offset + 5},$${offset + 6})`);
    values.push(messageId, filename, contentType, contentId, attachment.content.length, attachment.content);
    bytes += itemBytes;
    // A previously accepted attachment larger than the batch target is written
    // alone (up to 20 MiB); batching must never discard existing mail content.
    if (rows.length >= ATTACHMENT_BATCH_ROWS || bytes >= ATTACHMENT_BATCH_BYTES) await flush();
  }
  await flush();
}

async function insertReceivedMail(rawBuffer, mail, mailbox, address, archive = null, security = null) {
  const id = crypto.randomUUID();
  const from = mail.fromAddress;
  let verdict = security || { ...uncheckedSecurity('not_scanned', archive ? 'historical_import' : 'local_delivery'), folder: mail.spam ? 'spam' : 'inbox' };
  if (canTrustWhitelistedSender(verdict)) {
    const domain = '@' + from.split('@').at(-1);
    const { rows } = await query('SELECT sender FROM sender_whitelist WHERE mailbox_id=$1 AND sender=ANY($2::text[]) LIMIT 1', [mailbox.id, [from, domain]]);
    if (rows.length) verdict = { ...verdict, folder: 'inbox', authSummary: { ...verdict.authSummary, whitelist: rows[0].sender } };
  }
  const { retained, bytes } = retainedAttachments(mail.attachments);
  const storageBytes = rawBuffer.length + bytes;
  const warnings = await transaction(async (client) => {
    if (!await canStoreInbound(client, mailbox.id, mail.messageId, storageBytes)) return false;
    const result = await client.query(
      `INSERT INTO messages (id, mailbox_id, message_id, thread_id, from_address, from_name, to_addresses, cc_addresses, subject, preview, text_body, html_body, raw_bytes, headers, verification_code, magic_link, folder, is_unread, size_bytes, received_at, spam_score, security_tags, auth_summary)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23::jsonb)
       ON CONFLICT (mailbox_id, message_id) WHERE message_id IS NOT NULL DO NOTHING RETURNING id`,
      [id, mailbox.id, mail.messageId, mail.threadId, from, mail.fromName, JSON.stringify(mail.toAddresses), JSON.stringify(mail.ccAddresses), mail.subject, mail.preview, mail.text, mail.html, rawBuffer, JSON.stringify({ ...mail.headerObj, deliveredTo: address, mailHtmlLayoutVersion: MAIL_HTML_LAYOUT_VERSION, ...archive?.headers }), mail.code, mail.magicLink, verdict.folder, archive?.isUnread ?? true, rawBuffer.length, archive?.receivedAt || mail.date || new Date(), verdict.spamScore, JSON.stringify(verdict.securityTags), JSON.stringify(pgJsonValue(verdict.authSummary))]
    );
    if (!result.rows.length) return false;
    await insertReceivedAttachments(client, id, retained);
    return chargeInbound(client, mailbox.id, storageBytes);
  });
  if (!warnings) return null;
  for (const warning of warnings) console.warn('[inbound] 收件存储达到 90%', warning);
  return { id, mailboxId: mailbox.id, address: mailbox.address, subject: mail.subject, fromAddress: from, preview: mail.preview, code: mail.code, magicLink: mail.magicLink, folder: verdict.folder };
}

// The admin importer supplies the exact destination mailbox. Historical mail must
// not follow SMTP aliases, live delivery policies, or new-mail notifications.
export async function storeReceivedArchive(rawBuffer, parsed, mailbox, archive) {
  return insertReceivedMail(rawBuffer, prepareReceivedMail(parsed, { mailFrom: archive.mailFrom }, archive.fallbackMessageId), mailbox, mailbox.address, archive);
}

export async function parseAndStoreMail(rawBuffer, recipients, envelope = {}) {
  return (await deliverReceivedMail(rawBuffer, recipients, envelope)).stored;
}

export async function deliverReceivedMail(rawBuffer, recipients, envelope = {}, onAccepted = null) {
  await assertMimeSize(rawBuffer.length);
  // Scan once per SMTP DATA transaction, before persistence. Historical imports
  // and internal delivery have no external SMTP peer to authenticate again.
  const security = envelope.remoteAddress ? await scanInboundMail(rawBuffer, { ...envelope,
    rcptTo: envelope.rcptTo || recipients.map(address => ({ address })) }) : null;
  const mail = prepareReceivedMail(await parseMailMime(rawBuffer), envelope);
  const stored = [];
  const seen = new Set();
  const missing = [];
  const recipientList = [...new Set(recipients)];
  // Keep the common one or two recipient path on the existing single-address
  // resolver. Batch larger envelopes where one query materially reduces
  // repeated direct, alias, and catch-all lookups.
  const resolvedMailboxes = recipientList.length >= 3
    ? await resolveMailboxes(recipientList)
    : new Map(await Promise.all(recipientList.map(async (recipient) => [
      String(recipient || '').trim().toLowerCase(), await resolveMailbox(recipient)
    ])));
  for (const recipient of recipientList) {
    const resolved = resolvedMailboxes.get(String(recipient || '').trim().toLowerCase()) || null;
    if (!resolved) { missing.push(recipient); continue; }
    if (!seen.has(resolved.mailbox.id)) {
      const item = await insertReceivedMail(rawBuffer, mail, resolved.mailbox, resolved.originalAddress, null, security);
      seen.add(resolved.mailbox.id);
      if (item) {
        stored.push(item);
        eventBus.emit('message:new', item);
      }
    }
    // A conflict on mailbox/message-id means this message was already stored.
    await onAccepted?.([recipient]);
  }
  return { stored, missing };
}
