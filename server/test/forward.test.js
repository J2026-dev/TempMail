import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import express from 'express';
import { pool } from '../src/db.js';
import messages from '../src/routes/messages.js';
import { buildEml } from '../src/mail/export.js';
import { composeForward, legacyForwardNote, snapshotForward } from '../src/mail/forward.js';
import { extractStoredVerificationCode, extractVerificationCode } from '../src/mail/parser.js';

test('forward retains HTML table, remote image URL and binary CID attachment in MIME', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFpQAAAAASUVORK5CYII=', 'base64');
  const original = { from_address: 'sender@example.net', subject: 'News <December>', text_body: 'Original plain alternative' };
  const snapshot = snapshotForward(original, '<table><tr><td style="background-color:#ddeeff">Newsletter<img src="cid:logo@example.net"><img data-blocked-src="https://example.net/article.png"></td></tr></table>');
  const note = 'See <details>\nThanks';
  const { text, html } = composeForward(snapshot, note);
  assert.match(text, /^See <details>\nThanks/);
  assert.match(text, /Original plain alternative/);
  assert.match(html, /See &lt;details&gt;<br>Thanks/);
  assert.match(html, /News &lt;December&gt;/);
  assert.match(html, /<td style="background-color:#ddeeff">/);
  assert.match(html, /src="https:\/\/example.net\/article.png"/);
  const raw = await buildEml({ ...original, to_addresses: ['reader@example.net'], text_body: text, html_body: html }, [
    { filename: 'logo.png', content_type: 'image/png', content_id: 'logo@example.net', data: png }
  ]);
  const parsed = await simpleParser(raw, { skipImageLinks: true });
  assert.match(parsed.html, /cid:logo@example.net/);
  assert.equal(parsed.attachments[0].cid, 'logo@example.net');
  assert.deepEqual(parsed.attachments[0].content, png);
  assert.match(composeForward(snapshot, 'edited note').html, /^<p>edited note<\/p>.*<table>/s);
  assert.equal(legacyForwardNote('note\n\n---------- 转发邮件 ----------\nold quote'), 'note');
  assert.equal(composeForward(snapshotForward(original, ''), '').html, null);
});

test('codes can be long hex or grouped voucher tokens when the message context supports it', () => {
  const hexCode = 'a0c1ef3792bc564d809a42d1';
  const voucher = 'A1B2C-D3EF4-G5H6J';
  assert.equal(extractVerificationCode('欢迎注册示例论坛', `你的验证码是${hexCode}`), hexCode);
  assert.equal(extractStoredVerificationCode('Fwd: Purchase receipt', 'Your purchase is ready.',
    `<table><tr><td>Steam Wallet Code - Example</td></tr><tr><td><strong>${voucher}</strong></td></tr><tr><td>Order ID: 791029999888877776</td></tr></table>`), voucher);
  assert.equal(extractVerificationCode('Purchase receipt', `Order ID: ${hexCode}\nReference: ${voucher}`), null);
  assert.equal(extractVerificationCode('验证码', '访问 https://example.net/check/554422?order=373737\nDate: 2026-12-01'), null);
});

test('forward draft copies scoped attachments and sends the original HTML with the updated note', async (t) => {
  const mailbox = 'f0000000-0000-4000-8000-000000000001';
  const message = 'f0000000-0000-4000-8000-000000000002';
  const sent = 'f0000000-0000-4000-8000-000000000003';
  const attachment = 'f0000000-0000-4000-8000-000000000004';
  const address = 'inbox@example.net';
  const snapshot = { id: message, subject: 'Newsletter', from_address: 'sender@example.net', text_body: 'Original plain',
    html_body: '<table><tr><td><img src="cid:newsletter@example.net"></td></tr></table>', attachments: [{ id: attachment, size_bytes: 10 }] };
  let saved;
  let queued;
  const query = async (sql, values = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes('INSERT INTO audit_logs')) return {};
    if (sql.includes('LEFT JOIN mailbox_members')) return { rows: [{ id: mailbox, owner_user_id: 'owner', domain_status: 'active' }] };
    if (sql.includes('SELECT m.*,d.name AS domain')) return { rows: [{ id: mailbox, address, domain: 'example.net' }] };
    if (sql.includes('FROM settings')) return { rows: [] };
    if (sql.includes('SELECT m.id,m.from_address,m.subject')) {
      assert.deepEqual(values, [message, mailbox]);
      return { rows: [snapshot] };
    }
    if (sql.startsWith('SELECT id FROM messages')) return { rows: [{ id: message }] };
    if (sql.includes('INSERT INTO sent_messages(')) {
      assert.match(values[7], /<table>/);
      saved = { id: sent, status: values[8], to_addresses: JSON.parse(values[2]), subject: values[5], text_body: values[6], html_body: values[7], message_id: values[9], forward_draft: values[11] };
      return { rows: [saved] };
    }
    if (sql.includes('SELECT $1,filename,content_type,content_id')) {
      assert.deepEqual(values, [sent, message, [attachment]]);
      return { rowCount: 1 };
    }
    if (sql.includes('FROM sent_messages WHERE') && sql.endsWith('FOR UPDATE')) return { rows: [saved] };
    if (sql.includes('coalesce(sum(size_bytes)')) return { rows: [{ count: 1, total: 10 }] };
    if (sql.includes('SET text_body=$1,html_body=$2')) { [saved.text_body, saved.html_body] = values; return {}; }
    if (sql.includes('FROM mailboxes') && sql.includes('d.status')) return { rows: [{ can_send: true, domain_status: 'active' }] };
    if (sql.includes('INSERT INTO outbound_usage')) return { rows: [{ sent_count: 1 }] };
    if (sql.includes("SET status='queued',message_id=")) { queued = values; return {}; }
    if (sql.includes('INSERT INTO outbound_queue')) return {};
    throw new Error(`Unexpected SQL: ${sql}`);
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const app = express();
  app.use(express.json(), (req, res, next) => { req.session = { userId: 'owner' }; next(); }, messages);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (path, method, body) => fetch(`http://127.0.0.1:${server.address().port}/${mailbox}${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  for (const [path, method, body, status] of [
    [`/forward/${message}/drafts`, 'POST', { to: 'reader@example.net', forwardNote: 'Initial note' }, 201],
    [`/drafts/${sent}`, 'PATCH', { text: 'Updated note', html: '' }, 200],
    [`/drafts/${sent}/send`, 'POST', {}, 202]
  ]) {
    const response = await request(path, method, body);
    assert.equal(response.status, status, await response.text());
  }
  assert.equal(queued[0], sent);
  assert.match(queued[2], /^Updated note[\s\S]+Original plain$/);
  assert.match(queued[3], /^<p>Updated note<\/p>[\s\S]+cid:newsletter@example.net/);
});
