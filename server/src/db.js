import { assertLiveLease, currentRestoreLease, fenceBusinessTransaction } from './restore-guard.js';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;
export const pool = new Pool({ connectionString: config.databaseUrl, max: 20, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
pool.on('error', (error) => console.error('[db] idle client error', error.message));

export const query = (text, params = []) => {
  assertLiveLease();
  const lease = currentRestoreLease();
  return lease && !lease.exclusive ? transaction(client => client.query(text, params)) : pool.query(text, params);
};

export async function transaction(fn) {
  assertLiveLease();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fenceBusinessTransaction(client);
    const result = await fn(client);
    assertLiveLease();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate() {
  const dbDir = fileURLToPath(new URL('../../db/', import.meta.url));
  const files = (await fs.readdir(dbDir)).filter((name) => /^\d+_[^/]+\.sql$/i.test(name)).sort();
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('tempmail.schema.migrations'))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, checksum TEXT, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT');
    for (const file of files) {
      const sqlPath = `${dbDir}/${file}`;
      const sql = (await fs.readFile(sqlPath, 'utf8')).replace(/\r\n/g, '\n');
      const version = file.replace(/\.sql$/i, '');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      const { rows } = await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [version]);
      if (rows[0]?.checksum) {
        if (rows[0].checksum !== checksum) throw new Error(`数据库迁移文件已被修改: ${file}`);
        continue;
      }
      // Pre-versioned installations and backups recorded 001_init even if
      // newer ADD COLUMN/CREATE statements in it had not run yet.
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2) ON CONFLICT(version) DO UPDATE SET checksum=EXCLUDED.checksum', [version, checksum]);
    }
  });
}

export async function closeDb() { await pool.end(); }
