import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { pool, transaction } from '../src/db.js';
import { ApiError } from '../src/http.js';
import { applyPrivateSiteChange, preparePrivateSiteChange, readPrivateSite } from '../src/private-site.js';
import adminRoutes from '../src/routes/admin.js';
import siteRoutes from '../src/routes/site.js';
import { verifyUserPassword } from '../src/security.js';

test('shared CLI and web settings protect the site, rotate its password and revoke site sessions only', async (t) => {
  const settings = new Map();
  const sessions = new Set();
  let locked = false;
  let inTransaction = false;
  const dbQuery = async (sql, args = []) => {
    if (sql === 'BEGIN') { inTransaction = true; return {}; }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { inTransaction = locked = false; return {}; }
    if (sql.includes('pg_advisory_xact_lock')) { assert.ok(inTransaction); locked = true; return {}; }
    if (sql.includes('FROM settings')) {
      return { rows: [args[0]].flat().filter((key) => settings.has(key)).map((key) => ({ key, value: settings.get(key) })) };
    }
    if (sql.startsWith('SELECT 1 FROM site_access_sessions')) return { rows: sessions.has(args[0]) ? [{}] : [] };
    if (sql.startsWith('INSERT INTO audit_logs')) return {};
    assert.ok(locked, 'site changes must use the shared transaction lock');
    if (sql.startsWith('INSERT INTO settings')) settings.set(args[0], JSON.parse(args[1]));
    else if (sql.startsWith('DELETE FROM settings')) settings.delete(args[0]);
    else if (sql === 'DELETE FROM site_access_sessions') sessions.clear();
    else if (sql.startsWith('INSERT INTO site_access_sessions')) sessions.add(args[0]);
    else assert.equal(sql, 'DELETE FROM site_access_sessions WHERE expires_at<=now()');
    return {};
  };
  t.mock.method(pool, 'query', dbQuery);
  t.mock.method(pool, 'connect', async () => ({ query: dbQuery, release() {} }));

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { userId: 'test-admin', role: 'admin' };
    req.cookies = { tm_site_access: req.get('cookie')?.split('=')[1] };
    next();
  });
  app.use('/site', siteRoutes);
  app.use('/admin', adminRoutes);
  app.use((err, req, res, next) => {
    assert.ok(err instanceof ApiError, err.stack);
    res.status(err.status).json({ code: err.code });
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const change = async (input) => {
    const prepared = await preparePrivateSiteChange(input);
    return transaction((client) => applyPrivateSiteChange(client, prepared));
  };
  const post = (path, body, method = 'POST') => fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const gate = async (cookie) => (await (await fetch(base + '/site/status', { headers: cookie ? { cookie } : {} })).json()).data;

  await assert.rejects(change({ enabled: true }), { code: 'private_site_password_required' });
  await assert.rejects(change({ password: 'short' }), { code: 'private_site_password_length' });
  assert.deepEqual(await gate(), { enabled: false, locked: false });
  assert.equal(await change({ password: 'original phrase' }), true);
  const initial = await readPrivateSite();
  assert.equal(initial.enabled, false);
  assert.match(initial.passwordHash, /^scrypt\$/);
  assert.equal(await verifyUserPassword('original phrase', initial.passwordHash), true);
  assert.equal(await change({ enabled: true }), false);
  assert.deepEqual(await gate(), { enabled: true, locked: true });

  const response = await post('/site/unlock', { password: 'original phrase' });
  assert.equal(response.status, 200);
  const session = response.headers.get('set-cookie').split(';')[0];
  assert.deepEqual(await gate(session), { enabled: true, locked: false });
  const denied = await post('/admin/settings', { private_site_password: '' }, 'PATCH');
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).code, 'private_site_password_required');
  const rotated = await post('/admin/settings', { private_site_password: 'updated phrase' }, 'PATCH');
  assert.equal(rotated.status, 200);
  assert.equal((await rotated.json()).data.siteSessionsRevoked, true);
  assert.deepEqual(await gate(session), { enabled: true, locked: true });
  assert.equal((await post('/site/unlock', { password: 'original phrase' })).status, 401);
  assert.equal((await post('/site/unlock', { password: 'updated phrase' })).status, 200);
  const updated = await readPrivateSite();
  assert.equal(await change({ enabled: false }), true);
  assert.deepEqual(await gate(), { enabled: false, locked: false });
  assert.equal((await readPrivateSite()).passwordHash, updated.passwordHash);
  assert.equal(sessions.size, 0);
});
