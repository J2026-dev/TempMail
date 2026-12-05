import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import { collectRemoteImageUrls, renderMailHtml } from '../src/mail/html.js';
import { remoteImagePath, resolveRemoteImage, verifyRemoteImagePath, rasterImageType } from '../src/mail/remote-images.js';
import { selectTelegramImages, telegramImageUpload } from '../src/telegram-images.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIJcAAAAASUVORK5CYII=', 'base64');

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
