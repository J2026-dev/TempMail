import { initializeRestoreGuard, withLiveAccess, maintenanceMiddleware } from './restore-guard.js';
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { config, validateConfig } from './config.js';
import { query, migrate, closeDb } from './db.js';
import { loadSession } from './auth.js';
import { asyncRoute, clientIp, originGuard, csrfGuard } from './http.js';
import { pluginKeys, publicPlugins } from './plugins.js';
import { getSettings } from './settings.js';
import { bootstrap } from './bootstrap.js';
import { registerRemoteImageRoute } from './mail/remote-images.js';
import { createSmtpServer } from './mail/smtp.js';
import { startOutboundWorker, stopOutboundWorker } from './mail/queue.js';
import { TelegramService } from './telegram.js';
import { startBackupScheduler, stopBackupScheduler } from './backup/service.js';
import authRoutes from './routes/auth.js';
import mailboxRoutes from './routes/mailboxes.js';
import messageRoutes from './routes/messages.js';
import telegramRoutes from './routes/telegram.js';
import setupRoutes from './routes/setup.js';
import adminRoutes from './routes/admin.js';
import keyRoutes from './routes/keys.js';
import agentRoutes from './routes/agent.js';
import siteRoutes, { siteAccessGuard } from './routes/site.js';
import { registerWebAssets } from './web-assets.js';
import { startSessionMaintenance, stopSessionMaintenance } from './session-maintenance.js';

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try { cookies[key] = decodeURIComponent(value); } catch { cookies[key] = value; }
  }
  return cookies;
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; '));
  if (config.isProduction) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
}

function adminNetworkGuard(req, res, next) {
  if (!config.adminIpAllowlist.length) return next();
  if (config.adminIpAllowlist.includes(clientIp(req))) return next();
  res.status(403).json({ ok: false, error: { code: 'admin_ip_denied', message: '当前 IP 不允许访问管理后台' } });
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy
  ? (config.trustedProxyIps.length ? config.trustedProxyIps : ['loopback', 'linklocal', 'uniquelocal'])
  : false);
app.use(securityHeaders);
const jsonBody = express.json({ limit: '2mb' });
const formBody = express.urlencoded({ extended: false, limit: '2mb' });
app.use((req, res, next) => {
  if (req.method === 'POST' && /^\/api\/agent\/send\/?$/i.test(req.path)) return next();
  jsonBody(req, res, (error) => error ? next(error) : formBody(req, res, next));
});
app.use((req, res, next) => { req.cookies = parseCookies(req.get('cookie')); next(); });
app.use(originGuard);
app.use(['/api', '/health'], maintenanceMiddleware);

app.get('/health', asyncRoute(async (req, res) => {
  await query('SELECT 1');
  res.json({ ok: true, status: 'healthy', version: config.version, time: new Date().toISOString() });
}));

app.get('/api/meta', asyncRoute(async (req, res) => {
  const settings = await getSettings(['app_name', 'setup_completed', 'registration_enabled', 'anonymous_mailbox_enabled', ...pluginKeys, 'mail_auto_load_remote_images']);
  res.json({
    ok: true,
    data: {
      plugins: publicPlugins(settings),
      appName: settings.app_name ?? config.appName,
      setupCompleted: Boolean(settings.setup_completed),
      registrationEnabled: Boolean(settings.registration_enabled),
      anonymousEnabled: settings.anonymous_mailbox_enabled === undefined ? true : Boolean(settings.anonymous_mailbox_enabled),
      autoLoadRemoteImages: settings.mail_auto_load_remote_images === true,
      maxUploadMb: config.maxUploadMb,
      version: config.version,
      publicUrl: config.publicUrl
    }
  });
}));

// Static assets never need account data or a database connection.
app.use('/api', asyncRoute(loadSession));
// Admin sessions also have implicit access to other mailboxes outside /admin.
app.use('/api', (req, res, next) => req.session?.role === 'admin' ? adminNetworkGuard(req, res, next) : next());
app.use('/api/site', siteRoutes);
app.use('/api', asyncRoute(siteAccessGuard));
registerRemoteImageRoute(app);
app.use('/api/agent', agentRoutes);
app.use('/api', csrfGuard);
app.use('/api/auth', authRoutes);
app.use('/api/mailboxes', mailboxRoutes);
app.use('/api/admin', adminNetworkGuard, adminRoutes);
app.use('/api', messageRoutes);
app.use('/api/telegram', telegramRoutes);
app.use('/api/setup', adminNetworkGuard, setupRoutes);
app.use('/api/keys', keyRoutes);

app.use('/api', (req, res) => res.status(404).json({ ok: false, error: { code: 'not_found', message: 'API 路由不存在' } }));

