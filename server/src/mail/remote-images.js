import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { config } from '../config.js';
import { isBlockedIp } from '../net-utils.js';
import { requireAuth } from '../auth.js';
import { asyncRoute, rateLimit } from '../http.js';
import { webImageUrl } from './html.js';
import { sanitizeStaticSvg } from './static-svg.js';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_URL = 4096;
const MAX_ACTIVE = 8;
const MAX_WAITING = 64;
let active = 0;
const waiting = [];

async function acquireDownloadSlot() {
  if (active < MAX_ACTIVE) { active++; return; }
  if (waiting.length >= MAX_WAITING) throw Error('图片服务繁忙');
  await new Promise((resolve, reject) => {
    const resume = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(resume), 1);
      reject(Error('图片服务繁忙'));
    }, 7_000);
    waiting.push(resume);
  });
}

function releaseDownloadSlot() {
  if (waiting.length) waiting.shift()();
  else active--;
}

function signature(sessionId, payload) {
  return crypto.createHmac('sha256', config.masterKey).update('mail-image\0').update(sessionId).update('\0').update(payload).digest();
}

export function remoteImagePath(value, sessionId) {
  const url = webImageUrl(value);
  if (!sessionId || !url || url.length > MAX_URL || !config.masterKey) return '';
  const payload = Buffer.from(JSON.stringify([Date.now() + 12 * 60 * 60 * 1000, url])).toString('base64url');
  return `/api/mail-image?p=${payload}&s=${signature(sessionId, payload).toString('base64url')}`;
}

export function verifyRemoteImagePath(payload, mac, sessionId, now = Date.now()) {
  if (!sessionId || !config.masterKey || typeof payload !== 'string' || payload.length > 5600 || typeof mac !== 'string' || !/^[\w-]{43}$/.test(mac)) return '';
  const received = Buffer.from(mac, 'base64url');
  if (!crypto.timingSafeEqual(signature(sessionId, payload), received)) return '';
  try {
    const [expires, url] = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return Number.isSafeInteger(expires) && expires > now && typeof url === 'string' && url.length <= MAX_URL ? webImageUrl(url) : '';
  } catch { return ''; }
}

export function rasterImageType(data) {
  if (data.length < 12) return '';
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (data.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(data.toString('ascii', 8, 12))) return 'image/avif';
  if (data.toString('ascii', 0, 2) === 'BM') return 'image/bmp';
  if (data.readUInt32LE() === 0x00010000) return 'image/x-icon';
  return '';
}

export async function resolveRemoteImage(value, lookup = dns.lookup) {
  const source = webImageUrl(value);
  if (!source || source.length > MAX_URL) throw Error('无效的图片地址');
  const url = new URL(source);
  const hostname = url.hostname.replace(/\.$/, '');
  // Mail images use ordinary public web servers. Don't permit private DNS names,
  // numeric hosts, nonstandard ports, or requests back into this installation.
  const siteHost = new URL(config.publicUrl).hostname.replace(/\.$/, '');
  if (url.port || hostname.includes(':') || /^[\d.]+$/.test(hostname) || !hostname.includes('.') ||
      /\.(?:local|localhost|internal|home\.arpa)$/i.test(hostname) || hostname === siteHost) throw Error('不允许访问该图片地址');
  const addresses = await lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(({ address, family }) => isBlockedIp(address)
      || (family === 6 && !/^[23]/.test(address)) || address === '168.63.129.16'
      || address === config.publicIp)) throw Error('不允许访问该图片地址');
  return { url, ...(addresses.find((item) => item.family === 4) || addresses[0]) };
}

function getImage(url, address, family, signal, allowStaticSvg) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.get(url, {
      agent: false, family, signal,
      lookup: (_host, options, callback) => options.all ? callback(null, [{ address, family }]) : callback(null, address, family),
      headers: { Accept: 'image/*', 'User-Agent': 'Temp Mail Image' }
    }, (res) => {
      const { statusCode, headers } = res;
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        res.destroy();
        return resolve({ redirect: headers.location });
      }
      if (statusCode !== 200 || Number(headers['content-length']) > MAX_BYTES ||
          !['', 'identity'].includes(String(headers['content-encoding'] || '').toLowerCase())) {
        res.destroy();
        return reject(Error('图片服务器未返回可用的文件'));
      }
      const chunks = [];
      let length = 0;
      res.on('error', reject);
      res.on('data', (chunk) => {
        length += chunk.length;
        if (length > MAX_BYTES) res.destroy(Error('图片过大'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        const data = Buffer.concat(chunks, length);
        const type = rasterImageType(data);
        if (type) return resolve({ type, data });
        const advertisedType = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        let svg = null;
        try {
          if (allowStaticSvg && advertisedType === 'image/svg+xml') svg = sanitizeStaticSvg(data);
        } catch (error) { return reject(error); }
        if (!svg) return reject(Error('不支持的图片类型'));
        resolve({ type: 'image/svg+xml', data: svg });
      });
    });
    req.on('error', reject);
  });
}

export async function fetchRemoteMailImage(value, { allowStaticSvg = false } = {}) {
  await acquireDownloadSlot();
  const signal = AbortSignal.timeout(7000);
  let cancel;
  const deadline = new Promise((_, reject) => {
    cancel = () => reject(Error('图片加载超时'));
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    let next = value;
    for (let i = 0; i < 4; i++) {
      const { url, address, family } = await Promise.race([resolveRemoteImage(next), deadline]);
      const result = await getImage(url, address, family, signal, allowStaticSvg);
      if (!result.redirect) return result;
      next = new URL(result.redirect, url).href;
    }
    throw Error('图片重定向过多');
  } finally {
    signal.removeEventListener('abort', cancel);
    releaseDownloadSlot();
  }
}

export function registerRemoteImageRoute(app) {
  app.get('/api/mail-image', requireAuth, rateLimit({ action: 'mail-image', limit: 120, key: (req) => req.session.id }), asyncRoute(async (req, res) => {
    const url = verifyRemoteImagePath(req.query.p, req.query.s, req.session.id);
    if (!url) return res.sendStatus(404);
    try {
      const { type, data } = await fetchRemoteMailImage(url, { allowStaticSvg: true });
      res.set({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; sandbox" });
      res.send(data);
    } catch { res.sendStatus(502); }
  }));
}
