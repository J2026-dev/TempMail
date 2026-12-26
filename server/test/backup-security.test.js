import test from 'node:test';
import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createBackup, safeBackupName, unsafeSqlReason, resolvePublicUrl, validateBackupManifest,
  isManagedExtensionStatement, sanitizeRestoreSqlFile, sanitizeCustomDumpRestoreList,
  PG_DUMP_ARGS, PG_DUMP_STDIO, PG_RESTORE_ARGS, PG_VALIDATE_ARGS,
  canonicalJson, validateBackupEnvelopeHeader, backupEnvelopeSignature,
  readBackupEnvelopeHeader, writeBackupEnvelope, extractBackupEnvelopePayload, parseRemoteBackupXml,
  listLocalBackups, deleteBackups, retireLocalBackups, localBackupsPastRetention, webdavResponseIsFile
} from '../src/backup/service.js';
import { backupManifestSignature } from '../src/security.js';
import { pool } from '../src/db.js';
import { config } from '../src/config.js';

test('remote backup listing parses WebDAV metadata and filenames', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response>
    <d:href>/dav/tempmail-20261204T142025Z.tmbackup</d:href>
    <d:propstat><d:prop><d:getcontentlength>87010</d:getcontentlength><d:getlastmodified>Thu, 04 Dec 2026 14:20:25 GMT</d:getlastmodified></d:prop></d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/tempmail-20261203T091843Z.tmbackup</d:href>
    <d:propstat><d:prop><d:getcontentlength>16088</d:getcontentlength></d:prop></d:propstat>
  </d:response>
</d:multistatus>`;
  assert.deepEqual(parseRemoteBackupXml(xml), [
    {
      filename: 'tempmail-20261204T142025Z.tmbackup', size: 87010,
      modifiedAt: '2026-12-04T14:20:25.000Z', encrypted: null, checksum: null
    },
    {
      filename: 'tempmail-20261203T091843Z.tmbackup', size: 16088,
      modifiedAt: '2026-12-03T09:18:43.000Z', encrypted: null, checksum: null
    }
  ]);
});

test('pg_dump arguments stay compatible with PostgreSQL 15', () => {
  assert.deepEqual(PG_DUMP_ARGS, [
    '--no-owner', '--no-privileges', '--format=custom', '--compress=9'
  ]);
  assert.deepEqual(PG_DUMP_STDIO, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(PG_VALIDATE_ARGS, ['--no-owner', '--no-privileges', '-f', '-']);
  assert.deepEqual(PG_RESTORE_ARGS, [
    '--no-owner', '--no-privileges', '--clean', '--if-exists', '--single-transaction', '--exit-on-error'
  ]);
});

test('custom dump restore list skips managed extension ownership changes', () => {
  const source = [
    ';',
    '; Selected TOC Entries:',
    ';',
    '3352; 3079 16384 EXTENSION - pgcrypto postgres',
    '3585; 0 0 COMMENT - EXTENSION pgcrypto postgres',
    '216; 1259 16385 TABLE public users tempmail',
    '3001; 1259 16386 SEQUENCE public users_id_seq tempmail',
    ''
  ].join('\n');
  const result = sanitizeCustomDumpRestoreList(source);
  assert.equal(result.removed, 2);
  assert.match(result.list, /^;3352; 3079 16384 EXTENSION - pgcrypto postgres$/m);
  assert.match(result.list, /^;3585; 0 0 COMMENT - EXTENSION pgcrypto postgres$/m);
  assert.match(result.list, /^216; 1259 16385 TABLE public users tempmail$/m);
  assert.match(result.list, /^3001; 1259 16386 SEQUENCE public users_id_seq tempmail$/m);
});

test('custom dump restore list rejects unknown extension entries', () => {
  assert.throws(() => sanitizeCustomDumpRestoreList(
    '4000; 3079 20000 EXTENSION - hstore postgres\n'
  ), /未获允许的 PostgreSQL 扩展清单/);
  assert.throws(() => sanitizeCustomDumpRestoreList(
    '4001; 0 0 COMMENT - EXTENSION hstore postgres\n'
  ), /未获允许的 PostgreSQL 扩展注释/);
});

test('backup filenames are restricted to generated names', () => {
  assert.equal(
    safeBackupName('tempmail-20261202T120000Z.tmbackup'),
    'tempmail-20261202T120000Z.tmbackup'
  );
  assert.throws(() => safeBackupName('/tmp/tempmail-20261202T120000Z.tmbackup'));
  assert.throws(() => safeBackupName('../tempmail-20261202T120000Z.tmbackup'));
  assert.throws(() => safeBackupName('..\\tempmail-20261202T120000Z.tmbackup'));
  assert.throws(() => safeBackupName('dump.sql'));
  const currentName = 'tempmail-20261202T120000Z-deadbeef12345678.tmbackup';
  assert.equal(safeBackupName(currentName), currentName);
  assert.equal(parseRemoteBackupXml(`<response><href>/dav/${currentName}</href></response>`)[0].modifiedAt, '2026-12-02T12:00:00.000Z');
});

test('local retention accepts exactly 1, 3 or 7 days and leaves files untouched when disabled', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  const items = [0, 1, 3, 7].map((age) => ({ filename: `age-${age}`, modifiedAt: new Date(now - age * 86400000).toISOString() }));
  assert.deepEqual(localBackupsPastRetention(items, 0, now), []);
  assert.deepEqual(localBackupsPastRetention(items, 2, now), []);
  assert.deepEqual(localBackupsPastRetention(items, 1, now), ['age-1', 'age-3', 'age-7']);
  assert.deepEqual(localBackupsPastRetention(items, 3, now), ['age-3', 'age-7']);
  assert.deepEqual(localBackupsPastRetention(items, 7, now), ['age-7']);
});

test('WebDAV cleanup distinguishes ordinary files from collections and unverified resources', () => {
  const fixture = (resourceType, status = 200) => `<d:multistatus xmlns:d="DAV:"><d:response>
    <d:href>/dav/tempmail-20261205T120000Z.tmbackup</d:href><d:propstat><d:prop>${resourceType}</d:prop>
    <d:status>HTTP/1.1 ${status}</d:status></d:propstat></d:response></d:multistatus>`;
  assert.equal(webdavResponseIsFile(fixture('<d:resourcetype/>')), true);
  assert.equal(webdavResponseIsFile(fixture('<d:resourcetype></d:resourcetype>')), true);
  const folder = fixture('<d:resourcetype><d:collection/></d:resourcetype>');
  assert.equal(webdavResponseIsFile(folder), false);
  assert.deepEqual(parseRemoteBackupXml(folder), []);
  assert.equal(webdavResponseIsFile(fixture('<d:resourcetype/>', 404)), false);
  assert.equal(webdavResponseIsFile(fixture('')), false);
});

test('local retention runs without scheduled backups, deleting only expired backup pairs', async (t) => {
  const directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'tempmail-retention-test-'));
  t.mock.property(config, 'backupDir', directory);
  t.after(async () => {
    for (const filename of await fsPromises.readdir(directory)) await fsPromises.unlink(path.join(directory, filename));
    await fsPromises.rmdir(directory);
  });
  t.mock.method(pool, 'query', async (sql, args) => {
    assert.deepEqual(args, ['backup_local_retention_days']);
    return { rows: [{ value: 3 }] };
  });
  const old = 'tempmail-20261202T120000Z.tmbackup';
  const recent = 'tempmail-20261202T120000Z-1234567890abcdef.tmbackup';
  const unrelated = ['.restore-staging', 'update-rollback.dump'];
  for (const filename of [old, `${old}.json`, recent, `${recent}.json`, ...unrelated]) {
    await fsPromises.writeFile(path.join(directory, filename), '{}');
  }
  const past = new Date(Date.now() - 4 * 86400000);
  await fsPromises.utimes(path.join(directory, old), past, past);
  assert.equal((await listLocalBackups()).length, 2);
  await assert.rejects(deleteBackups('local', [recent, '../escape.tmbackup']), /备份文件名无效/);
  assert.equal((await listLocalBackups()).length, 2);
  await retireLocalBackups();
  assert.deepEqual((await fsPromises.readdir(directory)).sort(), [recent, `${recent}.json`, ...unrelated].sort());
  assert.deepEqual(await deleteBackups('local', [recent, recent]), { deleted: [recent], failed: [] });
  assert.deepEqual((await fsPromises.readdir(directory)).sort(), unrelated.sort());
});

test('SQL restore scanner rejects dangerous commands', () => {
  assert.match(unsafeSqlReason('COPY users FROM PROGRAM \'curl evil\';'), /COPY PROGRAM/);
  assert.match(unsafeSqlReason('ALTER SYSTEM SET shared_preload_libraries=\'x\';'), /ALTER SYSTEM/);
  assert.match(unsafeSqlReason('CREATE FUNCTION x() RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;'), /可执行数据库对象/);
  assert.match(unsafeSqlReason('CREATE\nFUNCTION x() RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;'), /可执行数据库对象/);
  assert.match(unsafeSqlReason('ALTER/**/SYSTEM SET shared_preload_libraries=\'x\';'), /ALTER SYSTEM/);
  assert.match(unsafeSqlReason('GRANT\nSELECT ON users TO attacker;'), /权限变更/);
  assert.match(unsafeSqlReason('\\! rm -rf /'), /psql 元命令/);
});

test('SQL restore scanner permits pg_dump COPY data', () => {
  const sql = [
    '-- PostgreSQL database dump',
    'COPY public.users (id, email) FROM stdin;',
    '1\\tadmin@example.com',
    '\\.',
    ''
  ].join('\n');
  assert.equal(unsafeSqlReason(sql), null);
});

test('SQL restore scanner permits split safe DDL but rejects unterminated COPY', () => {
  const sql = [
    '-- PostgreSQL database dump',
    'CREATE',
    'TABLE public.users (id bigint, email text);',
    'COPY public.users (id, email) FROM',
    'stdin;',
    '1\\tadmin@example.com',
    '\\.',
    ''
  ].join('\n');
  assert.equal(unsafeSqlReason(sql), null);
  assert.match(
    unsafeSqlReason('COPY public.users (id, email) FROM stdin;\n1\\tadmin@example.com\n'),
    /COPY 数据块未正确结束/
  );
});

test('custom dump scanner permits only managed application functions and triggers', () => {
  const sql = [
    '-- PostgreSQL database dump',
    'CREATE FUNCTION public.tempmail_claim_alias_address() RETURNS trigger',
    '    LANGUAGE plpgsql',
    '    AS $$',
    'DECLARE',
    '  claimed_mailbox UUID;',
    'BEGIN',
    "  DELETE FROM address_claims WHERE alias_id = OLD.id;",
    "  INSERT INTO address_claims(address) VALUES (NEW.address) ON CONFLICT (address) DO NOTHING;",
    '  RETURN NEW;',
    'END $$;',
    'CREATE FUNCTION public.tempmail_claim_mailbox_address() RETURNS trigger',
    '    LANGUAGE plpgsql',
    '    AS $$',
    'DECLARE',
    '  claimed_mailbox UUID;',
    'BEGIN',
    "  DELETE FROM address_claims WHERE mailbox_id = OLD.id;",
    "  INSERT INTO address_claims(address) VALUES (NEW.address) ON CONFLICT (address) DO NOTHING;",
    '  RETURN NEW;',
    'END $$;',
    'CREATE TRIGGER tempmail_alias_address_claim AFTER INSERT OR UPDATE OF address, mailbox_id',
    'ON public.aliases FOR EACH ROW EXECUTE FUNCTION public.tempmail_claim_alias_address();',
    'CREATE TRIGGER tempmail_mailbox_address_claim AFTER INSERT OR UPDATE OF address, deleted_at',
    'ON public.mailboxes FOR EACH ROW EXECUTE FUNCTION public.tempmail_claim_mailbox_address();',
    ''
  ].join('\n');
  assert.match(unsafeSqlReason(sql), /事务控制|可执行数据库对象/);
  assert.equal(unsafeSqlReason(sql, { customDump: true }), null);
  assert.match(unsafeSqlReason([
    'CREATE FUNCTION public.tempmail_claim_alias_address() RETURNS trigger LANGUAGE plpgsql AS $$',
    'BEGIN',
    "  EXECUTE 'SELECT 1';",
    '  RETURN NEW;',
    'END $$;'
  ].join('\n'), { customDump: true }), /事务控制|可执行数据库对象/);
  assert.match(unsafeSqlReason([
    'CREATE FUNCTION public.attacker_function() RETURNS trigger LANGUAGE plpgsql AS $$',
    'BEGIN',
    '  RETURN NEW;',
    'END $$;'
  ].join('\n'), { customDump: true }), /事务控制|可执行数据库对象/);
  assert.match(unsafeSqlReason(
    'CREATE TRIGGER tempmail_alias_address_claim AFTER INSERT OR UPDATE OF address, deleted_at ON public.aliases FOR EACH ROW EXECUTE FUNCTION public.tempmail_claim_alias_address();',
    { customDump: true }
  ), /事务控制|可执行数据库对象/);
});

test('SQL restore scanner permits legacy pgcrypto extension statements', () => {
  const sql = [
    'DROP EXTENSION IF EXISTS pgcrypto;',
    'CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;',
    "COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';",
    'CREATE TABLE public.users (id uuid DEFAULT gen_random_uuid());',
    ''
  ].join('\n');
  assert.equal(unsafeSqlReason(sql), null);
});

test('managed extension filter only removes exact pgcrypto statements', () => {
  assert.equal(isManagedExtensionStatement('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public'), true);
  assert.equal(isManagedExtensionStatement('DROP EXTENSION IF EXISTS pgcrypto'), true);
  assert.equal(isManagedExtensionStatement("COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions'"), true);
  assert.equal(isManagedExtensionStatement('CREATE EXTENSION IF NOT EXISTS pgcrypto; DROP TABLE users'), false);
  assert.equal(isManagedExtensionStatement('CREATE EXTENSION IF NOT EXISTS pgcrypto; SELECT 1'), false);
  assert.equal(isManagedExtensionStatement('CREATE EXTENSION IF NOT EXISTS hstore'), false);
});

test('restore sanitizer removes legacy pgcrypto statements and preserves COPY data', async () => {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'tempmail-restore-'));
  const source = path.join(dir, 'source.sql');
  const target = path.join(dir, 'sanitized.sql');
  try {
    await fsPromises.writeFile(source, [
      '-- PostgreSQL database dump',
      'DROP EXTENSION IF EXISTS pgcrypto;',
      'CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;',
      "COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';",
      'CREATE TABLE public.users (id uuid DEFAULT gen_random_uuid());',
      'COPY public.users (id) FROM stdin;',
      '00000000-0000-0000-0000-000000000001',
      '\\.',
      ''
    ].join('\n'));
    assert.equal(await sanitizeRestoreSqlFile(source, target), 3);
    const sql = await fsPromises.readFile(target, 'utf8');
    assert.doesNotMatch(sql, /pgcrypto/i);
    assert.match(sql, /CREATE TABLE public\.users/);
    assert.match(sql, /00000000-0000-0000-0000-000000000001/);
    assert.match(sql, /^\\\.$/m);
  } finally {
    await fsPromises.rm(dir, { recursive: true, force: true });
  }
});

test('WebDAV URL validation rejects local and insecure targets', async () => {
  await assert.rejects(() => resolvePublicUrl('http://example.com/dav'), /HTTPS/);
  await assert.rejects(() => resolvePublicUrl('https://127.0.0.1/dav'), /内网/);
  await assert.rejects(() => resolvePublicUrl('https://[::ffff:127.0.0.1]/dav'), /内网/);
  await assert.rejects(() => resolvePublicUrl('https://[64:ff9b::7f00:1]/dav'), /内网/);
  await assert.rejects(() => resolvePublicUrl('https://localhost/dav'), /内网/);
});

function signedManifest(fields) {
  return { ...fields, signature: backupManifestSignature(canonicalJson(fields)) };
}

test('backup manifest validation accepts signed v1 and v2 manifests', () => {
  const filename = 'tempmail-20261202T120000Z.tmbackup';
  const sha256 = 'a'.repeat(64);
  const v1 = signedManifest({ format: 'tempmail-backup-v1', filename, size: 42, sha256 });
  const v2 = signedManifest({ format: 'tempmail-backup-v2', filename, size: 42, sha256, encrypted: false });
  assert.equal(validateBackupManifest(v1, { filename, size: 42, sha256 }), true);
  assert.equal(validateBackupManifest(v2, { filename, size: 42, sha256 }), true);
});

test('backup manifest validation rejects unsigned legacy manifests', () => {
  const filename = 'tempmail-20261202T120000Z.tmbackup';
  const sha256 = 'a'.repeat(64);
  assert.throws(() => validateBackupManifest(
    { format: 'tempmail-backup-v1', filename, size: 42, sha256 },
    { filename, size: 42, sha256 }
  ), /签名校验失败/);
});

test('backup manifest validation rejects format and filename mismatches', () => {
  const filename = 'tempmail-20261202T120000Z.tmbackup';
  const sha256 = 'b'.repeat(64);
  assert.throws(() => validateBackupManifest(
    signedManifest({ format: 'other-format', filename, size: 42, sha256 }),
    { filename, size: 42, sha256 }
  ), /版本/);
  assert.throws(() => validateBackupManifest(
    signedManifest({ format: 'tempmail-backup-v1', filename, size: 42, sha256 }),
    { filename: 'tempmail-20261202T130000Z.tmbackup', size: 42, sha256 }
  ), /文件名/);
});

test('backup manifest validation rejects size and checksum mismatches', () => {
  const filename = 'tempmail-20261202T120000Z.tmbackup';
  const invalidSignatureManifest = signedManifest({
    format: 'tempmail-backup-v1', filename, size: 41, sha256: 'c'.repeat(64)
  });
  assert.throws(() => validateBackupManifest(
    invalidSignatureManifest,
    { filename, size: 42, sha256: 'c'.repeat(64) }
  ), /大小/);
  const checksumManifest = signedManifest({
    format: 'tempmail-backup-v1', filename, size: 42, sha256: 'c'.repeat(64)
  });
  assert.throws(() => validateBackupManifest(
    checksumManifest,
    { filename, size: 42, sha256: 'd'.repeat(64) }
  ), /校验失败/);
  assert.throws(() => validateBackupManifest(
    signedManifest({ format: 'tempmail-backup-v1', filename, size: 42, sha256: 'bad' }),
    { filename, size: 42, sha256: 'bad' }
  ), /格式无效/);
});

test('backup manifests require a valid HMAC signature', () => {
  const filename = 'tempmail-20261202T120000Z.tmbackup';
  const sha256 = 'e'.repeat(64);
  const fields = { format: 'tempmail-backup-v2', filename, size: 42, sha256, encrypted: false };
  const manifest = signedManifest(fields);
  assert.equal(validateBackupManifest(manifest, { filename, size: 42, sha256 }), true);
  assert.throws(() => validateBackupManifest(
    { ...manifest, encrypted: true },
    { filename, size: 42, sha256 }
  ), /签名校验失败/);
  assert.throws(() => validateBackupManifest(
    { ...manifest, signature: 'f'.repeat(64) },
    { filename, size: 42, sha256 }
  ), /签名校验失败/);
  assert.throws(() => validateBackupManifest(
    { ...manifest, signature: undefined },
    { filename, size: 42, sha256 }
  ), /签名校验失败/);
});
test('backup envelope header rejects tampering and missing signatures', () => {
  const filename = 'tempmail-20261202T120000Z.tmbackup';
  const fields = {
    format: 'tempmail-backup-payload-v2', filename, createdAt: '2026-12-02T12:00:00.000Z',
    encrypted: false, payloadSize: 4, payloadSha256: 'a'.repeat(64), appVersion: '1.0.0'
  };
  const header = { ...fields, signature: backupEnvelopeSignature(fields) };
  assert.equal(validateBackupEnvelopeHeader(header), true);
  assert.throws(() => validateBackupEnvelopeHeader({ ...header, payloadSize: 5 }), /签名校验失败/);
  assert.throws(() => validateBackupEnvelopeHeader({ ...header, signature: undefined }), /签名校验失败/);
});

test('V2 envelope header reader checks payload length', async () => {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'tempmail-envelope-'));
  const source = path.join(dir, 'tempmail-20261202T120000Z.tmbackup');
  try {
    const filename = path.basename(source);
    const payload = Buffer.from('dump');
    const fields = {
      format: 'tempmail-backup-payload-v2', filename, createdAt: '2026-12-02T12:00:00.000Z',
      encrypted: false, payloadSize: payload.length,
      payloadSha256: crypto.createHash('sha256').update(payload).digest('hex'), appVersion: '1.0.0'
    };
    const header = { ...fields, signature: backupEnvelopeSignature(fields) };
    const headerBuffer = Buffer.from(JSON.stringify(header));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(headerBuffer.length, 0);
    await fsPromises.writeFile(source, Buffer.concat([Buffer.from('TMBACKUP-V2\n'), length, headerBuffer, payload]));
    const parsed = await readBackupEnvelopeHeader(source, { filename });
    assert.equal(parsed.header.payloadSize, payload.length);
    assert.equal(parsed.payloadOffset + parsed.payloadStoredBytes, (await fsPromises.stat(source)).size);
  } finally {
    await fsPromises.rm(dir, { recursive: true, force: true });
  }
});

test('AES-256-GCM envelopes reject wrong passwords and payload tampering', async () => {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'tempmail-envelope-encrypted-'));
  const source = path.join(dir, 'payload.dump');
  const output = path.join(dir, 'payload.copy');
  try {
    const payload = Buffer.from('custom-format-postgresql-dump');
    await fsPromises.writeFile(source, payload);
    const filename = 'tempmail-20261202T120000Z.tmbackup';
    const envelopePath = path.join(dir, filename);
    await writeBackupEnvelope(source, envelopePath, { filename, encryptionPassword: 'correct horse battery staple' });
    const parsed = await readBackupEnvelopeHeader(envelopePath, { filename });
    assert.equal(parsed.header.encrypted, true);
    await extractBackupEnvelopePayload(envelopePath, output, parsed, 'correct horse battery staple');
    assert.deepEqual(await fsPromises.readFile(output), payload);

    const wrongOutput = path.join(dir, 'wrong.copy');
    await assert.rejects(
      () => extractBackupEnvelopePayload(envelopePath, wrongOutput, parsed, 'wrong password'),
      /(?:unable to authenticate|认证|decrypt)/i
    );

    const tamperedPath = path.join(dir, 'tampered.tmbackup');
    const tampered = Buffer.from(await fsPromises.readFile(envelopePath));
    tampered[parsed.payloadOffset] ^= 0xff;
    await fsPromises.writeFile(tamperedPath, tampered);
    const tamperedOutput = path.join(dir, 'tampered.copy');
    await assert.rejects(
      () => extractBackupEnvelopePayload(tamperedPath, tamperedOutput, parsed, 'correct horse battery staple'),
      /(?:unable to authenticate|认证|decrypt)/i
    );
  } finally {
    await fsPromises.rm(dir, { recursive: true, force: true });
  }
});

test('a safety snapshot cannot start an unencrypted dump', async t => {
  const query = t.mock.method(pool, 'query', async () => { throw new Error('unexpected database access'); });
  await assert.rejects(createBackup({ safetySnapshot: true }), { code: 'snapshot_password_required' });
  assert.equal(query.mock.callCount(), 0);
});
