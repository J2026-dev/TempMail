import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrap, resetAdminPasswords } from '../src/bootstrap.js';
import { loadSession } from '../src/auth.js';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { hashSessionToken } from '../src/http.js';
import { verifyUserPassword } from '../src/security.js';

test('bootstrap revokes sessions only for users whose passwords it changes', async (t) => {
  const priorConfig = { ...config };
  const reset = process.env.ADMIN_FORCE_RESET;
  t.after(() => {
    Object.assign(config, priorConfig);
    if (reset === undefined) delete process.env.ADMIN_FORCE_RESET;
    else process.env.ADMIN_FORCE_RESET = reset;
  });
  Object.assign(config, {
    adminEmail: 'admin@example.com', adminPassword: 'synthetic-password',
    defaultDomain: '', webDomain: '', publicIp: '', smtpHostname: ''
  });
  const users = [{ id: 'a', role: 'admin' }, { id: 'b', role: 'admin' }, { id: 'c', role: 'user' }];
  const sessions = new Map([...users.map(({ id }) => [id, { user_id: id, user_status: 'active' }]), ['m', { mailbox_id: 'm' }]]);
  let writes = 0;
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.startsWith('SELECT id FROM users WHERE role')) return { rows: users.filter((u) => u.role === args[0]).slice(0, 1) };
    if (sql.startsWith('SELECT id FROM users WHERE lower(email)')) return { rows: [users[0]] };
    if (sql.includes('FROM sessions s')) return { rows: [...sessions].filter(([id]) => hashSessionToken(id) === args[0]).map(([, row]) => row) };
    assert.match(sql, /RETURNING id\s*\), revoked AS \(UPDATE api_keys SET revoked_at=now\(\) WHERE user_id IN \(SELECT id FROM changed\) AND revoked_at IS NULL\)\s*DELETE FROM sessions WHERE user_id IN \(SELECT id FROM changed\)/);
    const targets = /WHERE role='admin'/.test(sql) ? users.filter((u) => u.role === 'admin') : users.filter((u) => u.id === args[0]);
    assert.ok(await verifyUserPassword(config.adminPassword, args.at(-1)));
    for (const user of targets) {
      user.role = 'admin';
      for (const [id, row] of sessions) if (row.user_id === user.id) sessions.delete(id);
    }
    writes++;
    return { rows: [] };
  });
  async function hasSession(token) {
    const req = { cookies: { tm_session: token } };
    let cleared = false;
    await loadSession(req, { clearCookie: () => { cleared = true; } }, (error) => assert.ifError(error));
    assert.equal(cleared, !req.session);
    return Boolean(req.session);
  }
  process.env.ADMIN_FORCE_RESET = '0';
  await bootstrap();
  assert.equal(writes, 0);
  assert.ok(await hasSession('a'));
  process.env.ADMIN_FORCE_RESET = '1';
  await bootstrap();
  assert.equal(writes, 1);
  for (const token of ['a', 'b']) assert.equal(await hasSession(token), false);
  for (const token of ['c', 'm']) assert.ok(await hasSession(token));

  // On first setup an existing ordinary account may be promoted, also invalidating its session.
  process.env.ADMIN_FORCE_RESET = '0';
  users.forEach((user) => { user.role = 'user'; });
  sessions.set('a', { user_id: 'a', user_status: 'active' });
  await bootstrap();
  assert.equal(writes, 2);
  assert.equal(users[0].role, 'admin');
  assert.equal(await hasSession('a'), false);
  assert.ok(await hasSession('c'));
  assert.ok(await hasSession('m'));
});

test('admin reset enforces login password limits before writing', async t => {
  const query = t.mock.method(pool, 'query', async () => ({ rows: [] }));
  for (const value of [null, 'a'.repeat(9), 'a'.repeat(257)]) {
    await assert.rejects(resetAdminPasswords(value), /10 至 256/);
  }
  assert.equal(query.mock.callCount(), 0);
  for (const size of [10, 256]) await resetAdminPasswords('a'.repeat(size));
  assert.equal(query.mock.callCount(), 2);
});
