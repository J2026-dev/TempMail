import dns from 'node:dns/promises';
import { resolvePublicUrl } from '../src/backup/service.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import nodemailer from 'nodemailer';
import { pool } from '../src/db.js';
import { deliverReceivedMail, resolveMailbox, resolveMailboxes } from '../src/mail/parser.js';
import { createSmtpServer } from '../src/mail/smtp.js';
import { TelegramService } from '../src/telegram.js';
import admin from '../src/routes/admin.js';
import keys from '../src/routes/keys.js';
import mailboxes from '../src/routes/mailboxes.js';
import telegram from '../src/routes/telegram.js';
import { createSession } from '../src/routes/auth.js';

const box = '52d4f285-e4d8-41e7-a444-c6672e3eafdc';
const user = '97a5382f-ec23-4cdb-aa30-21f62f811924';
const visible = 'visible@example.test', hidden = 'hidden@example.test';

test('M-01 only MIME To/Cc is visible; each recipient retains only its own delivery metadata', async t => {
  const inserts = [];
  t.mock.method(pool, 'query', async (sql, args) => ({ rows: sql.includes('lower(m.address)') ? [{ id: args[0], address: args[0] }] : [] }));
  t.mock.method(pool, 'connect', async () => ({ release() {}, async query(sql, args) {
    if (sql.startsWith('INSERT INTO messages')) { inserts.push(args); return { rows: [{ id: args[0] }] }; }
    return { rows: [] };
  } }));
  const raw = Buffer.from(`From: sender@example.org\r\nTo: ${visible}\r\nCc: copy@example.org\r\n\r\nFixture`);
  await deliverReceivedMail(raw, [visible, hidden], { rcptTo: [{ address: visible }, { address: hidden }] });
  assert.equal(inserts.length, 2);
  for (const [i, args] of inserts.entries()) {
    assert.deepEqual(JSON.parse(args[6]).map(x => x.address), [visible]);
    assert.deepEqual(JSON.parse(args[7]).map(x => x.address), ['copy@example.org']);
    assert.equal(JSON.parse(args[13]).deliveredTo, [visible, hidden][i]);
    assert.deepEqual(args[12], raw);
  }
});

test('M-02 both resolver SQL paths require active alias domain independently of primary domain', async t => {
  let aliasActive = false, primaryActive = true;
  const alias = 'alias@cross.example';
  t.mock.method(pool, 'query', async (sql, args) => {
    if (!sql.includes('JOIN aliases') && !sql.includes('FROM aliases')) return { rows: [] };
    // Simulated database predicate evaluation; not real PostgreSQL.
    const checksAlias = /JOIN domains ad ON.*ad\.status\s*=\s*'active'/s.test(sql);
    assert.match(sql, /d\.status\s*=\s*'active'/);
    if (!primaryActive || (checksAlias && !aliasActive)) return { rows: [] };
    return { rows: [{ id: box, address: visible, requested_address: alias, priority: 2 }] };
  });
  assert.equal(await resolveMailbox(alias), null);
  assert.equal((await resolveMailboxes([alias])).has(alias), false);
  aliasActive = true;
  assert.equal((await resolveMailbox(alias)).mailbox.id, box);
  assert.equal((await resolveMailboxes([alias])).get(alias).mailbox.id, box);
  primaryActive = false;
  assert.equal(await resolveMailbox(alias), null);
  assert.equal((await resolveMailboxes([alias])).has(alias), false);
});

test('M-04 loopback SMTP rejects 2 MiB MIME at configured 1 MiB and accepts small mail', async t => {
  let inserts = 0;
  const query = async (sql, args) => {
    if (sql.includes('FROM settings')) return { rows: [{ value: 1 }] };
    if (sql.includes('lower(m.address)')) return { rows: [{ id: box, address: visible }] };
    if (sql.startsWith('INSERT INTO messages')) { inserts++; return { rows: [{ id: args[0] }] }; }
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const smtp = createSmtpServer({ access: fn => fn() });
  smtp.options.disableReverseLookup = true;
  await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => smtp.close(resolve)));
  const transport = nodemailer.createTransport({ host: '127.0.0.1', port: smtp.server.address().port, ignoreTLS: true });
  const send = text => transport.sendMail({ from: 'sender@example.org', to: visible, subject: 'fixture', text });
  await send('small');
  await assert.rejects(send('x'.repeat(2 * 1024 * 1024)), error => error.responseCode === 552);
  assert.equal(inserts, 1);
});

