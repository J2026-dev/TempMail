import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tempmail-cloudflare-mail-'));
process.env.MIGRATION_DIR = root;
const { migrateCloudflareBackup } = await import('../src/migration/cloudflare.js');
const { pool } = await import('../src/db.js');
const { eventBus } = await import('../src/events.js');
after(() => fs.rm(root, { recursive: true, force: true }));

const mime = [
  'From: Example Sender <sender@example.org>', 'To: test@example.com', 'Subject: Archived email',
  'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="history"', '',
  '--history', 'Content-Type: text/html; charset=utf-8', '', '<p>Historical body</p>',
  '--history', 'Content-Type: text/plain; name="test.txt"', 'Content-Disposition: attachment; filename="test.txt"',
  'Content-Transfer-Encoding: base64', '', 'YWJj', '--history--', ''
].join('\r\n');
const gzip = gzipSync(mime);
const sqlString = (text) => `'${text.replaceAll("'", "''")}'`;

test('D1 export imports only addresses and history; gzip MIME and both sendbox JSON formats survive a retry', async (t) => {
  const existing = { id: 'existing', address: 'test@example.com' };
  const mailboxes = new Map([[existing.address, existing]]);
  const inbox = new Map();
  const sent = new Map();
  const attachments = [];
  const operations = [];
  let notices = 0;
  const notified = () => notices++;
  eventBus.on('message:new', notified);
  t.after(() => eventBus.off('message:new', notified));
  t.mock.method(pool, 'query', async (sql, args) => {
    operations.push(sql);
    if (sql.startsWith('SELECT id,address FROM mailboxes')) return { rows: [mailboxes.get(args[0])].filter(Boolean) };
    if (sql.startsWith('SELECT id FROM domains')) return { rows: args[0] === 'example.com' ? [{ id: 'existing-domain' }] : [] };
    if (sql.includes('INSERT INTO domains')) {
      assert.equal(args[0], 'new.example.com');
      assert.match(sql, /'pending'/);
      assert.match(args[1], /^v1\./);
      assert.ok(args[2].length > 100);
      return { rows: [{ id: 'pending-domain' }] };
    }
    if (sql.includes('FROM settings')) return { rows: [{ key: 'default_mailbox_can_receive', value: false }, { key: 'default_mailbox_can_send', value: false }] };
    if (sql.includes('INSERT INTO mailboxes')) {
      const [address, , domainId, password, canSend, canReceive] = args;
      assert.match(password, /^scrypt\$/);
      assert.ok(!args.includes('old-mailbox-password'));
      assert.equal(canSend, false);
      assert.equal(canReceive, false);
      assert.equal(domainId, 'pending-domain');
      assert.doesNotMatch(sql, /expires_at|owner_user_id/);
      const mailbox = { id: `new-${mailboxes.size}`, address };
      mailboxes.set(address, mailbox);
      return { rows: [mailbox] };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  t.mock.method(pool, 'connect', async () => ({
    release() {},
    async query(sql, args) {
      operations.push(sql);
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql) || sql.includes('FOR UPDATE')) return {};
      if (sql.includes('inbound_storage')) return { rows: [] };
      if (sql.includes('INSERT INTO messages')) {
        const key = `${args[1]}:${args[2]}`;
        if (inbox.has(key)) return { rows: [] };
        inbox.set(key, args);
        return { rows: [{ id: args[0] }] };
      }
      if (sql.startsWith('SELECT 1 FROM sent_messages')) return { rows: sent.has(`${args[0]}:${args[1]}`) ? [{}] : [] };
      if (sql.includes('INSERT INTO sent_messages')) {
        sent.set(`${args[0]}:${args[8]}`, args);
        return { rows: [{ id: `sent-${sent.size}` }] };
      }
      if (sql.includes('INSERT INTO attachments')) { attachments.push(args); return {}; }
      throw new Error(`unexpected query: ${sql}`);
    }
  }));

  const sentV2 = { version: 'v2', to_mail: 'reader@example.org', subject: 'Sent v2', content: '<p>Sent HTML</p>', is_html: true, attachments: [] };
  const legacy = { personalizations: [{ to: [{ email: 'reader@example.org' }], cc: [{ email: 'copy@example.org' }] }], subject: 'Legacy sent', content: [{ type: 'text/plain', value: 'Legacy text' }], attachments: [{ filename: 'unimported-attachment.bin', content: 'unimported-attachment-bytes' }] };
  const source = Buffer.from([
    'PRAGMA defer_foreign_keys=TRUE;',
    'CREATE TABLE address(id INTEGER, name TEXT, password TEXT, expires_at DATETIME);',
    "INSERT INTO address VALUES(1,'test@example.com','old-mailbox-password','2020-01-01 00:00:00');",
    "INSERT INTO address VALUES(2,'other@new.example.com','old-mailbox-password','2020-01-01 00:00:00');",
    'CREATE TABLE raw_mails(id INTEGER,source TEXT,address TEXT,raw TEXT,raw_blob BLOB,is_unread INTEGER,created_at DATETIME);',
    `INSERT INTO raw_mails VALUES(1,'sender@example.org',' TEST@example.com ',NULL,X'${gzip.toString('hex')}',0,'2024-02-03 04:05:06');`,
    `INSERT INTO raw_mails VALUES(2,'sender@example.org','historic+tag@new.example.com',${sqlString(mime)},X'0102',1,'2023-01-01 00:00:00');`,
    "INSERT INTO raw_mails VALUES(3,'sender@example.org','test@example.com',NULL,X'0102',1,NULL);",
    'CREATE TABLE sendbox(id INTEGER,address TEXT,raw TEXT,created_at DATETIME);',
    `INSERT INTO sendbox VALUES(1,'test@example.com',${sqlString(JSON.stringify(sentV2))},'2024-03-01 00:01:02');`,
    `INSERT INTO sendbox VALUES(2,'test@example.com',${sqlString(JSON.stringify(legacy))},'2024-04-01 00:00:00');`,
    `INSERT INTO sendbox VALUES(3,'test@example.com',${sqlString(mime)},'2024-05-01 00:00:00');`,
    'CREATE TABLE users(id INTEGER, user_email TEXT, password TEXT);',
    "INSERT INTO users VALUES(1,'owner@example.com','old-login-password');",
    'CREATE TABLE user_roles(user_id INTEGER,role_text TEXT);',
    "INSERT INTO user_roles VALUES(1,'admin');",
    'CREATE TABLE settings(key TEXT,value TEXT);',
    "INSERT INTO settings VALUES('jwt','old-site-secret');"
  ].join('\n'));

  const preflight = await migrateCloudflareBackup(source, { dryRun: true });
  assert.equal(operations.length, 0);
  assert.deepEqual(preflight.counts, { addresses: 2, rawMails: 3, sentMessages: 3, domains: 2 });
  assert.deepEqual(preflight.ready, { addresses: 2, rawMails: 2, sentMessages: 3 });
  assert.equal(preflight.sentJsonWithUnimportedAttachments, 1);
  assert.ok(preflight.warnings.some((warning) => /^1 封 JSON 发件记录.*attachments/.test(warning)));
  assert.equal(preflight.missingMailboxes, 1);
  assert.equal(preflight.hasFailures, true);
  assert.match(preflight.errors[0], /收件 #3：压缩邮件损坏/);

  const imported = await migrateCloudflareBackup(source);
  assert.deepEqual(imported.imported, { addresses: 1, autoMailboxes: 1, rawMails: 2, sentMessages: 3 });
  assert.equal(imported.sentJsonWithUnimportedAttachments, 1);
  assert.deepEqual(imported.warnings, preflight.warnings);
  assert.doesNotMatch(JSON.stringify(imported), /unimported-attachment/);
  assert.equal(imported.existingMailboxes, 1);
  assert.equal(imported.hasFailures, true);
  const [inbound] = inbox.values();
  assert.equal(inbound[1], existing.id);
  assert.equal(inbound[8], 'Archived email');
  assert.match(inbound[11], /Historical body/);
  assert.deepEqual(inbound[12], Buffer.from(mime));
  assert.equal(JSON.parse(inbound[13]).sourceId, '1');
  assert.equal(inbound[17], false);
  assert.equal(inbound[19].toISOString(), '2024-02-03T04:05:06.000Z');
  assert.equal(attachments.length, 3);
  assert.equal(attachments.at(-1)[0], 'sent-3');
  assert.ok(attachments.every((item) => item[1] === 'test.txt' && item[5].toString() === 'abc'));
  const [v2, old] = sent.values();
  assert.equal(v2[5], 'Sent v2');
  assert.match(v2[7], /Sent HTML/);
  assert.deepEqual(JSON.parse(v2[2]), ['reader@example.org']);
  assert.equal(old[6], 'Legacy text');
  assert.deepEqual(JSON.parse(old[3]), ['copy@example.org']);
  assert.equal(notices, 0);
  assert.ok(!operations.some((sql) => /outbound_queue|INSERT INTO users|UPDATE users|resolve|FROM aliases/i.test(sql)));
  assert.doesNotMatch(JSON.stringify(imported), /old-(site-secret|login-password|mailbox-password)/);

  const retry = await migrateCloudflareBackup(source);
  assert.deepEqual(retry.imported, { addresses: 0, autoMailboxes: 0, rawMails: 0, sentMessages: 0 });
  assert.equal(retry.skipped.duplicateMessages, 2);
  assert.equal(retry.skipped.duplicateSent, 3);
  assert.equal(attachments.length, 3);
});

test('preflight accepts JSON D1 byte arrays, rejects empty or unrecognized source layouts clearly', async () => {
  const source = Buffer.from(JSON.stringify({ data: { raw_mails: [
    { id: 1, address: 'test@example.com', raw_blob: [...gzip] },
    { id: 2, address: 'test@example.com', raw_blob: gzip.toJSON() },
    { id: 3, address: 'test@example.com', raw: 'not a MIME email' }
  ] } }));
  const report = await migrateCloudflareBackup(source, { fileName: 'd1.json', dryRun: true });
  assert.equal(report.ready.rawMails, 2);
  assert.equal(report.skipped.rawMails, 1);
  assert.match(report.errors[0], /没有可识别的邮件头/);
  assert.match(report.warnings[0], /缺少 sendbox 表/);
  await assert.rejects(migrateCloudflareBackup(Buffer.from('{}'), { dryRun: true }), /没有找到 address/);
  const empty = await migrateCloudflareBackup(Buffer.from('{"address":[],"raw_mails":[],"sendbox":[]}'), { dryRun: true });
  assert.match(empty.warnings[0], /没有任何邮件记录/);
});

test('preflight reads a gzip BLOB from an uploaded SQLite file without modifying the source', async () => {
  const filename = path.join(root, 'fixture.sqlite');
  const db = new DatabaseSync(filename);
  try {
    db.exec('CREATE TABLE raw_mails (id INTEGER PRIMARY KEY, address TEXT, raw_blob BLOB)');
    db.prepare('INSERT INTO raw_mails VALUES (?, ?, ?)').run(1, 'sqlite@example.com', gzip);
  } finally { db.close(); }
  const before = await fs.readFile(filename);

  const report = await migrateCloudflareBackup(filename, { fileName: 'fixture.sqlite', dryRun: true });
  assert.equal(report.sourceType, 'sqlite');
  assert.equal(report.ready.rawMails, 1);
  assert.equal(report.missingMailboxes, 1);
  assert.deepEqual(await fs.readFile(filename), before);
  assert.deepEqual(await fs.readdir(root), ['fixture.sqlite']);
});
