import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { simpleParser } from 'mailparser';
import { query } from '../db.js';
import { config } from '../config.js';
import { normalizeDomain, generateDkim, encryptedDkim } from '../domains.js';
import { hashAddressPassword, hashUserPassword } from '../security.js';
import { parseAndStoreMail } from '../mail/parser.js';

const MAX_SOURCE_BYTES = Math.max(1, Number(process.env.MAX_MIGRATION_MB || 256)) * 1024 * 1024;
const MAX_SQL_CHARS = MAX_SOURCE_BYTES;
const SOURCE_TABLES = ['users', 'address', 'users_address', 'user_roles', 'raw_mails', 'sendbox', 'settings', 'redeem_codes', 'auto_reply_mails', 'address_sender'];
const SQLITE_DENIED_ACTIONS = new Set([
  sqliteConstants.SQLITE_ATTACH,
  sqliteConstants.SQLITE_DETACH,
  sqliteConstants.SQLITE_PRAGMA,
  sqliteConstants.SQLITE_CREATE_TRIGGER,
  sqliteConstants.SQLITE_CREATE_TEMP_TRIGGER,
  sqliteConstants.SQLITE_CREATE_TEMP_TABLE,
  sqliteConstants.SQLITE_CREATE_TEMP_VIEW,
  sqliteConstants.SQLITE_CREATE_VIEW,
  sqliteConstants.SQLITE_CREATE_VTABLE,
  sqliteConstants.SQLITE_DROP_TEMP_TABLE,
  sqliteConstants.SQLITE_DROP_TEMP_VIEW,
  sqliteConstants.SQLITE_DROP_TRIGGER,
  sqliteConstants.SQLITE_DROP_VIEW,
  sqliteConstants.SQLITE_DROP_VTABLE
]);
const SQLITE_DENIED_FUNCTIONS = new Set([
  'load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer', 'zipfile'
]);
const SQLITE_SAFE_PRAGMAS = new Set([
  'foreign_keys', 'legacy_alter_table', 'defer_foreign_keys', 'recursive_triggers'
]);

function maskSqliteLiterals(sql) {
  let output = '';
  let quote = '';
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (lineComment) {
      if (ch === '\n') { lineComment = false; output += '\n'; }
      else output += ' ';
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; output += '  '; i += 1; }
      else output += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (quote) {
      if (ch === quote) {
        if (next === quote) { output += '  '; i += 1; }
        else { quote = ''; output += ' '; }
      } else output += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '-' && next === '-') { lineComment = true; output += '  '; i += 1; continue; }
    if (ch === '/' && next === '*') { blockComment = true; output += '  '; i += 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; output += ' '; continue; }
    if (ch === '[') { quote = ']'; output += ' '; continue; }
    output += ch;
  }
  return output;
}

export function unsafeSqliteSqlReason(sql) {
  const text = String(sql || '');
  if (!text.trim()) return 'SQL 导出为空';
  if (text.length > MAX_SQL_CHARS) return 'SQL 导出超过大小限制';
  const masked = maskSqliteLiterals(text);
  const rules = [
    [/\bATTACH\b/i, 'SQL 导出包含 ATTACH'],
    [/\bDETACH\b/i, 'SQL 导出包含 DETACH'],
    [/\bPRAGMA\b(?!\s+(?:foreign_keys|legacy_alter_table|defer_foreign_keys|recursive_triggers)\b)/i, 'SQL 导出包含未获允许的 PRAGMA'],
    [/\bVACUUM\s+INTO\b/i, 'SQL 导出包含 VACUUM INTO'],
    [/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?VIRTUAL\s+TABLE\b/i, 'SQL 导出包含虚拟表'],
    [/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i, 'SQL 导出包含触发器'],
    [/\b(?:load_extension|readfile|writefile|fts3_tokenizer|zipfile)\s*\(/i, 'SQL 导出包含危险 SQLite 函数']
  ];
  for (const [pattern, reason] of rules) if (pattern.test(masked)) return reason;
  return null;
}

export function hardenSqliteDatabase(db) {
  db.enableLoadExtension(false);
  db.enableDefensive?.(true);
  db.setAuthorizer((action, first, second) => {
    if (action === sqliteConstants.SQLITE_PRAGMA) {
      return SQLITE_SAFE_PRAGMAS.has(String(first || '').toLowerCase())
        ? sqliteConstants.SQLITE_OK
        : sqliteConstants.SQLITE_DENY;
    }
    if (SQLITE_DENIED_ACTIONS.has(action)) return sqliteConstants.SQLITE_DENY;
    if (action === sqliteConstants.SQLITE_FUNCTION) {
      const functionName = String(second || '').toLowerCase();
      if (SQLITE_DENIED_FUNCTIONS.has(functionName)) return sqliteConstants.SQLITE_DENY;
    }
    return sqliteConstants.SQLITE_OK;
  });
  return db;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function parseDate(value, fallback = new Date()) {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function jsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return {}; }
}

function countBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (key) map.set(key, (map.get(key) || 0) + 1);
  }
  return [...map.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count);
}

