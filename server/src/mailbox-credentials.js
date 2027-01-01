export async function lockMailbox(client, mailboxId) {
  const { rows } = await client.query('SELECT id FROM mailboxes WHERE id=$1 FOR UPDATE', [mailboxId]);
  return rows[0] || null;
}

// Account changes take the exclusive side before touching the user or grants.
// Issuance, consumption and trash moves take the shared side BEFORE mailbox
// locks, so an account-wide revocation cannot miss a newly restored link.
export async function lockUserAdministration(client) {
  await client.query('SELECT pg_advisory_xact_lock(74198, 71202)');
}

export async function lockTelegramIssuance(client) {
  await client.query('SELECT pg_advisory_xact_lock_shared(74198, 71202)');
}

// Caller holds mailbox row lock. Revoke recoverable Telegram grants as well.
export async function revokeMailboxClients(client, mailboxId) {
  await client.query('DELETE FROM sessions WHERE mailbox_id=$1', [mailboxId]);
  await client.query('UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE mailbox_id=$1', [mailboxId]);
  await client.query('DELETE FROM telegram_bind_codes WHERE mailbox_id=$1', [mailboxId]);
  await client.query('DELETE FROM telegram_links WHERE mailbox_id=$1', [mailboxId]);
  await client.query('DELETE FROM telegram_link_trash WHERE mailbox_id=$1', [mailboxId]);
}
