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
  process.env.DATABASE_URL = `postgresql://fixture@localhost/application_fixture?host=${encodeURIComponent(root)}`;
  process.env.MASTER_KEY = Buffer.alloc(32, 1).toString('base64');
  process.env.NODE_ENV = 'test';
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

// This is called only from check-restore-postgres after creating the isolated
// cluster. It takes no external fixture or credentials and never sends mail.
async function verifyApplication(root) {
  const { pool, migrate } = await import('../src/db.js');
  const { gates } = await import('../src/restore-guard.js');
  assert.equal(pool.options.connectionString, `postgresql://fixture@localhost/application_fixture?host=${encodeURIComponent(root)}`);
  try {
    const db = pool.query.bind(pool);
    const one = async (sql, args) => (await db(sql, args)).rows[0];
    assert.deepEqual(await one('SELECT current_database() AS db, inet_server_addr() AS ip'), { db: 'application_fixture', ip: null });
    await migrate();
    await migrate();
    const { encryptSecret } = await import('../src/security.js');
    const { TelegramService } = await import('../src/telegram.js');
    const { default: admin } = await import('../src/routes/admin.js');
    const { default: mailboxes } = await import('../src/routes/mailboxes.js');
    const bot = new TelegramService();
    bot.token = '123:fixture-only';
    bot.api = () => { throw new Error('Unexpected external Telegram request'); };
    bot.send = async (_id, text) => text;
    const chat = '1234';
    const { id: owner } = await one("INSERT INTO users(email,password_hash,role) VALUES('owner@example.test','fixture','admin') RETURNING id");
    const { id: member } = await one("INSERT INTO users(email,password_hash) VALUES('member@example.test','fixture') RETURNING id");
    const { id: domain } = await one("INSERT INTO domains(name) VALUES('example.test') RETURNING id");
    const { id: box, address } = await one(`INSERT INTO mailboxes(address,local_part,domain_id,owner_user_id,can_send,password_hash)
      VALUES('box@example.test','box',$1,$2,true,'fixture') RETURNING id,address`, [domain, owner]);
    const { id: message } = await one(`INSERT INTO messages(mailbox_id,subject,text_body) VALUES($1,'Fixture','Body') RETURNING id`, [box]);
    const call = (router, method, url, body = {}) => new Promise((resolve, reject) => {
      router.handle({ method, url, body, session: { role: 'admin', userId: owner } }, {
        status(code) { assert.equal(code, 200); return this; }, json(response) { resolve(response.data); }
      }, error => reject(error || new Error('No matching fixture route')));
    });
    const setting = (key, value) => db(`INSERT INTO settings(key,value) VALUES($1,$2::jsonb)
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=clock_timestamp()`, [key, JSON.stringify(value)]);
    await setting('telegram_enabled', true);
    await setting('telegram_token_enc', encryptSecret(bot.token));
    await setting('ai_enabled', true);
    await setting('telegram_auto_summarize_long_mail', true);
    await setting('ai_model', 'fixture-model');
    const link = () => db(`INSERT INTO telegram_links(telegram_user_id,mailbox_id,notify_enabled,created_by)
      VALUES($1,$2,false,$3)`, [chat, box, owner]);
    const snapshot = () => bot.manualAiSnapshot(chat, chat, box, message, bot.token);
    await link();
    const first = await snapshot();
    assert.equal(first.message.id, message);
    assert.ok(first.grant.link);
    assert.equal(await bot.manualAiSnapshotCurrent(first), true);
    await db('DELETE FROM telegram_links WHERE mailbox_id=$1', [box]);
    assert.equal(await snapshot(), null);
    await link();
    assert.equal(await bot.manualAiSnapshotCurrent(first), false);
    await db('UPDATE telegram_links SET notify_enabled=true WHERE mailbox_id=$1', [box]);
    const auto = await bot.currentNotificationTargets(box);
    const manual = await snapshot();
    assert.equal(await bot.autoSummaryAuthorized(box, auto), true);
    await setting('ai_model', 'changed');
    assert.equal(await bot.autoSummaryAuthorized(box, auto), false);
    assert.equal(await bot.manualAiSnapshotCurrent(manual), false);
    const before = await bot.pollingConfig();
    await setting('telegram_enabled', false);
    assert.equal(await snapshot(), null);
    await setting('telegram_enabled', true);
    assert.notEqual((await bot.pollingConfig()).revision, before.revision);
    await db('DELETE FROM telegram_links WHERE mailbox_id=$1', [box]);
    await setting('telegram_global_chat_id', chat);
    const global = await snapshot();
    assert.ok(global.grant.global);
    await setting('telegram_global_chat_id', '');
    assert.equal(await bot.manualAiSnapshotCurrent(global), false);
    console.log('Migrated /ai, auto-summary and Bot revision checks passed');

    const restore = () => bot.handleRestore(chat, chat, 'fixture', address);
    const trash = () => db('INSERT INTO telegram_link_trash(mailbox_id,address,telegram_user_id,created_by) VALUES($1,$2,$3,$4)', [box, address, chat, member]);
    await trash();
    await assert.rejects(restore(), /没有找到可恢复/);
    await db("INSERT INTO mailbox_members(mailbox_id,user_id,permission) VALUES($1,$2,'manage')", [box, member]);
    await db("UPDATE users SET status='disabled' WHERE id=$1", [member]);
    await assert.rejects(restore(), /没有找到可恢复/);
    await db("UPDATE users SET status='active' WHERE id=$1", [member]);
    // Pause at the real upsert with the grant still locked. Prove a second
    // backend is waiting on this transaction, not just scheduled later.
    for (const action of ['demote-member', 'remove-member', 'disable', 'demote-admin', 'delete']) {
      if (action !== 'demote-member') await trash();
      if (action === 'demote-admin') await db("UPDATE users SET status='active',role='admin' WHERE id=$1", [member]);
      if (action === 'delete' || action === 'remove-member' || action === 'disable') {
        await db(`INSERT INTO mailbox_members(mailbox_id,user_id,permission) VALUES($1,$2,'manage')
          ON CONFLICT(mailbox_id,user_id) DO UPDATE SET permission='manage'`, [box, member]);
      }
      const locked = Promise.withResolvers(), resume = Promise.withResolvers();
      bot.linkMailbox = async (...args) => {
        locked.resolve(args[3].processID);
        await resume.promise;
        return TelegramService.prototype.linkMailbox.call(bot, ...args);
      };
      const restoring = restore();
      const pid = await Promise.race([locked.promise, restoring.then(() => assert.fail('Expected link restoration'))]);
      const revoke = action.endsWith('-member')
        ? call(mailboxes, action === 'remove-member' ? 'DELETE' : 'PATCH', `/${box}/members/${member}`, { permission: 'read' })
        : call(admin, action === 'delete' ? 'DELETE' : 'PATCH', `/users/${member}`, action === 'disable' ? { status: 'disabled' } : { role: 'user' });
      const deadline = Date.now() + 5000;
      try {
        while (!(await one('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) LIMIT 1', [pid]))) {
          assert.ok(Date.now() < deadline, `No lock wait for ${action}`);
          await Promise.race([new Promise(r => setTimeout(r, 15)), revoke.then(() => assert.fail(`Revocation ran before restore: ${action}`))]);
        }
      } finally { resume.resolve(); }
      await Promise.all([restoring, revoke]);
      assert.equal(await one('SELECT 1 FROM telegram_links WHERE mailbox_id=$1', [box]), undefined, action);
      assert.equal(await one('SELECT 1 FROM telegram_link_trash WHERE mailbox_id=$1', [box]), undefined, action);
      await assert.rejects(restore(), /没有找到可恢复/);
    }
    console.log('Concurrent Telegram restoration and five revocation paths passed');
    await verifyInboundStorage({ db, one, migrate, box, address, domain, message, call, admin });
    await verifyDelivery({ db, one, box, address, call, admin });
    await verifyApplicationRestore({ root, db, one, box });
  } finally { await Promise.all([pool.end(), gates.end()]); }
}

