// Standalone H-01 acceptance check. Never take a database URL, cluster path,
// credentials, or restore input from the caller. No TCP listener or real dump.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

if (process.platform !== 'linux' || process.getuid() === 0) {
  throw new Error('This disposable PostgreSQL check requires an unprivileged Linux user');
}
const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
const root = mkdtempSync('/tmp/tempmail-restore-');
const data = join(root, 'data');
const env = {
  PATH: process.env.PATH, HOME: root, LC_ALL: 'C', PGHOST: root, PGPORT: '5432',
  PGUSER: 'fixture', PGDATABASE: 'fixture', PGCONNECT_TIMEOUT: '5', PGOPTIONS: '-c statement_timeout=10000'
};
const run = (tool, args) => execFileSync(join(bin, tool), args, {
  env, cwd: root, encoding: 'utf8', timeout: 35000, stdio: ['ignore', 'pipe', 'pipe']
});

async function verify(pool) {
  process.env.DOTENV_CONFIG_PATH = '/dev/null';
  process.env.DATABASE_URL = `postgresql://fixture@localhost/fixture?host=${encodeURIComponent(root)}`;
  const { acquireRestoreGate, initializeRestoreGuard, fenceBusinessTransaction } = await import('../src/restore-guard.js');
  const { restoreTransactionArgs, RESTORE_REVOKE_SQL, revokeRestoredCredentials } = await import('../src/backup/service.js');
  const gate = options => acquireRestoreGate({ pool, ...options });
  const blocked = { code: 'restore_maintenance', status: 503 };
  const expectBlocked = options => assert.rejects(async () => (await gate(options)).release(), blocked);
  const state = async () => (await pool.query('SELECT pending,generation FROM tempmail_runtime.restore_guard')).rows[0];
  const sql = join(root, 'synthetic.sql');
  const cleanup = join(root, 'revoke.sql');
  const restore = generation => run('psql', restoreTransactionArgs(sql, cleanup, generation));
  const tables = ['sessions', 'site_access_sessions', 'telegram_bind_codes', 'telegram_links', 'telegram_link_trash'];
  await initializeRestoreGuard(pool);
  await pool.query(`
    CREATE TABLE marker (generation integer);
    ${tables.map(name => `CREATE TABLE ${name} (id int);`).join('\n')}
    CREATE TABLE api_keys (revoked_at timestamptz);
    CREATE TABLE outbound_queue (status text, locked_at timestamptz, last_error text);
    CREATE TABLE sent_messages (status text, error text);
    CREATE TABLE mailboxes (deleted_by_type text, deleted_by_id text);
  `);
  writeFileSync(sql, `
    INSERT INTO marker VALUES (1);
    ${tables.map(name => `INSERT INTO ${name} VALUES (1);`).join('\n')}
    INSERT INTO api_keys VALUES (NULL);
    INSERT INTO outbound_queue VALUES ('queued', now(), NULL), ('retry', now(), NULL), ('sending', now(), NULL), ('sent', NULL, NULL);
    INSERT INTO sent_messages VALUES ('sending', NULL), ('sent', NULL);
    INSERT INTO mailboxes VALUES ('telegram', 'fixture');
  `);

  const live = await gate();
  try { await expectBlocked({ exclusive: true }); }
  finally { await live.release(); }
  const first = await gate({ exclusive: true });
  try {
    const generation = await first.markPending();
    // A statement failure in the cleanup file must roll back the other file too.
    writeFileSync(cleanup, RESTORE_REVOKE_SQL + '\nSELECT 1/0;\n');
    assert.throws(() => restore(generation), error => error.status === 3 && /division by zero/.test(error.stderr));
    assert.equal((await pool.query('SELECT * FROM marker')).rowCount, 0);
    writeFileSync(cleanup, RESTORE_REVOKE_SQL);
    restore(generation);
    assert.equal((await pool.query('SELECT * FROM marker')).rowCount, 1);
    for (const name of tables) assert.equal((await pool.query(`SELECT * FROM ${name}`)).rowCount, 0);
    assert.equal((await pool.query('SELECT * FROM api_keys WHERE revoked_at IS NULL')).rowCount, 0);
    assert.equal((await pool.query("SELECT * FROM outbound_queue WHERE status='failed' AND locked_at IS NULL")).rowCount, 3);
    assert.equal((await pool.query("SELECT * FROM sent_messages WHERE status='failed'")).rowCount, 1);
    assert.equal((await pool.query("SELECT * FROM mailboxes WHERE deleted_by_id=''")).rowCount, 1);
    // Simulate a post-commit migration failure by closing without completion.
  } finally { await first.release(); }

  await initializeRestoreGuard(pool); // startup must not clear pending
  assert.deepEqual(await state(), { generation: '1', pending: true });
  await expectBlocked();
  await expectBlocked({ exclusive: true });
  const worker = await pool.connect();
  try {
    await worker.query('BEGIN');
    await worker.query('SELECT pg_advisory_xact_lock(1731843695, 741291038)');
    await expectBlocked({ exclusive: true, recovery: true });
    await worker.query('ROLLBACK');
  } finally { worker.release(true); }

  const recovery = await gate({ exclusive: true, recovery: true });
  try {
    await assert.rejects(recovery.markComplete(), blocked);
    const generation = await recovery.markPending();
    // psql may report a failed --command as 1, unlike a script error under
    // ON_ERROR_STOP (3). Require the specific fence error and unchanged data.
    assert.throws(() => restore('1'), error => [1, 3].includes(error.status)
      && /^ERROR:\s+Stale restore generation\s*$/m.test(error.stderr));
    assert.deepEqual(await state(), { generation: '2', pending: true });
    assert.equal((await pool.query('SELECT * FROM marker')).rowCount, 1);
    restore(generation);
    assert.equal((await pool.query('SELECT * FROM marker')).rowCount, 2);
    const cleanupClient = await pool.connect();
    try {
      await cleanupClient.query('BEGIN');
      await cleanupClient.query('INSERT INTO sessions VALUES (2)');
      await revokeRestoredCredentials(cleanupClient);
      await cleanupClient.query('COMMIT');
      assert.equal((await cleanupClient.query('SELECT * FROM sessions')).rowCount, 0);
    } finally { cleanupClient.release(true); }
    await recovery.markComplete();
  } finally { await recovery.release(); }
  assert.deepEqual(await state(), { generation: '2', pending: false });
  await expectBlocked({ expectedGeneration: '0' });
  const current = await gate({ expectedGeneration: '2' });
  const business = await pool.connect();
  try {
    await business.query('BEGIN');
    await fenceBusinessTransaction(business, current);
    await current.release();
    await expectBlocked({ exclusive: true });
    await business.query('COMMIT');
  } finally { await current.release(); business.release(true); }
  await (await gate({ exclusive: true })).release();
}

