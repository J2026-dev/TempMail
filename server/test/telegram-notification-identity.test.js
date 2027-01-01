import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { pool } from '../src/db.js';
import { currentRestoreLease, gates, withLiveAccess } from '../src/restore-guard.js';
import { encryptSecret } from '../src/security.js';
import { TelegramService } from '../src/telegram.js';

const item = { id: 'message-fixture', mailboxId: 'mailbox-fixture' };
const oldToken = '123:fixture-old', newToken = '456:fixture-new';
const revision = '2026-01-01 00:00:00.000001+00', changedRevision = '2026-01-01 00:00:00.000002+00';
const remoteUrl = 'https://images.example/fixture.gif';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIJcAAAAASUVORK5CYII=', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function fixture(t) {
  const bot = new TelegramService();
  bot.token = oldToken;
  // Leave jobs in the actual bounded queue until the test chooses to dispatch them.
  bot.activeImageForwards = 2;
  const state = {
    settings: { telegram_enabled: [true, revision], telegram_token_enc: [encryptSecret(oldToken), revision] },
    links: [['chat-1', 'link-old', revision]],
    mail: { id: item.id, subject: 'Fixture', text_body: 'Fixture text', html_body: `<img src="${remoteUrl}">` },
    attachmentReads: 0
  };
  const dbQuery = async (sql, args) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
    if (sql.includes('pg_try_advisory_')) return { rows: [{ locked: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] };
    if (sql.includes('tempmail_runtime.restore_guard')) return { rows: [{ pending: false, generation: '1', ...state.guard }] };
    if (state.manualQuery) {
      const result = state.manualQuery(sql, args);
      if (result) return result;
    }
    if (sql.includes('FROM telegram_links')) {
      assert.deepEqual(args, [item.mailboxId]);
      assert.match(sql, /FROM settings/);
      for (const key of ['ai_enabled', 'ai_model', 'ai_base_url', 'ai_api_key_enc', 'ai_system_prompt', 'telegram_auto_summarize_long_mail']) {
        assert.ok(sql.includes("'" + key + "'"), 'Missing notification setting ' + key);
      }
      assert.match(sql, /FROM mailboxes m JOIN domains/);
      assert.match(sql, /l\.id, l\.updated_at::text/);
      return { rows: [structuredClone({ links: state.links, settings: state.settings })] };
    }
    if (sql.includes('FROM messages msg')) {
      await state.beforeMessage?.();
      return { rows: [state.mail] };
    }
    if (sql.includes('FROM attachments')) {
      state.attachmentReads++;
      return { rows: [{ filename: 'fixture.png', content_type: 'image/png', data: png }] };
    }
    if (sql.includes('FROM settings') && state.aiSettings) return { rows: state.aiSettings };
    assert.fail('Unexpected DB query');
  };
  t.mock.method(pool, 'query', dbQuery);
  t.mock.method(pool, 'connect', async () => ({ query: dbQuery, release() {} }));
  t.mock.method(gates, 'connect', async () => ({ query: dbQuery, release() {} }));
  t.mock.method(dns, 'lookup', async () => assert.fail('Unexpected DNS lookup'));
  t.mock.method(https, 'request', () => assert.fail('Unexpected HTTPS request'));
  t.mock.method(https, 'get', () => assert.fail('Unexpected HTTPS GET'));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    const target = new URL(url);
    assert.equal(target.hostname, 'api.telegram.org');
    const [botPath, method] = target.pathname.slice(1).split('/');
    calls.push({ token: botPath.slice(3), method, payload: body instanceof FormData ? body : JSON.parse(body) });
    return Response.json({ ok: true, result: { message_id: calls.length } });
  });
  return { bot, state, calls };
}

function heldResponse(t, method, hostname, body) {
  const pending = Promise.withResolvers();
  t.mock.method(dns, 'lookup', async name => {
    assert.equal(name, hostname);
    return [{ address: '93.184.216.34', family: 4 }];
  });
  t.mock.method(https, method, (...args) => {
    const callback = args.at(-1);
    const reply = () => callback(Object.assign(Readable.from([body]), { statusCode: 200, headers: {} }));
    const req = new EventEmitter();
    if (method === 'request') {
      req.setTimeout = () => {};
      req.write = () => {};
      req.end = () => pending.resolve(reply);
    } else pending.resolve(reply);
    return req;
  });
  return pending.promise;
}

function rebind(state) {
  state.links[0] = ['chat-1', 'link-new', revision];
}

function rotateBot(state, { bot, token = newToken } = {}) {
  state.settings.telegram_token_enc = [encryptSecret(token), changedRevision];
  if (bot) bot.token = token;
}

