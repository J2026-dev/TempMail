import { query } from './db.js';
import { config } from './config.js';
import { hashUserPassword, verifyUserPassword } from './security.js';
import { normalizeDomain, generateDkim, encryptedDkim } from './domains.js';
import { getSetting, setSettings } from './settings.js';

function validateAdminPassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 256) {
    throw new RangeError('管理员密码长度须为 10 至 256 个字符');
  }
}

export async function resetAdminPasswords(password) {
  validateAdminPassword(password);
  await query(`WITH changed AS (
        UPDATE users SET password_hash=$1, updated_at=now() WHERE role='admin' RETURNING id
      ), revoked AS (UPDATE api_keys SET revoked_at=now() WHERE user_id IN (SELECT id FROM changed) AND revoked_at IS NULL)
      DELETE FROM sessions WHERE user_id IN (SELECT id FROM changed)`, [await hashUserPassword(password)]);
}

export async function bootstrap() {
  let domainId = null;
  if (config.defaultDomain) {
    const domain = normalizeDomain(config.defaultDomain);
    const { rows } = await query('SELECT id FROM domains WHERE name = $1', [domain]);
    if (!rows[0]) {
      const keys = generateDkim();
      const created = await query(
        `INSERT INTO domains (name, status, dkim_selector, dkim_private_key_enc, dkim_public_key)
         VALUES ($1, 'active', 'tempmail', $2, $3) RETURNING id`,
        [domain, encryptedDkim(keys), keys.publicKey]
      );
      domainId = created.rows[0].id;
      console.log(`[bootstrap] 已创建域名 ${domain}`);
    } else {
      domainId = rows[0].id;
    }
  }

  const { rows } = await query('SELECT id FROM users WHERE role = $1 LIMIT 1', ['admin']);
  let adminReady = Boolean(rows[0]);
  if (!rows[0]) {
    if (!config.adminPassword) {
      console.warn('[bootstrap] 未创建管理员：ADMIN_PASSWORD 为空');
    } else {
      validateAdminPassword(config.adminPassword);
      const hash = await hashUserPassword(config.adminPassword);
      const existingEmail = await query('SELECT id FROM users WHERE lower(email)=lower($1) LIMIT 1', [config.adminEmail]);
      if (existingEmail.rows[0]) {
        await query(
          `WITH changed AS (
             UPDATE users SET role='admin', status='active', password_hash=$2, updated_at=now() WHERE id=$1 RETURNING id
           ), revoked AS (UPDATE api_keys SET revoked_at=now() WHERE user_id IN (SELECT id FROM changed) AND revoked_at IS NULL)
      DELETE FROM sessions WHERE user_id IN (SELECT id FROM changed)`,
          [existingEmail.rows[0].id, hash]
        );
      } else {
        await query(
          `INSERT INTO users (email, password_hash, role, display_name) VALUES ($1,$2,'admin','管理员')`,
          [config.adminEmail, hash]
        );
      }
      adminReady = true;
      console.log(`[bootstrap] 管理员已创建: ${config.adminEmail}`);
    }
  } else if (config.adminPassword) {
    // 仅在显式提供 ADMIN_FORCE_RESET=1 时重置，避免每次重启覆盖用户修改。
    if (process.env.ADMIN_FORCE_RESET === '1') {
      await resetAdminPasswords(config.adminPassword);
      console.log('[bootstrap] 管理员密码已按 ADMIN_FORCE_RESET 重置，旧会话已撤销');
    }
  }

  const settings = {};
  if (config.defaultDomain) {
    settings.default_domain = config.defaultDomain;
    settings.mail_domain = config.defaultDomain;
  }
  if (config.webDomain) settings.web_domain = config.webDomain;
  if (config.publicIp) settings.public_ip = config.publicIp;
  if (config.smtpHostname) settings.smtp_hostname = config.smtpHostname;
  if (adminReady && domainId && !(await getSetting('setup_completed', false))) {
    settings.setup_completed = true;
  }
  if (Object.keys(settings).length) await setSettings(settings);
}

const dummyLoginHash = hashUserPassword('unavailable user');
export async function authenticateUser(email, password) {
  const { rows } = await query('SELECT * FROM users WHERE lower(email) = lower($1) AND status = $2 LIMIT 1', [email, 'active']);
  const valid = await verifyUserPassword(password, rows[0]?.password_hash || await dummyLoginHash);
  if (!rows[0]?.password_hash || !valid) return null;
  if (!String(rows[0].password_hash).startsWith('scrypt$')) {
    const upgraded = await hashUserPassword(password);
    await query('UPDATE users SET password_hash=$2,updated_at=now() WHERE id=$1', [rows[0].id, upgraded]);
    rows[0].password_hash = upgraded;
  }
  return rows[0];
}
