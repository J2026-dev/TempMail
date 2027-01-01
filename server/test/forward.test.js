import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import express from 'express';
import { pool } from '../src/db.js';
import messages from '../src/routes/messages.js';
import { buildEml } from '../src/mail/export.js';
import { composeForward, legacyForwardNote, legacyReplyNote, snapshotForward, snapshotReply } from '../src/mail/forward.js';
import { extractStoredVerificationCode, extractVerificationCode } from '../src/mail/parser.js';

for (const mode of ['forward', 'reply']) {
  test(mode + ' retains HTML table, remote image URL and binary CID attachment in MIME', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFpQAAAAASUVORK5CYII=', 'base64');
    const original = { from_address: 'sender@example.net', subject: 'News <December>', text_body: 'Original plain alternative' };
    const snapshot = (mode === 'reply' ? snapshotReply : snapshotForward)(original, '<table><tr><td style="background-color:#ddeeff">Newsletter<img src="cid:logo@example.net"><img data-blocked-src="https://example.net/article.png"></td></tr></table>');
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
    assert.equal(legacyReplyNote('note\n\n--- 原邮件 ---\nold quote'), 'note');
    assert.match(text, mode === 'reply' ? /--- 原邮件 ---/ : /转发邮件/);
    assert.equal(composeForward(snapshotForward(original, ''), '').html, null);
  });
}

test('codes can be long hex or grouped voucher tokens when the message context supports it', () => {
  const hexCode = 'a0c1ef3792bc564d809a42d1';
  const voucher = 'A1B2C-D3EF4-G5H6J';
  assert.equal(extractVerificationCode('欢迎注册示例论坛', `你的验证码是${hexCode}`), hexCode);
  assert.equal(extractStoredVerificationCode('Fwd: Purchase receipt', 'Your purchase is ready.',
    `<table><tr><td>Steam Wallet Code - Example</td></tr><tr><td><strong>${voucher}</strong></td></tr><tr><td>Order ID: 791029999888877776</td></tr></table>`), voucher);
  assert.equal(extractVerificationCode('Purchase receipt', `Order ID: ${hexCode}\nReference: ${voucher}`), null);
  assert.equal(extractVerificationCode('验证码', '访问 https://example.net/check/554422?order=373737\nDate: 2026-12-01'), null);
});

