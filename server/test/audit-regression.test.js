import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import express from 'express';
import { checkSetupSpf } from '../src/mail/spf.js';
import { splitAcceptedRecipients } from '../src/mail/mailer.js';
import { deliverReceivedMail } from '../src/mail/parser.js';
import { migrate, pool } from '../src/db.js';
import { limitUploadStream } from '../src/routes/messages.js';
import mailboxRoutes from '../src/routes/mailboxes.js';
import { csrfGuard } from '../src/http.js';
import { hashAddressPassword } from '../src/security.js';

test('setup does not treat the presence of an SPF TXT record as proof of authorization', () => {
  const setup = { host: 'mail.example.net', domain: 'example.net', expectedIp: '192.0.2.10', mxMatches: true, hostMatches: true };
  assert.equal(checkSetupSpf(['v=spf1 a mx ~all'], setup), 'matched');
  assert.equal(checkSetupSpf(['v=spf1 -all'], setup), 'unmatched');
  assert.equal(checkSetupSpf(['v=spf1 include:example.org -all'], setup), 'manual');
  assert.equal(checkSetupSpf(['v=spf1 mx -all', 'v=spf1 -all'], setup), 'multiple');
  assert.equal(checkSetupSpf(['v=spf1 a mx ~all'], { ...setup, hostMatches: false }), 'unmatched');
});

test('only the remaining recipients are eligible for another MX attempt', () => {
  assert.deepEqual(splitAcceptedRecipients(['first@example.net', 'second@example.net'], ['First@Example.net', 'other@example.net']), {
    accepted: ['first@example.net'], remaining: ['second@example.net']
  });
});

test('local SMTP distinguishes idempotent storage from a missing recipient', async (t) => {
  const known = 'first@example.net';
  const missing = 'second@example.net';
  t.mock.method(pool, 'query', async (sql, [value]) => ({
    rows: sql.includes('lower(m.address)') && value === known ? [{ id: 'mailbox', address: known }] : []
  }));
  t.mock.method(pool, 'connect', async () => ({ release() {}, query: async () => ({ rows: [] }) }));
  const checkpoints = [];
  const raw = Buffer.from('From: sender@example.org\r\nMessage-ID: <mail@example.org>\r\n\r\nHello');
  const result = await deliverReceivedMail(raw, [known, missing], {}, (accepted) => checkpoints.push(...accepted));
  assert.deepEqual(result, { stored: [], missing: [missing] });
  assert.deepEqual(checkpoints, [known]);
});

test('streaming limit forwards a normal upload and stops passing bytes when the cumulative limit is reached', async () => {
  for (const limit of [8, 4]) {
    const source = Readable.from([Buffer.from('123'), Buffer.from('45')]);
    let bytes = 0;
    const destination = new Writable({ write(chunk, encoding, done) { bytes += chunk.length; done(); } });
    const complete = finished(destination);
    limitUploadStream(source, destination, limit);
    if (limit === 8) { await complete; assert.equal(bytes, 5); }
    else { await assert.rejects(complete, { status: 413 }); assert.equal(bytes, 3); }
  }
});

test('legacy schema marker reapplies initial SQL once under a lock, then checks recorded checksums', async (t) => {
  const versions = new Map([['001_init', null]]);
  const statements = [];
  t.mock.method(pool, 'connect', async () => ({ release() {}, async query(sql, parameters = []) {
    statements.push(sql);
    if (sql.startsWith('SELECT checksum')) return { rows: versions.has(parameters[0]) ? [{ checksum: versions.get(parameters[0]) }] : [] };
    if (sql.startsWith('INSERT INTO schema_migrations(version,checksum)')) versions.set(...parameters);
    return {};
  } }));
  await migrate();
  assert.match(statements[1], /pg_advisory_xact_lock/);
  assert.ok(statements.some((sql) => sql.startsWith('CREATE EXTENSION')));
  assert.ok(statements.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS outbound_delivered_recipients')));
  assert.match(versions.get('001_init'), /^[a-f0-9]{64}$/);
  assert.match(versions.get('002_runtime_upgrades'), /^[a-f0-9]{64}$/);
  statements.length = 0;
  await migrate();
  assert.ok(!statements.some((sql) => sql.startsWith('INSERT INTO schema_migrations') || sql.startsWith('CREATE EXTENSION') || sql.includes('outbound_delivered_recipients')));
});

test('claim needs an account, CSRF and mailbox password and does not enumerate unowned mailboxes', async (t) => {
  const address = 'inbox@example.net';
  const password = 'synthetic-mailbox-password';
  const hash = await hashAddressPassword(password);
  let claimed = false;
  const query = async (sql, values) => {
    if (sql.startsWith('SELECT m.id,m.password_hash')) {
      assert.match(sql, /m.owner_user_id IS NULL/);
      return { rows: !claimed && values[0] === address ? [{ id: 'mailbox', password_hash: hash }] : [] };
    }
    if (sql.includes('FROM settings') || sql.includes('INSERT INTO audit_logs')) return { rows: [] };
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return {};
    if (sql.includes('FOR NO KEY UPDATE')) return { rows: [{ id: 'owner' }] };
    if (sql.includes('SELECT count(*)')) return { rows: [{ n: 1 }] };
    if (sql.startsWith('UPDATE mailboxes m')) {
      assert.deepEqual(values, ['mailbox', 'owner', hash]);
      assert.match(sql, /SET owner_user_id=\$2,updated_at=now\(\)/);
      claimed = true;
      return { rows: [{ id: 'mailbox', address, expires_at: null }] };
    }
    throw Error('Unexpected database operation');
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  const app = express();
  app.use(express.json(), (req, res, next) => {
    if (req.get('x-test-user')) req.session = { userId: 'owner', csrf_token: 'test' };
    next();
  }, csrfGuard, mailboxRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ code: error.code }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (body, headers = { 'x-test-user': 'yes', 'x-csrf-token': 'test' }) => fetch(`${base}/claim`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
  });
  assert.equal((await fetch(`${base}/available`, { headers: { 'x-test-user': 'yes' } })).status, 404);
  assert.equal((await request({ address, password }, {})).status, 401);
  assert.equal((await request({ address, password }, { 'x-test-user': 'yes' })).status, 403);
  const wrong = await request({ address, password: 'different' });
  const missing = await request({ address: 'absent@example.net', password });
  assert.equal(wrong.status, 403);
  assert.equal(missing.status, 403);
  assert.deepEqual(await wrong.json(), await missing.json());
  assert.equal(claimed, false);
  const success = await request({ address, password });
  assert.equal(success.status, 200);
  assert.deepEqual((await success.json()).data, { id: 'mailbox', address, expires_at: null });
  assert.equal((await request({ address, password })).status, 403);
});
