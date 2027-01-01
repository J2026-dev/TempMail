import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../src/db.js';
import { createIdentityLimiter } from '../src/rate-limit.js';
import { clearRateLimitBuckets, rateLimit, rateLimitBucketCount } from '../src/http.js';
import authRoutes from '../src/routes/auth.js';
import { TelegramService } from '../src/telegram.js';

const ACTION_RESERVE = 250;
const BUSY_ACTION_CAPACITY = 10_000 - 10 * ACTION_RESERVE;
const address = (group, index = 0) => `2001:db8:${group}::${index.toString(16)}`;

test.beforeEach(() => clearRateLimitBuckets());
test.afterEach(() => clearRateLimitBuckets());

function useClock(t) {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  return milliseconds => { now += milliseconds; };
}

function run(guard, ip, method = 'POST') {
  let result;
  let calls = 0;
  guard({ method, ip }, {}, error => {
    calls += 1;
    result = error;
  });
  assert.equal(calls, 1);
  return result;
}

function assertRateLimited(error) {
  assert.equal(error?.status, 429);
  assert.equal(error?.code, 'rate_limited');
}

function admitKeys(guard, group, count) {
  for (let index = 0; index < count; index += 1) {
    assert.equal(run(guard, address(group, index)), undefined);
  }
}

test('the allowance stays scoped by key and method and resets at the window boundary', t => {
  const advance = useClock(t);
  const guard = rateLimit({ action: 'auth.register', windowMs: 100, limit: 2 });
  const ip = address(1);

  assert.equal(run(guard, ip), undefined);
  assert.equal(run(guard, ip), undefined);
  assertRateLimited(run(guard, ip));
  assert.equal(run(guard, ip, 'GET'), undefined);
  assert.equal(run(guard, address(1, 1)), undefined);

  advance(99);
  assertRateLimited(run(guard, ip));
  advance(1);
  assert.equal(run(guard, ip), undefined);
  assert.equal(run(guard, ip), undefined);
  assertRateLimited(run(guard, ip));
});

test('shared capacity preserves active counts and leaves each other action its reserve', t => {
  useClock(t);
  const busy = rateLimit({ action: 'auth.temp', limit: 2 });
  admitKeys(busy, 1, BUSY_ACTION_CAPACITY);
  assert.equal(run(busy, address(1)), undefined);
  assertRateLimited(run(busy, address(1, BUSY_ACTION_CAPACITY)));
  assertRateLimited(run(busy, address(1)));
  assert.equal(run(busy, address(1, 1)), undefined);

  for (const action of [
    'default', 'auth.login', 'auth.register',
    'mailboxes.claim.ip', 'mailboxes.claim.user', 'mailbox.invite',
    'mail.draft', 'mail-image', 'site.unlock', 'site.lock'
  ]) {
    const guard = rateLimit({ action, limit: 1 });
    admitKeys(guard, 2, ACTION_RESERVE);
    assertRateLimited(run(guard, address(2, ACTION_RESERVE)));
    assertRateLimited(run(guard, address(2)));
  }

  assert.equal(rateLimitBucketCount(), 10_000);
  assertRateLimited(run(busy, address(1)));
  const telegram = new TelegramService();
  assert.equal(telegram.allowCommand('all:1', 40, 60_000), true);
  assert.equal(telegram.newMailboxAttempts.allow('1'), true);
  clearRateLimitBuckets();
  assert.equal(rateLimitBucketCount(), 0);
  assert.equal(run(busy, address(1)), undefined);
});

test('full reserved and shared pools admit new keys as their earliest slots expire', t => {
  const advance = useClock(t);
  const long = rateLimit({ action: 'auth.temp', windowMs: 1000, limit: 1 });
  const short = rateLimit({ action: 'fixture.short', windowMs: 100, limit: 1 });
  const unlock = rateLimit({ action: 'site.unlock', windowMs: 80, limit: 1 });
  admitKeys(long, 1, BUSY_ACTION_CAPACITY - 2);
  admitKeys(unlock, 2, ACTION_RESERVE);

  advance(10);
  assert.equal(run(short, address(3)), undefined);
  advance(10);
  assert.equal(run(short, address(3, 1)), undefined);
  assertRateLimited(run(unlock, address(2, ACTION_RESERVE)));
  assertRateLimited(run(long, address(1, BUSY_ACTION_CAPACITY)));

  advance(60);
  assert.equal(run(unlock, address(2, ACTION_RESERVE)), undefined);
  assertRateLimited(run(long, address(1, BUSY_ACTION_CAPACITY)));

  advance(30);
  // Reset on lookup moves this bucket behind the next expiry in the shared pool.
  assert.equal(run(short, address(3)), undefined);
  assertRateLimited(run(long, address(1, BUSY_ACTION_CAPACITY)));
  advance(10);
  assert.equal(run(long, address(1, BUSY_ACTION_CAPACITY)), undefined);
  assertRateLimited(run(long, address(1)));
  assertRateLimited(run(short, address(3)));
  assert.equal(rateLimitBucketCount(), BUSY_ACTION_CAPACITY + ACTION_RESERVE);
});

test('login identities have independent bounded counters and cannot fill the shared pool', t => {
  const advance = useClock(t);
  const identity = rateLimit({ action: 'auth.login.identity', windowMs: 100, limit: 30 });
  const existing = address(4);
  for (let i = 0; i < 30; i++) assert.equal(run(identity, existing), undefined);
  admitKeys(identity, 5, 12_000);
  assertRateLimited(run(identity, existing));
  assert.equal(run(identity, address(6)), undefined);
  assert.equal(rateLimitBucketCount(), 0);
  assert.equal(run(rateLimit({ action: 'auth.login' }), address(6)), undefined);
  advance(100);
  assert.equal(run(identity, existing), undefined);
});

