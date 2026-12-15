import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import messages from '../src/routes/messages.js';

test('mailbox pagination scopes every query and preserves the total when a later page disappears', async (t) => {
  const calls = [];
  const boxId = 'c592ca30-2ee9-475e-97f9-99ac429a02e7';
  const item = { id: '38a1a2b5-67d7-4b88-bf67-39a48df7e5ce' };
  t.mock.method(pool, 'query', async (sql, args) => {
    calls.push({ sql, args });
    assert.equal(args[0], boxId);
    if (sql.startsWith('SELECT count(*)')) return { rows: [{ total: 11 }] };
    if (args.at(-1) > 100) return { rows: [] };
    return { rows: [sql.includes(' AS total') ? { ...item, total: 105 } : item] };
  });
  const app = express();
  app.use((req, res, next) => { req.mailbox = { id: boxId, address: 'mailbox@example.com' }; next(); });
  app.use(messages);
  app.use((error, req, res, next) => res.status(error.status || (error.name === 'ZodError' ? 400 : 500)).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = (path, id = boxId) => fetch(`http://127.0.0.1:${server.address().port}/${id}/${path}`);
  const data = async (path) => {
    const response = await request(path);
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };

  for (const limit of [10, 30, 100]) {
    const result = await data(`messages?folder=inbox&search=invoice&page=2&limit=${limit}`);
    assert.equal(result.page, 2);
    assert.equal(result.limit, limit);
    assert.equal(result.total, 105);
    assert.deepEqual(calls.at(-1).args, [boxId, 'inbox', '%invoice%', limit, limit]);
    assert.match(calls.at(-1).sql, /ORDER BY m\.received_at DESC, m\.id DESC/);
  }

  await data('messages');
  assert.deepEqual(calls.at(-1).args, [boxId, 'inbox', 40, 0]);
  assert.match(calls.at(-1).sql, /m\.folder=\$2/);
  assert.match(calls.at(-1).sql, /m\.spam_score,m\.security_tags/);
  assert.doesNotMatch(calls.at(-1).sql, /auth_summary|OVER\(\)/);
  assert.match(calls.at(-1).sql, /SELECT count\(\*\)::int FROM messages m WHERE m\.mailbox_id=\$1 AND m\.folder=\$2/);
  await data('messages?folder=spam');
  assert.deepEqual(calls.at(-1).args, [boxId, 'spam', 40, 0]);
  await data('messages?unread=false');
  assert.match(calls.at(-1).sql, /m.is_unread=false/);
  await data('messages?unread=true');
  assert.match(calls.at(-1).sql, /m.is_unread=true/);

  const vanished = await data('messages?folder=starred&page=15&limit=10');
  assert.deepEqual(vanished.items, []);
  assert.equal(vanished.total, 11);
  assert.match(calls.at(-1).sql, /m\.mailbox_id=\$1 AND m\.is_starred=true/);
  assert.deepEqual(calls.at(-1).args, [boxId]);

  assert.deepEqual(await data('sent'), [item]);
  const drafts = await data('sent?folder=draft&page=2&limit=10&search=recipient');
  assert.equal(drafts.total, 105);
  assert.match(calls.at(-1).sql, /sm\.status='draft'.*ILIKE/s);
  assert.match(calls.at(-1).sql, /ORDER BY sm\.created_at DESC, sm\.id DESC/);
  assert.deepEqual(calls.at(-1).args, [boxId, '%recipient%', 10, 10]);
  const sent = await data('sent?folder=sent&page=1&limit=30');
  assert.equal(sent.limit, 30);
  assert.match(calls.at(-1).sql, /sm\.status<>'draft'/);

  assert.equal((await request('sent?limit=101')).status, 400);
  const beforeInvalid = calls.length;
  for (const collection of ['messages', 'sent']) {
    for (const suffix of ['page=1&page=2', 'limit=10&limit=20', 'page=1e3', 'page=0x10', 'page=', 'page=2147483648', 'page=-1', 'limit=1.5']) {
      assert.equal((await request(`${collection}?${suffix}`)).status, 400, suffix);
    }
  }
  assert.equal((await request('messages', 'not-a-uuid')).status, 400);
  assert.equal((await request('messages/not-a-uuid')).status, 400);
  assert.equal(calls.length, beforeInvalid, 'invalid query and IDs never reach the database');
  assert.equal((await request('messages?limit=10', item.id)).status, 403);
});
