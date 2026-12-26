import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import nodemailer from 'nodemailer';
import express from 'express';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { classifyRspamd, scanInboundMail, canTrustWhitelistedSender, normalizeWhitelistSender } from '../src/mail/inbound-security.js';
import { createSmtpServer } from '../src/mail/smtp.js';
import { eventBus } from '../src/events.js';
import { prepareTelegramMailNotification } from '../src/telegram.js';
import messages from '../src/routes/messages.js';

const result = (score = 0, action = 'no action', symbols = {}) => ({ score, action, symbols });
const context = { remoteAddress: '::ffff:198.51.100.17', helo: 'mx.sender.example', mailFrom: { address: '' }, rcptTo: [{ address: 'first@example.net' }, { address: 'second@example.net' }] };
async function listen(server, t) {
  server = server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('Rspamd classification applies actions, score boundary, spoofing and reputation rules', () => {
  for (const action of ['reject', 'add header', 'rewrite subject']) assert.equal(classifyRspamd(result(-2, action)).folder, 'spam');
  assert.equal(classifyRspamd(result(5.999)).folder, 'inbox');
  assert.equal(classifyRspamd(result(6)).folder, 'spam');
  for (const name of ['DMARC_POLICY_REJECT', 'DMARC_POLICY_QUARANTINE', 'SPF_FAIL', 'R_SPF_FAIL', 'RBL_SPAMHAUS', 'RBL_BARRACUDA']) {
    const verdict = classifyRspamd(result(0, 'no action', { [name]: { score: 1, options: ['raw-result'] } }));
    assert.equal(verdict.folder, 'spam', name);
    assert.deepEqual(verdict.securityTags, [name]);
  }
  const verdict = classifyRspamd(result(8, 'reject', { R_SPF_FAIL: { score: 1, options: ['-all'] }, DMARC_POLICY_REJECT: { score: 0, options: ['sender.example : No valid SPF, No valid DKIM, reject'] }, R_DKIM_REJECT: { score: 1 }, ADVANCE_FEE_SCAM: { score: 7 }, R_SPF_ALLOW: { score: -1 } }));
  assert.equal(verdict.securityTags[0], 'ADVANCE_FEE_SCAM');
  assert.ok(!verdict.securityTags.includes('R_SPF_ALLOW'));
  assert.deepEqual(verdict.authSummary.spf.R_SPF_FAIL.options, ['-all']);
  assert.deepEqual(verdict.authSummary.dmarc.DMARC_POLICY_REJECT.options, ['sender.example : No valid SPF, No valid DKIM, reject']);
  assert.ok(verdict.authSummary.dkim.R_DKIM_REJECT);
  for (const invalid of [{}, { ...result(), score: '6' }, { ...result(), score: Infinity }, { ...result(), error: 'scan failed' }, { ...result(), symbols: [] }]) assert.throws(() => classifyRspamd(invalid));
});

test('checkv2 receives byte-identical MIME and real SMTP headers including repeated recipients and null sender', async t => {
  const raw = Buffer.from([70, 114, 111, 109, 58, 32, 120, 13, 10, 13, 10, 0, 233, 255]);
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/checkv2');
    assert.deepEqual(Buffer.concat(chunks), raw);
    assert.equal(req.headers.ip, '198.51.100.17'); assert.equal(req.headers.helo, 'mx.sender.example'); assert.equal(req.headers.from, '');
    const rcpts = req.rawHeaders.flatMap((name, index, all) => name.toLowerCase() === 'rcpt' ? [all[index + 1]] : []);
    assert.deepEqual(rcpts, ['first@example.net', 'second@example.net']);
    res.end(JSON.stringify(result(9, 'reject', { ADVANCE_FEE_SCAM: { score: 9 } })));
  });
  const url = await listen(server, t);
  const verdict = await scanInboundMail(raw, context, { url });
  assert.equal(verdict.folder, 'spam'); assert.equal(verdict.spamScore, 9);
});

