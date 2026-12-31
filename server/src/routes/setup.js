import express from 'express';
import dns from 'node:dns/promises';
import { z } from 'zod';
import { query } from '../db.js';
import { config } from '../config.js';
import { asyncRoute, sendData, ApiError } from '../http.js';
import { requireAdmin } from '../auth.js';
import { getSetting, setSettings } from '../settings.js';
import { normalizeDomain, generateDkim, encryptedDkim, dnsRecords } from '../domains.js';
import { audit } from '../audit.js';
import { checkSetupSpf } from '../mail/spf.js';

const router = express.Router();

function cleanHost(value) {
  return String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
}

function validHost(value) {
  const host = cleanHost(value);
  if (!host || host.length > 253 || host.includes('/') || host.includes(' ')) throw new ApiError(400, '域名格式无效', 'invalid_domain');
  return host;
}

async function domainDetails(domainName) {
  const { rows } = await query('SELECT * FROM domains WHERE lower(name)=lower($1)', [domainName]);
  const record = rows[0];
  if (!record) return null;
  const smtpHostname = config.smtpHostname || String(await getSetting('smtp_hostname', `mail.${record.name}`));
  const publicIp = config.publicIp || String(await getSetting('public_ip', ''));
  return {
    name: record.name,
    status: record.status,
    selector: record.dkim_selector,
    publicKey: record.dkim_public_key,
    dnsVerifiedAt: record.dns_verified_at,
    records: dnsRecords(record.name, record.dkim_selector, record.dkim_public_key || '', smtpHostname, publicIp)
  };
}

router.get('/status', asyncRoute(async (req, res) => {
  const authenticated = Boolean(req.session?.userId);
  const isAdmin = authenticated && req.session.role === 'admin';
  const [completed, appName] = await Promise.all([
    getSetting('setup_completed', false),
    getSetting('app_name', config.appName)
  ]);
  const status = { authenticated, isAdmin, completed: Boolean(completed), appName };
  if (!isAdmin) return sendData(res, status);

  const [storedDomain, registrationEnabled, anonymousEnabled] = await Promise.all([
    getSetting('default_domain', config.defaultDomain || ''),
    getSetting('registration_enabled', false),
    getSetting('anonymous_mailbox_enabled', false)
  ]);
  const domain = storedDomain ? await domainDetails(storedDomain) : null;
  sendData(res, {
    ...status,
    webDomain: config.webDomain || String(await getSetting('web_domain', '')),
    defaultDomain: storedDomain || '',
    smtpHostname: config.smtpHostname || (storedDomain ? `mail.${storedDomain}` : ''),
    publicIp: config.publicIp,
    httpsManaged: Boolean(config.webDomain && config.publicUrl.startsWith('https://')),
    registrationEnabled: registrationEnabled === true,
    anonymousEnabled: anonymousEnabled === true,
    domain
  });
}));

router.post('/', requireAdmin, asyncRoute(async (req, res) => {
  const input = z.object({
    appName: z.string().trim().min(1).max(80),
    webDomain: z.string().trim().max(253).optional().default(''),
    mailDomain: z.string().trim().min(3).max(253),
    publicIp: z.string().trim().max(64).optional().default(''),
    registrationEnabled: z.boolean().optional(),
    anonymousEnabled: z.boolean().optional()
  }).parse(req.body || {});

  const mailDomain = normalizeDomain(input.mailDomain);
  const webDomain = input.webDomain ? validHost(input.webDomain) : config.webDomain || '';
  if (webDomain) {
    try { normalizeDomain(webDomain); }
    catch { throw new ApiError(400, '网页域名格式无效', 'invalid_web_domain'); }
  }

  let domain = (await query('SELECT * FROM domains WHERE lower(name)=lower($1)', [mailDomain])).rows[0];
  if (!domain) {
    const keys = generateDkim();
    domain = (await query(
      `INSERT INTO domains(name,status,dkim_selector,dkim_private_key_enc,dkim_public_key)
       VALUES($1,'active','tempmail',$2,$3) RETURNING *`,
      [mailDomain, encryptedDkim(keys), keys.publicKey]
    )).rows[0];
  } else if (domain.status !== 'active') {
    throw new ApiError(409, '该邮箱域名尚未启用。请先在后台域名管理中手动启用，或选择其他域名。', 'domain_inactive');
  }

  const settings = {
    app_name: input.appName,
    setup_completed: true,
    default_domain: mailDomain,
    web_domain: webDomain,
    public_ip: input.publicIp || config.publicIp || ''
  };
  if (input.registrationEnabled !== undefined) settings.registration_enabled = input.registrationEnabled;
  if (input.anonymousEnabled !== undefined) settings.anonymous_mailbox_enabled = input.anonymousEnabled;
  await setSettings(settings);
  await audit(req, 'setup.complete', { targetType: 'domain', targetId: domain.id, metadata: { mailDomain, webDomain } });
  const details = await domainDetails(mailDomain);
  sendData(res, {
    completed: true,
    appName: input.appName,
    webDomain,
    defaultDomain: mailDomain,
    publicIp: input.publicIp || config.publicIp || '',
    https: {
      managedBy: 'Caddy',
      note: 'Caddy 会根据 WEB_DOMAIN 自动申请并续期证书。若在网页中修改域名，请同步修改服务器 .env 并重启 tempmail-caddy。',
      command: 'docker compose up -d --force-recreate tempmail-caddy'
    },
    domain: details
  });
}));

