import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../src/db.js';
import { clearRateLimitBuckets } from '../src/http.js';
import auth from '../src/routes/auth.js';
import mailboxes from '../src/routes/mailboxes.js';
import { TelegramService } from '../src/telegram.js';
import { mailboxCreationPolicy } from '../src/mailbox-creation.js';
import { defaultMailboxHours, quickCreationState, temporaryPeriods } from '../../web/src/lib/mailbox-creation.js';

const box = '10000000-0000-4000-8000-000000000002';
const account = { userId: '10000000-0000-4000-8000-000000000001', csrf_token: 'fixture' };
const now = Date.parse('2026-12-01T00:00:00Z');
const guest = { mailboxId: box };

function request(router, method, url, body, session) {
  return new Promise((resolve, reject) => {
    const req = { method, url, body, session, ip: '192.0.2.10', get() { return ''; } };
    const res = {
      cookie() { this.signedIn = true; },
      status(status) { this.statusCode = status; return this; },
      json({ data }) { resolve({ status: this.statusCode, data, signedIn: this.signedIn }); }
    };
    router.handle(req, res, error => reject(error || new Error('Route not found')));
  });
}

function fixture(t) {
  clearRateLimitBuckets();
  t.mock.method(Date, 'now', () => now);
  const state = {
    settings: {
      anonymous_mailbox_enabled: true, anonymous_permanent_mailbox_enabled: false,
      anonymous_mailbox_can_send: false, default_mailbox_can_send: true,
      default_mailbox_can_receive: true, default_domain: 'example.test', temp_mailbox_ttl_hours: 12,
      telegram_default_mailbox_mode: 'permanent', telegram_privileged_user_ids: ['100']
    },
    locked: {}, steps: [], expires: new Date(now + 12 * 3600_000), inserts: [], updates: 0
  };
  const query = async (sql, args = []) => {
    const rows = (...rows) => ({ rows, rowCount: rows.length });
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) state.steps.push(sql);
    else if (sql.includes('FROM settings')) {
      const locked = sql.includes('FOR SHARE');
      if (locked) state.steps.push('policy');
      const values = locked ? { ...state.settings, ...state.locked } : state.settings;
      if (sql.startsWith('SELECT value FROM settings')) return args[0] in values ? rows({ value: values[args[0]] }) : rows();
      return rows(...args[0].filter(key => key in values).map(key => ({ key, value: values[key] })));
    } else if (sql.includes('FROM domains')) {
      if (sql.includes('FOR SHARE')) state.steps.push('domain');
      return rows({ id: 'domain', name: 'example.test' });
    } else if (sql.startsWith('INSERT INTO users')) return rows({ id: account.userId, role: 'user' });
    else if (sql.includes('FROM users')) return rows({ id: account.userId });
    else if (sql.includes('count(*)')) return rows({ n: state.owned || 0 });
    else if (sql.includes('LEFT JOIN mailbox_members')) return rows({ id: box, domain_status: 'active', owner_user_id: account.userId });
    else if (sql.startsWith('SELECT expires_at FROM mailboxes')) return rows({ expires_at: state.expires });
    else if (sql.startsWith('SELECT 1 FROM mailboxes')) return rows();
    else if (sql.startsWith('SELECT id,address,label')) return rows({ id: box });
    else if (sql.startsWith('INSERT INTO mailboxes')) {
      const bot = sql.includes('created_by_type');
      const [expires_at, can_send, can_receive] = args.slice(bot ? 4 : 6);
      const mailbox = { id: box, address: args[0], expires_at, can_send, can_receive };
      state.inserts.push(mailbox);
      state.steps.push('insert');
      return rows(mailbox);
    } else if (sql.startsWith('INSERT INTO telegram_links')) {
      state.steps.push('link');
      if (state.failLink) throw new Error('synthetic link failure');
    } else if (sql.startsWith('UPDATE mailboxes SET')) {
      state.updates++;
      return rows({ id: box });
    } else if (!/^(?:INSERT INTO (sessions|audit_logs)|DELETE FROM sessions|UPDATE api_keys)/.test(sql)) {
      assert.fail('Unexpected query in mailbox fixture');
    }
    return rows();
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  return state;
}

test('guest permissions require explicit grants, respect site defaults and handle absent settings', () => {
  assert.deepEqual(mailboxCreationPolicy({}), {
    enabled: false, permanent: false, canSend: false, canReceive: true, ttlHours: 24
  });
  const config = { anonymous_mailbox_enabled: 'false', anonymous_permanent_mailbox_enabled: 1,
    anonymous_mailbox_can_send: true, default_mailbox_can_send: false, temp_mailbox_ttl_hours: 900 };
  assert.equal(mailboxCreationPolicy(config).enabled, false);
  assert.equal(mailboxCreationPolicy(config).permanent, false);
  assert.equal(mailboxCreationPolicy(config).canSend, false);
  assert.equal(mailboxCreationPolicy(config, { guest: false }).canSend, false);
  assert.equal(mailboxCreationPolicy(config).ttlHours, 24);
});

