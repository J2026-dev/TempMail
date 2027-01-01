import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { TelegramService } from '../src/telegram.js';
import { telegramApi } from '../src/telegram-api.js';
import adminRoutes from '../src/routes/admin.js';
import { pool } from '../src/db.js';
import { csrfGuard } from '../src/http.js';
import { encryptSecret } from '../src/security.js';

const startUpdate = (text = '/start') => ({
  update_id: 100,
  message: { text, chat: { id: 12345, type: 'private' }, from: { id: 12345 } }
});

test('a new polling instance skips an update already claimed by the same bot', async (t) => {
  const claims = new Set();
  t.mock.method(pool, 'query', async (sql, values) => {
    if (sql.startsWith('DELETE FROM telegram_processed_updates')) return {};
    assert.match(sql, /ON CONFLICT DO NOTHING/);
    const key = values.join(':');
    const rowCount = claims.has(key) ? 0 : 1;
    claims.add(key);
    return { rowCount };
  });
  let executed = 0;
  for (const token of ['123:test-only', '123:rotated-test-only', '456:second-bot']) {
    const bot = new TelegramService();
    bot.token = token;
    bot.commandsSynced = true;
    bot.pollingConfig = async () => ({ token: token, revision: 'fixture' });
    bot.api = async () => [startUpdate()];
    bot.handleUpdate = async () => { executed++; };
    await bot.poll();
    assert.equal(bot.offset, 101);
  }
  assert.equal(executed, 2);
});

test('bind and start consume private one-time codes by their actual primary key', async (t) => {
  const code = '10AB'.repeat(8);
  let available = true;
  t.mock.method(pool, 'connect', async () => ({ release() {}, query: async (sql, values) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return {};
    if (sql.includes('pg_advisory_xact_lock_shared')) return {};
    if (sql.startsWith('SELECT id FROM mailboxes')) return { rows: [{ id: 'sample' }] };
    if (sql.includes('FROM telegram_bind_codes')) {
      assert.doesNotMatch(sql, /c\.id/);
      assert.deepEqual(values, [code, 'sample']);
      return { rows: available ? [{ code, mailbox_id: 'sample', address: 'inbox@example.net' }] : [] };
    }
    if (sql.startsWith('INSERT INTO telegram_links')) return {};
    assert.match(sql, /WHERE code=\$1/);
    assert.deepEqual(values, [code]);
    available = false;
    return {};
  } }));
  const bot = new TelegramService();
  const replies = [];
  bot.send = async (id, text) => replies.push(text);
  await bot.handleUpdate(startUpdate(`/start ${code}`));
  await bot.handleUpdate(startUpdate(`/bind ${code}`));
  assert.match(replies[0], /绑定成功/);
  assert.match(replies[1], /绑定码无效/);
});

test('Telegram refuses commands in groups before reading mailbox data', async t => {
  const bot = new TelegramService();
  const replies = [];
  bot.send = async (chatId, text) => replies.push({ chatId, text });
  t.mock.method(pool, 'query', async () => { throw new Error('group command must not query mailbox data'); });
  await bot.handleUpdate({ message: { text: '/code', chat: { id: -100987, type: 'supergroup' }, from: { id: 12345 } } });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].chatId, '-100987');
  assert.match(replies[0].text, /私聊/);
});

test('Telegram executes commands even when menu sync is pending or fails', async () => {
  const bot = new TelegramService();
  bot.token = '123:test-only';
  bot.pollingConfig = async () => ({ token: bot.token, revision: 'fixture' });
  bot.botName = 'TempMailTestBot';
  bot.claimUpdate = async () => true;
  let finishMenu;
  const menu = new Promise((resolve) => { finishMenu = resolve; });
  const replies = [];
  const offsets = [];
  const sync = bot.syncCommandMenu.bind(bot);
  let menuTask;
  bot.syncCommandMenu = (token) => { menuTask = sync(token); };
  bot.api = async (method, payload) => {
    if (method === 'setMyCommands') {
      await menu;
      throw new Error('simulated menu failure');
    }
    if (method === 'getUpdates') {
      offsets.push(payload.offset);
      return payload.offset === 0 ? [startUpdate(' /start@tempMailTestBot ')] : [];
    }
    if (method === 'sendMessage') replies.push(payload);
  };
  try {
    await bot.poll();
    assert.equal(bot.commandPollingState(bot.token), 'receiving');
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /Temp Mail/);
  } finally {
    finishMenu();
    await menuTask;
  }
  assert.equal(bot.commandsSynced, false);
  await bot.poll();
  assert.deepEqual(offsets, [0, 101]);
});

