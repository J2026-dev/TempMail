import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import { pluginKeys, publicPlugins } from '../src/plugins.js';
import admin from '../src/routes/admin.js';

const defaults = { enabled: false, size: 180, side: 'right' };
const enabled = { enabled: true, size: 320, side: 'left' };

test('only allowlisted display options become public; absent or invalid settings stay disabled', () => {
  assert.deepEqual(pluginKeys, ['plugin_mail_muse']);
  for (const stored of [undefined, null, { enabled: true }, { ...enabled, src: '/other.js' }]) {
    assert.deepEqual(publicPlugins({ plugin_mail_muse: stored, unrelated: 1 }), { 'mail-muse': defaults });
  }
  assert.deepEqual(publicPlugins({ plugin_mail_muse: enabled, unrelated: 1 }), { 'mail-muse': enabled });
});

test('only admins can change built-in plugins and failed writes roll back', async t => {
  let stored, draft, failWrite = false, failAudit = false;
  const events = [];
  t.mock.method(pool, 'query', async (sql, args) => {
    assert.match(sql, /^SELECT key, value FROM settings/);
    assert.deepEqual(args, [pluginKeys]);
    return { rows: stored ? [{ key: 'plugin_mail_muse', value: stored }] : [] };
  });
  t.mock.method(pool, 'connect', async () => ({
    release() {},
    async query(sql, args) {
      if (sql === 'BEGIN') draft = stored;
      else if (sql === 'COMMIT') stored = draft;
      else if (sql === 'ROLLBACK') events.push('rollback');
      else if (sql.startsWith('INSERT INTO settings') && sql.includes('DO NOTHING')) {
        assert.equal(args[0], 'plugin_mail_muse');
        if (draft === undefined) draft = JSON.parse(args[1]);
      } else if (sql.startsWith('SELECT value FROM settings')) {
        assert.match(sql, /FOR UPDATE/);
        assert.deepEqual(args, ['plugin_mail_muse']);
        return { rows: draft === undefined ? [] : [{ value: draft }] };
      } else if (sql.startsWith('INSERT INTO settings')) {
        assert.equal(args[0], 'plugin_mail_muse');
        draft = JSON.parse(args[1]);
        if (failWrite) throw new Error('simulated write error');
      } else if (sql.startsWith('INSERT INTO audit_logs')) {
        assert.deepEqual(args.slice(2, 5), ['admin.plugin.update', 'plugin', 'mail-muse']);
        if (failAudit) throw new Error('simulated audit error');
        events.push(JSON.parse(args[6]));
      } else assert.fail(sql);
      return { rows: [] };
    }
  }));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.session = { role: req.get('x-role'), userId: 'test' }; next(); });
  app.use('/admin', admin);
  app.use((err, req, res, next) => res.sendStatus(err.status || (err.name === 'ZodError' ? 400 : 500)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/admin/plugins`;
  const get = (role = 'admin') => fetch(url, { headers: { 'x-role': role } });
  const read = async () => (await (await get()).json()).data['mail-muse'];
  const patch = (body, role = 'admin', id = 'mail-muse') => fetch(`${url}/${id}`, {
    method: 'PATCH', headers: { 'x-role': role, 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.deepEqual(await read(), defaults);
  assert.equal((await get('user')).status, 403);
  assert.equal((await patch(enabled, 'user')).status, 403);
  assert.equal((await patch(enabled, 'admin', 'unknown')).status, 404);
  for (const change of [{ size: 95 }, { size: 321 }, { size: 99.5 }, { side: 'top' }, { enabled: 'true' }, { src: '/other.js' }]) {
    assert.equal((await patch({ ...enabled, ...change })).status, 400);
  }
  assert.equal(stored, undefined);
  assert.equal((await patch(enabled)).status, 200);
  assert.deepEqual(await read(), enabled);
  failWrite = true;
  assert.equal((await patch(defaults)).status, 500);
  assert.deepEqual(await read(), enabled);
  failWrite = false;
  const disabled = { ...defaults, size: 96 };
  assert.equal((await patch(disabled)).status, 200);
  assert.deepEqual(await read(), disabled);
  assert.deepEqual(events, [enabled, 'rollback', disabled]);

  // Another admin just disabled the widget. A width-only change must not re-enable it.
  assert.equal((await patch({ size: 201 })).status, 200);
  assert.deepEqual(await read(), { ...disabled, size: 201 });
  assert.deepEqual(events.at(-1), { ...disabled, size: 201 });
  failAudit = true;
  assert.equal((await patch({ enabled: true })).status, 500);
  assert.deepEqual(await read(), { ...disabled, size: 201 });
  failAudit = false;
  for (const invalid of [{}, { enabled: null }, { size: 90 }, { side: 'up' }, { src: 'other' }]) {
    assert.equal((await patch(invalid)).status, 400);
  }
  for (stored of [undefined, { enabled: true, size: 0 }, { ...enabled, extra: 1 }]) {
    assert.equal((await patch({ side: 'left' })).status, 200);
    assert.deepEqual(await read(), { ...defaults, side: 'left' });
  }
});
