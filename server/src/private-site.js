import { query } from './db.js';
import { ApiError } from './http.js';
import { hashUserPassword } from './security.js';
import { setSettings } from './settings.js';

const enabledKey = 'private_site_enabled';
const passwordKey = 'private_site_password_hash';

export async function readPrivateSite(db = { query }) {
  const { rows } = await db.query('SELECT key,value FROM settings WHERE key = ANY($1::text[])', [[enabledKey, passwordKey]]);
  const values = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  return { enabled: values[enabledKey] === true, passwordHash: values[passwordKey] || '' };
}

export function lockPrivateSite(client) {
  // Serialize changes (including enabling with an existing password) and issuing unlock sessions.
  return client.query('SELECT pg_advisory_xact_lock(74198, 71201)');
}

export async function preparePrivateSiteChange({ enabled, password }) {
  if (password && (password.length < 8 || password.length > 256)) {
    throw new ApiError(400, '站点访问密码需要 8 至 256 个字符', 'private_site_password_length');
  }
  return { enabled, passwordHash: password === undefined ? undefined : password ? await hashUserPassword(password) : '' };
}

export async function applyPrivateSiteChange(client, { enabled, passwordHash }) {
  if (enabled === undefined && passwordHash === undefined) return false;
  await lockPrivateSite(client);
  const current = await readPrivateSite(client);
  if ((enabled ?? current.enabled) && !(passwordHash ?? current.passwordHash)) {
    throw new ApiError(400, '启用私密站点前请先设置访问密码', 'private_site_password_required');
  }
  const values = {};
  if (enabled !== undefined) values[enabledKey] = enabled;
  if (passwordHash) values[passwordKey] = passwordHash;
  await setSettings(values, client);
  if (passwordHash === '') await client.query('DELETE FROM settings WHERE key=$1', [passwordKey]);
  const revoked = passwordHash !== undefined || enabled === false;
  if (revoked) await client.query('DELETE FROM site_access_sessions');
  return revoked;
}
