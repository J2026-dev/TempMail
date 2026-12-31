import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// Load the real routes and middleware without loading dotenv or deployment config.
const configUrl = new URL('../src/config.js', import.meta.url).href;
const configHook = registerHooks({
  load(url, context, nextLoad) {
    if (url !== configUrl) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: `export const config = {
        databaseUrl: 'postgres://fixture:fixture@database.example.test/fixture',
        appName: 'Temp Mail',
        publicUrl: 'https://web.example.test',
        webDomain: 'web.example.test',
        defaultDomain: '',
        smtpHostname: 'smtp.example.test',
        publicIp: '203.0.113.10'
      };`
    };
  }
});
const [{ pool }, { default: setupRoutes }] = await Promise.all([
  import('../src/db.js'), import('../src/routes/setup.js')
]).finally(() => configHook.deregister());

const admin = { userId: 'test-admin', role: 'admin' };
const originalDomain = 'mail.example.test';
const updatedDomain = 'updated.example.test';

function request(method, url, session, body) {
  return new Promise((resolve, reject) => {
    const req = { method, url, session, body };
    const res = {
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, payload }); }
    };
    setupRoutes.handle(req, res, (error) => reject(error || new Error(`No handler for ${method} ${url}`)));
  });
}

function fixture(t, domainStatus = 'active') {
  const settings = new Map(Object.entries({
    setup_completed: true,
    app_name: 'Setup Fixture',
    default_domain: originalDomain,
    registration_enabled: true,
    anonymous_mailbox_enabled: false
  }));
  const settingReads = [];
  const settingWrites = [];
  const domainReads = [];
  t.mock.method(pool, 'connect', () => assert.fail('Unexpected database connection'));
  t.mock.method(pool, 'query', async (sql, [key, value]) => {
    if (sql.startsWith('SELECT value FROM settings')) {
      settingReads.push(key);
      return { rows: settings.has(key) ? [{ value: settings.get(key) }] : [] };
    }
    if (sql.startsWith('SELECT * FROM domains')) {
      domainReads.push(key);
      assert.ok([originalDomain, updatedDomain].includes(key));
      return { rows: [{
        id: key, name: key, status: domainStatus, dkim_selector: 'tempmail',
        dkim_public_key: 'fixture-public-key', dkim_private_key_enc: 'fixture-private-field',
        dns_verified_at: '2026-01-01T00:00:00Z'
      }] };
    }
    if (sql.startsWith('INSERT INTO settings')) {
      settingWrites.push(key);
      settings.set(key, JSON.parse(value));
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO audit_logs')) return { rows: [] };
    assert.fail(`Unexpected query: ${sql}`);
  });
  return { settings, settingReads, settingWrites, domainReads };
}

test('setup status gives visitors and ordinary accounts only the public state', async (t) => {
  const { settingReads, domainReads } = fixture(t);
  for (const [session, authenticated] of [
    [undefined, false],
    [{ mailboxId: 'test-mailbox' }, false],
    [{ role: 'admin' }, false],
    [{ userId: 'test-user', role: 'user' }, true]
  ]) {
    const { status, payload } = await request('GET', '/status', session);
    assert.equal(status, 200);
    assert.deepEqual(payload, { ok: true, data: {
      authenticated, isAdmin: false, completed: true, appName: 'Setup Fixture'
    } });
    assert.deepEqual(settingReads.splice(0).sort(), ['app_name', 'setup_completed']);
    assert.deepEqual(domainReads, []);
  }
});

test('setup status gives administrators domain details and current access settings', async (t) => {
  const { settings, domainReads } = fixture(t);
  const { status, payload } = await request('GET', '/status', admin);
  assert.equal(status, 200);
  const { domain, ...details } = payload.data;
  assert.deepEqual(details, {
    authenticated: true, isAdmin: true, completed: true, appName: 'Setup Fixture',
    webDomain: 'web.example.test', defaultDomain: originalDomain,
    smtpHostname: 'smtp.example.test', publicIp: '203.0.113.10', httpsManaged: true,
    registrationEnabled: true, anonymousEnabled: false
  });
  assert.deepEqual(domainReads, [originalDomain]);
  assert.equal(domain.name, originalDomain);
  assert.equal(domain.dnsVerifiedAt, '2026-01-01T00:00:00Z');
  assert.equal(domain.records.mx.value, '10 smtp.example.test');
  assert.equal(domain.records.dkim.value, 'v=DKIM1; k=rsa; p=fixture-public-key');
  assert.equal(Object.hasOwn(domain, 'dkim_private_key_enc'), false);

  settings.delete('registration_enabled');
  settings.delete('anonymous_mailbox_enabled');
  const defaults = (await request('GET', '/status', admin)).payload.data;
  assert.equal(defaults.registrationEnabled, false);
  assert.equal(defaults.anonymousEnabled, false);
  settings.set('anonymous_mailbox_enabled', 'false');
  settings.set('registration_enabled', 'true');
  const malformed = (await request('GET', '/status', admin)).payload.data;
  assert.equal(malformed.anonymousEnabled, false);
  assert.equal(malformed.registrationEnabled, false);
});

for (const status of ['disabled', 'pending']) {
  test(`setup cannot implicitly activate a ${status} mail domain`, async t => {
    const { settingWrites, settings } = fixture(t, status);
    await assert.rejects(request('POST', '/', admin, {
      mailDomain: originalDomain, appName: 'Another name', anonymousEnabled: true
    }), { status: 409, code: 'domain_inactive' });
    assert.deepEqual(settingWrites, []);
    assert.equal(settings.get('anonymous_mailbox_enabled'), false);
    assert.equal((await request('GET', '/status', admin)).payload.data.domain.status, status);
  });
}

test('saving setup preserves omitted switches and applies explicit boolean changes', async (t) => {
  const { settings, settingWrites } = fixture(t);
  const body = { appName: 'Setup Fixture', mailDomain: updatedDomain };
  const saved = await request('POST', '/', admin, body);
  assert.equal(saved.status, 200);
  assert.equal(saved.payload.data.defaultDomain, updatedDomain);
  assert.equal(settings.get('default_domain'), updatedDomain);
  assert.equal(settings.get('registration_enabled'), true);
  assert.equal(settings.get('anonymous_mailbox_enabled'), false);
  assert.ok(!settingWrites.includes('registration_enabled'));
  assert.ok(!settingWrites.includes('anonymous_mailbox_enabled'));

  const registration = await request('POST', '/', admin, { ...body, registrationEnabled: false });
  assert.equal(registration.status, 200);
  assert.equal(settings.get('registration_enabled'), false);
  assert.equal(settings.get('anonymous_mailbox_enabled'), false);
  assert.ok(!settingWrites.includes('anonymous_mailbox_enabled'));

  const anonymous = await request('POST', '/', admin, { ...body, anonymousEnabled: true });
  assert.equal(anonymous.status, 200);
  assert.equal(settings.get('anonymous_mailbox_enabled'), true);

  const closed = await request('POST', '/', admin, { ...body, anonymousEnabled: false });
  assert.equal(closed.status, 200);
  const current = (await request('GET', '/status', admin)).payload.data;
  assert.equal(current.registrationEnabled, false);
  assert.equal(current.anonymousEnabled, false);
});
