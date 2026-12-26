import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { query, transaction } from '../db.js';
import { boundedInt, config } from '../config.js';
import { normalizeDomain, generateDkim, encryptedDkim } from '../domains.js';
import { hashAddressPassword } from '../security.js';
import { getDefaultMailboxPermissions } from '../mailbox-permissions.js';
import { parseMailMime, storeReceivedArchive, cleanHtml } from '../mail/parser.js';
import { htmlToText } from '../mail/html.js';

// JSON and SQL exports are materialized in memory during parsing/import. Cap
// the configurable upload limit to the documented default to bound expansion.
export const MAX_SOURCE_BYTES = boundedInt(process.env.MAX_MIGRATION_MB, 256, 1, 256) * 1024 * 1024;
const MAX_SQL_CHARS = MAX_SOURCE_BYTES;
const SOURCE_TABLES = ['address', 'raw_mails', 'sendbox'];
const MAX_MAIL_BYTES = 32 * 1024 * 1024;
const decompress = promisify(gunzip);
export class CloudflareSourceError extends Error {}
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
  'load_extension', 'readfile', 'writefile', 'edit', 'zeroblob', 'randomblob', 'fts3_tokenizer', 'zipfile'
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
    [/\b(?:WITH\s+RECURSIVE|randomblob|zeroblob)\b/i, 'SQL 导出包含不支持的高开销表达式'],
    [/\bATTACH\b/i, 'SQL 导出包含 ATTACH'],
    [/\bDETACH\b/i, 'SQL 导出包含 DETACH'],
    [/\bPRAGMA\b(?!\s+(?:foreign_keys|legacy_alter_table|defer_foreign_keys|recursive_triggers)\b)/i, 'SQL 导出包含未获允许的 PRAGMA'],
    [/\bVACUUM\b/i, 'SQL 导出包含 VACUUM INTO'],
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

function parseDate(value, fallback) {
  if (!value) return fallback;
  if (typeof value === 'bigint') value = Number(value);
  // D1's CURRENT_TIMESTAMP uses UTC without a timezone suffix.
  const date = new Date(typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

// DatabaseSync.exec cannot be interrupted from its own event loop. Keep it
// outside the HTTP process and discard incomplete imports on any failure.
async function materializeSql(sql, dbPath) {
  const input = dbPath + '.sql';
  await fs.writeFile(input, sql, { mode: 0o600, flag: 'wx' });
  const worker = fileURLToPath(new URL('../cli/import-sql.js', import.meta.url));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=768', worker, input, dbPath], {
      windowsHide: true, stdio: 'ignore', timeout: 30_000, killSignal: 'SIGKILL'
    });
    const fail = () => reject(new CloudflareSourceError('SQL 导出解析失败或超出资源限制，请检查导出文件'));
    child.once('error', fail);
    child.once('close', code => code === 0 ? resolve() : fail());
  });
}

