import crypto from 'node:crypto';
import { encryptSecret } from './security.js';

export function normalizeDomain(value) {
  const domain = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error('域名格式无效');
  }
  return domain;
}

export function normalizeMailboxLocalPart(value) {
  const local = String(value || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(local)) {
    throw new Error('邮箱前缀格式无效');
  }
  return local;
}

export function isUsableCatchAllMailbox(mailbox, domainId, now = new Date()) {
  if (!mailbox || !domainId) return false;
  const mailboxDomainId = mailbox.domain_id ?? mailbox.domainId;
  if (String(mailboxDomainId || '') !== String(domainId)) return false;
  if (mailbox.deleted_at || mailbox.disabled) return false;
  if (mailbox.can_receive === false) return false;
  if (!mailbox.expires_at) return true;
  const expiresAt = new Date(mailbox.expires_at);
  return !Number.isNaN(expiresAt.getTime()) && expiresAt > now;
}

export function generateDkim() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).replace(/-----(BEGIN|END) PUBLIC KEY-----|\r?\n/g, '')
  };
}

export function encryptedDkim(keys) { return encryptSecret(keys.privateKey); }

export function dnsRecords(domain, selector, publicKey, smtpHostname = '', publicIp = '') {
  const mailHost = String(smtpHostname || `mail.${domain}`).trim().toLowerCase().replace(/\.$/, '');
  const ip = String(publicIp || '').trim();
  const records = {
    mx: {
      type: 'MX',
      name: '@',
      value: `10 ${mailHost}`,
      note: `主机 @ 代表 ${domain}；目标必须是 ${mailHost}，不能填 VPS IP，也不要填 ${domain} 自身`
    },
    spf: {
      type: 'TXT',
      name: '@',
      value: 'v=spf1 a mx ~all',
      note: mailHost === domain
        ? `@ 代表 ${domain}；一条 SPF 同时覆盖主域和 SMTP HELO/EHLO，不要重复添加第二条`
        : `@ 代表 ${domain}；一个域名只保留一条 SPF`
    },
    dkim: {
      type: 'TXT',
      name: `${selector}._domainkey`,
      value: `v=DKIM1; k=rsa; p=${publicKey}`,
      note: `多数面板填相对名称；完整名称为 ${selector}._domainkey.${domain}`
    },
    dmarc: {
      type: 'TXT',
      name: '_dmarc',
      value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${domain}; adkim=s; aspf=s`,
      note: `完整名称为 _dmarc.${domain}`
    },
    mailHost: {
      type: 'A / AAAA',
      name: mailHost,
      value: ip || 'VPS 公网 IP',
      note: `指向本机；MX 目标和 STARTTLS 都使用此主机名，PTR/rDNS 也设为 ${mailHost}`
    }
  };
  if (mailHost !== domain) {
    records.heloSpf = {
      type: 'TXT',
      name: mailHost,
      value: 'v=spf1 a -all',
      note: `可选但推荐；用于 SMTP HELO/EHLO 主机名 ${mailHost}，与 @ 的主域 SPF 是两条独立记录`
    };
  }
  return records;
}
