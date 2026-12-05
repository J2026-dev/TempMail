import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { api, apiBlob } from '../../web/src/lib/api.js';
import { pool } from '../src/db.js';
import { csrfGuard } from '../src/http.js';
import adminRoutes from '../src/routes/admin.js';

test('one domain form request creates once and returns the complete list row; duplicates are a 409', async (t) => {
  const domains = new Map();
  let insertAttempts = 0;
  let audits = 0;
  t.mock.method(pool, 'query', async (sql, args) => {
    if (sql.includes('FROM settings')) return { rows: [] };
    if (sql.includes('INSERT INTO domains')) {
      insertAttempts++;
      assert.match(sql, /ON CONFLICT \(name\) DO NOTHING/);
      const [name, status, privateKey, publicKey] = args;
      assert.match(privateKey, /^v1\./);
      if (domains.has(name)) return { rows: [] };
      const row = { id: 'sample-domain', name, status, dkim_selector: 'tempmail',
        dkim_public_key: publicKey, created_at: new Date('2026-01-01T00:00:00Z') };
      domains.set(name, row);
      return { rows: [row] };
    }
    if (sql.includes('INSERT INTO audit_logs')) { audits++; return {}; }
    if (sql.includes('FROM domains d LEFT JOIN')) return { rows: [...domains.values()] };
    throw new Error(`Unexpected query: ${sql}`);
  });

  const app = express();
  app.use(express.json());
  let posts = 0;
  let lists = 0;
  let downloads = 0;
  app.use((req, res, next) => {
    req.session = { userId: 'sample-admin', role: 'admin', csrf_token: 'test-csrf' };
    next();
  });
  app.use(csrfGuard);
  app.post('/api/admin/domains', (req, res, next) => { posts++; next(); });
  app.get('/api/admin/domains', (req, res, next) => { lists++; next(); });
  app.post('/sample-export', (req, res) => { downloads++; res.send(Buffer.from('fixture')); });
  app.use('/api/admin', adminRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ ok: false, error: { code: error.code, message: error.message } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (key) => key === 'tm_csrf' ? 'test-csrf' : null }
  });
  t.after(() => {
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
    else delete globalThis.localStorage;
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = base + '/api/admin/domains';
  const create = (name, status) => api(url, { method: 'POST', body: { name, status } });

  const created = await create('Example.COM.', 'pending');
  assert.equal(posts, 1);
  assert.equal(created.name, 'example.com');
  assert.equal(created.mailboxCount, 0);
  assert.equal(created.messageCount, 0);
  assert.equal(created.catchAllMailboxId, null);
  assert.match(created.records.dkim.value, /^v=DKIM1; k=rsa; p=.+/);
  assert.ok(!JSON.stringify(created).includes('private_key'));

  await assert.rejects(create('example.com', 'active'), { status: 409, code: 'domain_exists' });
  await assert.rejects(create('https://example.com', 'active'), { status: 400, code: 'invalid_domain' });
  assert.equal(posts, 3);
  assert.equal(insertAttempts, 2);
  assert.equal(audits, 1);
  assert.deepEqual(await api(url), [created]);
  assert.equal(lists, 1);

  const blob = await apiBlob(base + '/sample-export', { method: 'POST', body: { ids: ['sample-mail'] } });
  assert.equal(await blob.text(), 'fixture');
  assert.equal(downloads, 1);
});