function createSqliteSource(kind, fileName, db, tempDir) {
  let closed = false;
  return {
    kind,
    fileName,
    has(table) {
      return SOURCE_TABLES.includes(table) && Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    },
    rows(table) {
      if (!this.has(table)) return [];
      const statement = db.prepare(`SELECT * FROM "${table}"`);
      statement.setReadBigInts(true);
      return statement.iterate();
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
  if (!size) throw new CloudflareSourceError('迁移文件为空');
  if (size > MAX_SOURCE_BYTES) throw new CloudflareSourceError(`迁移文件不能超过 ${Math.round(MAX_SOURCE_BYTES / 1024 / 1024)}MB`);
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
  if (head.startsWith('{') || head.startsWith('[') || /\.json$/i.test(fileName)) {
    let parsed;
    try {
      const jsonText = sourcePath ? await fs.readFile(sourcePath, 'utf8') : input.toString('utf8');
      parsed = JSON.parse(jsonText.replace(/^\uFEFF/, ''));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new CloudflareSourceError('JSON 格式无效');
    }
    const root = parsed?.data ?? parsed;
    return {
      kind: 'json',
      fileName,
      has(table) { return SOURCE_TABLES.includes(table) && Array.isArray(root?.[table]); },
      rows(table) { return this.has(table) ? root[table] : []; },
      close: async () => {}
    };
  }

  await fs.mkdir(config.migrationDir, { recursive: true, mode: 0o700 });
  const tempDir = await fs.mkdtemp(path.join(config.migrationDir, 'migrate-'));
  const dbPath = path.join(tempDir, 'source.sqlite');
  const isSqlite = headBuffer.subarray(0, 16).toString('binary') === 'SQLite format 3\u0000';
  let db;
  try {
    if (isSqlite) {
      if (sourcePath) await fs.copyFile(sourcePath, dbPath);
      else await fs.writeFile(dbPath, input, { mode: 0o600 });
    } else {
      const text = sourcePath ? await fs.readFile(sourcePath, 'utf8') : input.toString('utf8');
      const normalizedText = text.replace(/^\uFEFF/, '');
      if (!/CREATE\s+TABLE/i.test(normalizedText)) throw new CloudflareSourceError('仅支持 Cloudflare Temp Email 的 SQLite 数据库、SQL 导出或 JSON 导出；Cloudflare Dashboard 导出请在 Export 中选择“Schema + Data”后重新下载');
      const unsafe = unsafeSqliteSqlReason(normalizedText);
      if (unsafe) throw new CloudflareSourceError(`SQL 安全检查失败: ${unsafe}`);
      await materializeSql(normalizedText, dbPath);
      db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
      hardenSqliteDatabase(db);
      // Cloudflare Dashboard 和 wrangler 的 D1 导出都会先写入这个 PRAGMA。
      const isCloudflareD1Export = /^\s*PRAGMA\s+defer_foreign_keys\s*=\s*(?:TRUE|ON)\s*;\s*$/im.test(normalizedText);
      return createSqliteSource(isCloudflareD1Export ? 'cloudflare-d1-sql' : 'sql', fileName, db, tempDir);
    }
    db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    hardenSqliteDatabase(db);
    return createSqliteSource('sqlite', fileName, db, tempDir);
  } catch (error) {
    try { db?.close(); }
    finally { await fs.rm(tempDir, { recursive: true, force: true }); }
    throw error;
  }
}

function splitAddress(value) {
  if (typeof value !== 'string') return null;
  const address = value.trim().toLowerCase();
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  const local = address.slice(0, at);
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  try {
    const domain = normalizeDomain(address.slice(at + 1));
    return { address: `${local}@${domain}`, local, domain };
  } catch { return null; }
}

async function ensureDomain(name) {
  const { rows: [existing] } = await query('SELECT id FROM domains WHERE name=$1', [name]);
  if (existing) return existing;
  const keys = generateDkim();
  const { rows: [created] } = await query(
    `INSERT INTO domains (name,status,dkim_selector,dkim_private_key_enc,dkim_public_key)
     VALUES($1,'pending','tempmail',$2,$3) ON CONFLICT(name) DO NOTHING RETURNING id`,
    [name, encryptedDkim(keys), keys.publicKey]
  );
  return created || (await query('SELECT id FROM domains WHERE name=$1', [name])).rows[0];
}

function mailboxImporter(report) {
  const mailboxes = new Map();
  const domains = new Map();
  let permissions;
  async function find(parts, fromHistory) {
    const { rows: [existing] } = await query(
      'SELECT id,address FROM mailboxes WHERE lower(address)=$1 AND deleted_at IS NULL', [parts.address]
    );
    if (existing) { report.existingMailboxes++; return existing; }
    if (!domains.has(parts.domain)) domains.set(parts.domain, ensureDomain(parts.domain));
    const domain = await domains.get(parts.domain);
    permissions ??= await getDefaultMailboxPermissions();
    const { rows: [created] } = await query(
      `INSERT INTO mailboxes(address,local_part,domain_id,password_hash,label,can_send,can_receive)
       VALUES($1,$2,$3,$4,'Cloudflare 迁移',$5,$6)
       ON CONFLICT (lower(address)) WHERE deleted_at IS NULL DO NOTHING RETURNING id,address`,
      [parts.address, parts.local, domain.id, await hashAddressPassword(crypto.randomBytes(24).toString('base64url')), permissions.canSend, permissions.canReceive]
    );
    if (created) {
      report.imported[fromHistory ? 'autoMailboxes' : 'addresses']++;
      return created;
    }
    const { rows: [concurrent] } = await query('SELECT id,address FROM mailboxes WHERE lower(address)=$1 AND deleted_at IS NULL', [parts.address]);
    if (!concurrent) throw new Error('Destination mailbox unavailable');
    report.existingMailboxes++;
    return concurrent;
  }
  return (parts, fromHistory = false) => {
    if (!mailboxes.has(parts.address)) mailboxes.set(parts.address, find(parts, fromHistory));
    return mailboxes.get(parts.address);
  };
}

class InvalidMigrationRow extends Error {}

function asBlob(value) {
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const bytes = Array.isArray(value) ? value : value?.type === 'Buffer' ? value.data : null;
  if (Array.isArray(bytes) && bytes.length <= MAX_MAIL_BYTES && bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return Buffer.from(bytes);
  return null;
}

async function decodeMail(row) {
  if (row.raw_blob != null && row.raw_blob !== '') {
    try {
      const blob = asBlob(row.raw_blob);
      if (!blob?.length || blob.length > MAX_MAIL_BYTES) throw new Error('invalid blob');
      const raw = await decompress(blob, { maxOutputLength: MAX_MAIL_BYTES });
      if (!raw.length) throw new Error('empty blob');
      return raw;
    } catch {
      if (!row.raw) throw new InvalidMigrationRow('压缩邮件损坏、格式不支持或解压后超过 32 MiB');
    }
  }
  const raw = typeof row.raw === 'string' ? Buffer.from(row.raw) : asBlob(row.raw);
  if (!raw?.length) throw new InvalidMigrationRow('缺少原始邮件内容');
  if (raw.length > MAX_MAIL_BYTES) throw new InvalidMigrationRow('单封邮件超过 32 MiB');
  return raw;
}

function hasMailHeaders(raw) {
  return /^(?:from|to|subject|date|message-id|mime-version|content-type|received|return-path):/im.test(raw.subarray(0, 65536).toString('utf8').split(/\r?\n\r?\n/, 1)[0]);
}

const strings = (values) => [...new Set(values.flatMap((value) => typeof value === 'string'
  ? value.split(/[,;]/).map((item) => item.trim().toLowerCase()).filter(Boolean) : []))];
const safeText = (value) => typeof value === 'string' ? value.replaceAll('\0', '') : '';

function hasAttachmentPayload(value) {
  if (typeof value === 'string') return !['', '[]', '{}', 'null'].includes(value.trim());
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return value.length > 0;
  return value != null && typeof value === 'object' && Object.keys(value).length > 0;
}

async function prepareMail(row, sent, raw) {
  if (sent && raw.subarray(0, 128).toString('utf8').trimStart().startsWith('{')) {
    let data;
    try { data = JSON.parse(raw.toString('utf8')); }
    catch { throw new InvalidMigrationRow('发件记录的 JSON 无法解析'); }
    const recipients = (field) => strings((Array.isArray(data.personalizations) ? data.personalizations : [])
      .flatMap((person) => Array.isArray(person?.[field]) ? person[field].map((item) => item?.email) : []));
    const content = Array.isArray(data.content) ? data.content : [];
    const html = cleanHtml(safeText(data.is_html === true ? data.content : content.find((item) => item?.type === 'text/html')?.value));
    const text = safeText(data.is_html !== true && typeof data.content === 'string' ? data.content
      : content.find((item) => item?.type === 'text/plain')?.value) || htmlToText(html);
    const to = typeof data.to_mail === 'string' ? strings([data.to_mail]) : recipients('to');
    if (!to.length || (!text && !html)) throw new InvalidMigrationRow('发件记录缺少收件人或正文');
    const unimportedJsonAttachments = [data.attachments, row.attachments].some(hasAttachmentPayload);
    return { raw, unimportedJsonAttachments, sentData: { to, cc: recipients('cc'), bcc: recipients('bcc'), subject: safeText(data.subject), text, html, attachments: [] } };
  }
  if (!hasMailHeaders(raw)) throw new InvalidMigrationRow('原始内容没有可识别的邮件头');
  let parsed;
  try { parsed = await parseMailMime(raw); }
  catch { throw new InvalidMigrationRow('无法解析邮件 MIME 内容'); }
  if (!sent) return { raw, parsed };
  const addresses = (value) => (Array.isArray(value) ? value : [value]).flatMap((item) => item?.value || []);
  const list = (value) => strings(addresses(value).flatMap((item) => item.group ? item.group.map((member) => member.address) : [item.address]));
  return { raw, parsed, sentData: { to: list(parsed.to), cc: list(parsed.cc), bcc: list(parsed.bcc),
    subject: safeText(parsed.subject), text: safeText(parsed.text), html: cleanHtml(parsed.html || null), attachments: parsed.attachments } };
}

function migrationMessageId(row, raw) {
  return `<cf-history-${crypto.createHash('sha256').update(String(row.id ?? '')).update('\0').update(raw).digest('hex')}@tempmail.invalid>`;
}

async function storeSentArchive(mailbox, { sentData, parsed, raw }, row, date) {
  const { to, cc, bcc, subject, text, html, attachments } = sentData;
  const messageId = safeText(parsed?.messageId).slice(0, 998) || migrationMessageId(row, raw);
  return transaction(async (client) => {
    // Serialize history inserts for this mailbox so simultaneous retries don't duplicate them.
    await client.query('SELECT id FROM mailboxes WHERE id=$1 FOR UPDATE', [mailbox.id]);
    const { rows: [existing] } = await client.query('SELECT 1 FROM sent_messages WHERE mailbox_id=$1 AND message_id=$2', [mailbox.id, messageId]);
    if (existing) return false;
    const { rows: [inserted] } = await client.query(
      `INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,cc_addresses,bcc_addresses,subject,text_body,html_body,status,message_id,created_at,updated_at,sent_at)
       VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8,'sent',$9,$10,now(),$10) RETURNING id`,
      [mailbox.id, mailbox.address, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject.slice(0, 500), text.slice(0, 2_000_000), html, messageId, date]
    );
    for (const attachment of attachments || []) {
      if (!attachment.content || attachment.content.length > 20 * 1024 * 1024) continue;
      await client.query(
        'INSERT INTO attachments(sent_message_id,filename,content_type,content_id,size_bytes,data) VALUES($1,$2,$3,$4,$5,$6)',
        [inserted.id, safeText(attachment.filename || 'attachment.bin').slice(0, 255), safeText(attachment.contentType || 'application/octet-stream'), safeText(attachment.cid) || null, attachment.content.length, attachment.content]
      );
    }
    return true;
  });
}

export async function migrateCloudflareBackup(input, { fileName = 'cloudflare-export.db', dryRun = false } = {}) {
  let source;
  try { source = await openSource(input, fileName); }
  catch (error) {
    if (error.code?.startsWith('ERR_SQLITE')) throw new CloudflareSourceError('无法读取源数据库，请检查文件是否完整');
    throw error;
  }
  const report = {
    sourceType: source.kind, fileName, dryRun: Boolean(dryRun), startedAt: new Date().toISOString(), completedAt: null,
    counts: { addresses: 0, rawMails: 0, sentMessages: 0, domains: 0 },
    ready: { addresses: 0, rawMails: 0, sentMessages: 0 },
    imported: { addresses: 0, autoMailboxes: 0, rawMails: 0, sentMessages: 0 },
    skipped: { addresses: 0, rawMails: 0, sentMessages: 0, duplicateMessages: 0, duplicateSent: 0 },
    existingMailboxes: 0, missingMailboxes: 0, oversizedAttachments: 0, sentJsonWithUnimportedAttachments: 0, hasFailures: false,
    warnings: [], errors: [], domains: []
  };
  let decodedBytes = 0;
  const knownAddresses = new Set();
  const missingAddresses = new Set();
  const domainCounts = new Map();
  const register = ({ address, domain }) => {
    if (knownAddresses.has(address)) return false;
    knownAddresses.add(address);
    domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1);
    return true;
  };
  function skip(key, row, error) {
    report.skipped[key]++;
    report.hasFailures = true;
    if (report.errors.length >= 20) return;
    const label = { addresses: '邮箱', rawMails: '收件', sentMessages: '发件' }[key];
    // Never echo raw DB error details or source contents to migration job history.
    const id = /^\d{1,20}$/.test(String(row?.id)) ? ` #${row.id}` : '';
    const reason = error instanceof InvalidMigrationRow ? error.message : '写入目标数据库失败';
    report.errors.push(`${label}${id}：${reason}`);
  }
  const getMailbox = mailboxImporter(report);
  try {
    if (!SOURCE_TABLES.some((table) => source.has(table))) {
      throw new CloudflareSourceError('没有找到 address、raw_mails 或 sendbox 表，请选择 Cloudflare Temp Email 的完整导出');
    }
    for (const row of source.rows('address')) {
      report.counts.addresses++;
      const parts = splitAddress(row?.name);
      if (!parts) { skip('addresses', row, new InvalidMigrationRow('邮箱地址无效')); continue; }
      report.ready.addresses++;
      if (!register(parts) || dryRun) continue;
      try { await getMailbox(parts); }
      catch (error) { skip('addresses', row, error); }
    }
    for (const [table, key, duplicateKey] of [
      ['raw_mails', 'rawMails', 'duplicateMessages'], ['sendbox', 'sentMessages', 'duplicateSent']
    ]) {
      if (!source.has(table)) report.warnings.push(`导出缺少 ${table} 表，没有对应的${table === 'sendbox' ? '发件' : '收件'}可导入。`);
      const sent = table === 'sendbox';
      for (const row of source.rows(table)) {
        report.counts[key]++;
        try {
          const parts = splitAddress(row?.address);
          if (!parts) throw new InvalidMigrationRow('邮件对应的邮箱地址无效');
          const raw = await decodeMail(row);
          decodedBytes += raw.length;
          if (decodedBytes > 512 * 1024 * 1024) throw new CloudflareSourceError('迁移累计邮件大小超过 512 MiB，请分批导入');
          const mail = await prepareMail(row, sent, raw);
          if (mail.unimportedJsonAttachments) report.sentJsonWithUnimportedAttachments++;
          report.oversizedAttachments += (mail.parsed?.attachments || []).filter((item) => item.content?.length > 20 * 1024 * 1024).length;
          if (register(parts)) missingAddresses.add(parts.address);
          report.ready[key]++;
          if (dryRun) continue;
          const mailbox = await getMailbox(parts, missingAddresses.has(parts.address));
          const date = parseDate(row.created_at, mail.parsed?.date || new Date());
          const result = sent ? await storeSentArchive(mailbox, mail, row, date)
            : await storeReceivedArchive(mail.raw, mail.parsed, mailbox, {
              mailFrom: safeText(row.source), receivedAt: date, isUnread: ![false, 0, 0n, '0', 'false'].includes(row.is_unread),
              fallbackMessageId: migrationMessageId(row, mail.raw), headers: { migratedFrom: 'cloudflare_temp_email', sourceId: safeText(String(row.id ?? '')) }
            });
          if (result) report.imported[key]++;
          else report.skipped[duplicateKey]++;
        } catch (error) {
          if (error instanceof CloudflareSourceError) throw error;
          skip(key, row, error);
        }
      }
    }
    report.missingMailboxes = missingAddresses.size;
    if (report.missingMailboxes) report.warnings.push(`${report.missingMailboxes} 个地址只在历史邮件中出现，目标没有对应邮箱时会自动创建。`);
    if (report.oversizedAttachments) report.warnings.push(`${report.oversizedAttachments} 个附件超过 20 MiB，无法单独下载；收件的原始 .eml 仍会保留。`);
    if (report.sentJsonWithUnimportedAttachments) report.warnings.push(`${report.sentJsonWithUnimportedAttachments} 封 JSON 发件记录含有非空的 attachments 字段。支持导入正文，但不支持导入这些附件；请保留源文件。`);
    if (!report.counts.rawMails && !report.counts.sentMessages) report.warnings.push('导出文件没有任何邮件记录。若旧站有邮件，请检查是否选对 D1 数据库，并且导出了表数据。');
    report.domains = [...domainCounts].map(([key, count]) => ({ key, count })).sort((a, b) => a.key.localeCompare(b.key));
    report.counts.domains = report.domains.length;
    report.completedAt = new Date().toISOString();
    return report;
  } catch (error) {
    if (error.code?.startsWith('ERR_SQLITE')) throw new CloudflareSourceError('无法读取源数据表，请检查导出是否完整');
    throw error;
  } finally {
    await source.close();
  }
}

export const migrationSourceTables = SOURCE_TABLES;
