import crypto from 'node:crypto';
import { simpleParser } from 'mailparser';
import sanitizeHtml from 'sanitize-html';
import { query, transaction } from '../db.js';
import { eventBus } from '../events.js';
import { sanitizeMailHtml, htmlToText } from './html.js';

const MAX_TEXT = 2_000_000;
const MAX_PREVIEW_RECOVERY_BYTES = 8 * 1024 * 1024;
const MAIL_HTML_LAYOUT_VERSION = 2;

function addressList(value) {
  if (!value) return [];
  return value.value.map((item) => ({ name: item.name || '', address: String(item.address || '').toLowerCase() })).filter((x) => x.address);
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
    const name = String(key || '').trim();
    if (!name || ['authorization', 'x-api-key', 'cookie'].includes(name.toLowerCase())) return;
    output[name] = serializableHeaderValue(value);
  });
  return output;
}

const VERIFICATION_MARKER = /(?:验证码|校验码|动态码|安全码|确认码|登录码|verification\s*code|security\s*code|access\s*code|login\s*code|authentication\s*code|one[-\s]*time\s*(?:code|password)|otp|passcode)/gi;
const FORWARDED_HEADER = /^(?:from|to|cc|bcc|date|subject|reply-to|sender|发件人|收件人|抄送|密送|日期|时间|主题)\s*[:：]/i;

function verificationSource(subject, text) {
  const body = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => FORWARDED_HEADER.test(line.trim()) ? '' : line)
    .join('\n')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, ' ');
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

export function extractVerificationCode(subject, text) {
  const source = verificationSource(subject, text);
  const candidates = new Map();
  let marker;
  VERIFICATION_MARKER.lastIndex = 0;
  while ((marker = VERIFICATION_MARKER.exec(source))) {
    const windowStart = Math.max(0, marker.index - 80);
    const windowEnd = Math.min(source.length, marker.index + marker[0].length + 220);
    const nearby = source.slice(windowStart, windowEnd);
    const tokenPattern = /(?<![A-Za-z0-9])([A-Za-z0-9]{4,10})(?![A-Za-z0-9])/g;
    let tokenMatch;
    while ((tokenMatch = tokenPattern.exec(nearby))) {
      const token = tokenMatch[1];
      if (!isPlausibleVerificationToken(token)) continue;
      const absoluteIndex = windowStart + tokenMatch.index;
      const markerEnd = marker.index + marker[0].length;
      const distance = absoluteIndex >= markerEnd
        ? absoluteIndex - markerEnd
        : Math.max(0, marker.index - (absoluteIndex + token.length));
      const lineStart = source.lastIndexOf('\n', absoluteIndex - 1) + 1;
      const nextBreak = source.indexOf('\n', absoluteIndex + token.length);
      const line = source.slice(lineStart, nextBreak < 0 ? source.length : nextBreak).trim();
      let score = 0;
      if (line === token) score += 100;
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
  if (best) return best.token;
  const standalone = [...source.matchAll(/^\s*([0-9]{4,8})\s*$/gm)]
    .map((match) => match[1])
    .find(isPlausibleVerificationToken);
  return standalone || null;
}

export function extractStoredVerificationCode(subject, text, html) {
  return extractVerificationCode(subject, text || htmlToText(html || ''));
}

function extractMagicLink(html, text) {
  const source = `${text || ''}\n${html || ''}`;
  const match = source.match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  const url = match[0].replace(/[).,;!]+$/, '');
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
      WHERE lower(a.address) = $1 AND a.enabled = true AND m.deleted_at IS NULL AND m.disabled = false AND d.status = 'active'
        AND m.can_receive = true
        AND (m.expires_at IS NULL OR m.expires_at > now())`,
    [normalized]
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

export async function parseAndStoreMail(rawBuffer, recipients, envelope = {}) {
  const parsed = await simpleParser(rawBuffer, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true });
  const html = cleanHtml(parsed.html || null);
  const text = String(parsed.text || '').slice(0, MAX_TEXT);
  const subject = String(parsed.subject || '(无主题)').slice(0, 500);
  const fromAddress = String(parsed.from?.value?.[0]?.address || envelope.mailFrom || '').toLowerCase();
  const fromName = parsed.from?.value?.[0]?.name || '';
  const messageId = String(parsed.messageId || '').slice(0, 998) || null;
  const references = Array.isArray(parsed.references) ? parsed.references : [parsed.references].filter(Boolean);
  const threadId = String(references[0] || messageId || '').slice(0, 998) || null;
  const code = extractVerificationCode(subject, text || htmlToText(html));
  const magicLink = extractMagicLink(html, text);
  const preview = String(text || htmlToText(html)).replace(/\s+/g, ' ').trim().slice(0, 240);
  const headerObj = parsedHeaderObject(parsed.headers);
  const spam = /^(yes|true|spam)$/i.test(String(parsed.headers?.get?.('x-spam-status') || '')) || /\[(?:spam|广告|垃圾邮件)\]/i.test(subject);
  const stored = [];
  const seen = new Set();
  for (const recipient of recipients) {
    const resolved = await resolveMailbox(recipient);
    if (!resolved || seen.has(resolved.mailbox.id)) continue;
    seen.add(resolved.mailbox.id);
    const id = crypto.randomUUID();
    const toAddresses = addressList(parsed.to);
    if (envelope.rcptTo?.length) toAddresses.push(...envelope.rcptTo.map((x) => ({ name: '', address: String(x.address || '').toLowerCase() })));
    try {
      await transaction(async (client) => {
        await client.query(
          `INSERT INTO messages (id, mailbox_id, message_id, thread_id, from_address, from_name, to_addresses, cc_addresses, subject, preview, text_body, html_body, raw, headers, verification_code, magic_link, folder, is_unread, size_bytes, received_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,true,$18,$19)`,
          [id, resolved.mailbox.id, messageId, threadId, fromAddress, fromName, JSON.stringify(toAddresses), JSON.stringify(addressList(parsed.cc)), subject, preview, text, html, rawBuffer.toString('utf8'), JSON.stringify({ ...headerObj, deliveredTo: resolved.originalAddress, mailHtmlLayoutVersion: MAIL_HTML_LAYOUT_VERSION }), code, magicLink, spam ? 'spam' : 'inbox', rawBuffer.length, parsed.date || new Date()]
        );
        for (const attachment of parsed.attachments || []) {
          if (!attachment.content || attachment.content.length > 20 * 1024 * 1024) continue;
          await client.query(
            'INSERT INTO attachments (message_id, filename, content_type, content_id, size_bytes, data) VALUES ($1,$2,$3,$4,$5,$6)',
            [id, String(attachment.filename || 'attachment.bin').slice(0, 255), String(attachment.contentType || 'application/octet-stream'), attachment.cid || null, attachment.content.length, attachment.content]
          );
        }
      });
      stored.push({ id, mailboxId: resolved.mailbox.id, address: resolved.mailbox.address, subject, fromAddress, preview, code, magicLink });
    } catch (error) {
      if (error.code === '23505') continue;
      throw error;
    }
  }
  for (const item of stored) eventBus.emit('message:new', item);
  return stored;
}
