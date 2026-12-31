// Standalone H-01 and outbound checks. Never take a database URL, cluster path,
// credentials, or restore input from the caller. No TCP listener or real dump.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function readOperationalRestoreSql() {
  const source = readFileSync(new URL('../../scripts/update.sh', import.meta.url), 'utf8');
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const declaration = 'restore_database() {';
  const start = lines.indexOf(declaration);
  assert.ok(start >= 0 && start === lines.lastIndexOf(declaration), 'Expected one restore_database function');
  const end = lines.findIndex((line, index) => index > start && (line === '}' || /^\w+\(\) \{$/.test(line)));
  assert.ok(end >= 0 && lines[end] === '}', 'Missing restore_database closing brace');

  const body = lines.slice(start + 1, end);
  const open = "    cat <<'SQL'";
  const close = 'SQL';
  const bounds = body.flatMap((line, index) => line === open || line === close ? [index] : []);
  assert.deepEqual(bounds.map(index => body[index]), [open, close, open, close],
    'Expected two SQL heredocs in restore_database');

  function block(from, to, tag, trailer) {
    const literal = body.slice(from + 1, to).join('\n') + '\n';
    const delimiter = `$${tag}$`;
    assert.ok(literal.startsWith(`DO ${delimiter}\n`) && literal.endsWith(`\n${delimiter};\n${trailer}`)
      && literal.split(delimiter).length === 3, `Unexpected ${tag} SQL boundaries in restore_database`);
    return literal.slice(0, literal.length - trailer.length);
  }

  const [maintenanceStart, maintenanceEnd, revokeStart, revokeEnd] = bounds;
  return {
    maintenance: block(maintenanceStart, maintenanceEnd, 'maintenance', ''),
    revoke: block(revokeStart, revokeEnd, 'revoke', 'COMMIT;\n')
  };
}

