import { ApiError } from '../http.js';

// Only for a NEW submission, inside the same transaction as sent_messages.
// Reserve the site counter last, so attachment writes do not serialize senders.
export async function reserveOutbound(client, mailboxId) {
  const { rows } = await client.query(
    `SELECT key, value, (SELECT sent_count FROM outbound_site_usage WHERE day=CURRENT_DATE) AS site_used
       FROM settings WHERE key IN ('outbound_enabled','outbound_daily_limit','outbound_site_daily_limit')`
  );
  const { outbound_enabled: enabled = true, outbound_daily_limit: mailboxLimit = 100,
    outbound_site_daily_limit: siteLimit = 0 } = Object.fromEntries(rows.map(row => [row.key, row.value]));
  if (enabled !== true) throw new ApiError(403, '发信功能已关闭', 'outbound_disabled');
  if (!Number.isSafeInteger(mailboxLimit) || mailboxLimit < 1 || !Number.isSafeInteger(siteLimit) || siteLimit < 0) {
    throw new ApiError(503, '发信额度配置无效', 'invalid_outbound_limits');
  }
  // A cheap precheck avoids writing messages/attachments after the site is full.
  // Concurrent reservations are decided only by the conditional UPSERT below.
  const siteFull = () => new ApiError(429, '全站今日发信额度已用完', 'outbound_site_quota');
  if (siteLimit && Number(rows[0]?.site_used) >= siteLimit) throw siteFull();
  const mailbox = await client.query(
    `INSERT INTO outbound_usage(mailbox_id,day,sent_count) VALUES($1,CURRENT_DATE,1)
     ON CONFLICT(mailbox_id,day) DO UPDATE SET sent_count=outbound_usage.sent_count+1
     WHERE outbound_usage.sent_count < $2 RETURNING sent_count`, [mailboxId, mailboxLimit]
  );
  if (!mailbox.rows[0]) throw new ApiError(429, '今日发信额度已用完', 'outbound_quota');

  return async function enqueue(sentMessageId) {
    // Count even with the cap off, so changing it mid-day preserves usage.
    const site = await client.query(
      `INSERT INTO outbound_site_usage(day,sent_count) VALUES(CURRENT_DATE,1)
       ON CONFLICT(day) DO UPDATE SET sent_count=outbound_site_usage.sent_count+1
       WHERE $1::bigint = 0 OR outbound_site_usage.sent_count < $1 RETURNING sent_count`, [siteLimit]
    );
    if (!site.rows[0]) throw siteFull();
    await client.query("INSERT INTO outbound_queue(sent_message_id,status,next_attempt_at) VALUES($1,'queued',now())", [sentMessageId]);
  };
}
