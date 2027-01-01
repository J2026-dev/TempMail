import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pool } from '../src/db.js';
import { originGuard, boundRequestBody } from '../src/http.js';
import { requireSameCredentialOrigin } from '../src/credential-origin.js';
import { isBlockedIp } from '../src/net-utils.js';
import { revokeRestoredCredentials, validateBackupPassword, unsafeSqlReason } from '../src/backup/service.js';
import { unsafeSqliteSqlReason } from '../src/migration/cloudflare.js';
import { mailboxSendBlockReason, resolveAuthorizedSender } from '../src/mailbox-permissions.js';
import { runOutboundOnce } from '../src/mail/queue.js';
import { checkReplyTarget, checkDraftQuota } from '../src/routes/messages.js';
import { TelegramService } from '../src/telegram.js';
import { storeReceivedArchive } from '../src/mail/parser.js';

for (const service of ['ai', 'webdav']) {
  test(service + ' only reuses credentials on the saved origin', () => {
    const check = (target, provided) => requireSameCredentialOrigin('https://service.example/api', target, true, provided, service);
    assert.doesNotThrow(() => check('https://SERVICE.example:443/other'));
    for (const target of ['http://service.example', 'https://other.example', 'https://service.example:8443']) {
      assert.throws(() => check(target, '  '), { status: 400 });
      assert.doesNotThrow(() => check(target, 'replacement'));
    }
  });
}

test('application restore clears session and Telegram state and revokes active keys', async () => {
  const queries = [];
  await revokeRestoredCredentials({ query: async sql => queries.push(sql) });
  for (const table of ['sessions', 'site_access_sessions', 'telegram_links', 'telegram_link_trash', 'telegram_bind_codes']) {
    assert.ok(queries.includes('DELETE FROM ' + table));
  }
  assert.ok(queries.includes('UPDATE api_keys SET revoked_at=now() WHERE revoked_at IS NULL'));
  assert.ok(queries.some(sql => sql.includes('deleted_by_id')));
});

test('new backup passwords, legacy transaction controls and SQL import bounds', () => {
  for (const password of ['short', 'a'.repeat(20)]) assert.throws(() => validateBackupPassword(password), { code: 'weak_backup_password' });
  assert.doesNotThrow(() => validateBackupPassword('test-only example'));
  for (const statement of ['END;', 'ABORT;', 'END TRANSACTION;', 'SET LOCAL ROLE example;']) assert.ok(unsafeSqlReason(statement));
  assert.ok(unsafeSqliteSqlReason("VACUUM main INTO 'example';"));
  assert.equal(unsafeSqlReason("SELECT 'END TRANSACTION';"), null);
});

test('sender selection uses mailbox identity rather than queued message id and requires an active domain', async () => {
  const mailbox = { id: 'sent', mailbox_id: 'box', mailbox_address: 'inbox@example.test' };
  assert.equal(await resolveAuthorizedSender(mailbox, 'INBOX@example.test'), mailbox.mailbox_address);
  for (const domain_status of [null, undefined, 'disabled', 'pending']) assert.equal(mailboxSendBlockReason({ domain_status }).code, 'domain_unavailable');
  assert.equal(mailboxSendBlockReason({ domain_status: 'active' }), null);
  const address = 'alias@example.test';
  const sender = await resolveAuthorizedSender(mailbox, address, async (sql, args) => {
    assert.deepEqual(args, [address, 'box']);
    assert.match(sql, /a.enabled=true AND d.status='active'/);
    return { rows: [{ address }] };
  });
  assert.equal(sender, address);
  await assert.rejects(resolveAuthorizedSender(mailbox, address, async () => ({ rows: [] })), { code: 'invalid_sender' });
});