function createSqliteSource(kind, fileName, db, tempDir) {
  let closed = false;
  return {
    kind,
    fileName,
    rows(table) {
      if (!SOURCE_TABLES.includes(table)) return [];
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      return exists ? db.prepare(`SELECT * FROM "${table}"`).all() : [];
    },
    async close() {
      if (closed) return;
      closed = true;
      let closeError = null;
      try {
        db.close();
      } catch (error) {
        closeError = error;
      }
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
      } catch (error) {
        closeError ||= error;
      }
      if (closeError) throw closeError;
    }
  };
}

async function openSource(input, fileName) {
  const isPath = typeof input === 'string';
  const sourcePath = isPath ? path.resolve(input) : null;
  const stat = sourcePath ? await fs.stat(sourcePath) : null;
  const size = sourcePath ? stat.size : input?.length;
  if (!size) throw new Error('迁移文件为空');
  if (size > MAX_SOURCE_BYTES) throw new Error(`迁移文件不能超过 ${Math.round(MAX_SOURCE_BYTES / 1024 / 1024)}MB`);
  const headBuffer = sourcePath
    ? await (async () => {
      const handle = await fs.open(sourcePath, 'r');
      try {
        const buffer = Buffer.alloc(Math.min(size, 512));
        await handle.read(buffer, 0, buffer.length, 0);
        return buffer;
      } finally {
        await handle.close();
      }
    })()
    : input.subarray(0, Math.min(input.length, 512));
  const head = headBuffer.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (head.startsWith('{') || head.startsWith('[')) {
    let parsed;
    try {
      const jsonText = sourcePath ? await fs.readFile(sourcePath, 'utf8') : input.toString('utf8');
      parsed = JSON.parse(jsonText.replace(/^\uFEFF/, ''));
    } catch (error) { throw new Error(`JSON 格式无效: ${error.message}`); }
    const root = Array.isArray(parsed) ? { data: parsed } : (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed);
    const arrays = {};
    for (const name of SOURCE_TABLES) arrays[name] = asArray(root[name]);
    return {
      kind: 'json',
      fileName,
      rows(table) { return arrays[table] || []; },
      close: async () => {}
    };
  }

  await fs.mkdir(config.migrationDir, { recursive: true, mode: 0o700 });
  const tempDir = await fs.mkdtemp(path.join(config.migrationDir, 'migrate-'));
  const dbPath = path.join(tempDir, 'source.sqlite');
  const isSqlite = headBuffer.subarray(0, 16).toString('binary') === 'SQLite format 3\u0000';
  try {
    if (isSqlite) {
      if (sourcePath) await fs.copyFile(sourcePath, dbPath);
      else await fs.writeFile(dbPath, input, { mode: 0o600 });
    } else {
      const text = sourcePath ? await fs.readFile(sourcePath, 'utf8') : input.toString('utf8');
      const normalizedText = text.replace(/^\uFEFF/, '');
      if (!/CREATE\s+TABLE/i.test(normalizedText)) throw new Error('仅支持 Cloudflare Temp Email 的 SQLite 数据库、SQL 导出或 JSON 导出；Cloudflare Dashboard 导出请在 Export 中选择“Schema + Data”后重新下载');
      const unsafe = unsafeSqliteSqlReason(normalizedText);
      if (unsafe) throw new Error(`SQL 安全检查失败: ${unsafe}`);
      const db = hardenSqliteDatabase(new DatabaseSync(':memory:', { allowExtension: false }));
      try { db.exec(normalizedText); } catch (error) { throw new Error(`SQL 导出解析失败: ${error.message}`); }
      // Cloudflare Dashboard 和 wrangler 的 D1 导出都会先写入这个 PRAGMA。
      const isCloudflareD1Export = /^\s*PRAGMA\s+defer_foreign_keys\s*=\s*(?:TRUE|ON)\s*;\s*$/im.test(normalizedText);
      return createSqliteSource(isCloudflareD1Export ? 'cloudflare-d1-sql' : 'sql', fileName, db, tempDir);
    }
    const db = hardenSqliteDatabase(new DatabaseSync(dbPath, { readOnly: true, allowExtension: false }));
    return createSqliteSource('sqlite', fileName, db, tempDir);
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function sourceSummary(source) {
  const users = source.rows('users');
  const addresses = source.rows('address');
  const rawMails = source.rows('raw_mails');
  const sendbox = source.rows('sendbox');
  const roleMap = new Map(source.rows('user_roles').map((row) => [String(row.user_id), String(row.role_text || '').toLowerCase()]));
  const userIds = new Set(users.map((row) => String(row.id)));
  const addressIds = new Set(addresses.map((row) => String(row.id)));
  const owners = source.rows('users_address');
  const domains = countBy(addresses, (row) => String(row.name || '').split('@').pop()?.toLowerCase());
  const warnings = [];

  if (!users.length && !addresses.length) warnings.push('未发现 users 或 address 数据，请确认导出文件是否完整。');
  if (source.rows('redeem_codes').length) warnings.push('兑换码未自动迁移，请在新后台重新生成。');
  if (source.rows('auto_reply_mails').length) warnings.push('Cloudflare 自动回复规则未自动迁移。');
  if (source.rows('address_sender').length) warnings.push('Cloudflare 发件余额记录未迁移，发件开关已导入，本系统使用每日发件额度。');
  if (source.rows('settings').some((row) => /admin|password|jwt|secret/i.test(String(row.key || '')))) warnings.push('源站密钥、管理员密码等敏感设置已跳过，不会导入。');
  const unmappedOwners = owners.filter((row) => !userIds.has(String(row.user_id)) || !addressIds.has(String(row.address_id))).length;
  if (unmappedOwners) warnings.push(`${unmappedOwners} 条邮箱归属关系引用了不存在的用户或邮箱，将按无主邮箱导入。`);
  const unknownRaw = rawMails.filter((row) => !addresses.some((address) => String(address.name || '').toLowerCase() === String(row.address || '').toLowerCase())).length;
  if (unknownRaw) warnings.push(`${unknownRaw} 封邮件对应的邮箱不在 address 表中，将自动创建对应邮箱。`);

  return {
    sourceType: source.kind,
    fileName: source.fileName,
    counts: {
      users: users.length,
      admins: users.filter((row) => /admin/.test(roleMap.get(String(row.id)) || '')).length,
      addresses: addresses.length,
      rawMails: rawMails.length,
      sentMessages: sendbox.length,
      domains: [...new Set(domains.map((item) => item.key))].length,
      redeemCodes: source.rows('redeem_codes').length
    },
    domains,
    warnings
  };
}

async function ensureDomain(name) {
  const domainName = normalizeDomain(name);
  const existing = await query('SELECT * FROM domains WHERE lower(name)=lower($1)', [domainName]);
  if (existing.rows[0]) return existing.rows[0];
  const keys = generateDkim();
  const inserted = await query(
    `INSERT INTO domains (name,status,dkim_selector,dkim_private_key_enc,dkim_public_key,dns_verified_at)
     VALUES($1,'pending','tempmail',$2,$3,NULL)
     ON CONFLICT(name) DO UPDATE SET updated_at=now() RETURNING *`,
    [domainName, encryptedDkim(keys), keys.publicKey]
  );
  return inserted.rows[0];
}

function splitAddress(rawAddress) {
  const address = String(rawAddress || '').trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at < 1 || at === address.length - 1 || address.length > 320) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(local)) return null;
  try { normalizeDomain(domain); } catch { return null; }
  return { address, local, domain };
}

