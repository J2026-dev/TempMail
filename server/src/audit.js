import { query } from './db.js';
import { clientIp } from './http.js';

export async function audit(req, action, { targetType = null, targetId = null, metadata = {}, actorType, actorId } = {}, client = null) {
  try {
    const actualType = actorType || (req?.session?.userId ? 'user' : req?.session?.mailboxId ? 'mailbox' : req?.apiKey ? 'api_key' : 'anonymous');
    const actualId = actorId ?? req?.session?.userId ?? req?.session?.mailboxId ?? req?.apiKey?.id ?? null;
    const run = client ? client.query.bind(client) : query;
    await run(
      'INSERT INTO audit_logs (actor_type, actor_id, action, target_type, target_id, ip, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [actualType, actualId ? String(actualId) : null, action, targetType, targetId ? String(targetId) : null, req ? clientIp(req) : null, JSON.stringify(metadata)]
    );
  } catch (error) {
    console.error('[audit] failed', error.message);
    if (client) throw error;
  }
}