for (const change of ['disabled', 'rotated', 're-enabled']) {
  test(`Telegram consumes but does not execute a stale batch when the bot is ${change}`, async () => {
    const bot = new TelegramService();
    bot.token = '123:fixture';
    bot.commandsSynced = true;
    let settings = { token: bot.token, revision: 'before' };
    const claims = [];
    const handled = [];
    bot.pollingConfig = async () => settings;
    bot.api = async () => [100, 101, 102].map(update_id => ({ ...startUpdate(), update_id }));
    bot.claimUpdate = async (token, id) => {
      assert.equal(token, '123:fixture');
      claims.push(id);
      if (id === 101) settings = change === 'disabled' ? { token: '', revision: '' }
        : { token: change === 'rotated' ? '123:new' : bot.token, revision: 'after' };
      return true;
    };
    bot.handleUpdate = async (update, revision) => { handled.push([update.update_id, revision]); };
    await bot.poll();
    assert.deepEqual(claims, [100, 101, 102]);
    assert.deepEqual(handled, [[100, 'before']]);
    assert.equal(bot.offset, 103);
    assert.equal(bot.pollingState, 'waiting');
  });
}

test('Telegram resets the update offset when the Bot Token changes', async () => {
  const bot = new TelegramService();
  bot.token = '123:old';
  bot.pollingConfig = async () => ({ token: '456:new', revision: 'fixture' });
  bot.offset = 500;
  bot.botName = 'OldBot';
  bot.commandsSynced = true;
  bot.syncCommandMenu = async () => {};
  const calls = [];
  bot.api = async (method, payload) => { calls.push([method, payload]); return []; };

  await bot.poll();
  assert.equal(bot.botName, '');
  assert.equal(bot.commandPollingState('123:old'), 'waiting');
  assert.equal(bot.commandPollingState('456:new'), 'receiving');
  assert.equal(calls[0][0], 'getUpdates');
  assert.equal(calls[0][1].offset, 0);
});

test('Telegram ignores commands explicitly addressed to another bot', async () => {
  const bot = new TelegramService();
  bot.botName = 'TempMailTestBot';
  let replied = false;
  bot.send = async () => { replied = true; };
  await bot.handleUpdate(startUpdate('/start@OtherBot'));
  assert.equal(replied, false);
});

test('Telegram diagnoses webhook and competing poller conflicts independently', async (t) => {
  const bot = new TelegramService();
  bot.token = '123:test-only';
  bot.pollingConfig = async () => ({ token: bot.token, revision: 'fixture' });
  bot.commandsSynced = true;
  let status = 409;
  let description = "Conflict: can't use getUpdates method while webhook is active";
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    status === 200 ? { ok: true, result: [] } : { ok: false, error_code: status, description }, { status }
  ));

  await bot.poll();
  assert.equal(bot.commandPollingState(bot.token), 'webhook_active');
  description = 'Conflict: terminated by other getUpdates request';
  await bot.poll();
  assert.equal(bot.commandPollingState(bot.token), 'polling_conflict');
  status = 200;
  await bot.poll();
  assert.equal(bot.commandPollingState(bot.token), 'receiving');
  assert.deepEqual(await telegramApi(bot.token, 'getUpdates'), []);
});

test('admin Telegram test reports a webhook without removing it; explicit takeover preserves pending updates', async (t) => {
  const token = '123:test-only';
  const encrypted = encryptSecret(token);
  const realFetch = globalThis.fetch;
  const calls = [];
  let audited = false;
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.includes('SELECT value FROM settings')) {
      return { rows: [{ value: args[0] === 'telegram_token_enc' ? encrypted : true }] };
    }
    if (sql.includes('INSERT INTO settings')) return { rows: [] };
    if (sql.includes('INSERT INTO audit_logs')) { audited = true; return { rows: [] }; }
    throw new Error(`Unexpected query: ${sql}`);
  });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(new URL(url).hostname, 'api.telegram.org');
    const method = url.split('/').pop();
    calls.push([method, JSON.parse(opts.body)]);
    if (method === 'setMyCommands') return Response.json({ ok: false, description: 'Unavailable' }, { status: 500 });
    const result = method === 'getWebhookInfo' ? { url: 'https://old.example.com/private-hook' }
      : method === 'getMe' ? { username: 'TempMailTestBot' } : true;
    return Response.json({ ok: true, result });
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { userId: 'sample-admin', role: req.headers['x-test-role'] || 'admin', csrf_token: 'test-csrf' };
    next();
  });
  app.use(csrfGuard);
  app.use('/api/admin', adminRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ code: error.code }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/telegram`;
  const post = (route, headers) => realFetch(`${url}/${route}`, { method: 'POST', headers });
  const csrf = { 'x-csrf-token': 'test-csrf' };

  const diagnosis = await post('test', csrf);
  assert.equal(diagnosis.status, 200);
  const { data } = await diagnosis.json();
  assert.equal(data.polling, 'webhook_active');
  assert.equal(data.menuSynced, false);
  assert.equal(data.canTakeOver, true);
  assert.doesNotMatch(JSON.stringify(data), /private-hook|123:test-only/);
  assert.equal((await post('take-over')).status, 403);
  assert.equal((await post('take-over', { ...csrf, 'x-test-role': 'user' })).status, 403);
  assert.equal(calls.some(([method]) => method === 'deleteWebhook'), false);

  assert.equal((await post('take-over', csrf)).status, 200);
  assert.deepEqual(calls.at(-1), ['deleteWebhook', { drop_pending_updates: false }]);
  assert.equal(audited, true);
});
