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
  const sessions = new Map([
    ...users.map(({ id }) => [id, { user_id: id, user_status: 'active' }]),
    ['m', { mailbox_id: 'm', domain_status: 'active' }]
  ]);
  let writes = 0;
  const fakeQuery = async (sql, args) => {
    if (sql.startsWith('SELECT id FROM users WHERE role')) return { rows: users.filter((u) => u.role === args[0]).slice(0, 1) };
    if (sql.startsWith('SELECT id FROM users WHERE lower(email)')) return { rows: [users[0]] };
    if (sql.includes('FROM sessions s')) return { rows: [...sessions].filter(([id]) => hashSessionToken(id) === args[0]).map(([, row]) => row) };
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.startsWith('UPDATE api_keys SET revoked_at')) return { rows: [] };
    if (sql.startsWith('DELETE FROM sessions WHERE user_id=ANY')) {
      for (const [id, row] of sessions) if (args[0].includes(row.user_id)) sessions.delete(id);
      return { rows: [] };
    }
    assert.match(sql, /^UPDATE users SET.*RETURNING id/);
    const targets = /WHERE role='admin'/.test(sql) ? users.filter(u => u.role === 'admin') : users.filter(u => u.id === args[0]);
    assert.ok(await verifyUserPassword(config.adminPassword, args.at(-1)));
    for (const target of targets) target.role = 'admin';
    writes++;
    return { rows: targets };
  };
  t.mock.method(pool, 'query', fakeQuery);
  t.mock.method(pool, 'connect', async () => ({ query: fakeQuery, release() {} }));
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
  const operations = [];
  const query = async sql => { operations.push(sql); return { rows: [] }; };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  for (const value of [null, 'a'.repeat(9), 'a'.repeat(257)]) {
    await assert.rejects(resetAdminPasswords(value), /10 至 256/);
  }
  assert.equal(operations.length, 0);
  for (const size of [10, 256]) await resetAdminPasswords('a'.repeat(size));
  assert.equal(operations.filter(sql => sql.startsWith('UPDATE users')).length, 2);
});