function enableAi(state) {
  state.aiSettings = Object.entries({ ai_enabled: true, ai_base_url: 'https://ai.example/v1',
    ai_model: 'fixture-model', ai_api_key_enc: encryptSecret('fixture-key'), ai_system_prompt: 'fixture prompt' }).map(([key, value]) => ({ key, value }));
  for (const { key, value } of state.aiSettings) state.settings[key] = [value, revision];
}

test('Telegram drops a replaced binding during AI summary wait without dropping other original chats', { timeout: 2000 }, async t => {
  const { bot, state, calls } = fixture(t);
  state.links.push(['chat-2', 'link-2', revision]);
  state.settings.telegram_global_chat_id = ['chat-2', revision];
  state.settings.telegram_auto_summarize_long_mail = [true, revision];
  enableAi(state);
  state.mail.text_body = 'Synthetic mail text. '.repeat(300);
  const pending = heldResponse(t, 'request', 'ai.example', Buffer.from(JSON.stringify({
    choices: [{ message: { content: 'Fixture summary' } }]
  })));
  const notification = bot.notifyNewMessage(item);
  const reply = await Promise.race([pending, notification.then(() => assert.fail('Notification finished before the AI wait'))]);
  rebind(state);
  reply();
  await notification;
  assert.deepEqual(calls.map(({ payload }) => payload.chat_id), ['chat-2']);
  assert.match(calls[0].payload.text, /Fixture summary/);
  assert.deepEqual(bot.waitingImageForwards[0].targets.map(({ chatId }) => chatId), ['chat-2']);
});

test('Telegram falls back to a preview when auto-summary settings rotate during AI', { timeout: 2000 }, async t => {
  const { bot, state, calls } = fixture(t);
  state.settings.telegram_auto_summarize_long_mail = [true, revision];
  enableAi(state);
  state.mail.text_body = 'Synthetic mail text. '.repeat(300);
  const pending = heldResponse(t, 'request', 'ai.example', Buffer.from(JSON.stringify({
    choices: [{ message: { content: 'Fixture summary' } }]
  })));
  const notification = bot.notifyNewMessage(item);
  const reply = await Promise.race([pending, notification.then(() => assert.fail('Notification finished before the AI wait'))]);
  state.settings.ai_enabled = [false, changedRevision];
  reply();
  await notification;
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].payload.text, /AI 摘要/);
  assert.match(calls[0].payload.text, /邮件较长，此处仅显示开头/);
});

for (const field of ['ai_enabled', 'ai_base_url', 'ai_model', 'ai_api_key_enc', 'ai_system_prompt', 'telegram_auto_summarize_long_mail']) {
  test('Telegram auto-summary falls back when ' + field + ' rotates during AI', { timeout: 2000 }, async t => {
    const { bot, state, calls } = fixture(t);
    state.settings.telegram_auto_summarize_long_mail = [true, revision];
    enableAi(state);
    state.mail.text_body = 'Synthetic mail text. '.repeat(300);
    const pending = heldResponse(t, 'request', 'ai.example', Buffer.from(JSON.stringify({
      choices: [{ message: { content: 'Fixture summary' } }]
    })));
    const notification = bot.notifyNewMessage(item);
    const reply = await Promise.race([pending, notification.then(() => assert.fail('Notification finished before the AI wait'))]);
    const nextValue = field === 'ai_enabled' || field === 'telegram_auto_summarize_long_mail'
      ? false
      : field === 'ai_api_key_enc' ? encryptSecret('rotated-key')
        : field === 'ai_base_url' ? 'https://rotated.example/v2'
          : field === 'ai_model' ? 'rotated-model' : 'rotated prompt';
    state.settings[field] = [nextValue, changedRevision];
    reply();
    await notification;
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0].payload.text, /AI 摘要/);
    assert.match(calls[0].payload.text, /邮件较长，此处仅显示开头/);
  });
}

for (const refreshed of [false, true]) {
  test(`Telegram rejects old mail text after Bot rotation with ${refreshed ? 'refreshed' : 'stale'} polling state`, async t => {
    const { bot, state, calls } = fixture(t);
    state.beforeMessage = () => rotateBot(state, { bot: refreshed ? bot : undefined });
    await bot.notifyNewMessage(item);
    assert.equal(calls.length, 0);
    assert.equal(bot.waitingImageForwards.length, 0);
  });
}

