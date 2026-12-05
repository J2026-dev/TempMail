import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;
export const pool = new Pool({ connectionString: config.databaseUrl, max: 20, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 });
pool.on('error', (error) => console.error('[db] idle client error', error.message));

export const query = (text, params = []) => pool.query(text, params);

export async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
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
  const sqlPath = fileURLToPath(new URL('../../db/001_init.sql', import.meta.url));
  let sql;
  try { sql = await fs.readFile(sqlPath, 'utf8'); }
  catch (error) { throw new Error(`数据库迁移文件不可读: ${sqlPath}: ${error.message}`); }
  await query(sql);
}

export async function closeDb() { await pool.end(); }
