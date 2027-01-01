import { withLiveAccess } from '../restore-guard.js';
import { query, transaction } from '../db.js';
import { deliverMessage } from './mailer.js';
import { eventBus } from '../events.js';
import { mailboxSendBlockReason, resolveAuthorizedSender } from '../mailbox-permissions.js';

let activeRun;
let stopping = false;
let timer;

async function markUncertain(client, job, reason) {
  await client.query(
    "UPDATE outbound_queue SET status='uncertain',last_error=$2,locked_at=NULL,updated_at=now() WHERE id=$1 AND status='sending'",
    [job.id, reason]
  );
  await client.query(
    "UPDATE sent_messages SET status='uncertain',error=$2,updated_at=now() WHERE id=$1",
    [job.sent_message_id, reason]
  );
}

async function claimOne() {
  return transaction(async (client) => {
    // Serialize the short claim with the admin pause, not with SMTP delivery.
    const pause = await client.query("SELECT value FROM settings WHERE key='outbound_queue_paused' FOR SHARE");
    if (pause.rows[0]?.value !== false) return null;
    const { rows } = await client.query(
      `SELECT q.* FROM outbound_queue q
        WHERE (q.status IN ('queued','retry') AND q.next_attempt_at <= now())
           OR (q.status = 'sending' AND q.locked_at < now() - interval '15 minutes')
        ORDER BY q.next_attempt_at ASC
        FOR UPDATE SKIP LOCKED LIMIT 1`
    );
    if (!rows[0]) return null;
    // If the DB was unavailable even for markUncertain, or the worker died
    // after DATA, the durable claim is all we have. Never replay it blindly.
    if (rows[0].status === 'sending') {
      await markUncertain(client, rows[0], '投递中断，无法确认是否已送达，请管理员核对。');
      return { reviewOnly: true };
    }
    const { rows: [claim] } = await client.query(
      `UPDATE outbound_queue
          SET status='sending', attempts=attempts+1, locked_at=now(), updated_at=now()
        WHERE id=$1 RETURNING locked_at::text AS stamp`,
      [rows[0].id]
    );
    await client.query("UPDATE sent_messages SET status='sending',error=NULL,updated_at=now() WHERE id=$1", [rows[0].sent_message_id]);
    return { ...rows[0], attempts: rows[0].attempts + 1, stamp: claim.stamp };
  });
}

// A delayed worker cannot overwrite an expired claim, a manual decision or a
// subsequent delivery. Keep PostgreSQL timestamp precision across the round trip.
function finishClaim(job, update) {
  return transaction(async client => {
    const { rows } = await client.query(
      "SELECT 1 FROM outbound_queue WHERE id=$1 AND status='sending' AND locked_at=$2 FOR UPDATE",
      [job.id, job.stamp]
    );
    if (!rows.length) return false;
    await update(client);
    return true;
  });
}

async function deliveredDomains(queueId) {
  const { rows } = await query(
    "SELECT recipient_domain FROM outbound_delivery_targets WHERE queue_id=$1 AND status='delivered'",
    [queueId]
  );
  return new Set(rows.map((row) => row.recipient_domain));
}

async function deliveredRecipients(queueId) {
  const { rows } = await query('SELECT address FROM outbound_delivered_recipients WHERE queue_id=$1', [queueId]);
  return new Set(rows.map((row) => row.address));
}

async function markRecipients(queueId, recipients) {
  await query(`INSERT INTO outbound_delivered_recipients(queue_id,address)
    SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`, [queueId, recipients]);
}

async function markDelivered(queueId, recipientDomain) {
  await query(
    `INSERT INTO outbound_delivery_targets(queue_id,recipient_domain,status,attempts,last_error,delivered_at)
     VALUES($1,$2,'delivered',1,NULL,now())
     ON CONFLICT(queue_id,recipient_domain) DO UPDATE
       SET status='delivered', attempts=outbound_delivery_targets.attempts+1,
           last_error=NULL, delivered_at=COALESCE(outbound_delivery_targets.delivered_at,now()),
           updated_at=now()`,
    [queueId, recipientDomain]
  );
}

async function markFailed(queueId, recipientDomain, error) {
  await query(
    `INSERT INTO outbound_delivery_targets(queue_id,recipient_domain,status,attempts,last_error,delivered_at,updated_at)
     VALUES($1,$2,'failed',1,$3,NULL,now())
     ON CONFLICT(queue_id,recipient_domain) DO UPDATE
       SET status='failed', attempts=outbound_delivery_targets.attempts+1,
           last_error=$3, updated_at=now()
       WHERE outbound_delivery_targets.status <> 'delivered'`,
    [queueId, recipientDomain, String(error?.message || error).slice(0, 2000)]
  );
}