function normalizeImportedBoolean(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'enabled'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', 'disabled'].includes(normalized)) return false;
  return fallback;
}

async function ensureMailbox(rawAddress, {
  password = '',
  ownerUserId = null,
  expiresAt = null,
  sourceId = null,
  canSend = true,
  canReceive = true
} = {}) {
  const parts = splitAddress(rawAddress);
  if (!parts) return null;
  const existing = await query(
    'SELECT * FROM mailboxes WHERE lower(address)=lower($1) AND deleted_at IS NULL LIMIT 1',
    [parts.address]
  );
  if (existing.rows[0]) return existing.rows[0];
  const domain = await ensureDomain(parts.domain);
  const generated = crypto.randomBytes(9).toString('base64url');
  const inserted = await query(
    `INSERT INTO mailboxes(address,local_part,domain_id,owner_user_id,password_hash,label,expires_at,can_send,can_receive,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) RETURNING *`,
    [
      parts.address,
      parts.local,
      domain.id,
      ownerUserId,
      await hashAddressPassword(password || generated),
      'Cloudflare 迁移',
      expiresAt,
      canSend,
      canReceive
    ]
  );
  if (sourceId !== null) inserted.rows[0]._sourceId = sourceId;
  return inserted.rows[0];
}

async function importUsers(source, report) {
  const users = source.rows('users');
  const roles = new Map(source.rows('user_roles').map((row) => [String(row.user_id), String(row.role_text || '').toLowerCase()]));
  const mapping = new Map();
  for (const row of users) {
    const email = String(row.user_email || row.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) { report.skipped.users += 1; continue; }
    const role = /admin|super/.test(roles.get(String(row.id)) || '') ? 'admin' : 'user';
    const info = jsonObject(row.user_info);
    const existing = await query('SELECT id,email,role FROM users WHERE lower(email)=lower($1)', [email]);
    if (existing.rows[0]) {
      mapping.set(String(row.id), existing.rows[0].id);
      if (role === 'admin' && existing.rows[0].role !== 'admin') {
        await query("UPDATE users SET role='admin',updated_at=now() WHERE id=$1", [existing.rows[0].id]);
      }
      report.skipped.users += 1;
      continue;
    }
    const supplied = String(row.password || '');
    const passwordHash = /^[a-f0-9]{64}$/i.test(supplied) ? supplied.toLowerCase() : await hashUserPassword(supplied || crypto.randomBytes(18).toString('base64url'));
    const inserted = await query(
      `INSERT INTO users(email,password_hash,role,display_name,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,now()) RETURNING id`,
      [email, passwordHash, role, String(info.name || info.nickname || '').slice(0, 80), parseDate(row.created_at)]
    );
    mapping.set(String(row.id), inserted.rows[0].id);
    report.imported.users += 1;
    if (role === 'admin') report.imported.admins += 1;
  }
  return mapping;
}

