import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const migrationRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tempmail-d1-export-'));
const migrationDir = path.join(migrationRoot, 'migrations');
process.env.MIGRATION_DIR = migrationDir;

after(async () => {
  await fs.rm(migrationRoot, { recursive: true, force: true });
  delete process.env.MIGRATION_DIR;
});

test('Cloudflare Dashboard D1 Schema + Data export is recognized and summarized', async () => {
  const { migrateCloudflareBackup } = await import(
    `../src/migration/cloudflare.js?d1-export-test=${Date.now()}`
  );
  const sql = [
    'PRAGMA defer_foreign_keys=TRUE;',
    'CREATE TABLE IF NOT EXISTS raw_mails (id INTEGER PRIMARY KEY, source TEXT, address TEXT, raw TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);',
    'CREATE INDEX IF NOT EXISTS idx_raw_mails_source_domain_created_at ON raw_mails(lower(trim(substr(source, instr(source, \'@\') + 1), \' <>\')), created_at, id);',
    'CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, user_email TEXT);',
    'INSERT INTO "users" ("id","user_email") VALUES(1,\'owner@example.com\');',
    'CREATE TABLE IF NOT EXISTS address (id INTEGER PRIMARY KEY, name TEXT, password TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);',
    'INSERT INTO "address" ("id","name","password") VALUES(1,\'hello@example.com\',\'\');'
  ].join('\n');
  const report = await migrateCloudflareBackup(Buffer.from(sql), {
    fileName: 'cloudflare-d1-export.sql',
    dryRun: true
  });

  assert.equal(report.sourceType, 'cloudflare-d1-sql');
  assert.equal('users' in report.counts, false);
  assert.equal(report.counts.addresses, 1);
  assert.equal(report.counts.domains, 1);
  assert.deepEqual(await fs.readdir(migrationDir), []);
});

test('Cloudflare D1 data-only export fails with an actionable structure error', async () => {
  const { migrateCloudflareBackup } = await import(
    `../src/migration/cloudflare.js?d1-data-only-test=${Date.now()}`
  );
  const sql = [
    'PRAGMA defer_foreign_keys=TRUE;',
    'INSERT INTO "users" ("id","user_email") VALUES(1,\'owner@example.com\');'
  ].join('\n');

  await assert.rejects(
    migrateCloudflareBackup(Buffer.from(sql), { fileName: 'data-only.sql', dryRun: true }),
    /Schema \+ Data|CREATE TABLE/
  );
  assert.deepEqual(await fs.readdir(migrationDir), []);
});
