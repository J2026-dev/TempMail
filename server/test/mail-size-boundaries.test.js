import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MiB = 1024 * 1024;

async function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const apply = entries => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    apply(values);
    return await run();
  } finally {
    apply(previous);
  }
}

const [{ pool }, { effectiveMessageBytes, assertMimeSize, assertOutboundAttachments }, { renderOutboundMime }] =
  await withEnv({
    // Do not load a workspace .env: package.json is a file, not a directory.
    DOTENV_CONFIG_PATH: fileURLToPath(new URL('../package.json/.env', import.meta.url)),
    DATABASE_URL: 'postgres://fixture:fixture@database.invalid/fixture',
    MAX_UPLOAD_MB: '1',
    SMTP_MAX_MESSAGE_MB: '2'
  }, () => Promise.all([import('../src/db.js'), import('../src/mail/limits.js'), import('../src/mail/mailer.js')]));

beforeEach(t => {
  t.mock.method(pool, 'connect', () => assert.fail('This test must not connect to PostgreSQL'));
});

function mockMessagePolicy(t, value) {
  t.mock.method(pool, 'query', async (sql, args) => {
    assert.match(sql, /\bFROM settings\b/i);
    assert.deepEqual(args, ['max_message_size_mb']);
    return { rows: [{ value: value() }] };
  });
}

const sent = {
  from_address: 'sender@example.test',
  to_addresses: ['recipient@example.test'],
  subject: 'MIME size fixture',
  message_id: '<mail-size@example.test>',
  text_body: 'Synthetic message'
};
const attachment = (filename, bytes) => ({ filename, content_type: 'application/octet-stream', data: Buffer.alloc(bytes) });
const attachmentTooLarge = { status: 413, code: 'attachments_too_large' };
const mimeTooLarge = { status: 413, code: 'message_too_large', responseCode: 552 };

test('outbound decoded attachments may total exactly the upload limit, but one extra byte is rejected', async t => {
  t.mock.method(pool, 'query', () => assert.fail('Attachment size is checked before MIME policy'));
  const first = attachment('first.bin', MiB / 2);
  assert.doesNotThrow(() => assertOutboundAttachments([first, attachment('second.bin', MiB / 2)]));
  // Neither attachment exceeds the limit individually.
  await assert.rejects(renderOutboundMime(sent, [first, attachment('second.bin', MiB / 2 + 1)]), attachmentTooLarge);
});

test('the environment MIME ceiling wins over a higher admin value and is inclusive', async t => {
  mockMessagePolicy(t, () => 100);
  assert.equal(await effectiveMessageBytes(), 2 * MiB);
  await assert.doesNotReject(assertMimeSize(2 * MiB));
  await assert.rejects(assertMimeSize(2 * MiB + 1), mimeTooLarge);
});

test('the environment MIME ceiling defaults to 25 MiB and clamps to the supported range', async () => {
  for (const [input, expectedMiB] of [[undefined, 25], ['invalid', 25], ['0', 1], ['-1', 1], ['101', 100]]) {
    // The ceiling is read at module initialization, so use a fresh module per value.
    const { SMTP_HARD_BYTES } = await withEnv({ SMTP_MAX_MESSAGE_MB: input },
      () => import(`../src/mail/limits.js?ceiling=${input}`));
    assert.equal(SMTP_HARD_BYTES, expectedMiB * MiB, `SMTP_MAX_MESSAGE_MB=${input}`);
  }
});

test('actual MIME includes DKIM bytes: the same message fits unsigned but not signed at the lower admin limit', async t => {
  let policy = 2;
  mockMessagePolicy(t, () => policy);
  const files = [attachment('first.bin', 64 * 1024), attachment('second.bin', 64 * 1024)];
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const dkim = { domainName: 'example.test', keySelector: 'fixture', privateKey };

  // Measure the MIME overhead instead of assuming a fixed multipart header size.
  // Short ASCII lines preserve a predictable body size without transfer encoding.
  const base = await renderOutboundMime({ ...sent, text_body: 'x' }, files);
  const line = `${'x'.repeat(64)}\r\n`;
  const padding = MiB - 128 - base.length;
  const text_body = line.repeat(Math.floor(padding / line.length)) + 'x'.repeat(padding % line.length + 1);
  const message = { ...sent, text_body };
  const signed = await renderOutboundMime(message, files, dkim);
  assert.ok(Buffer.isBuffer(signed));
  assert.match(signed.subarray(0, 1024).toString('ascii'), /^DKIM-Signature:/m);
  assert.ok(signed.length > MiB, 'signed MIME exceeds the lower limit');

  policy = 1;
  const unsigned = await renderOutboundMime(message, files);
  assert.ok(unsigned.length <= MiB, 'unsigned MIME fits the lower limit');
  await assert.rejects(renderOutboundMime(message, files, dkim), mimeTooLarge);
});
