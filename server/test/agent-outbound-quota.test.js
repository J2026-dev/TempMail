import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import agent from '../src/routes/agent.js';

const mailbox = { id: 'box', address: 'box@example.net', domain: 'example.net', domain_status: 'active', can_send: true };
const settings = { outbound_enabled: true, outbound_daily_limit: 3, outbound_site_daily_limit: 10 };

async function send(t, { mailboxUsed, siteUsed, knownUsage, memberPermission, scopes = ['send'] }) {
  const shared = memberPermission !== undefined;
  t.mock.method(pool, 'query', async (sql, params) => {
    if (sql.includes('FROM api_keys k')) return { rows: [{
      id: 'key', user_id: 'owner', user_status: 'active', mailbox_id: shared ? null : mailbox.id, scopes,
      owner_user_id: shared ? null : 'owner', domain_status: shared ? null : mailbox.domain_status
    }] };
    if (sql.startsWith('UPDATE api_keys') || sql.includes('INSERT INTO audit_logs')) return { rows: [] };
    if (shared && sql.includes('mailbox_members')) {
      assert.match(sql, /mm\.mailbox_id=m\.id AND mm\.user_id=\$1/);
      assert.match(sql, /m\.owner_user_id=\$1 OR mm\.permission=ANY\(\$2::text\[\]\)/);
      assert.match(sql, /lower\(m\.address\)=\$3/);
      assert.deepEqual(params, ['owner', ['write', 'manage'], mailbox.address]);
      return { rows: params[1].includes(memberPermission) ? [mailbox] : [] };
    }
    if (sql.includes('FROM mailboxes m')) return { rows: [mailbox] };
    if (sql.includes('FROM settings')) return { rows: [{ value: settings[params[0]] }] };
    throw new Error(`Unexpected pool query: ${sql}`);
  });

  // Record attempts even on rollback, so an early queue insert cannot go unnoticed.
  const steps = [];
  const query = async (sql, params) => {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) steps.push(sql);
    else if (sql.includes('FROM settings')) {
      return { rows: Object.entries(settings).map(([key, value]) => ({ key, value, site_used: knownUsage })) };
    } else if (sql.includes('INSERT INTO sent_messages')) {
      steps.push('message');
      return { rows: [{ id: 'sent-1' }] };
    } else if (sql.includes('INSERT INTO outbound_usage')) {
      assert.deepEqual(params, [mailbox.id, settings.outbound_daily_limit]);
      steps.push('mailbox');
      return { rows: mailboxUsed < params[1] ? [{ sent_count: mailboxUsed + 1 }] : [] };
    } else if (sql.includes('INSERT INTO outbound_site_usage')) {
      assert.deepEqual(params, [settings.outbound_site_daily_limit]);
      steps.push('site');
      return { rows: siteUsed < params[0] ? [{ sent_count: siteUsed + 1 }] : [] };
    } else if (sql.includes('INSERT INTO outbound_queue')) {
      steps.push(`queue:${params[0]}`);
    } else throw new Error(`Unexpected transaction query: ${sql}`);
    return { rows: [] };
  };
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));

  const app = express();
  app.use(agent);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ code: error.code, message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/send`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tm_synthetic-test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: 'recipient@example.net', text: 'Synthetic message', address: shared ? mailbox.address : undefined })
  });
  return { status: response.status, body: await response.json(), steps };
}

test('Agent /send accepts the last available slot and queues the message once', async t => {
  const { status, body, steps } = await send(t, { mailboxUsed: 2, siteUsed: 9 });
  assert.equal(status, 202, body.message);
  assert.equal(body.data.id, 'sent-1');
  assert.equal(body.data.status, 'queued');
  assert.deepEqual(steps, ['BEGIN', 'mailbox', 'message', 'site', 'queue:sent-1', 'COMMIT']);
});

test('Agent /send rejects a known full site before writing message data', async t => {
  const { status, body, steps } = await send(t, { mailboxUsed: 2, siteUsed: 10, knownUsage: '10' });
  assert.equal(status, 429);
  assert.equal(body.code, 'outbound_site_quota');
  assert.deepEqual(steps, ['BEGIN', 'ROLLBACK']);
});

test('Agent /send rolls back the message and mailbox reservation when the site is full', async t => {
  const { status, body, steps } = await send(t, { mailboxUsed: 2, siteUsed: 10 });
  assert.equal(status, 429, body.message);
  assert.equal(body.code, 'outbound_site_quota');
  assert.deepEqual(steps, ['BEGIN', 'mailbox', 'message', 'site', 'ROLLBACK']);
});

test('Agent /send rejects a full mailbox without reserving site quota or queuing', async t => {
  const { status, body, steps } = await send(t, { mailboxUsed: 3, siteUsed: 9 });
  assert.equal(status, 429, body.message);
  assert.equal(body.code, 'outbound_quota');
  assert.deepEqual(steps, ['BEGIN', 'mailbox', 'ROLLBACK']);
});

test('an unbound Agent key needs both mailbox write access and send scope', async t => {
  const availableQuota = { mailboxUsed: 0, siteUsed: 0 };
  await t.test('read-only membership cannot send', async t => {
    const { status, body, steps } = await send(t, { ...availableQuota, memberPermission: 'read' });
    assert.equal(status, 403);
    assert.equal(body.code, 'mailbox_forbidden');
    assert.deepEqual(steps, []);
  });
  for (const memberPermission of ['write', 'manage']) {
    await t.test(`${memberPermission} membership can send with send scope`, async t => {
      const { status, body, steps } = await send(t, { ...availableQuota, memberPermission });
      assert.equal(status, 202, body.message);
      assert.equal(body.data.status, 'queued');
      assert.deepEqual(steps, ['BEGIN', 'mailbox', 'message', 'site', 'queue:sent-1', 'COMMIT']);
    });
  }
  await t.test('manage key scope alone cannot send', async t => {
    const { status, body, steps } = await send(t, { ...availableQuota, memberPermission: 'manage', scopes: ['manage'] });
    assert.equal(status, 403);
    assert.equal(body.code, 'scope_required');
    assert.deepEqual(steps, []);
  });
});
