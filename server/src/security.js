import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';

const scrypt = promisify(crypto.scrypt);
const ALGO = 'aes-256-gcm';

let ephemeralKey;
function masterKey() {
  if (config.masterKey) {
    const key = Buffer.from(config.masterKey, 'base64');
    if (key.length === 32) return key;
  }
  if (config.isProduction) throw new Error('MASTER_KEY 无效');
  if (!ephemeralKey) {
    console.warn('[security] 未配置有效 MASTER_KEY，开发模式使用临时密钥，重启后无法解密。');
    ephemeralKey = crypto.randomBytes(32);
  }
  return ephemeralKey;
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export async function hashAddressPassword(password) {
  return hashUserPassword(password);
}

export async function verifyAddressPassword(password, stored) {
  const value = String(stored || '');
  if (!value) return false;
  if (value.startsWith('scrypt$')) return verifyUserPassword(password, value);
  // 兼容 Cloudflare Temp Email 迁移数据中的无盐 SHA-256 密码散列。
  if (/^[a-f0-9]{64}$/i.test(stored)) return compareHash(sha256(password), stored.toLowerCase());
  return false;
}

export function compareHash(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function hashUserPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password), salt, 64);
  return `scrypt$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyUserPassword(password, stored) {
  if (!stored) return false;
  if (stored.startsWith('scrypt$')) {
    const [, saltB64, hashB64] = stored.split('$');
    if (!saltB64 || !hashB64) return false;
    const expected = Buffer.from(hashB64, 'base64url');
    const actual = await scrypt(String(password), Buffer.from(saltB64, 'base64url'), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  // 仅兼容 Cloudflare Temp Email 迁移用户的前端 SHA-256 散列；
  // 成功登录后由 authenticateUser 自动升级为带盐 scrypt。
  if (/^[a-f0-9]{64}$/i.test(stored)) return compareHash(sha256(password), stored.toLowerCase());
  return false;
}

export function encryptSecret(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, masterKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(value) {
  if (!value) return '';
  const [version, ivB64, tagB64, dataB64] = String(value).split('.');
  if (version !== 'v1' || !ivB64 || !tagB64 || !dataB64) throw new Error('加密数据格式无效');
  const decipher = crypto.createDecipheriv(ALGO, masterKey(), Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
}

export function downloadToken() {
  return randomToken(24);
}

export function safeEqualText(a, b) {
  return compareHash(a, b);
}

export function backupManifestSignature(value) {
  const key = crypto.createHmac('sha256', masterKey()).update('tempmail-backup-manifest-v2').digest();
  return crypto.createHmac('sha256', key).update(String(value)).digest('hex');
}

export function verifyBackupManifestSignature(value, signature) {
  return compareHash(backupManifestSignature(value), String(signature || '').toLowerCase());
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[ch]);
}
