import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
const scope = new AsyncLocalStorage();
export function currentRestoreLease() { return scope.getStore(); }
export function currentRestoreGeneration() { return scope.getStore()?.generation; }
export function assertLiveLease() { scope.getStore()?.assertActive(); }

import { config } from './config.js';

// Deliberately outside the public schema and excluded from application backups.
// Separate pool: holding a gate cannot starve the application's query pool.
export const gates = new pg.Pool({ connectionString: config.databaseUrl, max: 16, allowExitOnIdle: true, connectionTimeoutMillis: 5000, idleTimeoutMillis: 1000 });
gates.on('error', () => console.error('[restore] maintenance connection lost'));
const LOCK = '1731843695, 741291037';
const table = 'tempmail_runtime.restore_guard';
const unavailable = () => Object.assign(new Error('数据库维护中，请稍后重试；恢复失败请通过本地 CLI 处理'), { status: 503, code: 'restore_maintenance' });

export async function initializeRestoreGuard(client = gates) {
  await client.query('CREATE SCHEMA IF NOT EXISTS tempmail_runtime');
  await client.query(`CREATE TABLE IF NOT EXISTS ${table} (id integer PRIMARY KEY CHECK (id=1), pending boolean NOT NULL, generation bigint NOT NULL DEFAULT 0)`);
  await client.query(`INSERT INTO ${table}(id,pending) VALUES(1,false) ON CONFLICT(id) DO NOTHING`);
}

export async function acquireRestoreGate({ exclusive = false, pool = gates, recovery = false, expectedGeneration } = {}) {
  if (recovery && !exclusive) throw unavailable();
  const client = await pool.connect();
  const suffix = exclusive ? '' : '_shared';
  let released = false, lost = false, executionHeld = false;
  const onError = () => { lost = true; };
  client.on?.('error', onError);
  try {
    const { rows } = await client.query(`SELECT pg_try_advisory_lock${suffix}(${LOCK}) AS locked`);
    if (!rows[0]?.locked) throw unavailable();
    if (exclusive) {
      await initializeRestoreGuard(client);
      // A previous psql restore may outlive its Node process. Never proceed
      // while its actual transaction still holds the execution lock.
      const execution = await client.query('SELECT pg_try_advisory_lock(1731843695, 741291038) AS locked');
      if (!execution.rows[0]?.locked) throw unavailable();
      executionHeld = true; // hold through the safety snapshot and generation advance
    }
    const state = await client.query(`SELECT pending,generation FROM ${table} WHERE id=1`);
    if (!state.rows.length || (state.rows[0].pending && !recovery) || (expectedGeneration !== undefined && String(state.rows[0].generation) !== expectedGeneration)) throw unavailable();
    let generation = String(state.rows[0].generation);
    let phase = 'acquired';
    return {
      get generation() { return generation; },
      exclusive,
      assertActive() { if (released || lost) throw unavailable(); },
      async markPending() {
        this.assertActive();
        if (!exclusive || phase !== 'acquired' || !executionHeld) throw unavailable();
        // Consume the transition before awaiting SQL. An ambiguous failure must
        // require a fresh recovery lease, not a retry on this connection.
        phase = 'starting';
        const result = await client.query(`UPDATE ${table} SET pending=true,generation=generation+1 WHERE id=1 AND generation=$1 RETURNING generation`, [generation]);
        if (!result.rows.length) throw unavailable();
        generation = String(result.rows[0].generation);
        const unlock = await client.query('SELECT pg_advisory_unlock(1731843695, 741291038) AS unlocked');
        if (!unlock.rows[0]?.unlocked) throw unavailable();
        executionHeld = false;
        this.assertActive();
        phase = 'pending';
        return generation;
      },
      async markComplete() {
        this.assertActive();
        if (!exclusive || phase !== 'pending') throw unavailable();
        phase = 'finishing';
        const result = await client.query(`UPDATE ${table} SET pending=false WHERE id=1 AND pending AND generation=$1`, [generation]);
        if (result.rowCount !== 1) throw unavailable();
        phase = 'complete';
      },
      async release() {
        if (released) return;
        released = true;
        // Reuse only a healthy connection whose advisory lock was released.
        let clean = false;
        if (!lost) {
          try {
            if (executionHeld) { await client.query('SELECT pg_advisory_unlock(1731843695, 741291038)'); executionHeld = false; }
            const result = await client.query(`SELECT pg_advisory_unlock${suffix}(${LOCK}) AS unlocked`); clean = result.rows[0]?.unlocked === true;
          } catch {}
        }
        client.release(!clean);
        client.off?.('error', onError);
      }
    };
  } catch (error) { client.release(true); throw error; }
}

export async function withLiveAccess(fn, { expectedGeneration } = {}) {
  const gate = await acquireRestoreGate({ expectedGeneration });
  try { return await scope.run(gate, fn); } finally { await gate.release(); }
}

export async function withRestoreExclusive(fn, { recovery = false, expectedGeneration } = {}) {
  const gate = await acquireRestoreGate({ exclusive: true, recovery, expectedGeneration });
  try { return await scope.run(gate, () => fn(gate)); } finally { await gate.release(); }
}

// Keep the lease until both response completion and asynchronous handlers finish.
export function maintenanceMiddleware(req, res, next) {
  acquireRestoreGate().then(gate => {
    let ended = false, count = 0, released = false;
    const release = () => { if (!released) { released = true; return gate.release(); } };
    const finish = () => { ended = true; if (!count) void release(); };
    req.restoreGate = {
      enter() { if (ended || released) throw unavailable(); gate.assertActive(); count++; },
      leave() { count--; if (ended && !count) void release(); },
      // Called only by authenticated restore handlers immediately before requesting
      // the exclusive lock. The exclusive attempt never waits on this lease.
      async upgrade() { if (ended || released) throw unavailable(); await release(); return gate.generation; }
    };
    res.once('finish', finish); res.once('close', finish);
    if (res.destroyed) { finish(); return; }
    scope.run(gate, next);
  }).catch(next);
}

// Fence actual SQL connections too: a lost admission connection cannot permit
// a previously authorized operation to cross a restore commit boundary.
export async function fenceBusinessTransaction(client, lease = currentRestoreLease()) {
  if (!lease || lease.exclusive) return;
  lease.assertActive();
  const lock = await client.query(`SELECT pg_try_advisory_xact_lock_shared(${LOCK}) AS locked`);
  if (!lock.rows[0]?.locked) throw unavailable();
  const state = await client.query(`SELECT pending,generation FROM ${table} WHERE id=1`);
  if (state.rows[0]?.pending !== false || String(state.rows[0].generation) !== lease.generation) throw unavailable();
}