for (const [name, change] of [
  ['same-chat rebind', state => rebind(state)],
  ['Bot switch', (state, bot) => rotateBot(state, { bot })],
  ['Bot switch away and back', (state, bot) => { rotateBot(state, { bot }); rotateBot(state, { bot, token: oldToken }); }],
  ['new global grant for the old linked chat', state => { state.links = []; state.settings.telegram_global_chat_id = ['chat-1', changedRevision]; }]
]) {
  test(`Telegram discards a waiting image job after ${name}`, { timeout: 2000 }, async t => {
    const { bot, state, calls } = fixture(t);
    await bot.notifyNewMessage(item);
    assert.equal(bot.waitingImageForwards.length, 1);
    change(state, bot);
    const finished = Promise.withResolvers();
    const forward = bot.forwardMailImages.bind(bot);
    t.mock.method(bot, 'forwardMailImages', async job => {
      try { await forward(job); finished.resolve(); }
      catch (error) { finished.reject(error); }
    });
    bot.activeImageForwards = 0;
    bot.drainMailImages();
    await finished.promise;
    assert.deepEqual(calls.map(({ method }) => method), ['sendMessage']);
    assert.equal(state.attachmentReads, 0);
    assert.equal(bot.waitingImageForwards.length, 0);
  });
}

test('Telegram keeps global grants separate from links and invalidates global chat reconfiguration', async t => {
  const { bot, state, calls } = fixture(t);
  state.settings.telegram_global_chat_id = ['chat-1', revision];
  state.links = [];
  await bot.notifyNewMessage(item);
  const [job] = bot.waitingImageForwards;
  state.settings.telegram_global_chat_id = ['chat-other', changedRevision];
  state.settings.telegram_global_chat_id = ['chat-1', changedRevision];
  rebind(state);
  await bot.forwardMailImages(job);
  assert.equal(calls.length, 1);
  assert.equal(state.attachmentReads, 0);
});

test('Telegram uploads unchanged image work using the verified Bot and original reply ID', async t => {
  const { bot, state, calls } = fixture(t);
  state.settings.telegram_global_chat_id = ['chat-1', revision];
  await bot.notifyNewMessage(item);
  const [job] = bot.waitingImageForwards;
  assert.deepEqual(job.urls, []);
  assert.doesNotMatch(JSON.stringify(job), /fixture-old|Fixture text/);
  assert.ok(!JSON.stringify(job).includes(state.settings.telegram_token_enc[0]));
  const api = bot.api.bind(bot);
  t.mock.method(bot, 'api', async (...args) => {
    bot.token = newToken;
    return api(...args);
  });
  await bot.forwardMailImages(job);
  assert.deepEqual(calls.map(({ method, token }) => [method, token]), [['sendMessage', oldToken], ['sendDocument', oldToken]]);
  assert.equal(calls[1].payload.get('chat_id'), 'chat-1');
  assert.equal(JSON.parse(calls[1].payload.get('reply_parameters')).message_id, 1);
});

for (const revoke of ['link', 'remote opt-in']) {
  test(`Telegram rechecks ${revoke} after image collection`, { timeout: 2000 }, async t => {
    const { bot, state, calls } = fixture(t);
    state.settings.telegram_forward_remote_images = [true, revision];
    await bot.notifyNewMessage(item);
    const [job] = bot.waitingImageForwards;
    assert.deepEqual(job.urls, [remoteUrl]);
    const pending = heldResponse(t, 'get', 'images.example', gif);
    const forwarding = bot.forwardMailImages(job);
    const reply = await Promise.race([pending, forwarding.then(() => assert.fail('Dispatch finished before the image wait'))]);
    if (revoke === 'link') rebind(state);
    else state.settings.telegram_forward_remote_images = [false, changedRevision];
    reply();
    await forwarding;
    assert.deepEqual(calls.map(({ method }) => method), revoke === 'link' ? ['sendMessage'] : ['sendMessage', 'sendDocument']);
    if (revoke !== 'link') assert.equal(calls[1].payload.get('document').name, 'fixture.png');
  });
}

test('Telegram rechecks the existing link revision between outbound notification chunks', async t => {
  const { bot, state, calls } = fixture(t);
  const api = bot.api.bind(bot);
  t.mock.method(bot, 'api', async (...args) => {
    const result = await api(...args);
    // An in-place /bind updates the existing link rather than creating a new UUID.
    state.links[0][2] = changedRevision;
    return result;
  });
  await bot.notifyOutbound({ mailboxId: item.mailboxId, to: Array(20).fill('a'.repeat(218) + '@example.com'), subject: 'Fixture' }, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.chat_id, 'chat-1');
  assert.equal(calls[0].token, oldToken);
});

function manualFixture(t) {
  const result = fixture(t);
  const { state } = result;
  enableAi(state);
  state.manualQuery = (sql, args) => {
    const link = state.links.find(([id]) => id === 'chat-1');
    const mailbox = { id: item.mailboxId, address: 'fixture@example.test', notify_enabled: false,
      link_id: link?.[1], link_revision: link?.[2] };
    if (sql.includes('FROM telegram_links l JOIN mailboxes')) return { rows: link ? [mailbox] : [] };
    if (sql.includes('FROM messages WHERE mailbox_id')) return { rows: [state.mail] };
    if (sql.includes('FROM messages msg') && sql.includes('FROM settings')) {
      const [messageId, mailboxId, chatId, userId] = args;
      assert.deepEqual([messageId, mailboxId, chatId, userId], [item.id, item.mailboxId, 'chat-1', 'chat-1']);
      const global = state.settings.telegram_global_chat_id || [];
      const globalGrant = global[0] === chatId ? global : null;
      const authorized = Boolean(link || globalGrant);
      return { rows: authorized ? [structuredClone({ ...state.mail, mailbox_id: item.mailboxId,
        address: mailbox.address, link_grant: link ? [link[1], link[2]] : null, global_grant: globalGrant,
        settings: state.settings })] : [] };
    }
  };
  return result;
}

