import { query } from '../db.js';
import { ApiError } from '../http.js';
import { MIB } from './limits.js';

function positive(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000 ? value : fallback;
}

export function inboundLimits(site) {
  return site ? {
    bytes: positive('INBOUND_SITE_MB', 10240) * MIB,
    count: positive('INBOUND_SITE_MESSAGES', 500000)
  } : {
    bytes: positive('INBOUND_MAILBOX_MB', 1024) * MIB,
    count: positive('INBOUND_MAILBOX_MESSAGES', 50000)
  };
}

function checkUsage(rows, bytes, charged) {
  const warnings = [];
  for (const row of rows) {
    const site = row.scope === 'site';
    const limit = inboundLimits(site);
    const size = Number(row.size_bytes) + (charged ? 0 : bytes);
    const count = Number(row.message_count) + (charged ? 0 : 1);
    const label = site ? '全站' : '邮箱';
    if (size > limit.bytes || count > limit.count) {
      throw Object.assign(new ApiError(507, `${label}收件存储已满，请释放空间后重试`, 'inbound_storage_full'), { responseCode: 452 });
    }
    if (charged && ((size >= limit.bytes * 0.9 && size - bytes < limit.bytes * 0.9)
        || (count >= limit.count * 0.9 && count - 1 < limit.count * 0.9))) {
      warnings.push({ scope: row.scope, bytes: size, messages: count });
    }
  }
  return warnings;
}

// Avoid repeatedly writing large MIME/TOAST values just to roll them back at
// capacity. Duplicate deliveries are successful even when no space remains.
export async function canStoreInbound(client, mailboxId, messageId, bytes) {
  const { rows } = await client.query(`SELECT scope, message_count, size_bytes FROM inbound_storage
    WHERE scope IN ('site', $1)`, [mailboxId]);
  try {
    checkUsage(rows, bytes, false);
  } catch (error) {
    if (error.code === 'inbound_storage_full' && messageId && (await client.query(
      'SELECT 1 FROM messages WHERE mailbox_id=$1 AND message_id=$2', [mailboxId, messageId]
    )).rowCount) return false;
    throw error;
  }
  return true;
}

// Charge at the end of the INSERT transaction. The site row is always locked
// first and only held across the final check and COMMIT. Concurrent writers
// see the latest totals via ON CONFLICT; a rejection rolls back the whole mail.
export async function chargeInbound(client, mailboxId, bytes) {
  const { rows } = await client.query(`INSERT INTO inbound_storage AS u(scope, message_count, size_bytes)
    VALUES ('site', 1, $2), ($1, 1, $2)
    ON CONFLICT (scope) DO UPDATE SET message_count=u.message_count+1, size_bytes=u.size_bytes+EXCLUDED.size_bytes
    RETURNING scope, message_count, size_bytes`, [mailboxId, bytes]);
  return checkUsage(rows, bytes, true);
}

// The DELETE and attachment aggregate share a snapshot, before cascading
// deletes become visible. Only rows actually removed receive a refund. The
// dependency on site_refund keeps the same lock order as chargeInbound.
export async function deleteInbound(ids, { mailboxId, adminTrashOnly = false }) {
  if (!adminTrashOnly && !mailboxId) throw new Error('Missing mailbox scope');
  return query(`WITH removed AS (
    DELETE FROM messages WHERE id=ANY($1::uuid[]) AND ${adminTrashOnly ? "folder='trash'" : 'mailbox_id=$2'}
    RETURNING id, mailbox_id, GREATEST(size_bytes, octet_length(raw_bytes), octet_length(raw))::bigint AS bytes
  ), refunds AS (
    SELECT r.mailbox_id::text AS scope, count(*) AS n,
           sum(r.bytes + COALESCE((SELECT sum(size_bytes) FROM attachments WHERE message_id=r.id), 0)) AS bytes
      FROM removed r GROUP BY r.mailbox_id
  ), site_refund AS (
    UPDATE inbound_storage SET message_count=message_count-(SELECT sum(n) FROM refunds),
           size_bytes=size_bytes-(SELECT sum(bytes) FROM refunds)
     WHERE scope='site' AND EXISTS (SELECT 1 FROM refunds) RETURNING scope
  ), mailbox_refund AS (
    UPDATE inbound_storage u SET message_count=u.message_count-r.n, size_bytes=u.size_bytes-r.bytes
      FROM refunds r CROSS JOIN site_refund WHERE u.scope=r.scope
  ) SELECT id FROM removed`, adminTrashOnly ? [ids] : [ids, mailboxId]);
}