test('scanner failures allow delivery without a safe verdict, but invalid SMTP context is quarantined', async t => {
  let mode = 'timeout';
  const server = http.createServer((req, res) => {
    req.resume();
    if (mode === 'timeout') return;
    if (mode === 'http') { res.writeHead(503); res.end(); }
    else if (mode === 'large') res.end('x'.repeat(1024 * 1024 + 1));
    else res.end(mode === 'invalid' ? 'not json' : '{}');
  });
  const url = await listen(server, t);
  for (mode of ['timeout', 'http', 'large', 'invalid', 'empty']) {
    const verdict = await scanInboundMail(Buffer.from('raw'), context, { url, timeoutMs: 50 });
    assert.equal(verdict.folder, 'inbox'); assert.equal(verdict.spamScore, null); assert.deepEqual(verdict.securityTags, ['SCAN_UNAVAILABLE']); assert.equal(verdict.authSummary.status, 'unavailable');
  }
  const invalidContext = await scanInboundMail(Buffer.from('raw'), {}, { url });
  assert.equal(invalidContext.authSummary.reason, 'missing_context');
  assert.equal(invalidContext.folder, 'spam');
  assert.deepEqual(invalidContext.securityTags, ['SCAN_CONTEXT_INVALID']);
  for (const invalid of [
    { ...context, helo: 'mx.邮件.example' },
    { ...context, mailFrom: '发件人@example.net' },
    { ...context, rcptTo: [{ address: '收件人@example.net' }] }
  ]) {
    const quarantined = await scanInboundMail(Buffer.from('raw'), invalid, { url });
    assert.equal(quarantined.folder, 'spam');
    assert.equal(quarantined.authSummary.reason, 'missing_context');
  }
  assert.equal((await scanInboundMail(Buffer.from('raw'), context, { url: '' })).authSummary.status, 'disabled');
  assert.equal((await scanInboundMail(Buffer.from('raw'), context, { url: 'http://127.0.0.1:1', timeoutMs: 50 })).folder, 'inbox');
});

test('whitelist normalization and identity guard prevent forged sender bypasses', () => {
  assert.equal(normalizeWhitelistSender(' BOSS@Example.com '), 'boss@example.com');
  assert.equal(normalizeWhitelistSender('@partner.com'), '@partner.com');
  for (const value of ['*', '@com', 'x@-invalid.com', 'x@example.com\r\nHeader: injected']) assert.equal(normalizeWhitelistSender(value), null);
  const allowed = classifyRspamd(result(7, 'add header', { DMARC_POLICY_ALLOW: { score: -1 }, ADVANCE_FEE_SCAM: { score: 7 } }));
  assert.equal(canTrustWhitelistedSender(allowed), true);
  assert.equal(canTrustWhitelistedSender(classifyRspamd(result(9, 'reject', { DMARC_POLICY_REJECT: { score: 9 } }))), false);
  assert.equal(canTrustWhitelistedSender(classifyRspamd(result(0))), false);
  const manyRules = Object.fromEntries(Array.from({ length: 60 }, (_, i) => ['RISK_' + i, { score: 20 }]));
  const crowded = classifyRspamd(result(500, 'reject', { ...manyRules, DMARC_POLICY_ALLOW: { score: -1 }, R_SPF_FAIL: { score: 1 } }));
  assert.equal(canTrustWhitelistedSender(crowded), false);
  assert.ok(crowded.securityTags.includes('R_SPF_FAIL'));
  assert.equal(crowded.securityTags.length, 50);
});

