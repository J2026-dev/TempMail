import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIp } from '../src/net-utils.js';
import { dnsRecords, normalizeDomain, normalizeMailboxLocalPart, isUsableCatchAllMailbox } from '../src/domains.js';
import { normalizeEmail, parseAddressList } from '../src/mail/mailer.js';
import { cleanHtml, extractStoredVerificationCode, extractVerificationCode, recoverMailHtml } from '../src/mail/parser.js';
import { htmlToText, inlineImageType, renderMailHtml } from '../src/mail/html.js';
import {
  clearRateLimitBuckets, originGuard, rateLimit, rateLimitBucketCount, sessionCookieOptions
} from '../src/http.js';
import { canCreateMailboxFromSession, mailboxAccessRowAllows, mailboxPermissionAllows } from '../src/auth.js';
import { agentScopeMailboxPermission, resolveMailboxCreatePermissions } from '../src/mailbox-permissions.js';
import { hashAddressPassword, verifyAddressPassword, verifyUserPassword } from '../src/security.js';
import {
  buildTelegramNewMailMessages,
  buildTelegramNewMailText,
  cleanTelegramForwardText,
  prepareTelegramMailNotification,
  normalizeTelegramMailText
} from '../src/telegram.js';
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

test('DNS records only add a separate HELO SPF when the hostname differs from the mail domain', () => {
  const sameHost = dnsRecords('example.com', 'tempmail', 'PUBLICKEY', 'example.com', '203.0.113.10');
  assert.equal(sameHost.heloSpf, undefined);
  assert.match(sameHost.spf.note, /不要重复添加/);
  const subdomain = dnsRecords('example.com', 'tempmail', 'PUBLICKEY', 'mail.example.com', '203.0.113.10');
  assert.equal(subdomain.heloSpf.name, 'mail.example.com');
  assert.equal(subdomain.heloSpf.value, 'v=spf1 a -all');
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

test('viewer keeps remote image targets inert and resolves only known raster CID attachments', () => {
  const stored = cleanHtml('<img src="//images.example/logo.png?x=1&amp;y=2"><img src="cid:logo%40example.com"><img src="cid:unsafe"><img src="/private"><img data-blocked-src="javascript:alert(1)">');
  const rendered = renderMailHtml(stored, [
    { id: 'logo-id', content_id: '<logo@example.com>', content_type: 'image/png' },
    { id: 'unsafe-id', content_id: 'unsafe', content_type: 'image/svg+xml' }
  ], (id) => '/api/attachments/' + id + '?inline=1');
  assert.match(rendered, /data-blocked-src="https:\/\/images\.example\/logo\.png\?x=1&amp;y=2"/);
  assert.match(rendered, / src="\/api\/attachments\/logo-id\?inline=1"/);
  assert.doesNotMatch(rendered, / src="https:|unsafe-id|cid:|javascript:|\/private/);
  assert.equal(inlineImageType('text/html'), '');
});

test('viewer can recover a CID reference stripped from a legacy stored email', async () => {
  const raw = ['From: sender@example.com', 'To: demo@example.com', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', '<img src="cid:brand" alt="Logo">'].join('\r\n');
  const recovered = await recoverMailHtml('<img alt="Logo" />', raw, {});
  assert.match(recovered, /src="cid:brand"/);
});

test('HTML mail text keeps action links and separates table cells', () => {
  const text = htmlToText('<p>请点击 <a href="https://example.com/login?token=a&amp;b=2">登录账户</a></p><table><tr><td>项目</td><td>账单</td></tr><tr><td>到期</td><td>2026-12-31</td></tr></table>');
  assert.match(text, /登录账户/);
  assert.match(text, /https:\/\/example\.com\/login\?token=a&amp;b=2/);
});

test('Telegram mail keeps link labels without URLs and does not split Due Date', () => {
  const messages = buildTelegramNewMailMessages({
    address: 'demo@example.com',
    subject: '账单提醒',
    fromAddress: 'billing@example.com',
    html_body: '<p>Due Date: 2026-12-31</p><p>请访问 <a href="https://example.com/pay?id=42">付款页面</a></p><table><tr><td>金额</td><td>¥42</td></tr></table>'
  });
  const combined = messages.join('\n');
  assert.match(combined, /Due Date: 2026-12-31/);
  assert.doesNotMatch(combined, /Due\nDate:/);
  assert.match(combined, /付款页面/);
  assert.doesNotMatch(combined, /https?:|href=/);
  assert.match(combined, /金额 · ¥42/);
});

test('Telegram forwarding omits long tracking URLs and plaintext image placeholders', () => {
  const link = 'http://example.com/go/news/' + 'AbC9'.repeat(1100);
  const body = '域名搜索 (' + link + ')\n[image: Banner] <' + link + '>\n' + link + '\n账户有效期为 30 天。';
  const [message] = buildTelegramNewMailMessages({ text_body: body });
  assert.doesNotMatch(message, /https?:|AbC9|Banner|此处仅显示开头/);
  assert.match(message, /域名搜索/);
  assert.match(message, /账户有效期为 30 天。/);
  assert.equal(cleanTelegramForwardText('[付款](https://example.com/pay?id=42)'), '付款');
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
  assert.match(text, /验证码是 076385[\s\S]*请勿泄露 &amp; 及时处理。/);
  assert.equal(text.includes('\n\n\n'), false);
});

test('telegram forwarding prefers complete HTML and cleans mail artifacts', () => {
  const plainPreview = '---------- Forwarded message ----------\n发件人: Example\n正文不完整';
  const html = '<p>---------- Forwarded message ----------</p><p>发件人: Example &lt;no-reply@example.com&gt;</p><p>Date: 2026-12-05</p><p>Subject: &#x9a8c;&#35777;&#37038;&#20214;</p><p>To: demo@example.com</p><p>[image: Logo] &lt;https://example.com/logo.png&gt;</p><p>正文开头</p><p>' + '完整正文内容。'.repeat(80) + '</p><p>末尾内容-COMPLETE</p>';
  const messages = buildTelegramNewMailMessages({
    address: 'demo@example.com',
    subject: 'HTML 邮件',
    fromAddress: 'sender@example.com',
    text_body: plainPreview,
    html_body: html
  });
  const combined = messages.join('\n');
  assert.match(combined, /末尾内容-COMPLETE/);
  assert.doesNotMatch(combined, /\[图片|Logo/);
  assert.doesNotMatch(combined, /\[image:|&lt;https:\/\/example\.com|&#x9a8c;/i);
  assert.match(combined, /发件人: Example[^\n]*\n/);
  assert.match(combined, /Date: 2026-12-05\n/);
  assert.match(combined, /Subject: 验证邮件\n/);
  assert.match(combined, /To: demo@example\.com\n/);
  assert.equal(messages.length, 1);
  assert.ok(messages.every((message) => message.length <= 3_900));
});

test('Telegram forwards one preview with a visible truncation notice and preserves the mail reference', () => {
  const messages = buildTelegramNewMailMessages({
    id: '12345678-full-body', subject: '"'.repeat(250), address: '&'.repeat(320),
    fromName: '<'.repeat(160), fromAddress: '&'.repeat(320), text_body: '开头 &😀 ' + '&😀'.repeat(2000) + '末尾内容'
  });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /开头 &amp;😀/);
  assert.doesNotMatch(messages[0], /末尾内容/);
  assert.match(messages[0], /此处仅显示开头/);
  assert.match(messages[0], /<code>12345678<\/code>/);
  assert.ok(messages[0].length <= 3900);
});

test('Telegram asks AI only for long mail, uses cleaned HTML, and falls back to the preview if AI fails', async () => {
  let calls = 0;
  const item = { text_body: '短正文', html_body: '<p>HTML 开头</p><p>' + '包含补充细节。'.repeat(1000) + 'END</p>', code: '123456' };
  const summarize = (mail) => {
    calls++;
    assert.match(mail.text_body, /HTML 开头.*END/s);
    return '**账单** & <b>重点</b>';
  };
  assert.match(await prepareTelegramMailNotification({ text_body: '短正文' }, { summarize }), /短正文/);
  assert.equal(calls, 0);
  const summary = await prepareTelegramMailNotification(item, { summarize });
  assert.equal(calls, 1);
  assert.match(summary, /验证码：<code>123456<\/code>/);
  assert.match(summary, /<b>AI 摘要<\/b>\n账单 &amp; 重点/);
  assert.match(summary, /AI 摘要仅供参考，请勿据此确认身份、付款或授权/);
  assert.doesNotMatch(summary, /HTML 开头/);
  const fallback = await prepareTelegramMailNotification(item, { summarize: () => { throw Error('timeout'); } });
  assert.equal(fallback, buildTelegramNewMailMessages(item)[0]);
  const oversized = await prepareTelegramMailNotification(item, { summarize: () => '&😀'.repeat(5000) });
  assert.ok(oversized.length <= 3900);
  assert.match(oversized, /…\n\n原邮件较长/);
});

test('telegram text normalization removes hidden controls and Markdown wrappers safely', () => {
  const cleaned = normalizeTelegramMailText('\u200b验证码是*de817b58294e5ec1f967f9b8*\u00ad，不要告诉他人\n**重点**：验证码 `076385`\n[image: 示例品牌] <https://example.com>\n* 第一项');
  assert.equal(cleaned, '验证码是de817b58294e5ec1f967f9b8，不要告诉他人\n重点：验证码 076385\n[图片：示例品牌]\n• 第一项');
  assert.match(normalizeTelegramMailText('密码是 a*b*c，不要删除星号'), /a\*b\*c/);
});
test('telegram forwarded headers and image placeholders are readable', () => {
  const cleaned = normalizeTelegramMailText('---------- Forwarded message ---------- 发件人: 示例品牌 <noreply@example.com> Date: 2026年12月1日 09:04 Subject: Affiliate Monthly Referrals Report To: aa aa <user@example.com> [image: 示例品牌] <https://example.com> Dear aa aa, report content');
  assert.match(cleaned, /---------- Forwarded message ----------\n发件人: 示例品牌/);
  assert.match(cleaned, /Date: 2026年12月1日 09:04\nSubject:/);
  assert.match(cleaned, /Subject: Affiliate Monthly Referrals Report\nTo:/);
  assert.match(cleaned, /\[图片：示例品牌\]\nDear aa aa/);
  assert.doesNotMatch(cleaned, /\[image:|<https:\/\/example\.com>|&lt;|&gt;/i);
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

test('rate limit buckets use explicit actions rather than raw request paths', () => {
  clearRateLimitBuckets();
  const auth = rateLimit({ action: 'auth.login', limit: 1, key: req => req.ip });
  const register = rateLimit({ action: 'auth.register', limit: 1, key: req => req.ip });
  const run = (guard, path) => {
    let error = null;
    guard({ method: 'POST', path, ip: '198.51.100.33' }, {}, value => { error = value || null; });
    return error;
  };
  assert.equal(run(auth, '/api/auth/login'), null);
  assert.equal(run(auth, '/API/AUTH/LOGIN/').code, 'rate_limited');
  assert.equal(run(register, '/api/auth/register'), null);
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

test('legacy mail text conversion preserves labels without rescanning unclosed anchors', () => {
  const legacy = '<a>x'.repeat(62500);
  assert.equal(htmlToText(legacy), 'x'.repeat(62500));
  const html = '<a href="https://example.test/view"><b>View</b></a><img alt="Logo" src="cid:1">';
  assert.equal(htmlToText(html), 'View (https://example.test/view) [图片：Logo]');
  assert.equal(htmlToText(html, { includeLinks: false, includeImages: false }), 'View');
  assert.equal(htmlToText('<a>one<a href="mailto:a@example.test">two</a></a>'), 'onetwo (mailto:a@example.test)');
});
