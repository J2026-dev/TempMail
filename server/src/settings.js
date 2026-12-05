import { query } from './db.js';

export async function getSetting(key, fallback = null) {
  const { rows } = await query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0] ? rows[0].value : fallback;
}

export async function getSettings(keys = null) {
  const { rows } = keys?.length
    ? await query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [keys])
    : await query('SELECT key, value FROM settings');
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

export async function setSetting(key, value, db = query) {
  await db('INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()', [key, JSON.stringify(value)]);
}

export async function setSettings(values, client = null) {
  const db = client?.query?.bind(client) || query;
  for (const [key, value] of Object.entries(values)) await setSetting(key, value, db);
}