function holdSummary(t, content = 'Fixture summary & details') {
  return heldResponse(t, 'request', 'ai.example', Buffer.from(JSON.stringify({
    choices: [{ message: { content } }]
  })));
}

for (const [name, change] of [
  ['unchanged authorization and notifications off', null],
  ['unbind', state => { state.links = []; }],
  ['same-chat rebind', rebind],
  ['in-place rebind', state => { state.links[0][2] = changedRevision; }],
  ['grant type switch', state => { state.links = []; state.settings.telegram_global_chat_id = ['chat-1', changedRevision]; }],
  ['Bot rotation with stale poller', state => rotateBot(state)],
  ['Bot rotation with refreshed poller', (state, bot) => rotateBot(state, { bot })],
  ['Bot switch away and back', state => rotateBot(state, { token: oldToken })],
  ['AI disable', state => { state.settings.ai_enabled = [false, changedRevision]; }],
  ['AI disable and re-enable', state => { state.settings.ai_enabled = [true, changedRevision]; }]
]) {
  test('Telegram manual summary waits for AI and respects ' + name, { timeout: 3000 }, async t => {
    const { bot, state, calls } = manualFixture(t);
    const pending = holdSummary(t);
    const task = bot.handleAi('chat-1', 'chat-1', '#1 1');
    const reply = await Promise.race([pending, task.then(() => assert.fail('Expected an AI request'))]);
    change?.(state, bot);
    reply();
    await task;
    if (change) return assert.equal(calls.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].token, oldToken);
    assert.equal(calls[0].payload.chat_id, 'chat-1');
    assert.match(calls[0].payload.text, /AI 摘要仅供参考/);
    assert.match(calls[0].payload.text, /Fixture summary &amp; details/);
  });
}

test('Telegram manual summary stops between chunks when the link is revoked', { timeout: 3000 }, async t => {
  const { bot, state, calls } = manualFixture(t);
  const api = bot.api.bind(bot);
  t.mock.method(bot, 'api', async (...args) => {
    const result = await api(...args);
    state.links = [];
    return result;
  });
  const pending = holdSummary(t, '&'.repeat(3000));
  const task = bot.handleAi('chat-1', 'chat-1', '1');
  const reply = await Promise.race([pending, task.then(() => assert.fail('Expected an AI request'))]);
  reply();
  await task;
  assert.equal(calls.length, 1);
  assert.match(calls[0].payload.text, /AI 邮件总结/);
});

const aiUpdate = { message: { text: '/ai', chat: { id: 'chat-1', type: 'private' }, from: { id: 'chat-1' } } };

test('Telegram manual summary has a separate live lease after the poll ends', { timeout: 3000 }, async t => {
  const { bot, calls } = manualFixture(t);
  const pending = holdSummary(t);
  const done = Promise.withResolvers();
  const api = bot.api.bind(bot);
  let pollingLease;
  t.mock.method(bot, 'api', async (...args) => {
    const response = await api(...args);
    if (args[1].text.includes('AI 邮件总结')) done.resolve(currentRestoreLease());
    return response;
  });
  await withLiveAccess(async () => {
    pollingLease = currentRestoreLease();
    await bot.handleUpdate(aiUpdate);
  });
  assert.throws(() => pollingLease.assertActive(), { code: 'restore_maintenance' });
  const reply = await pending;
  reply();
  const lease = await done.promise;
  assert.notEqual(lease, pollingLease);
  assert.equal(lease.generation, '1');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bot.activeManualSummaries, 0);
  assert.throws(() => lease.assertActive(), { code: 'restore_maintenance' });
  assert.equal(calls.length, 2);
});

test('Telegram manual summary rejects stale work and releases its slot', async t => {
  const { bot, state, calls } = manualFixture(t);
  await withLiveAccess(async () => {
    await bot.handleUpdate(aiUpdate);
    state.guard = { generation: '2' };
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bot.activeManualSummaries, 0);
  assert.equal(calls.length, 0);
  bot.activeManualSummaries = 4;
  await bot.handleUpdate(aiUpdate);
  assert.equal(bot.activeManualSummaries, 4);
  assert.match(calls.at(-1).payload.text, /繁忙/);
});
