import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadSession } from '../src/auth.js';
import { pool } from '../src/db.js';
import { httpErrorHandler } from '../src/http-errors.js';
import { ApiError, hashSessionToken } from '../src/http.js';
import agent from '../src/routes/agent.js';
import keys from '../src/routes/keys.js';
import mailboxes from '../src/routes/mailboxes.js';
import { sha256 } from '../src/security.js';

const userId = '10000000-0000-4000-8000-000000000001';
const mailboxId = '10000000-0000-4000-8000-000000000002';
const otherUserId = '10000000-0000-4000-8000-000000000003';
const now = Date.parse('2026-12-01T00:00:00Z');
const cookie = 'synthetic-session-cookie';
const key = 'tm_synthetic-mailbox-key';
const activeMailbox = {
  owner_user_id: userId, mailbox_address: 'box@example.test',
  domain_status: 'active', deleted_at: null, disabled: false, expires_at: null
};
const unavailableMailboxes = [
  ['pending domain', { ...activeMailbox, domain_status: 'pending' }],
  ['disabled domain', { ...activeMailbox, domain_status: 'disabled' }],
  ['missing domain', { ...activeMailbox, domain_status: null }],
  ['soft-deleted mailbox', { ...activeMailbox, deleted_at: new Date(now - 1) }],
  ['disabled mailbox', { ...activeMailbox, disabled: true }],
  ['expired mailbox', { ...activeMailbox, expires_at: new Date(now - 1) }],
  ['expiry at the current instant', { ...activeMailbox, expires_at: new Date(now) }],
  ['missing mailbox', null]
];

// Dispatch through the Express routers without opening a socket.
function request(router, { url = '/', method = 'GET', body, session, authorization } = {}) {
  const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams);
  const req = { url, method, query, body, session, get: name => name === 'authorization' ? authorization : undefined };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); }
    };
    router.handle(req, res, error => {
      if (error instanceof ApiError) return httpErrorHandler(error, req, res);
      reject(error || new Error('No matching route'));
    });
  });
}

test('mailbox sessions require a live mailbox and clear invalid cookies without affecting account sessions', async t => {
  t.mock.method(Date, 'now', () => now);
  const tokenHash = hashSessionToken(cookie);
  const session = { id: 'session', token_hash: tokenHash, csrf_token: 'synthetic-csrf' };
  let row;
  const queries = [];
  t.mock.method(pool, 'query', async (sql, params) => {
    assert.deepEqual(params, [tokenHash]);
    if (sql.includes('FROM sessions s')) {
      assert.match(sql, /LEFT JOIN mailboxes m ON m\.id = s\.mailbox_id/);
      assert.match(sql, /LEFT JOIN domains d ON d\.id = m\.domain_id/);
      assert.match(sql, /m\.deleted_at, m\.expires_at, d\.status AS domain_status/);
      queries.push('lookup');
      return { rows: row ? [row] : [] };
    }
    assert.equal(sql, 'DELETE FROM sessions WHERE token_hash = $1');
    queries.push('delete');
    return { rows: [] };
  });

  async function load() {
    queries.length = 0;
    const req = { cookies: { tm_session: cookie } };
    const cleared = [];
    let nextCalls = 0;
    await loadSession(req, { clearCookie: name => cleared.push(name) }, error => {
      assert.ifError(error);
      nextCalls++;
    });
    assert.equal(nextCalls, 1);
    return { session: req.session, cleared };
  }

  row = { ...session, ...activeMailbox, mailbox_id: mailboxId, expires_at: new Date(now + 1) };
  const mailbox = await load();
  assert.equal(mailbox.session.mailboxId, mailboxId);
  assert.equal(mailbox.session.mailboxAddress, activeMailbox.mailbox_address);
  assert.deepEqual(mailbox.cleared, []);
  assert.deepEqual(queries, ['lookup']);

  for (const [label, mailbox] of unavailableMailboxes) {
    row = { ...session, mailbox_id: mailboxId, ...mailbox };
    assert.deepEqual(await load(), { session: undefined, cleared: ['tm_session'] }, label);
    assert.deepEqual(queries, ['lookup', 'delete'], label);
  }

  row = undefined;
  assert.deepEqual(await load(), { session: undefined, cleared: ['tm_session'] });
  assert.deepEqual(queries, ['lookup']);

  row = { ...session, user_id: userId, user_status: 'active', mailbox_id: null, domain_status: null };
  const account = await load();
  assert.equal(account.session.userId, userId);
  assert.deepEqual(account.cleared, []);
  assert.deepEqual(queries, ['lookup']);
});

