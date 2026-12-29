import { awaitWithSignal } from '../net-utils.js';
import { withRestoreExclusive, withLiveAccess } from '../restore-guard.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { config } from '../config.js';
import { isDeepStrictEqual } from 'node:util';
import { migrate, query, transaction } from '../db.js';
import { getSetting, getSettings, setSetting } from '../settings.js';
import { decryptSecret, backupManifestSignature, verifyBackupManifestSignature } from '../security.js';
import { assertPublicIp } from '../net-utils.js';
import { ApiError } from '../http.js';

const MAGIC = 'TMBACKUP-ENC1\n';
const ENVELOPE_MAGIC = 'TMBACKUP-V2\n';
const MANIFEST_FORMAT = 'tempmail-backup-v2';
const PAYLOAD_MANIFEST_FORMAT = 'tempmail-backup-payload-v2';
const MAX_MANIFEST_BYTES = 64 * 1024;
// One budget per remote workflow, not one fresh allowance per file/request.
const WEBDAV_OPERATION_MS = 300_000;
const WEBDAV_CLEANUP_MS = 15_000;
export const MAX_RESTORE_BYTES = Math.max(1, Math.min(16384, Number.parseInt(process.env.MAX_RESTORE_MB, 10) || 2048)) * 1024 * 1024;
const BACKUP_NAME = /^tempmail-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-[a-f0-9]{16})?\.tmbackup$/;
let schedulerTimer;
let backupRunning = false;
let restoreRunning = false;
let cleanupRunning = false;
let remoteRestoreRunning = false;

function databaseEnv() {
  const url = new URL(config.databaseUrl);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^PG[A-Z0-9_]*$/i.test(key))
  );
  return {
    ...inherited,
    PGHOST: decodeURIComponent(url.hostname),
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGCONNECT_TIMEOUT: '15',
    PGAPPNAME: 'tempmail-backup',
    PGSSLMODE: url.searchParams.get('sslmode') || 'prefer'
  };
}

async function ensureBackupDir() {
  await fsPromises.mkdir(config.backupDir, { recursive: true, mode: 0o700 });
}

export function safeBackupName(filename) {
  const raw = String(filename || '');
  const name = path.basename(raw);
  if (raw !== name) throw new Error('备份文件名无效');
  if (!BACKUP_NAME.test(name)) throw new Error('备份文件名无效');
  return name;
}

function spawnProcess(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60 * 60 * 1000, killSignal: 'SIGKILL' });
    child.stdout.resume(); // psql emits command status for each statement; never block on stdout.
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${command} 退出码 ${code}: ${stderr.trim()}`)));
  });
}

export const PG_DUMP_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
export const PG_VALIDATE_ARGS = Object.freeze(['--no-owner', '--no-privileges', '-f', '-']);

export const PG_DUMP_ARGS = Object.freeze([
  '--no-owner',
  '--no-privileges',
  '--format=custom',
  '--compress=9',
  '--exclude-schema=tempmail_runtime'
]);

export const PG_RESTORE_ARGS = Object.freeze([
  '--no-owner',
  '--no-privileges',
  '--clean',
  '--if-exists'
]);

export function sanitizeCustomDumpRestoreList(rawList) {
  let removed = 0;
  if (/tempmail_runtime/i.test(rawList)) throw new Error('备份包含运行时维护状态');
  const list = String(rawList || '').split(/\r?\n/).map((line) => {
    if (!/^\d+;\s/.test(line)) return line;

    const extension = line.match(
      /^\d+;\s+\d+\s+\d+\s+EXTENSION\s+-\s+([^\s;]+)(?:\s+.*)?$/i
    );
    if (extension) {
      if (extension[1].toLowerCase() !== 'pgcrypto') {
        throw new Error(`备份包含未获允许的 PostgreSQL 扩展清单：${extension[1]}`);
      }
      removed += 1;
      return `;${line}`;
    }

    const comment = line.match(
      /^\d+;\s+\d+\s+\d+\s+COMMENT\s+-\s+EXTENSION\s+([^\s;]+)(?:\s+.*)?$/i
    );
    if (comment) {
      if (comment[1].toLowerCase() !== 'pgcrypto') {
        throw new Error(`备份包含未获允许的 PostgreSQL 扩展注释：${comment[1]}`);
      }
      removed += 1;
      return `;${line}`;
    }
    return line;
  }).join('\n');
  return { list, removed };
}

const PG_LEGACY_RESTORE_ARGS = Object.freeze([
  '-X',
  '--no-psqlrc',
  '--single-transaction',
  '--set',
  'ON_ERROR_STOP=1'
]);

async function dumpToArchive(target) {
  const child = spawn('pg_dump', PG_DUMP_ARGS, {
    env: databaseEnv(), stdio: PG_DUMP_STDIO
  });
  const output = fs.createWriteStream(target, { mode: 0o600, flags: 'wx' });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 12000) stderr = stderr.slice(-12000);
  });
  const childDone = new Promise((resolve, reject) => {
    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(`pg_dump 退出码 ${code ?? signal}: ${stderr.trim()}`));
    });
  });
  const results = await Promise.allSettled([pipeline(child.stdout, output), childDone]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

// This SQL runs in the SAME psql transaction as the restored schema/data.
// Old schemas may lack some tables; migration + a second full revocation still
// run under the durable maintenance gate before reopening service.
export const RESTORE_REVOKE_SQL = `
DO $tempmail_revoke$
BEGIN
  IF to_regclass('public.sessions') IS NOT NULL THEN DELETE FROM public.sessions; END IF;
  IF to_regclass('public.site_access_sessions') IS NOT NULL THEN DELETE FROM public.site_access_sessions; END IF;
  IF to_regclass('public.api_keys') IS NOT NULL THEN UPDATE public.api_keys SET revoked_at=now() WHERE revoked_at IS NULL; END IF;
  IF to_regclass('public.telegram_bind_codes') IS NOT NULL THEN DELETE FROM public.telegram_bind_codes; END IF;
  IF to_regclass('public.telegram_links') IS NOT NULL THEN DELETE FROM public.telegram_links; END IF;
  IF to_regclass('public.telegram_link_trash') IS NOT NULL THEN DELETE FROM public.telegram_link_trash; END IF;
  IF to_regclass('public.outbound_queue') IS NOT NULL THEN
    UPDATE public.outbound_queue SET status='failed',locked_at=NULL,last_error='Restore: pending delivery cancelled' WHERE status IN ('queued','retry','sending');
  END IF;
  IF to_regclass('public.sent_messages') IS NOT NULL THEN
    UPDATE public.sent_messages SET status='failed',error='Restore: pending delivery cancelled' WHERE status IN ('queued','sending');
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='mailboxes' AND column_name='deleted_by_type') THEN
    UPDATE public.mailboxes SET deleted_by_id='' WHERE deleted_by_type='telegram';
  END IF;
