import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { pool } from '../src/db.js';
import { loadSession } from '../src/auth.js';
import { registerWebAssets } from '../src/web-assets.js';

async function fixture(t, isProduction = true) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tempmail-assets-'));
  const root = path.join(directory, 'dist');
  await fs.mkdir(path.join(root, 'assets'), { recursive: true });
  await fs.writeFile(path.join(root, 'index.html'), '<!doctype html><title>Current build</title>');
  await fs.writeFile(path.join(root, 'assets/index-AbCd1234.js'), 'console.log("cached build");');
  await fs.writeFile(path.join(root, 'logo.svg'), '<svg></svg>');
  await fs.writeFile(path.join(directory, 'private.txt'), 'never serve this');
  let sessionQueries = 0;
  t.mock.method(pool, 'query', async sql => {
    assert.match(sql, /FROM sessions s/);
    sessionQueries++;
    return { rows: [{ id: 'session', user_id: 'owner', user_status: 'active', user_role: 'admin' }] };
  });
  const app = express();
  app.use((req, res, next) => { req.cookies = { tm_session: 'session-cookie' }; next(); });
  app.use('/api', loadSession);
  app.get('/api/session', (req, res) => res.json({ userId: req.session?.userId }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));
  registerWebAssets(app, root, { isProduction });
  app.use((error, req, res, next) => res.status(error.status || 500).send('request failed'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(directory, { recursive: true, force: true }); });
  return { request: (url, options) => fetch('http://127.0.0.1:' + server.address().port + url, options), queries: () => sessionQueries };
}

test('static files and SPA navigation avoid session SQL, while API requests still authenticate', async t => {
  const { request, queries } = await fixture(t);
  for (const url of ['/', '/index.html', '/mail/box', '/admin/settings', '/assets/index-AbCd1234.js', '/logo.svg']) {
    const response = await request(url);
    assert.equal(response.status, 200, url);
    await response.text();
  }
  assert.equal(queries(), 0);
  const session = await request('/api/session');
  assert.deepEqual(await session.json(), { userId: 'owner' });
  assert.equal(queries(), 1);
});

test('content hashed assets cache immutably while HTML and unversioned files revalidate', async t => {
  const { request } = await fixture(t);
  const asset = await request('/assets/index-AbCd1234.js');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.match(asset.headers.get('content-type'), /javascript/);
  const etag = asset.headers.get('etag');
  await asset.text();
  // Native HTTP keeps this a conditional cache validation; fetch adds no-cache.
  const unchanged = await new Promise((resolve, reject) => {
    http.get(asset.url, { headers: { 'If-None-Match': etag } }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    }).on('error', reject);
  });
  assert.equal(unchanged, 304);
  for (const url of ['/', '/index.html', '/mail/box', '/logo.svg']) {
    const response = await request(url);
    assert.equal(response.headers.get('cache-control'), 'no-cache', url);
    await response.text();
  }
});

test('missing assets and encoded traversal never receive the SPA document', async t => {
  const { request, queries } = await fixture(t);
  for (const url of ['/assets/missing.js', '/assets/missing', '/missing.css', '/missing%2Ejs', '/.env', '/assets/..%2f..%2fprivate.txt', '/%E0%A4%A']) {
    const response = await request(url);
    assert.ok([400, 403, 404].includes(response.status), url);
    assert.doesNotMatch(await response.text(), /Current build|never serve this/);
  }
  assert.equal(queries(), 0);
});

test('development asset responses revalidate', async t => {
  const { request } = await fixture(t, false);
  const response = await request('/assets/index-AbCd1234.js');
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  await response.text();
});