router.post('/dns-check', requireAdmin, asyncRoute(async (req, res) => {
  const input = z.object({ domain: z.string().trim().min(3).max(253).optional(), publicIp: z.string().trim().max(64).optional() }).parse(req.body || {});
  const domain = normalizeDomain(input.domain || await getSetting('default_domain', config.defaultDomain));
  const details = await domainDetails(domain);
  if (!details) throw new ApiError(404, '域名不存在', 'domain_not_found');
  const host = String(config.smtpHostname || await getSetting('smtp_hostname', `mail.${domain}`)).trim().toLowerCase().replace(/\.$/, '');
  const expectedIp = input.publicIp || config.publicIp || await getSetting('public_ip', '');
  const checks = [];
  const verify = async (name, type, fn) => {
    try { checks.push({ name, type, ok: true, values: await fn() }); }
    catch (error) { checks.push({ name, type, ok: false, values: [], error: error.code || error.message }); }
  };
  await verify('@', 'MX', () => dns.resolveMx(domain));
  await verify('@', 'TXT (SPF)', async () => (await dns.resolveTxt(domain)).map((parts) => parts.join('')).filter((text) => /^v=spf1(?:\s|$)/i.test(text)));
  await verify(`${details.selector}._domainkey`, 'TXT (DKIM)', async () => (await dns.resolveTxt(`${details.selector}._domainkey.${domain}`)).map((parts) => parts.join('')).filter((text) => /^v=DKIM1/i.test(text)));
  await verify('_dmarc', 'TXT (DMARC)', async () => (await dns.resolveTxt(`_dmarc.${domain}`)).map((parts) => parts.join('')).filter((text) => /^v=DMARC1/i.test(text)));
  if (host === domain) {
    const spfValues = checks.find((item) => item.type === 'TXT (SPF)')?.values || [];
    checks.push({
      name: host,
      type: 'TXT (HELO SPF)',
      ok: spfValues.length > 0,
      values: spfValues,
      note: 'SMTP 主机名与邮箱域名相同，共用主域 SPF；不要再添加第二条同名 SPF'
    });
  } else {
    await verify(host, 'TXT (HELO SPF)', async () => (await dns.resolveTxt(host)).map((parts) => parts.join('')).filter((text) => /^v=spf1(?:\s|$)/i.test(text)));
  }
  await verify(host, 'A', () => dns.resolve4(host));
  await verify(host, 'AAAA', () => dns.resolve6(host));
  const mx = checks.find((item) => item.type === 'MX');
  const mxOk = Boolean(mx?.values?.some((item) => String(item.exchange || '').toLowerCase().replace(/\.$/, '') === host.toLowerCase()));
  const aOk = checks.some((item) => (item.type === 'A' || item.type === 'AAAA') && item.ok && (!expectedIp || item.values.includes(expectedIp)));
  const spf = checks.find((item) => item.type === 'TXT (SPF)');
  const heloSpf = checks.find((item) => item.type === 'TXT (HELO SPF)');
  const dkim = checks.find((item) => item.type === 'TXT (DKIM)');
  const dmarc = checks.find((item) => item.type === 'TXT (DMARC)');
  const spfStatus = checkSetupSpf(spf?.values, { host, domain, expectedIp, mxMatches: mxOk, hostMatches: aOk });
  const heloSpfStatus = host === domain ? spfStatus : checkSetupSpf(heloSpf?.values, { host, domain: host, expectedIp, mxMatches: false, hostMatches: aOk });
  spf.ok = spfStatus === 'matched';
  heloSpf.ok = heloSpfStatus === 'matched';
  const allOk = mxOk && aOk && spf.ok && Boolean(dkim?.ok && dkim.values?.[0]?.includes(details.publicKey)) && Boolean(dmarc?.ok && dmarc.values?.length);
  if (allOk) await query('UPDATE domains SET dns_verified_at=now(),updated_at=now() WHERE lower(name)=lower($1)', [domain]);
  sendData(res, {
    domain,
    host,
    expectedIp: expectedIp || null,
    checks,
    summary: {
      mx: mxOk,
      address: aOk,
      spf: Boolean(spf?.ok),
      spfStatus,
      heloSpf: Boolean(heloSpf?.ok && heloSpf.values?.length),
      dkim: Boolean(dkim?.ok && dkim.values?.[0]?.includes(details.publicKey)),
      dmarc: Boolean(dmarc?.ok),
      all: allOk
    },
    recommendations: host === domain || (heloSpf?.ok && heloSpf.values?.length)
      ? []
      : [`建议核对 ${host} 的 HELO SPF。如果该主机还没有 SPF，可添加 TXT 记录 "v=spf1 a -all"；已有记录时请修改原记录，不要新增第二条。`],
    ptr: {
      expected: host,
      note: 'PTR/rDNS 需在 VPS 服务商控制台设置，DNS 查询无法代替服务商配置。发信还要求 VPS 出站 25/TCP 未封锁。'
    }
  });
}));

export default router;
