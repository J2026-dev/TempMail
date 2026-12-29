import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireRestoreGate, fenceBusinessTransaction } from '../src/restore-guard.js';
import { RESTORE_REVOKE_SQL, restoreTransactionArgs, PG_DUMP_ARGS, unsafeSqlReason } from '../src/backup/service.js';
import { renderOutboundMime } from '../src/mail/mailer.js';
import { pool } from '../src/db.js';
import { simpleParser } from 'mailparser';

// This models durable state and locks, NOT real PostgreSQL concurrency.
test('H-01 maintenance state survives release after failed restore, blocks stale generation and permits explicit recovery', async () => {
  let pending = false, generation = 0, exclusive = false, shared = 0;
  const mock = { connect: async () => {
    let held;
    return { release() { if (held === 'x') exclusive = false; if (held === 's') shared--; held = null; }, async query(sql) {
      if (sql.includes('pg_try_advisory_lock_shared')) { if (exclusive) return { rows: [{ locked: false }] }; shared++; held = 's'; return { rows: [{ locked: true }] }; }
      if (sql.includes('pg_try_advisory_lock') && sql.includes('741291037')) { if (exclusive || shared) return { rows: [{ locked: false }] }; exclusive = true; held = 'x'; return { rows: [{ locked: true }] }; }
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
      if (sql.includes('SELECT pending')) return { rows: [{ pending, generation }] };
      if (sql.includes('SET pending=true')) { pending = true; generation++; return { rows: [{ generation }] }; }
      if (sql.includes('SET pending=false')) { pending = false; return { rowCount: 1 }; }
      return { rows: [] };
    } };
  } };
  const live = await acquireRestoreGate({ pool: mock });
  await assert.rejects(live.markPending(), { status: 503 });
  await assert.rejects(live.markComplete(), { status: 503 });
  await assert.rejects(acquireRestoreGate({ pool: mock, exclusive: true }), { status: 503 });
  await live.release();
  const restore = await acquireRestoreGate({ pool: mock, exclusive: true, expectedGeneration: '0' });
  await assert.rejects(restore.markComplete(), { status: 503 });
  const starting = restore.markPending();
  await assert.rejects(restore.markPending(), { status: 503 });
  assert.equal(await starting, '1');
  await assert.rejects(acquireRestoreGate({ pool: mock }), { status: 503 });
  await restore.release(); // simulate migration/cleanup error or process exit
  await assert.rejects(acquireRestoreGate({ pool: mock, recovery: true }), { status: 503 });
  await assert.rejects(acquireRestoreGate({ pool: mock }), { status: 503 });
  await assert.rejects(acquireRestoreGate({ pool: mock, exclusive: true }), { status: 503 });
  const retry = await acquireRestoreGate({ pool: mock, exclusive: true, recovery: true });
  await assert.rejects(retry.markComplete(), { status: 503 });
  assert.equal(pending, true);
  assert.equal(await retry.markPending(), '2');
  await retry.markComplete();
  await assert.rejects(retry.markComplete(), { status: 503 });
  await retry.release();
  await assert.rejects(acquireRestoreGate({ pool: mock, expectedGeneration: '0' }), { status: 503 });
  await (await acquireRestoreGate({ pool: mock })).release();
});

test('H-01 ambiguous handoff or a stale generation cannot complete a restore', async () => {
  for (const mode of ['generation changed', 'unlock failed', 'disconnected', 'completion rejected']) {
    const writes = [];
    let loseConnection;
    const mock = { connect: async () => ({
      on(event, listener) { if (event === 'error') loseConnection = listener; },
      release() {},
      async query(sql, args) {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('SELECT pending')) return { rows: [{ pending: true, generation: '4' }] };
        if (sql.includes('SET pending=true')) {
          writes.push('start');
          assert.deepEqual(args, ['4']);
          return { rows: mode === 'generation changed' ? [] : [{ generation: '5' }] };
        }
        if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: mode !== 'unlock failed' }] };
        if (sql.includes('SET pending=false')) {
          writes.push('finish');
          assert.deepEqual(args, ['5']);
          return { rowCount: 0 };
        }
        return { rows: [] };
      }
    }) };
    const gate = await acquireRestoreGate({ pool: mock, exclusive: true, recovery: true });
    if (mode === 'disconnected' || mode === 'completion rejected') {
      await gate.markPending();
      if (mode === 'disconnected') loseConnection();
    } else await assert.rejects(gate.markPending(), { status: 503 });
    await assert.rejects(gate.markComplete(), { status: 503 });
    await assert.rejects(gate.markComplete(), { status: 503 });
    await assert.rejects(gate.markPending(), { status: 503 });
    await gate.release();
    assert.deepEqual(writes, mode === 'completion rejected' ? ['start', 'finish'] : ['start']);
  }
});

test('H-01 restore and credential invalidation are in one psql transaction, maintenance schema excluded', () => {
  const args = restoreTransactionArgs('fixture.sql', 'revoke.sql', '1');
  assert.ok(args.includes('--single-transaction'));
  assert.ok(args.includes('ON_ERROR_STOP=1'));
  assert.ok(args.some(arg => arg.includes('generation=1')));
  assert.deepEqual(args.slice(-4), ['--file','fixture.sql','--file','revoke.sql']);
  for (const table of ['sessions','site_access_sessions','telegram_links','telegram_bind_codes','telegram_link_trash']) assert.match(RESTORE_REVOKE_SQL, new RegExp(`DELETE FROM public\\.${table}`));
  assert.match(RESTORE_REVOKE_SQL, /UPDATE public\.api_keys SET revoked_at/);
  assert.match(RESTORE_REVOKE_SQL, /UPDATE public\.outbound_queue SET status='failed'/);
  assert.ok(PG_DUMP_ARGS.includes('--exclude-schema=tempmail_runtime'));
  assert.ok(unsafeSqlReason('DROP SCHEMA tempmail_runtime CASCADE;'));
});

test('M-01/M-04 outbound MIME excludes Bcc and counts Base64 expansion against policy', async t => {
  t.mock.method(pool, 'query', async () => ({ rows: [{ value: 1 }] }));
  const sent = { from_address: 'sender@example.org', to_addresses: ['visible@example.org'], bcc_addresses: ['hidden@example.org'], subject: 'fixture', text_body: 'fixture' };
  const raw = await renderOutboundMime(sent, []);
  assert.equal((await simpleParser(raw)).bcc, undefined);
  assert.doesNotMatch(raw.toString(), /hidden@example\.org/);
  await assert.rejects(renderOutboundMime(sent, [{ filename: 'fixture.bin', data: Buffer.alloc(800 * 1024), content_type: 'application/octet-stream' }]), { code: 'message_too_large' });
});


test('H-01 SQL connection independently refuses a stale or blocked admission lease', async () => {
  const lease = { generation: '7', exclusive: false, assertActive() {} };
  let locked = true, generation = '7', pending = false;
  const client = { async query(sql) { return { rows: [sql.includes('pg_try_advisory_xact_lock') ? { locked } : { generation, pending }] }; } };
  await fenceBusinessTransaction(client, lease);
  generation = '8'; await assert.rejects(fenceBusinessTransaction(client, lease), { status: 503 });
  generation = '7'; pending = true; await assert.rejects(fenceBusinessTransaction(client, lease), { status: 503 });
  pending = false; locked = false; await assert.rejects(fenceBusinessTransaction(client, lease), { status: 503 });
});
