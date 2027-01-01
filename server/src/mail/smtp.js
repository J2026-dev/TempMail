import { effectiveMessageBytes, SMTP_HARD_BYTES, assertMimeSize } from './limits.js';
import { withLiveAccess } from '../restore-guard.js';
import fs from 'node:fs';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { SMTPServer } from 'smtp-server';
import { config } from '../config.js';
import { deliverReceivedMail, resolveMailbox } from './parser.js';

const MAX_BYTES = SMTP_HARD_BYTES;
const MAX_RECIPIENTS = Math.max(1, Math.min(Number(process.env.SMTP_MAX_RECIPIENTS) || 50, 500));
const MAX_CLIENTS = Math.max(1, Math.min(Number(process.env.SMTP_MAX_CLIENTS) || 100, 1000));
const MAX_CLIENTS_PER_IP = Math.max(1, Math.min(Number(process.env.SMTP_MAX_CLIENTS_PER_IP) || 10, 100));
const ipConnections = new Map();
const MAX_ACTIVE_MESSAGES = 4;
const dataPerIp = new Map();
let activeMessages = 0;

function connectionIp(session) {
  return String(session?.remoteAddress || '').replace(/^::ffff:/, '') || 'unknown';
}

export function readStream(stream, limit = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    if (stream.destroyed || stream.readableEnded) return reject(new Error('SMTP 接收连接已关闭'));
    const chunks = [];
    let size = 0;
    let settled = false;
    let deadline;
    let progressTimer;
    let lastSize = 0;
    const failTimeout = () => {
      if (settled) return;
      const error = Object.assign(new Error('SMTP DATA 接收超时'), { responseCode: 421 });
      settled = true;
      cleanup();
      stream.destroy();
      reject(error);
    };
    const armIdleTimeout = (milliseconds) => {
      clearTimeout(deadline);
      deadline = setTimeout(failTimeout, milliseconds);
      deadline.unref?.();
    };
    const cleanup = () => {
      clearTimeout(deadline);
      clearInterval(progressTimer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    const onData = (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else chunks.length = 0;
      // A peer may not hold a DATA slot indefinitely by dribbling bytes. The
      // overall SMTP deadline remains enforced by the caller as well.
      armIdleTimeout(15_000);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      size > limit || stream.sizeExceeded
        ? reject(Object.assign(new Error('邮件超过接收大小限制'), { responseCode: 552 }))
        : resolve(Buffer.concat(chunks, size));
    };
    const onError = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('SMTP 接收连接已关闭'));
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
    stream.once('close', onClose);
    armIdleTimeout(30_000);
    // Also bound non-idle, very slow transfers. Finished short messages never
    // reach the first checkpoint and normal transfers keep the 120s deadline.
    progressTimer = setInterval(() => {
      if (size - lastSize < 16 * 1024) return failTimeout();
      lastSize = size;
    }, 30_000);
    progressTimer.unref?.();
  });
}