async function processOne() {
  const job = await claimOne();
  if (!job) return false;
  if (job.reviewOnly) return true;
  try {
    const { rows } = await query(
      `SELECT sm.*, m.label AS mailbox_label, m.address AS mailbox_address,
              m.deleted_at, m.disabled, m.expires_at, m.can_send,
              d.id AS domain_id, d.name AS domain_name, d.status AS domain_status,
              d.dkim_selector, d.dkim_private_key_enc
         FROM sent_messages sm JOIN mailboxes m ON m.id=sm.mailbox_id
         JOIN domains d ON d.id=m.domain_id
        WHERE sm.id=$1`,
      [job.sent_message_id]
    );
    const sent = rows[0];
    if (!sent) throw new Error('待发送邮件不存在');
    const blocked = mailboxSendBlockReason(sent);
    if (blocked) throw new Error(blocked.message);
    await resolveAuthorizedSender(sent, sent.from_address);
    const { rows: attachments } = await query(
      'SELECT filename, content_type, content_id, data FROM attachments WHERE sent_message_id=$1',
      [sent.id]
    );
    await deliverMessage({
      sent: { ...sent, mailbox_label: sent.mailbox_label, domain: undefined },
      domain: sent.dkim_private_key_enc
        ? { name: sent.domain_name, dkim_selector: sent.dkim_selector, dkim_private_key_enc: sent.dkim_private_key_enc }
        : null,
      attachments,
      skipDomains: await deliveredDomains(job.id),
      skipRecipients: await deliveredRecipients(job.id),
      onRecipientsDelivered: (recipients) => markRecipients(job.id, recipients),
      onDomainDelivered: (domain) => markDelivered(job.id, domain),
      onDomainFailed: (domain, error) => markFailed(job.id, domain, error)
    });
    const completed = await finishClaim(job, async (client) => {
      await client.query(
        "UPDATE outbound_queue SET status='sent',last_error=NULL,locked_at=NULL,updated_at=now() WHERE id=$1",
        [job.id]
      );
      await client.query(
        "UPDATE sent_messages SET status='sent',sent_at=now(),updated_at=now(),error=NULL WHERE id=$1",
        [sent.id]
      );
    });
    if (completed) eventBus.emit('outbound:sent', {
      mailboxId: sent.mailbox_id, to: sent.to_addresses, subject: sent.subject, messageId: sent.message_id
    });
  } catch (error) {
    if (error.code === 'outbound_checkpoint_uncertain') {
      const reason = '收件方已接受邮件，但投递检查点写入失败；已暂停自动重试，请管理员核对。';
      const paused = await finishClaim(job, client => markUncertain(client, job, reason));
      if (paused) console.error('[outbound] 需要人工核对投递结果', job.id);
      return true;
    }
    const final = job.attempts >= job.max_attempts || ['message_too_large', 'attachments_too_large'].includes(error.code);
    const delaySeconds = Math.min(3600, Math.pow(2, job.attempts) * 60);
    const completed = await finishClaim(job, async (client) => {
      await client.query(
        `UPDATE outbound_queue SET status=$2,last_error=$3,locked_at=NULL,
                next_attempt_at=now()+($4 || ' seconds')::interval,updated_at=now()
          WHERE id=$1`,
        [job.id, final ? 'failed' : 'retry', String(error.message).slice(0, 2000), String(delaySeconds)]
      );
      await client.query(
        "UPDATE sent_messages SET status=$2,error=$3,updated_at=now() WHERE id=$1",
        [job.sent_message_id, final ? 'failed' : 'queued', String(error.message).slice(0, 2000)]
      );
    });
    if (!completed) return true;
    if (final) {
      const { rows: failedInfo } = await query(
        'SELECT mailbox_id,to_addresses,subject FROM sent_messages WHERE id=$1',
        [job.sent_message_id]
      );
      eventBus.emit('outbound:failed', {
        mailboxId: failedInfo[0]?.mailbox_id,
        to: failedInfo[0]?.to_addresses,
        subject: failedInfo[0]?.subject,
        error: error.message
      });
    }
    console.error('[outbound] 发送失败', error.message);
  }
  return true;
}

export function runOutboundOnce() {
  if (stopping) return Promise.resolve();
  if (activeRun) return activeRun;
  activeRun = (async () => {
    // A shutdown finishes the already claimed delivery and its checkpoints,
    // but must not claim another message from this batch.
    for (let i = 0; i < 5 && !stopping; i += 1) if (!(await processOne())) break;
  })().finally(() => { activeRun = null; });
  return activeRun;
}

export function startOutboundWorker({ access = withLiveAccess } = {}) {
  if (timer) return;
  stopping = false;
  const tick = () => access(runOutboundOnce).catch((error) => console.error('[outbound] worker', error.message));
  timer = setInterval(tick, 5000);
  timer.unref?.();
  tick();
}

export async function stopOutboundWorker() {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = null;
  await activeRun;
}
