import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import { runOutboundOnce } from '../src/mail/queue.js';
import admin from '../src/routes/admin.js';

test('paused workers do not claim queued, retry or stale jobs, and resume without a restart', async t => {
  let paused = true;
  let claims = 0;
  const query = async sql => {
    if (sql.includes('FROM settings')) {
      assert.match(sql, /FOR SHARE/);
      return { rows: [{ value: paused }] };
    }
    if (sql.includes('FROM outbound_queue')) claims++;
    return { rows: [] };
  };
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  await runOutboundOnce();
  assert.equal(claims, 0);
  paused = false;
  await runOutboundOnce();
  assert.equal(claims, 1);
  paused = 'false';
  await runOutboundOnce();
  assert.equal(claims, 1, 'a malformed setting must not resume delivery');
});

test('only an admin can set a boolean pause; audit and pause commit or roll back together', async t => {
  let paused = false;
  let failAudit = false;
  let staged;
  const savedLimits = [];
  const query = async (sql, args) => {
    if (sql.startsWith('INSERT INTO settings') && args[0] === 'outbound_site_daily_limit') {
      savedLimits.push(JSON.parse(args[1]));
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO audit_logs') && args[2] === 'admin.settings.update') return { rows: [] };
    if (sql.startsWith('SELECT value FROM settings')) return { rows: [{ value: paused }] };
    if (sql.includes('FROM outbound_queue')) return { rows: [] };
    if (sql === 'BEGIN') staged = paused;
    else if (sql === 'ROLLBACK') staged = undefined;
    else if (sql === 'COMMIT') paused = staged;
    else if (sql.startsWith('INSERT INTO settings')) {
      assert.equal(args[0], 'outbound_queue_paused');
      staged = JSON.parse(args[1]);
    } else if (sql.startsWith('INSERT INTO audit_logs')) {
      assert.equal(args[2], 'admin.queue.pause');
      assert.deepEqual(JSON.parse(args[6]), { paused: staged });
      if (failAudit) throw new Error('fixture audit failure');
    } else assert.fail(sql);
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const app = express();
  app.use(express.json(), (req, res, next) => { req.session = { role: req.get('x-role'), userId: 'fixture' }; next(); }, admin);
  app.use((err, req, res, next) => res.sendStatus(err.status || (err.name === 'ZodError' ? 400 : 500)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/queue`;
  const change = (value, role = 'admin') => fetch(`${url}/pause`, {
    method: 'PATCH', headers: { 'x-role': role, 'content-type': 'application/json' }, body: JSON.stringify({ paused: value })
  });
  assert.equal((await change(true, 'user')).status, 403);
  assert.equal((await change('false')).status, 400);
  assert.equal((await change(true)).status, 200);
  assert.equal(paused, true);
  const response = await fetch(url, { headers: { 'x-role': 'admin' } });
  assert.equal((await response.json()).data.paused, true);
  failAudit = true;
  assert.equal((await change(false)).status, 500);
  assert.equal(paused, true);
  failAudit = false;
  assert.equal((await change(false)).status, 200);
  assert.equal(paused, false);

  const settings = body => fetch(new URL('/settings', url), {
    method: 'PATCH', headers: { 'x-role': 'admin', 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  // Saving ordinary settings must not resume a paused queue.
  assert.equal((await settings({ outbound_queue_paused: false })).status, 400);
  for (const value of [false, null, '0', -1, 1.1, 10000001]) {
    assert.equal((await settings({ outbound_site_daily_limit: value })).status, 400);
  }
  for (const value of [10000000, 0]) {
    assert.equal((await settings({ outbound_site_daily_limit: value })).status, 200);
  }
  assert.deepEqual(savedLimits, [10000000, 0]);
});

test('Telegram /send shares site quota without using a second pool connection for limits', async t => {
  const { TelegramService } = await import('../src/telegram.js');
  const bot = new TelegramService();
  const mailbox = { id: 'box', address: 'box@example.test', domain_status: 'active', can_send: true };
  t.mock.method(bot, 'selectMailbox', async () => mailbox);
  t.mock.method(bot, 'send', async (chat, message) => message);
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.includes('FROM mailboxes')) return { rows: [mailbox] };
    assert.deepEqual(args, ['outbound_enabled']);
    return { rows: [{ value: true }] };
  });
  let used = 0;
  const operations = [];
  const query = async sql => {
    if (sql.includes('FROM settings')) return { rows: [{ key: 'outbound_site_daily_limit', value: 1, site_used: String(used) }] };
    if (sql.includes('FROM mailboxes')) return { rows: [{ domain: 'example.test' }] };
    if (sql.includes('INSERT INTO outbound_usage')) return { rows: [{ sent_count: 1 }] };
    if (sql.includes('INSERT INTO outbound_site_usage')) return { rows: [{ sent_count: ++used }] };
    if (sql.includes('INSERT INTO sent_messages')) return { rows: [{ id: 'sent' }] };
    if (sql.includes('INSERT INTO outbound_queue')) operations.push('queue');
    else operations.push(sql);
    return { rows: [] };
  };
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const submit = () => bot.handleSend('chat', 'chat', 'to@example.test | fixture | test');
  assert.match(await submit(), /已进入发件队列/);
  assert.match(await submit(), /全站今日发信额度已用完/);
  assert.deepEqual(operations, ['BEGIN', 'queue', 'COMMIT', 'BEGIN', 'ROLLBACK']);
});
