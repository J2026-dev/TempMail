import { withLiveAccess, currentRestoreGeneration } from './restore-guard.js';
import { query, transaction } from './db.js';
import { lockTelegramIssuance, revokeMailboxClients } from './mailbox-credentials.js';
import { decryptSecret, escapeHtml, randomToken, hashAddressPassword, sha256 } from './security.js';
import { getSetting, setSetting } from './settings.js';
import { creationSettings, mailboxCreationPolicy } from './mailbox-creation.js';
import { eventBus } from './events.js';
import { parseAddressList } from './mail/mailer.js';
import { reserveOutbound } from './mail/enqueue.js';
import { assertMailboxCanSend } from './mailbox-permissions.js';
import { summarizeEmail, telegramAiPlainText } from './ai.js';
import { TELEGRAM_COMMANDS, generateTelegramMailboxPrefix, isTelegramPrivileged, parseTelegramNewMailboxArgs, resolveTelegramMailboxSelector } from './telegram-policy.js';
import { extractStoredVerificationCode } from './mail/parser.js';
import { collectRemoteImageUrls, htmlToText } from './mail/html.js';
import { collectTelegramImageFiles, selectTelegramImages, telegramImageUpload, TELEGRAM_IMAGE_LIMIT, TELEGRAM_IMAGE_BYTES, TELEGRAM_REMOTE_CANDIDATE_LIMIT } from './telegram-images.js';
import { telegramApi } from './telegram-api.js';
import { createFixedWindowLimiter, createRollingWindowLimiter } from './rate-limit.js';

const TELEGRAM_MESSAGE_LIMIT = 3_900;
const AI_SUMMARY_NOTICE = 'AI 摘要仅供参考，请勿据此确认身份、付款或授权。';
const TELEGRAM_MAX_ACTIVE_AUTO_SUMMARIES = 3;
const TELEGRAM_MAX_ACTIVE_IMAGE_FORWARDS = 2;
const TELEGRAM_MAX_WAITING_IMAGE_FORWARDS = 24;

function decodedMailEntity(hex, decimal) {
  const codePoint = Number.parseInt(hex || decimal, hex ? 16 : 10);
  if (!Number.isInteger(codePoint) || codePoint < 1 || codePoint > 0x10ffff) return '';
  try { return String.fromCodePoint(codePoint); } catch { return ''; }
}

/**
 * Prefer the representation that contains the most usable mail content. Some
 * senders provide a deliberately short text/plain part while the text/html part
 * contains the complete message, so blindly preferring text_body truncates the
 * Telegram forward.
 */
function mailBodyForTelegram(item = {}) {
  const text = String(item.text_body || item.textBody || item.text || '').trim();
  const html = String(item.html_body || item.htmlBody || '').trim();
  const htmlText = html ? htmlToText(html, { includeLinks: false, includeImages: false }).trim() : '';
  const preview = String(item.preview || '').trim();
  if (!text) return htmlText || preview;
  if (!htmlText) return text;

  const textScore = cleanTelegramForwardText(text).replace(/\s+/g, '').length;
  const htmlScore = cleanTelegramForwardText(htmlText).replace(/\s+/g, '').length;
  if (textScore < 160 && htmlScore > textScore + 80) return htmlText;
  if (htmlScore > textScore * 1.15) return htmlText;
  return text;
}

/**
 * Convert common mail/Markdown artifacts into readable Telegram plain text.
 * The output is always escaped before it is inserted into an HTML message.
 */
export function normalizeTelegramMailText(value = '') {
  let text = String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\p{Cf}/gu, '');
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&(?:ensp|emsp|thinsp);/gi, ' ')
    .replace(/&(?:zwnj|zwj|lrm|rlm|shy);/gi, '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&hellip;/gi, '…')
    .replace(/&(?:ndash|mdash);/gi, '—')
    .replace(/&copy;/gi, '©')
    .replace(/&reg;/gi, '®')
    .replace(/&trade;/gi, '™')
    .replace(/&middot;/gi, '·')
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));/gi, (_, hex, decimal) => decodedMailEntity(hex, decimal))
    .replace(/&amp;/gi, '&');

  // Some senders put HTML in text/plain. Remove markup before cleaning the
  // generated image placeholders; escapeHtml() still protects the final output.
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(?:p|div|li|tr|h[1-6]|table|blockquote)>/gi, '\n');
  text = text.replace(/<\/?[a-z][a-z0-9]*(?:\s+[^<>]*)?\/?>/gi, ' ');

  // Plain-text versions of HTML mail often contain generated image placeholders.
  text = text.replace(/!\[([^\]]*)\]\([^)\n]*\)/g, (_, alt) => `\n${alt.trim() ? `[图片：${alt.trim()}]` : '[图片]'}\n`);
  text = text.replace(/\[image:\s*([^\]]*)\]\s*(?:<?https?:\/\/[^\s>]+>?)?/gi, (_, alt) => `\n${alt.trim() ? `[图片：${alt.trim()}]` : '[图片]'}\n`);
  text = text.replace(/\[cid:[^\]]+\]/gi, '[图片]');
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)(?:\s+["'][^"']*["'])?\)/g, '$1 ($2)');
  text = text.replace(/<(https?:\/\/[^>\s]+)>/gi, '$1');

  // Preserve quoted/forwarded headers as distinct lines rather than one long paragraph.
  text = text.replace(/([-–—_]{2,}\s*(?:Forwarded message|Original message|转发邮件|原始邮件)\s*[-–—_]{2,})/gi, '\n$1\n');
  const headerNames = 'From|Sent|Date|To|Cc|Bcc|Subject|Reply-To|Sender|发件人|发送时间|发件时间|日期|时间|收件人|抄送|密送|主题';
  // Single-line forwarded headers are common. Do not mistake ordinary body text
  // such as "Due Date:" for a forwarded Date field.
  text = text.replace(new RegExp(`\\s+(?=(?<!Due )(?<!Delivery )(?<!Expiration )(?<!Expiry )(?:${headerNames})\\s*[:：])`, 'gi'), '\n');
  text = text.replace(/((?:^|\n)To\s*[:：][^\n]*?<[^>\n]+>)[ \t]+(?=\S)/gi, '$1\n');
  text = text.replace(/^\s*>\s?/gm, '');

  // Markdown wrappers are not rendered in Telegram HTML mode. Remove only
  // paired emphasis markers so passwords and verification codes stay intact.
  text = text.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/(^|[\s(])\*([^*\n]{1,160})\*(?=$|[\s).,，。；;:：!?！？])/gm, '$1$2');
  // Covers verification tokens wrapped in single Markdown stars mid-sentence,
  // e.g. "验证码是*token*，..." while preserving multiplication/passwords such
  // as "a*b*c" where the closing star is followed by another word character.
  text = text.replace(/\*([A-Za-z0-9+/=_-]{6,})\*(?=$|[\s,，。；;.!?！？:：)\]】])/gu, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/\*\*/g, '');
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, '');
  text = text.replace(/^\s*(?:[-_=*]\s*){3,}$/gm, '');
  text = text.replace(/^\s*[-+]\s+/gm, '• ');
  text = text.replace(/^\s*\*\s+/gm, '• ');

  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+(?=\[图片(?:：[^\]]*)?\])/g, '\n')
    .replace(/(\[图片(?:：[^\]]*)?\])\n[ \t]*/g, '$1\n')
    .replace(/(\[图片(?:：[^\]]*)?\])\n{2,}/g, '$1\n')
    .trim();
}

