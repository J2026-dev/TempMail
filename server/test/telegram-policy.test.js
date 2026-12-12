import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateTelegramMailboxPrefix,
  isTelegramPrivileged,
  normalizeTelegramUserIds,
  parseTelegramDurationHours,
  parseTelegramNewMailboxArgs,
  resolveTelegramMailboxSelector
} from '../src/telegram-policy.js';

test('Telegram mailbox selector supports current, index, hash index and address', () => {
  const mailboxes = [{ address: 'first@example.com' }, { address: 'second@example.com' }];
  assert.equal(resolveTelegramMailboxSelector(mailboxes).mailbox.address, 'first@example.com');
  assert.equal(resolveTelegramMailboxSelector(mailboxes, '2').mailbox.address, 'second@example.com');
  assert.equal(resolveTelegramMailboxSelector(mailboxes, '#2').index, 2);
  assert.equal(resolveTelegramMailboxSelector(mailboxes, 'SECOND@example.com').mailbox.address, 'second@example.com');
  assert.equal(resolveTelegramMailboxSelector(mailboxes, '3').reason, 'index_out_of_range');
  assert.equal(resolveTelegramMailboxSelector(mailboxes, 'missing@example.com').reason, 'address_not_found');
  assert.equal(resolveTelegramMailboxSelector([], '1').reason, 'empty');
});
test('random Telegram mailbox prefixes are six mixed alphanumeric characters', () => {
  const pattern = /^(?=.*[a-z])(?=.*\d)[a-z\d]{6}$/;
  const seen = new Set();
  for (let i = 0; i < 1000; i += 1) {
    const prefix = generateTelegramMailboxPrefix();
    assert.match(prefix, pattern, `unexpected prefix: ${prefix}`);
    seen.add(prefix);
  }
  assert.ok(seen.size > 900, 'random prefixes should not collide excessively');
});

test('Telegram user ID parsing deduplicates and rejects invalid values', () => {
  const ids = normalizeTelegramUserIds([
    '123456789', '123456789', ' 987654321 ', '0', '-5', 'abc', '', null, '12 34'
  ]);
  assert.deepEqual(ids, ['123456789', '987654321']);
  assert.deepEqual(
    normalizeTelegramUserIds('111, 222;333\n444 444 nope'),
    ['111', '222', '333', '444']
  );
  assert.deepEqual(normalizeTelegramUserIds(undefined), []);
});

test('global chat ID never grants privilege to every group member', () => {
  assert.equal(isTelegramPrivileged({ chatId: '100', userId: '5', globalChatId: '100' }), false);
  assert.equal(isTelegramPrivileged({ chatId: '100', userId: '5', globalChatId: '5' }), false);
  assert.equal(isTelegramPrivileged({ chatId: '100', userId: '5', globalChatId: '999' }), false);
});

test('privileged Telegram user allowlist grants privilege', () => {
  assert.equal(isTelegramPrivileged({
    chatId: '42', userId: '222', globalChatId: '100', privilegedUserIds: ['111', '222']
  }), true);
  assert.equal(isTelegramPrivileged({
    chatId: '42', userId: '333', globalChatId: '100', privilegedUserIds: '111, 222'
  }), false);
});

test('ordinary Telegram users are not privileged', () => {
  assert.equal(isTelegramPrivileged({ chatId: '42', userId: '333', globalChatId: '100', privilegedUserIds: [] }), false);
  assert.equal(isTelegramPrivileged({ chatId: '42', globalChatId: '100' }), false);
  assert.equal(isTelegramPrivileged(), false);
});

test('Telegram new mailbox parser supports defaults, exact durations and permanent mode', () => {
  assert.equal(parseTelegramDurationHours('30m'), 0.5);
  assert.equal(parseTelegramDurationHours('12h'), 12);
  assert.equal(parseTelegramDurationHours('7d'), 168);
  assert.equal(parseTelegramDurationHours('2w'), 336);
  assert.equal(parseTelegramDurationHours('0m'), null);
  assert.equal(parseTelegramDurationHours('721h'), null);

  assert.deepEqual(
    parseTelegramNewMailboxArgs('hello 12h', { defaultMode: 'temporary', defaultTtlHours: 24 }),
    { mode: 'temporary', ttlHours: 12, prefix: 'hello', permanent: false }
  );
  assert.deepEqual(
    parseTelegramNewMailboxArgs('permanent office', { defaultMode: 'temporary', defaultTtlHours: 24 }),
    { mode: 'permanent', ttlHours: 24, prefix: 'office', permanent: true }
  );
  assert.equal(parseTelegramNewMailboxArgs('', { defaultMode: 'permanent', defaultTtlHours: 48 }).permanent, true);
  assert.equal(parseTelegramNewMailboxArgs('', { defaultMode: 'temporary', defaultTtlHours: 48 }).ttlHours, 48);
  assert.match(parseTelegramNewMailboxArgs('mail 12h 7d').error, /只能填写一次/);
  assert.match(parseTelegramNewMailboxArgs('mail permanent 12h').error, /不能同时/);
  assert.match(parseTelegramNewMailboxArgs('one two').error, /参数过多/);
});