test('a queue job with a revoked sender is stopped before reading attachments or dispatch', async t => {
  let claims = 0;
  const calls = [];
  const query = async (sql, args) => {
    calls.push({ sql, args });
    if (sql.includes('RETURNING locked_at::text')) return { rows: [{ stamp: 'fixture-claim' }] };
    if (sql.startsWith('SELECT 1 FROM outbound_queue')) return { rows: [{}] };
    if (sql.includes('outbound_queue_paused')) return { rows: [{ value: false }] };
    if (sql.includes('SELECT q.*')) return { rows: claims++ ? [] : [{ id: 'job', sent_message_id: 'msg', attempts: 0, max_attempts: 3 }] };
    if (sql.includes('SELECT sm.*')) return { rows: [{ id: 'msg', mailbox_id: 'box', mailbox_address: 'box@example.test',
      from_address: 'alias@example.test', domain_status: 'active', can_send: true }] };
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  await runOutboundOnce();
  assert.ok(calls.some(({ sql }) => sql.includes('FROM aliases')));
  assert.ok(!calls.some(({ sql }) => sql.includes('FROM attachments')));
  assert.ok(calls.some(({ args }) => args?.[1] === 'retry' && args[2].includes('发件地址')));
});

test('draft quotas include attachments and reply references are validated in the same mailbox', async () => {
  const usage = (drafts, bytes) => ({ query: async () => ({ rows: [{ drafts, bytes }] }) });
  await checkDraftQuota(usage(200, 128 * 1024 ** 2), 'box');
  await assert.rejects(checkDraftQuota(usage(201, 1), 'box'), { code: 'draft_quota' });
  await assert.rejects(checkDraftQuota(usage(1, 128 * 1024 ** 2 + 1), 'box'), { code: 'draft_quota' });
  const id = '11111111-1111-4111-8111-111111111111';
  const db = { query: async (sql, params) => {
    assert.match(sql, /mailbox_id=.*FOR SHARE/);
    assert.deepEqual(params, [id, 'box']);
    return { rows: [] };
  } };
  await assert.rejects(checkReplyTarget(db, 'box', id), { code: 'not_found' });
  await assert.rejects(checkReplyTarget(db, 'box', 'not-a-uuid'), { name: 'ZodError' });
});

test('Telegram reads require active domains, and deletion requires the original Bot creator', async t => {
  const bot = new TelegramService();
  t.mock.method(pool, 'query', async sql => {
    assert.match(sql, /d.status='active'/);
    if (sql.includes('telegram_links')) assert.match(sql, /verified_binding/);
    return { rows: [] };
  });
  assert.deepEqual(await bot.linkedMailboxes('123'), []);
  assert.ok((await bot.findAiReplyMail('123', '123', '12345678')).error);
  assert.equal(bot.replyMailReference('邮件编号：aabbccdd\n邮件编号：12345678'), '12345678');
  bot.send = async (_, text) => text;
  for (const created_by_id of ['', '456']) {
    bot.selectMailbox = async () => ({ created_by_type: 'telegram', created_by_id });
    assert.match(await bot.handleDelete('123', '123', ''), /创建者/);
  }
});

test('archive keeps raw MIME while bounding extracted attachments and normalizing link entities', async t => {
  let stored = 0;
  const raw = Buffer.from('fixture');
  const query = async (sql, args) => {
    if (sql.includes('inbound_storage')) return { rows: [] };
    if (sql.includes('INSERT INTO messages')) { assert.equal(args[12], raw); return { rows: [{ id: 'msg' }] }; }
    if (sql.includes('INSERT INTO attachments')) stored += args.length / 6;
    return {};
  };
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const store = attachments => storeReceivedArchive(raw, { text: 'https://example.test/login?a=1&amp;b=2', attachments },
    { id: 'box', address: 'inbox@example.test' }, { mailFrom: 'sender@example.test' });
  const item = await store(Array(301).fill({ content: Buffer.alloc(1) }));
  assert.equal(item.magicLink, 'https://example.test/login?a=1&b=2');
  assert.equal(stored, 300);
  stored = 0;
  await store(Array(3).fill({ content: Buffer.alloc(16 * 1024 ** 2) }));
  assert.equal(stored, 1);
});

test('cross-site writes, reserved IPv6 and slow request bodies are rejected', async () => {
  const guard = method => originGuard({ method, get: key => key === 'sec-fetch-site' ? 'cross-site' : null }, {}, err => err);
  assert.equal(guard('POST').code, 'origin_denied');
  assert.equal(guard('GET'), undefined);
  assert.equal(isBlockedIp('fec0::1'), true);
  let destroyed = 0;
  for (const completed of [true, false]) {
    const req = Object.assign(new EventEmitter(), { destroy: () => destroyed++ });
    boundRequestBody(req, new EventEmitter(), 10);
    if (completed) req.emit('end');
  }
  await delay(30);
  assert.equal(destroyed, 1);
});