test('M-03 password reset clears exact mailbox grants and account password reset clears user credentials', async t => {
  const calls = [];
  let failTrash = false;
  const query = async (sql, args = []) => {
    calls.push({ sql, args });
    if (sql.includes('LEFT JOIN mailbox_members')) return { rows: [{ id: box, domain_status: 'active', owner_user_id: user }] };
    if (sql.includes('SELECT id FROM mailboxes WHERE id=$1 FOR UPDATE')) return { rows: [{ id: box }] };
    if (sql.includes('FROM sessions s LEFT JOIN users')) return { rows: [{ id: user, user_id: user, role: 'admin' }] };
    if (sql.startsWith('UPDATE mailboxes SET')) return { rows: [{ id: box, address: visible }] };
    if (sql.startsWith('UPDATE users SET')) return { rows: [{ id: user }] };
    if (failTrash && sql.includes('DELETE FROM telegram_link_trash')) throw new Error('synthetic failure');
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query); t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const app = express(); app.use(express.json(), (req, res, next) => { req.session = { id: user, userId: user, role: 'admin' }; next(); });
  app.use('/admin', admin); app.use('/mailboxes', mailboxes); app.use('/telegram', telegram);
  app.use((err, req, res, next) => res.status(err.status || 500).end());
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const call = (path, method='PATCH') => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(method === 'PATCH' ? { password: 'synthetic-new-password' } : {}) });
  for (const [path, method] of [[`/mailboxes/${box}`, 'PATCH'], [`/admin/mailboxes/${box}`, 'PATCH'], [`/telegram/${box}/revoke-clients`, 'POST']]) {
    calls.length = 0;
    assert.equal((await call(path, method)).status, 200);
    for (const table of ['sessions', 'telegram_bind_codes', 'telegram_links', 'telegram_link_trash']) assert.ok(calls.some(c => c.sql.includes(`DELETE FROM ${table} WHERE mailbox_id=$1`) && c.args[0] === box));
    assert.ok(calls.some(c => c.sql.includes('UPDATE api_keys') && c.args[0] === box));
  }
  calls.length = 0;
  assert.equal((await call(`/admin/users/${user}`)).status, 200);
  assert.ok(calls.some(c => c.sql.includes('DELETE FROM sessions WHERE user_id=$1') && c.args[0] === user));
  assert.ok(calls.some(c => c.sql.includes('UPDATE api_keys') && c.sql.includes('user_id=$1')));
  failTrash = true; calls.length = 0;
  assert.equal((await call(`/mailboxes/${box}`)).status, 500);
  assert.ok(calls.some(c => c.sql === 'ROLLBACK'));
});

test('M-03 stale verified password cannot issue a cookie or overwrite a newly changed hash', async t => {
  let inserted = false, cookie = false;
  const query = async sql => { if (sql.includes('SELECT password_hash')) return { rows: [{ password_hash: 'new-hash' }] }; if (sql.includes('INSERT INTO sessions')) inserted = true; return { rows: [] }; };
  t.mock.method(pool, 'query', query); t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  await assert.rejects(createSession({ cookie() { cookie = true; } }, { userId: user, verifiedHash: 'old-hash', upgradedHash: 'old-upgrade', req: { get() {} } }), { status: 401 });
  assert.equal(inserted, false); assert.equal(cookie, false);
});

test('R-08 a queued target revoked before image dispatch is not contacted', async t => {
  const bot = new TelegramService(); bot.token = 'synthetic';
  let apiCalls = 0;
  t.mock.method(bot, 'api', async () => { apiCalls++; });
  t.mock.method(pool, 'query', async sql => {
    if (sql.includes('SELECT 1 FROM mailboxes')) return { rows: [{}] };
    if (sql.includes('FROM settings')) return { rows: [{ key: 'telegram_enabled', value: true }] };
    if (sql.includes('FROM telegram_links')) return { rows: [] };
    if (sql.includes('FROM attachments')) return { rows: [{ filename: 'f.png', content_type: 'image/png', data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIJcAAAAASUVORK5CYII=', 'base64') }] };
    return { rows: [] };
  });
  await bot.forwardMailImages({ messageId: 'msg', mailboxId: box, targets: [['old-chat', 1]], urls: [] });
  assert.equal(apiCalls, 0);
});


test('R-02 DNS lookup deadline rejects instead of continuing with a late result', async t => {
  const controller = new AbortController();
  t.mock.method(dns, 'lookup', () => new Promise(resolve => setTimeout(() => resolve([{ address: '8.8.8.8', family: 4 }]), 60)));
  const timer = setTimeout(() => controller.abort(new Error('synthetic deadline')), 5);
  try { await assert.rejects(resolvePublicUrl('https://fixture.example/', { signal: controller.signal }), /synthetic deadline/); }
  finally { clearTimeout(timer); }
});


test('M-03 stale account session cannot mint an API Key after password revocation', async t => {
  let active = false, inserts = 0;
  const query = async sql => {
    if (sql.includes('SELECT id FROM users')) return { rows: [{ id: user }] };
    if (sql.includes('SELECT id FROM sessions')) return { rows: active ? [{ id: user }] : [] };
    if (sql.includes('INSERT INTO api_keys')) { inserts++; return { rows: [{ id: 'synthetic-key' }] }; }
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query); t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const app = express(); app.use(express.json(), (req, res, next) => { req.session = { id: user, userId: user }; next(); }, keys);
  app.use((err, req, res, next) => res.status(err.status || 500).end());
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = () => fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'fixture' }) });
  assert.equal((await call()).status, 401); assert.equal(inserts, 0);
  active = true; assert.equal((await call()).status, 201); assert.equal(inserts, 1);
});