test('SMTP DATA returns 250 for reject recommendations, stores verdict once and emits Telegram notification events', async t => {
  const originalUrl = config.rspamdUrl;
  t.after(() => { config.rspamdUrl = originalUrl; });
  let requests = 0;
  let authPass = false;
  let scannerDown = false;
  const scanner = http.createServer(async (req, res) => {
    req.resume(); requests++;
    assert.equal(req.headers.helo, 'real-ehlo.example'); assert.equal(req.headers.ip, '127.0.0.1');
    if (scannerDown) { res.writeHead(503); res.end(); return; }
    res.end(JSON.stringify(authPass ? result(8, 'add header', { DMARC_POLICY_ALLOW: { score: -1 }, ADVANCE_FEE_SCAM: { score: 8 } })
      : result(15, 'reject', { DMARC_POLICY_REJECT: { score: 10, options: ['literal \\u0000', 'real \0 value'] }, R_SPF_FAIL: { score: 5 } })));
  });
  config.rspamdUrl = await listen(scanner, t);
  const inserts = [];
  let whitelistQueries = 0;
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.includes('sender_whitelist')) { whitelistQueries++; return { rows: args[0] === 'first@example.net' ? [{ sender: '@sender.example' }] : [] }; }
    if (sql.includes('lower(m.address)')) return { rows: [{ id: args[0], address: args[0] }] };
    return { rows: [] };
  });
  t.mock.method(pool, 'connect', async () => ({ release() {}, async query(sql, args) {
    if (sql.startsWith('INSERT INTO messages')) { inserts.push(args); return { rows: [{ id: args[0] }] }; }
    return { rows: [] };
  } }));
  const events = [];
  const listener = item => events.push(item);
  eventBus.on('message:new', listener); t.after(() => eventBus.off('message:new', listener));
  const smtp = createSmtpServer({ access: fn => fn() });
  smtp.options.disableReverseLookup = true;
  await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => smtp.close(resolve)));
  const transport = nodemailer.createTransport({ host: '127.0.0.1', port: smtp.server.address().port, name: 'real-ehlo.example', ignoreTLS: true });
  const send = () => transport.sendMail({ from: 'boss@sender.example', to: ['first@example.net', 'second@example.net'], subject: '[spam] Test', text: 'Hello', headers: { 'Authentication-Results': 'forged; dmarc=pass', 'X-Spam-Status': 'No' } });
  const sent = await send();
  assert.match(sent.response, /^250/); assert.equal(requests, 1); assert.equal(inserts.length, 2); assert.equal(whitelistQueries, 0);
  for (const args of inserts) { assert.equal(args[16], 'spam'); assert.equal(args[20], 15); assert.ok(JSON.parse(args[21]).includes('DMARC_POLICY_REJECT')); assert.equal(JSON.parse(args[22]).status, 'checked'); }
  assert.equal(events.length, 2); assert.equal(events[0].folder, 'spam');
  assert.deepEqual(JSON.parse(inserts[0][22]).dmarc.DMARC_POLICY_REJECT.options, ['literal \\u0000', 'real  value']);
  const notification = await prepareTelegramMailNotification({ ...events[0], security_tags: JSON.parse(inserts[0][21]), text_body: 'Hello' });
  assert.match(notification, /垃圾邮件/); assert.match(notification, /DMARC_POLICY_REJECT/);
  authPass = true;
  await send();
  assert.equal(requests, 2); assert.equal(inserts[2][16], 'inbox'); assert.equal(inserts[3][16], 'spam');
  assert.equal(JSON.parse(inserts[2][22]).whitelist, '@sender.example');
  scannerDown = true;
  assert.match((await send()).response, /^250/);
  assert.equal(requests, 3);
  for (const args of inserts.slice(4)) {
    assert.equal(args[16], 'inbox'); assert.equal(args[20], null);
    assert.deepEqual(JSON.parse(args[21]), ['SCAN_UNAVAILABLE']);
  }
  assert.equal(events.length, 6);
});

