import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../src/db.js';
import { storeReceivedArchive } from '../src/mail/parser.js';

const MiB = 1024 * 1024;
const fixture = content => ({ filename: 'f', contentType: 'a', cid: '', content });

function database(t, { duplicate = false, failBatch = 0 } = {}) {
  const operations = [];
  const batches = [];
  let pending = [];
  let committed = [];
  let released = false;
  t.mock.method(pool, 'connect', async () => ({
    release() { released = true; },
    async query(sql, args = []) {
      operations.push(sql);
      if (sql === 'BEGIN') { pending = []; return {}; }
      if (sql === 'COMMIT') { committed = pending; return {}; }
      if (sql === 'ROLLBACK') { pending = []; return {}; }
      if (sql.includes('inbound_storage')) return { rows: [] };
      if (sql.startsWith('INSERT INTO messages')) {
        if (duplicate) return { rows: [] };
        pending.push({ kind: 'message', id: args[0], raw: args[12] });
        return { rows: [{ id: args[0] }] };
      }
      assert.match(sql, /^INSERT INTO attachments /);
      assert.equal(args.length % 6, 0);
      assert.equal((sql.match(/[$][0-9]+/g) || []).length, args.length);
      assert.ok(sql.endsWith(`$${args.length})`));
      const rows = [];
      for (let i = 0; i < args.length; i += 6) {
        const [messageId, filename, contentType, contentId, size, content] = args.slice(i, i + 6);
        assert.equal(messageId, pending[0].id);
        assert.equal(size, content.length);
        rows.push({ messageId, filename, contentType, contentId, content });
      }
      batches.push(rows);
      if (failBatch && batches.length === failBatch) throw new Error('synthetic batch failure');
      pending.push(...rows);
      return { rowCount: rows.length };
    }
  }));
  return { operations, batches, committed: () => committed, released: () => released };
}

function store(attachments) {
  return storeReceivedArchive(Buffer.from('original MIME'), { subject: 'fixture', text: 'body',
    messageId: '<fixture@example.net>', from: { value: [{ address: 'sender@example.net' }] }, attachments },
  { id: 'mailbox', address: 'inbox@example.net' }, {});
}

test('hundreds of small inbound attachments use bounded batches and preserve every byte in one transaction', async t => {
  const db = database(t);
  const attachments = Array.from({ length: 257 }, (_, index) => ({
    filename: `文件-${index}\0.txt`, contentType: 'text/plain\0', cid: `cid-${index}\0`,
    content: Buffer.from(`attachment ${index}`)
  }));
  const result = await store(attachments);
  assert.ok(result.id);
  assert.deepEqual(db.batches.map(batch => batch.length), [100, 100, 57]);
  const stored = db.batches.flat();
  for (let i = 0; i < attachments.length; i++) {
    assert.deepEqual(stored[i].content, attachments[i].content);
    assert.equal(stored[i].filename, `文件-${i}.txt`);
    assert.equal(stored[i].contentType, 'text/plain');
    assert.equal(stored[i].contentId, `cid-${i}`);
  }
  assert.equal(db.committed().length, 258);
  assert.equal(db.operations[0], 'BEGIN');
  assert.equal(db.operations.at(-1), 'COMMIT');
  assert.ok(db.released());
});

test('inbound batches split at the byte budget while retaining large, empty and normalized attachments', async t => {
  const db = database(t);
  // Two bytes of metadata ('f' and 'a') make the first two exactly 4 MiB.
  const first = Buffer.alloc(2 * MiB - 2, 1);
  const second = Buffer.alloc(2 * MiB - 2, 2);
  const big = Buffer.alloc(20 * MiB, 3);
  await store([fixture(first), fixture(second), fixture(Buffer.from('tail')), fixture(big),
    { content: Buffer.alloc(0) }, {}, fixture(Buffer.alloc(20 * MiB + 1))]);
  assert.deepEqual(db.batches.map(batch => batch.length), [2, 1, 1, 1]);
  const stored = db.batches.flat();
  assert.equal(stored.length, 5);
  assert.equal(stored[0].content, first);
  assert.equal(stored[1].content, second);
  assert.equal(stored[3].content, big);
  assert.equal(stored[4].content.length, 0);
  assert.equal(stored[4].filename, 'attachment.bin');
  assert.equal(stored[4].contentType, 'application/octet-stream');
  assert.equal(stored[4].contentId, null);
  for (const batch of db.batches) {
    const bytes = batch.reduce((sum, row) => sum + row.content.length + Buffer.byteLength(row.filename)
      + Buffer.byteLength(row.contentType) + Buffer.byteLength(row.contentId || ''), 0);
    assert.ok(batch.length === 1 || bytes <= 4 * MiB);
  }
});

test('a later attachment batch failure rolls back the message and all earlier batches', async t => {
  const db = database(t, { failBatch: 2 });
  await assert.rejects(store(Array.from({ length: 150 }, () => fixture(Buffer.from('part')))), /synthetic batch failure/);
  assert.deepEqual(db.committed(), []);
  assert.equal(db.operations.at(-1), 'ROLLBACK');
  assert.ok(db.released());
});

test('duplicate inbound MIME does not insert attachment batches', async t => {
  const db = database(t, { duplicate: true });
  assert.equal(await store([fixture(Buffer.from('part'))]), null);
  assert.deepEqual(db.batches, []);
  assert.equal(db.operations.at(-1), 'COMMIT');
});
