import test from 'node:test';
import assert from 'node:assert/strict';

let fixtureId = 0;
async function fixture(t) {
  const requests = [];
  const storage = new Map();
  t.mock.method(globalThis, 'fetch', (url, options) => new Promise((resolve, reject) => {
    // Deliberately ignore abort: a buffered response must also be invalidated.
    requests.push({ url, signal: options.signal, method: options.method, body: options.body, resolve, reject });
  }));
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)
  } });
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else delete globalThis.localStorage;
  });
  const store = await import(`../../web/src/lib/store.js?fixture=${++fixtureId}`);
  const finish = (request, data) => request.resolve({ ok: true, json: async () => ({ ok: true, data }) });
  async function publicResponses(items = requests.splice(0)) {
    assert.deepEqual(items.map(item => item.url), ['/api/meta', '/api/site/status']);
    finish(items[0], { appName: 'Test' });
    finish(items[1], { enabled: false, locked: false });
    await new Promise(resolve => setImmediate(resolve));
  }
  function privateResponses(items, userId) {
    assert.deepEqual(items.map(item => item.url), ['/api/auth/me', '/api/mailboxes']);
    finish(items[0], userId ? { authenticated: true, session: { userId, csrf_token: userId + '-csrf' } } : { authenticated: false });
    finish(items[1], userId ? [{ id: userId + '-box' }] : []);
  }
  return { store, requests, storage, publicResponses, privateResponses };
}

test('logout invalidates buffered bootstrap responses and clears the CSRF token', async t => {
  const { store, requests, storage, publicResponses, privateResponses } = await fixture(t);
  const pending = store.loadAppState();
  await publicResponses();
  const old = requests.splice(0);
  store.clearAppState();
  assert.ok(old.every(request => request.signal.aborted));
  privateResponses(old, 'old-user');
  await pending;
  assert.equal(store.appState.session, null);
  assert.deepEqual(store.appState.mailboxes, []);
  assert.equal(storage.has('tm_csrf'), false);
  assert.equal(store.appState.loading, false);
});

test('a superseded bootstrap cannot overwrite the newer account or finish its loading state', async t => {
  const { store, requests, storage, publicResponses, privateResponses } = await fixture(t);
  const oldPending = store.loadAppState();
  await publicResponses();
  const oldPrivate = requests.splice(0);
  const currentPending = store.loadAppState(true);
  assert.ok(oldPrivate.every(request => request.signal.aborted));
  privateResponses(oldPrivate, 'old-user');
  await oldPending;
  assert.equal(store.appState.loading, true);
  // An old finally must not clear the newer promise and start duplicate reads.
  const joined = store.loadAppState();
  assert.equal(requests.length, 2);
  await publicResponses();
  privateResponses(requests.splice(0), 'new-user');
  await Promise.all([currentPending, joined]);
  assert.equal(store.appState.session.userId, 'new-user');
  assert.equal(storage.get('tm_csrf'), 'new-user-csrf');
});

test('anonymous refresh removes an obsolete CSRF token and reuses successful initial state once', async t => {
  const { store, requests, storage, publicResponses, privateResponses } = await fixture(t);
  storage.set('tm_csrf', 'obsolete');
  const pending = store.loadAppState();
  const joined = store.loadAppState();
  assert.equal(requests.length, 2);
  await publicResponses();
  privateResponses(requests.splice(0), null);
  await Promise.all([pending, joined]);
  assert.equal(storage.has('tm_csrf'), false);
  await store.loadMailWorkspaceState();
  assert.equal(requests.length, 0);
  const reentry = store.loadMailWorkspaceState();
  await publicResponses();
  privateResponses(requests.splice(0), null);
  await reentry;
});

