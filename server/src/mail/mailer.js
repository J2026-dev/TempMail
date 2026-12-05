import dns from 'node:dns/promises';
import net from 'node:net';
import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { query } from '../db.js';
import { decryptSecret } from '../security.js';
import { parseAndStoreMail } from './parser.js';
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

async function resolvePublicAddress(host) {
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error('目标邮件服务器地址不允许投递');
    return host;
  }
  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => isBlockedIp(item.address))) throw new Error('目标邮件服务器解析到受限地址');
  return addresses[0].address;
}

export async function resolveMailExchangers(domain) {
  const name = String(domain || '').toLowerCase().replace(/\.$/, '');
  if (!name || net.isIP(name) || BLOCKED_SUFFIXES.some((suffix) => name.endsWith(suffix)) || name === 'localhost') {
    throw new Error('目标邮件域名不允许投递');
  }
  let records = [];
  try { records = await dns.resolveMx(name); }
  catch (error) { if (error.code !== 'ENOTFOUND' && error.code !== 'ENODATA') throw error; }
  let hosts;
  if (records.length) {
    hosts = records.sort((a, b) => a.priority - b.priority).map((row) => row.exchange.replace(/\.$/, '')).filter((host) => host && !net.isIP(host));
  } else {
    hosts = [name];
  }
  if (!hosts.length) throw new Error('收件域名没有可用的 MX 记录');
  const resolved = [];
  for (const host of hosts) resolved.push({ host, address: await resolvePublicAddress(host) });
  return resolved;
}

function messagePayload(sent, attachments) {
  return {
    from: { name: sent.mailbox_label || '', address: sent.from_address },
    to: sent.to_addresses,
    cc: sent.cc_addresses?.length ? sent.cc_addresses : undefined,
    bcc: sent.bcc_addresses?.length ? sent.bcc_addresses : undefined,
    subject: sent.subject,
    text: sent.text_body || undefined,
    html: sent.html_body || undefined,
    replyTo: sent.reply_to || undefined,
    messageId: sent.message_id || undefined,
    headers: { 'X-Mailer': 'Temp Mail Self-hosted' },
    attachments: attachments.map((a) => ({ filename: a.filename, content: a.data, contentType: a.content_type, cid: a.content_id || undefined }))
  };
}

async function deliverLocal(sent, recipients, attachments) {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  const result = await transport.sendMail({ ...messagePayload(sent, attachments), envelope: { from: sent.from_address, to: recipients } });
  await parseAndStoreMail(result.message, recipients, { mailFrom: sent.from_address });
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
  sent, domain, attachments = [], skipDomains = new Set(),
  onDomainDelivered = null, onDomainFailed = null
}) {
  const recipients = [...(sent.to_addresses || []), ...(sent.cc_addresses || []), ...(sent.bcc_addresses || [])]
    .map(normalizeEmail).filter(Boolean);
  if (!recipients.length) throw new Error('收件人地址无效');
  const { rows: localDomains } = await query("SELECT lower(name) AS name FROM domains WHERE status='active'");
  const local = new Set(localDomains.map((row) => row.name));
  const groups = new Map();
  const localRecipients = [];
  for (const recipient of recipients) {
    const recipientDomain = recipient.split('@').pop();
    if (local.has(recipientDomain)) localRecipients.push(recipient);
    else {
      if (!groups.has(recipientDomain)) groups.set(recipientDomain, []);
      groups.get(recipientDomain).push(recipient);
    }
  }
  if (localRecipients.length && !skipDomains.has('__local__')) {
    try {
      await deliverLocal(sent, localRecipients, attachments);
      await notifyDomain(onDomainDelivered, '__local__', { local: true, recipients: localRecipients });
    } catch (error) {
      await notifyDomain(onDomainFailed, '__local__', error);
      throw new Error(`本地投递: ${error.message}`);
    }
  }
  const dkim = domain?.dkim_private_key_enc ? {
    domainName: domain.name,
    keySelector: domain.dkim_selector || 'tempmail',
    privateKey: decryptSecret(domain.dkim_private_key_enc)
  } : undefined;
  const delivered = [];
  for (const [recipientDomain, envelopeRecipients] of groups) {
    if (skipDomains.has(recipientDomain)) continue;
    try {
      const mxHosts = await resolveMailExchangers(recipientDomain);
      let lastError;
      let completed = false;
      for (const target of mxHosts) {
        try {
          const transporter = nodemailer.createTransport({
            host: target.address,
            port: 25,
            secure: false,
            name: config.smtpHostname || (config.mailDomain ? `mail.${config.mailDomain}` : config.defaultDomain) || 'tempmail.local',
            connectionTimeout: 15000,
            greetingTimeout: 15000,
            socketTimeout: 30000,
            dkim,
            tls: { servername: target.host, rejectUnauthorized: config.smtpTlsRejectUnauthorized }
          });
          const info = await transporter.sendMail({
            ...messagePayload(sent, attachments),
            envelope: { from: sent.from_address, to: envelopeRecipients }
          });
          delivered.push({
            host: target.host,
            address: target.address,
            recipients: envelopeRecipients,
            response: info.response,
            messageId: info.messageId
          });
          await notifyDomain(onDomainDelivered, recipientDomain, {
            host: target.host,
            address: target.address,
            recipients: envelopeRecipients
          });
          completed = true;
          break;
        } catch (error) {
          lastError = error;
          console.warn(`[outbound] ${target.host} (${target.address}) 投递失败: ${error.message}`);
        }
      }
      if (!completed) throw new Error(`${recipientDomain}: ${lastError?.message || '没有可用的 MX'}`);
    } catch (error) {
      await notifyDomain(onDomainFailed, recipientDomain, error);
      throw error;
    }
  }
  return { localRecipients, delivered };
}
