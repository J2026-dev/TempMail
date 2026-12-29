import 'dotenv/config';
import path from 'node:path';

function bool(value, fallback = false) {
  if (value === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}
function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}
export function boundedInt(value, fallback, min, max) {
  const raw = String(value ?? '').trim();
  const n = raw ? Number(raw) : NaN;
  const candidate = Number.isSafeInteger(n) ? n : fallback;
  return Math.max(min, Math.min(candidate, max));
}
function cleanDomain(value) {
  return String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}
export const config = {
  env: process.env.NODE_ENV || 'development',
  isProduction: process.env.NODE_ENV === 'production',
  port: int(process.env.PORT, 3000),
  smtpPort: int(process.env.SMTP_PORT, 2525),
  smtpHost: process.env.SMTP_HOST || '0.0.0.0',
  smtpBanner: process.env.SMTP_BANNER || 'Temp Mail ESMTP ready',
  rspamdUrl: process.env.RSPAMD_URL || '',
  rspamdTimeoutMs: Math.max(100, Math.min(int(process.env.RSPAMD_TIMEOUT_MS, 15000), 30000)),
  rspamdQuarantineOnFailure: bool(process.env.RSPAMD_QUARANTINE_ON_FAILURE),
  databaseUrl: process.env.DATABASE_URL || 'postgres://tempmail:tempmail@localhost:5432/tempmail',
  publicUrl: (process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  appName: process.env.APP_NAME || 'Temp Mail',
  webDomain: cleanDomain(process.env.WEB_DOMAIN || ''),
  defaultDomain: cleanDomain(process.env.DEFAULT_DOMAIN || ''),
  mailDomain: cleanDomain(process.env.MAIL_DOMAIN || process.env.DEFAULT_DOMAIN || ''),
  smtpHostname: cleanDomain(process.env.SMTP_HOSTNAME || ''),
  publicIp: String(process.env.PUBLIC_IP || '').trim(),
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@localhost').trim().toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  masterKey: process.env.MASTER_KEY || '',
  sessionTtlHours: Math.max(1, Math.min(int(process.env.SESSION_TTL_HOURS, 24 * 7), 24 * 365)),
  // Trusting a fixed number of hops lets a client spoof X-Forwarded-For when
  // requests can reach the app through a shorter path. If explicit proxy IPs
  // are not configured, index.js limits trust to local/private proxy ranges.
  trustProxy: bool(process.env.TRUST_PROXY, false),
  webRoot: path.resolve(process.env.WEB_ROOT || '../web/dist'),
  backupDir: path.resolve(process.env.BACKUP_DIR || './backups'),
  migrationDir: path.resolve(process.env.MIGRATION_DIR || path.join(process.env.BACKUP_DIR || './backups', '.migration')),
  uploadDir: path.resolve(process.env.UPLOAD_DIR || './uploads'),
  // Mail uploads are retained in memory while being parsed and stored. Keep a
  // hard cap aligned with the Agent API even if the environment asks for more.
  maxUploadMb: boundedInt(process.env.MAX_UPLOAD_MB, 30, 1, 30),
  logLevel: process.env.LOG_LEVEL || 'info',
  smtpTlsKeyPath: process.env.SMTP_TLS_KEY_PATH || '',
  smtpTlsCertPath: process.env.SMTP_TLS_CERT_PATH || '',
  adminIpAllowlist: (process.env.ADMIN_IP_ALLOWLIST || '').split(',').map((x) => x.trim()).filter(Boolean),
  trustedProxyIps: (process.env.TRUSTED_PROXY_IPS || '').split(',').map((x) => x.trim()).filter(Boolean),
  version: '1.0.0'
};

export function validateConfig() {
  const problems = [];
  if (!process.env.DATABASE_URL) problems.push('DATABASE_URL 未设置');
  if (!process.env.MASTER_KEY) problems.push('MASTER_KEY 未设置');
  else {
    try {
      if (Buffer.from(process.env.MASTER_KEY, 'base64').length !== 32) problems.push('MASTER_KEY 必须是 32 字节 Base64');
    } catch { problems.push('MASTER_KEY 格式无效'); }
  }
  if (config.isProduction && !/^https:\/\//.test(config.publicUrl)) problems.push('生产环境 PUBLIC_URL 必须为 HTTPS');
  if (config.isProduction && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    problems.push('生产环境禁止使用 NODE_TLS_REJECT_UNAUTHORIZED=0 关闭证书校验');
  }
  if (config.isProduction && !config.defaultDomain) problems.push('DEFAULT_DOMAIN 未设置');
  return problems;
}
