import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { collectRemoteImageUrls, renderMailHtml } from '../src/mail/html.js';
import { cleanHtml, recoverMailHtml } from '../src/mail/parser.js';
import { remoteImagePath, resolveRemoteImage, verifyRemoteImagePath, rasterImageType } from '../src/mail/remote-images.js';
import { collectTelegramImageFiles, selectTelegramImages, telegramImageUpload } from '../src/telegram-images.js';
import { encryptSecret } from '../src/security.js';
import { TelegramService } from '../src/telegram.js';
import { sanitizeStaticSvg } from '../src/mail/static-svg.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIJcAAAAASUVORK5CYII=', 'base64');
const invoice = readFileSync(new URL('./fixtures/invoice.html', import.meta.url), 'utf8');
const tableInvoice = readFileSync(new URL('./fixtures/invoice-table-spacing.html', import.meta.url), 'utf8');

test('nested invoice spacer tables retain full-width white backgrounds', async () => {
  const raw = `MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${tableInvoice}`;
  const legacy = cleanHtml(tableInvoice).replaceAll('min-width:100%', '');
  const recovered = await recoverMailHtml(legacy, raw, { mailHtmlLayoutVersion: 4 });
  for (const source of [tableInvoice, cleanHtml(tableInvoice), recovered]) {
    const rendered = renderMailHtml(source, [], () => '');
    assert.equal((rendered.match(/min-width:100%/g) || []).length, 4);
    assert.equal((rendered.match(/height="25" style="background-color:#ffffff/g) || []).length, 2);
  }
  assert.doesNotMatch(cleanHtml('<table style="min-width:expression(alert(1))"><tr><td>Text</td></tr></table>'), /min-width|expression/);
});

test('invoice templates keep a continuous card background, spacing and border after sanitization', () => {
  for (const source of [invoice, cleanHtml(invoice)]) {
    const rendered = renderMailHtml(source, [], () => '');
    assert.match(rendered, /<div style="margin:0;background:#f5f5f5;color:#000;font-family:Arial, sans-serif">/);
    assert.match(rendered, /background-color:#fff;border-top:10px solid #f6821f/);
    assert.match(rendered, /<div style="padding:40px">/);
    assert.match(rendered, /<p style="margin:24px 0">/);
    assert.match(rendered, /background:#ff6633.*padding:10px 28px/);
    assert.doesNotMatch(rendered, /<style|<body|<html|class=|Invoice notification/);
  }
});

test('embedded template CSS remains confined to safe inline styles and images stay blocked', () => {
  const rendered = renderMailHtml(`<style>
    @import url(https://external.example/style.css);
    body { position:fixed; background-image:url(https://external.example/background); }
    .content { color:#123456; position:fixed; z-index:9999; }
    .content a { background:url(https://external.example/track); }
    @font-face { font-family:External; src:url(https://external.example/font); }
  </style><body><div class="content" onclick="alert(1)"><a href="javascript:alert(1)">Read</a>
  <img src="https://images.example/logo.png"></div><script>alert(1)</script></body>`, [], () => '');
  assert.match(rendered, /color:#123456/);
  assert.match(rendered, /data-blocked-src=/);
  assert.doesNotMatch(rendered, /<style|<script|onclick|javascript:|position:|z-index|url\(|external\.example|\ssrc=/);
});

test('previously stored invoice layouts recover embedded CSS from original MIME', async () => {
  const raw = `MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${invoice}`;
  const stored = '<div><p>Invoice with lost background</p></div>';
  const recovered = await recoverMailHtml(stored, raw, { mailHtmlLayoutVersion: 3 });
  assert.match(renderMailHtml(recovered, [], () => ''), /background-color:#fff;border-top:10px solid #f6821f/);
  assert.equal(await recoverMailHtml(stored, raw, { mailHtmlLayoutVersion: 5 }), stored);
});

test('legacy HTTP images remain inert in email HTML and get a session-bound HTTPS-site path', (t) => {
  t.mock.method(Date, 'now', () => 1_000);
  const key = config.masterKey;
  config.masterKey = Buffer.alloc(32, 7).toString('base64');
  t.after(() => { config.masterKey = key; });
  const source = 'http://images.example/logo.png?x=1&y=2';
  const html = '<img src="http://images.example/logo.png?x=1&amp;y=2" alt="Logo"><img src="https://images.example/banner.gif"><img src="http://images.example/logo.png?x=1&amp;y=2">';
  assert.deepEqual(collectRemoteImageUrls(html), [source, 'https://images.example/banner.gif']);
  const path = remoteImagePath(source, 'session-a');
  const signedHtml = renderMailHtml(html, [], () => '', (url) => remoteImagePath(url, 'session-a'));
  assert.ok(signedHtml.includes('data-blocked-src="' + path.replace('&', '&amp;') + '"'));
  assert.doesNotMatch(signedHtml, /\ssrc=|https?:\/\//);
  const params = new URL(path, 'https://mail.example.com').searchParams;
  const [payload, signature] = [params.get('p'), params.get('s')];
  assert.equal(verifyRemoteImagePath(payload, signature, 'session-a'), source);
  assert.equal(verifyRemoteImagePath(payload + 'x', signature, 'session-a'), '');
  assert.equal(verifyRemoteImagePath(payload, signature, 'session-b'), '');
  assert.equal(verifyRemoteImagePath(payload, signature, 'session-a', 1_000 + 12 * 60 * 60 * 1000), '');
});

test('newsletter solid backgrounds preserve contrast without enabling CSS image loads', () => {
  const html = '<table><tr><td style="background:#123456;color:#fff">CTA</td><td style="background:url(https://images.example/banner.png);background-color:#abcdef">Plain</td></tr></table>';
  const rendered = renderMailHtml(html, [], () => '');
  assert.match(rendered, /style="background:#123456;color:#fff"/);
  assert.match(rendered, /style="background-color:#abcdef"/);
  assert.doesNotMatch(rendered, /url\(|images\.example/);
});

test('historical newsletters recover card spacing, backgrounds and contrast in the reader', async (t) => {
  t.mock.method(Date, 'now', () => 1_000);
  const key = config.masterKey;
  config.masterKey = Buffer.alloc(32, 7).toString('base64');
  t.after(() => { config.masterKey = key; });
  const source = 'https://images.example/card.png';
  const original = `<div class="btn" style="display:flex">
    <div style="display:grid;width:50%;padding:8px 4px 12px 4px">
      <div style="width:500px;height:500px;background-image:url('${source}')"></div>
      <div style="padding:8px 12px;border-radius:40px;background:#031242;display:flex;width:fit-content;margin:0 auto">
        <span style="color:#fff">Read offer</span>
      </div>
    </div>
  </div>`;
  const stored = '<div><div style="width:500px;height:500px"></div><span style="color:#fff">Read offer</span></div>';
  const raw = ['From: sender@example.com', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', original].join('\r\n');
  const recovered = await recoverMailHtml(stored, raw, {});
  const proxy = remoteImagePath(source, 'session-a').replace('&', '&amp;');
  for (const html of [recovered, cleanHtml(original)]) {
    const rendered = renderMailHtml(html, [], () => '', (url) => remoteImagePath(url, 'session-a'));
    assert.ok(rendered.includes(`data-blocked-background="${proxy}"`));
    for (const style of ['display:grid', 'padding:8px 4px 12px 4px', 'display:flex', 'background:#031242', 'color:#fff', 'margin:0 auto']) {
      assert.ok(rendered.includes(style), style);
    }
    assert.doesNotMatch(rendered, /class="btn"|background-image:|images\.example/);
  }
  assert.equal(await recoverMailHtml(stored, raw, { mailHtmlLayoutVersion: 5 }), stored);
  assert.equal(await recoverMailHtml(stored, 'x'.repeat(8 * 1024 * 1024 + 1), {}), stored);
  const unsigned = renderMailHtml(original, [], () => '');
  assert.match(unsigned, /data-blocked-background="unavailable"/);
  assert.doesNotMatch(unsigned, /images\.example/);
  assert.deepEqual(collectRemoteImageUrls(original), [source]);
  assert.deepEqual(collectRemoteImageUrls(cleanHtml(original)), [source]);
});

test('historical workflow notices recover table styles and button padding without leaking document titles', async () => {
  const html = `<html><head><title>Duplicate title</title></head><body>
    <table><tr><th style="width:24px;box-sizing:border-box">Status</th><th style="width:100%">Job</th>
    <th style="white-space:nowrap">Annotations</th></tr></table>
    <a href="https://example.com/run" style="padding:.75em 1.5em">View workflow run</a></body></html>`;
  const raw = `MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}`;
  const recovered = await recoverMailHtml('<p>stored older layout</p>', raw, { mailHtmlLayoutVersion: 2 });
  for (const source of [recovered, cleanHtml(html)]) {
    const rendered = renderMailHtml(source, [], () => '');
    assert.match(rendered, /box-sizing:border-box">Status/);
    assert.match(rendered, /white-space:nowrap">Annotations/);
    assert.match(rendered, /<a\b[^>]*style="padding:\.75em 1\.5em"[^>]*>View workflow run<\/a>/);
    assert.doesNotMatch(rendered, /Duplicate title/);
  }
});

test('remote SVG logos retain static geometry and discard unsupported elements and attributes', () => {
  const source = Buffer.from(`<?xml version="1.0"?><svg width="140" height="32" viewBox="0 0 140 32" xmlns="http://www.w3.org/2000/svg">
    <path d="M0,0 H20 V20 Z" fill="#abc"/><circle cx="30" cy="20" r="6"/>
    <image/><animate/><text>Unsupported caption</text></svg>`);
  const svg = sanitizeStaticSvg(source).toString();
  assert.match(svg, /viewBox="0 0 140 32"/);
  assert.match(svg, /<path d="M0,0 H20 V20 Z" fill="#abc">/);
  assert.match(svg, /<circle cx="30" cy="20" r="6">/);
  assert.doesNotMatch(svg, /<image|<animate|Unsupported caption/);
  assert.equal(sanitizeStaticSvg(Buffer.from('<html><svg><path d="M0 0"/></svg></html>')), null);
  assert.equal(sanitizeStaticSvg(Buffer.from('<svg><image/></svg>')), null);
  assert.equal(sanitizeStaticSvg(Buffer.alloc(256 * 1024 + 1)), null);
});

test('Telegram prioritizes content images ahead of icons and omits explicit tracking pixels', () => {
  const html = cleanHtml(`<img src="https://images.example/pixel.gif" width="1" height="1">
    <img src="https://images.example/logo.png" width="40">
    <img src="https://images.example/hero.png" width="400">
    <div style="background-image:url(https://images.example/art.png);height:300px"></div>
    <img src="https://images.example/hero.png">`);
  assert.deepEqual(collectRemoteImageUrls(html, 2), ['https://images.example/hero.png', 'https://images.example/art.png']);
  assert.deepEqual(collectRemoteImageUrls(html), ['https://images.example/hero.png', 'https://images.example/art.png', 'https://images.example/logo.png']);
});

test('Telegram tries later remote images after download failures and keeps attachments without opt-in', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const attachments = [{ data: png, filename: 'attached.png', content_type: 'image/png' }];
  assert.deepEqual((await collectTelegramImageFiles(attachments, [], () => assert.fail('unexpected download'))).map(x => x.filename), ['attached.png']);
  const urls = Array.from({ length: 10 }, (_, i) => `https://images.example/${i}`);
  const files = await collectTelegramImageFiles(attachments, urls, async (url) => {
    if (url === urls[9]) return { data: gif, type: 'image/gif' };
    if (url === urls[8]) return { data: png, type: 'image/png' };
    throw new Error('Unavailable');
  });
  assert.deepEqual(files.map(x => x.filename), ['attached.png', 'image-2.gif']);
});

test('Telegram queues remote image files only when its own setting is enabled', async (t) => {
  let forwardRemote = false;
  const source = 'https://images.example/content.png';
  const token = encryptSecret('fixture');
  t.mock.method(pool, 'query', async (sql) => {
    if (sql.includes('FROM telegram_links')) return { rows: [{ links: [['fixture-chat', 'link-1', 'rev-1']], settings: {
      telegram_enabled: [true, 'rev-1'], telegram_token_enc: [token, 'rev-1'],
      telegram_forward_remote_images: [forwardRemote, 'rev-1'], mail_auto_load_remote_images: [true, 'rev-1'],
      telegram_global_chat_id: ['fixture-chat', 'rev-1']
    } }] };
    assert.match(sql, /FROM messages msg/);
    return { rows: [{ id: 'message', subject: 'Fixture', text_body: 'Example', html_body: `<img src="${source}">` }] };
  });
  const bot = new TelegramService();
  bot.token = 'fixture';
  const send = t.mock.method(bot, 'api', async () => ({ message_id: 42 }));
  const queue = t.mock.method(bot, 'queueMailImages', () => {});
  const item = { id: 'message', mailboxId: 'box', address: 'demo@example.com' };
  await bot.notifyNewMessage(item);
  assert.deepEqual(queue.mock.calls[0].arguments[0].urls, []);
  forwardRemote = true;
  await bot.notifyNewMessage(item);
  assert.deepEqual(queue.mock.calls[1].arguments[0].urls, [source]);
  assert.deepEqual(queue.mock.calls[1].arguments[0].targets.map(({ chatId, replyTo }) => [chatId, replyTo]), [['fixture-chat', 42]]);
  assert.equal(send.mock.callCount(), 2);
});

test('remote image resolver rejects non-public destinations before a connection is opened', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const resolved = await resolveRemoteImage('http://images.example/logo.png', lookup);
  assert.equal(resolved.address, '93.184.216.34');
  for (const source of ['http://127.0.0.1/image', 'http://images.example:25/image', 'http://user:pass@images.example/image', 'file:///image.png']) {
    await assert.rejects(resolveRemoteImage(source, () => assert.fail('invalid URL should not trigger DNS lookup')));
  }
  await assert.rejects(resolveRemoteImage('https://images.example/image', async () => [
    ...await lookup(), { address: '::ffff:192.168.0.1', family: 6 }
  ]), /不允许访问/);
  await assert.rejects(resolveRemoteImage('https://images.example/image', async () => [
    { address: '168.63.129.16', family: 4 }
  ]), /不允许访问/);
});

test('Telegram uploads raster bytes as documents and groups multiple images below the notification', async () => {
  assert.equal(rasterImageType(png), 'image/png');
  const files = selectTelegramImages([
    { data: png, filename: 'logo.png', content_type: 'image/png' },
    { data: png, filename: 'logo-copy.png', content_type: 'image/png' },
    { data: Buffer.from('<html>not an image</html>'), filename: 'bad.png', content_type: 'image/png' },
    { data: png, filename: 'bad.svg', content_type: 'image/svg+xml' },
    { data: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'), filename: 'pixel.gif' }
  ]);
  assert.deepEqual(files.map((item) => item.filename), ['logo.png', 'pixel.gif']);
  const single = telegramImageUpload('chat-fixture', files.slice(0, 1), 42);
  assert.equal(single.method, 'sendDocument');
  assert.equal(single.form.get('document').name, 'logo.png');
  assert.deepEqual(Buffer.from(await single.form.get('document').arrayBuffer()), png);
  const group = telegramImageUpload('chat-fixture', files, 42);
  assert.equal(group.method, 'sendMediaGroup');
  assert.equal(JSON.parse(group.form.get('reply_parameters')).message_id, 42);
  assert.deepEqual(JSON.parse(group.form.get('media')), [
    { type: 'document', media: 'attach://image0' }, { type: 'document', media: 'attach://image1' }
  ]);
});
