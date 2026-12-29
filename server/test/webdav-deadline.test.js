import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { EventEmitter, once } from 'node:events';
import { Readable } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import childProcess, { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';
import { createBackup, deleteBackups, resolvePublicUrl, testWebdavConnection, listRemoteBackups } from '../src/backup/service.js';

const names = ['tempmail-20261201T120000Z.tmbackup', 'tempmail-20261202T120000Z.tmbackup'];
const file = '<response><propstat><prop><resourcetype/></prop><status>HTTP/1.1 200 OK</status></propstat></response>';

test('R-02 expired WebDAV budget stops before DNS or a numeric endpoint', async t => {
  const lookup = t.mock.method(dns, 'lookup', async () => []);
  const signal = AbortSignal.abort(new Error('operation expired'));
  for (const host of ['fixture.test', '93.184.216.34']) {
    await assert.rejects(resolvePublicUrl(`https://${host}/`, { signal }), /operation expired/);
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test('R-02 one WebDAV deadline stops a batch during a response and releases the cleanup slot', { timeout: 10000 }, async t => {
  // Synthetic settings and DNS. Transport is real Node HTTP on loopback, not TLS or a remote WebDAV service.
  t.mock.method(pool, 'query', async sql => {
    assert.match(sql, /SELECT key, value FROM settings/);
    return { rows: [{ key: 'webdav_url', value: 'https://fixture.test/dav' }] };
  });
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const requests = [];
  const budgets = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => {
    if (ms !== 300000) return timeout(ms);
    const controller = new AbortController();
    budgets.push(controller);
    return controller.signal;
  });
  const server = http.createServer((req, res) => {
    req.resume();
    requests.push(req.method);
    if (req.method === 'DELETE') {
      res.writeHead(204); res.end();
    } else if (requests.length === 3) {
      res.writeHead(207); res.write(file.slice(0, 10));
      const timer = setTimeout(() => res.end(file.slice(10)), 1000);
      res.on('close', () => clearTimeout(timer));
    } else { res.writeHead(207); res.end(file); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  t.mock.method(https, 'request', ({ method, path, signal }, callback) => http.request({
    hostname: '127.0.0.1', port: server.address().port, method, path, signal, agent: false
  }, response => {
    callback(response);
    if (requests.length === 3) setImmediate(() => budgets[0]?.abort());
  }));
  const errors = t.mock.method(console, 'error', () => {});
  assert.deepEqual(await deleteBackups('webdav', names), { deleted: [], failed: names });
  assert.equal(budgets.length, 1);
  assert.deepEqual(requests, ['PROPFIND', 'DELETE', 'PROPFIND']);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(await deleteBackups('webdav', [names[1]]), { deleted: [names[1]], failed: [] });
  assert.equal(budgets.length, 2);
  assert.deepEqual(requests.slice(3), ['PROPFIND', 'DELETE', 'PROPFIND', 'DELETE']);
});

test('R-02 failed WebDAV upload bounds compensation and only removes confirmed files on the original endpoint', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'tempmail-webdav-'));
  const previous = { backupDir: config.backupDir, databaseUrl: config.databaseUrl };
  config.backupDir = root;
  config.databaseUrl = 'postgres://fixture@127.0.0.1:1/fixture';
  const child = t.mock.method(childProcess, 'spawn', command => {
    assert.equal(command, 'pg_dump');
    const result = Object.assign(new EventEmitter(), { stdout: Readable.from([Buffer.from('synthetic')]), stderr: Readable.from([]) });
    process.nextTick(() => result.emit('close', 0));
    return result;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    child.mock.restore(); syncBuiltinESMExports();
    Object.assign(config, previous);
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(spawn, child);
  let endpointReads = 0;
  t.mock.method(pool, 'query', async sql => {
    if (sql.includes('SELECT key, value FROM settings')) {
      endpointReads++;
      return { rows: [{ key: 'webdav_url', value: 'https://fixture.test/dav' }] };
    }
    if (sql.includes('INSERT INTO backup_jobs')) return { rows: [{ id: 1 }] };
    return { rows: [] };
  });
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines = t.mock.method(AbortSignal, 'timeout', timeout);
  const requests = [];
  let failManifest = true;
  const server = http.createServer((req, res) => {
    const manifest = req.url.endsWith('.json');
    const action = `${req.method} ${manifest ? 'manifest' : 'archive'}`;
    requests.push(action);
    req.resume();
    req.on('end', () => {
      if (req.method === 'PROPFIND') {
        res.writeHead(207);
        res.end(manifest ? file.replace('<resourcetype/>', '<resourcetype><collection/></resourcetype>') : file);
      } else {
        res.writeHead(failManifest && action === 'PUT manifest' ? 503 : 204);
        res.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  t.mock.method(https, 'request', ({ method, path, signal }, callback) => http.request({
    hostname: '127.0.0.1', port: server.address().port, method, path, signal, agent: false
  }, callback));
  await assert.rejects(createBackup({ destination: 'webdav' }), /HTTP 503/);
  assert.equal(endpointReads, 1);
  assert.deepEqual(requests.slice(0, 2), ['PUT archive', 'PUT manifest']);
  assert.deepEqual(requests.slice(2).sort(), ['DELETE archive', 'PROPFIND archive', 'PROPFIND manifest']);
  assert.equal(deadlines.mock.calls.filter(call => call.arguments[0] === 15000).length, 1);
  assert.deepEqual(await readdir(root), []);
  failManifest = false;
  const backup = await createBackup({ destination: 'webdav' });
  assert.deepEqual(requests.slice(5), ['PUT archive', 'PUT manifest']);
  assert.deepEqual((await readdir(root)).sort(), [backup.filename, backup.filename + '.json']);
});

test('WebDAV HTTP compatibility requires an explicit boolean plus the deployment opt-in', async t => {
  const old = process.env.WEBDAV_ALLOW_INSECURE_HTTP;
  t.after(() => {
    if (old == null) delete process.env.WEBDAV_ALLOW_INSECURE_HTTP;
    else process.env.WEBDAV_ALLOW_INSECURE_HTTP = old;
  });
  const url = 'http://93.184.216.34/dav';
  process.env.WEBDAV_ALLOW_INSECURE_HTTP = '0';
  await assert.rejects(resolvePublicUrl(url, { allowHttp: true }), /HTTPS/);
  process.env.WEBDAV_ALLOW_INSECURE_HTTP = '1';
  for (const allowHttp of [false, 'false', '1', 1, {}, null]) {
    await assert.rejects(resolvePublicUrl(url, { allowHttp }), /HTTPS/);
  }
  assert.equal((await resolvePublicUrl(url, { allowHttp: true })).url.protocol, 'http:');
  t.mock.method(pool, 'query', async () => ({ rows: [
    { key: 'webdav_url', value: url }, { key: 'webdav_allow_http', value: 'false' }
  ] }));
  const request = t.mock.method(http, 'request', () => { throw new Error('unexpected request'); });
  await listRemoteBackups();
  assert.equal(request.mock.callCount(), 0);
});

test('WebDAV keeps the DNS name for certificate verification when connecting by address', async t => {
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const options = [];
  t.mock.method(https, 'request', opts => {
    options.push(opts);
    throw new Error('stop before network');
  });
  for (const host of ['fixture.test.', '[2606:4700:4700::1111]']) {
    await assert.rejects(testWebdavConnection({ url: `https://${host}/dav`, username: '', password: '' }), /stop before network/);
  }
  assert.equal(options[0].hostname, '93.184.216.34');
  assert.equal(options[0].servername, 'fixture.test');
  assert.equal(options[1].servername, undefined);
  for (const item of options) {
    assert.equal(item.rejectUnauthorized, true);
    assert.equal(item.minVersion, 'TLSv1.2');
  }
});