END;
$tempmail_revoke$;
`;

async function restoreArchiveFile(filename, restoreListFile, generation) {
  const script = `${filename}.sql`;
  try {
    await fsPromises.writeFile(script, '', { flag: 'wx', mode: 0o600 });
    await spawnProcess('pg_restore', [...PG_RESTORE_ARGS, '--use-list', restoreListFile, '--file', script, filename], databaseEnv());
    await restoreSqlFile(script, generation);
  } finally { await fsPromises.rm(script, { force: true }); }
}

export function restoreTransactionArgs(filename, cleanupFile, generation) {
  if (!/^\d+$/.test(String(generation))) throw new Error('恢复代次无效');
  const fence = `DO $fence$ BEGIN PERFORM 1 FROM tempmail_runtime.restore_guard WHERE id=1 AND pending AND generation=${generation} FOR UPDATE; IF NOT FOUND THEN RAISE EXCEPTION 'Stale restore generation'; END IF; END; $fence$;`;
  return [...PG_LEGACY_RESTORE_ARGS, '--command', 'SELECT pg_advisory_xact_lock(1731843695, 741291038)', '--command', fence, '--file', filename, '--file', cleanupFile];
}

async function restoreSqlFile(filename, generation) {
  const cleanup = `${filename}.revoke`;
  try {
    await fsPromises.writeFile(cleanup, RESTORE_REVOKE_SQL, { flag: 'wx', mode: 0o600 });
    await spawnProcess('psql', restoreTransactionArgs(filename, cleanup, generation), databaseEnv());
  } finally { await fsPromises.rm(cleanup, { force: true }); }
}

const MAX_SQL_STATEMENT_CHARS = 8 * 1024 * 1024;

function newSqlScanState({ customDump = false } = {}) {
  return {
    inCopyData: false,
    blockCommentDepth: 0,
    singleQuote: false,
    doubleQuote: false,
    dollarTag: null,
    statement: '',
    completedStatements: [],
    captureStatements: false,
    customDump: Boolean(customDump)
  };
}

function dollarsTagAt(text, index) {
  return String(text).slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0] || null;
}

function isCopyFromStdin(sql) {
  return /^\s*COPY\b[\s\S]*\bFROM\s+stdin(?:\s+WITH\b[\s\S]*)?\s*$/i.test(sql);
}

const ALLOWED_CUSTOM_DUMP_FUNCTIONS = new Set([
  'tempmail_claim_alias_address',
  'tempmail_claim_mailbox_address'
]);

const ALLOWED_CUSTOM_DUMP_TRIGGERS = new Map([
  ['tempmail_alias_address_claim', {
    table: 'aliases', columns: 'mailbox_id', fn: 'tempmail_claim_alias_address'
  }],
  ['tempmail_mailbox_address_claim', {
    table: 'mailboxes', columns: 'deleted_at', fn: 'tempmail_claim_mailbox_address'
  }]
]);

function isAllowedCustomDumpFunction(sql) {
  const match = String(sql).match(
    /^CREATE\s+FUNCTION\s+public\.([a-z_][a-z0-9_]*)\s*\(\s*\)\s+RETURNS\s+trigger\s+LANGUAGE\s+plpgsql\s+AS\s+\$\$([\s\S]*)\$\$/i
  );
  if (!match || !ALLOWED_CUSTOM_DUMP_FUNCTIONS.has(match[1].toLowerCase())) return false;
  const body = match[2];
  return !/\b(?:EXECUTE|SECURITY\s+DEFINER|COPY|LOAD|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i.test(body);
}

function isAllowedCustomDumpTrigger(sql) {
  const match = String(sql).match(
    /^CREATE\s+TRIGGER\s+([a-z_][a-z0-9_]*)\s+AFTER\s+INSERT\s+OR\s+UPDATE\s+OF\s+address,\s*([a-z_][a-z0-9_]*)\s+ON\s+public\.([a-z_][a-z0-9_]*)\s+FOR\s+EACH\s+ROW\s+EXECUTE\s+FUNCTION\s+public\.([a-z_][a-z0-9_]*)\s*\(\s*\)$/i
  );
  if (!match) return false;
  const [, triggerName, columns, table, fn] = match.map((part, index) => index === 0 ? part : part.toLowerCase());
  const allowed = ALLOWED_CUSTOM_DUMP_TRIGGERS.get(triggerName);
  return Boolean(allowed && allowed.columns === columns && allowed.table === table && allowed.fn === fn);
}

function scanSqlStatement(sql, { customDump = false } = {}) {
  if (customDump && (isAllowedCustomDumpFunction(sql) || isAllowedCustomDumpTrigger(sql))) return null;
  const rules = [
    [/\bCOPY\b[\s\S]*\b(?:FROM|TO)\s+PROGRAM\b/i, '备份包含 COPY PROGRAM'],
    [/\bALTER\s+SYSTEM\b/i, '备份包含 ALTER SYSTEM'],
    [/\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE|TABLESPACE)\b/i, '备份包含数据库账户或表空间操作'],
    [/\b(?:SET|RESET)\s+(?:(?:LOCAL|SESSION)\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i, '备份包含角色切换操作'],
    [/^\s*(?:END|ABORT)\b/i, '备份包含自行管理的事务控制'],
    [/\b(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i, '备份包含自行管理的事务控制'],
    [/\bDO\b/i, '备份包含 DO 代码块'],
    [/\bLOAD\b/i, '备份包含动态库加载'],
    [/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|EVENT\s+TRIGGER)\b/i, '备份包含可执行数据库对象'],
    [/\bSECURITY\s+DEFINER\b/i, '备份包含 SECURITY DEFINER'],
    [/\b(?:GRANT|REVOKE)\b/i, '备份包含权限变更'],
    [/\bALTER\s+(?:TABLE|SCHEMA|SEQUENCE|VIEW|FUNCTION)\b[\s\S]*\bOWNER\s+TO\b/i, '备份包含对象所有权变更']
  ];
  for (const [pattern, reason] of rules) if (pattern.test(sql)) return reason;

  const extensions = [...sql.matchAll(/\bCREATE\s+EXTENSION\b([^;]*)/gi)];
  for (const match of extensions) {
    if (!/^\s+IF\s+NOT\s+EXISTS\s+pgcrypto(?:\s+WITH\s+SCHEMA\s+(?:public|pg_catalog))?\s*$/i.test(match[1])) {
      return '备份包含未获允许的 PostgreSQL 扩展';
    }
  }
  return null;
}

function flushSqlStatement(state) {
  const sql = state.statement.trim();
  state.statement = '';
  if (!sql) return null;
  if (/tempmail_runtime/i.test(sql)) return '备份包含运行时维护状态';
  if (isCopyFromStdin(sql)) {
    state.inCopyData = true;
    if (state.captureStatements) state.completedStatements.push(sql);
    return null;
  }
  const reason = scanSqlStatement(sql, { customDump: state.customDump });
  if (!reason && state.captureStatements) state.completedStatements.push(sql);
  return reason;
}

export function isManagedExtensionStatement(sql) {
  const statement = String(sql || '').trim();
  return [
    /^CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+pgcrypto(?:\s+WITH\s+SCHEMA\s+(?:public|pg_catalog))?$/i,
    /^DROP\s+EXTENSION\s+IF\s+EXISTS\s+pgcrypto$/i,
    /^COMMENT\s+ON\s+EXTENSION\s+pgcrypto\s+IS\s+'(?:[^']|'')*'$/i
  ].some((pattern) => pattern.test(statement));
}

function appendSqlText(state, text) {
  state.statement += text;
  if (state.statement.length > MAX_SQL_STATEMENT_CHARS) {
    return '备份包含过大的单条 SQL 语句';
  }
  return null;
}

function scanSqlLine(state, rawLine) {
  const trimmed = String(rawLine || '').trim();
  if (state.inCopyData) {
    if (trimmed === '\\.') state.inCopyData = false;
    return null;
  }

  const inQuotedOrComment = state.singleQuote || state.doubleQuote || state.dollarTag || state.blockCommentDepth > 0;
  if (!inQuotedOrComment && trimmed.startsWith('\\')) {
    if (trimmed === '\\.') return '备份包含孤立的数据块结束符';
    if (/^\\(?:restrict|unrestrict)\s+\S+\s*$/i.test(trimmed)) return null;
    return `备份包含不允许的 psql 元命令: ${trimmed.slice(0, 32)}`;
  }

  const line = String(rawLine || '');
  for (let index = 0; index < line.length;) {
    if (state.blockCommentDepth > 0) {
      if (line.startsWith('/*', index)) {
        state.blockCommentDepth += 1;
        index += 2;
      } else if (line.startsWith('*/', index)) {
        state.blockCommentDepth -= 1;
        index += 2;
        if (state.blockCommentDepth === 0) {
          const reason = appendSqlText(state, ' ');
          if (reason) return reason;
        }
      } else {
        index += 1;
      }
      continue;
    }

    if (state.singleQuote) {
      const character = line[index];
      if (character === "'" && line[index + 1] === "'") {
        const reason = appendSqlText(state, "''");
        if (reason) return reason;
        index += 2;
      } else if (character === "'") {
        state.singleQuote = false;
        const reason = appendSqlText(state, character);
        if (reason) return reason;
        index += 1;
      } else {
        const reason = appendSqlText(state, character);
        if (reason) return reason;
        index += 1;
      }
      continue;
    }

    if (state.doubleQuote) {
      const character = line[index];
      if (character === '"' && line[index + 1] === '"') {
        const reason = appendSqlText(state, '""');
        if (reason) return reason;
        index += 2;
      } else if (character === '"') {
        state.doubleQuote = false;
        const reason = appendSqlText(state, character);
        if (reason) return reason;
        index += 1;
      } else {
        const reason = appendSqlText(state, character);
        if (reason) return reason;
        index += 1;
      }
      continue;
    }

    if (state.dollarTag) {
      if (line.startsWith(state.dollarTag, index)) {
        const reason = appendSqlText(state, state.dollarTag);
        if (reason) return reason;
        index += state.dollarTag.length;
        state.dollarTag = null;
      } else {
        const reason = appendSqlText(state, line[index]);
        if (reason) return reason;
        index += 1;
      }
      continue;
    }

    if (line.startsWith('--', index)) break;
    if (line.startsWith('/*', index)) {
      const reason = appendSqlText(state, ' ');
      if (reason) return reason;
      state.blockCommentDepth = 1;
      index += 2;
      continue;
    }
    if (line[index] === "'") {
      state.singleQuote = true;
      const reason = appendSqlText(state, "'");
      if (reason) return reason;
      index += 1;
      continue;
    }
    if (line[index] === '"') {
      state.doubleQuote = true;
      const reason = appendSqlText(state, '"');
      if (reason) return reason;
      index += 1;
      continue;
    }
    if (line[index] === '$') {
      const tag = dollarsTagAt(line, index);
      if (tag) {
        state.dollarTag = tag;
        const reason = appendSqlText(state, tag);
        if (reason) return reason;
        index += tag.length;
        continue;
      }
    }
    if (line[index] === ';') {
      const reason = flushSqlStatement(state);
      if (reason) return reason;
      index += 1;
      if (state.inCopyData) return null;
      continue;
    }
    const reason = appendSqlText(state, line[index]);
    if (reason) return reason;
    index += 1;
  }

  if (!state.inCopyData) {
    const reason = appendSqlText(state, '\n');
    if (reason) return reason;
  }
  return null;
}

export function unsafeSqlReason(sql, options = {}) {
  const text = String(sql || '');
  if (!text.trim()) return 'SQL 备份为空';
  const state = newSqlScanState(options);
  for (const line of text.split(/\r?\n/)) {
    const reason = scanSqlLine(state, line);
    if (reason) return reason;
  }
  if (state.inCopyData) return '备份的 COPY 数据块未正确结束';
  if (state.blockCommentDepth > 0) return '备份包含未闭合的注释';
  if (state.singleQuote || state.doubleQuote || state.dollarTag) return '备份包含未闭合的字符串或引号';
  const finalReason = flushSqlStatement(state);
  if (finalReason) return finalReason;
  return null;
}

async function validateRestoreSqlFile(filename) {
  const stream = fs.createReadStream(filename, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const state = newSqlScanState();
  let header = '';
  try {
    for await (const line of reader) {
      if (header.length < 8192) header += `${line}\n`.slice(0, 8192 - header.length);
      const reason = scanSqlLine(state, line);
      if (reason) throw new Error(`备份安全校验失败：${reason}`);
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  if (state.inCopyData) throw new Error('备份安全校验失败：COPY 数据块未正确结束');
  if (state.blockCommentDepth > 0) throw new Error('备份安全校验失败：SQL 注释未闭合');
  if (state.singleQuote || state.doubleQuote || state.dollarTag) {
    throw new Error('备份安全校验失败：SQL 字符串或引号未闭合');
  }
  const finalReason = flushSqlStatement(state);
  if (finalReason) throw new Error(`备份安全校验失败：${finalReason}`);
  if (!header.includes('PostgreSQL database dump') && !header.includes('CREATE TABLE')) {
    throw new Error('文件不是有效的 PostgreSQL 备份');
  }
}

async function validateCustomDumpFile(filename) {
  const child = spawn('pg_restore', [...PG_VALIDATE_ARGS, filename], {
    env: databaseEnv(), stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  let childError = null;
  child.once('error', (error) => { childError = error; });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 12000) stderr = stderr.slice(-12000);
  });
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const state = newSqlScanState({ customDump: true });
  let header = '';
  let expandedBytes = 0;
  try {
    for await (const line of reader) {
      expandedBytes += Buffer.byteLength(line) + 1;
      if (expandedBytes > MAX_RESTORE_BYTES) throw new Error('备份解压后超过大小限制');
      if (header.length < 8192) header += `${line}\n`.slice(0, 8192 - header.length);
      const reason = scanSqlLine(state, line);
      if (reason) throw new Error(`备份安全校验失败：${reason}`);
    }
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  } finally {
    reader.close();
  }
  const { code, signal } = await closed;
  if (childError) throw childError;
  if (code !== 0) throw new Error(`pg_restore 校验退出码 ${code ?? signal}: ${stderr.trim()}`);
  if (state.inCopyData) throw new Error('备份安全校验失败：COPY 数据块未正确结束');
  if (state.blockCommentDepth > 0) throw new Error('备份安全校验失败：SQL 注释未闭合');
  if (state.singleQuote || state.doubleQuote || state.dollarTag) {
    throw new Error('备份安全校验失败：SQL 字符串或引号未闭合');
  }
  const finalReason = flushSqlStatement(state);
  if (finalReason) throw new Error(`备份安全校验失败：${finalReason}`);
  if (!header.includes('PostgreSQL database dump') && !header.includes('CREATE TABLE')) {
    throw new Error('文件不是有效的 PostgreSQL custom 备份');
  }
}

async function writeCustomDumpRestoreList(dumpFile, restoreListFile) {
  const child = spawn('pg_restore', ['--list', dumpFile], {
    env: databaseEnv(), stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  let childError = null;
  let oversized = false;
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 12000) stderr = stderr.slice(-12000);
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stdout.length + chunk.length > MAX_SQL_STATEMENT_CHARS * 2) {
      oversized = true;
      child.kill('SIGKILL');
      return;
    }
    if (!oversized) stdout += chunk;
  });
  child.once('error', (error) => { childError = error; });
  const { code, signal } = await new Promise((resolve) => {
    child.once('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });
  if (childError) throw childError;
  if (oversized) throw new Error('备份的 pg_restore 清单过大');
  if (code !== 0) throw new Error(`pg_restore 清单生成退出码 ${code ?? signal}: ${stderr.trim()}`);
  const { list, removed } = sanitizeCustomDumpRestoreList(stdout);
  await fsPromises.writeFile(restoreListFile, list, { mode: 0o600, flag: 'wx' });
  return removed;
}

export async function sanitizeRestoreSqlFile(source, target) {
  const stream = fs.createReadStream(source, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const output = fs.createWriteStream(target, { mode: 0o600 });
  const state = newSqlScanState();
  state.captureStatements = true;
  let removed = 0;
  let completed = false;
  const write = (text) => new Promise((resolve, reject) => {
    output.write(text, (error) => error ? reject(error) : resolve());
  });
  const writeCompleted = async () => {
    for (const statement of state.completedStatements.splice(0)) {
      if (isManagedExtensionStatement(statement)) removed += 1;
      else await write(`${statement};\n`);
    }
  };

  try {
    for await (const line of reader) {
      const wasCopyData = state.inCopyData;
      const reason = scanSqlLine(state, line);
      if (reason) throw new Error(`备份安全校验失败：${reason}`);
      if (wasCopyData) {
        await write(`${line}\n`);
        continue;
      }
      await writeCompleted();
    }
    const finalReason = flushSqlStatement(state);
    if (finalReason) throw new Error(`备份安全校验失败：${finalReason}`);
    await writeCompleted();
    completed = true;
  } finally {
    reader.close();
    stream.destroy();
    if (!completed) output.destroy();
  }
  await new Promise((resolve, reject) => {
    output.once('error', reject);
    output.end(resolve);
  });
  return removed;
}

async function assertSafeRestoreRole() {
  const { rows } = await query(
    `SELECT u.rolsuper, u.rolcreatedb, u.rolcreaterole, u.rolreplication, u.rolbypassrls,
            EXISTS (
              SELECT 1
                FROM pg_auth_members am
                JOIN pg_roles granted ON granted.oid = am.roleid
               WHERE am.member = u.oid
                 AND (granted.rolsuper OR granted.rolcreatedb OR granted.rolcreaterole
                      OR granted.rolreplication OR granted.rolbypassrls OR granted.rolname LIKE 'pg\\_%' ESCAPE '\\')
            ) AS member_of_privileged_role
       FROM pg_roles u
      WHERE u.rolname = current_user`
  );
  const role = rows[0];
  if (!role) throw new Error('无法确认数据库恢复账户');
  if (role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolreplication || role.rolbypassrls || role.member_of_privileged_role) {
    throw new Error('拒绝恢复：应用数据库账户拥有过高权限，请改用 NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS 的专用账户');
  }
}

export async function resolvePublicUrl(raw, { allowHttp = false, signal = AbortSignal.timeout(30000) } = {}) {
  signal.throwIfAborted();
  let url;
  try { url = new URL(raw); } catch { throw new Error('WebDAV URL 无效'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('WebDAV 仅支持 HTTP/HTTPS');
  if (url.protocol !== 'https:' && !(allowHttp === true && process.env.WEBDAV_ALLOW_INSECURE_HTTP === '1')) {
    throw new Error('WebDAV 必须使用 HTTPS；明文 HTTP 需要部署环境与后台同时明确允许');
  }
  if (url.username || url.password) throw new Error('WebDAV URL 不允许包含账号密码');
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('WebDAV 地址不允许指向内网');
  }
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await awaitWithSignal(dns.lookup(hostname, { all: true, verbatim: true }), signal);
  if (!addresses.length) throw new Error('WebDAV 域名没有解析结果');
  for (const { address } of addresses) {
    try { assertPublicIp(address); }
    catch { throw new Error('WebDAV 地址不允许指向内网或保留地址'); }
  }
  const selected = addresses.find((item) => item.family === 4 || net.isIPv4(item.address)) || addresses[0];
  return { url, hostname, address: selected.address, family: selected.family || net.isIP(selected.address) };
}

export async function isPublicUrl(raw, options = {}) {
  return (await resolvePublicUrl(raw, options)).url;
}

async function pinnedRequest(rawUrl, {
  method = 'GET', headers = {}, body = null, bodyFile = null, allowHttp = false, timeout = 120000, deadline
} = {}) {
  const requestTimeout = AbortSignal.timeout(timeout);
  const signal = deadline ? AbortSignal.any([deadline, requestTimeout]) : requestTimeout;
  const { url, hostname, address, family } = await resolvePublicUrl(rawUrl, { allowHttp, signal });
  signal.throwIfAborted();
  const transport = url.protocol === 'https:' ? https : http;
  const requestHeaders = { host: url.host, ...headers };
  if (body != null && requestHeaders['content-length'] === undefined) {
    requestHeaders['content-length'] = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body));
  }
  return new Promise((resolve, reject) => {
    const request = transport.request({
      signal,
      protocol: url.protocol,
      hostname: address,
      family,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      method,
      path: `${url.pathname}${url.search}`,
      headers: requestHeaders,
      servername: net.isIP(hostname) ? undefined : hostname,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true
    }, (response) => resolve({ response, url, address }));
    request.setTimeout(timeout, () => request.destroy(new Error('WebDAV 请求超时')));
    // Do not open the upload before DNS/admission succeeds. Also close it if
    // the peer finishes the exchange early without consuming the whole body.
    const bodyStream = bodyFile ? fs.createReadStream(bodyFile) : null;
    request.on('error', error => { bodyStream?.destroy(); reject(error); });
    if (bodyStream) {
      request.once('close', () => bodyStream.destroy());
      bodyStream.on('error', (error) => request.destroy(error));
      bodyStream.pipe(request);
    } else if (body != null) request.end(body);
    else request.end();
  });
}

function isSuccessStatus(status) {
  return status >= 200 && status < 300;
}

async function readResponseBuffer(response, maxBytes) {
  if (response.destroyed && !response.readableEnded) throw new Error('WebDAV 响应中断');
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    response.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        response.destroy(new Error('WebDAV 响应超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => resolve(Buffer.concat(chunks)));
    response.on('error', reject);
    response.on('aborted', () => reject(new Error('WebDAV 响应中断')));
  });
}

async function discardResponse(response) {
  if (response.readableEnded) return;
  if (response.destroyed) throw new Error('WebDAV 响应中断');
  response.resume();
  await new Promise((resolve, reject) => {
    response.on('end', resolve);
    response.on('error', reject);
    response.on('aborted', () => reject(new Error('WebDAV 响应中断')));
  });
}

async function webdavConfig(signal = AbortSignal.timeout(WEBDAV_OPERATION_MS)) {
  signal.throwIfAborted();
  const { webdav_url: url, webdav_username: username = '', webdav_password_enc: passwordEnc, webdav_allow_http: allowHttp } =
    await getSettings(['webdav_url', 'webdav_username', 'webdav_password_enc', 'webdav_allow_http']);
  if (!url) throw new Error('尚未配置 WebDAV');
  const resolved = await resolvePublicUrl(url, { allowHttp: allowHttp === true, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
  return { base: resolved.url, username, password: decryptSecret(passwordEnc), allowHttp: allowHttp === true, signal };
}

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

async function webdavRequest(cfg, method, filename, body = null, headers = {}, bodyFile = null) {
  cfg.signal.throwIfAborted();
  const base = cfg.base.href.replace(/\/?$/, '/');
  const url = new URL(encodeURIComponent(filename), base);
  const { response } = await pinnedRequest(url, {
    method,
    headers: { authorization: basicAuth(cfg.username, cfg.password), ...headers },
    body,
    bodyFile,
    deadline: cfg.signal,
    allowHttp: cfg.allowHttp
  });
  if (response.statusCode >= 300 && response.statusCode < 400) {
    await discardResponse(response);
    throw new Error('WebDAV 不允许重定向');
  }
  return { response, url };
}

async function uploadWebdav(cfg, filename, filePath) {
  const stat = await fsPromises.stat(filePath);
  const { response } = await webdavRequest(
    cfg,
    'PUT',
    filename,
    null,
    {
      'content-type': 'application/octet-stream',
      'content-length': String(stat.size)
    },
    filePath
  );
  const status = response.statusCode;
  await discardResponse(response);
  if (!isSuccessStatus(status)) throw new Error(`WebDAV 上传失败: HTTP ${status}`);
}

export async function testWebdavConnection({ url, username, password, allowHttp = false }) {
  const responsePromise = await pinnedRequest(url, {
    method: 'PROPFIND',
    headers: {
      depth: '0',
      authorization: basicAuth(username, password)
    },
    allowHttp,
    timeout: 20000
  });
  const { response } = responsePromise;
  const status = response.statusCode;
  await discardResponse(response);
  if (status >= 300 && status < 400) throw new Error('WebDAV 不允许重定向');
  if (!isSuccessStatus(status) && status !== 207) throw new Error(`WebDAV 返回 HTTP ${status}`);
  return { connected: true, status };
}

function xmlElementText(value) {
  return String(value || '')
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

export function parseRemoteBackupXml(text) {
  const entries = new Map();
  const responses = String(text || '').matchAll(/<(?:[a-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?response>/gi);
  for (const response of responses) {
    const block = response[1] || response[0];
    if (/<(?:[a-z0-9_-]+:)?collection\b/i.test(block)) continue;
    const hrefMatch = block.match(/<(?:[a-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?href>/i);
    if (!hrefMatch) continue;
    let filename = '';
    try {
      const href = xmlElementText(hrefMatch[1]);
      filename = decodeURIComponent(href.split('/').pop() || '');
    } catch {
      continue;
    }
    if (!BACKUP_NAME.test(filename)) continue;

    const lengthMatch = block.match(/<(?:[a-z0-9_-]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?getcontentlength>/i);
    const modifiedMatch = block.match(/<(?:[a-z0-9_-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?getlastmodified>/i);
    const parsedSize = lengthMatch ? Number(xmlElementText(lengthMatch[1])) : NaN;
    const remoteModified = modifiedMatch ? new Date(xmlElementText(modifiedMatch[1])) : null;
    const fallbackModified = backupFilenameTime(filename);
    const modifiedAt = remoteModified && !Number.isNaN(remoteModified.getTime())
      ? remoteModified.toISOString()
      : new Date(fallbackModified).toISOString();

    entries.set(filename, {
      filename,
      size: Number.isSafeInteger(parsedSize) && parsedSize >= 0 ? parsedSize : null,
      modifiedAt,
      encrypted: null,
      checksum: null
    });
  }
  return [...entries.values()].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

async function readRemoteBackups(cfg) {
  const { response } = await webdavRequest(cfg, 'PROPFIND', '', null, {
    depth: '1', 'content-type': 'application/xml'
  });
  const status = response.statusCode;
  if (!isSuccessStatus(status) && status !== 207) {
    await discardResponse(response);
    throw new Error(`HTTP ${status}`);
  }
  return parseRemoteBackupXml((await readResponseBuffer(response, 2 * 1024 * 1024)).toString('utf8'));
}

export async function listRemoteBackups() {
  try { return await readRemoteBackups(await webdavConfig()); }
  catch { return []; }
}

function backupFilenameTime(filename) {
  const match = BACKUP_NAME.exec(filename);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

async function deleteWebdavFile(cfg, filename) {
  // WebDAV DELETE on a collection is recursive, even when the name looks like a backup.
  const { response: probe } = await webdavRequest(cfg, 'PROPFIND', filename, null, { depth: '0' });
  if (probe.statusCode === 404) { await discardResponse(probe); return; }
  if (probe.statusCode !== 207) {
    const status = probe.statusCode;
    await discardResponse(probe);
    throw new Error(`WebDAV 无法确认备份文件类型: HTTP ${status}`);
  }
  const properties = (await readResponseBuffer(probe, 64 * 1024)).toString('utf8');
  if (!webdavResponseIsFile(properties)) throw new Error('WebDAV 目标不是可确认的普通备份文件');
  const { response } = await webdavRequest(cfg, 'DELETE', filename);
  const status = response.statusCode;
  await discardResponse(response);
  if (!isSuccessStatus(status) && status !== 404) throw new Error(`WebDAV 删除失败: HTTP ${status}`);
}

export function webdavResponseIsFile(xml) {
  const responses = [...xml.matchAll(/<(?:[a-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?response>/gi)];
  if (responses.length !== 1 || /<(?:[a-z0-9_-]+:)?collection\b/i.test(responses[0][1])) return false;
  return [...responses[0][1].matchAll(/<(?:[a-z0-9_-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?propstat>/gi)]
    .some(([, propstat]) => /<(?:[a-z0-9_-]+:)?status\b[^>]*>\s*HTTP\/\S+\s+2\d\d\b/i.test(propstat)
      && /<(?:[a-z0-9_-]+:)?resourcetype\s*(?:\/>|>\s*<\/(?:[a-z0-9_-]+:)?resourcetype\s*>)/i.test(propstat));
}

const KDF = Object.freeze({ algorithm: 'scrypt', version: 1, N: 65536, r: 8, p: 1 });
function encryptionKey(password, salt, kdf) {
  if (kdf !== undefined && !isDeepStrictEqual(kdf, KDF)) throw new Error('备份 KDF 参数无效');
  return crypto.scryptSync(String(password), salt, 32, { N: kdf ? KDF.N : 16384, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

export function validateBackupPassword(password) {
  if (password && (password.trim().length < 12 || new Set(password.trim()).size < 5)) {
    throw new ApiError(400, '新备份密码需至少 12 位，包含至少 5 种不同字符', 'weak_backup_password');
  }
}

async function encryptFile(source, target, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(password, salt), iv);
  const output = fs.createWriteStream(target, { mode: 0o600 });
  output.write(MAGIC); output.write(salt); output.write(iv);
  await pipeline(fs.createReadStream(source), cipher, output);
  await fsPromises.appendFile(target, cipher.getAuthTag());
}

async function decryptFile(source, target, password) {
  const stat = await fsPromises.stat(source);
  if (stat.size < MAGIC.length + 44) throw new Error('备份文件不完整');
  const handle = await fsPromises.open(source, 'r');
  try {
    const header = Buffer.alloc(MAGIC.length);
    await handle.read(header, 0, header.length, 0);
    if (header.toString() !== MAGIC) throw new Error('备份未加密，或文件格式不正确');
    const salt = Buffer.alloc(16); const iv = Buffer.alloc(12); const tag = Buffer.alloc(16);
    await handle.read(salt, 0, 16, MAGIC.length);
    await handle.read(iv, 0, 12, MAGIC.length + 16);
    await handle.read(tag, 0, 16, stat.size - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(password, salt), iv);
    decipher.setAuthTag(tag);
    await pipeline(fs.createReadStream(source, { start: MAGIC.length + 28, end: stat.size - 17 }), decipher, fs.createWriteStream(target, { mode: 0o600 }));
  } finally { await handle.close(); }
}

export async function checksum(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
}

function withoutSignature(value) {
  const { signature, ...rest } = value || {};
  return rest;
}

export function backupEnvelopeSignature(header) {
  return backupManifestSignature(canonicalJson(header));
}

function signBackupMetadata(value) {
  return { ...value, signature: backupManifestSignature(canonicalJson(value)) };
}

function verifyBackupMetadataSignature(value) {
  return verifyBackupManifestSignature(canonicalJson(withoutSignature(value)), value?.signature);
}

function decodeBase64Url(value, expectedLength) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try { return Buffer.from(value, 'base64url').length === expectedLength; }
  catch { return false; }
}

export function validateBackupEnvelopeHeader(header, { filename = null } = {}) {
  if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error('备份信封头格式无效');
  if (header.format !== PAYLOAD_MANIFEST_FORMAT) throw new Error('备份信封版本不受支持');
  const safeName = safeBackupName(header.filename);
  if (filename && safeName !== filename) throw new Error('备份信封与文件名不匹配');
  if (!header.createdAt || Number.isNaN(Date.parse(header.createdAt))) throw new Error('备份信封创建时间无效');
  if (!Number.isSafeInteger(header.payloadSize) || header.payloadSize <= 0 || header.payloadSize > MAX_RESTORE_BYTES) {
    throw new Error('备份信封数据大小无效');
  }
  if (!/^[a-f0-9]{64}$/i.test(String(header.payloadSha256 || ''))) throw new Error('备份信封校验值格式无效');
  if (typeof header.encrypted !== 'boolean') throw new Error('备份信封加密标记无效');
  if (header.encrypted) {
    if (!header.encryption || header.encryption.algorithm !== 'aes-256-gcm' ||
        !decodeBase64Url(header.encryption.salt, 16) || !decodeBase64Url(header.encryption.iv, 12) ||
        (header.encryption.kdf !== undefined && !isDeepStrictEqual(header.encryption.kdf, KDF)) ||
        header.encryption.tagLength !== 16) {
      throw new Error('备份信封加密参数无效');
    }
  } else if (header.encryption != null) {
    throw new Error('未加密备份不应包含加密参数');
  }
  if (!/^[a-f0-9]{64}$/i.test(String(header.signature || '')) || !verifyBackupMetadataSignature(header)) {
    throw new Error('备份信封签名校验失败');
  }
  return true;
}

export async function readBackupEnvelopeHeader(source, { filename = null, size = null, fileSize = null } = {}) {
  const statSize = fileSize ?? (await fsPromises.stat(source)).size;
  const prefixLength = ENVELOPE_MAGIC.length + 4;
  const handle = await fsPromises.open(source, 'r');
  try {
    const prefix = Buffer.alloc(prefixLength);
    const prefixRead = await handle.read(prefix, 0, prefix.length, 0);
    if (prefixRead.bytesRead !== prefix.length || prefix.subarray(0, ENVELOPE_MAGIC.length).toString() !== ENVELOPE_MAGIC) {
      throw new Error('不是 Temp Mail V2 备份信封');
    }
    const headerLength = prefix.readUInt32BE(ENVELOPE_MAGIC.length);
    if (headerLength <= 0 || headerLength > MAX_MANIFEST_BYTES) throw new Error('备份信封头长度无效');
    const headerBuffer = Buffer.alloc(headerLength);
    const headerRead = await handle.read(headerBuffer, 0, headerLength, prefixLength);
    if (headerRead.bytesRead !== headerLength) throw new Error('备份信封头不完整');
    let header;
    try { header = JSON.parse(headerBuffer.toString('utf8')); }
    catch { throw new Error('备份信封头 JSON 无效'); }
    validateBackupEnvelopeHeader(header, { filename });
    const payloadOffset = prefixLength + headerLength;
    const tagLength = header.encrypted ? header.encryption.tagLength : 0;
    const payloadStoredBytes = statSize - payloadOffset - tagLength;
    if (payloadStoredBytes <= 0 || payloadStoredBytes !== header.payloadSize) {
      throw new Error('备份信封数据大小与头部不一致');
    }
    return { header, payloadOffset, tagOffset: statSize - tagLength, payloadStoredBytes, fileSize: statSize };
  } finally {
    await handle.close();
  }
}

export async function writeBackupEnvelope(source, target, { filename, encryptionPassword = '' }) {
  const stat = await fsPromises.stat(source);
  if (!stat.isFile() || stat.size <= 0) throw new Error('数据库导出文件为空');
  const payloadSha256 = await checksum(source);
  const fields = {
    format: PAYLOAD_MANIFEST_FORMAT,
    filename,
    createdAt: new Date().toISOString(),
    encrypted: Boolean(encryptionPassword),
    payloadSize: stat.size,
    payloadSha256,
    appVersion: config.version
  };
  let salt = null;
  let iv = null;
  if (encryptionPassword) {
    salt = crypto.randomBytes(16);
    iv = crypto.randomBytes(12);
    fields.encryption = {
      algorithm: 'aes-256-gcm',
      kdf: KDF,
      salt: salt.toString('base64url'),
      iv: iv.toString('base64url'),
      tagLength: 16
    };
  }
  const header = signBackupMetadata(fields);
  const headerBuffer = Buffer.from(JSON.stringify(header), 'utf8');
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(headerBuffer.length, 0);
  const prefix = Buffer.concat([Buffer.from(ENVELOPE_MAGIC), lengthBuffer, headerBuffer]);
  const handle = await fsPromises.open(target, 'wx', 0o600);
  try { await handle.write(prefix, 0, prefix.length, 0); }
  finally { await handle.close(); }
  if (encryptionPassword) {
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(encryptionPassword, salt, KDF), iv);
    await pipeline(fs.createReadStream(source), cipher, fs.createWriteStream(target, { flags: 'a', mode: 0o600 }));
    await fsPromises.appendFile(target, cipher.getAuthTag());
  } else {
    await pipeline(fs.createReadStream(source), fs.createWriteStream(target, { flags: 'a', mode: 0o600 }));
  }
  return { header, payloadSha256, fileSize: (await fsPromises.stat(target)).size };
}

export async function extractBackupEnvelopePayload(source, target, envelope, password = '') {
  const { header, payloadOffset, tagOffset, payloadStoredBytes } = envelope;
  if (header.encrypted && !password) throw new Error('该备份已加密，请提供备份密码');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const verify = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > header.payloadSize || bytes > MAX_RESTORE_BYTES) {
        callback(new Error('备份解包后超过大小限制'));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    }
  });
  const output = fs.createWriteStream(target, { mode: 0o600, flags: 'wx' });
  if (header.encrypted) {
    const handle = await fsPromises.open(source, 'r');
    let tag;
    try {
      tag = Buffer.alloc(header.encryption.tagLength);
      const result = await handle.read(tag, 0, tag.length, tagOffset);
      if (result.bytesRead !== tag.length) throw new Error('备份加密校验标签不完整');
    } finally { await handle.close(); }
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      encryptionKey(password, Buffer.from(header.encryption.salt, 'base64url'), header.encryption.kdf),
      Buffer.from(header.encryption.iv, 'base64url')
    );
    decipher.setAuthTag(tag);
    await pipeline(
      fs.createReadStream(source, { start: payloadOffset, end: payloadOffset + payloadStoredBytes - 1 }),
      decipher, verify, output
    );
  } else {
    await pipeline(
      fs.createReadStream(source, { start: payloadOffset, end: payloadOffset + payloadStoredBytes - 1 }),
      verify, output
    );
  }
  if (bytes !== header.payloadSize) throw new Error('备份解包后大小校验失败');
  if (hash.digest('hex') !== String(header.payloadSha256).toLowerCase()) throw new Error('备份数据 SHA-256 校验失败');
}

export function validateBackupManifest(manifest, { filename, size, sha256 }) {
  if (!manifest || typeof manifest !== 'object') throw new Error('备份清单格式无效');
  if (manifest.format !== 'tempmail-backup-v1' && manifest.format !== MANIFEST_FORMAT) {
    throw new Error('备份清单版本不受支持');
  }
  if (manifest.filename !== filename) throw new Error('备份清单与文件名不匹配');
  if (!Number.isSafeInteger(manifest.size) || manifest.size !== size) throw new Error('备份清单文件大小不匹配');
  if (!/^[a-f0-9]{64}$/i.test(String(manifest.sha256 || ''))) throw new Error('备份清单校验值格式无效');
  if (String(manifest.sha256).toLowerCase() !== String(sha256).toLowerCase()) throw new Error('备份清单 SHA-256 校验失败');
  if (!/^[a-f0-9]{64}$/i.test(String(manifest.signature || '')) || !verifyBackupMetadataSignature(manifest)) {
    throw new Error('备份清单签名校验失败；旧版备份也必须附带由当前 MASTER_KEY 签发的清单');
  }
  return true;
}

async function verifyFileAgainstManifest(filename, manifest, expectedFilename = path.basename(filename)) {
  const stat = await fsPromises.stat(filename);
  const sum = await checksum(filename);
  validateBackupManifest(manifest, { filename: expectedFilename, size: stat.size, sha256: sum });
}

async function readLocalManifest(filename) {
  const full = path.join(config.backupDir, filename);
  const manifestPath = `${full}.json`;
  const stat = await fsPromises.stat(manifestPath);
  if (stat.size > 64 * 1024) throw new Error('备份清单过大');
  let manifest;
  try { manifest = JSON.parse(await fsPromises.readFile(manifestPath, 'utf8')); }
  catch (error) { throw new Error(`备份清单读取失败: ${error.message}`); }
  return manifest;
}

function timestampName() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `tempmail-${stamp}-${crypto.randomBytes(8).toString('hex')}.tmbackup`;
}

export async function createBackup({ createdBy = null, destination = 'local', encryptionPassword = '', safetySnapshot = false } = {}) {
  if (safetySnapshot && !encryptionPassword) {
    throw new ApiError(400, '必须提供安全快照密码或先配置备份加密', 'snapshot_password_required');
  }
  if (!safetySnapshot) validateBackupPassword(encryptionPassword);
  if (backupRunning || cleanupRunning || (!safetySnapshot && (restoreRunning || remoteRestoreRunning))) {
    throw new ApiError(409, '已有备份、恢复或清理任务正在运行，请稍后重试', 'backup_busy');
  }
  backupRunning = true;
  const filename = timestampName();
  const finalPath = path.join(config.backupDir, filename);
  const tempArchive = path.join(config.backupDir, `.${filename}.${crypto.randomUUID()}.dump`);
  const tempEnvelope = path.join(config.backupDir, `.${filename}.${crypto.randomUUID()}.envelope`);
  const manifestPath = `${finalPath}.json`;
  let jobId = null;
  let remoteConfig;
  try {
    await ensureBackupDir();
    const job = await query(
      "INSERT INTO backup_jobs(status,destination,created_by) VALUES('running',$1,$2) RETURNING id",
      [destination, createdBy]
    );
    jobId = job.rows[0].id;
    await dumpToArchive(tempArchive);
    const envelope = await writeBackupEnvelope(tempArchive, tempEnvelope, {
      filename, encryptionPassword
    });
    await fsPromises.chmod(tempEnvelope, 0o600);
    const sum = await checksum(tempEnvelope);
    const stat = await fsPromises.stat(tempEnvelope);
    const manifest = signBackupMetadata({
      format: MANIFEST_FORMAT,
      filename,
      createdAt: envelope.header.createdAt,
      size: stat.size,
      sha256: sum,
      encrypted: Boolean(encryptionPassword),
      appVersion: config.version,
      envelopeSignature: envelope.header.signature
    });
    await fsPromises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await fsPromises.rename(tempEnvelope, finalPath);
    if (destination === 'webdav') {
      remoteConfig = await webdavConfig();
      await uploadWebdav(remoteConfig, filename, finalPath);
      await uploadWebdav(remoteConfig, `${filename}.json`, manifestPath);
    }
    await query(
      "UPDATE backup_jobs SET status='completed',filename=$2,size_bytes=$3,checksum=$4,completed_at=now() WHERE id=$1",
      [jobId, filename, stat.size, sum]
    );
    await setSetting('backup_last_at', new Date().toISOString());
    if (!restoreRunning && !remoteRestoreRunning) await retireRemoteBackups(remoteConfig);
    return { id: jobId, filename, size: stat.size, checksum: sum, encrypted: Boolean(encryptionPassword), destination };
  } catch (error) {
    if (jobId) await query("UPDATE backup_jobs SET status='failed',error=$2,completed_at=now() WHERE id=$1", [jobId, error.message.slice(0, 2000)]).catch(() => {});
    if (remoteConfig) {
      // Best effort, still on the original endpoint. Bound compensation even
      // when the main deadline expired and require positive file metadata.
      const cfg = { ...remoteConfig, signal: AbortSignal.timeout(WEBDAV_CLEANUP_MS) };
      await Promise.allSettled([deleteWebdavFile(cfg, filename), deleteWebdavFile(cfg, `${filename}.json`)]);
    }
    await Promise.allSettled([
      fsPromises.rm(finalPath, { force: true }),
      fsPromises.rm(manifestPath, { force: true })
    ]);
    throw error;
  } finally {
    backupRunning = false;
    await Promise.allSettled([
      fsPromises.rm(tempArchive, { force: true }),
      fsPromises.rm(tempEnvelope, { force: true })
    ]);
  }
}

export async function listLocalBackups() {
  await ensureBackupDir();
  const names = (await fsPromises.readdir(config.backupDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && BACKUP_NAME.test(entry.name)).map((entry) => entry.name);
  const items = [];
  for (const filename of names) {
    const full = path.join(config.backupDir, filename);
    const stat = await fsPromises.lstat(full).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (!stat?.isFile()) continue;
    let manifest = null;
    try { manifest = JSON.parse(await fsPromises.readFile(`${full}.json`, 'utf8')); } catch {}
    items.push({ filename, size: stat.size, modifiedAt: stat.mtime.toISOString(), encrypted: manifest?.encrypted ?? null, checksum: manifest?.sha256 || null });
  }
  return items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

async function removeLocalBackup(filename) {
  const full = readLocalBackup(filename);
  await fsPromises.rm(full, { force: true });
  await fsPromises.rm(`${full}.json`, { force: true });
}

async function removeRemoteBackup(cfg, filename) {
  const name = safeBackupName(filename);
  await deleteWebdavFile(cfg, name);
  await deleteWebdavFile(cfg, `${name}.json`);
}

function backupMaintenanceBusy() {
  return backupRunning || restoreRunning || remoteRestoreRunning || cleanupRunning;
}

export async function deleteBackups(destination, filenames) {
  if (!['local', 'webdav'].includes(destination)) throw new ApiError(400, '备份位置无效', 'invalid_backup_destination');
  const names = [...new Set(filenames.map(safeBackupName))];
  if (backupMaintenanceBusy()) return null;
  cleanupRunning = true;
  try {
    const cfg = destination === 'webdav' ? await webdavConfig() : null;
    const deleted = [];
    const failed = [];
    for (const [index, filename] of names.entries()) {
      if (cfg?.signal.aborted) {
        failed.push(...names.slice(index));
        break;
      }
      try {
        if (cfg) await removeRemoteBackup(cfg, filename);
        else await removeLocalBackup(filename);
        deleted.push(filename);
      } catch (error) {
        failed.push(filename);
        console.error(`[backup] 删除失败 ${filename}: ${error.code || error.message}`);
      }
    }
    return { deleted, failed };
  } finally { cleanupRunning = false; }
}

export const LOCAL_BACKUP_RETENTION_DAYS = [0, 1, 3, 7];

export function localBackupsPastRetention(items, days, now = Date.now()) {
  if (!days || !LOCAL_BACKUP_RETENTION_DAYS.includes(days)) return [];
  return items.filter((item) => Date.parse(item.modifiedAt) <= now - days * 86400000).map(({ filename }) => filename);
}

export async function retireLocalBackups() {
  const days = await getSetting('backup_local_retention_days', 0);
  if (!days || backupMaintenanceBusy()) return;
  const expired = localBackupsPastRetention(await listLocalBackups(), days);
  if (expired.length) await deleteBackups('local', expired);
}

async function retireRemoteBackups(remoteConfig) {
  try {
    if (await getSetting('backup_location', 'local') !== 'webdav') return;
    const days = Math.max(1, Number(await getSetting('backup_retention_days', 14)));
    const cutoff = Date.now() - days * 86400000;
    const cfg = remoteConfig ?? await webdavConfig();
    for (const { filename } of await readRemoteBackups(cfg)) {
      cfg.signal.throwIfAborted();
      const timestamp = backupFilenameTime(filename);
      if (timestamp == null || timestamp >= cutoff) continue;
      await removeRemoteBackup(cfg, filename).catch((error) => console.error(`[backup] WebDAV 旧备份清理失败 ${filename}: ${error.message}`));
    }
  } catch (error) {
    console.error(`[backup] WebDAV 旧备份扫描失败: ${error.message}`);
  }
}

export async function backupStatus() {
  const [jobs, last] = await Promise.all([
    query('SELECT id,status,destination,filename,size_bytes,checksum,error,created_at,completed_at FROM backup_jobs ORDER BY created_at DESC LIMIT 20'),
    getSetting('backup_last_at', null)
  ]);
  return { jobs: jobs.rows, lastAt: last, enabled: await getSetting('backup_enabled', false), schedule: await getSetting('backup_schedule', '03:00'), location: await getSetting('backup_location', 'local') };
}

async function readLegacySqlFile(source, target, password) {
  const header = Buffer.alloc(MAGIC.length);
  const handle = await fsPromises.open(source, 'r');
  try { await handle.read(header, 0, header.length, 0); } finally { await handle.close(); }
  let gzipSource = source;
  let decrypted = null;
  try {
    if (header.toString() === MAGIC) {
      if (!password) throw new Error('该备份已加密，请提供备份密码');
      decrypted = `${source}.dec`;
      await decryptFile(source, decrypted, password);
      gzipSource = decrypted;
    }
    let written = 0;
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        written += chunk.length;
        if (written > MAX_RESTORE_BYTES) callback(new Error('恢复文件解压后超过大小限制'));
        else callback(null, chunk);
      }
    });
    await pipeline(
      fs.createReadStream(gzipSource), createGunzip(), limiter,
      fs.createWriteStream(target, { mode: 0o600, flags: 'wx' })
    );
  } finally {
    if (decrypted) await fsPromises.rm(decrypted, { force: true }).catch(() => {});
  }
}

async function backupEncryptionPassword() {
  const enabled = Boolean(await getSetting('backup_encryption_enabled', false));
  if (!enabled) return '';
  const password = decryptSecret(await getSetting('backup_password_enc', ''));
  if (!password) throw new Error('已启用备份加密，但未设置备份密码；已中止恢复');
  return password;
}

async function createSafetyBackup(createdBy, password) {
  const encryptionPassword = password || await backupEncryptionPassword();
  return createBackup({ createdBy, destination: 'local', safetySnapshot: true, encryptionPassword });
}

export async function revokeRestoredCredentials(client) {
  await client.query('DELETE FROM sessions');
  await client.query('DELETE FROM site_access_sessions');
  await client.query('UPDATE api_keys SET revoked_at=now() WHERE revoked_at IS NULL');
  await client.query('DELETE FROM telegram_bind_codes');
  await client.query('DELETE FROM telegram_links');
  await client.query('DELETE FROM telegram_link_trash');
  await client.query("UPDATE outbound_queue SET status='failed',locked_at=NULL,last_error='Restore: pending delivery cancelled' WHERE status IN ('queued','retry','sending')");
  await client.query("UPDATE sent_messages SET status='failed',error='Restore: pending delivery cancelled' WHERE status IN ('queued','sending')");
  await client.query("UPDATE mailboxes SET deleted_by_id='' WHERE deleted_by_type='telegram'");
}

async function finishRestore(createdBy, sourceBytes, safetyBackup) {
  // Upgrade legacy schemas before touching tables introduced after the dump.
  await migrate();
  await transaction(revokeRestoredCredentials);
  await query(
    `INSERT INTO audit_logs(actor_type,actor_id,action,target_type,metadata)
     VALUES($1,$2,$3,$4,$5::jsonb)`,
    ['user', createdBy ? String(createdBy) : null, 'backup.restore', 'database',
      JSON.stringify({ sourceBytes, safetyBackup })]
  );
}

async function restoreLegacyFile(source, {
  password = '', createdBy = null, manifest = null, expectedFilename = null, gate
} = {}) {
  const stat = await fsPromises.stat(source);
  if (!manifest) throw new Error('旧版备份必须携带签名清单，当前安全策略拒绝无清单恢复');
  if (manifest.format !== 'tempmail-backup-v1') throw new Error('旧版恢复清单版本不匹配');
  await verifyFileAgainstManifest(source, manifest, expectedFilename || path.basename(source));
  const sqlFile = path.join(config.backupDir, `.restore-${crypto.randomUUID()}.sql`);
  const sanitizedFile = `${sqlFile}.sanitized`;
  try {
    await readLegacySqlFile(source, sqlFile, password);
    await validateRestoreSqlFile(sqlFile);
    await assertSafeRestoreRole();
    const removedStatements = await sanitizeRestoreSqlFile(sqlFile, sanitizedFile);
    await validateRestoreSqlFile(sanitizedFile);
    // Keep a known-good snapshot before any destructive import. If this fails,
    // the restore is aborted before the current database is touched.
    const safetyBackup = await createSafetyBackup(createdBy, password);
    const generation = await gate.markPending();
    await restoreSqlFile(removedStatements > 0 ? sanitizedFile : sqlFile, generation);
    await finishRestore(createdBy, stat.size, safetyBackup.filename);
    await gate.markComplete();
    return { restored: true, safetyBackup: safetyBackup.filename, legacy: true };
  } finally {
    await Promise.allSettled([
      fsPromises.rm(sqlFile, { force: true }),
      fsPromises.rm(sanitizedFile, { force: true })
    ]);
  }
}

async function restoreBackupFile(source, {
  password = '', createdBy = null, cleanupSource = false, manifest = null, expectedFilename = null, remote = false, gate
} = {}) {
  if (restoreRunning || backupRunning || cleanupRunning || (remoteRestoreRunning && !remote)) {
    throw new ApiError(409, '已有备份、恢复或清理任务正在运行，请稍后重试', 'backup_busy');
  }
  restoreRunning = true;
  const sqlFile = path.join(config.backupDir, `.restore-${crypto.randomUUID()}.sql`);
  const restoreFile = `${sqlFile}.sanitized`;
  const dumpFile = path.join(config.backupDir, `.restore-${crypto.randomUUID()}.dump`);
  const restoreListFile = path.join(config.backupDir, `.restore-${crypto.randomUUID()}.list`);
  try {
    await ensureBackupDir();
    const stat = await fsPromises.stat(source);
    if (!stat.isFile() || stat.size <= 0) throw new ApiError(400, '备份文件为空', 'invalid_backup');
    if (stat.size > MAX_RESTORE_BYTES) throw new ApiError(413, '备份文件过大', 'file_too_large');
    if (manifest) await verifyFileAgainstManifest(source, manifest, expectedFilename || path.basename(source));
    const prefix = Buffer.alloc(ENVELOPE_MAGIC.length);
    const handle = await fsPromises.open(source, 'r');
    try { await handle.read(prefix, 0, prefix.length, 0); } finally { await handle.close(); }
    if (prefix.toString() !== ENVELOPE_MAGIC) {
      if (!manifest) throw new ApiError(400, '上传恢复仅接受已签名的 Temp Mail V2 备份', 'invalid_backup');
      return await restoreLegacyFile(source, { password, createdBy, manifest, expectedFilename, gate });
    }
    try {
      const envelope = await readBackupEnvelopeHeader(source, {
        filename: expectedFilename || null, fileSize: stat.size
      });
      await extractBackupEnvelopePayload(source, dumpFile, envelope, password);
    } catch (error) {
      if (error.code && error.code !== 'ERR_OSSL_EVP_BAD_DECRYPT') throw error;
      throw new ApiError(400, '备份校验失败：请确认文件完整、签名密钥一致且密码正确', 'invalid_backup');
    }
    await validateCustomDumpFile(dumpFile);
    await writeCustomDumpRestoreList(dumpFile, restoreListFile);
    await assertSafeRestoreRole();
    const safetyBackup = await createSafetyBackup(createdBy, password);
    const generation = await gate.markPending();
    await restoreArchiveFile(dumpFile, restoreListFile, generation);
    await finishRestore(createdBy, stat.size, safetyBackup.filename);
    await gate.markComplete();
    return { restored: true, safetyBackup: safetyBackup.filename, format: 'v2' };
  } finally {
    restoreRunning = false;
    await Promise.allSettled([
      fsPromises.rm(sqlFile, { force: true }),
      fsPromises.rm(restoreFile, { force: true }),
      fsPromises.rm(dumpFile, { force: true }),
      fsPromises.rm(restoreListFile, { force: true })
    ]);
    if (cleanupSource) await fsPromises.rm(source, { force: true }).catch(() => {});
  }
}

export async function restoreBackupPath(source, { password = '', createdBy = null, expectedGeneration } = {}) {
  return withRestoreExclusive(gate => restoreBackupFile(source, { password, createdBy, cleanupSource: false, gate }), { expectedGeneration });
}

export async function restoreLocalBackup(filename, password = '', createdBy = null, { recovery = false, expectedGeneration } = {}) {
  return withRestoreExclusive(async gate => {
  const full = readLocalBackup(filename);
  await fsPromises.access(full, fs.constants.R_OK);
  const manifest = await readLocalManifest(filename);
  return restoreBackupFile(full, { password, createdBy, manifest, expectedFilename: filename, gate });
  }, { recovery, expectedGeneration });
}

export async function restoreRemoteBackup(filename, password = '', createdBy = null, { recovery = false, expectedGeneration } = {}) {
  return withRestoreExclusive(gate => restoreRemoteBackupExclusive(filename, password, createdBy, gate), { recovery, expectedGeneration });
}

async function restoreRemoteBackupExclusive(filename, password, createdBy, gate) {
  const safe = safeBackupName(filename);
  if (backupMaintenanceBusy()) throw new ApiError(409, '已有备份、恢复或清理任务正在运行，请稍后重试', 'backup_busy');
  remoteRestoreRunning = true;
  const target = path.join(config.backupDir, `.restore-webdav-${crypto.randomUUID()}.tmbackup`);
  try {
    await ensureBackupDir();
    const cfg = await webdavConfig();
    const manifestRequest = await webdavRequest(cfg, 'GET', `${safe}.json`);
    if (manifestRequest.response.statusCode !== 200) {
      await discardResponse(manifestRequest.response);
      throw new Error(`WebDAV 备份清单下载失败: HTTP ${manifestRequest.response.statusCode}`);
    }
    const manifestText = (await readResponseBuffer(manifestRequest.response, 64 * 1024)).toString('utf8');
    let manifest;
    try { manifest = JSON.parse(manifestText); }
    catch (error) { throw new Error(`WebDAV 备份清单格式无效: ${error.message}`); }
    const { response } = await webdavRequest(cfg, 'GET', safe);
    const status = response.statusCode;
    if (status !== 200) {
      await discardResponse(response);
      throw new Error(`WebDAV 下载失败: HTTP ${status}`);
    }
    const declared = Number(response.headers['content-length'] || 0);
    if (declared > MAX_RESTORE_BYTES) {
      response.destroy();
      throw new Error('WebDAV 备份文件过大');
    }
    let written = 0;
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        written += chunk.length;
        if (written > MAX_RESTORE_BYTES) callback(new Error('WebDAV 备份文件过大'));
        else callback(null, chunk);
      }
    });
    await pipeline(response, limiter, fs.createWriteStream(target, { mode: 0o600 }), { signal: cfg.signal });
    // The remote deadline must never interrupt a local database transaction.
    cfg.signal.throwIfAborted();
    return await restoreBackupFile(target, {
      password, createdBy, cleanupSource: true, manifest, expectedFilename: safe, remote: true, gate
    });
  } finally {
    await fsPromises.rm(target, { force: true }).catch(() => {});
    remoteRestoreRunning = false;
  }
}
export function readLocalBackup(filename) {
  const safe = safeBackupName(filename);
  return path.join(config.backupDir, safe);
}

export async function scheduledBackupIfDue() {
  if (!(await getSetting('backup_enabled', false))) return false;
  const schedule = String(await getSetting('backup_schedule', '03:00'));
  const match = schedule.match(/^(\d{2}):(\d{2})$/);
  if (!match) return false;
  const now = new Date();
  const due = new Date(now);
  due.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (now < due) return false;
  const lastValue = await getSetting('backup_last_at', null);
  if (lastValue && new Date(lastValue).toDateString() === now.toDateString()) return false;
  const destination = await getSetting('backup_location', 'local');
  const encryptionEnabled = Boolean(await getSetting('backup_encryption_enabled', false));
  const password = encryptionEnabled ? decryptSecret(await getSetting('backup_password_enc', '')) : '';
  if (encryptionEnabled && !password) throw new Error('已启用备份加密，但未设置备份密码；已取消本次备份');
  await createBackup({ destination, encryptionPassword: password });
  return true;
}

export async function reconcileInterruptedBackups() {
  const { rowCount = 0 } = await query(
    "UPDATE backup_jobs SET status='failed', error=COALESCE(error, $1), completed_at=COALESCE(completed_at, now()) WHERE status='running'",
    ['服务重启时备份任务中断，未产生可用备份']
  );
  return rowCount;
}

export async function startBackupScheduler() {
  if (schedulerTimer) return;
  await withLiveAccess(reconcileInterruptedBackups).catch((error) => console.error('[backup] reconcile', error.message));
  let nextLocalCleanup = 0;
  const tick = () => withLiveAccess(async () => {
    await scheduledBackupIfDue().catch((error) => console.error('[backup] scheduler', error.message));
    if (Date.now() >= nextLocalCleanup && !backupMaintenanceBusy()) {
      nextLocalCleanup = Date.now() + 15 * 60_000;
      await retireLocalBackups().catch((error) => console.error('[backup] local retention', error.message));
    }
  }).catch(error => console.error('[backup] maintenance', error.message));
  schedulerTimer = setInterval(tick, 60000);
  schedulerTimer.unref?.();
  setTimeout(tick, 5000).unref?.();
}

export function stopBackupScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
}