async function importAddresses(source, report, userMapping) {
  const usersAddress = source.rows('users_address');
  const ownerByAddressId = new Map(usersAddress.map((row) => [String(row.address_id), String(row.user_id)]));
  const senderRows = source.rows('address_sender');
  const senderByAddress = new Map(
    senderRows
      .filter((row) => row.address)
      .map((row) => [String(row.address).trim().toLowerCase(), row])
  );
  const senderByAddressId = new Map(
    senderRows
      .filter((row) => row.address_id !== undefined && row.address_id !== null)
      .map((row) => [String(row.address_id), row])
  );
  const mapping = new Map();
  for (const row of source.rows('address')) {
    const parts = splitAddress(row.name);
    if (!parts) { report.skipped.addresses += 1; continue; }
    const ownerKey = ownerByAddressId.get(String(row.id));
    const ownerUserId = ownerKey ? userMapping.get(ownerKey) || null : null;
    const sender = senderByAddress.get(parts.address) || senderByAddressId.get(String(row.id));
    const mailbox = await ensureMailbox(parts.address, {
      password: String(row.password || ''),
      ownerUserId,
      expiresAt: row.expires_at ? parseDate(row.expires_at) : null,
      sourceId: row.id,
      canSend: normalizeImportedBoolean(sender?.enabled, true),
      canReceive: true
    }).catch((error) => {
      report.warnings.push(`邮箱 ${parts.address} 导入失败: ${error.message}`);
      return null;
    });
    if (!mailbox) { report.skipped.addresses += 1; continue; }
    mapping.set(String(row.id), mailbox.id);
    report.imported.addresses += 1;
  }
  return mapping;
}

async function mailboxByAddress(address) {
  const { rows } = await query('SELECT * FROM mailboxes WHERE lower(address)=lower($1) AND deleted_at IS NULL LIMIT 1', [address]);
  return rows[0] || null;
}

async function importRawMails(source, report) {
  const rawMails = source.rows('raw_mails').sort((a, b) => parseDate(a.created_at).getTime() - parseDate(b.created_at).getTime());
  for (const row of rawMails) {
    const address = String(row.address || '').toLowerCase();
    let mailbox = await mailboxByAddress(address);
    if (!mailbox) {
      mailbox = await ensureMailbox(address, { password: '', expiresAt: null, sourceId: row.address, canReceive: true });
      if (mailbox) report.imported.autoMailboxes += 1;
    }
    if (!mailbox) { report.skipped.rawMails += 1; continue; }
    let raw;
    if (row.raw_blob) raw = Buffer.from(row.raw_blob);
    else if (row.raw) raw = Buffer.isBuffer(row.raw) ? row.raw : Buffer.from(String(row.raw));
    if (!raw?.length) { report.skipped.rawMails += 1; continue; }
    try {
      const stored = await parseAndStoreMail(raw, [address], { mailFrom: String(row.source || '') });
      if (!stored.length) {
        report.skipped.duplicateMessages += 1;
        continue;
      }
      for (const item of stored) {
        await query(
          'UPDATE messages SET received_at=$2,is_unread=$3,headers=headers||$4::jsonb WHERE id=$1',
          [item.id, parseDate(row.created_at), row.is_unread === undefined ? true : Boolean(row.is_unread), JSON.stringify({ migratedFrom: 'cloudflare_temp_email', sourceId: String(row.id) })]
        );
      }
      report.imported.rawMails += 1;
    } catch (error) {
      report.skipped.rawMails += 1;
      if (report.errors.length < 20) report.errors.push(`邮件 ${row.id}: ${error.message}`);
    }
  }
}

