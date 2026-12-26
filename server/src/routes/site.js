import express from 'express';
import { z } from 'zod';
import { query, transaction } from '../db.js';
import {
  asyncRoute, sendData, ApiError, rateLimit, sessionCookieOptions, hashSessionToken
} from '../http.js';
import { randomToken, verifyUserPassword } from '../security.js';
import { lockPrivateSite, readPrivateSite } from '../private-site.js';
import { getSetting } from '../settings.js';
import { audit } from '../audit.js';

const router = express.Router();
const COOKIE_NAME = 'tm_site_access';
const ACCESS_DAYS = 7;

function cookieOptions() {
  return sessionCookieOptions(24 * ACCESS_DAYS);
}

async function siteState(req) {
  const enabled = Boolean(await getSetting('private_site_enabled', false));
  if (!enabled) return { enabled: false, locked: false };
  const token = String(req.cookies?.[COOKIE_NAME] || '');
  if (!token) return { enabled: true, locked: true };
  const { rows } = await query(
    'SELECT 1 FROM site_access_sessions WHERE token_hash=$1 AND expires_at>now() LIMIT 1',
    [hashSessionToken(token)]
  );
  return { enabled: true, locked: !rows[0] };
}

export async function siteAccessGuard(req, res, next) {
  try {
    const state = await siteState(req);
    if (!state.locked) return next();
    return next(new ApiError(423, '站点已启用访问保护', 'site_locked'));
  } catch (error) {
    return next(error);
  }
}

router.get('/status', asyncRoute(async (req, res) => {
  const state = await siteState(req);
  sendData(res, state);
}));

router.post('/unlock', rateLimit({ action: 'site.unlock', windowMs: 15 * 60_000, limit: 10 }), asyncRoute(async (req, res) => {
  const input = z.object({ password: z.string().min(1).max(256) }).parse(req.body || {});
  const { enabled, passwordHash } = await readPrivateSite();
  if (!enabled) return sendData(res, { unlocked: true });
  if (!passwordHash || !(await verifyUserPassword(input.password, passwordHash))) {
    await audit(req, 'site.unlock_failed', { metadata: {} });
    throw new ApiError(401, '访问密码错误', 'site_password_invalid');
  }
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + ACCESS_DAYS * 24 * 3600 * 1000);
  const issued = await transaction(async (client) => {
    await lockPrivateSite(client);
    const current = await readPrivateSite(client);
    if (!current.enabled) return false;
    if (current.passwordHash !== passwordHash) throw new ApiError(401, '访问密码已更新，请重新输入', 'site_password_invalid');
    await client.query('DELETE FROM site_access_sessions WHERE expires_at<=now()');
    await client.query('INSERT INTO site_access_sessions(token_hash,expires_at) VALUES($1,$2)', [hashSessionToken(token), expiresAt]);
    return true;
  });
  if (!issued) return sendData(res, { unlocked: true });
  res.cookie(COOKIE_NAME, token, cookieOptions());
  await audit(req, 'site.unlock', { metadata: { accessDays: ACCESS_DAYS } });
  sendData(res, { unlocked: true, expiresAt: expiresAt.toISOString() });
}));

router.post('/lock', rateLimit({ action: 'site.lock', windowMs: 15 * 60_000, limit: 30 }), asyncRoute(async (req, res) => {
  const token = String(req.cookies?.[COOKIE_NAME] || '');
  const revoked = token && await query('DELETE FROM site_access_sessions WHERE token_hash=$1 AND expires_at>now()', [hashSessionToken(token)]);
  const { maxAge, ...options } = cookieOptions();
  res.clearCookie(COOKIE_NAME, options);
  if (revoked?.rowCount) await audit(req, 'site.lock', { metadata: {} });
  sendData(res, { locked: true });
}));

export default router;
