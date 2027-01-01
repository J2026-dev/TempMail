import { randomToken, sha256, safeEqualText } from './security.js';
import { config } from './config.js';
import { createFixedWindowLimiter, createIdentityLimiter } from './rate-limit.js';

export class ApiError extends Error {
  constructor(status, message, code = 'request_error', details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const asyncRoute = (fn) => (req, res, next) => {
  try { req.restoreGate?.enter(); } catch (error) { return next(error); }
  return Promise.resolve().then(() => fn(req, res, next)).catch(next).finally(() => req.restoreGate?.leave());
};

export function sendData(res, data, status = 200) {
  res.status(status).json({ ok: true, data });
}

export function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

const identitySalt = randomToken(32);
const identities = createIdentityLimiter();
const buckets = createFixedWindowLimiter(10_000, {
  reserve: 250,
  groups: [
    'default',
    'auth.login', 'auth.register', 'auth.temp',
    'mailboxes.claim.ip', 'mailboxes.claim.user', 'mailbox.invite',
    'mail.draft', 'mail-image', 'site.unlock', 'site.lock'
  ]
});

export function rateLimit({ action = 'default', windowMs = 60000, limit = 30, key = (req) => clientIp(req) } = {}) {
  return (req, res, next) => {
    const now = Date.now();
    const identity = action === 'auth.login.identity';
    const id = sha256(`${identity ? identitySalt : ''}${req.method}:${action}:${key(req)}`);
    const allowed = identity ? identities.allow(id, limit, windowMs, now) : buckets.allow(id, limit, windowMs, now, action);
    if (!allowed) {
      return next(new ApiError(429, '请求过于频繁，请稍后再试', 'rate_limited'));
    }
    next();
  };
}

export function clearRateLimitBuckets() {
  identities.clear();
  buckets.clear();
}

export function rateLimitBucketCount() {
  return buckets.size;
}

export function originGuard(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (req.get('sec-fetch-site') === 'cross-site') return next(new ApiError(403, '拒绝跨站写请求', 'origin_denied'));
  const origin = req.get('origin');
  if (!origin) return next();
  try {
    const expected = new URL(process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`);
    const actual = new URL(origin);
    if (actual.origin !== expected.origin) return next(new ApiError(403, '请求来源校验失败', 'origin_denied'));
  } catch { return next(new ApiError(403, '请求来源无效', 'origin_denied')); }
  next();
}

export function sessionCookieOptions(ttlHours = config.sessionTtlHours) {
  const prod = process.env.NODE_ENV === 'production';
  const safeTtlHours = Math.max(1, Math.min(Number(ttlHours) || config.sessionTtlHours, 24 * 365));
  return { httpOnly: true, sameSite: 'lax', secure: prod, path: '/', maxAge: safeTtlHours * 3600 * 1000 };
}

export function newCsrfToken() { return randomToken(24); }
export function hashSessionToken(token) { return sha256(token); }
export function csrfValid(session, token) { return Boolean(session?.csrf_token && safeEqualText(session.csrf_token, token)); }

export function csrfGuard(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (!req.session) return next();
  if (csrfValid(req.session, req.get('x-csrf-token'))) return next();
  return next(new ApiError(403, 'CSRF 校验失败，请刷新页面后重试', 'csrf_failed'));
}

export function asyncHandler(handler) {
  return asyncRoute(handler);
}

// Keep the web and Agent body budgets separate. A single account (even
// across several API keys) must not reserve every available request slot.
export function createUploadBudget(capacity) {
  let total = 0;
  const active = new Map();
  const perPrincipal = Math.min(2, Math.ceil(capacity / 2));
  return {
    count: () => total,
    acquire(req, res, principal) {
      const used = active.get(principal) || 0;
      if (total >= capacity || used >= perPrincipal) throw new ApiError(429, '上传任务过多，请稍后再试', 'upload_busy');
      if (res.destroyed || res.writableEnded) throw new ApiError(400, '请求已断开', 'request_aborted');
      active.set(principal, used + 1);
      total++;
      const release = () => {
        res.off('finish', release);
        res.off('close', release);
        total--;
        const remaining = active.get(principal) - 1;
        if (remaining) active.set(principal, remaining);
        else active.delete(principal);
      };
      res.once('finish', release);
      res.once('close', release);
      boundRequestBody(req, res);
    }
  };
}

export function boundRequestBody(req, res, timeoutMs = 120_000) {
  if (req.complete || req.readableEnded) return;
  const timer = setTimeout(() => req.destroy(), timeoutMs);
  timer.unref();
  const stop = () => clearTimeout(timer);
  req.once('end', stop);
  req.once('close', stop);
  res.once('close', stop);
}