export function cleanTelegramForwardText(value) {
  return normalizeTelegramMailText(value)
    .replace(/\[图片(?:[：:][^\]\n]*)?\]/g, '')
    .replace(/\(\s*(?:https?:\/\/|www\.|mailto:)[^\s()]+\s*\)/gi, '')
    .replace(/(?:https?:\/\/|www\.|mailto:)[^\s<>"'，。；！？、]+/gi, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Split text before HTML escaping. Telegram counts the final HTML string, so
 * the limit is checked against escaped text rather than raw characters.
 */
export function splitTelegramPlainText(value, maxEscapedLength = 2_000) {
  const limit = Math.max(80, Number(maxEscapedLength) || 2_000);
  const normalized = normalizeTelegramMailText(value);
  if (!normalized) return [];
  const chunks = [];
  let current = '';
  let currentLength = 0;

  const flush = () => {
    const clean = current.replace(/^\n+|\n+$/g, '');
    if (clean) chunks.push(clean);
    current = '';
    currentLength = 0;
  };

  const appendLongLine = (line) => {
    for (const char of line) {
      const encodedLength = escapeHtml(char).length;
      if (current && currentLength + encodedLength > limit) flush();
      current += char;
      currentLength += encodedLength;
    }
  };

  for (const line of normalized.split('\n')) {
    const lineLength = escapeHtml(line).length;
    if (current && currentLength + 1 + lineLength <= limit) {
      current += `\n${line}`;
      currentLength += 1 + lineLength;
      continue;
    }
    flush();
    if (lineLength <= limit) {
      current = line;
      currentLength = lineLength;
    } else {
      appendLongLine(line);
    }
  }
  flush();
  return chunks;
}
function telegramMailHeader(item = {}) {
  const address = telegramMailTextWithin(String(item.address || '未知邮箱').slice(0, 320), 400).text;
  const subject = telegramMailTextWithin(String(item.subject || '(无主题)').slice(0, 240), 400).text;
  const sender = item.fromName
    ? `${String(item.fromName).slice(0, 160)} <${String(item.fromAddress || '未知').slice(0, 320)}>`
    : String(item.fromAddress || '未知').slice(0, 480);
  const lines = [
    item.folder === 'spam' ? '⚠️ <b>垃圾邮件</b> · 已接收并归入垃圾箱，请谨慎处理' : '',
    Array.isArray(item.security_tags) && item.security_tags.some(tag => ['SCAN_UNAVAILABLE', 'SCAN_CONTEXT_INVALID', 'SCAN_DISABLED'].includes(tag))
      ? '⚠️ <b>安全检测未完成</b> · 发件人身份未核实，请谨慎处理链接、附件和验证码。' : '',
    Array.isArray(item.security_tags) && item.security_tags.length
      ? '风险标签：' + escapeHtml(item.security_tags.slice(0, 6).join(' · ').slice(0, 400)) : '',
    `<b>新邮件</b> · <code>${escapeHtml(address)}</code>`,
    item.code ? `🔐 验证码：<code>${escapeHtml(telegramMailTextWithin(String(item.code).slice(0, 80), 160).text)}</code>` : '',
    `<b>${escapeHtml(subject)}</b>`,
    `来自 ${escapeHtml(telegramMailTextWithin(sender, 580).text)}`
  ];
  return lines.filter(Boolean);
}

function telegramMailTextWithin(value, limit) {
  let length = 0;
  let output = '';
  for (const char of value) {
    length += escapeHtml(char).length;
    if (length > limit) return { text: output.trimEnd(), truncated: true };
    output += char;
  }
  return { text: output, truncated: false };
}

export async function prepareTelegramMailNotification(item, { summarize } = {}) {
  const body = cleanTelegramForwardText(mailBodyForTelegram(item));
  const initial = formatTelegramMailNotification(item, body);
  if (!initial.truncated || !summarize) return initial.text;
  try {
    const summary = cleanTelegramForwardText(telegramAiPlainText(await summarize({ ...item, text_body: body })));
    return summary ? formatTelegramMailNotification(item, body, summary).text : initial.text;
  } catch {
    return initial.text;
  }
}

function formatTelegramMailNotification(item, body, summary = '') {
  const header = telegramMailHeader(item).join('\n') + '\n\n';
  const footer = item.id ? '\n\n邮件编号：<code>' + escapeHtml(String(item.id).slice(0, 8)) + '</code> · 回复本消息并发送 /ai 可单独总结' : '';
  const limit = TELEGRAM_MESSAGE_LIMIT - header.length - footer.length;
  const full = telegramMailTextWithin(body || '(邮件没有可读取的正文)', limit);
  if (!full.truncated) return { text: header + escapeHtml(full.text) + footer, truncated: false };

  const label = summary ? '<b>AI 摘要</b>\n' : '';
  const notice = summary ? `\n\n原邮件较长，完整正文请登录网页查看。${AI_SUMMARY_NOTICE}` : '\n\n邮件较长，此处仅显示开头。完整正文请登录网页查看。';
  const preview = telegramMailTextWithin(summary || body, limit - label.length - notice.length - 1);
  return { text: header + label + escapeHtml(preview.text) + (preview.truncated ? '…' : '') + notice + footer, truncated: true };
}

export function buildTelegramNewMailMessages(item = {}) {
  return [formatTelegramMailNotification(item, cleanTelegramForwardText(mailBodyForTelegram(item))).text];
}

export function splitTelegramHtml(value, limit = TELEGRAM_MESSAGE_LIMIT) {
  const source = String(value || '').trim();
  if (!source) return [];
  const max = Math.max(200, Number(limit) || TELEGRAM_MESSAGE_LIMIT);
  if (source.length <= max) return [source];
  const chunks = [];
  let current = '';
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const line of source.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= max) {
      current = candidate;
      continue;
    }
    flush();
    if (line.length <= max) {
      current = line;
    } else {
      // Long HTML lines are rare in bot output. Sending them as escaped plain
      // text avoids cutting a tag or entity in half.
      for (const part of splitTelegramPlainText(line, Math.max(200, max - 100))) {
        chunks.push(escapeHtml(part));
      }
    }
  }
  flush();
  return chunks;
}

function splitCommand(text) {
  const match = String(text || '').trim().match(/^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/);
  return match ? { command: match[1].toLowerCase(), target: match[2]?.toLowerCase(), args: (match[3] || '').trim() } : null;
}

export function buildTelegramNewMailText(item = {}) {
  return buildTelegramNewMailMessages(item).join('\n\n');
}

function matchingNotificationTarget(snapshot, botRevision, target) {
  if (!snapshot || snapshot.botRevision !== botRevision) return null;
  const current = snapshot.targets.get(target.chatId);
  if (!current) return null;
  // A chat may have two independent grants, but neither can replace a stale grant.
  const link = target.link && target.link === current.link ? target.link : undefined;
  const global = target.global && target.global === current.global ? target.global : undefined;
  return link || global ? { ...target, link, global } : null;
}

function verifiedBotRevision(settings, token) {
  const [enabled, enabledAt] = settings?.telegram_enabled || [];
  const [encryptedToken, tokenUpdatedAt] = settings?.telegram_token_enc || [];
  if (enabled !== true || !token || decryptSecret(encryptedToken) !== token) return null;
  return sha256(JSON.stringify([encryptedToken, tokenUpdatedAt, enabledAt]));
}

const AI_REVISION_KEYS = ['ai_enabled', 'ai_base_url', 'ai_model', 'ai_api_key_enc', 'ai_system_prompt'];
const AUTO_SUMMARY_REVISION_KEYS = [...AI_REVISION_KEYS, 'telegram_auto_summarize_long_mail'];

function settingsRevision(settings, keys) {
  return sha256(JSON.stringify(keys.map(key => settings?.[key] || null)));
}

function aiSettingsRevision(settings) {
  return settingsRevision(settings, AI_REVISION_KEYS);
}

function autoSummaryRevision(settings) {
  return settingsRevision(settings, AUTO_SUMMARY_REVISION_KEYS);
}

export class TelegramService {
  constructor() {
    this.timer = null;
    this.busy = false;
    this.offset = 0;
    this.token = '';
    this.botName = '';
    this.pollingState = 'waiting';
    this.newMailboxAttempts = createRollingWindowLimiter(5_000, 5, 60 * 60_000);
    this.commandAttempts = createFixedWindowLimiter(10_000);
    this.commandsSynced = false;
    this.nextMenuSync = 0;
    this.activeAutoSummaries = 0;
    this.activeManualSummaries = 0;
    this.activeImageForwards = 0;
    this.waitingImageForwards = [];
  }

  async pollingConfig() {
    const { rows: [row] } = await query(
      `SELECT jsonb_object_agg(key,jsonb_build_array(value,updated_at::text)) AS settings
         FROM settings WHERE key IN ('telegram_enabled','telegram_token_enc')`
    );
    const settings = row?.settings;
    const token = settings?.telegram_enabled?.[0] === true ? decryptSecret(settings.telegram_token_enc?.[0] || '') : '';
    return { token, revision: verifiedBotRevision(settings, token) };
  }

  async api(method, payload = {}, token = this.token) {
    return telegramApi(token, method, payload);
  }

  commandPollingState(token) {
    return token === this.token ? this.pollingState : 'waiting';
  }

  async send(chatId, text, options = {}) {
    if (!chatId || !text) return;
    const { textLimit = TELEGRAM_MESSAGE_LIMIT, ...telegramOptions } = options;
    const chunks = splitTelegramHtml(text, textLimit);
    try {
      for (const chunk of chunks) {
        await this.api('sendMessage', {
          chat_id: chatId,
          text: chunk,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          ...telegramOptions
        });
      }
    } catch (error) {
      console.warn('[telegram] 发送失败', error.message);
    }
  }

  async linkedMailboxes(telegramUserId) {
    const { rows } = await query(
      `SELECT m.id,m.address,m.expires_at,m.owner_user_id,m.created_by_type,m.created_by_id,m.can_send,m.can_receive,l.notify_enabled,l.updated_at,
              l.id AS link_id,l.updated_at::text AS link_revision
         FROM telegram_links l JOIN mailboxes m ON m.id=l.mailbox_id
         JOIN domains d ON d.id=m.domain_id
        WHERE l.telegram_user_id=$1 AND l.verified_binding AND m.deleted_at IS NULL AND m.disabled=false
          AND d.status='active'
          AND (m.expires_at IS NULL OR m.expires_at>now())
        ORDER BY l.updated_at DESC, m.address ASC`,
      [String(telegramUserId)]
    );
    return rows;
  }

  async resolveLinkedMailbox(telegramUserId, selector = '') {
    const mailboxes = await this.linkedMailboxes(telegramUserId);
    return { ...resolveTelegramMailboxSelector(mailboxes, selector), mailboxes };
  }