test('unavailable bound Agent keys return 403 for identity, mailbox list and explicit mailbox reads', async t => {
  t.mock.method(Date, 'now', () => now);
  const accountKey = { id: 'key', user_id: userId, user_status: 'active', scopes: ['read'] };
  const mailboxView = { id: mailboxId, address: activeMailbox.mailbox_address };
  const explicitRead = `/latest?address=${encodeURIComponent(mailboxView.address)}`;
  let row = { ...accountKey, mailbox_id: mailboxId, ...activeMailbox };
  const queries = [];
  t.mock.method(pool, 'query', async (sql, params) => {
    if (sql.includes('FROM api_keys k')) {
      assert.match(sql, /LEFT JOIN mailboxes m ON m\.id=k\.mailbox_id/);
      assert.match(sql, /LEFT JOIN domains d ON d\.id=m\.domain_id/);
      assert.match(sql, /m\.owner_user_id,m\.disabled,m\.deleted_at,m\.expires_at,d\.status AS domain_status/);
      assert.deepEqual(params, [sha256(key)]);
      queries.push('lookup');
      return { rows: [row] };
    }
    if (sql.startsWith('UPDATE api_keys SET last_used_at')) {
      queries.push('usage');
      return { rows: [] };
    }
    if (sql.includes('FROM messages')) {
      assert.deepEqual(params, [mailboxId]);
      queries.push('latest message');
      return { rows: [] };
    }
    assert.match(sql, /WHERE m\.id=\$1[\s\S]+AND m\.owner_user_id=\$2/);
    assert.deepEqual(params, sql.includes('lower(m.address)') ? [mailboxId, userId, mailboxView.address] : [mailboxId, userId]);
    queries.push('bound mailbox');
    return { rows: [mailboxView] };
  });
  const get = url => request(agent, { url, authorization: `Bearer ${key}` });

  assert.equal((await get('/me')).data.data.mailboxId, mailboxId);
  assert.deepEqual(queries.splice(0), ['lookup', 'usage']);
  assert.deepEqual(await get('/mailboxes'), { status: 200, data: { ok: true, data: [mailboxView] } });
  assert.deepEqual(queries.splice(0), ['lookup', 'usage', 'bound mailbox']);
  assert.deepEqual(await get(explicitRead), { status: 200, data: { ok: true, data: { mailbox: mailboxView, message: null } } });
  assert.deepEqual(queries.splice(0), ['lookup', 'usage', 'bound mailbox', 'latest message']);

  const unavailable = {
    status: 403, data: { ok: false, error: { code: 'mailbox_unavailable', message: 'API Key 绑定的邮箱不可用' } }
  };
  for (const [label, mailbox] of [
    ...unavailableMailboxes,
    ['transferred mailbox', { ...activeMailbox, owner_user_id: otherUserId }],
    ['unowned mailbox', { ...activeMailbox, owner_user_id: null }]
  ]) {
    row = { ...accountKey, mailbox_id: mailboxId, ...mailbox };
    for (const url of ['/me', '/mailboxes', explicitRead]) {
      assert.deepEqual(await get(url), unavailable, `${label}: ${url}`);
      assert.deepEqual(queries.splice(0), ['lookup'], `${label}: ${url}`);
    }
  }
});