async function importSentMessages(source, report) {
  for (const row of source.rows('sendbox')) {
    const address = String(row.address || '').toLowerCase();
    const mailbox = await mailboxByAddress(address);
    if (!mailbox || !row.raw) { report.skipped.sentMessages += 1; continue; }
    try {
      const parsed = await simpleParser(Buffer.from(String(row.raw)), { skipImageLinks: true });
      const messageId = String(parsed.messageId || '');
      if (messageId) {
        const duplicate = await query('SELECT 1 FROM sent_messages WHERE mailbox_id=$1 AND message_id=$2', [mailbox.id, messageId]);
        if (duplicate.rows[0]) { report.skipped.duplicateSent += 1; continue; }
      }
      const to = (parsed.to?.value || []).map((item) => String(item.address || '').toLowerCase()).filter(Boolean);
      const cc = (parsed.cc?.value || []).map((item) => String(item.address || '').toLowerCase()).filter(Boolean);
      const inserted = await query(
        `INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,cc_addresses,bcc_addresses,subject,text_body,html_body,status,message_id,created_at,updated_at,sent_at)
         VALUES($1,$2,$3::jsonb,$4::jsonb,'[]'::jsonb,$5,$6,$7,'sent',$8,$9,now(),$9) RETURNING id`,
        [mailbox.id, address, JSON.stringify(to), JSON.stringify(cc), String(parsed.subject || '').slice(0, 500), String(parsed.text || ''), parsed.html || null, messageId || null, parseDate(row.created_at)]
      );
      for (const attachment of parsed.attachments || []) {
        if (!attachment.content || attachment.content.length > 20 * 1024 * 1024) continue;
        await query(
          'INSERT INTO attachments(sent_message_id,filename,content_type,content_id,size_bytes,data) VALUES($1,$2,$3,$4,$5,$6)',
          [inserted.rows[0].id, String(attachment.filename || 'attachment.bin').slice(0, 255), String(attachment.contentType || 'application/octet-stream'), attachment.cid || null, attachment.content.length, attachment.content]
        );
      }
      report.imported.sentMessages += 1;
    } catch (error) {
      report.skipped.sentMessages += 1;
      if (report.errors.length < 20) report.errors.push(`发件 ${row.id}: ${error.message}`);
    }
  }
}

export async function migrateCloudflareBackup(input, { fileName = 'cloudflare-export.db', dryRun = false } = {}) {
  const source = await openSource(input, fileName);
  const report = {
    sourceType: source.kind,
    fileName,
    dryRun: Boolean(dryRun),
    startedAt: new Date().toISOString(),
    completedAt: null,
    counts: {},
    imported: { users: 0, admins: 0, addresses: 0, autoMailboxes: 0, rawMails: 0, sentMessages: 0 },
    skipped: { users: 0, addresses: 0, rawMails: 0, sentMessages: 0, duplicateMessages: 0, duplicateSent: 0 },
    warnings: [],
    errors: [],
    domains: []
  };
  try {
    Object.assign(report, sourceSummary(source));
    report.dryRun = Boolean(dryRun);
    if (dryRun) return report;
    const userMapping = await importUsers(source, report);
    const addressMapping = await importAddresses(source, report, userMapping);
    report.mappedAddresses = addressMapping.size;
    await importRawMails(source, report);
    await importSentMessages(source, report);
    const domainRows = await query("SELECT name,status,dns_verified_at FROM domains WHERE name = ANY($1::text[]) ORDER BY name", [report.domains.map((item) => item.key)]);
    report.domains = domainRows.rows;
    report.completedAt = new Date().toISOString();
    return report;
  } finally {
    await source.close();
  }
}

export const migrationSourceTables = SOURCE_TABLES;