  async linkedMailbox(telegramUserId, selector = '') {
    const result = await this.resolveLinkedMailbox(telegramUserId, selector);
    return result.mailbox;
  }

  mailboxSelectionFailure(selection = {}) {
    if (selection.reason === 'empty') return '尚未绑定邮箱。请登录网页生成绑定码后发送 /bind 绑定码，或使用 /new 创建邮箱。';
    if (selection.reason === 'index_out_of_range') return `邮箱序号超出范围，当前共 ${selection.total} 个有效绑定。发送 /address 查看列表。`;
    if (selection.reason === 'address_not_found') return '没有找到该邮箱绑定。发送 /address 查看已绑定邮箱。';
    return '请先选择一个有效邮箱。';
  }

  async selectMailbox(chatId, telegramUserId, selector = '') {
    const selection = await this.resolveLinkedMailbox(telegramUserId, selector);
    if (!selection.mailbox) {
      await this.send(chatId, this.mailboxSelectionFailure(selection));
      return null;
    }
    return selection.mailbox;
  }

  async linkMailbox(telegramUserId, username, mailboxId, client = null, createdBy = null) {
    const run = client ? client.query.bind(client) : query;
    await run(
      `INSERT INTO telegram_links(telegram_user_id,telegram_username,mailbox_id,created_by)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(telegram_user_id,mailbox_id)
       DO UPDATE SET telegram_username=EXCLUDED.telegram_username,notify_enabled=true,updated_at=now(),verified_binding=true,created_by=EXCLUDED.created_by`,
      [String(telegramUserId), String(username || ''), mailboxId, createdBy || null]
    );
  }

  formatMailboxLine(mailbox, index, isCurrent = false) {
    const permissions = [
      mailbox.can_receive === false ? '不可收信' : '可收信',
      mailbox.can_send === false ? '不可发信' : '可发信',
      mailbox.notify_enabled === false ? '通知关闭' : '通知开启'
    ].join(' · ');
    const expiry = mailbox.expires_at
      ? `至 ${new Date(mailbox.expires_at).toLocaleString('zh-CN')}`
      : '永久';
    return `${isCurrent ? '⭐ ' : ''}${index}. <code>${escapeHtml(mailbox.address)}</code>\n   ${escapeHtml(expiry)} · ${escapeHtml(permissions)}`;
  }

  async currentNotificationTargets(mailboxId) {
    const token = this.token;
    if (!token) return null;
    // Read mailbox, grants and Bot settings in the same DB snapshot. Preserve the
    // full timestamp precision for in-place rebinds and settings changes.
    const { rows: [snapshot] } = await query(
      `SELECT (SELECT jsonb_agg(jsonb_build_array(l.telegram_user_id, l.id, l.updated_at::text))
                 FROM telegram_links l WHERE l.mailbox_id=m.id AND l.verified_binding AND l.notify_enabled=true) AS links,
              (SELECT jsonb_object_agg(key, jsonb_build_array(value, updated_at::text)) FROM settings
                WHERE key IN ('telegram_enabled', 'telegram_token_enc', 'telegram_global_chat_id',
                              'telegram_forward_remote_images', 'telegram_auto_summarize_long_mail',
                               'ai_enabled', 'ai_base_url', 'ai_model', 'ai_api_key_enc', 'ai_system_prompt')) AS settings
         FROM mailboxes m JOIN domains d ON d.id=m.domain_id
        WHERE m.id=$1 AND NOT m.disabled AND m.deleted_at IS NULL AND d.status='active'
          AND (m.expires_at IS NULL OR m.expires_at>now())`, [mailboxId]
    );
    const settings = snapshot?.settings;
    const botRevision = verifiedBotRevision(settings, token);
    if (!botRevision || token !== this.token) return null;
    const targets = new Map();
    for (const [chatId, linkId, updatedAt] of snapshot.links || []) {
      targets.set(chatId, { chatId, link: JSON.stringify([linkId, updatedAt]) });
    }
    const [globalChat, globalUpdatedAt] = settings.telegram_global_chat_id || [];
    if (globalChat) {
      const chatId = String(globalChat);
      targets.set(chatId, { ...targets.get(chatId), chatId, global: globalUpdatedAt });
    }
    return { token, botRevision, summaryRevision: autoSummaryRevision(settings), targets, remote: settings.telegram_forward_remote_images?.[0] === true,
      summarize: settings.telegram_auto_summarize_long_mail?.[0] === true && settings.ai_enabled?.[0] === true };
  }

  async autoSummaryAuthorized(mailboxId, initial) {
    const current = await this.currentNotificationTargets(mailboxId);
    if (!current || current.botRevision !== initial.botRevision || current.summaryRevision !== initial.summaryRevision || !current.summarize) return false;
    return [...initial.targets.values()].some(target => matchingNotificationTarget(current, initial.botRevision, target));
  }