async function verifyOperationalRestore(pool, { maintenance, revoke }) {
  const { initializeRestoreGuard } = await import('../src/restore-guard.js');
  const guard = 'tempmail_runtime.restore_guard';
  const grants = ['sessions', 'site_access_sessions', 'telegram_bind_codes', 'telegram_links', 'telegram_link_trash'];
  const tables = ['marker', ...grants, 'api_keys', 'outbound_queue', 'sent_messages', 'mailboxes'];
  await initializeRestoreGuard(pool);
  await pool.query(`
    CREATE TABLE public.marker (id int PRIMARY KEY);
    INSERT INTO public.marker VALUES (1);
    ${grants.map(name => `CREATE TABLE public.${name} (id int PRIMARY KEY); INSERT INTO public.${name} VALUES (1), (2);`).join('\n')}
    CREATE TABLE public.api_keys (id int PRIMARY KEY, revoked_at timestamptz);
    INSERT INTO public.api_keys VALUES (1, NULL), (2, '2000-01-01T00:00:00Z');
    CREATE TABLE public.outbound_queue (id int PRIMARY KEY, status text, locked_at timestamptz, last_error text);
    INSERT INTO public.outbound_queue VALUES (1, 'queued', now(), NULL), (2, 'retry', now(), 'fixture retry'),
      (3, 'sending', now(), NULL), (4, 'sent', NULL, NULL), (5, 'failed', NULL, 'fixture failure');
    CREATE TABLE public.sent_messages (id int PRIMARY KEY, status text, error text);
    INSERT INTO public.sent_messages VALUES (1, 'queued', NULL), (2, 'sending', NULL), (3, 'sent', NULL),
      (4, 'failed', 'fixture failure'), (5, 'draft', NULL);
    CREATE TABLE public.mailboxes (id int PRIMARY KEY, deleted_by_type text, deleted_by_id text);
    INSERT INTO public.mailboxes VALUES (1, 'telegram', 'fixture-telegram'), (2, 'user', 'fixture-user');
  `);

  const rows = async table => (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  async function snapshot() {
    const state = { guard: await rows(guard) };
    for (const table of tables) state[table] = await rows(`public.${table}`);
    return state;
  }

  const restoreFixture = `DROP TABLE public.marker;
    CREATE TABLE public.marker (id int PRIMARY KEY, restored_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO public.marker (id) VALUES (2);
    INSERT INTO public.sessions VALUES (3);
    INSERT INTO public.api_keys VALUES (3, NULL);`;
  async function restore(fixtureSql) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(maintenance);
      await client.query(fixtureSql);
      await client.query(revoke);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release(true);
    }
  }

  const before = await snapshot();
  assert.deepEqual(before.guard, [{ id: 1, pending: false, generation: '0' }]);
  const busy = { code: 'P0001', message: 'TEMPMAIL_RESTORE_MAINTENANCE_DENIED: database busy' };
  const blocker = await pool.connect();
  try {
    const locks = ['pg_advisory_xact_lock_shared(1731843695, 741291037)', 'pg_advisory_xact_lock(1731843695, 741291038)'];
    for (const lock of locks) {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT ${lock}`);
      await assert.rejects(restore(restoreFixture), busy, lock);
      await blocker.query('ROLLBACK');
      assert.deepEqual(await snapshot(), before, lock);
    }
  } finally {
    blocker.release(true);
  }

  await pool.query(`UPDATE ${guard} SET pending=true WHERE id=1`);
  await assert.rejects(restore(restoreFixture), {
    code: 'P0001', message: 'TEMPMAIL_RESTORE_MAINTENANCE_DENIED: Pending application restore requires explicit recovery'
  });
  assert.deepEqual(await snapshot(), { ...before, guard: [{ ...before.guard[0], pending: true }] });
  await pool.query(`UPDATE ${guard} SET pending=false WHERE id=1`);

  // Force the mailbox update inside revoke to fail after the prior cleanup statements.
  const failingFixture = `${restoreFixture}
    ALTER TABLE public.mailboxes ADD CONSTRAINT fixture_revoke_failure CHECK (deleted_by_id <> '') NOT VALID;`;
  await assert.rejects(restore(failingFixture), {
    code: '23514', table: 'mailboxes', constraint: 'fixture_revoke_failure'
  });
  assert.deepEqual(await snapshot(), before, 'Revoke failure must roll back the guard, restore and cleanup');

  await restore(restoreFixture);
  const after = await snapshot();
  assert.deepEqual(after.guard, [{ id: 1, pending: false, generation: '1' }]);
  assert.deepEqual(after.marker.map(row => row.id), [2]);
  const [{ restored_at: restoredAt }] = after.marker;
  assert.ok(restoredAt instanceof Date);
  for (const name of grants) assert.deepEqual(after[name], [], name);
  assert.deepEqual(after.api_keys, [
    { id: 1, revoked_at: restoredAt }, before.api_keys[1], { id: 3, revoked_at: restoredAt }
  ]);
  const cancelled = 'Restore: pending delivery cancelled';
  assert.deepEqual(after.outbound_queue, [
    ...[1, 2, 3].map(id => ({ id, status: 'failed', locked_at: null, last_error: cancelled })),
    ...before.outbound_queue.slice(3)
  ]);
  assert.deepEqual(after.sent_messages, [
    ...[1, 2].map(id => ({ id, status: 'failed', error: cancelled })), ...before.sent_messages.slice(2)
  ]);
  assert.deepEqual(after.mailboxes, [{ ...before.mailboxes[0], deleted_by_id: '' }, before.mailboxes[1]]);

  // Keep a supported legacy table to verify cleanup still runs with optional objects absent.
  const absent = [...grants.slice(1), 'api_keys', 'outbound_queue', 'sent_messages'];
  await pool.query(`
    DROP SCHEMA tempmail_runtime CASCADE;
    DROP TABLE ${absent.map(name => `public.${name}`).join(', ')};
    ALTER TABLE public.mailboxes DROP COLUMN deleted_by_type, DROP COLUMN deleted_by_id;
    INSERT INTO public.sessions VALUES (3);
  `);
  await restore('UPDATE public.marker SET id=3;');
  assert.deepEqual((await rows('public.marker')).map(row => row.id), [3]);
  assert.deepEqual(await rows('public.sessions'), []);
  assert.deepEqual(await rows('public.mailboxes'), [{ id: 1 }, { id: 2 }]);
}

async function verifyOutbound(pool) {
  const { reserveOutbound } = await import('../src/mail/enqueue.js');
  const migration = readFileSync(new URL('../../db/006_outbound_controls.sql', import.meta.url), 'utf8');
  await pool.query(`
    CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL);
    CREATE TABLE outbound_usage (mailbox_id text, day date, sent_count integer NOT NULL,
      PRIMARY KEY (mailbox_id, day));
    CREATE TABLE outbound_queue (sent_message_id text PRIMARY KEY, status text NOT NULL,
      next_attempt_at timestamptz NOT NULL);
    INSERT INTO settings VALUES ('outbound_enabled', 'true'), ('outbound_daily_limit', '10');
    INSERT INTO outbound_usage VALUES ('a', CURRENT_DATE, 2), ('b', CURRENT_DATE, 3),
      ('a', CURRENT_DATE - 1, 50);
  `);
  const state = async () => (await pool.query(`
    SELECT (SELECT sent_count FROM outbound_site_usage WHERE day = CURRENT_DATE) AS site,
      (SELECT jsonb_object_agg(mailbox_id, sent_count) FROM outbound_usage WHERE day = CURRENT_DATE) AS usage,
      (SELECT jsonb_object_agg(sent_message_id, status) FROM outbound_queue) AS queue
  `)).rows[0];
  await pool.query(migration);
  assert.deepEqual(await state(), { site: '5', usage: { a: 2, b: 3 }, queue: null });
  assert.deepEqual((await pool.query(`SELECT key, value FROM settings WHERE key IN
    ('outbound_site_daily_limit', 'outbound_queue_paused') ORDER BY key`)).rows, [
    { key: 'outbound_queue_paused', value: false }, { key: 'outbound_site_daily_limit', value: 0 }
  ]);

  // Replaying the upgrade after mailbox deletion must not refund usage or reset the cap.
  await pool.query(`DELETE FROM outbound_usage WHERE mailbox_id = 'b';
    UPDATE settings SET value = '6' WHERE key = 'outbound_site_daily_limit'`);
  await pool.query(migration);
  assert.deepEqual(await state(), { site: '5', usage: { a: 2 }, queue: null });

  async function submit(client, mailbox, message) {
    await client.query('BEGIN');
    try {
      const enqueue = await reserveOutbound(client, mailbox);
      await enqueue(message);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  // Pre-connect every contender so the first request cannot win during pool startup.
  const mailboxes = ['c', 'd', 'e', 'f'];
  const clients = [];
  try {
    for (let i = 0; i < mailboxes.length; i++) clients.push(await pool.connect());
    const results = await Promise.allSettled(mailboxes.map((id, i) => submit(clients[i], id, `msg-${id}`)));
    for (const result of results) {
      if (result.status === 'rejected') {
        assert.equal(result.reason.code, 'outbound_site_quota');
        assert.equal(result.reason.status, 429);
      }
    }
    const winners = mailboxes.filter((_, i) => results[i].status === 'fulfilled');
    assert.equal(winners.length, 1);
    const [winner] = winners;
    const queue = { [`msg-${winner}`]: 'queued' };
    const committed = { site: '6', usage: { a: 2, [winner]: 1 }, queue };
    assert.deepEqual(await state(), committed);

    // A duplicate queue key fails after both reservations. Neither increment may survive.
    await pool.query("UPDATE settings SET value = '0' WHERE key = 'outbound_site_daily_limit'");
    await assert.rejects(submit(clients[0], 'a', `msg-${winner}`), { code: '23505', constraint: 'outbound_queue_pkey' });
    assert.deepEqual(await state(), committed);
    await submit(clients[0], 'a', 'unlimited');
    assert.deepEqual(await state(), { site: '7', usage: { a: 3, [winner]: 1 }, queue: { ...queue, unlimited: 'queued' } });
  } finally {
    for (const client of clients) client.release(true);
  }
}

async function verifyGuestDefaults(pool) {
  const migration = readFileSync(new URL('../../db/007_guest_mailbox_policy.sql', import.meta.url), 'utf8');
  await pool.query(`
    CREATE TABLE users (id int);
    CREATE TABLE mailboxes (id int, expires_at timestamptz, can_send boolean, can_receive boolean);
    INSERT INTO settings VALUES ('anonymous_mailbox_enabled', 'true'), ('default_mailbox_can_send', 'true');
  `);
  const keys = ['anonymous_mailbox_can_send', 'anonymous_permanent_mailbox_enabled'];
  async function check(expected, { replay = false } = {}) {
    if (!replay) await pool.query('DELETE FROM settings WHERE key=ANY($1::text[])', [keys]);
    await pool.query(migration);
    const { rows } = await pool.query('SELECT value FROM settings WHERE key=ANY($1::text[]) ORDER BY key', [keys]);
    assert.deepEqual(rows.map(row => row.value), expected);
  }
  await check([false, false]); // first startup, before bootstrapping the administrator
  await pool.query('INSERT INTO users VALUES (1)');
  await check([false, false], { replay: true });
  await check([true, true]); // existing anonymous service
  await pool.query("DELETE FROM settings WHERE key='default_mailbox_can_send'");
  await check([true, true]); // legacy fallback before the default permission was stored
  await pool.query("INSERT INTO settings VALUES ('default_mailbox_can_send', 'true')");
  await pool.query("UPDATE settings SET value='false' WHERE key='default_mailbox_can_send'");
  await check([false, true]);
  await pool.query("UPDATE settings SET value='false' WHERE key='anonymous_mailbox_enabled'");
  await check([false, false]);
  await pool.query("INSERT INTO mailboxes VALUES (1, now() + interval '1 day', false, true), (2, NULL, true, false)");
  const snapshot = async () => (await pool.query('SELECT * FROM mailboxes ORDER BY id')).rows;
  const before = await snapshot();
  await check([false, true]); // keep existing mailbox renewals without opening anonymous creation
  assert.deepEqual((await pool.query("SELECT value FROM settings WHERE key='anonymous_mailbox_enabled'")).rows, [{ value: false }]);
  assert.deepEqual(await snapshot(), before);
  await pool.query("UPDATE settings SET value='false' WHERE key='anonymous_permanent_mailbox_enabled'");
  await check([false, false], { replay: true });
  assert.deepEqual(await snapshot(), before);
}

let started = false;
try {
  const operationalRestoreSql = readOperationalRestoreSql();
  run('initdb', ['-D', data, '-U', 'bootstrap', '--no-locale', '--encoding=UTF8', '--auth-host=reject', '--auth-local=trust']);
  appendFileSync(join(data, 'postgresql.conf'), `\nlisten_addresses = ''\nunix_socket_directories = '${root}'\nunix_socket_permissions = 0700\nport = 5432\n`);
  run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-w', '-t', '25', 'start']);
  started = true;
  const admin = sql => run('psql', ['-X', '-w', '-U', 'bootstrap', '-d', 'postgres', '-Atc', sql]).trim();
  assert.equal(admin('SHOW data_directory'), data);
  assert.equal(admin('SHOW listen_addresses'), '');
  admin('CREATE ROLE fixture LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE');
  admin('CREATE DATABASE fixture OWNER fixture');
  const fixturePool = database => new pg.Pool({ host: root, port: 5432, database, user: 'fixture', ssl: false,
    connectionTimeoutMillis: 5000, statement_timeout: 10000, allowExitOnIdle: true });
  const pool = fixturePool('fixture');
  try { await verify(pool); }
  finally { await pool.end(); }
  console.log('H-01 disposable PostgreSQL checks passed:', admin('SHOW server_version'));

  admin('CREATE DATABASE operational_restore_fixture OWNER fixture');
  const operationalRestore = fixturePool('operational_restore_fixture');
  try { await verifyOperationalRestore(operationalRestore, operationalRestoreSql); }
  finally { await operationalRestore.end(); }
  console.log('R-06 operational restore disposable PostgreSQL checks passed');

  admin('CREATE DATABASE outbound_fixture OWNER fixture');
  const outbound = fixturePool('outbound_fixture');
  try {
    await verifyOutbound(outbound);
    await verifyGuestDefaults(outbound);
  }
  finally { await outbound.end(); }
  console.log('Outbound and guest policy disposable PostgreSQL checks passed');
} finally {
  if (started || existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '25', 'stop']);
  rmSync(root, { recursive: true, force: true });
}