export function createSmtpServer({ access = withLiveAccess } = {}) {
  let staleCertificate = false;
  const options = {
    name: config.smtpHostname || (config.mailDomain ? `mail.${config.mailDomain}` : config.defaultDomain) || 'tempmail.local',
    banner: config.smtpBanner,
    size: MAX_BYTES,
    maxRecipients: MAX_RECIPIENTS,
    maxClients: MAX_CLIENTS,
    closeTimeout: 15_000,
    socketTimeout: 60_000,
    authOptional: true,
    disabledCommands: ['AUTH'],
    hideSTARTTLS: true,
    minVersion: 'TLSv1.2',
    onConnect(session, callback) {
      if (staleCertificate) return callback(Object.assign(new Error('SMTP TLS 证书正在更新'), { responseCode: 421 }));
      const ip = connectionIp(session);
      const count = ipConnections.get(ip) || 0;
      if (count >= MAX_CLIENTS_PER_IP) {
        const error = new Error('该来源的 SMTP 连接过多，请稍后重试');
        error.responseCode = 421;
        return callback(error);
      }
      ipConnections.set(ip, count + 1);
      session.__tempmailConnectionIp = ip;
      access(async () => { server.options.size = await effectiveMessageBytes(); }).then(() => callback(), error => callback(Object.assign(error, { responseCode: 421 })));
    },
    onClose(session) {
      const ip = session?.__tempmailConnectionIp;
      if (!ip) return;
      const count = (ipConnections.get(ip) || 1) - 1;
      if (count > 0) ipConnections.set(ip, count);
      else ipConnections.delete(ip);
    },
    onRcptTo(address, session, callback) {
      access(() => resolveMailbox(address.address))
        .then((found) => found ? callback() : callback(Object.assign(new Error('收件地址不存在'), { responseCode: 550 })))
        .catch((error) => callback(Object.assign(error, { responseCode: 451 })));
    },
    onData(stream, session, callback) {
      const ip = connectionIp(session);
      const active = dataPerIp.get(ip) || 0;
      if (activeMessages >= MAX_ACTIVE_MESSAGES || active >= 2
          || (active > 0 && activeMessages === MAX_ACTIVE_MESSAGES - 1)) {
        stream.resume();
        return callback(Object.assign(new Error('SMTP 接收繁忙，请稍后重试'), { responseCode: 451 }));
      }
      activeMessages++;
      dataPerIp.set(ip, active + 1);
      // DATA may close while the maintenance lease or settings query is pending.
      const ignoreEarlyError = () => {};
      stream.on('error', ignoreEarlyError);
      const deadline = setTimeout(() => {
        stream.destroy(new Error('SMTP DATA 接收超时'));
        for (const connection of server.connections) {
          if (connection.id === session.id) connection.close();
        }
      }, 120_000);
      deadline.unref();
      access(async () => readStream(stream, await effectiveMessageBytes())
        .finally(() => clearTimeout(deadline))
        .then(async (buffer) => {
          await assertMimeSize(buffer.length);
          // Raw MIME and decoded attachments are stored for each destination.
          if (buffer.length * session.envelope.rcptTo.length > 128 * 1024 * 1024) {
            throw Object.assign(new Error('单封邮件的大小与收件人数量组合超限，请拆分投递'), { responseCode: 552 });
          }
          return deliverReceivedMail(buffer, session.envelope.rcptTo.map((x) => x.address), {
            ...session.envelope, remoteAddress: connectionIp(session), helo: session.hostNameAppearsAs || ''
          });
        })
        )
        .then(({ missing }) => {
          if (missing.length) return callback(Object.assign(new Error('收件地址状态已变化，请重试'), { responseCode: 451 }));
          callback();
        })
        .catch((error) => {
          if (error.responseCode === 421) {
            for (const connection of server.connections) {
              if (connection.id === session.id) connection.close();
            }
          } else stream.resume();
          clearTimeout(deadline);
          console.error('[smtp] 接收失败', error.message);
          callback(Object.assign(error, { responseCode: error.responseCode || 451 }));
        }).finally(() => {
          stream.off('error', ignoreEarlyError);
          activeMessages--;
          const remaining = dataPerIp.get(ip) - 1;
          if (remaining) dataPerIp.set(ip, remaining);
          else dataPerIp.delete(ip);
        });
    },
    onError(error) { console.error('[smtp]', error.message); }
  };
  if (config.smtpTlsKeyPath && config.smtpTlsCertPath
      && (fs.existsSync(config.smtpTlsKeyPath) || fs.existsSync(config.smtpTlsCertPath))) {
    // A hostname change can precede ACME issuance. Do not serve the old pair
    // or silently downgrade connections while the TLS watcher waits for it.
    try {
      const key = fs.readFileSync(config.smtpTlsKeyPath);
      const cert = fs.readFileSync(config.smtpTlsCertPath);
      const leaf = new X509Certificate(cert);
      if (!leaf.checkPrivateKey(createPrivateKey(key)) || (config.smtpHostname && !leaf.checkHost(config.smtpHostname))
          || Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) {
        throw new Error('Invalid SMTP certificate');
      }
      Object.assign(options, { key, cert, hideSTARTTLS: false });
    } catch {
      staleCertificate = true;
      console.warn('[smtp] TLS 证书与当前主机或密钥不匹配，等待同步');
    }
  }
  if (options.hideSTARTTLS) options.disabledCommands.push('STARTTLS');
  const server = new SMTPServer(options);
  return server;
}
