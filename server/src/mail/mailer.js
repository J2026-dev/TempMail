import { assertMimeSize, assertOutboundAttachments } from './limits.js';
import dns from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { query } from '../db.js';
import { decryptSecret } from '../security.js';
import { deliverReceivedMail } from './parser.js';
import { isBlockedIp } from '../net-utils.js';

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const BLOCKED_SUFFIXES = ['.local', '.localhost', '.internal', '.invalid', '.example', '.test'];

export function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return EMAIL_RE.test(email) && email.length <= 320 ? email : null;
}

export function parseAddressList(value) {
  const items = Array.isArray(value) ? value : String(value || '').split(/[,;\n]/);
  const unique = [];
  for (const item of items) {
    const email = normalizeEmail(item);
    if (email && !unique.includes(email)) unique.push(email);
  }
  return unique;
}

async function resolvePublicAddresses(host) {
  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => isBlockedIp(item.address))) throw new Error('目标邮件服务器解析到受限地址');
  return [...new Set(addresses.map(item => item.address))];
}

async function boundedLookup(lookup, signal) {
  signal.throwIfAborted();
  let handle;
  try {
    return await Promise.race([lookup, new Promise((_, reject) => {
      handle = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally { handle?.[Symbol.dispose](); }
}

export async function resolveMailExchangers(domain, signal = AbortSignal.timeout(30_000)) {
  const name = String(domain || '').toLowerCase().replace(/\.$/, '');
  if (!name || net.isIP(name) || BLOCKED_SUFFIXES.some((suffix) => name.endsWith(suffix)) || name === 'localhost') {
    throw new Error('目标邮件域名不允许投递');
  }
  signal.throwIfAborted();
  let records = [];
  try { records = await boundedLookup(dns.resolveMx(name), signal); }
  catch (error) { if (error.code !== 'ENODATA') throw error; }
  let hosts;
  if (records.length) {
    hosts = records.sort((a, b) => a.priority - b.priority).map((row) => row.exchange.toLowerCase().replace(/\.$/, '')).filter((host) => host && !net.isIP(host));
  } else {
    hosts = [name];
  }
  if (!hosts.length) throw new Error('收件域名没有可用的 MX 记录');
  // A broken backup MX must not cancel an otherwise usable route. Keep the
  // existing ten-target budget and reserve one attempt for each valid host.
  const candidates = [...new Set(hosts)].slice(0, 10);
  signal.throwIfAborted();
  const results = await boundedLookup(Promise.allSettled(candidates.map(resolvePublicAddresses)), signal);
  signal.throwIfAborted();
  const usable = results.filter(item => item.status === 'fulfilled').length;
  if (!usable) throw results[0].reason;
  let extra = 10 - usable;
  const resolved = [];
  for (const [i, item] of results.entries()) {
    if (item.status !== 'fulfilled') continue;
    const addresses = item.value.slice(0, 1 + extra);
    extra -= addresses.length - 1;
    for (const address of addresses) resolved.push({ host: candidates[i], address });
  }
  return resolved;
}

function messagePayload(sent, attachments) {
  return {
    from: { name: sent.mailbox_label || '', address: sent.from_address },
    to: sent.to_addresses,
    cc: sent.cc_addresses?.length ? sent.cc_addresses : undefined,
    // Bcc belongs exclusively in the SMTP envelope. Stream transport otherwise
    // retains Bcc in generated MIME, including local deliveries.
    subject: sent.subject,
    text: sent.text_body || undefined,
    html: sent.html_body || undefined,
    replyTo: sent.reply_to || undefined,
    messageId: sent.message_id || undefined,
    headers: { 'X-Mailer': 'Temp Mail Self-hosted' },
    attachments: attachments.map((a) => ({ filename: a.filename, content: a.data, contentType: a.content_type, cid: a.content_id || undefined }))
  };
}

export async function renderOutboundMime(sent, attachments, dkim) {
  assertOutboundAttachments(attachments);
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows', disableFileAccess: true, disableUrlAccess: true, dkim });
  const { message } = await transport.sendMail(messagePayload(sent, attachments));
  await assertMimeSize(message.length);
  return message;
}

async function deliverLocal(sent, recipients, raw, onAccepted) {
  const { missing } = await deliverReceivedMail(raw, recipients, { mailFrom: sent.from_address }, onAccepted);
  if (missing.length) throw new Error(`本地收件地址不存在：${missing.join(', ')}`);
}

export function splitAcceptedRecipients(pending, accepted) {
  const addresses = new Set((accepted || []).map(normalizeEmail));
  return { accepted: pending.filter((email) => addresses.has(email)), remaining: pending.filter((email) => !addresses.has(email)) };
}

export class OutboundCheckpointUncertainError extends Error {
  constructor(recipients, cause) {
    super('收件方已接受邮件，但投递检查点写入失败', { cause });
    this.name = 'OutboundCheckpointUncertainError';
    this.code = 'outbound_checkpoint_uncertain';
    this.acceptedRecipients = [...new Set(recipients || [])];
  }
}

async function persistAcceptedRecipients(callback, recipients) {
  if (!callback || !recipients.length) return;
  try {
    await callback(recipients);
  } catch (error) {
    // SMTP has already accepted these recipients. Retrying the whole queue
    // entry would be an unsafe duplicate, so surface an explicit manual-review
    // state instead of converting the checkpoint failure into a retry.
    throw new OutboundCheckpointUncertainError(recipients, error);
  }
}

async function notifyDomain(callback, domain, value) {
  if (!callback) return;
  try {
    await callback(domain, value);
  } catch (error) {
    console.error(`[outbound] 记录 ${domain} 投递状态失败: ${error.message}`);
  }
}

export async function deliverMessage({
  sent, domain, attachments = [], skipDomains = new Set(), skipRecipients = new Set(), onRecipientsDelivered = null,
  onDomainDelivered = null, onDomainFailed = null
}) {
  const signal = AbortSignal.timeout(180_000);
  const recipients = [...(sent.to_addresses || []), ...(sent.cc_addresses || []), ...(sent.bcc_addresses || [])]
    .map(normalizeEmail).filter(Boolean);
  if (!recipients.length) throw new Error('收件人地址无效');
  if (new Set(recipients).size > 20) throw new Error('单封邮件最多允许 20 位收件人');
  const { rows: localDomains } = await query("SELECT lower(name) AS name FROM domains WHERE status='active'");
  const local = new Set(localDomains.map((row) => row.name));
  const groups = new Map();
  const localRecipients = [];
  for (const recipient of new Set(recipients)) {
    if (skipRecipients.has(recipient)) continue;
    const recipientDomain = recipient.split('@').pop();
    if (local.has(recipientDomain)) localRecipients.push(recipient);
    else {
      if (!groups.has(recipientDomain)) groups.set(recipientDomain, []);
      groups.get(recipientDomain).push(recipient);
    }
  }
  const dkim = domain?.dkim_private_key_enc ? {
    domainName: domain.name,
    keySelector: domain.dkim_selector || 'tempmail',
    privateKey: decryptSecret(domain.dkim_private_key_enc)
  } : undefined;
  const raw = await renderOutboundMime(sent, attachments, dkim);
  const failures = [];
  if (localRecipients.length && !skipDomains.has('__local__')) {
    try {
      await deliverLocal(sent, localRecipients, raw, (accepted) => persistAcceptedRecipients(onRecipientsDelivered, accepted));
      await notifyDomain(onDomainDelivered, '__local__', { local: true, recipients: localRecipients });
    } catch (error) {
      if (error.code === 'outbound_checkpoint_uncertain') throw error;
      await notifyDomain(onDomainFailed, '__local__', error);
      failures.push(`本地投递: ${error.message}`);
    }
  }

  const delivered = [];
  for (const [recipientDomain, envelopeRecipients] of groups) {
    signal.throwIfAborted();
    if (skipDomains.has(recipientDomain)) continue;
    try {
      await assertMimeSize(raw.length);
      const mxHosts = await resolveMailExchangers(recipientDomain, signal);
      let lastError;
      let pending = envelopeRecipients;
      for (const target of mxHosts) {
        signal.throwIfAborted();
        let info;
        try {
          const transporter = nodemailer.createTransport({
            host: target.address,
            port: 25,
            secure: false, // Port 25 starts with EHLO, then must upgrade before MAIL FROM.
            requireTLS: true,
            opportunisticTLS: false,
            name: config.smtpHostname || (config.mailDomain ? `mail.${config.mailDomain}` : config.defaultDomain) || 'tempmail.local',
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 30000,
            disableFileAccess: true,
            disableUrlAccess: true,
            tls: { servername: target.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' }
          });
          info = await transporter.sendMail({
            signal,
            raw,
            envelope: { from: sent.from_address, to: pending }
          });
        } catch (error) {
          lastError = error;
          console.warn(`[outbound] ${target.host} (${target.address}) 投递失败: ${error.message}`);
          continue;
        }
        const { accepted, remaining } = splitAcceptedRecipients(pending, info.accepted);
        pending = remaining;
        if (accepted.length) {
          // Do not fall through to another MX if saving the checkpoint fails.
          await persistAcceptedRecipients(onRecipientsDelivered, accepted);
          delivered.push({ host: target.host, address: target.address, recipients: accepted, response: info.response, messageId: info.messageId });
        }
        if (!pending.length) {
          await notifyDomain(onDomainDelivered, recipientDomain, { host: target.host, address: target.address, recipients: envelopeRecipients });
          break;
        }
        lastError = new Error(`未被目标服务器接受：${pending.join(', ')}`);
      }
      if (pending.length) throw new Error(`${recipientDomain}: ${lastError?.message || '没有可用的 MX'}`);
    } catch (error) {
      if (error.code === 'outbound_checkpoint_uncertain') throw error;
      await notifyDomain(onDomainFailed, recipientDomain, error);
      failures.push(error.message);
    }
  }
  if (failures.length) throw new Error(failures.join('；'));
  return { localRecipients, delivered };
}