const webRoot = path.resolve(config.webRoot);
registerWebAssets(app, webRoot, { isProduction: config.isProduction });

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  let status = Number(error.status || error.statusCode) || 500;
  let code = error.code || 'internal_error';
  let message = error.message || '服务器内部错误';
  if (error.name === 'ZodError') {
    status = 400;
    code = 'validation_failed';
    message = error.issues?.[0]?.message || '请求参数无效';
  } else if (error.code === 'LIMIT_FILE_SIZE') {
    status = 413;
    code = 'file_too_large';
    message = '上传文件超过大小限制';
  } else if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE' ||
      error.code === 'LIMIT_FIELD_COUNT' || error.code === 'LIMIT_PART_COUNT') {
    status = 400;
    code = 'invalid_upload';
    message = '上传文件数量、字段或分段过多';
  } else if (error.code === 'LIMIT_FIELD_VALUE') {
    status = 413;
    code = 'field_too_large';
    message = '上传表单字段超过大小限制';
  } else if (error.code === '22P02') {
    status = 400;
    code = 'invalid_id';
    message = '编号格式无效';
  }
  if (status >= 500) console.error(`[http] ${req.method} ${req.originalUrl}`, error);
  if (config.isProduction && status >= 500) message = '服务器内部错误';
  res.status(status).json({ ok: false, error: { code, message } });
});

let httpServer;
let smtpServer;
let stopping = false;
let smtpTlsWatchTimer;
const telegram = new TelegramService();
app.locals.telegram = telegram;

function smtpTlsSignature() {
  const signature = {};
  for (const [name, filename] of [['key', config.smtpTlsKeyPath], ['cert', config.smtpTlsCertPath]]) {
    if (!filename) continue;
    try {
      const stat = fs.statSync(filename);
      signature[name] = `${stat.mtimeMs}:${stat.size}`;
    } catch {}
  }
  return signature;
}

function startSmtpTlsWatcher(loaded) {
  if (!config.smtpTlsKeyPath || !config.smtpTlsCertPath) return;
  smtpTlsWatchTimer = setInterval(() => {
    const current = smtpTlsSignature();
    if (!current.key || !current.cert) return;
    if (current.key !== loaded.key || current.cert !== loaded.cert) {
      console.log('[smtp] TLS 证书已更新，重启应用以加载新证书');
      shutdown('smtp_tls_updated');
    }
  }, 60_000);
  smtpTlsWatchTimer.unref?.();
}

async function start() {
  const problems = validateConfig();
  if (config.isProduction && problems.length) throw new Error(`配置无效：${problems.join('；')}`);
  if (problems.length) console.warn(`[config] ${problems.join('；')}`);
  await initializeRestoreGuard();
  await withLiveAccess(async () => { await migrate(); await bootstrap(); });

  httpServer = http.createServer(app);
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 5 * 60_000;
  httpServer.keepAliveTimeout = 65_000;
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, '0.0.0.0', resolve);
  });

  // Snapshot before reading the pair, not after starting the workers: a
  // certificate synced during startup must still trigger a reload.
  const initialTls = smtpTlsSignature();
  smtpServer = createSmtpServer();
  await new Promise((resolve, reject) => {
    smtpServer.once('error', reject);
    smtpServer.listen(config.smtpPort, config.smtpHost, resolve);
  });

  startOutboundWorker();
  startSessionMaintenance();
  await startBackupScheduler();
  telegram.start();
  startSmtpTlsWatcher(initialTls);
  console.log(`[http] listening on :${config.port}`);
  console.log(`[smtp] listening on ${config.smtpHost}:${config.smtpPort}`);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[shutdown] ${signal}`);
  const outboundStopped = stopOutboundWorker();
  const sessionsStopped = stopSessionMaintenance();
  stopBackupScheduler();
  telegram.stop();
  if (smtpTlsWatchTimer) clearInterval(smtpTlsWatchTimer);
  const closed = await Promise.allSettled([
    new Promise((resolve) => httpServer ? httpServer.close(resolve) : resolve()),
    new Promise((resolve) => smtpServer ? smtpServer.close(resolve) : resolve()),
    outboundStopped,
    sessionsStopped
  ]);
  for (const result of closed) {
    if (result.status === 'rejected') console.error('[shutdown] 工作任务未正常完成', result.reason);
  }
  await closeDb().catch(() => {});
  process.exit(closed.some(result => result.status === 'rejected') ? 1 : 0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (error) => console.error('[process] unhandled rejection', error));
process.on('uncaughtException', (error) => { console.error('[process] uncaught exception', error); shutdown('uncaughtException'); });

start().catch(async (error) => {
  console.error('[startup]', error);
  await closeDb().catch(() => {});
  process.exit(1);
});