test('not-spam restores only the scoped message and remembers sender transactionally; whitelist is manageable', async t => {
  const box = '10000000-0000-4000-8000-000000000001';
  const id = '10000000-0000-4000-8000-000000000002';
  const calls = [];
  const query = async (sql, args = []) => {
    calls.push({ sql, args });
    if (sql.includes('FOR UPDATE')) return { rows: args[1] === box ? [{ from_address: 'boss@example.com', folder: 'spam' }] : [] };
    if (sql.includes('SELECT sender,created_at')) return { rows: [{ sender: '@partner.com' }] };
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const app = express(); app.use(express.json(), (req, res, next) => { req.mailbox = { id: box }; next(); }, messages);
  app.use((error, req, res, next) => res.status(error.status || (error.name === 'ZodError' ? 400 : 500)).json({ error: error.message }));
  const url = await listen(app, t);
  const request = (path, method, body) => fetch(url + '/' + box + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const restored = await request('/messages/' + id + '/not-spam', 'POST', {});
  assert.equal(restored.status, 200, await restored.text());
  assert.ok(calls.some(c => c.sql.startsWith('UPDATE messages') && c.args[0] === id && c.args[1] === box));
  assert.ok(calls.some(c => c.sql.startsWith('INSERT INTO sender_whitelist') && c.args[0] === box && c.args[1] === 'boss@example.com'));
  calls.length = 0;
  assert.equal((await request('/messages/' + id + '/not-spam', 'POST', { rememberSender: false })).status, 200);
  assert.ok(!calls.some(c => c.sql.startsWith('INSERT INTO sender_whitelist')));
  assert.equal((await request('/messages/' + id + '/not-spam', 'POST', { rememberSender: 'false' })).status, 400);
  assert.equal((await request('/sender-whitelist', 'POST', { sender: '@partner.com' })).status, 201);
  assert.equal((await request('/sender-whitelist', 'GET')).status, 200);
  assert.equal((await request('/sender-whitelist', 'DELETE', { sender: '@partner.com' })).status, 200);
  assert.equal((await request('/sender-whitelist', 'POST', { sender: '*' })).status, 400);
});

test('whitelist and not-spam enforce mailbox write permission and foreign message isolation', async t => {
  const box = '10000000-0000-4000-8000-000000000001';
  let permission = 'read';
  let mutations = 0;
  t.mock.method(pool, 'query', async sql => {
    if (sql.includes('LEFT JOIN mailbox_members')) return { rows: [{ id: box, disabled: false, domain_status: 'active', permission }] };
    if (sql.startsWith('SELECT m.*,d.name')) return { rows: [{ id: box }] };
    return { rows: [] };
  });
  t.mock.method(pool, 'connect', async () => ({ release() {}, async query(sql) {
    if (/^(?:INSERT|UPDATE|DELETE)/.test(sql)) mutations++;
    return { rows: [] };
  } }));
  const app = express();
  app.use(express.json(), (req, res, next) => { req.session = { userId: 'member' }; next(); }, messages);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message }));
  const url = await listen(app, t);
  const write = (path, method = 'POST') => fetch(url + '/' + box + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sender: '@example.com' }) });
  assert.equal((await write('/sender-whitelist')).status, 403);
  assert.equal((await write('/sender-whitelist', 'DELETE')).status, 403);
  const foreignPath = '/messages/20000000-0000-4000-8000-000000000002/not-spam';
  assert.equal((await write(foreignPath)).status, 403);
  permission = 'write';
  assert.equal((await write(foreignPath)).status, 404);
  assert.equal(mutations, 0);
});

test('configured threshold and content switch preserve authentication, reputation and context checks', async t => {
  let reply = result(8);
  const url = await listen(http.createServer((req, res) => {
    req.resume();
    res.end(JSON.stringify(reply));
  }), t);
  const scan = (enabled, threshold = 8, envelope = context) => scanInboundMail(Buffer.from('raw'), envelope, {
    url, policy: { enabled, threshold }
  });
  assert.equal((await scan(true, 9)).folder, 'inbox');
  assert.equal((await scan(true)).folder, 'spam');
  reply = result(16, 'reject', { R_SPF_ALLOW: { score: -1 } });
  const unfiltered = await scan(false);
  assert.equal(unfiltered.folder, 'inbox');
  assert.equal(unfiltered.spamScore, 16);
  assert.equal(unfiltered.authSummary.status, 'checked');
  assert.ok(unfiltered.authSummary.spf.R_SPF_ALLOW);
  for (const name of ['R_SPF_FAIL', 'RBL_BARRACUDA']) {
    reply = result(0, 'no action', { [name]: { score: 1 } });
    assert.equal((await scan(false)).folder, 'spam');
  }
  assert.deepEqual((await scan(false, 9, {})).securityTags, ['SCAN_CONTEXT_INVALID']);
});
