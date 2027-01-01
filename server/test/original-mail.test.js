import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pool } from '../src/db.js';
import { loadEml } from '../src/mail/export.js';
import { parseAndStoreMail } from '../src/mail/parser.js';

test('SMTP storage and EML export preserve 8-bit MIME including NUL; legacy text stays downloadable', async (t) => {
  const mailbox = { id: 'mailbox', address: 'inbox@example.net' };
  const raw = Buffer.concat([Buffer.from([
    'From: sender@example.org', 'To: inbox@example.net', 'Subject: 8-bit mail',
    'Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: 8bit', '', ''
  ].join('\r\n')), Buffer.from([65, 0, 233, 66, 13, 10])]);
  const legacy = 'Subject: Legacy\r\n\r\n历史邮件';
  let stored;
  t.mock.method(pool, 'connect', async () => ({
    release() {},
    async query(sql, args) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return {};
      if (sql.includes('inbound_storage')) return { rows: [] };
      assert.match(sql, /INSERT INTO messages \(.*\braw_bytes\b/);
      assert.ok(Buffer.isBuffer(args[12]));
      assert.deepEqual(args[12], raw);
      assert.match(args[10], /^AéB/);
      assert.ok(!args[10].includes('\0'));
      stored = { id: args[0], binary: Buffer.from(args[12]) };
      return { rows: [{ id: stored.id }] };
    }
  }));
  t.mock.method(pool, 'query', async (sql, [id, scope, limit]) => {
    if (sql.includes('FROM settings')) return { rows: [] };
    if (sql.includes('FROM mailboxes')) return { rows: [mailbox] };
    assert.match(sql, /coalesce\(m\.raw_bytes, convert_to\(nullif\(m\.raw, ''\), 'UTF8'\)\)/);
    assert.equal(scope, mailbox.id);
    const bytes = id === 'legacy' ? Buffer.from(legacy) : stored.binary;
    return { rows: [{ raw_size: bytes.length, original: bytes.length <= limit ? bytes : null }] };
  });
  const [delivered] = await parseAndStoreMail(raw, [mailbox.address]);
  assert.deepEqual(await loadEml(delivered.id, { mailboxId: mailbox.id, limit: raw.length }), raw);
  assert.deepEqual(await loadEml('legacy', { mailboxId: mailbox.id }), Buffer.from(legacy));
  await assert.rejects(loadEml(delivered.id, { mailboxId: mailbox.id, limit: raw.length - 1 }), { code: 'mail_export_too_large' });
});
