import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { config } from '../config.js';
import { getSetting } from '../settings.js';

const SPAM_ACTIONS = new Set(['reject', 'add header', 'rewrite subject']);
const AUTH_FAILURE = /^(?:DMARC_POLICY_(?:REJECT|QUARANTINE)|(?:R_)?SPF_FAIL|R_DKIM_REJECT)$/;
const BLACKLIST = /^(?:RBL_SPAMHAUS(?:_ZEN)?|RBL_BARRACUDA|RECEIVED_SPAMHAUS(?:_ZEN)?|RECEIVED_SPAMHAUS_(?:SBL|XBL|PBL))$/;
const AUTH = { spf: /^(?:(?:R_)?SPF_)/, dkim: /^(?:R_DKIM_|DKIM_)/, dmarc: /^DMARC_/ };
const HEADER_VALUE = /^[\x20-\x7e]*$/;
const SYMBOL_NAME = /^[A-Z0-9_]{1,120}$/;

// Per-process observations, not a probe. Keep only bounded, non-message data.
let lastCheck = null;
let failures = 0;
let lastWarning = 0;
export function scannerStatus() {
  const enabled = Boolean(config.rspamdUrl);
  return {
    state: !enabled ? 'disabled' : !lastCheck ? 'unknown' : failures ? 'unavailable' : 'checked',
    lastCheck: enabled ? lastCheck : null,
    consecutiveFailures: enabled ? failures : 0,
    failureFolder: config.rspamdQuarantineOnFailure ? 'spam' : 'inbox'
  };
}

function observeScan(reason) {
  const now = Date.now();
  lastCheck = new Date(now).toISOString();
  if (!reason) {
    if (failures) console.info('[inbound-security] Rspamd 检测已恢复');
    failures = 0;
    return;
  }
  failures++;
  if (failures === 1 || now - lastWarning >= 60000) {
    lastWarning = now;
    console.warn('[inbound-security] Rspamd 检测不可用:', reason, '连续失败:', failures, '投递位置:', scannerStatus().failureFolder);
  }
}

export function uncheckedSecurity(status, reason) {
  return { folder: 'inbox', spamScore: null, securityTags: status === 'unavailable' ? ['SCAN_UNAVAILABLE'] : [],
    authSummary: { status, reason, spf: {}, dkim: {}, dmarc: {} } };
}

// Only scanner results are trusted, never Authentication-Results or X-Spam-*
// supplied inside the message. Preserve original auth symbol scores/options.
export function classifyRspamd(result, { threshold = 6, enabled = true } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.error
      || typeof result.score !== 'number' || !Number.isFinite(result.score)
      || typeof result.action !== 'string' || !result.action.trim()
      || !result.symbols || typeof result.symbols !== 'object' || Array.isArray(result.symbols)) {
    throw new Error('invalid_result');
  }
  const symbols = Object.entries(result.symbols).filter(([name, rule]) => SYMBOL_NAME.test(name) && rule && typeof rule === 'object');
  const authSummary = { status: 'checked', action: result.action, required_score: result.required_score ?? null,
    spf: {}, dkim: {}, dmarc: {} };
  for (const [name, rule] of symbols) {
    for (const [kind, pattern] of Object.entries(AUTH)) {
      if (pattern.test(name)) authSummary[kind][name] = rule;
    }
  }
  const risks = symbols.filter(([name, rule]) => Number(rule.score) >= 1 || AUTH_FAILURE.test(name)
    || (BLACKLIST.test(name) && Number(rule.score) > 0))
    .sort((a, b) => Number(b[1].score || 0) - Number(a[1].score || 0));
  const policyRisk = symbols.some(([name, rule]) => AUTH_FAILURE.test(name) || (BLACKLIST.test(name) && Number(rule.score) > 0));
  // Keep identity/reputation failures visible even when many content rules fire.
  const selected = new Set(risks.filter(([name]) => AUTH_FAILURE.test(name) || BLACKLIST.test(name)).map(([name]) => name));
  for (const [name] of risks) { if (selected.size >= 50) break; selected.add(name); }
  // The content switch must not suppress authentication or reputation checks.
  const spam = policyRisk || (enabled && (SPAM_ACTIONS.has(result.action.trim().toLowerCase()) || result.score >= threshold));
  return { folder: spam ? 'spam' : 'inbox', spamScore: result.score,
    securityTags: risks.filter(([name]) => selected.has(name)).map(([name]) => name), authSummary };
}

