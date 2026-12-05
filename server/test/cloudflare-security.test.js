import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  hardenSqliteDatabase,
  unsafeSqliteSqlReason
} from '../src/migration/cloudflare.js';

test('Cloudflare SQL preflight rejects dangerous SQLite features', () => {
  for (const sql of [
    'ATTACH DATABASE \'/tmp/x\' AS x;',
    'PRAGMA writable_schema=ON;',
    'CREATE VIRTUAL TABLE x USING fts5(body);',
    'SELECT load_extension(\'/tmp/evil.so\');',
    'CREATE TRIGGER x AFTER INSERT ON users BEGIN SELECT 1; END;',
    'VACUUM INTO \'/tmp/copy.db\';'
  ]) {
    assert.ok(unsafeSqliteSqlReason(sql), sql);
  }
});

test('Cloudflare SQL preflight permits benign dump pragmas', () => {
  const sql = [
    'PRAGMA foreign_keys=OFF;',
    'BEGIN TRANSACTION;',
    'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);',
    'INSERT INTO users VALUES (1, \'a@example.com\');',
    'COMMIT;',
    'PRAGMA foreign_keys=ON;'
  ].join('\n');
  assert.equal(unsafeSqliteSqlReason(sql), null);
});

test('SQLite authorizer blocks extension, attach and unsafe pragma', () => {
  const db = hardenSqliteDatabase(new DatabaseSync(':memory:', { allowExtension: false }));
  try {
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)');
    assert.throws(() => db.exec('ATTACH DATABASE \'/tmp/evil.db\' AS evil'));
    assert.throws(() => db.exec('PRAGMA writable_schema=ON'));
    assert.throws(() => db.exec('SELECT load_extension(\'/tmp/evil.so\')'));
    assert.doesNotThrow(() => db.exec('PRAGMA foreign_keys=OFF'));
  } finally {
    db.close();
  }
});
