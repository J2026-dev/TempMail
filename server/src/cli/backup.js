#!/usr/bin/env node
import { initializeRestoreGuard, withLiveAccess } from '../restore-guard.js';
import fs from 'node:fs';
import {
  backupStatus,
  createBackup,
  listLocalBackups,
  listRemoteBackups,
  restoreLocalBackup,
  restoreRemoteBackup
} from '../backup/service.js';
import { closeDb } from '../db.js';
import { getSetting } from '../settings.js';
import { decryptSecret } from '../security.js';

const command = String(process.argv[2] || 'status').toLowerCase();
const argument = String(process.argv[3] || '').toLowerCase();

function fail(message) {
  const error = new Error(message);
  error.userMessage = true;
  throw error;
}

function configuredPassword() {
  if (process.argv.includes('--password-stdin')) {
    const password = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    if (password.length > 500) fail('备份密码过长');
    return password;
  }
  return String(process.env.TEMPMAIL_BACKUP_PASSWORD || '');
}

async function create() {
  const destination = ['local', 'webdav'].includes(argument)
    ? argument
    : String(await getSetting('backup_location', 'local'));
  if (!['local', 'webdav'].includes(destination)) fail('备份目标必须是 local 或 webdav');
  const encryptionEnabled = Boolean(await getSetting('backup_encryption_enabled', false));
  const encryptedPassword = encryptionEnabled
    ? decryptSecret(await getSetting('backup_password_enc', ''))
    : '';
  const password = configuredPassword() || encryptedPassword;
  if (encryptionEnabled && !password) {
    fail('已启用备份加密，但管理后台没有保存备份密码');
  }
  const result = await createBackup({
    destination,
    encryptionPassword: password
  });
  return { action: 'create', ...result };
}

async function list() {
  const [local, remote] = await Promise.all([listLocalBackups(), listRemoteBackups()]);
  return { action: 'list', local, remote };
}

async function restore() {
  const filename = String(process.argv[3] || '');
  const remote = process.argv.slice(4).includes('--remote') || argument === '--remote';
  if (!filename || filename.startsWith('--')) fail('请提供要恢复的备份文件名');
  const password = configuredPassword();
  if (remote) {
    await restoreRemoteBackup(filename, password, null, { recovery: process.argv.includes('--recover') });
    return { action: 'restore', filename, remote: true };
  }
  await restoreLocalBackup(filename, password, null, { recovery: process.argv.includes('--recover') });
  return { action: 'restore', filename, remote: false };
}

async function main() {
  let result;
  switch (command) {
    case 'create':
      result = await create();
      break;
    case 'list':
      result = await list();
      break;
    case 'restore':
      result = await restore();
      break;
    case 'status':
      result = { action: 'status', ...(await backupStatus()) };
      break;
    default:
      fail('可用命令：create [local|webdav]、list、status、restore <文件名> [--remote]');
  }
  process.stdout.write(`${JSON.stringify({ ok: true, data: result }, null, 2)}\n`);
}

(command === 'restore' ? main() : initializeRestoreGuard().then(() => withLiveAccess(main)))
  .catch((error) => {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      error: {
        message: error.userMessage ? error.message : '备份操作失败',
        detail: error.userMessage ? undefined : String(error.message || error).slice(0, 2000)
      }
    }, null, 2)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
  });
