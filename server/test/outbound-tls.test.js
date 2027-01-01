import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSmtpServer } from '../src/mail/smtp.js';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { pool } from '../src/db.js';
import { deliverMessage, resolveMailExchangers } from '../src/mail/mailer.js';
import { config, validateConfig } from '../src/config.js';

const mx = 'mx.example.org';
const address = '93.184.216.34';
const recipient = 'receiver@example.org';
const sent = { from_address: 'sender@example.net', to_addresses: [recipient], text_body: 'fixture' };
const records = (...names) => names.map((exchange, priority) => ({ exchange, priority }));

function transportFixture(t, hosts, transport) {
  t.mock.method(pool, 'query', async () => ({ rows: [] }));
  t.mock.method(dns, 'resolveMx', async () => records(...hosts));
  t.mock.method(dns, 'lookup', async () => [{ address, family: 4 }]);
  t.mock.method(console, 'warn', () => {});
  const create = nodemailer.createTransport.bind(nodemailer);
  t.mock.method(nodemailer, 'createTransport', options => options.streamTransport ? create(options) : transport(options, create));
}

test('outbound attempts require verified STARTTLS for each MX, with a single acceptance checkpoint', async t => {
  const attempts = [], accepted = [];
  transportFixture(t, [mx, 'backup.example.org'], options => ({ async sendMail() {
    attempts.push(options);
    if (attempts.length === 1) throw new Error('first server unavailable');
    return { accepted: [recipient] };
  } }));
  await deliverMessage({ sent, onRecipientsDelivered: emails => accepted.push(...emails) });
  assert.deepEqual(accepted, [recipient]);
  assert.deepEqual(attempts.map(o => o.tls.servername), [mx, 'backup.example.org']);
  for (const attempt of attempts) {
    assert.equal(attempt.host, address);
    assert.equal(attempt.requireTLS, true);
    assert.equal(attempt.tls.rejectUnauthorized, true);
    assert.equal(attempt.tls.minVersion, 'TLSv1.2');
  }
});

test('unusable MX records do not cancel other candidates; addresses are bounded and deduplicated', async t => {
  t.mock.method(dns, 'resolveMx', async () => records('missing.example.org', mx, mx, 'other.example.org'));
  t.mock.method(dns, 'lookup', async host => {
    if (host !== mx) throw Object.assign(new Error('no address'), { code: 'ENOTFOUND' });
    return [{ address }, { address }, { address: '93.184.216.35' }];
  });
  assert.deepEqual(await resolveMailExchangers('example.org'), [
    { host: mx, address }, { host: mx, address: '93.184.216.35' }
  ]);
});

test('only an absent MX record permits implicit delivery; NXDOMAIN, null MX and cancellation do not', async t => {
  let code = 'ENOTFOUND';
  const resolve = t.mock.method(dns, 'resolveMx', async () => {
    if (!code) return records('.');
    throw Object.assign(new Error('fixture'), { code });
  });
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address }]);
  await assert.rejects(resolveMailExchangers('example.org'), { code: 'ENOTFOUND' });
  code = null;
  await assert.rejects(resolveMailExchangers('example.org'), /MX/);
  await assert.rejects(resolveMailExchangers('example.org', AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(resolve.mock.callCount(), 2);
  assert.equal(lookup.mock.callCount(), 0);
  code = 'ENODATA';
  assert.deepEqual(await resolveMailExchangers('example.org'), [{ host: 'example.org', address }]);
});

test('MX candidates share a ten-attempt limit without crowding out a backup host', async t => {
  t.mock.method(dns, 'resolveMx', async () => records(mx, 'backup.example.org'));
  t.mock.method(dns, 'lookup', async host => host === mx
    ? Array.from({ length: 12 }, (_, i) => ({ address: '93.184.216.' + (i + 1) })) : [{ address }]);
  const targets = await resolveMailExchangers('example.org');
  assert.equal(targets.length, 10);
  assert.deepEqual(targets.at(-1), { host: 'backup.example.org', address });
});

