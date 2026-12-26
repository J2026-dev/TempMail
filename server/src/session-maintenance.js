import { withLiveAccess } from './restore-guard.js';
import { query } from './db.js';

const BATCH_SIZE = 1000;
const INTERVAL_MS = 15 * 60_000;
const TABLES = [
  ['sessions', 'id'],
  ['site_access_sessions', 'token_hash'],
  ['telegram_bind_codes', 'code']
];
let timer;
let startupTimer;
let activeRun;
let stopping = false;

export function runExpiredSessionCleanup() {
  if (stopping) return Promise.resolve();
  if (activeRun) return activeRun;
  activeRun = (async () => {
    const removed = {};
    for (const [table, key] of TABLES) {
      if (stopping) break;
      // One short statement per table uses its expiry index. Locked rows can
      // wait for the next pass instead of delaying login or token consumption.
      const result = await query(`WITH expired AS (
        SELECT ${key} FROM ${table} WHERE expires_at <= now()
        ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED
      ) DELETE FROM ${table} target USING expired
        WHERE target.${key}=expired.${key} AND target.expires_at <= now()`, [BATCH_SIZE]);
      removed[table] = result.rowCount || 0;
    }
    return removed;
  })().finally(() => { activeRun = null; });
  return activeRun;
}

export function startSessionMaintenance({ access = withLiveAccess } = {}) {
  if (timer) return;
  stopping = false;
  const tick = () => {
    access(runExpiredSessionCleanup).catch(error => console.error('[sessions] 过期凭据清理失败', error.message));
  };
  startupTimer = setTimeout(() => { startupTimer = null; tick(); }, 5000);
  timer = setInterval(tick, INTERVAL_MS);
  startupTimer.unref?.();
  timer.unref?.();
}

export async function stopSessionMaintenance() {
  stopping = true;
  if (startupTimer) clearTimeout(startupTimer);
  if (timer) clearInterval(timer);
  startupTimer = null;
  timer = null;
  await activeRun;
}
