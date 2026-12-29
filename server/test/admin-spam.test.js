import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../src/db.js';
import admin from '../src/routes/admin.js';
import { config } from '../src/config.js';

const id = '38a1a2b5-67d7-4b88-bf67-39a48df7e5ce';

test('admin spam policy is validated, persisted and used to mark messages', async t => {
  const calls = [];
  let currentFolder = 'inbox';
  let policy = { enabled: true, threshold: 6 };
  t.mock.method(pool, 'query', async (sql, args = []) => {
    calls.push({ sql, args });
    if (sql.startsWith('SELECT value FROM settings')) return { rows: [{ value: policy }] };
    if (sql.startsWith('INSERT INTO settings')) { policy = JSON.parse(args[1]); return { rows: [] }; }
    if (sql.startsWith('UPDATE messages SET folder=')) { currentFolder = args[1]; return { rows: [{ id: args[0], folder: currentFolder }] }; }
    if (sql.startsWith('INSERT INTO audit_logs')) return { rows: [] };
    throw new Error('Unexpected query: ' + sql);
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.session = { userId: id, role: req.get('x-role') || 'admin' }; next(); });
  app.use('/admin', admin);
  app.use((error, req, res, next) => res.status(error.status || (error.name === 'ZodError' ? 400 : 500)).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/admin';
  const get = path => fetch(base + path);
  const patch = (path, body, role = 'admin') => fetch(base + path, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-role': role }, body: JSON.stringify(body) });

  let response = await get('/spam-policy');
  assert.equal(response.status, 200);
  const { scanner, ...settings } = (await response.json()).data;
  assert.deepEqual(settings, policy);
  assert.deepEqual(scanner, { state: config.rspamdUrl ? 'unknown' : 'disabled', lastCheck: null,
    consecutiveFailures: 0, failureFolder: config.rspamdQuarantineOnFailure ? 'spam' : 'inbox' });
  assert.equal((await fetch(base + '/spam-policy', { headers: { 'x-role': 'user' } })).status, 403);
  assert.equal((await patch('/spam-policy', { ...policy, scanner })).status, 400);
  response = await patch('/spam-policy', { enabled: false, threshold: 9 });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { enabled: false, threshold: 9 });
  assert.equal((await patch('/spam-policy', { enabled: true, threshold: 0 })).status, 400);
  assert.equal((await patch('/spam-policy', { enabled: true, threshold: 7, unexpected: true })).status, 400);
  assert.equal((await patch('/spam-policy', { enabled: true, threshold: 7 }, 'user')).status, 403);

  response = await patch('/messages/' + id + '/spam', { isSpam: true });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { id, folder: 'spam' });
  assert.equal(currentFolder, 'spam');
  assert.equal((await patch('/messages/' + id + '/spam', { isSpam: false })).status, 200);
  assert.equal(currentFolder, 'inbox');
  assert.equal((await patch('/messages/not-a-uuid/spam', { isSpam: true })).status, 400);
  assert.ok(calls.some(call => call.sql.startsWith('INSERT INTO audit_logs') && call.args[2] === 'admin.spam_policy.update'));
  assert.ok(calls.some(call => call.sql.startsWith('INSERT INTO audit_logs') && call.args[2] === 'admin.message.mark_spam'));
});
