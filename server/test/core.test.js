import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIp } from '../src/net-utils.js';
import { normalizeDomain, normalizeMailboxLocalPart, isUsableCatchAllMailbox } from '../src/domains.js';
import { normalizeEmail, parseAddressList } from '../src/mail/mailer.js';
import { cleanHtml, extractStoredVerificationCode, extractVerificationCode } from '../src/mail/parser.js';
import {
  clearRateLimitBuckets, originGuard, rateLimit, rateLimitBucketCount, sessionCookieOptions
} from '../src/http.js';
import { canCreateMailboxFromSession, mailboxAccessRowAllows, mailboxPermissionAllows } from '../src/auth.js';
import { agentScopeMailboxPermission, resolveMailboxCreatePermissions } from '../src/mailbox-permissions.js';
import { hashAddressPassword, verifyAddressPassword, verifyUserPassword } from '../src/security.js';
import { buildTelegramNewMailText } from '../src/telegram.js';
import { aiChatEndpoint, aiModelsEndpoint, emailContent, telegramAiPlainText } from '../src/ai.js';
import { assertUploadRequestSize, MAX_UPLOAD_REQUEST_BYTES } from '../src/routes/messages.js';

test('AI endpoints normalize compatible base URLs and email content is plain text', () => {
  assert.equal(aiChatEndpoint('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
  assert.equal(aiModelsEndpoint('https://api.example.com/v1/models'), 'https://api.example.com/v1/models');
  assert.throws(() => aiChatEndpoint('http://api.example.com/v1'), /HTTPS/);
  const content = emailContent({
    from_name: '服务通知',
    from_address: 'noreply@example.com',
    to_addresses: [{ address: 'demo@example.com' }],
    subject: '验证码',
    html_body: '<script>alert(1)</script><p>验证码：<b>123456</b></p>'
  });
  assert.match(content, /服务通知/);
  assert.match(content, /123456/);
  assert.doesNotMatch(content, /alert\(1\)|<script|<b>/i);
});
test('Telegram AI output removes Markdown that Telegram cannot render', () => {
  const plain = telegramAiPlainText('## 摘要\n**重点**：验证码为 `123456`\n\n```text\ncode block\n```\n| 项目 | 内容 |\n| --- | --- |\n| 主题 | 登录 |\n\n- 第一项\n* 第二项\n[详情](https://example.com "标题") <b>HTML</b>');
  assert.doesNotMatch(plain, /\*\*|`|^#|\|\s*---|<\/?b>/m);
  assert.match(plain, /摘要/);
  assert.match(plain, /123456/);
  assert.match(plain, /code block/);
  assert.match(plain, /项目 · 内容/);
  assert.match(plain, /• 第二项/);
  assert.match(plain, /详情 \(https:\/\/example\.com\) HTML/);
});
test('isBlockedIp blocks private, loopback, metadata and mapped addresses', () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1'
  ]) {
    assert.equal(isBlockedIp(address), true, address);
  }
  assert.equal(isBlockedIp('1.1.1.1'), false);
  assert.equal(isBlockedIp('2606:4700:4700::1111'), false);
});

test('domain and email normalization reject malformed input', () => {
  assert.equal(normalizeDomain(' Example.COM. '), 'example.com');
  assert.throws(() => normalizeDomain('mail..example.com'));
  assert.equal(normalizeMailboxLocalPart(' Hello_World '), 'hello_world');
  assert.throws(() => normalizeMailboxLocalPart('...'));
  assert.throws(() => normalizeMailboxLocalPart(''));
  assert.equal(normalizeEmail(' User@Example.com '), 'user@example.com');
  assert.equal(normalizeEmail('<script>@example.com'), null);
  assert.deepEqual(
    parseAddressList('A@example.com, b@example.com; A@example.com\ninvalid'),
    ['a@example.com', 'b@example.com']
  );
});

test('mailbox member permissions do not grant manage to write members', () => {
  for (const permission of ['read', 'write', 'manage']) {
    assert.equal(mailboxPermissionAllows(permission, 'read'), true);
  }
  assert.equal(mailboxPermissionAllows('read', 'write'), false);
  assert.equal(mailboxPermissionAllows('write', 'write'), true);
  assert.equal(mailboxPermissionAllows('manage', 'write'), true);
  assert.equal(mailboxPermissionAllows('read', 'manage'), false);
  assert.equal(mailboxPermissionAllows('write', 'manage'), false);
  assert.equal(mailboxPermissionAllows('manage', 'manage'), true);
  assert.equal(mailboxPermissionAllows(null, 'read'), false);
  assert.equal(mailboxPermissionAllows('manage', 'unknown'), false);
});

test('agent scopes map to mailbox member permissions without privilege escalation', () => {
  assert.equal(agentScopeMailboxPermission('read'), 'read');
  assert.equal(agentScopeMailboxPermission('send'), 'write');
  assert.equal(agentScopeMailboxPermission('manage'), 'manage');
  assert.equal(agentScopeMailboxPermission('unknown'), null);
  assert.equal(mailboxPermissionAllows('write', agentScopeMailboxPermission('send')), true);
  assert.equal(mailboxPermissionAllows('read', agentScopeMailboxPermission('send')), false);
  assert.equal(mailboxPermissionAllows('write', agentScopeMailboxPermission('manage')), false);
});

test('mailbox-only sessions cannot create additional mailboxes', () => {
  assert.equal(canCreateMailboxFromSession(null), true);
  assert.equal(canCreateMailboxFromSession({}), true);
  assert.equal(canCreateMailboxFromSession({ userId: 'user-id' }), true);
  assert.equal(canCreateMailboxFromSession({ mailboxId: 'mailbox-id' }), false);
  assert.equal(canCreateMailboxFromSession({ mailboxId: 'mailbox-id', userId: 'user-id' }), true);
});

test('mailbox access rejects disabled, expired and inactive-domain mailboxes', () => {
  const now = Date.now();
  const row = {
    id: 'mailbox-id', owner_user_id: 'owner-id', disabled: false,
    expires_at: new Date(now + 60_000).toISOString(), domain_status: 'active', permission: null
  };
  assert.equal(mailboxAccessRowAllows(row, { userId: 'owner-id', role: 'user' }), true);
  assert.equal(mailboxAccessRowAllows(row, { mailboxId: 'mailbox-id' }), true);
  assert.equal(mailboxAccessRowAllows(row, { userId: 'admin-id', role: 'admin' }), true);
  assert.equal(mailboxAccessRowAllows({ ...row, disabled: true }, { userId: 'admin-id', role: 'admin' }), false);
  assert.equal(mailboxAccessRowAllows({ ...row, expires_at: new Date(now - 1).toISOString() }, { mailboxId: 'mailbox-id' }), false);
  assert.equal(mailboxAccessRowAllows({ ...row, domain_status: 'pending' }, { userId: 'owner-id', role: 'user' }), false);
  assert.equal(mailboxAccessRowAllows({ ...row, permission: 'read' }, { userId: 'member-id', role: 'user' }, 'write'), false);
  assert.equal(mailboxAccessRowAllows({ ...row, permission: 'write' }, { userId: 'member-id', role: 'user' }, 'write'), true);
});

test('mailbox creation permissions default to enabled unless explicitly disabled', () => {
  assert.deepEqual(resolveMailboxCreatePermissions(), { canReceive: true, canSend: true });
  assert.deepEqual(resolveMailboxCreatePermissions({
    default_mailbox_can_receive: false,
    default_mailbox_can_send: true
  }), { canReceive: false, canSend: true });
  assert.deepEqual(resolveMailboxCreatePermissions({
    default_mailbox_can_receive: true,
    default_mailbox_can_send: false
  }), { canReceive: true, canSend: false });
});
test('catch-all targets must be active mailboxes owned by the same domain', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  const domainId = '11111111-1111-4111-8111-111111111111';
  const valid = { domain_id: domainId, deleted_at: null, disabled: false, expires_at: null };
  assert.equal(isUsableCatchAllMailbox(valid, domainId, now), true);
  assert.equal(isUsableCatchAllMailbox({ ...valid, domain_id: 'other' }, domainId, now), false);
  assert.equal(isUsableCatchAllMailbox({ ...valid, deleted_at: now.toISOString() }, domainId, now), false);
  assert.equal(isUsableCatchAllMailbox({ ...valid, disabled: true }, domainId, now), false);
  assert.equal(isUsableCatchAllMailbox({ ...valid, can_receive: false }, domainId, now), false);
  assert.equal(isUsableCatchAllMailbox({ ...valid, expires_at: '2026-12-03T11:59:59Z' }, domainId, now), false);
  assert.equal(isUsableCatchAllMailbox({ ...valid, expires_at: '2026-12-03T12:00:01Z' }, domainId, now), true);
  assert.equal(isUsableCatchAllMailbox({ ...valid, expires_at: 'not-a-date' }, domainId, now), false);
  assert.equal(isUsableCatchAllMailbox(null, domainId, now), false);
});

test('session cookie lifetime follows configured session TTL', () => {
  assert.equal(sessionCookieOptions(2).maxAge, 2 * 3600 * 1000);
  assert.equal(sessionCookieOptions(0).maxAge >= 3600 * 1000, true);
});

test('HTML sanitizer blocks remote tracking images', () => {
  const cleaned = cleanHtml('<p>Hello</p><img src="https://tracker.example/pixel.gif" onerror="alert(1)">');
  assert.match(cleaned, /<p>Hello<\/p>/);
  assert.doesNotMatch(cleaned, /<img[^>]*\ssrc=/);
  assert.doesNotMatch(cleaned, /onerror/);
  assert.match(cleaned, /data-blocked-src="https:\/\/tracker\.example\/pixel\.gif"/);
});

test('verification code extraction handles localized mail', () => {
  assert.equal(extractVerificationCode('登录验证码', '您的验证码是：483921，十分钟内有效'), '483921');
  assert.equal(extractVerificationCode('Welcome', 'Your verification code is AB12CD'), 'AB12CD');
  assert.equal(extractVerificationCode('Hello', 'Your access code: 123456'), '123456');
});

test('verification code extraction ignores forwarded header dates', () => {
  const forwarded = [
    '---------- Forwarded message ----------',
    '发件人: Example <no-reply@example.com>',
    'Date: 2026年11月29日周日 09:26',
    'Subject: 验证操作验证码 - Example',
    'To: <recipient@example.com>',
    '',
    '提现操作验证',
    '您好，',
    '您正在申请交易所成交提现。请使用以下验证码完成验证：',
    '',
    '076385',
    '',
    '验证码有效期为 10 分钟。'
  ].join('\n');
  assert.equal(extractVerificationCode('Fwd: 验证操作验证码 - Example', forwarded), '076385');
  assert.equal(extractVerificationCode('Your verification code', 'Date: 2026-12-03\nCode: 482913'), '482913');
  assert.equal(extractVerificationCode('Hello', 'Your code is 2026, thanks'), null);
});

test('stored verification code refresh handles html-only historical mail', () => {
  const html = '<p>Date: 2026年11月29日周日 09:26</p><p>您的验证码是：<strong>076385</strong></p><p>验证码有效期为 10 分钟。</p>';
  assert.equal(extractStoredVerificationCode('Fwd: 验证操作验证码 - Example', '', html), '076385');
});

test('telegram notification puts verification code first and escapes dynamic content', () => {
  const text = buildTelegramNewMailText({
    address: 'demo@example.com',
    subject: '<b>登录提醒</b>',
    fromAddress: 'no-reply@example.com',
    code: '076385',
    preview: '您的验证码是 076385\n\n请勿泄露 & 及时处理。'
  });
  assert.match(text, /^<b>新邮件<\/b> · <code>demo@example\.com<\/code>\n🔐 验证码：<code>076385<\/code>/);
  assert.match(text, /&lt;b&gt;登录提醒&lt;\/b&gt;/);
  assert.doesNotMatch(text, /<b>登录提醒<\/b>/);
  assert.match(text, /验证码是 076385 请勿泄露 &amp; 及时处理。/);
  assert.equal(text.includes('\n\n\n'), false);
});

test('origin guard rejects protocol changes and cross-origin requests', () => {
  const previous = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = 'https://mail.example.com';
  try {
    const request = (origin) => ({
      method: 'POST',
      protocol: 'https',
      get(name) {
        if (name === 'origin') return origin;
        if (name === 'host') return 'mail.example.com';
        return '';
      }
    });
    const response = {};
    const run = (origin) => {
      let result = null;
      originGuard(request(origin), response, (error) => { result = error || null; });
      return result;
    };
    assert.equal(run('https://mail.example.com'), null);
    assert.equal(run('http://mail.example.com').code, 'origin_denied');
    assert.equal(run('https://evil.example.com').code, 'origin_denied');
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = previous;
  }
});

test('rate limiter bounds its in-memory bucket map', () => {
  clearRateLimitBuckets();
  const guard = rateLimit({ limit: 1, key: (req) => req.ip });
  for (let i = 0; i < 10_050; i += 1) {
    guard(
      { method: 'GET', path: '/limited', ip: `198.51.100.${i}` },
      {},
      () => {}
    );
  }
  assert.ok(rateLimitBucketCount() <= 10_000);
  clearRateLimitBuckets();
});

test('mailbox password hashes are salted and legacy hashes remain verifiable', async () => {
  const first = await hashAddressPassword('mailbox-password');
  const second = await hashAddressPassword('mailbox-password');
  assert.match(first, /^scrypt\$/);
  assert.notEqual(first, second);
  assert.equal(await verifyAddressPassword('mailbox-password', first), true);
  assert.equal(await verifyAddressPassword('wrong-password', first), false);
  assert.equal(
    await verifyAddressPassword(
      'legacy-password',
      '8f7b2b4eb4c3b029b912b7ef8ef6f8ed5503ac6fec108030f51ae66e0db9f900'
    ),
    false
  );
  const { sha256 } = await import('../src/security.js');
  assert.equal(await verifyAddressPassword('legacy-password', sha256('legacy-password')), true);
});

test('plaintext values are never accepted as password hashes', async () => {
  assert.equal(await verifyAddressPassword('plaintext-password', 'plaintext-password'), false);
  assert.equal(await verifyUserPassword('plaintext-password', 'plaintext-password'), false);
  assert.equal(
    await verifyUserPassword('legacy-password', '8f7b2b4eb4c3b029b912b7ef8ef6f8ed5503ac6fec108030f51ae66e0db9f900'),
    false
  );
});

test('attachment request size limits are enforced before upload parsing', () => {
  assert.doesNotThrow(() => assertUploadRequestSize(undefined));
  assert.doesNotThrow(() => assertUploadRequestSize(String(MAX_UPLOAD_REQUEST_BYTES)));
  assert.throws(() => assertUploadRequestSize(String(MAX_UPLOAD_REQUEST_BYTES + 1)), (error) => {
    assert.equal(error.status, 413);
    assert.equal(error.code, 'request_too_large');
    return true;
  });
  assert.throws(() => assertUploadRequestSize('12.5'), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, 'invalid_content_length');
    return true;
  });
});