let started = false;
try {
  run('initdb', ['-D', data, '-U', 'bootstrap', '--no-locale', '--encoding=UTF8', '--auth-host=reject', '--auth-local=trust']);
  appendFileSync(join(data, 'postgresql.conf'), `\nlisten_addresses = ''\nunix_socket_directories = '${root}'\nunix_socket_permissions = 0700\nport = 5432\n`);
  run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-w', '-t', '25', 'start']);
  started = true;
  const admin = sql => run('psql', ['-X', '-w', '-U', 'bootstrap', '-d', 'postgres', '-Atc', sql]).trim();
  assert.equal(admin('SHOW data_directory'), data);
  assert.equal(admin('SHOW listen_addresses'), '');
  admin('CREATE ROLE fixture LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE');
  admin('CREATE DATABASE fixture OWNER fixture');
  const pool = new pg.Pool({ host: root, port: 5432, database: 'fixture', user: 'fixture', ssl: false,
    connectionTimeoutMillis: 5000, statement_timeout: 10000, allowExitOnIdle: true });
  try { await verify(pool); }
  finally { await pool.end(); }
  console.log('H-01 disposable PostgreSQL checks passed:', admin('SHOW server_version'));
} finally {
  if (started || existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '25', 'stop']);
  rmSync(root, { recursive: true, force: true });
}