test('promotion from identity overflow preserves attempts and expiry even with one hash collision', () => {
  const limiter = createIdentityLimiter(1);
  const allow = (digest, now) => limiter.allow(digest, 3, 100, now);
  assert.equal(allow('00000000', 0), true);
  assert.equal(allow('11112222', 50), true);
  assert.equal(allow('11112222', 55), true);
  assert.equal(allow('11113333', 60), true);
  assert.equal(allow('11112222', 100), true);
  assert.equal(allow('11112222', 149), false);
  assert.equal(allow('11112222', 150), true);
});

test('login charges the source before resolving the identity and still validates malformed input', async t => {
  useClock(t);
  t.mock.method(pool, 'query', () => assert.fail('Unexpected database query'));
  t.mock.method(pool, 'connect', () => assert.fail('Unexpected database connection'));
  const login = (ip, body) => new Promise(resolve => {
    authRoutes.handle({ method: 'POST', url: '/login', ip, body }, {}, resolve);
  });

  // Omit the password so the route ends at validation without authenticating.
  const email = 'identity@example.test';
  for (let index = 0; index < 30; index += 1) {
    const type = index % 2 === 0 ? 'user' : 'mailbox';
    const input = index % 2 === 0 ? email : ` ${email.toUpperCase()} `;
    assert.equal((await login(address(1, index), { email: input, type })).name, 'ZodError');
  }

  const source = address(2);
  for (let index = 0; index < 20; index += 1) {
    assertRateLimited(await login(source, { email, type: 'fixture-invalid-type' }));
  }
  const unread = { get email() { assert.fail('The source limit must run before the identity key'); } };
  assertRateLimited(await login(source, unread));

  const malformed = await login(address(3), { email: { toString: null } });
  assert.equal(malformed.name, 'ZodError');
  assert.ok(malformed.issues.some(issue => issue.path[0] === 'email'));
});

test('Telegram commands preserve fixed-window counts at capacity and reuse the first expired slot', t => {
  const advance = useClock(t);
  const telegram = new TelegramService();
  const bind = index => telegram.allowCommand(`bind:${index}`, 8, 10 * 60_000);
  const all = () => telegram.allowCommand('all:0', 40, 60_000);
  for (let attempt = 0; attempt < 8; attempt += 1) assert.equal(bind(0), true);
  for (let index = 1; index < 9_999; index += 1) assert.equal(bind(index), true);

  advance(10);
  for (let attempt = 0; attempt < 40; attempt += 1) assert.equal(all(), true);
  assert.equal(all(), false);
  assert.equal(bind(9_999), false);
  assert.equal(bind(0), false);
  assert.equal(telegram.commandAttempts.size, 10_000);
  assert.equal(telegram.newMailboxAttempts.allow('0'), true);
  assert.equal(run(rateLimit(), address(1)), undefined);

  advance(59_999);
  assert.equal(bind(9_999), false);
  advance(1);
  assert.equal(bind(9_999), true);
  assert.equal(bind(0), false);
  assert.equal(telegram.commandAttempts.size, 10_000);

  advance(10 * 60_000 - 60_010);
  assert.equal(bind(0), true);
});

test('Telegram mailbox attempts release one rolling allowance at a time and recycle expired users', async t => {
  const advance = useClock(t);
  const telegram = new TelegramService();
  t.mock.method(telegram, 'send', async (_chatId, message) => message);
  t.mock.method(pool, 'query', () => assert.fail('Unexpected database query'));
  t.mock.method(pool, 'connect', async () => ({
    async query(sql) {
      if (sql.startsWith('SELECT key,value FROM settings')) {
        return { rows: [
          { key: 'anonymous_mailbox_enabled', value: true },
          { key: 'default_domain', value: 'example.test' }
        ] };
      }
      if (sql.startsWith('SELECT id FROM domains') || ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) {
        return { rows: [] };
      }
      assert.fail('Unexpected query in mailbox fixture');
    },
    release() {}
  }));

  const create = id => telegram.handleNew(id, id, 'fixture', 'sample');
  const domainUnavailable = '创建失败：默认邮箱域名当前不可用。';
  const limited = '新建邮箱过于频繁，请稍后再试。';
  assert.equal(await create('0'), domainUnavailable);
  assert.equal(await create('1'), domainUnavailable);
  advance(1000);
  for (let attempt = 0; attempt < 4; attempt += 1) assert.equal(await create('0'), domainUnavailable);
  assert.equal(await create('0'), limited);
  for (let id = 2; id < 5_000; id += 1) assert.equal(telegram.newMailboxAttempts.allow(String(id)), true);
  assert.equal(await create('5000'), limited);
  assert.equal(await create('0'), limited);
  assert.equal(telegram.newMailboxAttempts.size, 5_000);
  assert.equal(telegram.allowCommand('all:0', 40, 60_000), true);
  assert.equal(run(rateLimit(), address(1)), undefined);

  advance(60 * 60_000 - 1001);
  assert.equal(await create('0'), limited);
  assert.equal(await create('5000'), limited);
  advance(1);
  assert.equal(await create('5000'), domainUnavailable);
  assert.equal(await create('0'), domainUnavailable);
  assert.equal(await create('0'), limited);

  advance(1000);
  assert.equal(await create('5001'), domainUnavailable);
  for (let attempt = 0; attempt < 4; attempt += 1) assert.equal(await create('0'), domainUnavailable);
  assert.equal(await create('0'), limited);
  assert.equal(telegram.newMailboxAttempts.size, 5_000);
});
