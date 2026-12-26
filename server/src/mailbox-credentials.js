// Caller holds mailbox row lock. Revoke recoverable Telegram grants as well.
export async function revokeMailboxClients(client, mailboxId) {
  await client.query('DELETE FROM sessions WHERE mailbox_id=$1', [mailboxId]);
  await client.query('UPDATE api_keys SET revoked_at=COALESCE(revoked_at,now()) WHERE mailbox_id=$1', [mailboxId]);
  await client.query('DELETE FROM telegram_bind_codes WHERE mailbox_id=$1', [mailboxId]);
  await client.query('DELETE FROM telegram_links WHERE mailbox_id=$1', [mailboxId]);
  await client.query('DELETE FROM telegram_link_trash WHERE mailbox_id=$1', [mailboxId]);
}