test('an unbound Agent read key can list and explicitly read a shared mailbox', async t => {
  const shared = { id: mailboxId, address: activeMailbox.mailbox_address };
  t.mock.method(pool, 'query', async (sql, params) => {
    if (sql.includes('FROM api_keys k')) return { rows: [{
      id: 'key', user_id: userId, user_status: 'active', mailbox_id: null, scopes: ['read']
    }] };
    if (sql.startsWith('UPDATE api_keys SET last_used_at')) return { rows: [] };
    if (sql.includes('FROM messages')) {
      assert.deepEqual(params, [shared.id]);
      return { rows: [] };
    }
    assert.match(sql, /LEFT JOIN mailbox_members mm ON mm\.mailbox_id=m\.id AND mm\.user_id=\$1/);
    assert.match(sql, /m\.owner_user_id=\$1 OR mm\.permission=ANY\(\$2::text\[\]\)/);
    assert.deepEqual(params, sql.includes('lower(m.address)')
      ? [userId, ['read', 'write', 'manage'], shared.address]
      : [userId, ['read', 'write', 'manage']]);
    return { rows: [shared] };
  });
  const get = url => request(agent, { url, authorization: `Bearer ${key}` });

  assert.deepEqual(await get('/mailboxes'), { status: 200, data: { ok: true, data: [shared] } });
  assert.deepEqual(await get(`/latest?address=${encodeURIComponent(shared.address)}`), {
    status: 200, data: { ok: true, data: { mailbox: shared, message: null } }
  });
});

test('Web mailbox and key lists expose the binding flags consumed by Settings', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('now', () => new Date(now).toISOString());
  db.exec(`
    CREATE TABLE domains (id TEXT, name TEXT, status TEXT);
    CREATE TABLE mailboxes (id TEXT, address TEXT, label TEXT, owner_user_id TEXT, domain_id TEXT,
      expires_at TEXT, disabled BOOLEAN DEFAULT FALSE, deleted_at TEXT, can_send BOOLEAN, can_receive BOOLEAN, created_at TEXT);
    CREATE TABLE mailbox_members (mailbox_id TEXT, user_id TEXT, permission TEXT);
    CREATE TABLE messages (mailbox_id TEXT, folder TEXT, is_unread BOOLEAN);
    CREATE TABLE api_keys (id TEXT, user_id TEXT, mailbox_id TEXT, name TEXT, prefix TEXT, scopes TEXT,
      last_used_at TEXT, expires_at TEXT, revoked_at TEXT, created_at TEXT);
    INSERT INTO domains VALUES ('active', 'example.test', 'active'), ('disabled', 'disabled.example.test', 'disabled');
  `);
  const insertMailbox = db.prepare(`INSERT INTO mailboxes (id,address,owner_user_id,domain_id,expires_at,disabled,deleted_at)
    VALUES (?,?,?,?,?,?,?)`);
  const insertKey = db.prepare('INSERT INTO api_keys (id,user_id,mailbox_id) VALUES (?,?,?)');
  const atExpiry = new Date(now).toISOString();
  for (const [id, owner, domain = 'active', expiry = null, disabled = 0, deleted = null] of [
    ['owned', userId],
    ['future', userId, 'active', new Date(now + 1).toISOString()],
    ['expired', userId, 'active', atExpiry],
    ['disabled', userId, 'active', null, 1],
    ['disabled-domain', userId, 'disabled'],
    ['deleted', userId, 'active', null, 0, atExpiry],
    ['shared', otherUserId],
    ['mailbox-login', null]
  ]) {
    insertMailbox.run(id, `${id}@example.test`, owner, domain, expiry, disabled, deleted);
    insertKey.run(id, userId, id);
  }
  db.prepare('INSERT INTO mailbox_members VALUES (?,?,?)').run('shared', userId, 'read');
  insertKey.run('unbound', userId, null);

  t.mock.method(pool, 'query', async (sql, params) => {
    // Run the list SQL on fixture rows. SQLite has no PostgreSQL ::int cast or Boolean wire type.
    const bindings = Object.fromEntries(params.map((value, index) => [`$${index + 1}`, value]));
    const rows = db.prepare(sql.replace('count(*)::int', 'count(*)')).all(bindings);
    for (const row of rows) {
      for (const flag of ['can_bind_api_key', 'mailbox_bound', 'mailbox_available']) {
        if (row[flag] === 0 || row[flag] === 1) row[flag] = Boolean(row[flag]);
      }
    }
    return { rows };
  });

  const session = { userId, mailboxId: null };
  const boxes = await request(mailboxes, { session });
  assert.equal(boxes.status, 200);
  assert.deepEqual(Object.fromEntries(boxes.data.data.map(box => [box.id, box.can_bind_api_key])), {
    owned: true, future: true, expired: false, disabled: false, 'disabled-domain': false, shared: false
  });
  const mailboxSession = await request(mailboxes, { session: { userId: null, mailboxId: 'mailbox-login' } });
  assert.deepEqual(mailboxSession.data.data.map(box => [box.id, box.can_bind_api_key]), [['mailbox-login', false]]);

  const keyList = await request(keys, { session });
  assert.equal(keyList.status, 200);
  assert.deepEqual(Object.fromEntries(keyList.data.data.map(key => [key.id, [key.mailbox_bound, key.mailbox_available]])), {
    owned: [true, true], future: [true, true], expired: [true, false], disabled: [true, false],
    'disabled-domain': [true, false], deleted: [true, false], shared: [true, false],
    'mailbox-login': [true, false], unbound: [false, true]
  });
});

