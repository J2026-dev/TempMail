import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('Cloudflare SQL text migration removes its temporary directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tempmail-migration-'));
  const migrationDir = path.join(root, 'migrations');
  process.env.MIGRATION_DIR = migrationDir;

  try {
    const { migrateCloudflareBackup } = await import(
      `../src/migration/cloudflare.js?cleanup-test=${Date.now()}`
    );
    const report = await migrateCloudflareBackup(Buffer.from([
      'CREATE TABLE users (id INTEGER PRIMARY KEY, user_email TEXT);',
      "INSERT INTO users VALUES (1, 'owner@example.com');",
      'CREATE TABLE address (id INTEGER PRIMARY KEY, name TEXT, password TEXT);',
      "INSERT INTO address VALUES (1, 'hello@example.com', '');"
    ].join('\n')), { fileName: 'cloudflare.sql', dryRun: true });

    assert.equal(report.sourceType, 'sql');
    assert.equal('users' in report.counts, false);
    assert.equal(report.counts.addresses, 1);
    assert.deepEqual(await fs.readdir(migrationDir), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.MIGRATION_DIR;
  }
});
