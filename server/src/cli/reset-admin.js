import { initializeRestoreGuard, withLiveAccess } from '../restore-guard.js';
import { readFileSync } from 'node:fs';
import { resetAdminPasswords } from '../bootstrap.js';
import { pool } from '../db.js';

try {
  await initializeRestoreGuard();
  await withLiveAccess(() => resetAdminPasswords(readFileSync(0, 'utf8')));
} catch (error) {
  console.error(error instanceof RangeError ? '管理员密码长度须为 10 至 256 个字符' : '无法重置管理员密码');
  process.exitCode = 1;
} finally {
  await pool.end();
}
