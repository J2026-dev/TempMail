import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import { csrfGuard } from '../src/http.js';
import adminRoutes from '../src/routes/admin.js';

const alice = '9da3ae20-96cb-4ec7-87d2-d4785b46991c';
const bob = 'a3f3d3d5-8d9f-48e0-8481-6d188fdddc39';
const carol = 'abfc42e5-97ba-4df3-a2e1-5ef26531758d';
const dave = 'dab040de-e665-4cb4-b9c6-b9c7f4673590';
const active = { role: 'admin', status: 'active' };

test('account deletion requires admin and CSRF, preserves mailboxes and never removes the last active admin', async (t) => {
  const users = new Map([[alice, active], [bob, active], [carol, { role: 'user', status: 'active' }], [dave, { role: 'admin', status: 'disabled' }]]);
  const audited = [];
  const revoked = [];
  const count = () => [...users.values()].filter((user) => user.role === 'admin' && user.status === 'active').length;
  let queued = Promise.resolve();
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.includes('INSERT INTO audit_logs')) { audited.push([args[2], args[4]]); return {}; }
    if (sql.startsWith('SELECT count(*)::int AS count')) return { rows: [{ count: count() }] };
    if (sql.startsWith('SELECT u.id,u.email,u.role')) return { rows: [] };
    assert.fail(`Unexpected query: ${sql}`);
  });
  t.mock.method(pool, 'connect', async () => {
    let unlock;
    return {
      release() { assert.equal(unlock, undefined); },
      async query(sql, args = []) {
        const [id] = args;
        if (sql === 'BEGIN') return {};
        if (sql === 'COMMIT' || sql === 'ROLLBACK') { unlock?.(); unlock = undefined; return {}; }
        if (sql === 'SELECT pg_advisory_xact_lock(74198, 71202)') {
          const previous = queued;
          queued = new Promise((resolve) => { unlock = resolve; });
          await previous;
          return {};
        }
        assert.ok(unlock, 'admin changes must take the transaction lock');
        if (sql.startsWith('SELECT role,status FROM users')) return { rows: users.has(id) ? [users.get(id)] : [] };
        if (sql.startsWith('SELECT count(*)::int AS count')) return { rows: [{ count: count() }] };
        if (sql === 'DELETE FROM users WHERE id=$1') { users.delete(id); return {}; }
        if (sql.startsWith('UPDATE users SET status=')) {
          const [status, userId] = args;
          const user = { ...users.get(userId), id: userId, status };
          users.set(userId, user);
          return { rows: [user] };
        }
        if (/^(?:UPDATE api_keys SET revoked_at|DELETE FROM (?:telegram_links|telegram_link_trash|telegram_bind_codes|sessions) WHERE)/.test(sql)) {
          revoked.push([id, sql.split(' ')[sql.startsWith('UPDATE') ? 1 : 2]]);
          return {};
        }
        assert.fail(`Unexpected query, account deletion must not delete mailbox data: ${sql}`);
      }
    };
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { userId: req.get('x-test-user') || alice, role: req.get('x-test-role') || 'admin', csrf_token: 'test-only' };
    next();
  });
  app.use(csrfGuard);
  app.use(adminRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ code: error.code }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/users`;
  const request = (id, { actor = alice, role = 'admin', csrf = true, body } = {}) => fetch(`${base}/${id}`, {
    method: body ? 'PATCH' : 'DELETE',
    headers: { 'Content-Type': 'application/json', 'X-Test-User': actor, 'X-Test-Role': role, ...(csrf ? { 'X-CSRF-Token': 'test-only' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });

  assert.equal((await request(carol, { role: 'user' })).status, 403);
  assert.equal((await request(carol, { csrf: false })).status, 403);
  assert.equal((await (await request(alice)).json()).code, 'self_delete');
  assert.equal((await (await request(alice.toUpperCase(), { body: { role: 'user' } })).json()).code, 'self_demote');
  assert.equal((await request(carol)).status, 200);
  assert.deepEqual(revoked.filter(([id]) => id === carol).map(([, table]) => table),
    ['api_keys', 'telegram_bind_codes', 'telegram_links', 'telegram_link_trash', 'sessions']);
  assert.equal((await request(carol)).status, 404);
  assert.equal((await (await fetch(`${base}?search=no-match`)).json()).data.activeAdmins, 2);

  // Both requests have already loaded their admin session, but only one can win.
  const results = await Promise.all([request(bob, { actor: alice }), request(alice, { actor: bob, body: { status: 'disabled' } })]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  assert.equal((await results.find((response) => response.status === 409).json()).code, 'last_admin');
  assert.equal(count(), 1);
  const remaining = [...users].find(([, user]) => user.status === 'active')[0];
  assert.equal((await (await request(remaining, { actor: dave })).json()).code, 'last_admin');
  assert.equal((await request(dave, { actor: remaining })).status, 200);
  assert.ok(audited.some(([action, id]) => action === 'admin.user.delete' && id === carol));
});
