import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { hardenSqliteDatabase } from '../migration/cloudflare.js';

const [input, output] = process.argv.slice(2);
const db = new DatabaseSync(output, { allowExtension: false });
try {
  db.exec('PRAGMA hard_heap_limit=268435456; PRAGMA max_page_count=131072; PRAGMA temp_store=MEMORY');
  hardenSqliteDatabase(db);
  db.exec(readFileSync(input, 'utf8'));
  if (db.isTransaction) throw new Error('Incomplete SQL transaction');
} finally {
  db.close();
}
