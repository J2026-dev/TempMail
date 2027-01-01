import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import nodemailer from 'nodemailer';
import { pool } from '../src/db.js';
import { runOutboundOnce, startOutboundWorker, stopOutboundWorker } from '../src/mail/queue.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('outbound shutdown drains delivery checkpoints and claims no additional mail', async t => {
  const sending = deferred();
  const accepted = deferred();
  const operations = [];
  let claims = 0;
  const query = async (sql, values = []) => {
    operations.push({ sql, values });
    if (sql.includes('RETURNING locked_at::text')) return { rows: [{ stamp: 'fixture-claim' }] };
    if (sql.startsWith('SELECT 1 FROM outbound_queue')) return { rows: [{}] };
    if (sql.includes('outbound_queue_paused')) return { rows: [{ value: false }] };
    if (sql.includes('SELECT q.* FROM outbound_queue')) {
      claims++;
      return { rows: [{ id: 'queue', sent_message_id: 'mail', attempts: 0, max_attempts: 5 }] };
    }
    if (sql.includes('SELECT sm.*, m.label')) return { rows: [{ id: 'mail', mailbox_id: 'box',
      from_address: 'sender@example.org', mailbox_address: 'sender@example.org', to_addresses: ['recipient@example.net'],
      cc_addresses: [], bcc_addresses: [], subject: 'shutdown fixture', text_body: 'fixture',
      disabled: false, can_send: true, domain_status: 'active' }] };
    return { rows: [] };
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  t.mock.method(dns, 'resolveMx', async () => [{ priority: 10, exchange: 'mx.example.net' }]);
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(nodemailer, 'createTransport', options => ({ async sendMail() {
    if (options.streamTransport) return { message: Buffer.from('synthetic MIME') };
    sending.resolve();
    await accepted.promise;
    return { accepted: ['recipient@example.net'], messageId: 'message-id' };
  } }));
  t.after(async () => { accepted.resolve(); await stopOutboundWorker(); });

  startOutboundWorker({ access: fn => fn() });
  await sending.promise;
  let stopped = false;
  const stopping = stopOutboundWorker().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, 'must keep the DB available while SMTP is in flight');
  accepted.resolve();
  await stopping;

  assert.equal(claims, 1, 'shutdown must not continue the five-message batch');
  assert.ok(operations.some(({ sql }) => sql.includes('INSERT INTO outbound_delivered_recipients')));
  const completed = operations.findIndex(({ sql }) => sql.includes("UPDATE outbound_queue SET status='sent'"));
  assert.ok(completed > 0);
  assert.equal(operations.at(-1).sql, 'COMMIT');
  const count = operations.length;
  await runOutboundOnce();
  assert.equal(operations.length, count, 'a stopped worker must not claim new mail');
});
