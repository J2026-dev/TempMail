import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/db.js';

let fixtureId = 0;
const fixture = () => import(`../src/session-maintenance.js?fixture=${++fixtureId}`);
const settle = () => new Promise(resolve => setImmediate(resolve));

test('session maintenance deletes at most 1000 expired rows from each credential table', async t => {
  const operations = [];
  t.mock.method(pool, 'query', async (sql, args) => {
    operations.push({ sql, args });
    return { rowCount: operations.length };
  });
  const maintenance = await fixture();
  assert.deepEqual(await maintenance.runExpiredSessionCleanup(), { sessions: 1, site_access_sessions: 2, telegram_bind_codes: 3 });
  assert.equal(operations.length, 3);
  for (let i = 0; i < operations.length; i++) {
    const { sql, args } = operations[i];
    const [table, key] = [['sessions','id'],['site_access_sessions','token_hash'],['telegram_bind_codes','code']][i];
    assert.deepEqual(args, [1000]);
    assert.ok(sql.includes(`SELECT ${key} FROM ${table} WHERE expires_at <= now()`));
    assert.match(sql, /ORDER BY expires_at LIMIT [$]1 FOR UPDATE SKIP LOCKED/);
    assert.ok(sql.includes(`DELETE FROM ${table} target USING expired`));
    assert.ok(sql.includes(`target.${key}=expired.${key} AND target.expires_at <= now()`));
    assert.doesNotMatch(sql, /messages|mailboxes|used_at/);
  }
  await maintenance.stopSessionMaintenance();
});

test('session cleanup is single flight and stopping waits for its active statement', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let calls = 0;
  t.mock.method(pool, 'query', async () => { calls++; await pending; return { rowCount: 1 }; });
  const maintenance = await fixture();
  const first = maintenance.runExpiredSessionCleanup();
  assert.equal(maintenance.runExpiredSessionCleanup(), first);
  let stopped = false;
  const stopping = maintenance.stopSessionMaintenance().then(() => { stopped = true; });
  await settle();
  assert.equal(stopped, false);
  assert.equal(calls, 1);
  release();
  await stopping;
  await first;
  await maintenance.runExpiredSessionCleanup();
  assert.equal(calls, 1);
});

test('maintenance schedules a delayed first pass and 15-minute repeats, catches errors, and cancels both timers', async t => {
  const scheduled = [];
  const cleared = [];
  const errors = [];
  for (const name of ['setTimeout','setInterval']) {
    t.mock.method(globalThis, name, (callback, delay) => {
      const handle = { unref() {} };
      scheduled.push({ name, callback, delay, handle });
      return handle;
    });
  }
  t.mock.method(globalThis, 'clearTimeout', handle => cleared.push(handle));
  t.mock.method(globalThis, 'clearInterval', handle => cleared.push(handle));
  t.mock.method(console, 'error', (...args) => errors.push(args));
  let calls = 0;
  t.mock.method(pool, 'query', async () => { calls++; throw new Error('synthetic database outage'); });
  const maintenance = await fixture();
  maintenance.startSessionMaintenance({ access: fn => fn() });
  maintenance.startSessionMaintenance({ access: fn => fn() });
  assert.equal(calls, 0);
  assert.deepEqual(scheduled.map(({name,delay}) => [name,delay]), [['setTimeout',5000],['setInterval',900000]]);
  scheduled[0].callback();
  await settle();
  assert.equal(calls, 1);
  assert.match(errors[0].join(' '), /过期凭据清理失败.*synthetic database outage/);
  scheduled[1].callback();
  await settle();
  assert.equal(calls, 2, 'a failed pass must release the single-flight slot');
  await maintenance.stopSessionMaintenance();
  assert.ok(cleared.includes(scheduled[1].handle));
  scheduled[1].callback();
  await settle();
  assert.equal(calls, 2);
  maintenance.startSessionMaintenance({ access: fn => fn() });
  await maintenance.stopSessionMaintenance();
  assert.ok(cleared.includes(scheduled[2].handle), 'shutdown before first pass clears the startup timer');
  assert.ok(cleared.includes(scheduled[3].handle));
});
