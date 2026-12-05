import express from 'express';
import { z } from 'zod';
import { query } from '../db.js';
import {
  asyncRoute, sendData, ApiError, rateLimit, sessionCookieOptions, hashSessionToken
} from '../http.js';
import { randomToken, hashUserPassword, verifyUserPassword } from '../security.js';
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

router.post('/unlock', rateLimit({ windowMs: 15 * 60_000, limit: 10 }), asyncRoute(async (req, res) => {
  const input = z.object({ password: z.string().min(1).max(256) }).parse(req.body || {});
  const enabled = Boolean(await getSetting('private_site_enabled', false));
  if (!enabled) return sendData(res, { unlocked: true });
  const stored = String(await getSetting('private_site_password_hash', ''));
  if (!stored || !(await verifyUserPassword(input.password, stored))) {
    await audit(req, 'site.unlock_failed', { metadata: {} });
    throw new ApiError(401, '访问密码错误', 'site_password_invalid');
  }
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + ACCESS_DAYS * 24 * 3600 * 1000);
  await query('DELETE FROM site_access_sessions WHERE expires_at<=now()');
  await query(
    'INSERT INTO site_access_sessions(token_hash,expires_at) VALUES($1,$2)',
    [hashSessionToken(token), expiresAt]
  );
  res.cookie(COOKIE_NAME, token, cookieOptions());
  await audit(req, 'site.unlock', { metadata: { accessDays: ACCESS_DAYS } });
  sendData(res, { unlocked: true, expiresAt: expiresAt.toISOString() });
}));

router.post('/lock', asyncRoute(async (req, res) => {
  const token = String(req.cookies?.[COOKIE_NAME] || '');
  if (token) await query('DELETE FROM site_access_sessions WHERE token_hash=$1', [hashSessionToken(token)]);
  res.clearCookie(COOKIE_NAME, { ...cookieOptions(), maxAge: undefined });
  await audit(req, 'site.lock', { metadata: {} });
  sendData(res, { locked: true });
}));

export async function setPrivateSitePassword(password) {
  const passwordHash = password ? await hashUserPassword(password) : '';
  if (passwordHash) {
    await query(
      `INSERT INTO settings(key,value,updated_at) VALUES('private_site_password_hash',$1::jsonb,now())
       ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`,
      [JSON.stringify(passwordHash)]
    );
  } else {
    await query("DELETE FROM settings WHERE key='private_site_password_hash'");
  }
  await query('DELETE FROM site_access_sessions');
  return Boolean(passwordHash);
}

export function revokeSiteAccessSessions() {
  return query('DELETE FROM site_access_sessions');
}

export default router;