async function verifyApplicationRestore({ root, db, one, box }) {
  const { gzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');
  const { config } = await import('../src/config.js');
  const { backupManifestSignature } = await import('../src/security.js');
  const { createBackup, restoreLocalBackup, canonicalJson } = await import('../src/backup/service.js');
  const previous = { databaseUrl: config.databaseUrl, backupDir: config.backupDir };
  const oldPath = process.env.PATH;
  // Pools are already pinned to this socket. Pin libpq subprocesses to the
  // same socket via the URL hostname, never localhost or inherited PG* vars.
  config.databaseUrl = `postgresql://fixture@${encodeURIComponent(root)}/application_fixture`;
  config.backupDir = join(root, 'backups');
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    assert.equal(decodeURIComponent(new URL(config.databaseUrl).hostname), root);
    const password = 'only-for-disposable-fixtures';
    const label = async () => (await one('SELECT label FROM mailboxes WHERE id=$1', [box])).label;
    await db("UPDATE mailboxes SET label='v2 fixture' WHERE id=$1", [box]);
    await db(`INSERT INTO telegram_bind_codes(code,mailbox_id,expires_at) VALUES ('fixture',$1,now()+interval '1 hour')`, [box]);
    const saved = await createBackup({ encryptionPassword: password });
    await db("UPDATE mailboxes SET label='changed' WHERE id=$1", [box]);
    const restored = await restoreLocalBackup(saved.filename, password);
    assert.equal(restored.format, 'v2');
    assert.equal(await label(), 'v2 fixture');
    assert.equal(await one('SELECT 1 FROM telegram_bind_codes'), undefined);
    assert.equal((await one("SELECT message_count FROM inbound_storage WHERE scope='site'")).message_count, '1');
    // Signed, synthetic legacy SQL exercises the V1 decoder and psql path.
    const filename = 'tempmail-20260101T000000Z.tmbackup';
    const payload = gzipSync(`-- PostgreSQL database dump
CREATE TABLE public.legacy_fixture (id integer PRIMARY KEY);
INSERT INTO public.legacy_fixture VALUES (1);
UPDATE public.mailboxes SET label='v1 fixture';
`);
    const manifest = { format: 'tempmail-backup-v1', filename, size: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex') };
    writeFileSync(join(config.backupDir, filename), payload, { flag: 'wx' });
    writeFileSync(join(config.backupDir, `${filename}.json`), JSON.stringify({ ...manifest,
      signature: backupManifestSignature(canonicalJson(manifest)) }), { flag: 'wx' });
    assert.equal((await restoreLocalBackup(filename, password)).legacy, true);
    assert.equal(await label(), 'v1 fixture');
    assert.deepEqual(await one('SELECT id FROM public.legacy_fixture'), { id: 1 });
    assert.equal((await one('SELECT pending FROM tempmail_runtime.restore_guard WHERE id=1')).pending, false);
    console.log('Signed V1 fixture and encrypted V2 migrated-schema backup/restore passed');
  } finally {
    Object.assign(config, previous);
    process.env.PATH = oldPath;
  }
}

async function verifyInboundStorage({ db, one, migrate, box, address, domain, message, call, admin }) {
  const { storeReceivedArchive } = await import('../src/mail/parser.js');
  const { deleteInbound } = await import('../src/mail/inbound-storage.js');
  const usage = (scope = 'site') => one(`SELECT message_count::int AS count, size_bytes::int AS bytes
    FROM inbound_storage WHERE scope=$1`, [scope]);
  const { id: other } = await one(`INSERT INTO mailboxes(address,local_part,domain_id,password_hash)
    VALUES('other@example.test','other',$1,'fixture') RETURNING id`, [domain]);
  const store = (id, mailboxId = box, bytes = 10) => storeReceivedArchive(Buffer.alloc(bytes), {
    messageId: id, text: 'fixture', attachments: [{ filename: 'a', content: Buffer.alloc(3) }]
  }, { id: mailboxId, address: mailboxId === box ? address : 'other@example.test' }, { mailFrom: 'sender@example.test' });
  const full = { code: 'inbound_storage_full', responseCode: 452 };
  const env = ['INBOUND_MAILBOX_MB', 'INBOUND_SITE_MB', 'INBOUND_MAILBOX_MESSAGES', 'INBOUND_SITE_MESSAGES'];
  const previous = env.map(key => process.env[key]);
  try {
    // Simulate an upgrade (or restore of an older schema) with legacy raw MIME.
    await db("UPDATE messages SET raw='legacy',folder='trash' WHERE id=$1", [message]);
    await db(`INSERT INTO attachments(message_id,filename,size_bytes,data) VALUES($1,'sample',3,$2)`, [message, Buffer.alloc(3)]);
    await db("DELETE FROM schema_migrations WHERE version='009_inbound_storage'");
    await migrate();
    await migrate();
    assert.deepEqual(await usage(), { count: 1, bytes: 9 });
    assert.deepEqual(await usage(box), await usage());
    process.env.INBOUND_MAILBOX_MESSAGES = '2';
    process.env.INBOUND_SITE_MESSAGES = '3';
    process.env.INBOUND_MAILBOX_MB = '1';
    process.env.INBOUND_SITE_MB = '2';
    await assert.rejects(store('oversize', box, 1024 * 1024 - 11), full);
    const results = await Promise.allSettled([store('a'), store('b')]);
    const winner = results.findIndex(item => item.status === 'fulfilled');
    assert.ok(winner >= 0);
    assert.equal(results[1 - winner].reason.code, full.code);
    assert.equal(await store(['a', 'b'][winner]), null, 'Duplicate accepted at capacity');
    assert.deepEqual(await usage(), { count: 2, bytes: 22 });
    const another = await store('other', other);
    assert.deepEqual(await usage(), { count: 3, bytes: 35 });
    const overview = await call(admin, 'GET', '/overview');
    assert.equal(overview.inboundLimits.count, 3);
    assert.equal(Number(overview.stats.inbound_bytes), 35);
    assert.equal(overview.stats.messages, 3);
    await assert.rejects(store('site-full', other), full);
    assert.equal((await deleteInbound([another.id], { mailboxId: box })).rowCount, 0);
    assert.deepEqual(await usage(), { count: 3, bytes: 35 });
    const result = await call(admin, 'POST', '/messages/bulk', { ids: [message, another.id], action: 'delete' });
    assert.deepEqual(result.ids, [message]);
    assert.deepEqual(await usage(box), { count: 1, bytes: 13 });
    assert.deepEqual(await usage(), { count: 2, bytes: 26 });
    process.env.INBOUND_SITE_MB = '1';
    await assert.rejects(store('byte-full', other, 1024 * 1024 - 28), full);
    await deleteInbound([another.id, another.id], { mailboxId: other });
    await deleteInbound([results[winner].value.id], { mailboxId: box });
    assert.deepEqual(await usage(), { count: 0, bytes: 0 });
    assert.equal((await one('SELECT count(*)::int AS n FROM attachments')).n, 0);
    // Different mailboxes compete for the last global slot. A losing insert
    // must not leave mail, attachment rows or a charge behind.
    process.env.INBOUND_SITE_MESSAGES = '1';
    const last = await Promise.allSettled([store('last-a'), store('last-b', other)]);
    assert.equal(last.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(last.find(item => item.status === 'rejected').reason.code, full.code);
    assert.deepEqual(await usage(), { count: 1, bytes: 13 });
    assert.equal((await one('SELECT count(*)::int AS n FROM messages')).n, 1);
    assert.equal((await one('SELECT count(*)::int AS n FROM attachments')).n, 1);
    console.log('Inbound storage backfill, concurrent limits, duplicate handling and scoped refunds passed');
  } finally {
    env.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
}

async function verifyDelivery({ db, one, box, address, call, admin }) {
  const { mock } = await import('node:test');
  const { default: dns } = await import('node:dns/promises');
  const { default: nodemailer } = await import('nodemailer');
  const { runOutboundOnce } = await import('../src/mail/queue.js');
  const { RESTORE_REVOKE_SQL } = await import('../src/backup/service.js');
  const { id: sent } = await one(`INSERT INTO sent_messages(mailbox_id,from_address,to_addresses,subject,text_body)
    VALUES($1,$2,'["fixture@example.net"]','Fixture','Body') RETURNING id`, [box, address]);
  const { id: queue } = await one('INSERT INTO outbound_queue(sent_message_id) VALUES($1) RETURNING id', [sent]);
  const state = () => one(`SELECT q.status AS job,s.status AS mail FROM outbound_queue q JOIN sent_messages s ON s.id=q.sent_message_id WHERE q.id=$1`, [queue]);
  const review = { job: 'uncertain', mail: 'uncertain' };
  await db('ALTER TABLE outbound_delivered_recipients ADD CONSTRAINT reject_checkpoint CHECK (false) NOT VALID');
  let deliveries = 0;
  let beforeAck;
  mock.method(dns, 'resolveMx', async () => [{ exchange: 'example.net', priority: 1 }]);
  mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  mock.method(nodemailer, 'createTransport', options => ({ async sendMail() {
    if (options.streamTransport) return { message: Buffer.from('fixture') };
    deliveries++;
    await beforeAck?.();
    return { accepted: ['fixture@example.net'] };
  } }));
  try {
    await runOutboundOnce();
    await runOutboundOnce();
    assert.equal(deliveries, 1);
    assert.deepEqual(await state(), review);
    const resolve = outcome => call(admin, 'POST', `/queue/${queue}/resolve`, { outcome });
    await assert.rejects(call(admin, 'POST', `/queue/${queue}/retry`), { status: 409 });
    await resolve('retry');
    assert.deepEqual(await state(), { job: 'queued', mail: 'queued' });
    await assert.rejects(resolve('sent'), { status: 409 });
    const stale = async () => {
      await db("UPDATE outbound_queue SET status='sending',locked_at=now()-interval '20 minutes' WHERE id=$1", [queue]);
      await runOutboundOnce();
      assert.equal(deliveries, 1);
      assert.deepEqual(await state(), review);
    };
    for (const outcome of ['sent', 'failed']) {
      await stale();
      await resolve(outcome);
      assert.deepEqual(await state(), { job: outcome, mail: outcome });
    }
    await stale();
    await db(RESTORE_REVOKE_SQL);
    assert.deepEqual(await state(), { job: 'failed', mail: 'failed' });
    // Simulate a delayed acknowledgement after another worker has retired
    // the claim and an administrator has already resolved it.
    await db("UPDATE outbound_queue SET status='queued',next_attempt_at=now() WHERE id=$1", [queue]);
    beforeAck = async () => {
      await db("UPDATE outbound_queue SET status='uncertain',locked_at=NULL WHERE id=$1", [queue]);
      await resolve('sent');
    };
    await runOutboundOnce();
    assert.equal(deliveries, 2);
    assert.deepEqual(await state(), { job: 'sent', mail: 'sent' });
    console.log('SMTP checkpoint failure, stale claims, admin resolution and restore cancellation passed');
  } finally { mock.restoreAll(); }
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
  assert.equal(admin('SHOW unix_socket_directories'), root);
  assert.equal(admin('SHOW listen_addresses'), '');
  admin('CREATE ROLE fixture LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE');
  admin('CREATE DATABASE fixture OWNER fixture');
  admin('CREATE DATABASE application_fixture OWNER fixture');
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
  await verifyApplication(root);
} finally {
  if (started || existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', '-t', '25', 'stop']);
  rmSync(root, { recursive: true, force: true });
}