test('Web creation applies guest defaults and checks permission again before insertion', async t => {
  const state = fixture(t);
  const create = (body, session) => request(auth, 'POST', '/temp', { prefix: 'sample', ...body }, session);
  await assert.rejects(create({ permanent: true }), { status: 403, code: 'guest_permanent_disabled' });
  await assert.rejects(create({}, guest), { status: 403, code: 'mailbox_session_create_forbidden' });
  assert.deepEqual(state.steps, []);
  const temporary = await create({});
  assert.equal(temporary.status, 201);
  assert.equal(temporary.signedIn, true);
  assert.equal(temporary.data.mailbox.canSend, false);
  assert.equal(temporary.data.mailbox.canReceive, true);
  assert.equal(temporary.data.mailbox.expiresAt.getTime(), now + 12 * 3600_000);
  assert.deepEqual(state.steps.splice(0), ['BEGIN', 'policy', 'domain', 'insert', 'COMMIT']);
  state.settings.anonymous_permanent_mailbox_enabled = true;
  state.settings.anonymous_mailbox_can_send = true;
  state.locked.anonymous_permanent_mailbox_enabled = false;
  await assert.rejects(create({ permanent: true }), { status: 403, code: 'guest_permanent_disabled' });
  assert.deepEqual(state.steps.splice(0), ['BEGIN', 'policy', 'ROLLBACK']);
  assert.equal(state.inserts.length, 1);
  state.locked = {};
  const permanent = await create({ permanent: true });
  assert.equal(permanent.data.mailbox.permanent, true);
  assert.equal(permanent.data.mailbox.canSend, true);
  state.settings.anonymous_mailbox_enabled = false;
  await assert.rejects(create({}), { status: 403, code: 'temp_disabled' });
  await assert.rejects(create({ permanent: 'invalid' }), { status: 403, code: 'temp_disabled' });
  const owned = await create({ permanent: true }, account);
  assert.equal(owned.status, 201);
  assert.equal(owned.signedIn, undefined);
  assert.equal(owned.data.mailbox.permanent, true);
});

test('registration requires a true boolean both before hashing and at insertion', async t => {
  const state = fixture(t);
  const register = () => request(auth, 'POST', '/register', { email: 'guest@example.test', password: 'fixture-only' });
  const disabled = { status: 403, code: 'registration_disabled' };
  await assert.rejects(register(), disabled);
  state.settings.registration_enabled = 'false';
  await assert.rejects(register(), disabled);
  assert.deepEqual(state.steps, []);
  state.settings.registration_enabled = true;
  state.locked.registration_enabled = false;
  await assert.rejects(register(), disabled);
  assert.deepEqual(state.steps.splice(0), ['BEGIN', 'policy', 'ROLLBACK']);
  state.locked = {};
  assert.equal((await register()).status, 201);
  assert.deepEqual(state.steps, ['BEGIN', 'policy', 'COMMIT']);
});

test('both account creation paths use the current owner limit, lifetime and send defaults', async t => {
  const state = fixture(t);
  const create = (router, path) => request(router, 'POST', path, { prefix: 'account', domain: 'Example.Test' }, account);
  state.owned = 1;
  for (const [router, path] of [[auth, '/temp'], [mailboxes, '/']]) {
    state.locked = { max_mailbox_per_user: 1 };
    await assert.rejects(create(router, path), { status: 429, code: 'mailbox_quota' });
    assert.equal(state.steps.at(-1), 'ROLLBACK');
    state.locked = { default_mailbox_can_send: false, temp_mailbox_ttl_hours: 8 };
    assert.equal((await create(router, path)).status, 201);
    const mailbox = state.inserts.at(-1);
    assert.equal(mailbox.can_send, false);
    assert.equal(mailbox.expires_at.getTime(), now + 8 * 3600_000);
  }
  assert.equal(state.inserts.length, 2);
});

test('temporary mailbox login cannot extend or remove expiry when guest permanent access is off', async t => {
  const state = fixture(t);
  const edit = (body, session = guest) => request(mailboxes, 'PATCH', '/' + box, body, session);
  const later = new Date(now + 24 * 3600_000).toISOString();
  for (const body of [{ permanent: true }, { expiresAt: null }, { expiresAt: later }]) {
    await assert.rejects(edit(body), { status: 403, code: 'guest_expiry_restricted' });
    assert.equal(state.steps.at(-1), 'ROLLBACK');
  }
  assert.equal(state.updates, 0);
  assert.equal((await edit({ label: 'new' })).data.sessionsRevoked, false);
  assert.equal((await edit({ expiresAt: new Date(now + 3600_000).toISOString() })).status, 200);
  assert.equal((await edit({ permanent: true }, account)).status, 200);
  state.expires = null;
  assert.equal((await edit({ permanent: true })).status, 200);
  state.expires = new Date(now + 3600_000);
  state.settings.anonymous_permanent_mailbox_enabled = true;
  assert.equal((await edit({ permanent: true })).status, 200);
});