test('Key issuance validates locked mailbox and domain rows before inserting and keeps account Keys unbound', async t => {
  t.mock.method(Date, 'now', () => now);
  const session = { id: 'account-session', userId, role: 'admin' };
  const steps = [];
  let mailbox = activeMailbox;
  t.mock.method(pool, 'query', async sql => {
    assert.match(sql, /INSERT INTO audit_logs/);
    steps.push('audit');
    return { rows: [] };
  });
  t.mock.method(pool, 'connect', async () => ({
    release() {},
    async query(sql, params) {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
        steps.push(sql);
        return { rows: [] };
      }
      if (sql.includes('FROM users')) {
        assert.deepEqual(params, [userId]);
        steps.push('account');
        return { rows: [{ id: userId }] };
      }
      if (sql.includes('FROM mailboxes m')) {
        assert.match(sql, /JOIN domains d ON d\.id=m\.domain_id/);
        assert.match(sql, /m\.disabled,m\.expires_at,d\.status AS domain_status/);
        assert.match(sql, /m\.id=\$1 AND m\.owner_user_id=\$2 AND m\.deleted_at IS NULL/);
        assert.match(sql, /FOR UPDATE OF m FOR SHARE OF d/);
        assert.deepEqual(params, [mailboxId, userId]);
        steps.push('mailbox');
        const matches = mailbox?.owner_user_id === userId && !mailbox.deleted_at && mailbox.domain_status !== null;
        return { rows: matches ? [mailbox] : [] };
      }
      if (sql.includes('FROM sessions')) {
        assert.deepEqual(params, [session.id, userId]);
        steps.push('session');
        return { rows: [{ id: session.id }] };
      }
      assert.match(sql, /INSERT INTO api_keys/);
      assert.equal(params[0], userId);
      steps.push(`insert:${params[1]}`);
      return { rows: [{ id: 'new-key' }] };
    }
  }));
  const issue = mailboxId => request(keys, { method: 'POST', session, body: { name: 'fixture', mailboxId } });

  assert.equal((await issue(mailboxId)).status, 201);
  assert.deepEqual(steps.splice(0), ['BEGIN', 'account', 'mailbox', 'session', `insert:${mailboxId}`, 'COMMIT', 'audit']);

  for (const [label, candidate] of [
    ...unavailableMailboxes,
    ['someone else’s mailbox', { ...activeMailbox, owner_user_id: otherUserId }],
    ['unowned mailbox', { ...activeMailbox, owner_user_id: null }]
  ]) {
    mailbox = candidate;
    const owned = mailbox?.owner_user_id === userId && !mailbox.deleted_at && mailbox.domain_status !== null;
    const { status, data } = await issue(mailboxId);
    assert.equal(status, 403, label);
    assert.equal(data.error.code, owned ? 'mailbox_unavailable' : 'mailbox_forbidden', label);
    assert.deepEqual(steps.splice(0), ['BEGIN', 'account', 'mailbox', 'ROLLBACK'], label);
  }

  assert.equal((await issue(null)).status, 201);
  assert.deepEqual(steps, ['BEGIN', 'account', 'session', 'insert:null', 'COMMIT', 'audit']);
});
