import { gates } from '../src/restore-guard.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { simpleParser } from 'mailparser';
import { buildEml, emlFilename, mailZip, MAX_MAIL_EXPORT_COUNT } from '../src/mail/export.js';
import { pool } from '../src/db.js';
import { verifyUserPassword, verifyAddressPassword } from '../src/security.js';
import { csrfGuard } from '../src/http.js';
import { config } from '../src/config.js';
import admin from '../src/routes/admin.js';
import messages from '../src/routes/messages.js';
import telegram from '../src/routes/telegram.js';

const mailId = '38a1a2b5-67d7-4b88-bf67-39a48df7e5ce';
const boxId = '55d596f5-afa8-4242-8e48-c8f319b5b22c';
const accountId = 'c592ca30-2ee9-475e-97f9-99ac429a02e7';

test('reconstructed EML preserves address names, Unicode body and MIME attachments', async () => {
  const eml = await buildEml({ from_address: 'sender@example.com', to_addresses: [{ name: '收件人', address: 'to@example.com' }],
    bcc_addresses: ['private@example.com'], subject: '示例邮件', text_body: '邮件内容', html_body: '<b>邮件内容</b>',
    received_at: new Date('2026-01-01T00:00:00Z') }, [
    { filename: 'sample.bin', data: Buffer.from([0, 1, 225]), content_type: 'application/octet-stream' }
  ]);
  const parsed = await simpleParser(eml);
  assert.equal(parsed.subject, '示例邮件');
  assert.equal(parsed.to.value[0].name, '收件人');
  assert.equal(parsed.bcc.value[0].address, 'private@example.com');
  assert.equal(parsed.text.trim(), '邮件内容');
  assert.deepEqual(parsed.attachments[0].content, Buffer.from([0, 1, 225]));
});

test('mail ZIP has valid file names, offsets, lengths and CRCs across multiple entries', () => {
  const source = [ { id: mailId, data: Buffer.from('Subject: One\r\n\r\nOne') },
    { id: boxId, data: Buffer.from('Subject: Two\r\n\r\nTwo') } ];
  const { chunks, length } = mailZip(source);
  const zip = Buffer.concat(chunks);
  const end = length - 22;
  assert.equal(zip.length, length);
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), source.length);
  let entry = zip.readUInt32LE(end + 16);
  assert.equal(entry + zip.readUInt32LE(end + 12), end);
  for (const { id, data } of source) {
    assert.equal(zip.readUInt32LE(entry), 0x02014b50);
    const local = zip.readUInt32LE(entry + 42);
    const nameSize = zip.readUInt16LE(entry + 28);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.equal(zip.readUInt32LE(entry + 16), crc32(data));
    assert.equal(zip.readUInt32LE(entry + 24), data.length);
    assert.equal(zip.toString('utf8', entry + 46, entry + 46 + nameSize), emlFilename(id));
    assert.deepEqual(zip.subarray(local + 30 + nameSize, local + 30 + nameSize + data.length), data);
    entry += 46 + nameSize;
  }
});