  sendNotificationText(token, chatId, text) {
    return this.api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }, token);
  }

  async notifyNewMessage(item) {
    const initial = await this.currentNotificationTargets(item.mailboxId);
    if (!initial?.targets.size) return;

    const { rows: messageRows } = await query(
      `SELECT msg.id,msg.subject,msg.from_address,msg.from_name,msg.text_body,msg.html_body,
              msg.verification_code,msg.received_at,msg.folder,msg.security_tags,msg.spam_score,m.address
         FROM messages msg JOIN mailboxes m ON m.id=msg.mailbox_id
        JOIN domains d ON d.id=m.domain_id AND d.status='active'
        WHERE msg.id=$1 AND msg.mailbox_id=$2 AND m.deleted_at IS NULL AND NOT m.disabled
          AND (m.expires_at IS NULL OR m.expires_at>now()) LIMIT 1`,
      [item.id, item.mailboxId]
    );
    const message = messageRows[0];
    if (!message) return;
    const code = extractStoredVerificationCode(message.subject, message.text_body, message.html_body)
      || message.verification_code
      || item.code
      || '';
    const mail = {
      ...message,
      folder: message.folder || item.folder,
      address: message.address || item.address,
      code,
      fromAddress: message.from_address || item.fromAddress,
      fromName: message.from_name || '',
      text_body: message.text_body || '',
      html_body: message.html_body || ''
    };
    let usedAiSummary = false;
    const summarize = initial.summarize
      ? async (message) => {
          // Keep delivery responsive during a burst of long mail. Busy or failed AI falls back to a preview.
          if (this.activeAutoSummaries >= TELEGRAM_MAX_ACTIVE_AUTO_SUMMARIES) return '';
          this.activeAutoSummaries++;
          try {
            const summary = await summarizeEmail(message, {
              authorize: () => this.autoSummaryAuthorized(item.mailboxId, initial)
            });
            usedAiSummary = Boolean(String(summary || '').trim());
            return summary;
          }
          finally { this.activeAutoSummaries--; }
        }
      : undefined;
    let text = await prepareTelegramMailNotification(mail, { summarize });
    const currentAfterPrepare = await this.currentNotificationTargets(item.mailboxId);
    if (!currentAfterPrepare || currentAfterPrepare.botRevision !== initial.botRevision) return;
    if (usedAiSummary && (currentAfterPrepare.summaryRevision !== initial.summaryRevision || !currentAfterPrepare.summarize)) {
      text = formatTelegramMailNotification(mail, cleanTelegramForwardText(mailBodyForTelegram(mail))).text;
      usedAiSummary = false;
    }
    const sent = [];
    for (const target of initial.targets.values()) {
      try {
        const current = await this.currentNotificationTargets(item.mailboxId);
        if (current?.botRevision !== initial.botRevision) break;
        if (usedAiSummary && (current.summaryRevision !== initial.summaryRevision || !current.summarize)) {
          text = formatTelegramMailNotification(mail, cleanTelegramForwardText(mailBodyForTelegram(mail))).text;
          usedAiSummary = false;
        }
        const matched = matchingNotificationTarget(current, initial.botRevision, target);
        if (!matched) continue;
        const result = await this.sendNotificationText(current.token, matched.chatId, text);
        sent.push({ ...matched, replyTo: result?.message_id });
      } catch { console.warn('[telegram] 新邮件正文发送失败'); }
    }
    if (!sent.length) return;
    const urls = initial.remote ? collectRemoteImageUrls(mail.html_body, TELEGRAM_REMOTE_CANDIDATE_LIMIT) : [];
    // Retain the original grants and Bot revision, not the token, bodies or files.
    this.queueMailImages({ messageId: mail.id, mailboxId: item.mailboxId, botRevision: initial.botRevision, targets: sent, urls });
  }

  queueMailImages(job) {
    if (this.waitingImageForwards.length >= TELEGRAM_MAX_WAITING_IMAGE_FORWARDS) {
      console.warn('[telegram] 图片转发队列已满，可在网页查看剩余图片');
      return;
    }
    this.waitingImageForwards.push({ ...job, generation: currentRestoreGeneration() });
    this.drainMailImages();
  }

  drainMailImages() {
    while (this.activeImageForwards < TELEGRAM_MAX_ACTIVE_IMAGE_FORWARDS && this.waitingImageForwards.length) {
      const job = this.waitingImageForwards.shift();
      this.activeImageForwards++;
      withLiveAccess(() => this.forwardMailImages(job), { expectedGeneration: job.generation }).catch(() => console.warn('[telegram] 图片转发失败')).finally(() => {
        this.activeImageForwards--;
        this.drainMailImages();
      });
    }
  }

  async forwardMailImages({ messageId, mailboxId, botRevision, targets, urls }) {
    if (!botRevision) return;
    const initial = await this.currentNotificationTargets(mailboxId);
    targets = targets.map(target => matchingNotificationTarget(initial, botRevision, target)).filter(Boolean);
    if (!targets.length) return;
    if (!initial.remote) urls = [];
    const { rows } = await query(
      `SELECT a.filename,a.content_type,a.data FROM attachments a
        JOIN messages m ON m.id=a.message_id
        WHERE a.message_id=$1 AND m.mailbox_id=$2 AND a.size_bytes BETWEEN 1 AND $3
          AND lower(split_part(a.content_type, ';', 1))=ANY($4::text[])
        ORDER BY (a.content_id IS NOT NULL) DESC, a.created_at, a.id LIMIT $5`,
      [messageId, mailboxId, TELEGRAM_IMAGE_BYTES,
        ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon'], TELEGRAM_IMAGE_LIMIT]
    );
    if (urls.length) {
      const current = await this.currentNotificationTargets(mailboxId);
      targets = targets.map(target => matchingNotificationTarget(current, botRevision, target)).filter(Boolean);
      if (!targets.length) return;
      if (!current.remote) urls = [];
    }
    const files = await collectTelegramImageFiles(rows, urls);
    if (!files.length) {
      if (urls.length) console.warn('[telegram] 邮件中的外链图片均不可用，未转发图片文件');
      return;
    }
    let localFiles;
    for (const target of targets) {
      const current = await this.currentNotificationTargets(mailboxId);
      if (current?.botRevision !== botRevision) return;
      if (!matchingNotificationTarget(current, botRevision, target)) continue;
      const allowedFiles = urls.length && !current.remote ? (localFiles ??= selectTelegramImages(rows)) : files;
      if (!allowedFiles.length) return;
      const { method, form } = telegramImageUpload(target.chatId, allowedFiles, target.replyTo);
      try { await this.api(method, form, current.token); }
      catch { console.warn('[telegram] 图片附件发送失败'); }
    }
  }

  allowCommand(key, limit, windowMs, now = Date.now()) {
    return this.commandAttempts.allow(key, limit, windowMs, now);
  }

  async handleUpdate(update, botRevision = null) {
    const message = update.message || update.edited_message;
    if (!message?.text || !message.chat?.id) return;
    const chatId = String(message.chat.id);
    const userId = message.from?.id ? String(message.from.id) : chatId;
    const username = message.from?.username || '';
    const replyText = message.reply_to_message?.text || message.reply_to_message?.caption || '';
    const parsed = splitCommand(message.text);
    if (!parsed) return;
    const { command, args, target } = parsed;
    if (target && this.botName && target !== this.botName.toLowerCase()) return;
    if (message.chat.type !== 'private' || chatId !== userId) {
      return this.send(chatId, '为保护邮箱内容和验证码，请与 Bot 私聊后再使用命令。');
    }
    if (!this.allowCommand(`all:${userId}`, 40, 60_000)) {
      return this.send(chatId, '命令过于频繁，请稍后再试。');
    }
    if (command === 'send' && !this.allowCommand(`send:${userId}`, 10, 60_000)) {
      return this.send(chatId, '发信命令过于频繁，请稍后再试。');
    }
    if (command === 'ai' && !this.allowCommand(`ai:${userId}`, 6, 60_000)) {
      return this.send(chatId, 'AI 总结请求过于频繁，请稍后再试。');
    }
    if (command === 'start' || command === 'help') {
      if (command === 'start' && args) return this.handleBind(chatId, userId, username, args);
      return this.send(chatId, [
        '<b>Temp Mail</b>',
        '输入 <code>/</code> 可随时打开 Telegram 命令菜单。一个 Telegram 账户可以绑定多个邮箱。',
        '',
        '/new [前缀] [12h|7d|30m|permanent] — 按后台默认策略创建，也可指定有效期。永久邮箱仅在允许匿名永久创建时向普通用户开放，Telegram 特权用户例外。',
        '/address — 查看全部绑定邮箱及当前邮箱',
        '/bind 绑定码 — 追加绑定网页中的邮箱',
        '/use 邮箱|序号 — 切换当前操作的邮箱',
        '/unbind [邮箱|序号|all] — 解除当前、指定或全部绑定',
        '/delete [邮箱|序号] — 删除 Bot 创建且未归属网页账户的邮箱',
        '/mails [邮箱|序号] 或 /inbox — 查看指定邮箱最近邮件',
        '/code [邮箱|序号] — 获取指定邮箱最新验证码',
        '/ai [邮箱|序号] [邮件序号] — AI 总结；也可回复某条新邮件通知并发送 /ai',
        '/send [邮箱|序号] | 收件人 | 主题 | 正文 — 发送邮件',
        '/status [邮箱|序号] — 查看有效期和发信额度',
        '/admin — 查看 Bot 管理员状态',
        '/cleaninvalidaddress — 清理失效绑定',
        '/trash — 查看 30 天回收站',
        '/restore 地址或ID — 一键恢复删除项'
      ].join('\n'));
    }
    if (command === 'bind') return this.handleBind(chatId, userId, username, args);
    if (command === 'new') return this.handleNew(chatId, userId, username, args);
    if (command === 'inbox' || command === 'mails') return this.handleInbox(chatId, userId, args);
    if (command === 'address') return this.handleAddress(chatId, userId);
    if (command === 'use') return this.handleUse(chatId, userId, args);
    if (command === 'code') return this.handleCode(chatId, userId, args);
    if (command === 'ai') {
      if (this.activeManualSummaries >= 4) return this.send(chatId, 'AI 服务繁忙，请稍后再试。');
      const token = this.token;
      const expectedGeneration = currentRestoreGeneration();
      this.activeManualSummaries++;
      // The polling lease ends as soon as this update returns. Give detached
      // work its own lease and reject it if a restore ran before admission.
      void withLiveAccess(() => this.handleAi(chatId, userId, args, replyText, { token, botRevision, announce: true }), { expectedGeneration })
        .catch(() => console.warn('[telegram] 手动摘要任务未完成'))
        .finally(() => { this.activeManualSummaries--; });
      return;
    }
    if (command === 'send') return this.handleSend(chatId, userId, args);
    if (command === 'admin') return this.handleAdmin(chatId, userId);
    if (command === 'delete') return this.handleDelete(chatId, userId, args).catch((error) => this.send(chatId, `删除失败：${escapeHtml(error.message)}`));
    if (command === 'cleaninvalidaddress') return this.handleCleanInvalidAddress(chatId, userId).catch((error) => this.send(chatId, `清理失败：${escapeHtml(error.message)}`));
    if (command === 'trash') return this.handleTrash(chatId, userId).catch((error) => this.send(chatId, `读取回收站失败：${escapeHtml(error.message)}`));
    if (command === 'restore') return this.handleRestore(chatId, userId, username, args).catch((error) => this.send(chatId, `恢复失败：${escapeHtml(error.message)}`));
    if (command === 'unbind') return this.handleUnbind(chatId, userId, args);
    if (command === 'status') return this.handleStatus(chatId, userId, args);
    return this.send(chatId, '未知命令。输入 <code>/</code> 查看可用命令。');
  }

  async handleBind(chatId, userId, username, code) {
    if (!code) return this.send(chatId, '用法：/bind 绑定码');
    if (String(chatId) !== String(userId)) return this.send(chatId, '为保护绑定码，请在 Bot 私聊中绑定。');
    if (!this.allowCommand(`bind:${userId}`, 8, 10 * 60_000)) return this.send(chatId, '绑定尝试过于频繁，请稍后再试。');
    const mailbox = await transaction(async (client) => {
      await lockTelegramIssuance(client);
      const normalized = code.trim().toUpperCase();
      const { rows: [locked] } = await client.query(
        'SELECT id FROM mailboxes WHERE id=(SELECT mailbox_id FROM telegram_bind_codes WHERE code=$1) FOR UPDATE', [normalized]);
      if (!locked) return null;
      const { rows } = await client.query(
        `SELECT c.code,c.mailbox_id,c.created_by,m.address
           FROM telegram_bind_codes c
           JOIN mailboxes m ON m.id=c.mailbox_id
           JOIN domains d ON d.id=m.domain_id
          WHERE c.code=$1 AND m.id=$2 AND c.used_at IS NULL AND c.expires_at>now()
            AND (c.created_by IS NULL OR EXISTS (
              SELECT 1 FROM users u LEFT JOIN mailbox_members mm ON mm.user_id=u.id AND mm.mailbox_id=m.id
               WHERE u.id=c.created_by AND u.status='active'
                 AND (u.role='admin' OR m.owner_user_id=u.id OR mm.permission='manage')
            ))
            AND m.deleted_at IS NULL AND m.disabled=false
            AND (m.expires_at IS NULL OR m.expires_at>now()) AND d.status='active'
          FOR UPDATE OF c`,
        [normalized, locked.id]
      );
      if (!rows[0]) return null;
      await this.linkMailbox(userId, username, rows[0].mailbox_id, client, rows[0].created_by);
      await client.query('UPDATE telegram_bind_codes SET used_at=now() WHERE code=$1', [rows[0].code]);
      return rows[0];
    });
    if (!mailbox) return this.send(chatId, '绑定码无效、已过期，或对应邮箱当前不可用。');
    return this.send(chatId, `绑定成功：<code>${escapeHtml(mailbox.address)}</code>\n该邮箱已设为当前邮箱，之后的新邮件会自动转发到这里。`);
  }

  async handleAddress(chatId, userId) {
    const mailboxes = await this.linkedMailboxes(userId);
    if (!mailboxes.length) {
      return this.send(chatId, '尚未绑定邮箱。请在网页生成绑定码后发送 /bind 绑定码。');
    }
    const visible = mailboxes.slice(0, 20).map((mailbox, index) => this.formatMailboxLine(mailbox, index + 1, index === 0));
    if (mailboxes.length > visible.length) visible.push(`……另有 ${mailboxes.length - visible.length} 个邮箱，请在网页设置中管理。`);
    return this.send(chatId, [
      '<b>已绑定邮箱</b>',
      `共 ${mailboxes.length} 个，⭐ 为当前邮箱。`,
      '',
      ...visible,
      '',
      '使用 <code>/use 序号或邮箱地址</code> 切换当前邮箱。'
    ].join('\n'));
  }

  async handleUse(chatId, userId, args) {
    const selector = String(args || '').trim();
    if (!selector) return this.send(chatId, '用法：/use 邮箱地址或序号。发送 /address 查看全部绑定。');
    const selection = await this.resolveLinkedMailbox(userId, selector);
    if (!selection.mailbox) return this.send(chatId, this.mailboxSelectionFailure(selection));
    await query(
      'UPDATE telegram_links SET notify_enabled=true,updated_at=now() WHERE telegram_user_id=$1 AND mailbox_id=$2',
      [userId, selection.mailbox.id]
    );
    return this.send(chatId, `当前邮箱已切换为：<code>${escapeHtml(selection.mailbox.address)}</code>`);
  }

  async handleUnbind(chatId, userId, args) {
    const selector = String(args || '').trim();
    if (['all', '全部'].includes(selector.toLowerCase())) {
      const result = await query('DELETE FROM telegram_links WHERE telegram_user_id=$1', [userId]);
      return this.send(chatId, result.rowCount
        ? `已解除全部 ${result.rowCount} 个邮箱绑定。`
        : '当前没有可解除的邮箱绑定。');
    }
    const selection = await this.resolveLinkedMailbox(userId, selector);
    if (!selection.mailbox) return this.send(chatId, this.mailboxSelectionFailure(selection));
    await query(
      'DELETE FROM telegram_links WHERE telegram_user_id=$1 AND mailbox_id=$2',
      [userId, selection.mailbox.id]
    );
    const remaining = selection.total - 1;
    return this.send(chatId, `已解除绑定：<code>${escapeHtml(selection.mailbox.address)}</code>\n${remaining ? `剩余 ${remaining} 个绑定，可用 /use 切换。` : '当前没有其他邮箱绑定。'}`);
  }

  async handleStatus(chatId, userId, args) {
    const mailbox = await this.selectMailbox(chatId, userId, args);
    if (!mailbox) return;
    const [usage, dailyLimit] = await Promise.all([
      query('SELECT sent_count FROM outbound_usage WHERE mailbox_id=$1 AND day=CURRENT_DATE', [mailbox.id]),
      getSetting('outbound_daily_limit', 100)
    ]);
    const permissions = [
      mailbox.can_receive === false ? '不可收信' : '可收信',
      mailbox.can_send === false ? '不可发信' : '可发信',
      mailbox.notify_enabled === false ? '通知关闭' : '通知开启'
    ].join(' · ');
    return this.send(chatId, [
      `<b>邮箱状态</b> · <code>${escapeHtml(mailbox.address)}</code>`,
      `有效期：${mailbox.expires_at ? escapeHtml(new Date(mailbox.expires_at).toLocaleString('zh-CN')) : '永久有效'}`,
      `权限：${escapeHtml(permissions)}`,
      `今日发信：${Number(usage.rows[0]?.sent_count || 0)} / ${Number(dailyLimit)}`
    ].join('\n'));
  }

  async handleNew(chatId, userId, username, args) {
    const result = await transaction(async client => {
      const settings = await creationSettings(client, [
        'telegram_privileged_user_ids', 'telegram_default_mailbox_mode', 'telegram_default_ttl_hours', 'default_domain'
      ]);
      const policy = mailboxCreationPolicy(settings, {
        guest: !isTelegramPrivileged({ userId, privilegedUserIds: settings.telegram_privileged_user_ids })
      });
      if (!policy.enabled) {
        return { error: '管理员已关闭匿名邮箱创建。可通过 /bind 绑定已有邮箱。' };
      }
      const options = parseTelegramNewMailboxArgs(args, {
        defaultMode: policy.permanent ? settings.telegram_default_mailbox_mode : 'temporary',
        defaultTtlHours: settings.telegram_default_ttl_hours ?? policy.ttlHours
      });
      if (options.error) return { error: escapeHtml(options.error) };
      if (options.permanent && !policy.permanent) {
        return { error: '当前仅可创建临时邮箱，请指定有效期，例如 /new 12h。' };
      }

      if (!this.newMailboxAttempts.allow(userId)) return { error: '新建邮箱过于频繁，请稍后再试。' };

      const requestedLocal = options.prefix.toLowerCase();
      if (requestedLocal && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(requestedLocal)) {
        return { error: '前缀需以字母或数字开头，只能包含小写字母、数字、点、下划线或连字符，最长 64 位。' };
      }

      const domain = String(settings.default_domain ?? process.env.DEFAULT_DOMAIN ?? '').toLowerCase();
      if (!domain) return { error: '管理员尚未配置默认邮箱域名。' };
      const { rows: [activeDomain] } = await client.query(
        "SELECT id FROM domains WHERE lower(name)=$1 AND status='active' FOR SHARE", [domain]
      );
      if (!activeDomain) return { error: '创建失败：默认邮箱域名当前不可用。' };
      const password = randomToken(9);
      const passwordHash = await hashAddressPassword(password);
      const expiresAt = options.permanent ? null : new Date(Date.now() + options.ttlHours * 3600_000);
      const attempts = requestedLocal ? 1 : 12;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const local = requestedLocal || generateTelegramMailboxPrefix();
        const address = `${local}@${domain}`;
        const { rows: [created] } = await client.query(
          `INSERT INTO mailboxes(address,local_part,domain_id,password_hash,label,expires_at,can_send,can_receive,created_by_type,created_by_id)
           SELECT $1,$2,$3,$4,'Telegram',$5::timestamptz,$6,$7,'telegram',$8
           WHERE NOT EXISTS (SELECT 1 FROM aliases WHERE lower(address)=$1)
           ON CONFLICT DO NOTHING RETURNING id,address,expires_at,can_send,can_receive`,
          [address, local, activeDomain.id, passwordHash, expiresAt, policy.canSend, policy.canReceive, String(userId)]
        );
        if (!created) continue;
        await this.linkMailbox(userId, username, created.id, client);
        return { created, password, permanentAllowed: policy.permanent };
      }
      return { error: requestedLocal ? '该地址已存在，请换一个前缀。' : '随机地址连续冲突，请稍后重试或指定一个前缀。' };
    });

    if (result.error) return this.send(chatId, result.error);
    const { created, password, permanentAllowed } = result;
    const title = created.expires_at ? '临时邮箱' : '永久邮箱';
    return this.send(
      chatId,
      `${title}已创建：\n<code>${escapeHtml(created.address)}</code>\n密码：<code>${escapeHtml(password)}</code>\n到期：${created.expires_at ? escapeHtml(new Date(created.expires_at).toLocaleString('zh-CN')) : '永久有效'}\n之后可使用 /new [前缀] [${permanentAllowed ? '12h|7d|permanent' : '12h|7d'}] 指定有效期。`
    );
  }

  async handleInbox(chatId, userId, args) {
    const mailbox = await this.selectMailbox(chatId, userId, args);
    if (!mailbox) return;
    const { rows } = await query(
      "SELECT subject,from_address,verification_code,received_at FROM messages WHERE mailbox_id=$1 AND folder='inbox' ORDER BY received_at DESC LIMIT 5",
      [mailbox.id]
    );
    if (!rows.length) return this.send(chatId, `<code>${escapeHtml(mailbox.address)}</code> 的收件箱为空。`);
    const text = rows.map((row, i) => `${i + 1}. <b>${escapeHtml(row.subject)}</b>\n${escapeHtml(row.from_address)} · ${escapeHtml(new Date(row.received_at).toLocaleString('zh-CN'))}${row.verification_code ? `\n验证码 <code>${escapeHtml(row.verification_code)}</code>` : ''}`).join('\n\n');
    return this.send(chatId, `<b>${escapeHtml(mailbox.address)}</b>\n\n${text}`);
  }

  async handleCode(chatId, userId, args) {
    const mailbox = await this.selectMailbox(chatId, userId, args);
    if (!mailbox) return;
    const { rows } = await query("SELECT id,subject,text_body,html_body,verification_code FROM messages WHERE mailbox_id=$1 AND folder='inbox' ORDER BY received_at DESC LIMIT 20", [mailbox.id]);
    let latest = null;
    for (const row of rows) {
      const parsedCode = extractStoredVerificationCode(row.subject, row.text_body, row.html_body);
      if ((row.verification_code || null) !== (parsedCode || null)) {
        await query('UPDATE messages SET verification_code=$1 WHERE id=$2', [parsedCode, row.id]);
      }
      if (parsedCode) { latest = { ...row, verification_code: parsedCode }; break; }
    }
    return this.send(chatId, latest ? `验证码：<code>${escapeHtml(latest.verification_code)}</code>\n${escapeHtml(latest.subject)}` : '最近没有识别到验证码。');
  }

  replyMailReference(replyText = '') {
    const match = [...String(replyText || '').matchAll(/邮件编号[：:]\s*([a-f0-9]{8,36})/gi)].at(-1);
    return match ? match[1].toLowerCase() : '';
  }

  async manualAiSnapshot(chatId, userId, mailboxId, messageId, token, expectedGrant = null) {
    const { rows: [snapshot] } = await query(
      `SELECT msg.id,msg.mailbox_id,msg.from_address,msg.subject,msg.text_body,msg.html_body,msg.received_at,m.address,
              (SELECT jsonb_build_array(l.id,l.updated_at::text) FROM telegram_links l
                WHERE l.telegram_user_id=$4 AND l.mailbox_id=m.id AND l.verified_binding LIMIT 1) AS link_grant,
              (SELECT jsonb_build_array(value,updated_at::text) FROM settings WHERE key='telegram_global_chat_id') AS global_grant,
              (SELECT jsonb_object_agg(key,jsonb_build_array(value,updated_at::text)) FROM settings
                WHERE key IN ('telegram_enabled','telegram_token_enc','ai_enabled','ai_base_url','ai_model','ai_api_key_enc','ai_system_prompt')) AS settings
         FROM messages msg JOIN mailboxes m ON m.id=msg.mailbox_id JOIN domains d ON d.id=m.domain_id
        WHERE msg.id=$1 AND msg.mailbox_id=$2 AND msg.folder='inbox'
          AND m.deleted_at IS NULL AND NOT m.disabled AND d.status='active'
          AND (m.expires_at IS NULL OR m.expires_at>now())
          AND (EXISTS (SELECT 1 FROM telegram_links l WHERE l.telegram_user_id=$4 AND l.mailbox_id=m.id AND l.verified_binding)
               OR ($3::text=$4::text AND EXISTS (SELECT 1 FROM settings s WHERE s.key='telegram_global_chat_id' AND s.value=to_jsonb($3::text))))
        LIMIT 1`,
      [messageId, mailboxId, String(chatId), String(userId)]
    );
    if (!snapshot) return null;
    const link = snapshot.link_grant ? JSON.stringify(snapshot.link_grant) : '';
    const global = snapshot.global_grant?.[0] === String(chatId) ? JSON.stringify(snapshot.global_grant) : '';
    const grant = { link, global };
    if (expectedGrant && !((expectedGrant.link && expectedGrant.link === link) || (expectedGrant.global && expectedGrant.global === global))) return null;
    const botRevision = verifiedBotRevision(snapshot.settings, token);
    if (!botRevision) return null;
    const ai = snapshot.settings?.ai_enabled || [];
    const aiRevision = aiSettingsRevision(snapshot.settings);
    if (ai[0] !== true) return null;
    return { chatId: String(chatId), userId: String(userId), mailboxId, messageId, token, botRevision,
      aiRevision, grant, message: snapshot };
  }

  async manualAiSnapshotCurrent(initial) {
    const current = await this.manualAiSnapshot(initial.chatId, initial.userId, initial.mailboxId,
      initial.messageId, initial.token, initial.grant);
    return Boolean(current && current.botRevision === initial.botRevision && current.aiRevision === initial.aiRevision);
  }

  async sendManualAiText(initial, text) {
    for (const chunk of splitTelegramHtml(text)) {
      if (!await this.manualAiSnapshotCurrent(initial)) return false;
      await this.sendNotificationText(initial.token, initial.chatId, chunk);
    }
    return true;
  }

  async findAiReplyMail(chatId, userId, reference) {
    const { rows } = await query(
        `SELECT msg.id,msg.mailbox_id,msg.from_address,msg.subject,msg.text_body,msg.html_body,msg.received_at,m.address
         FROM messages msg JOIN mailboxes m ON m.id=msg.mailbox_id
         JOIN domains d ON d.id=m.domain_id
        WHERE msg.id::text LIKE $1 AND msg.folder='inbox'
          AND m.deleted_at IS NULL AND m.disabled=false AND d.status='active'
          AND (m.expires_at IS NULL OR m.expires_at>now())
        ORDER BY msg.received_at DESC LIMIT 2`,
      [`${reference}%`]
    );
    if (!rows.length) return { error: '没有找到这条通知对应的邮件，可能已被删除或邮箱已失效。' };
    if (rows.length > 1) return { error: '邮件编号不完整，请直接回复新邮件通知后再发送 /ai。' };
    const message = rows[0];
    // The creation allowlist does not grant access to other inboxes.
    const globalChatId = String(await getSetting('telegram_global_chat_id', ''));
    const privileged = globalChatId && String(userId) === globalChatId && String(chatId) === globalChatId;
    if (!privileged) {
      const link = await query(
        `SELECT 1 FROM telegram_links l
           JOIN mailboxes m ON m.id=l.mailbox_id
           JOIN domains d ON d.id=m.domain_id
          WHERE l.telegram_user_id=$1 AND l.verified_binding AND l.mailbox_id=$2
            AND m.deleted_at IS NULL AND m.disabled=false AND d.status='active'
            AND (m.expires_at IS NULL OR m.expires_at>now()) LIMIT 1`,
        [String(userId), message.mailbox_id]
      );
      if (!link.rows[0]) return { error: '这个邮箱没有绑定到当前 Telegram 账户，不能读取其邮件。' };
    }
    return { mailbox: { id: message.mailbox_id, address: message.address }, message };
  }

  async handleAi(chatId, userId, args, replyText = '', { token = this.token, botRevision = null, announce = false } = {}) {
    const tokens = String(args || '').trim().split(/\s+/).filter(Boolean);
    const directReference = tokens[0]?.match(/^(?:mail|id):([a-f0-9]{8,36})$/i)?.[1]?.toLowerCase() || '';
    const reference = directReference || this.replyMailReference(replyText);
    let mailbox;
    let messageId;
    if (reference) {
      const result = await this.findAiReplyMail(chatId, userId, reference);
      if (result.error) return this.send(chatId, result.error);
      mailbox = result.mailbox;
      messageId = result.message.id;
    } else {
      let mailboxSelector = '';
      let requestedMail = 1;
      if (tokens.length >= 2) {
        mailboxSelector = tokens[0];
        requestedMail = Number.parseInt(tokens[1], 10);
      } else if (tokens.length === 1) {
        if (tokens[0].startsWith('#') || tokens[0].includes('@')) mailboxSelector = tokens[0];
        else requestedMail = Number.parseInt(tokens[0], 10);
      }
      mailbox = await this.selectMailbox(chatId, userId, mailboxSelector);
      if (!mailbox) return;
      const mailIndex = Number.isFinite(requestedMail) ? Math.max(1, Math.min(20, requestedMail)) : 1;
      const { rows } = await query(
        `SELECT id FROM messages WHERE mailbox_id=$1 AND folder='inbox'
          ORDER BY received_at DESC LIMIT 1 OFFSET $2`,
        [mailbox.id, mailIndex - 1]
      );
      messageId = rows[0]?.id;
      if (!messageId) return this.send(chatId, mailIndex > 1 ? `没有找到第 ${mailIndex} 封最近邮件。` : '收件箱为空，暂时没有可以总结的邮件。');
    }

    const initial = await this.manualAiSnapshot(chatId, userId, mailbox.id, messageId, token);
    if (!initial || (botRevision && botRevision !== initial.botRevision)) return;
    const message = initial.message;
    if (announce && !await this.sendManualAiText(initial, '正在处理摘要请求，请稍候。')) return;

    try {
      const summary = telegramAiPlainText(await summarizeEmail(message, {
        authorize: () => this.manualAiSnapshotCurrent(initial)
      })).slice(0, 3200);
      return this.sendManualAiText(
        initial,
        `<b>AI 邮件总结</b> · <code>${escapeHtml(message.address)}</code>\n${AI_SUMMARY_NOTICE}\n<b>${escapeHtml(message.subject || '(无主题)')}</b>\n来自 ${escapeHtml(message.from_address || '未知')}\n\n${escapeHtml(summary || 'AI 没有返回可显示的内容。')}`
      );
    } catch (error) {
      if (error?.code === 'ai_access_revoked') return;
      if (await this.manualAiSnapshotCurrent(initial)) {
        return this.sendManualAiText(initial, 'AI 总结失败，请稍后重试。');
      }
    }
  }

  async handleTrash(chatId, userId) {
    const [mailboxResult, linkResult] = await Promise.all([
      query(
        `SELECT id,address,deleted_at,deleted_at + interval '30 days' AS restore_until
           FROM mailboxes
          WHERE deleted_by_type='telegram' AND deleted_by_id=$1
            AND created_by_type='telegram' AND created_by_id=$1 AND owner_user_id IS NULL
            AND deleted_at IS NOT NULL AND deleted_at > now() - interval '30 days'
          ORDER BY deleted_at DESC LIMIT 10`,
        [userId]
      ),
      query(
        `SELECT id,address,reason,deleted_at,restore_until
           FROM telegram_link_trash
          WHERE telegram_user_id=$1 AND verified_binding AND restored_at IS NULL AND restore_until > now()
          ORDER BY deleted_at DESC LIMIT 10`,
        [userId]
      )
    ]);
    if (!mailboxResult.rows.length && !linkResult.rows.length) {
      return this.send(chatId, '回收站为空。Telegram 删除的邮箱和清理的失效绑定会保留 30 天。');
    }
    const sections = [];
    if (mailboxResult.rows.length) {
      sections.push(`<b>已删除邮箱</b>\n${mailboxResult.rows.map((row) => `• <code>${escapeHtml(row.address)}</code>\n  ID <code>${escapeHtml(row.id.slice(0, 8))}</code> · 可恢复至 ${escapeHtml(new Date(row.restore_until).toLocaleDateString('zh-CN'))}`).join('\n')}`);
    }
    if (linkResult.rows.length) {
      sections.push(`<b>已清理的失效绑定</b>\n${linkResult.rows.map((row) => `• <code>${escapeHtml(row.address)}</code>\n  ID <code>${escapeHtml(row.id.slice(0, 8))}</code> · ${escapeHtml(row.reason || '绑定已失效')}`).join('\n')}`);
    }
    return this.send(chatId, `${sections.join('\n\n')}\n\n使用 <code>/restore 地址或ID</code> 恢复。`);
  }

  async handleRestore(chatId, userId, username, args) {
    const key = String(args || '').trim().toLowerCase();
    if (!key) return this.send(chatId, '用法：/restore 邮箱地址或回收站 ID');
    // Only allow exact IDs or 8-character hexadecimal prefixes. Passing user input
    // straight into LIKE would let "%" or "_" match unintended rows.
    const idKey = /^[0-9a-f]{8}$/i.test(key) ? key : null;
    const result = await transaction(async (client) => {
      await lockTelegramIssuance(client);
      const mailboxMatch = await client.query(
        `SELECT m.id,m.address,m.domain_id,d.status AS domain_status
           FROM mailboxes m JOIN domains d ON d.id=m.domain_id
          WHERE m.deleted_by_type='telegram' AND m.deleted_by_id=$1
            AND m.created_by_type='telegram' AND m.created_by_id=$1 AND m.owner_user_id IS NULL
            AND m.deleted_at IS NOT NULL AND m.deleted_at > now() - interval '30 days'
            AND (lower(m.address)=lower($2) OR ($3::text IS NOT NULL AND (m.id::text=$3 OR left(m.id::text,8)=$3)))
          ORDER BY m.deleted_at DESC LIMIT 1 FOR UPDATE OF m`,
        [userId, key, idKey]
      );
      if (mailboxMatch.rows[0]) {
        const mailbox = mailboxMatch.rows[0];
        if (mailbox.domain_status !== 'active') throw new Error('邮箱域名当前不可用，暂时不能恢复');
        const conflict = await client.query(
          'SELECT 1 FROM mailboxes WHERE lower(address)=lower($1) AND deleted_at IS NULL LIMIT 1',
          [mailbox.address]
        );
        if (conflict.rows[0]) throw new Error('该地址已被重新创建，不能恢复旧邮箱');
        const restored = await client.query(
          `UPDATE mailboxes SET deleted_at=NULL,disabled=false,deleted_reason='',deleted_by_type='',deleted_by_id='',updated_at=now()
            WHERE id=$1 RETURNING id,address`,
          [mailbox.id]
        );
        await this.linkMailbox(userId, username, mailbox.id, client);
        return restored.rows[0];
      }
      // Lock only the mailbox first. After any wait, re-read the exact grant
      // and its issuer in a fresh READ COMMITTED snapshot before restoring it.
      const { rows: [candidate] } = await client.query(
        `SELECT t.id,m.id AS mailbox_id FROM telegram_link_trash t JOIN mailboxes m ON m.id=t.mailbox_id
          WHERE t.telegram_user_id=$1 AND t.verified_binding AND t.restored_at IS NULL AND t.restore_until > now()
            AND (lower(t.address)=lower($2) OR ($3::text IS NOT NULL AND left(t.id::text,8)=$3))
          ORDER BY t.deleted_at DESC LIMIT 1 FOR UPDATE OF m`,
        [userId, key, idKey]
      );
      if (!candidate) throw new Error('没有找到可恢复的邮箱或失效绑定');
      const { rows: [item] } = await client.query(
        `SELECT t.id,t.mailbox_id,t.created_by,t.address,m.deleted_at,m.disabled,m.expires_at,d.status AS domain_status
           FROM telegram_link_trash t JOIN mailboxes m ON m.id=t.mailbox_id
           JOIN domains d ON d.id=m.domain_id
          WHERE t.id=$1 AND t.mailbox_id=$2 AND t.telegram_user_id=$3 AND t.verified_binding
            AND t.restored_at IS NULL AND t.restore_until > clock_timestamp()
            AND (t.created_by IS NULL OR EXISTS (
              SELECT 1 FROM users u LEFT JOIN mailbox_members mm ON mm.user_id=u.id AND mm.mailbox_id=m.id
               WHERE u.id=t.created_by AND u.status='active'
                 AND (u.role='admin' OR m.owner_user_id=u.id OR mm.permission='manage')
            )) FOR UPDATE OF t`,
        [candidate.id, candidate.mailbox_id, userId]
      );
      if (!item) throw new Error('没有找到可恢复的邮箱或失效绑定');
      if (!item.mailbox_id || item.deleted_at || item.disabled || (item.expires_at && new Date(item.expires_at) <= new Date()) || item.domain_status !== 'active') {
        throw new Error('该绑定对应的邮箱仍然失效，请先在网页或管理后台恢复邮箱');
      }
      await client.query('UPDATE telegram_link_trash SET restored_at=now() WHERE id=$1', [item.id]);
      await this.linkMailbox(userId, username, item.mailbox_id, client, item.created_by);
      return { id: item.id, address: item.address };
    });
    return this.send(chatId, `已恢复：<code>${escapeHtml(result.address)}</code>`);
  }

  async handleDelete(chatId, userId, args) {
    const mailbox = await this.selectMailbox(chatId, userId, args);
    if (!mailbox) return;
    if (mailbox.owner_user_id || mailbox.created_by_type !== 'telegram' || String(mailbox.created_by_id) !== String(userId)) {
      return this.send(chatId, '该邮箱不属于当前 Telegram 创建者，为防止误删，请由创建者或管理员操作。');
    }
    await transaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE mailboxes
            SET deleted_at=now(),disabled=true,deleted_reason='telegram_delete',
                deleted_by_type='telegram',deleted_by_id=$2,updated_at=now()
          WHERE id=$1 AND deleted_at IS NULL AND owner_user_id IS NULL
            AND created_by_type='telegram' AND created_by_id=$2
          RETURNING id,address`,
        [mailbox.id, userId]
      );
      if (!rows[0]) throw new Error('邮箱状态已变化，请稍后重试');
      await client.query('UPDATE domains SET catch_all_mailbox_id=NULL,updated_at=now() WHERE catch_all_mailbox_id=$1', [mailbox.id]);
      await revokeMailboxClients(client, mailbox.id);
    });
    return this.send(chatId, `邮箱已移入回收站：<code>${escapeHtml(mailbox.address)}</code>\n30 天内可发送 /restore ${escapeHtml(mailbox.address)} 恢复。`);
  }

  async handleCleanInvalidAddress(chatId, userId) {
    const cleaned = await transaction(async (client) => {
      await lockTelegramIssuance(client);
      const { rows } = await client.query(
        `SELECT l.id,l.created_by,l.telegram_username,l.mailbox_id,m.address,m.deleted_at,m.disabled,m.expires_at,d.status AS domain_status
           FROM telegram_links l JOIN mailboxes m ON m.id=l.mailbox_id JOIN domains d ON d.id=m.domain_id
          WHERE l.telegram_user_id=$1 AND l.verified_binding
          ORDER BY m.id FOR UPDATE OF m,l`,
        [userId]
      );
      const invalid = rows.filter((row) => row.deleted_at || row.disabled || (row.expires_at && new Date(row.expires_at) <= new Date()) || row.domain_status !== 'active');
      for (const row of invalid) {
        const reason = row.deleted_at ? '邮箱已删除' : row.disabled ? '邮箱已停用' : (row.expires_at && new Date(row.expires_at) <= new Date()) ? '邮箱已过期' : '邮箱域名不可用';
        await client.query(
          `INSERT INTO telegram_link_trash(telegram_user_id,telegram_username,mailbox_id,address,reason,created_by)
           VALUES($1,$2,$3,$4,$5,$6)`,
          [userId, row.telegram_username || '', row.mailbox_id, row.address, reason, row.created_by]
        );
        await client.query('DELETE FROM telegram_links WHERE id=$1', [row.id]);
      }
      return { count: invalid.length, total: rows.length, addresses: invalid.map((row) => row.address) };
    });
    if (!cleaned.count) return this.send(chatId, `没有发现失效绑定（当前共 ${cleaned.total} 个绑定）。`);
    return this.send(
      chatId,
      `已清理 ${cleaned.count} 个失效绑定：\n${cleaned.addresses.slice(0, 10).map((address) => `• <code>${escapeHtml(address)}</code>`).join('\n')}\n\n记录已移入回收站，30 天内可用 /trash 查看并通过 /restore 恢复。`
    );
  }

  async handleAdmin(chatId, userId) {
    const global = String(await getSetting('telegram_global_chat_id', ''));
    const canCreate = isTelegramPrivileged({ userId, privilegedUserIds: await getSetting('telegram_privileged_user_ids', []) });
    return this.send(chatId, `<b>Bot 权限</b>\n全局通知：${global && global === String(chatId) ? '当前会话接收' : '当前会话不接收'}。\n绕过匿名创建限制：${canCreate ? '当前用户已获授权' : '当前用户未获授权'}。`);
  }

  async handleSend(chatId, userId, args) {
    const raw = String(args || '').trim();
    if (!raw) return this.send(chatId, '用法：/send 收件人|主题|正文，或 /send #2 | 收件人|主题|正文');
    const segments = raw.split('|');
    let mailboxSelector = '';
    const candidate = String(segments[0] || '').trim();
    if (segments.length >= 3 && /^#?\d+$/.test(candidate)) {
      mailboxSelector = candidate;
      segments.shift();
    } else if (segments.length >= 4) {
      const selected = await this.resolveLinkedMailbox(userId, candidate);
      if (selected.mailbox) {
        mailboxSelector = candidate;
        segments.shift();
      }
    }
    const mailbox = await this.selectMailbox(chatId, userId, mailboxSelector);
    if (!mailbox) return;
    if (!(await getSetting('outbound_enabled', true))) return this.send(chatId, '管理员已关闭发信功能。');
    const [toPart, subjectPart, ...bodyParts] = segments;
    const to = parseAddressList(toPart);
    if (!to.length) return this.send(chatId, '用法：/send 收件人|主题|正文，或 /send #2 | 收件人|主题|正文');
    if (to.length > 20) return this.send(chatId, '单封邮件最多允许 20 位收件人。');
    const subject = (subjectPart || '').trim().slice(0, 500);
    const body = bodyParts.join('|').trim().slice(0, 200000);
    if (!subject && !body) return this.send(chatId, '邮件主题和正文不能同时为空。');
    try {
      await assertMailboxCanSend(mailbox.id);
      const sent = await transaction(async (client) => {
        const { rows } = await client.query('SELECT d.name AS domain FROM mailboxes m JOIN domains d ON d.id=m.domain_id WHERE m.id=$1', [mailbox.id]);
        const messageId = `<${randomToken(18)}@${rows[0].domain}>`;
        const enqueue = await reserveOutbound(client, mailbox.id);
        const created = await client.query(
          `INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,subject,text_body,status,message_id)
           VALUES($1,$2,$3::jsonb,$4,$5,'queued',$6) RETURNING id`,
          [mailbox.id, mailbox.address, JSON.stringify(to), subject, body, messageId]
        );
        await enqueue(created.rows[0].id);
        return created.rows[0];
      });
      return this.send(chatId, `已进入发件队列：<code>${escapeHtml(to.join(', '))}</code>\n编号：<code>${escapeHtml(String(sent.id).slice(0, 8))}</code>`);
    } catch (error) {
      return this.send(chatId, `发信失败：${escapeHtml(error.message)}`);
    }
  }

  async notifyOutbound(item, failed) {
    if (!item?.mailboxId) return;
    const initial = await this.currentNotificationTargets(item.mailboxId);
    if (!initial?.targets.size) return;
    const recipients = Array.isArray(item.to) ? item.to.join(', ') : '';
    const text = failed
      ? `<b>发信失败</b>\n收件人：${escapeHtml(recipients)}\n主题：${escapeHtml(item.subject || '(无主题)')}\n原因：${escapeHtml(String(item.error || '').slice(0, 500))}`
      : `<b>邮件已发出</b>\n收件人：${escapeHtml(recipients)}\n主题：${escapeHtml(item.subject || '(无主题)')}`;
    const chunks = splitTelegramHtml(text);
    for (const target of initial.targets.values()) {
      let matched = target;
      try {
        for (const chunk of chunks) {
          const current = await this.currentNotificationTargets(item.mailboxId);
          if (current?.botRevision !== initial.botRevision) return;
          matched = matchingNotificationTarget(current, initial.botRevision, matched);
          if (!matched) break;
          await this.sendNotificationText(current.token, target.chatId, chunk);
        }
      } catch { console.warn('[telegram] 发信结果通知失败'); }
    }
  }

  async syncCommandMenu(token) {
    try {
      if (!this.botName) {
        const me = await this.api('getMe');
        if (token !== this.token) return;
        this.botName = me.username || '';
        await setSetting('telegram_bot_username', this.botName).catch(() => console.warn('[telegram] 无法保存 Bot 用户名'));
        if (token !== this.token) return;
        console.log(`[telegram] Bot 已连接 @${this.botName}`);
      }
      await this.api('setMyCommands', { commands: TELEGRAM_COMMANDS });
      if (token !== this.token) return;
      this.commandsSynced = true;
      console.log('[telegram] 命令菜单已同步');
    } catch {
      console.warn('[telegram] 命令菜单同步失败，稍后重试（不影响接收命令）');
    }
  }

  async claimUpdate(token, id) {
    if (!Number.isSafeInteger(id)) return false;
    if (Date.now() >= (this.nextUpdatePrune || 0)) {
      this.nextUpdatePrune = Date.now() + 60 * 60_000;
      await query("DELETE FROM telegram_processed_updates WHERE claimed_at < now() - interval '7 days'")
        .catch(() => console.warn('[telegram] 未能清理旧更新记录'));
    }
    const { rowCount } = await query(`INSERT INTO telegram_processed_updates(bot_fingerprint,update_id)
      VALUES ($1,$2) ON CONFLICT DO NOTHING`, [sha256(token.split(':')[0]), id]);
    return rowCount === 1;
  }

  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const { token, revision } = await this.pollingConfig();
      if (token !== this.token) {
        this.token = token;
        this.offset = 0;
        this.botName = '';
        this.pollingState = 'waiting';
        this.commandsSynced = false;
        this.nextMenuSync = 0;
      }
      if (!token || !revision) return;
      if (!this.commandsSynced && Date.now() >= this.nextMenuSync) {
        this.nextMenuSync = Date.now() + 120_000;
        void this.syncCommandMenu(token);
      }
      const updates = await this.api('getUpdates', { offset: this.offset, timeout: 20, allowed_updates: ['message', 'edited_message'] });
      this.pollingState = 'receiving';
      let stale = false;
      for (const update of updates) {
        // Claim before executing side effects. A crash may drop this update,
        // but does not replay a completed send/delete on the next boot.
        const claimed = await this.claimUpdate(token, update.update_id);
        this.offset = update.update_id + 1;
        // Consume stale updates too: a later re-enable of this same bot must
        // not replay a batch received under a revoked configuration.
        if (!claimed || stale) continue;
        if ((await this.pollingConfig()).revision !== revision) {
          this.pollingState = 'waiting';
          stale = true;
          continue;
        }
        await this.handleUpdate(update, revision).catch((error) => console.warn('[telegram] 命令失败', error.message));
      }
    } catch (error) {
      const state = ['webhook_active', 'polling_conflict', 'token_invalid'].includes(error.code) ? error.code : 'unavailable';
      if (this.pollingState !== state) console.warn('[telegram] 接收命令失败：', state);
      this.pollingState = state;
    } finally { this.busy = false; }
  }

  start() {
    if (this.timer) return;
    eventBus.on('message:new', (item) => {
      withLiveAccess(() => this.notifyNewMessage(item), { expectedGeneration: currentRestoreGeneration() }).catch(() => console.warn('[telegram] 新邮件通知失败'));
    });
    eventBus.on('outbound:sent', (item) => withLiveAccess(() => this.notifyOutbound(item, false), { expectedGeneration: currentRestoreGeneration() }).catch(() => {}));
    eventBus.on('outbound:failed', (item) => withLiveAccess(() => this.notifyOutbound(item, true), { expectedGeneration: currentRestoreGeneration() }).catch(() => {}));
    const tick = () => { if (!this.busy) withLiveAccess(() => this.poll()).catch(() => {}); };
    this.timer = setInterval(tick, 2500);
    this.timer.unref?.();
    tick();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