async function loopback(t, tls) {
  const sessions = [];
  const server = new SMTPServer({
    name: mx, authOptional: true, disableReverseLookup: true, closeTimeout: 1000,
    disabledCommands: tls ? ['AUTH'] : ['AUTH', 'STARTTLS'], hideSTARTTLS: !tls,
    ...tls,
    onMailFrom(_, session, cb) { sessions.push(session.secure); cb(); },
    onData(stream, _, cb) { stream.once('end', cb); stream.resume(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server.server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  let trust = false;
  const hosts = [mx];
  transportFixture(t, hosts, (options, create) => create({
    ...options, host: '127.0.0.1', port: server.server.address().port,
    tls: { ...options.tls, ...(trust ? { ca: tls.cert } : {}) }
  }));
  return { sessions, hosts, trustFixture: () => { trust = true; } };
}

test('loopback: a server without STARTTLS gets no envelope and no delivery checkpoint', { timeout: 10000 }, async t => {
  const { sessions } = await loopback(t);
  const accepted = [], failed = [];
  await assert.rejects(deliverMessage({ sent, onRecipientsDelivered: emails => accepted.push(...emails),
    onDomainFailed: domain => failed.push(domain) }));
  assert.deepEqual(sessions, []);
  assert.deepEqual(accepted, []);
  assert.deepEqual(failed, ['example.org']);
});

function fixtureCertificate() {
  // Ephemeral fixture only; never log the key or certificate.
  const result = spawnSync('openssl', ['req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1',
    '-subj', `/CN=${mx}`, '-addext', `subjectAltName=DNS:${mx}`, '-keyout', '-', '-out', '-'], { encoding: 'utf8', windowsHide: true });
  if (result.error?.code === 'ENOENT') return null;
  assert.equal(result.status, 0, 'test certificate generation failed');
  const key = result.stdout.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/)?.[0];
  const cert = result.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  assert.ok(key && cert, 'missing test certificate');
  return { key, cert };
}

test('inbound SMTP pauses on an old certificate until the matching host is configured', async t => {
  const pair = fixtureCertificate();
  if (!pair) return t.skip('OpenSSL not installed');
  const root = await mkdtemp(join(tmpdir(), 'tempmail-smtp-certificate-'));
  const previous = { smtpTlsKeyPath: config.smtpTlsKeyPath, smtpTlsCertPath: config.smtpTlsCertPath, smtpHostname: config.smtpHostname };
  t.after(async () => {
    Object.assign(config, previous);
    await rm(root, { recursive: true, force: true });
  });
  config.smtpTlsKeyPath = join(root, 'tls.key');
  config.smtpTlsCertPath = join(root, 'tls.crt');
  await writeFile(config.smtpTlsKeyPath, pair.key, { mode: 0o600 });
  const partial = createSmtpServer({ access: () => assert.fail('A half-published pair must not enable plaintext') });
  assert.equal((await new Promise(resolve => partial.onConnect({ remoteAddress: '192.0.2.1' }, resolve))).responseCode, 421);
  await writeFile(config.smtpTlsCertPath, pair.cert, { mode: 0o600 });
  config.smtpHostname = 'other.example.org';
  const old = createSmtpServer({ access: () => assert.fail('Stale TLS must not enter the mail handler') });
  assert.equal(old.options.hideSTARTTLS, true);
  const result = await new Promise(resolve => old.onConnect({ remoteAddress: '192.0.2.1' }, resolve));
  assert.equal(result.responseCode, 421);
  config.smtpHostname = mx;
  const current = createSmtpServer();
  assert.equal(current.options.hideSTARTTLS, false);
  assert.equal(current.options.disabledCommands.includes('STARTTLS'), false);
});

test('loopback: requires both a trusted chain and the matching MX hostname', { timeout: 15000 }, async t => {
  const pair = fixtureCertificate();
  if (!pair) return t.skip('OpenSSL not installed');
  const { sessions, hosts, trustFixture } = await loopback(t, pair);
  await assert.rejects(deliverMessage({ sent }));
  assert.deepEqual(sessions, []);
  trustFixture();
  hosts[0] = 'other.example.org';
  await assert.rejects(deliverMessage({ sent }));
  assert.deepEqual(sessions, []);
  hosts[0] = mx;
  await deliverMessage({ sent });
  assert.deepEqual(sessions, [true]);
});

test('production configuration rejects globally disabled Node certificate verification', t => {
  const previous = config.isProduction;
  const old = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  t.after(() => {
    config.isProduction = previous;
    if (old == null) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = old;
  });
  config.isProduction = true;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  assert.ok(validateConfig().some(problem => problem.includes('NODE_TLS_REJECT_UNAUTHORIZED')));
});
