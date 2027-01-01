import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { gates } from '../src/restore-guard.js';
import { BACKUP_PROCESS_TIMEOUT_MS, createBackup, restoreBackupPath } from '../src/backup/service.js';

test('database subprocess deadlines stop backup, validation and list generation and release the gate', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'tempmail-deadline-'));
  const previous = { backupDir: config.backupDir, databaseUrl: config.databaseUrl };
  config.backupDir = root;
  config.databaseUrl = 'postgres://fixture@database.invalid/fixture';
  const killed = [];
  let stalled = 'dump';
  let stage;
  let releases = 0;
  const spawn = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.ok(['pg_dump', 'pg_restore'].includes(command));
    assert.equal(options.detached, process.platform !== 'win32');
    stage = command === 'pg_dump' ? 'dump' : args.includes('--list') ? 'list' : 'validate';
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      kill(signal) {
        assert.equal(signal, 'SIGKILL');
        killed.push(stage);
        this.killed = true;
        this.stdout.end();
        this.emit('close', null, signal);
      }
    });
    if (stalled === 'pipe') process.nextTick(() => child.stdout.destroy(new Error('fixture pipeline error')));
    else if (stalled === 'spawn' && stage === 'validate') process.nextTick(() => child.emit('error', new Error('fixture spawn error')));
    else if (stalled !== stage) process.nextTick(() => {
      child.stdout.end(stage === 'validate' ? '-- PostgreSQL database dump\n' : 'fixture');
      child.emit('close', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    Object.assign(config, previous);
    await rm(root, { recursive: true, force: true });
  });
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === BACKUP_PROCESS_TIMEOUT_MS && stage === stalled) {
      process.nextTick(fn);
      return { unref() {} };
    }
    return timeout(fn, ms, ...args);
  });
  t.mock.method(pool, 'query', async sql => ({ rows: sql.includes('INSERT INTO backup_jobs') ? [{ id: 1 }] : [] }));
  t.mock.method(gates, 'connect', async () => ({
    release() { releases++; },
    async query(sql) {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
      if (sql.includes('SELECT pending')) return { rows: [{ pending: false, generation: '0' }] };
      assert.doesNotMatch(sql, /SET pending=true/);
      return { rows: [] };
    }
  }));
  await assert.rejects(createBackup(), /pg_dump 执行超过/);
  stalled = 'pipe';
  await assert.rejects(createBackup(), /fixture pipeline error/);
  assert.deepEqual(await readdir(root), []);
  stalled = null;
  const { filename } = await createBackup();
  const restore = () => restoreBackupPath(join(root, filename));
  for (stalled of ['validate', 'list', 'spawn']) {
    await assert.rejects(restore(), stalled === 'spawn' ? /fixture spawn error/ : /pg_restore 执行超过/);
    assert.deepEqual((await readdir(root)).sort(), [filename, `${filename}.json`]);
  }
  assert.deepEqual(killed, ['dump', 'dump', 'validate', 'list']);
  assert.equal(releases, 3);
});