// DMARC_ALLOW binds the visible sender domain to a verified identity. A bare
// From match must never let a forged sender bypass a mailbox's spam policy.
export function canTrustWhitelistedSender(security) {
  return security.authSummary.status === 'checked'
    && Object.hasOwn(security.authSummary.dmarc, 'DMARC_POLICY_ALLOW')
    && !['spf', 'dkim', 'dmarc'].some(kind => Object.keys(security.authSummary[kind] || {}).some(tag => AUTH_FAILURE.test(tag)));
}

export function normalizeWhitelistSender(value) {
  const sender = String(value || '').trim().toLowerCase();
  if (!HEADER_VALUE.test(sender) || sender.length > 320) return null;
  if (/^@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(sender)) return sender;
  return /^[^\s@<>]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(sender) ? sender : null;
}

function scanRequest(raw, context, url, timeoutMs, policy) {
  return new Promise((resolve, reject) => {
    const headers = {
      'Content-Type': 'message/rfc822', 'Content-Length': raw.length,
      IP: context.ip, Helo: context.helo || '', From: context.mailFrom,
      // Arrays preserve repeated Rcpt headers rather than joining addresses.
      Rcpt: context.recipients, Flags: 'pass_all'
    };
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, { method: 'POST', headers }, res => {
      if (res.statusCode !== 200) { res.resume(); req.destroy(new Error('http_error')); return; }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) req.destroy(new Error('response_too_large'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(classifyRspamd(JSON.parse(Buffer.concat(chunks).toString('utf8')), policy)); }
        catch { reject(new Error('invalid_result')); }
      });
    });
    // A total deadline covers DNS, connection, headers and response body.
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end(raw);
  });
}

export async function scanInboundMail(raw, envelope, { url = config.rspamdUrl, timeoutMs = config.rspamdTimeoutMs, policy: policyOverride } = {}) {
  let policy = policyOverride;
  if (!policy) {
    try { policy = await getSetting('spam_policy', {}); }
    catch { policy = {}; }
  }
  const threshold = Number.isInteger(policy?.threshold) && policy.threshold >= 1 && policy.threshold <= 20 ? policy.threshold : 6;
  if (!url && !config.rspamdQuarantineOnFailure) {
    return { ...uncheckedSecurity('disabled', 'not_configured'), securityTags: ['SCAN_DISABLED'] };
  }
  try {
    const ip = String(envelope.remoteAddress || '').replace(/^::ffff:/, '');
    const helo = String(envelope.helo || '');
    const mailFrom = String(envelope.mailFrom?.address ?? envelope.mailFrom ?? '');
    const recipients = (envelope.rcptTo || []).map(item => String(item.address ?? item));
    if (!net.isIP(ip) || !recipients.length || ![helo, mailFrom, ...recipients].every(value => HEADER_VALUE.test(value))) {
      throw new Error('missing_context');
    }
    if (!url) return { ...uncheckedSecurity('unavailable', 'not_configured'), folder: 'spam' };
    const endpoint = new URL('/checkv2', url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('invalid_endpoint');
    const verdict = await scanRequest(raw, { ip, helo, mailFrom, recipients }, endpoint, timeoutMs, { threshold, enabled: policy?.enabled !== false });
    observeScan();
    return verdict;
  } catch (error) {
    const reason = ['timeout', 'invalid_result', 'http_error', 'response_too_large', 'missing_context', 'invalid_endpoint'].includes(error.message)
      ? error.message : 'connection_error';
    if (reason === 'missing_context') {
      return { ...uncheckedSecurity('unavailable', reason), folder: 'spam', securityTags: ['SCAN_CONTEXT_INVALID'] };
    }
    observeScan(reason);
    return { ...uncheckedSecurity('unavailable', reason), folder: scannerStatus().failureFolder };
  }
}