test('a late older account response cannot replace a completed forced refresh', async t => {
  const { store, requests, storage, publicResponses, privateResponses } = await fixture(t);
  const oldPending = store.loadAppState();
  await publicResponses();
  const oldPrivate = requests.splice(0);
  const currentPending = store.loadAppState(true);
  await publicResponses();
  privateResponses(requests.splice(0), 'new-user');
  await currentPending;
  privateResponses(oldPrivate, 'old-user');
  await oldPending;
  assert.equal(store.appState.session.userId, 'new-user');
  assert.equal(storage.get('tm_csrf'), 'new-user-csrf');
});

test('a failed bootstrap is not reused as a successful mailbox initialization', async t => {
  const { store, requests, publicResponses, privateResponses } = await fixture(t);
  const pending = store.loadAppState();
  const failure = assert.rejects(pending, /offline/);
  const initial = requests.splice(0);
  initial[0].reject(new Error('offline'));
  initial[1].resolve({ ok: true, json: async () => ({ ok: true, data: {} }) });
  await failure;
  assert.equal(store.appState.loading, false);
  const retry = store.loadMailWorkspaceState();
  await publicResponses();
  privateResponses(requests.splice(0), 'current');
  await retry;
  assert.equal(store.appState.session.userId, 'current');
});

test('refresh drops cached plugin state on missing, invalid or unavailable metadata', async t => {
  const { store, requests, privateResponses } = await fixture(t);
  const current = { 'mail-muse': { enabled: true, size: 180, side: 'right' } };
  for (const data of [{ plugins: current }, {}, { plugins: { 'mail-muse': { enabled: 'false', size: 180, side: 'right' } } }, { plugins: null }]) {
    store.appState.meta.plugins = current;
    const pending = store.loadAppState(true);
    const [meta, site] = requests.splice(0);
    meta.resolve({ ok: true, json: async () => ({ ok: true, data }) });
    site.resolve({ ok: true, json: async () => ({ ok: true, data: {} }) });
    await new Promise(resolve => setImmediate(resolve));
    privateResponses(requests.splice(0), null);
    await pending;
    assert.deepEqual(store.appState.meta.plugins, data.plugins === current ? current : {});
  }
  store.appState.meta.plugins = current;
  const pending = store.loadAppState(true);
  const [meta, site] = requests.splice(0);
  meta.reject(new Error('offline'));
  site.resolve({ ok: true, json: async () => ({ ok: true, data: {} }) });
  await assert.rejects(pending, /offline/);
  assert.deepEqual(store.appState.meta.plugins, {});
});

test('plugin refresh waits for pending saves and ignores malformed or cancelled responses', async t => {
  const { requests } = await fixture(t);
  const { loadPlugins, savePlugin } = await import('../../web/src/lib/plugins.js');
  const options = { enabled: false, size: 220, side: 'left' };
  const reply = data => requests.shift().resolve({ ok: true, json: async () => ({ ok: true, data }) });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController();
  const saving = savePlugin('mail-muse', { size: 220 });
  const refresh = loadPlugins(controller.signal);
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PATCH');
  assert.deepEqual(JSON.parse(requests[0].body), { size: 220 });
  reply(options);
  assert.deepEqual(await saving, options);
  await tick();
  assert.equal(requests[0].url, '/api/admin/plugins');
  reply({ 'mail-muse': { ...options, src: 'ignored' }, extra: options });
  assert.deepEqual(await refresh, { 'mail-muse': options });

  const bad = savePlugin('mail-muse', { enabled: true });
  const abandoned = loadPlugins(controller.signal);
  controller.abort();
  reply({ enabled: true });
  await assert.rejects(bad, /插件设置/);
  await assert.rejects(abandoned, { name: 'AbortError' });
  await assert.rejects(savePlugin('missing', { size: 180 }), /插件不存在/);
  assert.equal(requests.length, 0);
  const retry = loadPlugins(new AbortController().signal);
  await tick();
  reply({ 'mail-muse': { ...options, size: 321 } });
  await assert.rejects(retry, /插件设置/);
});
