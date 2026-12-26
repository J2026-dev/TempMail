import fs from 'node:fs';
import { SMTPServer } from 'smtp-server';
import { config } from '../config.js';
import { deliverReceivedMail, resolveMailbox } from './parser.js';

const MAX_BYTES = Math.max(1, Number(process.env.SMTP_MAX_MESSAGE_MB || 25)) * 1024 * 1024;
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

function readStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
    stream.on('end', () => size > MAX_BYTES || stream.sizeExceeded
      ? reject(Object.assign(new Error('邮件超过接收大小限制'), { responseCode: 552 }))
      : resolve(Buffer.concat(chunks, size)));
    stream.on('error', reject);
    stream.on('close', () => { if (!stream.readableEnded) reject(new Error('SMTP 接收连接已关闭')); });
  });
}

export function createSmtpServer() {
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
    onConnect(session, callback) {
      const ip = connectionIp(session);
      const count = ipConnections.get(ip) || 0;
      if (count >= MAX_CLIENTS_PER_IP) {
        const error = new Error('该来源的 SMTP 连接过多，请稍后重试');
        error.responseCode = 421;
        return callback(error);
      }
      ipConnections.set(ip, count + 1);
      session.__tempmailConnectionIp = ip;
      callback();
    },
    onClose(session) {
      const ip = session?.__tempmailConnectionIp;
      if (!ip) return;
      const count = (ipConnections.get(ip) || 1) - 1;
      if (count > 0) ipConnections.set(ip, count);
      else ipConnections.delete(ip);
    },
    onRcptTo(address, session, callback) {
      resolveMailbox(address.address)
        .then((found) => found ? callback() : callback(Object.assign(new Error('收件地址不存在'), { responseCode: 550 })))
        .catch((error) => callback(Object.assign(error, { responseCode: 451 })));
    },
    onData(stream, session, callback) {
      const ip = connectionIp(session);
      const active = dataPerIp.get(ip) || 0;
      if (activeMessages >= MAX_ACTIVE_MESSAGES || active >= 2) {
        stream.resume();
        return callback(Object.assign(new Error('SMTP 接收繁忙，请稍后重试'), { responseCode: 451 }));
      }
      activeMessages++;
      dataPerIp.set(ip, active + 1);
      const deadline = setTimeout(() => {
        stream.destroy(new Error('SMTP DATA 接收超时'));
        for (const connection of server.connections) {
          if (connection.id === session.id) connection.close();
        }
      }, 120_000);
      deadline.unref();
      readStream(stream)
        .finally(() => clearTimeout(deadline))
        .then((buffer) => {
          // Raw MIME and decoded attachments are stored for each destination.
          if (buffer.length * session.envelope.rcptTo.length > 128 * 1024 * 1024) {
            throw Object.assign(new Error('单封邮件的大小与收件人数量组合超限，请拆分投递'), { responseCode: 552 });
          }
          return deliverReceivedMail(buffer, session.envelope.rcptTo.map((x) => x.address), {
            ...session.envelope, remoteAddress: connectionIp(session), helo: session.hostNameAppearsAs || ''
          });
        })
        .then(({ missing }) => {
          if (missing.length) return callback(Object.assign(new Error('收件地址状态已变化，请重试'), { responseCode: 451 }));
          callback();
        })
        .catch((error) => {
          console.error('[smtp] 接收失败', error.message);
          callback(Object.assign(error, { responseCode: error.responseCode || 451 }));
        }).finally(() => {
          activeMessages--;
          const remaining = dataPerIp.get(ip) - 1;
          if (remaining) dataPerIp.set(ip, remaining);
          else dataPerIp.delete(ip);
        });
    },
    onError(error) { console.error('[smtp]', error.message); }
  };
  if (config.smtpTlsKeyPath && config.smtpTlsCertPath && fs.existsSync(config.smtpTlsKeyPath) && fs.existsSync(config.smtpTlsCertPath)) {
    options.key = fs.readFileSync(config.smtpTlsKeyPath);
    options.cert = fs.readFileSync(config.smtpTlsCertPath);
    options.hideSTARTTLS = false;
  }
  const server = new SMTPServer(options);
  return server;
}
