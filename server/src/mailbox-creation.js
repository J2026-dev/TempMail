import { ApiError } from './http.js';
import { resolveMailboxCreatePermissions } from './mailbox-permissions.js';
import { getSettings } from './settings.js';

// Keep the same order as the settings writer. A short FOR SHARE recheck
// serializes creation with a concurrent change of these permissions.
export const creationKeys = [
  'anonymous_mailbox_enabled', 'anonymous_permanent_mailbox_enabled', 'anonymous_mailbox_can_send',
  'temp_mailbox_ttl_hours', 'max_mailbox_per_user', 'default_mailbox_can_send', 'default_mailbox_can_receive'
];

export async function creationSettings(client = null, extraKeys = []) {
  const keys = [...creationKeys, ...extraKeys];
  if (!client) return getSettings(keys);
  const { rows } = await client.query(
    'SELECT key,value FROM settings WHERE key=ANY($1::text[]) ORDER BY array_position($1::text[],key) FOR SHARE',
    [keys]
  );
  return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
}

export function mailboxCreationPolicy(settings, { guest = true } = {}) {
  const defaults = resolveMailboxCreatePermissions(settings);
  const hours = settings.temp_mailbox_ttl_hours;
  return {
    enabled: !guest || settings.anonymous_mailbox_enabled === true,
    permanent: !guest || settings.anonymous_permanent_mailbox_enabled === true,
    canSend: defaults.canSend && (!guest || settings.anonymous_mailbox_can_send === true),
    canReceive: defaults.canReceive,
    ttlHours: Number.isInteger(hours) && hours >= 1 && hours <= 720 ? hours : 24
  };
}

export function assertMayCreateMailbox(policy, permanent) {
  if (!policy.enabled) throw new ApiError(403, '匿名创建暂未开放，请使用账户登录', 'temp_disabled');
  if (permanent && !policy.permanent) {
    throw new ApiError(403, '访客仅可创建临时邮箱，请选择有效期', 'guest_permanent_disabled');
  }
}
