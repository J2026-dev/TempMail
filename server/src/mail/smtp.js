import fs from 'node:fs';
import { SMTPServer } from 'smtp-server';
import { config } from '../config.js';
import { parseAndStoreMail, resolveMailbox } from './parser.js';

const MAX_BYTES = Math.max(1, Number(process.env.SMTP_MAX_MESSAGE_MB || 25)) * 1024 * 1024;

function readStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        const error = new Error('邮件超过接收大小限制');
        error.responseCode = 552;
        reject(error);
        stream.destroy();
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

export function createSmtpServer() {
  const options = {
    name: config.smtpHostname || (config.mailDomain ? `mail.${config.mailDomain}` : config.defaultDomain) || 'tempmail.local',
    banner: config.smtpBanner,
    size: MAX_BYTES,
    authOptional: true,
    disabledCommands: ['AUTH'],
    hideSTARTTLS: true,
    onRcptTo(address, session, callback) {
      resolveMailbox(address.address)
        .then((found) => found ? callback() : callback(Object.assign(new Error('收件地址不存在'), { responseCode: 550 })))
        .catch((error) => callback(Object.assign(error, { responseCode: 451 })));
    },
    onData(stream, session, callback) {
      readStream(stream)
        .then((buffer) => parseAndStoreMail(buffer, session.envelope.rcptTo.map((x) => x.address), session.envelope))
        .then((stored) => {
          if (!stored.length) return callback(Object.assign(new Error('没有可投递的收件箱'), { responseCode: 550 }));
          callback();
        })
        .catch((error) => {
          console.error('[smtp] 接收失败', error.message);
          callback(Object.assign(error, { responseCode: error.responseCode || 451 }));
        });
    },
    onError(error) { console.error('[smtp]', error.message); }
  };
  if (config.smtpTlsKeyPath && config.smtpTlsCertPath && fs.existsSync(config.smtpTlsKeyPath) && fs.existsSync(config.smtpTlsCertPath)) {
    options.key = fs.readFileSync(config.smtpTlsKeyPath);
    options.cert = fs.readFileSync(config.smtpTlsCertPath);
    options.hideSTARTTLS = false;
  }
  return new SMTPServer(options);
}