test('Telegram /new honors guest flags and atomically creates a mailbox and binding', async t => {
  const state = fixture(t);
  const service = new TelegramService();
  const send = t.mock.method(service, 'send', async () => {});
  const create = (args, user = '200') => service.handleNew(user, user, 'fixture', args);
  await create('sample permanent');
  assert.match(send.mock.calls.at(-1).arguments[1], /当前仅可创建临时邮箱/);
  assert.equal(state.inserts.length, 0);
  assert.deepEqual(state.steps.splice(0), ['BEGIN', 'policy', 'COMMIT']);
  await create('sample');
  assert.deepEqual(state.steps.splice(0), ['BEGIN', 'policy', 'domain', 'insert', 'link', 'COMMIT']);
  assert.equal(state.inserts[0].can_send, false);
  assert.equal(state.inserts[0].expires_at.getTime(), now + 12 * 3600_000);
  state.settings.anonymous_mailbox_enabled = false;
  await create('ordinary');
  assert.equal(state.inserts.length, 1);
  await create('allowed permanent', '100');
  assert.equal(state.inserts[1].can_send, true);
  assert.equal(state.inserts[1].expires_at, null);
  state.locked.telegram_privileged_user_ids = [];
  await create('changed permanent', '100');
  assert.match(send.mock.calls.at(-1).arguments[1], /已关闭匿名邮箱创建/);
  assert.equal(state.inserts.length, 2);
  state.locked = {};
  state.failLink = true;
  await assert.rejects(create('linked 12h', '100'), /synthetic link failure/);
  assert.deepEqual(state.steps.slice(-3), ['insert', 'link', 'ROLLBACK']);
});

test('Telegram /new uses one locked policy for its defaults and keeps explicit arguments', async t => {
  const state = fixture(t);
  const service = new TelegramService();
  t.mock.method(service, 'send', async () => {});
  Object.assign(state.settings, {
    anonymous_permanent_mailbox_enabled: true,
    telegram_default_ttl_hours: 72
  });
  state.locked = {
    default_domain: 'updated.example.test',
    telegram_default_mailbox_mode: 'temporary',
    telegram_default_ttl_hours: 36,
    anonymous_mailbox_can_send: true,
    default_mailbox_can_receive: false
  };
  const create = args => service.handleNew('200', '200', 'fixture', args);
  await create('Sample');
  const [mailbox] = state.inserts;
  assert.equal(mailbox.address, 'sample@updated.example.test');
  assert.equal(mailbox.expires_at.getTime(), now + 36 * 3600_000);
  assert.equal(mailbox.can_send, true);
  assert.equal(mailbox.can_receive, false);

  await create('longterm permanent');
  assert.equal(state.inserts[1].expires_at, null);
  state.locked.telegram_default_mailbox_mode = 'permanent';
  await create('shortterm 12h');
  assert.equal(state.inserts[2].expires_at.getTime(), now + 12 * 3600_000);
  assert.equal(pool.query.mock.callCount(), 0);
  assert.deepEqual(state.steps, Array.from({ length: 3 }, () =>
    ['BEGIN', 'policy', 'domain', 'insert', 'link', 'COMMIT']).flat());
});

test('Telegram /help and /start explain the permanent mailbox restriction', async t => {
  const service = new TelegramService();
  const send = t.mock.method(service, 'send', async () => {});
  for (const text of ['/help', '/start']) {
    await service.handleUpdate({ message: { text, chat: { id: 200, type: 'private' }, from: { id: 200 } } });
    const help = send.mock.calls.at(-1).arguments[1];
    assert.match(help, /\/new \[前缀\].*允许匿名永久创建.*Telegram 特权用户例外/);
  }
});

test('session response exposes only public session fields', async t => {
  fixture(t);
  const result = await request(auth, 'GET', '/me', null, { ...account, id: 'internal', privateField: 'hidden' });
  assert.equal(result.data.authenticated, true);
  assert.equal(result.data.session.userId, account.userId);
  assert.equal(result.data.session.csrf_token, account.csrf_token);
  assert.ok(!('id' in result.data.session));
  assert.ok(!('privateField' in result.data.session));
});

test('quick creation follows confirmed metadata, current login and valid administrator defaults', () => {
  const state = { loaded: false, meta: { anonymousEnabled: true, tempMailboxTtlHours: 12 } };
  assert.equal(quickCreationState(state), 'loading');
  state.loaded = true;
  assert.equal(quickCreationState(state), 'temporary');
  state.meta.anonymousPermanentEnabled = true;
  assert.equal(quickCreationState(state), 'guest');
  state.meta.anonymousEnabled = false;
  assert.equal(quickCreationState(state), 'closed');
  state.meta.anonymousEnabled = null;
  assert.equal(quickCreationState(state), 'unavailable');
  state.session = account;
  assert.equal(quickCreationState(state), 'account');
  state.session = guest;
  assert.equal(quickCreationState(state), 'mailbox');
  state.site = { locked: true };
  assert.equal(quickCreationState(state), 'loading');
  assert.equal(defaultMailboxHours(state.meta), 12);
  assert.deepEqual(temporaryPeriods(state.meta).map(([hours]) => hours), [1, 12, 24, 72, 168, 720]);
  assert.equal(defaultMailboxHours({ tempMailboxTtlHours: -1 }), 24);
  assert.equal(temporaryPeriods({ tempMailboxTtlHours: 24 }).length, 5);
});