test('download and creation routes enforce authorization, CSRF, limits and scoped queries', async (t) => {
  const calls = [];
  const raw = Buffer.concat([Buffer.from('Subject: Example\r\nContent-Transfer-Encoding: 8bit\r\n\r\nStored MIME'), Buffer.from([0, 0xe9, 0xff, 13, 10])]);
  const password = 'test-only-password';
  let pendingUser = '';
  const users = new Set();
  let boxCreated = false;
  let oversize = false;
  async function fakeQuery(sql, args = []) {
    calls.push({ sql, args });
    if (sql === 'BEGIN' || sql === 'ROLLBACK') { pendingUser = ''; return {}; }
    if (sql === 'COMMIT') { if (pendingUser) users.add(pendingUser); pendingUser = ''; return {}; }
    if (sql === 'SELECT pg_advisory_xact_lock_shared(74198, 71202)') return {};
    if (sql.includes('SELECT id FROM mailboxes WHERE id=$1 FOR UPDATE')) return { rows: [{ id: boxId }] };
    if (sql.includes('FROM sessions s LEFT JOIN users')) return { rows: [{ id: accountId, user_id: accountId, role: 'admin', status: 'active' }] };
    if (sql.includes('LEFT JOIN mailbox_members')) return { rows: [{ id: boxId, domain_status: 'active', owner_user_id: accountId }] };
    if (sql.startsWith('SELECT m.*,d.name AS domain')) return { rows: [{ id: boxId }] };
    if (sql.includes('octet_length(m.raw_bytes)')) {
      if (args[0] !== mailId || (args.length === 3 && args[1] !== boxId)) return { rows: [] };
      assert.match(sql, /CASE WHEN coalesce\(octet_length\(m\.raw_bytes\), octet_length\(m\.raw\)\) <= \$\d/);
      return { rows: [oversize ? { raw_size: args.at(-1) + 1 } : { raw_size: raw.length, original: raw }] };
    }
    if (sql.includes('INSERT INTO users(')) {
      assert.equal(await verifyUserPassword(password, args[1]), true);
      assert.notEqual(args[1], password);
      if (users.has(args[0])) return { rows: [] };
      pendingUser = args[0];
      return { rows: [{ id: accountId, email: args[0], role: 'user' }] };
    }
    if (sql.includes('SELECT key, value FROM settings')) return { rows: [{ key: 'default_mailbox_can_send', value: false }] };
    if (sql.includes('FROM settings')) return { rows: [] };
    if (sql.includes('FROM domains WHERE name=')) return { rows: args[0] === 'example.com' ? [{ id: boxId }] : [] };
    if (sql.includes('FROM users WHERE lower(email)')) return { rows: [{ id: accountId }] };
    if (sql.includes('INSERT INTO mailboxes(')) {
      assert.equal(args[3], accountId);
      if (args[0] === 'alias@example.com') {
        throw Object.assign(new Error('address conflict'), { code: '23505', constraint: 'address_claims_pkey' });
      }
      if (pendingUser) {
        assert.equal(args[0], pendingUser);
        assert.equal(args[1], pendingUser.split('@')[0]);
        assert.match(sql, /VALUES\(\$1,\$2,\$3,\$4,\$5,'',NULL,\$6,\$7\)/);
        assert.deepEqual(args.slice(5), [false, true]);
        assert.equal(await verifyAddressPassword(password, args[4]), false);
        if (args[0] === 'taken@example.com') return { rows: [] };
        return { rows: [{ id: boxId, address: args[0], owner_user_id: args[3], expires_at: null, can_send: args[5], can_receive: args[6] }] };
      }
      assert.equal(args[6], null);
      if (boxCreated) return { rows: [] };
      boxCreated = true;
      return { rows: [{ id: boxId, address: args[0], owner_user_id: args[3] }] };
    }
    if (sql.startsWith('DELETE FROM telegram_bind_codes')) return {};
    if (sql.startsWith('INSERT INTO telegram_bind_codes')) return {};
    if (sql.includes('INSERT INTO audit_logs')) return {};
    throw new Error(`Unexpected query ${sql}`);
  }
  t.mock.method(gates, 'connect', async () => ({ release() {}, async query(sql) {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
    if (sql.includes('SELECT pending')) return { rows: [{ pending: false, generation: '0' }] };
    return { rows: [] };
  } }));
  t.mock.method(pool, 'query', fakeQuery);
  t.mock.method(pool, 'connect', async () => ({ query: fakeQuery, release() {} }));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get('x-test-role')) req.session = { id: accountId, userId: req.get('x-test-role') === 'visitor' ? boxId : accountId, role: req.get('x-test-role'), csrf_token: 'test-csrf' };
    next();
  });
  app.use(csrfGuard);
  app.use('/admin', admin);
  app.use('/telegram', telegram);
  app.use('/mail', messages);
  app.use((error, req, res, next) => { res.status(error.name === 'ZodError' ? 400 : error.status || 500).json({ error: error.message }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  function request(path, { role, body, csrf = true } = {}) {
    const multipart = body instanceof FormData;
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET',
      headers: { ...(role ? { 'x-test-role': role } : {}), ...(csrf ? { 'X-CSRF-Token': 'test-csrf' } : {}), ...(!multipart ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}) });
  }
  const userBody = { email: 'Sample@Example.com', password };
  assert.equal((await request('/admin/users', { role: 'user', body: userBody })).status, 403);
  assert.equal((await request('/admin/users', { role: 'admin', body: userBody, csrf: false })).status, 403);
  const createUser = await request('/admin/users', { role: 'admin', body: userBody });
  assert.equal(createUser.status, 201);
  assert.deepEqual((await createUser.json()).data, { id: accountId, email: 'sample@example.com', role: 'user',
    mailbox: { id: boxId, address: 'sample@example.com', owner_user_id: accountId, expires_at: null, can_send: false, can_receive: true } });
  assert.equal((await request('/admin/users', { role: 'admin', body: userBody })).status, 409);
  assert.equal((await request('/admin/users', { role: 'admin', body: { ...userBody, email: 'sample@external.example' } })).status, 400);
  assert.equal((await request('/admin/users', { role: 'admin', body: { ...userBody, email: 'sample+tag@example.com' } })).status, 400);
  for (const email of ['taken@example.com', 'alias@example.com']) {
    assert.equal((await request('/admin/users', { role: 'admin', body: { ...userBody, email } })).status, 409);
    assert.equal(users.has(email), false);
    assert.equal(calls.at(-1).sql, 'ROLLBACK');
  }

  const bindPath = `/telegram/${boxId}/bind-code`;
  assert.equal((await request(bindPath, { role: 'visitor', body: {} })).status, 403);
  assert.equal((await request(bindPath, { role: 'admin', body: {}, csrf: false })).status, 403);
  const bindResponse = await request(bindPath, { role: 'admin', body: {} });
  assert.equal(bindResponse.status, 200);
  const issuance = calls.findIndex(({ sql }) => sql.includes('pg_advisory_xact_lock_shared'));
  assert.ok(issuance >= 0);
  assert.equal(calls[issuance + 1].sql, 'SELECT id FROM mailboxes WHERE id=$1 FOR UPDATE');
  assert.equal(bindResponse.headers.get('cache-control'), 'no-store');
  const { data: binding } = await bindResponse.json();
  assert.equal(binding.expiresIn, 600);
  assert.match(binding.code, /^[A-F0-9]{32}$/);
  assert.ok(calls.some(({ sql, args }) => sql.includes('INSERT INTO telegram_bind_codes') && args[0] === binding.code && args[1] === boxId));
  const body = { prefix: 'Demo', domain: 'example.com', permanent: true, ownerEmail: 'sample@example.com' };
  const createBox = await request('/admin/mailboxes', { role: 'admin', body });
  assert.equal(createBox.status, 201);
  assert.equal(createBox.headers.get('cache-control'), 'no-store');
  const mailbox = (await createBox.json()).data;
  assert.equal(mailbox.address, 'demo@example.com');
  assert.ok(mailbox.password.length >= 15);
  assert.equal((await request('/admin/mailboxes', { role: 'admin', body })).status, 409);
  assert.equal((await request('/admin/mailboxes', { role: 'admin', body: { ...body, prefix: 'alias' } })).status, 409);
  const auditData = calls.filter(({ sql }) => sql.includes('INSERT INTO audit_logs'));
  assert.ok(auditData.every(({ args }) => !JSON.stringify(args).includes(password) && !JSON.stringify(args).includes(mailbox.password)));

  const download = `/mail/${boxId}/messages/${mailId}/download`;
  assert.equal((await request(download)).status, 403);
  assert.equal((await request(`/mail/${boxId}/messages/${boxId}/download`, { role: 'user' })).status, 404);
  const single = await request(download, { role: 'user' });
  assert.equal(single.status, 200);
  assert.equal(single.headers.get('content-disposition'), `attachment; filename="${emlFilename(mailId)}"`);
  assert.equal(single.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await single.arrayBuffer()), raw);
  assert.ok(calls.some(({ sql, args }) => sql.includes('WHERE id=$1 AND mailbox_id=$2') && args[1] === boxId));
  assert.equal((await request(`/admin/messages/${mailId}/download`, { role: 'user' })).status, 403);
  assert.equal((await request('/admin/messages/download', { role: 'admin', body: { ids: Array(MAX_MAIL_EXPORT_COUNT + 1).fill(mailId) } })).status, 400);
  const zip = await request('/admin/messages/download', { role: 'admin', body: { ids: [mailId, mailId] } });
  assert.equal(zip.status, 200);
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.readUInt16LE(bytes.length - 12), 1);
  const contentStart = 30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
  assert.deepEqual(bytes.subarray(contentStart, contentStart + raw.length), raw);
  oversize = true;
  assert.equal((await request(download, { role: 'user' })).status, 413);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tempmail-admin-export-test-'));
  t.mock.property(config, 'backupDir', directory);
  t.after(async () => {
    for (const name of await fs.readdir(directory)) await fs.unlink(path.join(directory, name));
    await fs.rmdir(directory);
  });
  const filename = 'tempmail-20261205T120000Z-1234567890abcdef.tmbackup';
  await fs.writeFile(path.join(directory, filename), 'backup bytes');
  await fs.writeFile(path.join(directory, `${filename}.json`), '{}');
  const endpoint = `/admin/backups/local/${filename}`;
  assert.equal((await request(endpoint, { role: 'user' })).status, 403);
  const backupDownload = await request(endpoint, { role: 'admin' });
  assert.equal(backupDownload.status, 200);
  assert.match(backupDownload.headers.get('content-disposition'), /attachment/);
  assert.equal(await backupDownload.text(), 'backup bytes');

  for (const bytes of ['unsigned backup', 'TMBACKUP-V2\nnot-a-valid-envelope']) {
    const upload = new FormData();
    upload.append('backup', new Blob([bytes]), filename);
    upload.append('password', '');
    const response = await request('/admin/backups/restore', { role: 'admin', body: upload });
    assert.equal(response.status, 400, JSON.stringify(await response.json()));
    assert.deepEqual((await fs.readdir(directory)).sort(), [filename, `${filename}.json`]);
  }
  const selection = { destination: 'local', filenames: [filename] };
  assert.equal((await request('/admin/backups/bulk-delete', { role: 'user', body: selection })).status, 403);
  assert.equal((await request('/admin/backups/bulk-delete', { role: 'admin', body: { ...selection, filenames: [filename, '../escape.tmbackup'] } })).status, 400);
  const removed = await request('/admin/backups/bulk-delete', { role: 'admin', body: selection });
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json()).data, { deleted: [filename], failed: [] });
  assert.deepEqual(await fs.readdir(directory), []);
});