for (const mode of ['forward', 'reply']) {
  test(mode + ' direct send and reopened draft preserve original HTML and scoped inline attachments', async (t) => {
    const mailbox = 'f0000000-0000-4000-8000-000000000001';
    const message = 'f0000000-0000-4000-8000-000000000002';
    const sent = 'f0000000-0000-4000-8000-000000000003';
    const attachment = 'f0000000-0000-4000-8000-000000000004';
    const address = 'inbox@example.net';
    const snapshot = { id: message, subject: 'Newsletter', from_address: 'sender@example.net', text_body: 'Original plain',
      html_body: '<table><tr><td style="background-color:#ddeeff"><img src="cid:newsletter@example.net"><img data-blocked-src="https://example.net/news.png"></td></tr></table>',
      attachments: [{ id: attachment, size_bytes: 10, content_id: 'newsletter@example.net' }, { id: message, size_bytes: 20 }] };
    let saved;
    let queued;
    let atSiteLimit = false;
    let tasks = 0;
    const query = async (sql, values = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes('INSERT INTO audit_logs')) return {};
      if (sql.includes('FROM aliases')) return { rows: [] };
      if (sql.includes("status<>'draft'")) return { rows: [saved] };
      if (sql.startsWith('SELECT pg_advisory_xact_lock')) { assert.deepEqual(values, ['draft:' + mailbox]); return {}; }
      if (sql.startsWith('SELECT count(*) AS drafts')) { assert.deepEqual(values, [mailbox]); return { rows: [{ drafts: 1, bytes: 100 }] }; }
      if (sql.includes('LEFT JOIN mailbox_members')) return { rows: [{ id: mailbox, owner_user_id: 'owner', domain_status: 'active' }] };
      if (sql.includes('SELECT m.*,d.name AS domain')) return { rows: [{ id: mailbox, address, domain: 'example.net' }] };
      if (sql.includes('FROM settings')) return { rows: sql.includes('SELECT key') ? [{ key: 'outbound_site_daily_limit', value: 2 }] : [] };
      if (sql.includes('SELECT m.id,m.from_address,m.subject')) {
        assert.deepEqual(values, [message, mailbox]);
        return { rows: [snapshot] };
      }
      if (sql.startsWith('SELECT id FROM messages')) return { rows: [{ id: message }] };
      if (sql.includes('INSERT INTO sent_messages(')) {
        assert.match(values[7], /<table>/);
        assert.equal(values[10], mode === 'reply' ? message : null);
        saved = { id: sent, status: values[8], to_addresses: JSON.parse(values[2]), subject: values[5], text_body: values[6], html_body: values[7], message_id: values[9], forward_draft: values[11] };
        return { rows: [saved] };
      }
      if (sql.includes('SELECT $1,filename,content_type,content_id')) {
        const ids = mode === 'reply' ? [attachment] : [attachment, message];
        assert.deepEqual(values, [sent, message, ids]);
        return { rowCount: ids.length };
      }
      if (sql.includes('FROM sent_messages WHERE') && sql.endsWith('FOR UPDATE')) return { rows: [saved] };
      if (sql.includes('FROM sent_messages sm LEFT JOIN outbound_queue')) return { rows: [saved] };
      if (sql.includes('coalesce(sum(size_bytes)')) return { rows: [{ count: 1, total: 10 }] };
      if (sql.includes('SET text_body=$1,html_body=$2')) { [saved.text_body, saved.html_body] = values; return {}; }
      if (sql.includes('FROM mailboxes') && sql.includes('d.status')) return { rows: [{ can_send: true, domain_status: 'active' }] };
      if (sql.includes('INSERT INTO outbound_usage')) return { rows: [{ sent_count: 1 }] };
      if (sql.includes("SET status='queued',message_id=")) { queued = values; return {}; }
      if (sql.includes('INSERT INTO outbound_site_usage')) {
        assert.deepEqual(values, [2]);
        return { rows: atSiteLimit ? [] : [{ sent_count: tasks + 1 }] };
      }
      if (sql.includes('INSERT INTO outbound_queue')) { tasks++; return {}; }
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
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const noteField = mode === 'reply' ? 'replyNote' : 'forwardNote';
    atSiteLimit = true;
    const limited = await request('/' + mode + '/' + message, 'POST', { to: 'reader@example.net', [noteField]: 'Direct <reply>' });
    assert.equal(limited.status, 429);
    assert.equal(tasks, 0);
    atSiteLimit = false;
    const direct = await request('/' + mode + '/' + message, 'POST', { to: 'reader@example.net', [noteField]: 'Direct <reply>', html: '<p>untrusted override</p>' });
    assert.equal(direct.status, 201, await direct.text());
    assert.equal(saved.forward_draft, null);
    const previousStatus = saved.status;
    saved.status = 'uncertain';
    assert.equal((await request('/sent/' + sent + '/resend', 'POST', {})).status, 409);
    saved.status = previousStatus;
    saved.from_address = 'revoked@example.net';
    for (const path of ['/drafts/' + sent + '/send', '/sent/' + sent + '/resend']) {
      const rejected = await request(path, 'POST', {});
      assert.equal(rejected.status, 403);
      assert.match((await rejected.json()).message, /发件地址/);
    }
    assert.match(saved.text_body, /^Direct <reply>[\s\S]+Original plain$/);
    assert.match(saved.html_body, /^<p>Direct &lt;reply&gt;<\/p>[\s\S]+<table>/);
    assert.match(saved.html_body, /background-color:#ddeeff/);
    assert.match(saved.html_body, /src="https:\/\/example.net\/news.png"/);
    assert.doesNotMatch(saved.html_body, /untrusted override|\/api\//);
    if (mode === 'reply') {
      assert.deepEqual(saved.to_addresses, ['sender@example.net']);
      assert.equal(saved.subject, 'Re: Newsletter');
    }
    for (const [path, method, body, status] of [
      ['/' + mode + '/' + message + '/drafts', 'POST', { to: 'reader@example.net', [noteField]: 'Initial note' }, 201],
      ['/sent/' + sent, 'GET', undefined, 200],
      [`/drafts/${sent}`, 'PATCH', { text: 'Updated note', html: '' }, 200],
      [`/drafts/${sent}/send`, 'POST', {}, 202]
    ]) {
      const response = await request(path, method, body);
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      if (method === 'GET') {
        assert.equal(result.data.is_reply_draft, mode === 'reply');
        assert.equal(result.data.is_forward_draft, mode === 'forward');
        assert.equal(result.data[mode === 'reply' ? 'reply_note' : 'forward_note'], 'Initial note');
        assert.match(result.data.html_body, /<table>/);
      }
    }
    assert.equal(queued[0], sent);
    assert.equal(tasks, 2, 'direct send and draft submission each enqueue once');
    assert.match(queued[2], /^Updated note[\s\S]+Original plain$/);
    assert.match(queued[3], /^<p>Updated note<\/p>[\s\S]+cid:newsletter@example.net/);
    assert.equal(queued[2].split('Original plain').length, 2);
    assert.doesNotMatch(queued[3], /Initial note|\/api\//);
  });
}
